import { channelSchema } from '@isles/contracts';
import type { Channel, Participant, UpdateChannel } from '@isles/contracts';
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { mergeWorkspacePaths } from '../runtime/workspace-paths.js';
import { liveChannel, recipientMembership } from './delivery-rules.js';
import { Repository, now } from './repository.js';
import {
  ADMIN_ID,
  agents,
  attention,
  channelMembers,
  channels,
  deliveries,
  messages,
  participants,
} from './schema.js';
import type { Actor } from './messages.js';

export type ChannelRecord = typeof channels.$inferSelect;

/** An Isles direct chat between two Agents; Admin may only watch and pause it. */
export function isAgentDirect(channel: Pick<ChannelRecord, 'kind' | 'peerAgentId'>): boolean {
  return channel.kind === 'direct' && channel.peerAgentId !== null;
}

/** An Isles direct chat between Admin and one Agent. */
export function isAdminDirect(
  channel: Pick<ChannelRecord, 'platform' | 'kind' | 'agentId' | 'peerAgentId'>,
): boolean {
  return (
    channel.platform === 'isles' &&
    channel.kind === 'direct' &&
    channel.agentId !== null &&
    channel.peerAgentId === null
  );
}

export const SELF_CHANNEL_MESSAGE = '个人频道接收定时与事件消息，请在其他频道发言';

export function closedChannelMessage(channel: Pick<ChannelRecord, 'kind' | 'peerAgentId'>) {
  if (channel.kind === 'self') return '个人频道已关闭，历史只读';
  return isAgentDirect(channel) ? '其中一方 Agent 已删除，私聊历史只读' : '群聊已删除，历史只读';
}

export const selfChannelName = (agentName: string) => `${agentName} · 个人频道`;

function pair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export class ChannelRepository extends Repository {
  get(id: string): ChannelRecord {
    const channel = this.db.select().from(channels).where(eq(channels.id, id)).get();
    if (!channel) throw new HttpError(404, '频道不存在');
    return channel;
  }

  requireIsles(channelOrId: ChannelRecord | string): ChannelRecord {
    const channel = typeof channelOrId === 'string' ? this.get(channelOrId) : channelOrId;
    if (channel.platform !== 'isles') throw new HttpError(403, '请在该外部平台发言');
    if (channel.kind === 'self') throw new HttpError(400, SELF_CHANNEL_MESSAGE);
    if (isAgentDirect(channel))
      throw new HttpError(
        403,
        '这是 Agent 之间的私聊。要参与讨论，请拉群或在与 Agent 的私聊中交代。',
      );
    return channel;
  }

  private group(id: string): ChannelRecord {
    const channel = this.get(id);
    if (channel.platform !== 'isles' || channel.kind !== 'group')
      throw new HttpError(400, '请选择 Isles 群聊');
    if (channel.deletedAt) throw new HttpError(410, '群聊已删除');
    return channel;
  }

  /** When the group was deleted; null for live channels. */
  deletedAt(id: string): string | null {
    return (
      this.db
        .select({ deletedAt: channels.deletedAt })
        .from(channels)
        .where(eq(channels.id, id))
        .get()?.deletedAt ?? null
    );
  }

  memberIds(channelId: string): string[] {
    return this.db
      .select({ agentId: channelMembers.participantId })
      .from(channelMembers)
      .innerJoin(agents, eq(channelMembers.participantId, agents.id))
      .where(and(eq(channelMembers.channelId, channelId), ne(agents.lifecycle, 'deleted')))
      .orderBy(asc(channelMembers.joinedAt))
      .all()
      .map((r) => r.agentId);
  }

  isMember(channelId: string, participantId: string) {
    return Boolean(
      this.db
        .select()
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, channelId),
            eq(channelMembers.participantId, participantId),
          ),
        )
        .get(),
    );
  }

  public(id: string): Channel {
    const channel = this.get(id);
    const last = this.db
      .select()
      .from(messages)
      .where(eq(messages.channelId, id))
      .orderBy(desc(messages.seq))
      .limit(1)
      .all();
    return channelSchema.parse({
      ...channel,
      members: this.db
        .select({
          participant: {
            id: participants.id,
            kind: participants.kind,
            displayName: participants.displayName,
          },
          accountId: channelMembers.accountId,
        })
        .from(channelMembers)
        .innerJoin(participants, eq(channelMembers.participantId, participants.id))
        .where(eq(channelMembers.channelId, id))
        .orderBy(asc(channelMembers.joinedAt), asc(participants.id))
        .all(),
      lastMessage: this.store.messages.withDeliveries(last)[0] ?? null,
    });
  }

  list(includeDeleted = false): Channel[] {
    return this.db
      .select({ id: channels.id })
      .from(channels)
      .where(includeDeleted ? undefined : liveChannel())
      .orderBy(asc(channels.createdAt))
      .all()
      .map((r) => this.public(r.id));
  }

  labelChannels(agentId: string) {
    return this.db
      .select({
        id: channels.id,
        platform: channels.platform,
        kind: channels.kind,
        name: channels.name,
        agentId: channels.agentId,
        peerAgentId: channels.peerAgentId,
      })
      .from(channels)
      .innerJoin(channelMembers, recipientMembership(agentId))
      .where(liveChannel())
      .orderBy(asc(channels.createdAt), asc(channels.id))
      .all();
  }

  labelParticipants(): Participant[] {
    return this.db
      .select({
        id: participants.id,
        kind: participants.kind,
        displayName: participants.displayName,
      })
      .from(participants)
      .all();
  }

  forAgent(agentId: string): Channel[] {
    return this.labelChannels(agentId).map(({ id }) => this.public(id));
  }

  /** The Agent-to-Agent chat of two Agents, or null before their first message. */
  findAgentDirect(a: string, b: string): ChannelRecord | null {
    const [agentId, peerAgentId] = pair(a, b);
    return (
      this.db
        .select()
        .from(channels)
        .where(and(eq(channels.agentId, agentId), eq(channels.peerAgentId, peerAgentId)))
        .get() ?? null
    );
  }

  /** Find or create the chat in one transaction; the unique index keeps concurrent calls idempotent. */
  ensureAgentDirect(actor: string, targetId: string): ChannelRecord {
    if (actor === targetId) throw new HttpError(400, '不能给自己发私聊消息');
    return this.store.change(() => {
      const target = this.db.select().from(agents).where(eq(agents.id, targetId)).get();
      if (!target || target.lifecycle === 'deleted') throw new HttpError(404, '该 Agent 不存在');
      const existing = this.findAgentDirect(actor, targetId);
      if (existing) return existing;
      const [agentId, peerAgentId] = pair(actor, targetId);
      const id = randomUUID();
      const timestamp = now();
      this.db
        .insert(channels)
        .values({
          id,
          platform: 'isles',
          kind: 'direct',
          name: `${this.agentName(agentId)} · ${this.agentName(peerAgentId)}`,
          agentId,
          peerAgentId,
          createdBy: actor,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      this.db
        .insert(channelMembers)
        .values(
          [agentId, peerAgentId].map((participantId) => ({
            channelId: id,
            participantId,
            addedBy: actor,
            joinedAt: timestamp,
          })),
        )
        .run();
      this.store.event('channel', { channelId: id }, { created: true });
      return this.get(id);
    });
  }

  /** The Agent's own channel for timer and event messages. */
  createSelf(agent: { id: string; name: string }, timestamp: string): string {
    const id = randomUUID();
    this.db
      .insert(channels)
      .values({
        id,
        platform: 'isles',
        kind: 'self',
        name: selfChannelName(agent.name),
        agentId: agent.id,
        createdBy: agent.id,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    this.db
      .insert(channelMembers)
      .values({ channelId: id, participantId: agent.id, addedBy: agent.id, joinedAt: timestamp })
      .run();
    this.store.event('channel', { channelId: id }, { created: true });
    return id;
  }

  selfChannelId(agentId: string): string {
    const channel = this.db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.agentId, agentId), eq(channels.kind, 'self')))
      .get();
    if (!channel) throw new HttpError(404, '个人频道不存在');
    return channel.id;
  }

  /** The personal channel becomes read-only history with its Agent. */
  closeSelf(agentId: string) {
    const channel = this.db
      .select()
      .from(channels)
      .where(and(eq(channels.agentId, agentId), eq(channels.kind, 'self')))
      .get();
    if (!channel || channel.deletedAt) return;
    this.db
      .update(channels)
      .set({ paused: true, deletedAt: now(), updatedAt: now() })
      .where(eq(channels.id, channel.id))
      .run();
    this.db.delete(channelMembers).where(eq(channelMembers.channelId, channel.id)).run();
    this.sourcesEnded('个人频道已关闭', { channelId: channel.id });
    this.store.event('group_deleted', { channelId: channel.id }, { paused: true });
  }

  /** Existing chat only; reading never creates one. */
  requireAgentDirect(actor: string, targetId: string): ChannelRecord {
    if (actor === targetId) throw new HttpError(400, '不能与自己私聊');
    const channel = this.findAgentDirect(actor, targetId);
    if (!channel) throw new HttpError(404, '发送第一条消息后建立私聊');
    return channel;
  }

  /** Mark Agent chats read-only when one of their Agents is deleted. */
  closeAgentDirects(agentId: string, reason: string) {
    const closing = this.db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          liveChannel(),
          or(eq(channels.agentId, agentId), eq(channels.peerAgentId, agentId)),
          sql`${channels.peerAgentId} is not null`,
        ),
      )
      .all();
    for (const { id } of closing) {
      this.store.messages.system(id, reason, []);
      this.db
        .update(channels)
        .set({ deletedAt: now(), updatedAt: now() })
        .where(eq(channels.id, id))
        .run();
      this.db.delete(attention).where(eq(attention.channelId, id)).run();
      this.store.deliveries.drop(eq(deliveries.channelId, id), '私聊已关闭。');
      this.sourcesEnded('私聊已关闭', { channelId: id });
      this.store.event('group_deleted', { channelId: id }, { paused: true });
    }
  }

  /** Timers complete and event sources disable once their target or creator is gone. */
  private sourcesEnded(reason: string, scope: { channelId: string; creatorId?: string }) {
    this.store.timers.completeWhere(reason, scope);
    this.store.eventSources.disableWhere(reason, scope);
  }

  private existingAgents(ids: string[]) {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const found = this.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(inArray(agents.id, unique), ne(agents.lifecycle, 'deleted')))
      .all();
    if (found.length !== unique.length) throw new HttpError(400, '只能添加已有的 Agent');
    return unique;
  }

  createGroup(
    actor: Actor,
    name: string,
    memberIds: string[],
    workspacePaths: string[] = [],
  ): Channel {
    const members = this.existingAgents(actor === ADMIN_ID ? memberIds : [actor, ...memberIds]);
    const paths = this.store.agents.validWorkspacePaths(workspacePaths);
    const id = randomUUID();
    this.store.change(() => {
      this.db
        .insert(channels)
        .values({
          id,
          platform: 'isles',
          kind: 'group',
          name,
          workspacePaths: paths,
          createdBy: actor,
          createdAt: now(),
          updatedAt: now(),
        })
        .run();
      this.db
        .insert(channelMembers)
        .values(
          [ADMIN_ID, ...members].map((participantId) => ({
            channelId: id,
            participantId,
            addedBy: actor,
            joinedAt: now(),
          })),
        )
        .run();
      this.store.agents.appendPaths(members, paths);
      const names = members.map((m) => this.agentName(m)).join('、');
      this.store.messages.system(
        id,
        `${this.actorName(actor)}创建了群聊“${name}”${names ? `，成员：${names}` : ''}。`,
      );
      this.store.event('channel', { channelId: id }, { created: true });
    });
    return this.public(id);
  }

  /** Retire only this group; merged native turns and member identities remain intact. */
  deleteGroup(id: string, actor: Actor = ADMIN_ID): Channel {
    return this.store.change(() => {
      const channel = this.get(id);
      if (channel.platform !== 'isles' || channel.kind !== 'group')
        throw new HttpError(400, '请选择 Isles 群聊');
      if (channel.deletedAt) return this.public(id);
      this.store.messages.system(id, `${this.actorName(actor)} 删除了群聊，聊天历史已保留。`);
      this.db
        .update(channels)
        .set({ paused: true, deletedAt: now(), updatedAt: now() })
        .where(eq(channels.id, id))
        .run();
      this.db.delete(channelMembers).where(eq(channelMembers.channelId, id)).run();
      this.db.delete(attention).where(eq(attention.channelId, id)).run();
      this.store.deliveries.drop(eq(deliveries.channelId, id), '群聊已删除。');
      this.sourcesEnded('群聊已删除', { channelId: id });
      this.store.event('group_deleted', { channelId: id }, { paused: true });
      return this.public(id);
    });
  }

  update(id: string, update: UpdateChannel) {
    const channel = this.get(id);
    if (update.name !== undefined || update.workspacePaths !== undefined) this.group(id);
    else if (this.deletedAt(id)) throw new HttpError(410, '群聊已删除');
    this.store.change(() => {
      const set: Partial<Pick<ChannelRecord, 'workspacePaths' | 'name' | 'paused'>> = {};
      if (update.workspacePaths !== undefined) {
        const paths = this.store.agents.validWorkspacePaths(update.workspacePaths);
        if (JSON.stringify(paths) !== JSON.stringify(channel.workspacePaths)) {
          set.workspacePaths = paths;
          const added = mergeWorkspacePaths(channel.workspacePaths, paths).slice(
            channel.workspacePaths.length,
          );
          this.store.agents.appendPaths(this.memberIds(id), added);
        }
      }
      if (update.name !== undefined && update.name !== channel.name) {
        set.name = update.name;
        this.store.messages.system(id, `Admin 将群名改为“${update.name}”。`);
      }
      if (update.paused !== undefined && update.paused !== channel.paused) {
        set.paused = update.paused;
        this.store.messages.system(
          id,
          update.paused ? 'Admin 暂停了频道。新消息继续保存，可主动读取。' : 'Admin 恢复了频道。',
        );
      }
      if (!Object.keys(set).length) return;
      this.db
        .update(channels)
        .set({ ...set, updatedAt: now() })
        .where(eq(channels.id, id))
        .run();
      this.store.event('channel', { channelId: id }, set);
    });
    return this.public(id);
  }

  /** Returns the Agents that were actually added. */
  addMembers(id: string, actor: Actor, agentIds: string[]): string[] {
    const channel = this.group(id);
    if (actor !== ADMIN_ID && !this.isMember(id, actor))
      throw new HttpError(403, '只能邀请 Agent 加入自己所在的群');
    const added = this.existingAgents(agentIds).filter((a) => !this.isMember(id, a));
    if (!added.length) return [];
    this.store.change(() => {
      for (const agentId of added)
        this.db
          .insert(channelMembers)
          .values({ channelId: id, participantId: agentId, addedBy: actor, joinedAt: now() })
          .run();
      this.store.agents.appendPaths(added, channel.workspacePaths);
      this.store.messages.system(
        id,
        `${this.actorName(actor)}邀请 ${added.map((a) => this.agentName(a)).join('、')} 加入了群聊。更早的消息可以通过历史读取。`,
      );
      this.store.event('channel', { channelId: id }, { members: 'added' });
    });
    return added;
  }

  removeMember(id: string, agentId: string, actor: Actor = ADMIN_ID) {
    this.group(id);
    if (agentId === ADMIN_ID || !this.isMember(id, agentId))
      throw new HttpError(404, '该 Agent 不在群中');
    this.store.change(() => {
      this.db
        .delete(channelMembers)
        .where(and(eq(channelMembers.channelId, id), eq(channelMembers.participantId, agentId)))
        .run();
      this.store.deliveries.dropForMember(id, agentId, 'Agent 已移出群聊。');
      this.sourcesEnded('创建者已离开该频道', { channelId: id, creatorId: agentId });
      this.store.messages.system(
        id,
        `${this.actorName(actor)} 将 ${this.agentName(agentId)} 移出了群聊。`,
      );
      this.store.event('channel', { channelId: id }, { members: 'removed' });
    });
  }

  writable(channelId: string): ChannelRecord {
    const channel = this.get(channelId);
    if (this.deletedAt(channelId)) throw new HttpError(409, closedChannelMessage(channel));
    if (isAdminDirect(channel) && this.store.agents.get(channel.agentId!).lifecycle === 'deleted')
      throw new HttpError(409, '该 Agent 已删除，私聊历史只读');
    return channel;
  }

  private agentName(id: string) {
    return this.db.select({ name: agents.name }).from(agents).where(eq(agents.id, id)).get()?.name;
  }

  private actorName(actor: Actor) {
    return actor === ADMIN_ID ? 'Admin' : (this.agentName(actor) ?? '未知 Agent');
  }
}
