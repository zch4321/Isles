import {
  agentSchema,
  channelSchema,
  contextUsageSchema,
  messageKey,
  imageSchema,
  MAX_MESSAGE_IMAGES,
  MAX_READ_IMAGE_BYTES,
  workspacePathsSchema,
} from '@isles/contracts';
import type {
  Agent,
  AgentDetail,
  Attention,
  Channel,
  ChannelDetail,
  ContextUsage,
  Delivery,
  DeliveryStatus,
  IslesEvent,
  Message,
  MessageImage,
  MessageRef,
  Participant,
  PendingItem,
  QuestionAnswer,
  QuestionDefinition,
  Run,
  RunItem,
  RunStatus,
  UserQuestion,
  UpdateChannel,
} from '@isles/contracts';
import type { SQL } from 'drizzle-orm';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HttpError } from '../errors.js';
import { EventsBus } from '../core/events-bus.js';
import { mergeWorkspacePaths } from '../runtime/workspace-paths.js';
import type { IslesDatabase } from './database.js';
import {
  accounts,
  ADMIN_ID,
  agents,
  attention,
  channelMembers,
  channels,
  deliveries,
  events,
  imageAssets,
  messages,
  outboundMessages,
  participants,
  questions,
  runItems,
  runs,
  steerBatches,
  SYSTEM_ID,
} from './schema.js';

export { ADMIN_ID, SYSTEM_ID } from './schema.js';
export type AgentRecord = typeof agents.$inferSelect & { channelId: string };
export type ChannelRecord = typeof channels.$inferSelect;
export type ImageRecord = MessageImage & { sha256: string };
export type StoredMessage = Message & { deliveries: Delivery[] };
type AgentState = Pick<AgentRecord, 'lifecycle' | 'control' | 'health' | 'error'>;
type AgentUpdate = Partial<
  Pick<
    AgentRecord,
    | 'threadId'
    | 'threadCreationAttempted'
    | 'canCreateGroups'
    | 'steerEnabled'
    | 'dangerFullAccess'
    | 'name'
    | 'model'
    | 'reasoningEffort'
    | 'workspacePaths'
  > &
    AgentState
>;
export type Sender = { type: 'admin' } | { type: 'agent'; id: string };
/** The Admin ID or the ID of the acting Agent. */
export type Actor = string;
export interface NewAgent {
  harness: string;
  name: string;
  model: string;
  reasoningEffort: string;
  canCreateGroups: boolean;
  steerEnabled?: boolean;
  dangerFullAccess?: boolean;
  workspacePaths?: string[] | undefined;
  /** Native storage scope of the Agent's fixed session. */
  nativeHome: string;
}
export interface MessageInput {
  body: string;
  clientId: string;
  replyTo?: number | undefined;
  mentions?: string[] | undefined;
  imageIds?: string[] | undefined;
}
/** One channel's share of a merged input. */
export interface ClaimedChannel {
  channel: ChannelRecord;
  messages: StoredMessage[];
  /** Earlier unread messages folded into a single count. */
  skipped: number;
}

export type AttentionNotice =
  | { channelId: string; level: 'mentions'; until: string; unread: number }
  | { channelId: string; level: 'all'; restored: true; expiredAt: string };

export interface ChatExportSnapshot {
  channel: Pick<ChannelRecord, 'id' | 'platform' | 'kind' | 'name' | 'agentId'>;
  exportedAt: string;
  participants: Participant[];
  messages: Omit<Message, 'channelId' | 'clientId' | 'deliveries'>[];
}

const RECENT_PER_CHANNEL = 10;
const QUERY_CHUNK_SIZE = 500;
const MAX_MUTE_MS = 24 * 60 * 60 * 1000;
const PROBLEM_DELIVERY_STATUSES = ['rejected', 'unknown'] as const;
const PROBLEM_OUTBOUND_STATUSES = ['failed', 'unknown'] as const;
const deliveryReasons = {
  dropped: '本轮执行结束，待投递消息已取消。',
  rejected: '原生接口拒绝了输入。',
  unknown: '请核对原生会话中的接收结果。',
};
const now = () => new Date().toISOString();

function effectiveAttention(
  agentId: string,
  channelId: string,
  row: { until: string | null; updatedBy: Attention['updatedBy'] } | null | undefined,
  at: string,
): Attention {
  const until = row?.until && row.until > at ? row.until : null;
  return {
    agentId,
    channelId,
    level: until ? 'mentions' : 'all',
    until,
    updatedBy: row?.updatedBy ?? 'admin',
  };
}

/** Keep complete messages within the image budget in the caller's pagination direction. */
export function takeMessagesWithinImageBudget<T extends Pick<Message, 'images'>>(
  messages: T[],
  from: 'start' | 'end' = 'start',
): T[] {
  let bytes = 0;
  let count = 0;
  const ordered = from === 'start' ? messages : [...messages].reverse();
  for (const message of ordered) {
    const size = message.images.reduce((sum, image) => sum + image.size, 0);
    if (bytes + size > MAX_READ_IMAGE_BYTES) break;
    bytes += size;
    count++;
  }
  return from === 'start' ? messages.slice(0, count) : messages.slice(messages.length - count);
}

const deliveryMessageJoin = and(
  eq(deliveries.channelId, messages.channelId),
  eq(deliveries.seq, messages.seq),
);
const repliedMessage = alias(messages, 'replied_message');
function messageReferences(
  refs: MessageRef[],
  fields: typeof deliveries | typeof outboundMessages = deliveries,
) {
  const channels = new Map<string, number[]>();
  for (const ref of refs) {
    const seqs = channels.get(ref.channelId);
    if (seqs) seqs.push(ref.seq);
    else channels.set(ref.channelId, [ref.seq]);
  }
  return or(
    ...[...channels].map(([channelId, seqs]) =>
      and(eq(fields.channelId, channelId), inArray(fields.seq, seqs)),
    ),
  );
}

const deliveryAddress = {
  agentId: deliveries.agentId,
  channelId: deliveries.channelId,
  seq: deliveries.seq,
};

export class Store {
  private eventQueue: IslesEvent[] = [];
  private publishing = false;
  constructor(
    readonly database: IslesDatabase,
    private workspaceDir: string,
    readonly events = new EventsBus(),
  ) {}
  get db() {
    return this.database.db;
  }

  // Transactions are strictly synchronous; no RPC or model wait belongs here.
  change<T>(fn: () => T): T {
    if (this.database.sqlite.inTransaction) return this.database.sqlite.transaction(fn)();
    const cursor = this.cursor();
    const result = this.database.sqlite.transaction(fn)();
    for (const event of this.eventsAfter(cursor, -1)) this.eventQueue.push(event);
    if (!this.publishing) {
      this.publishing = true;
      try {
        for (const event of this.eventQueue) this.events.publish(event);
      } finally {
        this.eventQueue.length = 0;
        this.publishing = false;
      }
    }
    return result;
  }
  event(
    type: IslesEvent['type'],
    scope: { agentId?: string | null; channelId?: string | null },
    data: IslesEvent['data'],
  ) {
    this.db
      .insert(events)
      .values({
        type,
        agentId: scope.agentId ?? null,
        channelId: scope.channelId ?? null,
        data: JSON.stringify(data),
        createdAt: now(),
      })
      .run();
  }
  cursor(): number {
    return this.db
      .select({ id: sql<number>`coalesce(max(${events.id}), 0)` })
      .from(events)
      .get()!.id;
  }
  eventsAfter(cursor: number, limit = 500): IslesEvent[] {
    return this.db
      .select()
      .from(events)
      .where(gt(events.id, cursor))
      .orderBy(asc(events.id))
      .limit(limit)
      .all()
      .map((r) => ({ ...r, data: JSON.parse(r.data) as IslesEvent['data'] }));
  }
  subscribe(listener: (event: IslesEvent) => void): () => void {
    return this.events.subscribe(listener);
  }

  // Agents

  getAgent(id: string): AgentRecord {
    const agent = this.db.select().from(agents).where(eq(agents.id, id)).get();
    const channel = this.db.select().from(channels).where(eq(channels.agentId, id)).get();
    if (!agent || !channel) throw new HttpError(404, 'Agent 不存在');
    return { ...agent, channelId: channel.id };
  }
  publicAgent(id: string): Agent {
    const agent = this.getAgent(id);
    const onlineStatus = this.onlineStatus(agent);
    return agentSchema.parse({
      ...agent,
      onlineStatus,
      activeChannels: onlineStatus === 'busy' ? this.activeChannels(id) : [],
    });
  }
  private onlineStatus(agent: AgentRecord): Agent['onlineStatus'] {
    if (agent.lifecycle === 'creating' || agent.health === 'recovering') return 'starting';
    if (agent.health === 'error') return 'needs_attention';
    const problem = this.db
      .select({ seq: deliveries.seq })
      .from(deliveries)
      .where(
        and(
          eq(deliveries.agentId, agent.id),
          inArray(deliveries.status, PROBLEM_DELIVERY_STATUSES),
        ),
      )
      .get();
    const unknown = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.agentId, agent.id), eq(runs.status, 'unknown')))
      .get();
    if (problem || unknown) return 'needs_attention';
    if (agent.control === 'stopped' || agent.lifecycle === 'deleted') return 'stopped';
    const question = this.db
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.agentId, agent.id), eq(questions.status, 'pending')))
      .get();
    if (question) return 'waiting_for_user';
    return this.hasActiveRun(agent.id) ? 'busy' : 'idle';
  }
  private activeChannels(agentId: string): Agent['activeChannels'] {
    const rows = this.db
      .select({ id: runs.id, refs: runs.inputRefs })
      .from(runs)
      .where(and(eq(runs.agentId, agentId), eq(runs.status, 'active')))
      .all();
    const channelIds = new Set(rows.flatMap((row) => row.refs.map((ref) => ref.channelId)));
    for (const row of this.db
      .selectDistinct({ channelId: deliveries.channelId })
      .from(deliveries)
      .where(
        and(
          inArray(
            deliveries.runId,
            rows.map((run) => run.id),
          ),
          inArray(deliveries.status, ['in_flight', 'seen']),
          sql`${deliveries.steerId} is not null`,
        ),
      )
      .all())
      channelIds.add(row.channelId);
    return this.db
      .select({
        id: channels.id,
        platform: channels.platform,
        kind: channels.kind,
        name: channels.name,
      })
      .from(channels)
      .where(inArray(channels.id, [...channelIds]))
      .all();
  }
  listAgents(includeDeleted = false): Agent[] {
    return this.db
      .select({ id: agents.id })
      .from(agents)
      .where(includeDeleted ? undefined : ne(agents.lifecycle, 'deleted'))
      .orderBy(asc(agents.createdAt))
      .all()
      .map((r) => this.publicAgent(r.id));
  }
  createAgent(input: NewAgent): AgentRecord {
    return this.change(() => this.insertAgent(input));
  }
  createAgents(input: NewAgent, count: number): AgentRecord[] {
    if (!Number.isInteger(count) || count < 1 || count > 50)
      throw new HttpError(400, '创建数量须为 1 到 50 的整数');
    return this.change(() => {
      const prefix = `${input.name}-`;
      let last = 0n;
      for (const { name } of this.db.select({ name: agents.name }).from(agents).all()) {
        if (!name.startsWith(prefix)) continue;
        const suffix = name.slice(prefix.length);
        if (!/^[1-9][0-9]*$/.test(suffix)) continue;
        const number = BigInt(suffix);
        if (number > last) last = number;
      }
      const names = Array.from(
        { length: count },
        (_, index) => `${prefix}${last + BigInt(index) + 1n}`,
      );
      if (names.some((name) => name.length > 80))
        throw new HttpError(400, '生成的 Agent 名称超过 80 个字符，请缩短名称前缀');
      return names.map((name) => this.insertAgent({ ...input, name }));
    });
  }
  /** Call only inside change, so a batch publishes events after every Agent is committed. */
  private insertAgent(input: NewAgent): AgentRecord {
    const id = randomUUID();
    const channelId = randomUUID();
    const root = join(this.workspaceDir, 'agents', id);
    const timestamp = now();
    this.db
      .insert(participants)
      .values({
        id,
        kind: 'agent',
        displayName: input.name,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    this.db
      .insert(agents)
      .values({
        id,
        ...input,
        workspacePaths: this.validWorkspacePaths(input.workspacePaths ?? []),
        lifecycle: 'creating',
        health: 'recovering',
        workspace: join(root, 'workspace'),
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    this.db
      .insert(accounts)
      .values({
        id: randomUUID(),
        agentId: id,
        platform: 'isles',
        externalId: id,
        displayName: input.name,
        status: 'connected',
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    this.db
      .insert(channels)
      .values({
        id: channelId,
        platform: 'isles',
        kind: 'direct',
        name: input.name,
        agentId: id,
        createdBy: ADMIN_ID,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    this.db
      .insert(channelMembers)
      .values(
        [ADMIN_ID, id].map((participantId) => ({
          channelId,
          participantId,
          addedBy: ADMIN_ID,
          joinedAt: timestamp,
        })),
      )
      .run();
    this.event(
      'agent',
      { agentId: id },
      { lifecycle: 'creating', dangerFullAccess: input.dangerFullAccess ?? false },
    );
    this.event('channel', { channelId }, { created: true });
    return this.getAgent(id);
  }
  updateAgent(id: string, update: AgentUpdate): void {
    const record = { ...update };
    if (record.workspacePaths !== undefined)
      record.workspacePaths = this.validWorkspacePaths(record.workspacePaths);
    this.change(() => {
      const agent = this.getAgent(id);
      if (agent.lifecycle === 'deleted') throw new HttpError(410, '该 Agent 已删除');
      const timestamp = now();
      this.db
        .update(agents)
        .set({ ...record, updatedAt: timestamp })
        .where(eq(agents.id, id))
        .run();
      if (record.name !== undefined && record.name !== agent.name) {
        this.db
          .update(participants)
          .set({ displayName: record.name, updatedAt: timestamp })
          .where(eq(participants.id, id))
          .run();
        this.db
          .update(accounts)
          .set({ displayName: record.name, updatedAt: timestamp })
          .where(and(eq(accounts.agentId, id), eq(accounts.platform, 'isles')))
          .run();
        this.db
          .update(channels)
          .set({ name: record.name, updatedAt: timestamp })
          .where(eq(channels.id, agent.channelId))
          .run();
        this.event('channel', { channelId: agent.channelId }, { name: record.name });
      }
      this.event('agent', { agentId: id }, record);
    });
  }
  setAgentState(id: string, state: Partial<AgentState>): Agent {
    this.updateAgent(id, state);
    return this.publicAgent(id);
  }
  private validWorkspacePaths(paths: readonly string[]): string[] {
    const result = workspacePathsSchema.safeParse(paths);
    if (!result.success)
      throw new HttpError(400, '工作目录路径须为 1 到 4096 个字符，并使用单行文本');
    return mergeWorkspacePaths(result.data);
  }
  /** Append once; later edits and group removal retain the Agent's own directory list. */
  appendWorkspacePaths(agentIds: string[], paths: readonly string[]): string[] {
    return this.change(() => this.appendAgentWorkspacePaths(agentIds, paths));
  }
  private appendAgentWorkspacePaths(agentIds: string[], paths: readonly string[]): string[] {
    if (!paths.length) return [];
    const changed: string[] = [];
    for (const id of new Set(agentIds)) {
      const agent = this.getAgent(id);
      if (agent.lifecycle === 'deleted') continue;
      const workspacePaths = this.validWorkspacePaths(
        mergeWorkspacePaths(agent.workspacePaths, paths),
      );
      if (JSON.stringify(workspacePaths) === JSON.stringify(agent.workspacePaths)) continue;
      this.db
        .update(agents)
        .set({ workspacePaths, updatedAt: now() })
        .where(eq(agents.id, id))
        .run();
      this.event('agent', { agentId: id }, { workspacePaths });
      changed.push(id);
    }
    return changed;
  }
  /** Latest native context snapshot belongs to the current session, including after restart. */
  contextUsage(id: string): ContextUsage | null {
    const agent = this.getAgent(id);
    const latest = this.db
      .select({ data: events.data })
      .from(events)
      .where(
        and(
          eq(events.agentId, id),
          eq(events.type, 'agent'),
          sql`json_type(${events.data}, '$.contextUsage') is not null`,
        ),
      )
      .orderBy(desc(events.id))
      .limit(1)
      .get();
    if (!latest) return null;
    const usage = (JSON.parse(latest.data) as { contextUsage: ContextUsage | null }).contextUsage;
    return usage?.sessionId === agent.threadId ? contextUsageSchema.parse(usage) : null;
  }
  recordContextUsage(
    id: string,
    sessionId: string,
    usage: Omit<ContextUsage, 'sessionId' | 'updatedAt'> | null,
  ) {
    const agent = this.getAgent(id);
    if (agent.lifecycle === 'deleted' || agent.threadId !== sessionId) return;
    if (usage === null) {
      this.change(() => this.event('agent', { agentId: id }, { contextUsage: null }));
      return;
    }
    const snapshot = contextUsageSchema.safeParse({ ...usage, sessionId, updatedAt: now() });
    if (!snapshot.success) return;
    this.change(() => this.event('agent', { agentId: id }, { contextUsage: snapshot.data }));
  }
  /** Cancel existing admissions at the replacement boundary while retaining their history. */
  beginNewSession(id: string) {
    this.change(() => {
      const agent = this.getAgent(id);
      if (agent.lifecycle === 'deleted') throw new HttpError(410, '该 Agent 已删除');
      const reason = '新建会话已取消待投递消息。';
      this.dropDeliveries(eq(deliveries.agentId, id), reason);
      // Pending deliveries retain their original session binding for later native receipts.
      for (const batch of this.db
        .select({ runId: steerBatches.runId })
        .from(steerBatches)
        .where(and(eq(steerBatches.agentId, id), eq(steerBatches.status, 'pending')))
        .all())
        this.settlePendingSteers(batch.runId, 'dropped', reason);
      this.expirePendingQuestions(eq(questions.agentId, id));
      const update = {
        threadId: null,
        threadCreationAttempted: false,
        lifecycle: 'creating' as const,
        health: 'recovering' as const,
        error: null,
      };
      this.db
        .update(agents)
        .set({ ...update, updatedAt: now() })
        .where(eq(agents.id, id))
        .run();
      this.event(
        'agent',
        { agentId: id },
        {
          ...update,
          contextUsage: null,
          previousSessionId: agent.threadId,
          sessionReset: 'started',
        },
      );
    });
  }
  completeNewSession(id: string, previousSessionId: string | null) {
    this.change(() => {
      const agent = this.getAgent(id);
      this.systemMessage(agent.channelId, '已新建会话，后续消息使用新的上下文。');
      this.event(
        'agent',
        { agentId: id },
        {
          previousSessionId,
          sessionId: agent.threadId,
          sessionReset: 'completed',
        },
      );
    });
  }
  /** Retire an Agent while retaining its identity, native session and historical records. */
  deleteAgent(id: string): Agent {
    return this.change(() => {
      const agent = this.getAgent(id);
      if (agent.lifecycle === 'deleted') return this.publicAgent(id);
      const joined = this.listLabelChannels(id);
      const update = {
        lifecycle: 'deleted' as const,
        control: 'stopped' as const,
        health: 'ok' as const,
        canCreateGroups: false,
        error: null,
      };
      this.db
        .update(agents)
        .set({ ...update, updatedAt: now() })
        .where(eq(agents.id, id))
        .run();
      this.db.delete(channelMembers).where(eq(channelMembers.participantId, id)).run();
      this.db.delete(attention).where(eq(attention.agentId, id)).run();
      this.db
        .update(accounts)
        .set({ status: 'disabled', deletedAt: now(), updatedAt: now() })
        .where(and(eq(accounts.agentId, id), eq(accounts.platform, 'isles')))
        .run();
      const reason = 'Agent 已删除。';
      this.dropDeliveries(eq(deliveries.agentId, id), reason);
      const interrupted = this.db
        .update(runs)
        .set({ status: 'interrupted', phase: null, finishedAt: now() })
        .where(and(eq(runs.agentId, id), eq(runs.status, 'active')))
        .returning({ id: runs.id })
        .all();
      this.expirePendingQuestions(eq(questions.agentId, id));
      for (const batch of this.db
        .select({ runId: steerBatches.runId })
        .from(steerBatches)
        .where(and(eq(steerBatches.agentId, id), eq(steerBatches.status, 'pending')))
        .all())
        this.settlePendingSteers(batch.runId, 'dropped', reason);
      this.event('agent', { agentId: id }, update);
      for (const channel of joined) {
        if (channel.platform === 'isles' && channel.kind === 'group')
          this.systemMessage(channel.id, `Admin 删除了 ${agent.name}，该 Agent 已退出群聊。`);
        this.event('channel', { agentId: id, channelId: channel.id }, { members: 'removed' });
      }
      for (const run of interrupted)
        this.event('run', { agentId: id }, { runId: run.id, status: 'interrupted' });
      return this.publicAgent(id);
    });
  }
  private agentName(id: string) {
    return this.db.select({ name: agents.name }).from(agents).where(eq(agents.id, id)).get()?.name;
  }
  private actorName(actor: Actor) {
    return actor === ADMIN_ID ? 'Admin' : (this.agentName(actor) ?? '未知 Agent');
  }

  // Channels

  getChannel(id: string): ChannelRecord {
    const channel = this.db.select().from(channels).where(eq(channels.id, id)).get();
    if (!channel) throw new HttpError(404, '频道不存在');
    return channel;
  }
  requireIslesChannel(channelOrId: ChannelRecord | string): ChannelRecord {
    const channel = typeof channelOrId === 'string' ? this.getChannel(channelOrId) : channelOrId;
    if (channel.platform !== 'isles') throw new HttpError(403, '请在该外部平台发言');
    return channel;
  }
  private group(id: string): ChannelRecord {
    const channel = this.getChannel(id);
    if (channel.platform !== 'isles' || channel.kind !== 'group')
      throw new HttpError(400, '请选择 Isles 群聊');
    if (this.groupDeletedAt(id)) throw new HttpError(410, '群聊已删除');
    return channel;
  }
  /** Permanent terminal marker; event retention must always preserve group_deleted rows. */
  groupDeletedAt(id: string): string | null {
    return (
      this.db
        .select({ createdAt: events.createdAt })
        .from(events)
        .where(and(eq(events.type, 'group_deleted'), eq(events.channelId, id)))
        .orderBy(asc(events.id))
        .limit(1)
        .get()?.createdAt ?? null
    );
  }
  private liveChannel() {
    return notExists(
      this.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.type, 'group_deleted'), eq(events.channelId, channels.id))),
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
  publicChannel(id: string): Channel {
    const channel = this.getChannel(id);
    const last = this.db
      .select()
      .from(messages)
      .where(eq(messages.channelId, id))
      .orderBy(desc(messages.seq))
      .limit(1)
      .all();
    return channelSchema.parse({
      ...channel,
      deletedAt: channel.kind === 'group' ? this.groupDeletedAt(id) : null,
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
      lastMessage: this.withDeliveries(last)[0] ?? null,
    });
  }
  listChannels(includeDeleted = false): Channel[] {
    return this.db
      .select({ id: channels.id })
      .from(channels)
      .where(includeDeleted ? undefined : this.liveChannel())
      .orderBy(asc(channels.createdAt))
      .all()
      .map((r) => this.publicChannel(r.id));
  }
  listLabelChannels(agentId: string) {
    return this.db
      .select({
        id: channels.id,
        platform: channels.platform,
        kind: channels.kind,
        name: channels.name,
        agentId: channels.agentId,
      })
      .from(channels)
      .innerJoin(channelMembers, this.recipientMembership(agentId))
      .where(this.liveChannel())
      .orderBy(asc(channels.createdAt), asc(channels.id))
      .all();
  }
  listLabelParticipants(): Participant[] {
    return this.db
      .select({
        id: participants.id,
        kind: participants.kind,
        displayName: participants.displayName,
      })
      .from(participants)
      .all();
  }
  channelsOf(agentId: string): Channel[] {
    return this.listLabelChannels(agentId).map(({ id }) => this.publicChannel(id));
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
    const paths = this.validWorkspacePaths(workspacePaths);
    const id = randomUUID();
    this.change(() => {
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
      this.appendAgentWorkspacePaths(members, paths);
      const names = members.map((m) => this.agentName(m)).join('、');
      this.systemMessage(
        id,
        `${this.actorName(actor)}创建了群聊“${name}”${names ? `，成员：${names}` : ''}。`,
      );
      this.event('channel', { channelId: id }, { created: true });
    });
    return this.publicChannel(id);
  }
  /** Retire only this group; merged native turns and member identities remain intact. */
  deleteGroup(id: string): Channel {
    return this.change(() => {
      const channel = this.getChannel(id);
      if (channel.platform !== 'isles' || channel.kind !== 'group')
        throw new HttpError(400, '请选择 Isles 群聊');
      if (this.groupDeletedAt(id)) return this.publicChannel(id);
      this.systemMessage(id, 'Admin 删除了群聊，聊天历史已保留。');
      this.db
        .update(channels)
        .set({ paused: true, updatedAt: now() })
        .where(eq(channels.id, id))
        .run();
      this.db.delete(channelMembers).where(eq(channelMembers.channelId, id)).run();
      this.db.delete(attention).where(eq(attention.channelId, id)).run();
      this.dropDeliveries(eq(deliveries.channelId, id), '群聊已删除。');
      this.event('group_deleted', { channelId: id }, { paused: true });
      return this.publicChannel(id);
    });
  }
  updateChannel(id: string, update: UpdateChannel) {
    const channel = this.getChannel(id);
    if (update.name !== undefined || update.workspacePaths !== undefined) this.group(id);
    else if (this.groupDeletedAt(id)) throw new HttpError(410, '群聊已删除');
    this.change(() => {
      const set: Partial<Pick<ChannelRecord, 'workspacePaths' | 'name' | 'paused'>> = {};
      if (update.workspacePaths !== undefined) {
        const paths = this.validWorkspacePaths(update.workspacePaths);
        if (JSON.stringify(paths) !== JSON.stringify(channel.workspacePaths)) {
          set.workspacePaths = paths;
          const added = mergeWorkspacePaths(channel.workspacePaths, paths).slice(
            channel.workspacePaths.length,
          );
          this.appendAgentWorkspacePaths(this.memberIds(id), added);
        }
      }
      if (update.name !== undefined && update.name !== channel.name) {
        set.name = update.name;
        this.systemMessage(id, `Admin 将群名改为“${update.name}”。`);
      }
      if (update.paused !== undefined && update.paused !== channel.paused) {
        set.paused = update.paused;
        this.systemMessage(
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
      this.event('channel', { channelId: id }, set);
    });
    return this.publicChannel(id);
  }
  /** Returns the Agents that were actually added. */
  addMembers(id: string, actor: Actor, agentIds: string[]): string[] {
    const channel = this.group(id);
    if (actor !== ADMIN_ID && !this.isMember(id, actor))
      throw new HttpError(403, '只能邀请 Agent 加入自己所在的群');
    const added = this.existingAgents(agentIds).filter((a) => !this.isMember(id, a));
    if (!added.length) return [];
    this.change(() => {
      for (const agentId of added)
        this.db
          .insert(channelMembers)
          .values({ channelId: id, participantId: agentId, addedBy: actor, joinedAt: now() })
          .run();
      this.appendAgentWorkspacePaths(added, channel.workspacePaths);
      this.systemMessage(
        id,
        `${this.actorName(actor)}邀请 ${added.map((a) => this.agentName(a)).join('、')} 加入了群聊。更早的消息可以通过历史读取。`,
      );
      this.event('channel', { channelId: id }, { members: 'added' });
    });
    return added;
  }
  removeMember(id: string, agentId: string) {
    this.group(id);
    if (agentId === ADMIN_ID || !this.isMember(id, agentId))
      throw new HttpError(404, '该 Agent 不在群中');
    this.change(() => {
      this.db
        .delete(channelMembers)
        .where(and(eq(channelMembers.channelId, id), eq(channelMembers.participantId, agentId)))
        .run();
      this.dropChannelDeliveries(id, agentId, 'Agent 已移出群聊。');
      this.systemMessage(id, `Admin 将 ${this.agentName(agentId)} 移出了群聊。`);
      this.event('channel', { channelId: id }, { members: 'removed' });
    });
  }
  dropChannelDeliveries(channelId: string, agentId: string, reason: string): void {
    this.change(() => {
      this.db
        .delete(attention)
        .where(and(eq(attention.channelId, channelId), eq(attention.agentId, agentId)))
        .run();
      this.dropDeliveries(
        and(eq(deliveries.channelId, channelId), eq(deliveries.agentId, agentId)),
        reason,
      );
    });
  }

  // Messages

  private deliveryEvents(
    rows: (MessageRef & { agentId: string })[],
    status: DeliveryStatus,
    data: IslesEvent['data'] = {},
  ) {
    const affected = new Map<string, { agentId: string; channelId: string; seqs: number[] }>();
    for (const { agentId, channelId, seq } of rows) {
      const key = `${agentId}:${channelId}`;
      const entry = affected.get(key) ?? { agentId, channelId, seqs: [] };
      entry.seqs.push(seq);
      affected.set(key, entry);
    }
    for (const { agentId, channelId, seqs } of affected.values())
      this.event('delivery', { agentId, channelId }, { ...data, status, seqs });
  }
  private dropDeliveries(scope: SQL | undefined, reason: string): void {
    if (!scope) throw new Error('Delivery cancellation requires a scope.');
    const dropped = this.db
      .update(deliveries)
      .set({ status: 'dropped', reason, updatedAt: now() })
      .where(and(scope, inArray(deliveries.status, ['pending', 'in_flight', 'folded'])))
      .returning(deliveryAddress)
      .all();
    this.deliveryEvents(dropped, 'dropped', { reason });
  }

  private writableChannel(channelId: string): ChannelRecord {
    const channel = this.getChannel(channelId);
    if (channel.kind === 'group' && this.groupDeletedAt(channelId))
      throw new HttpError(409, '群聊已删除，历史只读');
    if (channel.agentId && this.getAgent(channel.agentId).lifecycle === 'deleted')
      throw new HttpError(409, '该 Agent 已删除，私聊历史只读');
    return channel;
  }

  getImage(id: string): ImageRecord;
  getImage(channelId: string, id: string): ImageRecord;
  getImage(channelOrId: string, id?: string): ImageRecord {
    const image = this.db
      .select()
      .from(imageAssets)
      .where(
        id === undefined
          ? eq(imageAssets.id, channelOrId)
          : and(eq(imageAssets.id, id), eq(imageAssets.channelId, channelOrId)),
      )
      .get();
    if (!image) throw new HttpError(404, '图片不存在');
    return image;
  }

  findImage(channelId: string, sha256: string, name: string): ImageRecord | undefined {
    return this.db
      .select()
      .from(imageAssets)
      .where(
        and(
          eq(imageAssets.channelId, channelId),
          eq(imageAssets.sha256, sha256),
          eq(imageAssets.name, name),
        ),
      )
      .get();
  }

  registerImage(input: Omit<ImageRecord, 'createdAt'>): ImageRecord {
    const image = { ...input, createdAt: now() };
    if (!imageSchema.safeParse(image).success || !/^[a-f0-9]{64}$/.test(image.sha256))
      throw new HttpError(400, '图片信息无效');
    return this.change(() => {
      this.writableChannel(image.channelId);
      this.db
        .insert(imageAssets)
        .values(image)
        .onConflictDoNothing({
          target: [imageAssets.channelId, imageAssets.sha256, imageAssets.name],
        })
        .run();
      return this.findImage(image.channelId, image.sha256, image.name)!;
    });
  }

  private messageImages(rows: (typeof messages.$inferSelect)[]): Map<string, MessageImage> {
    const ids = [...new Set(rows.flatMap((row) => row.imageIds))];
    const images = new Map<string, MessageImage>();
    // Bound each query's parameter count for histories with many images.
    for (let index = 0; index < ids.length; index += QUERY_CHUNK_SIZE) {
      for (const image of this.db
        .select({
          id: imageAssets.id,
          channelId: imageAssets.channelId,
          name: imageAssets.name,
          mimeType: imageAssets.mimeType,
          size: imageAssets.size,
          width: imageAssets.width,
          height: imageAssets.height,
          createdAt: imageAssets.createdAt,
        })
        .from(imageAssets)
        .where(inArray(imageAssets.id, ids.slice(index, index + QUERY_CHUNK_SIZE)))
        .all())
        images.set(image.id, image);
    }
    return images;
  }

  /** All formal history in one read snapshot; exporting does not acknowledge deliveries. */
  chatExportSnapshot(channelId: string): ChatExportSnapshot {
    return this.database.sqlite.transaction(() => {
      const channel = this.getChannel(channelId);
      const exportedAt = now();
      const rows = this.db
        .select()
        .from(messages)
        .where(
          and(eq(messages.channelId, channelId), lte(messages.seq, channel.nextMessageSeq - 1)),
        )
        .orderBy(asc(messages.seq))
        .all();
      return {
        channel: {
          id: channel.id,
          platform: channel.platform,
          kind: channel.kind,
          name: channel.name,
          agentId: channel.agentId,
        },
        exportedAt,
        participants: this.listLabelParticipants(),
        messages: this.withImages(rows).map(
          ({
            seq,
            senderKind,
            senderName,
            senderId,
            body,
            replyTo,
            mentions,
            images,
            createdAt,
          }) => ({
            seq,
            senderKind,
            senderName,
            senderId,
            body,
            replyTo,
            mentions,
            images,
            createdAt,
          }),
        ),
      };
    })();
  }

  private withImages(rows: (typeof messages.$inferSelect)[]): Omit<Message, 'deliveries'>[] {
    const images = this.messageImages(rows);
    const senderIds = [...new Set(rows.map((row) => row.senderId))];
    const senders = new Map<string, Participant>();
    for (let index = 0; index < senderIds.length; index += QUERY_CHUNK_SIZE)
      for (const sender of this.db
        .select()
        .from(participants)
        .where(inArray(participants.id, senderIds.slice(index, index + QUERY_CHUNK_SIZE)))
        .all())
        senders.set(sender.id, sender);
    return rows.map(({ imageIds, ...row }) => {
      const sender = senders.get(row.senderId);
      if (!sender) throw new Error('Missing message participant ' + row.senderId);
      return {
        ...row,
        senderKind: sender.kind,
        senderName: sender.displayName,
        images: imageIds.map((id) => {
          const image = images.get(id);
          if (!image || image.channelId !== row.channelId)
            throw new Error('Invalid image reference ' + id + ' in message ' + messageKey(row));
          return image;
        }),
      };
    });
  }
  private withDeliveries(rows: (typeof messages.$inferSelect)[]): StoredMessage[] {
    if (!rows.length) return [];
    const byMessage = new Map<string, Delivery[]>();
    const outbound = new Map<string, NonNullable<Message['outbound']>>();
    for (let index = 0; index < rows.length; index += QUERY_CHUNK_SIZE) {
      const page = rows.slice(index, index + QUERY_CHUNK_SIZE);
      for (const { mode, channelId, seq, ...row } of this.db
        .select({
          ...deliveryAddress,
          mode: deliveries.mode,
          status: deliveries.status,
          reason: deliveries.reason,
          runId: deliveries.runId,
          turnId: deliveries.turnId,
          steerId: deliveries.steerId,
        })
        .from(deliveries)
        .where(messageReferences(page))
        .all()) {
        const key = messageKey({ channelId, seq });
        const entries = byMessage.get(key) ?? [];
        entries.push({ ...row, ...(mode !== null && { mode }) });
        byMessage.set(key, entries);
      }
      for (const job of this.db
        .select({
          channelId: outboundMessages.channelId,
          seq: outboundMessages.seq,
          accountId: outboundMessages.accountId,
          status: outboundMessages.status,
          externalMessageIds: outboundMessages.externalMessageIds,
          attempts: outboundMessages.attempts,
          error: outboundMessages.error,
        })
        .from(outboundMessages)
        .where(messageReferences(page, outboundMessages))
        .all())
        outbound.set(messageKey(job), job);
    }
    return this.withImages(rows).map((row) => {
      const key = messageKey(row);
      const receipts = byMessage.get(key) ?? [];
      const job = outbound.get(key);
      return {
        ...row,
        deliveries: receipts,
        ...(job && { outbound: job }),
        ...(receipts.length > 0 && {
          readSummary: {
            total: receipts.length,
            seen: receipts.filter((delivery) => delivery.status === 'seen').length,
            needsAttention: receipts.filter(
              (delivery) => delivery.status === 'unknown' || delivery.status === 'rejected',
            ).length,
          },
        }),
      };
    });
  }
  getMessage(channelId: string, seq: number): StoredMessage {
    const row = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq)))
      .get();
    if (!row) throw new HttpError(404, '消息不存在');
    return this.withDeliveries([row])[0]!;
  }
  listMessages(
    channelId: string,
    query: { after?: number; before?: number; seqs?: number[]; limit?: number } = {},
  ): StoredMessage[] {
    this.getChannel(channelId);
    const predicates = [eq(messages.channelId, channelId)];
    if (query.after !== undefined) predicates.push(gt(messages.seq, query.after));
    if (query.before !== undefined) predicates.push(lt(messages.seq, query.before));
    if (query.seqs !== undefined) predicates.push(inArray(messages.seq, query.seqs));
    const recent = query.after === undefined;
    const rows = this.db
      .select()
      .from(messages)
      .where(and(...predicates))
      .orderBy(recent ? desc(messages.seq) : asc(messages.seq))
      .limit(query.limit ?? 100)
      .all();
    return this.withDeliveries(recent ? rows.reverse() : rows);
  }
  /** Record only the messages actually returned, without changing existing run outcomes. */
  private recordReceipt(agentId: string, refs: MessageRef[]) {
    refs = refs.filter(
      (ref) => !this.groupDeletedAt(ref.channelId) && this.isMember(ref.channelId, agentId),
    );
    if (!refs.length) return;
    const updated = this.db
      .update(deliveries)
      .set({ status: 'seen', mode: 'mcp', reason: null, updatedAt: now() })
      .where(
        and(
          eq(deliveries.agentId, agentId),
          messageReferences(refs),
          inArray(deliveries.status, ['pending', 'folded']),
        ),
      )
      .returning(deliveryAddress)
      .all();
    this.deliveryEvents(updated, 'seen', { mode: 'mcp' });
  }
  markMessagesReceived(agentId: string, refs: MessageRef[]) {
    this.change(() => this.recordReceipt(agentId, refs));
  }
  /** Pull pending messages into the current native turn. */
  receiveMessages(
    agentId: string,
    query: { channelId?: string | undefined; platform?: string | undefined; limit: number },
    acknowledge = true,
  ): { input: ClaimedChannel[]; hasMore: boolean } {
    return this.change(() => {
      const rows = this.db
        .select({ message: messages, channel: channels })
        .from(deliveries)
        .innerJoin(messages, deliveryMessageJoin)
        .innerJoin(channels, eq(deliveries.channelId, channels.id))
        .innerJoin(
          channelMembers,
          and(eq(channelMembers.channelId, channels.id), eq(channelMembers.participantId, agentId)),
        )
        .where(
          and(
            eq(deliveries.agentId, agentId),
            eq(deliveries.status, 'pending'),
            this.liveChannel(),
            query.channelId === undefined ? undefined : eq(channels.id, query.channelId),
            query.platform === undefined ? undefined : eq(channels.platform, query.platform),
          ),
        )
        .orderBy(asc(messages.createdAt), asc(channels.id), asc(messages.seq))
        .limit(query.limit + 1)
        .all();
      const candidates = rows.slice(0, query.limit);
      const page = candidates.slice(
        0,
        takeMessagesWithinImageBudget(this.withImages(candidates.map((r) => r.message))).length,
      );
      if (acknowledge)
        this.recordReceipt(
          agentId,
          page.map((r) => r.message),
        );
      const byChannel = new Map<string, ClaimedChannel>();
      const received = this.withDeliveries(page.map((r) => r.message));
      page.forEach(({ channel }, index) => {
        const entry = byChannel.get(channel.id) ?? { channel, messages: [], skipped: 0 };
        entry.messages.push(received[index]!);
        byChannel.set(channel.id, entry);
      });
      return { input: [...byChannel.values()], hasMore: rows.length > page.length };
    });
  }
  /** Persist trusted Core input within a transaction. */
  insertMessage(
    channelId: string,
    senderId: string,
    input: MessageInput,
    recipients: string[],
  ): StoredMessage {
    return this.change(() => {
      const seq = this.db
        .update(channels)
        .set({ nextMessageSeq: sql`${channels.nextMessageSeq} + 1` })
        .where(eq(channels.id, channelId))
        .returning({ seq: sql<number>`${channels.nextMessageSeq} - 1` })
        .get()!.seq;
      const message = {
        channelId,
        seq,
        senderId,
        body: input.body,
        clientId: input.clientId,
        replyTo: input.replyTo ?? null,
        mentions: input.mentions ?? [],
        imageIds: input.imageIds ?? [],
        createdAt: now(),
      };
      this.db.insert(messages).values(message).run();
      const channel = this.getChannel(channelId);
      this.event('message', { channelId, agentId: channel.agentId }, { seq, senderId });
      this.addMessageDeliveries(message, recipients);
      return this.withDeliveries([message])[0]!;
    });
  }
  addMessageDelivery(channelId: string, seq: number, agentId: string): boolean {
    return this.change(() => {
      const message = this.db
        .select({ senderId: messages.senderId })
        .from(messages)
        .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq)))
        .get();
      if (!message) throw new Error('Delivery requires an existing message.');
      return this.addMessageDeliveries({ channelId, seq, ...message }, [agentId]) > 0;
    });
  }
  private addMessageDeliveries(
    message: MessageRef & { senderId: string },
    agentIds: string[],
  ): number {
    const recipients = [...new Set(agentIds)].filter((agentId) => agentId !== message.senderId);
    if (!recipients.length) return 0;
    const { seq, channelId } = message;
    const updatedAt = now();
    const inserted = this.db
      .insert(deliveries)
      .values(
        recipients.map((agentId) => ({
          seq,
          agentId,
          channelId,
          status: 'pending' as const,
          updatedAt,
        })),
      )
      .onConflictDoNothing()
      .returning(deliveryAddress)
      .all();
    this.deliveryEvents(inserted, 'pending');
    return inserted.length;
  }
  systemMessage(
    channelId: string,
    body: string,
    recipientIds: string[] = this.memberIds(channelId),
  ) {
    return this.insertMessage(channelId, SYSTEM_ID, { body, clientId: randomUUID() }, recipientIds);
  }
  saveMessage(channelId: string, sender: Sender, input: MessageInput): StoredMessage {
    return this.change(() => {
      const channel = this.writableChannel(channelId);
      const senderId = sender.type === 'admin' ? ADMIN_ID : sender.id;
      if (sender.type === 'admin') this.requireIslesChannel(channel);
      if (sender.type === 'agent' && !this.isMember(channelId, sender.id))
        throw new HttpError(403, '只能在自己所在的频道发言');
      const members = new Set(
        this.db
          .select({ id: channelMembers.participantId })
          .from(channelMembers)
          .where(eq(channelMembers.channelId, channelId))
          .all()
          .map((row) => row.id),
      );
      const mentions = [...new Set(input.mentions ?? [])].filter((m) => m !== senderId);
      if (mentions.some((m) => !members.has(m))) throw new HttpError(400, '只能 @ 该频道的成员');
      const imageIds = input.imageIds ?? [];
      if (!input.body.trim() && !imageIds.length) throw new HttpError(400, '请输入消息或添加图片');
      if (imageIds.length > MAX_MESSAGE_IMAGES)
        throw new HttpError(400, '每条消息最多添加 4 张图片');
      if (new Set(imageIds).size !== imageIds.length) throw new HttpError(400, '请移除重复图片');
      for (const id of imageIds) {
        const image = this.db.select().from(imageAssets).where(eq(imageAssets.id, id)).get();
        if (!image || image.channelId !== channelId)
          throw new HttpError(400, '请选择当前频道的图片');
      }
      const existing = this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            eq(messages.senderId, senderId),
            eq(messages.clientId, input.clientId),
          ),
        )
        .get();
      if (existing) {
        if (
          existing.body !== input.body ||
          existing.replyTo !== (input.replyTo ?? null) ||
          JSON.stringify(existing.mentions) !== JSON.stringify(mentions) ||
          JSON.stringify(existing.imageIds) !== JSON.stringify(imageIds)
        )
          throw new HttpError(409, '去重标识已用于不同内容');
        return this.withDeliveries([existing])[0]!;
      }
      if (input.replyTo) {
        const parent = this.db
          .select()
          .from(messages)
          .where(and(eq(messages.channelId, channelId), eq(messages.seq, input.replyTo)))
          .get();
        if (!parent || parent.channelId !== channel.id)
          throw new HttpError(400, '只能回复同一频道中的消息');
      }
      return this.insertMessage(
        channelId,
        senderId,
        { ...input, mentions, imageIds },
        this.memberIds(channelId),
      );
    });
  }

  // Scheduling

  getAttention(agentId: string, channelId: string): Attention {
    const row = this.db
      .select()
      .from(attention)
      .where(and(eq(attention.agentId, agentId), eq(attention.channelId, channelId)))
      .get();
    return effectiveAttention(agentId, channelId, row, now());
  }
  listAttention(): Attention[] {
    const at = now();
    return this.db
      .select({ agentId: agents.id, channelId: channels.id, setting: attention })
      .from(channelMembers)
      .innerJoin(channels, eq(channelMembers.channelId, channels.id))
      .innerJoin(agents, eq(channelMembers.participantId, agents.id))
      .leftJoin(
        attention,
        and(eq(attention.agentId, agents.id), eq(attention.channelId, channels.id)),
      )
      .where(and(ne(agents.lifecycle, 'deleted'), this.liveChannel()))
      .all()
      .map(({ agentId, channelId, setting }) =>
        effectiveAttention(agentId, channelId, setting, at),
      );
  }
  setAttention(
    agentId: string,
    channelId: string,
    level: Attention['level'],
    until?: string | null,
    updatedBy: Attention['updatedBy'] = 'admin',
  ): Attention {
    return this.change(() => {
      const channel = this.getChannel(channelId);
      this.getAgent(agentId);
      if (!this.isMember(channelId, agentId) || this.groupDeletedAt(channelId))
        throw new HttpError(403, '请选择该 Agent 所在的频道');
      const time = Date.now();
      const expiry = until ? Date.parse(until) : NaN;
      if (level === 'mentions') {
        if (channel.kind === 'direct') throw new HttpError(400, '私聊始终接收全部消息');
        if (!Number.isFinite(expiry) || expiry <= time || expiry - time > MAX_MUTE_MS)
          throw new HttpError(400, '请设置未来 24 小时内的免打扰到期时间');
      }
      const updatedAt = new Date(time).toISOString();
      this.restoreExpiredAttention(updatedAt);
      const setting = {
        level,
        until: level === 'mentions' ? new Date(expiry).toISOString() : null,
        updatedBy,
      };
      this.db
        .insert(attention)
        .values({ ...setting, channelId, agentId, updatedAt })
        .onConflictDoUpdate({
          target: [attention.channelId, attention.agentId],
          set: { ...setting, updatedAt },
        })
        .run();
      this.event('attention', { agentId, channelId }, setting);
      return { channelId, agentId, ...setting };
    });
  }
  nextAttentionExpiry(): string | null {
    return (
      this.db
        .select({ until: attention.until })
        .from(attention)
        .where(eq(attention.level, 'mentions'))
        .orderBy(asc(attention.until))
        .limit(1)
        .get()?.until ?? null
    );
  }
  restoreExpiredAttention(at = now()): void {
    if (
      !this.db
        .select({ agentId: attention.agentId })
        .from(attention)
        .where(and(eq(attention.level, 'mentions'), lte(attention.until, at)))
        .get()
    )
      return;
    this.change(() => {
      const expired = this.db
        .update(attention)
        .set({ level: 'all', until: null, restoredAt: sql`${attention.until}`, updatedAt: at })
        .where(and(eq(attention.level, 'mentions'), lte(attention.until, at)))
        .returning({ agentId: attention.agentId, channelId: attention.channelId })
        .all();
      for (const scope of expired)
        this.event('attention', scope, { level: 'all', until: null, restored: true });
    });
  }
  attentionNotices(agentId: string): AttentionNotice[] {
    const at = now();
    const rows = this.db
      .select()
      .from(attention)
      .innerJoin(channels, eq(attention.channelId, channels.id))
      .innerJoin(
        channelMembers,
        and(eq(channelMembers.channelId, channels.id), eq(channelMembers.participantId, agentId)),
      )
      .where(and(eq(attention.agentId, agentId), this.liveChannel()))
      .orderBy(asc(channels.createdAt), asc(channels.id))
      .all();
    const notices: AttentionNotice[] = [];
    for (const { attention: row } of rows) {
      const { channelId, until } = row;
      const expiredAt = until && until <= at ? until : row.restoredAt;
      if (expiredAt) notices.push({ channelId, level: 'all', restored: true, expiredAt });
      if (until && until > at)
        notices.push({
          channelId,
          level: 'mentions',
          until,
          unread: this.unreadCount(agentId, channelId),
        });
    }
    return notices;
  }
  acknowledgeAttention(agentId: string, notices: AttentionNotice[]): void {
    this.change(() => {
      this.restoreExpiredAttention();
      for (const notice of notices) {
        if (notice.level === 'mentions') continue;
        this.db
          .update(attention)
          .set({ restoredAt: null })
          .where(
            and(
              eq(attention.agentId, agentId),
              eq(attention.channelId, notice.channelId),
              eq(attention.restoredAt, notice.expiredAt),
            ),
          )
          .run();
      }
    });
  }
  unreadCount(agentId: string, channelId: string): number {
    return this.db
      .select({ count: sql<number>`count(*)` })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .where(
        and(
          eq(deliveries.agentId, agentId),
          eq(deliveries.channelId, channelId),
          eq(deliveries.status, 'pending'),
          ne(messages.senderId, SYSTEM_ID),
        ),
      )
      .get()!.count;
  }

  /** Include pending messages in paused channels and native admissions in flight. */
  pendingMessageCount(agentId: string): number {
    return this.db
      .select({ count: sql<number>`count(*)` })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(channels, eq(deliveries.channelId, channels.id))
      .where(
        and(
          eq(deliveries.agentId, agentId),
          inArray(deliveries.status, ['pending', 'in_flight']),
          this.liveChannel(),
          ne(messages.senderId, SYSTEM_ID),
        ),
      )
      .get()!.count;
  }
  hasActiveRun(agentId: string): boolean {
    return Boolean(
      this.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.agentId, agentId), eq(runs.status, 'active')))
        .limit(1)
        .get(),
    );
  }
  private priorityMessage(agentId: string) {
    return sql<boolean>`(
      ${channels.kind} = 'direct'
      or ${messages.senderId} in (${ADMIN_ID}, ${SYSTEM_ID})
      or exists (select 1 from json_each(${messages.mentions}) where value = ${agentId})
      or ${exists(
        this.db
          .select({ seq: repliedMessage.seq })
          .from(repliedMessage)
          .where(
            and(
              eq(repliedMessage.channelId, messages.channelId),
              eq(repliedMessage.seq, messages.replyTo),
              eq(repliedMessage.senderId, agentId),
            ),
          ),
      )}
    )`;
  }
  private automaticEligibility(priority: SQL, at: string) {
    return and(
      eq(channels.paused, false),
      this.liveChannel(),
      or(
        priority,
        sql`not coalesce(${attention.level} = 'mentions' and ${attention.until} > ${at}, 0)`,
      ),
    );
  }
  private recipientMembership(agentId: string) {
    return and(
      eq(channelMembers.channelId, channels.id),
      eq(channelMembers.participantId, agentId),
    );
  }
  private attentionSetting(agentId: string) {
    return and(eq(attention.channelId, channels.id), eq(attention.agentId, agentId));
  }
  /** Return whether pending input warrants waking this Agent. */
  hasPendingMessages(agentId: string): boolean {
    return Boolean(
      this.db
        .select({ seq: deliveries.seq })
        .from(deliveries)
        .innerJoin(messages, deliveryMessageJoin)
        .innerJoin(channels, eq(deliveries.channelId, channels.id))
        .innerJoin(channelMembers, this.recipientMembership(agentId))
        .leftJoin(attention, this.attentionSetting(agentId))
        .where(
          and(
            eq(deliveries.agentId, agentId),
            eq(deliveries.status, 'pending'),
            this.automaticEligibility(this.priorityMessage(agentId), now()),
            ne(messages.senderId, SYSTEM_ID),
          ),
        )
        .limit(1)
        .get(),
    );
  }
  /** Initial turns and steering share the same selection and folding policy. */
  private selectAutomaticInput(agentId: string) {
    const at = now();
    this.restoreExpiredAttention(at);
    const priority = this.priorityMessage(agentId);
    const rows = this.db
      .select({ message: messages, channel: channels, priority })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(channels, eq(deliveries.channelId, channels.id))
      .innerJoin(channelMembers, this.recipientMembership(agentId))
      .leftJoin(attention, this.attentionSetting(agentId))
      .where(
        and(
          eq(deliveries.agentId, agentId),
          eq(deliveries.status, 'pending'),
          this.automaticEligibility(priority, at),
        ),
      )
      .orderBy(asc(channels.createdAt), asc(messages.seq))
      .all();
    if (!rows.some(({ message }) => message.senderId !== SYSTEM_ID)) return undefined;
    const byChannel = new Map<string, { channel: ChannelRecord; rows: typeof rows }>();
    for (const row of rows) {
      const entry = byChannel.get(row.channel.id) ?? { channel: row.channel, rows: [] };
      entry.rows.push(row);
      byChannel.set(row.channel.id, entry);
    }
    const included: (typeof messages.$inferSelect)[] = [];
    const skipped: MessageRef[] = [];
    const claims: { channel: ChannelRecord; refs: MessageRef[]; skipped: number }[] = [];
    const images = this.messageImages(rows.map((row) => row.message));
    let imageBytes = 0;
    let budgetFull = false;
    for (const { channel, rows: unread } of byChannel.values()) {
      const refs: (typeof messages.$inferSelect)[] = [];
      const skippedHere: MessageRef[] = [];
      const cutoff =
        unread.filter(({ message }) => message.senderId !== SYSTEM_ID).length - RECENT_PER_CHANNEL;
      let messageIndex = 0;
      unread.forEach(({ message, priority }) => {
        const recent = messageIndex >= cutoff;
        if (message.senderId !== SYSTEM_ID) messageIndex++;
        if (priority || recent) {
          const size = message.imageIds.reduce((total, id) => {
            const image = images.get(id);
            if (!image || image.channelId !== channel.id)
              throw new Error(
                'Invalid image reference ' + id + ' in message ' + messageKey(message),
              );
            return total + image.size;
          }, 0);
          if (!budgetFull && imageBytes + size <= MAX_READ_IMAGE_BYTES) {
            refs.push(message);
            imageBytes += size;
          } else {
            budgetFull = true;
          }
        } else {
          skippedHere.push(message);
        }
      });
      // Fold older unread only when the channel contributes messages to this input.
      if (!refs.length) continue;
      included.push(...refs);
      skipped.push(...skippedHere);
      claims.push({ channel, refs, skipped: skippedHere.length });
    }
    return { included, skipped, claims };
  }
  private markClaim(
    agentId: string,
    refs: MessageRef[],
    set: Partial<typeof deliveries.$inferInsert> & { status: DeliveryStatus },
  ) {
    const changed: (MessageRef & { agentId: string })[] = [];
    for (let index = 0; index < refs.length; index += QUERY_CHUNK_SIZE) {
      const page = refs.slice(index, index + QUERY_CHUNK_SIZE);
      changed.push(
        ...this.db
          .update(deliveries)
          .set({ ...set, updatedAt: now() })
          .where(
            and(
              eq(deliveries.agentId, agentId),
              eq(deliveries.status, 'pending'),
              messageReferences(page),
            ),
          )
          .returning(deliveryAddress)
          .all(),
      );
    }
    this.deliveryEvents(changed, set.status, {
      runId: set.runId ?? undefined,
      steerId: set.steerId ?? undefined,
      mode: set.mode ?? undefined,
    });
  }
  private claimedInput(
    selection: NonNullable<ReturnType<Store['selectAutomaticInput']>>,
  ): ClaimedChannel[] {
    const messagesByKey = new Map(
      this.withDeliveries(selection.included).map((m) => [messageKey(m), m]),
    );
    return selection.claims.map((claim) => ({
      channel: claim.channel,
      messages: claim.refs.map((m) => messagesByKey.get(messageKey(m))!),
      skipped: claim.skipped,
    }));
  }
  /** Atomically claim one initial input using the same policy as in-turn steering. */
  startRun(agentId: string, threadId: string): { run: Run; input: ClaimedChannel[] } | undefined {
    return this.change(() => {
      const selection = this.selectAutomaticInput(agentId);
      if (!selection) return undefined;
      const id = randomUUID();
      this.db
        .insert(runs)
        .values({
          id,
          agentId,
          threadId,
          inputRefs: selection.included.map(({ channelId, seq }) => ({ channelId, seq })),
          status: 'active',
          phase: 'starting',
          createdAt: now(),
        })
        .run();
      this.markClaim(agentId, selection.included, { status: 'in_flight', mode: 'turn', runId: id });
      this.markClaim(agentId, selection.skipped, { status: 'folded', runId: id });
      this.event('run', { agentId }, { runId: id, status: 'active', phase: 'starting' });
      return {
        run: this.getRun(id),
        input: this.claimedInput(selection),
      };
    });
  }
  findNativeRun(agentId: string, sessionId: string, turnId: string): Run | undefined {
    const row = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.agentId, agentId), eq(runs.threadId, sessionId), eq(runs.turnId, turnId)))
      .get();
    return row ? this.getRun(row.id) : undefined;
  }
  /** Record one native activity that began without a claimed Isles message. */
  observeRun(agentId: string, sessionId: string, turnId: string): Run {
    return this.change(() => {
      const existing = this.findNativeRun(agentId, sessionId, turnId);
      if (existing) return existing;
      const id = randomUUID();
      this.db
        .insert(runs)
        .values({
          id,
          agentId,
          threadId: sessionId,
          turnId,
          status: 'active',
          phase: 'running',
          createdAt: now(),
        })
        .run();
      this.event('run', { agentId }, { runId: id });
      return this.getRun(id);
    });
  }
  claimSteer(
    agentId: string,
    runId: string,
    turnId: string,
  ): { id: string; input: ClaimedChannel[] } | undefined {
    return this.change(() => {
      const agent = this.getAgent(agentId);
      const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !agent.steerEnabled ||
        agent.control !== 'running' ||
        agent.lifecycle !== 'active' ||
        agent.health !== 'ok' ||
        !run ||
        run.agentId !== agentId ||
        run.turnId !== turnId ||
        run.status !== 'active' ||
        run.phase === 'starting'
      )
        return undefined;
      const selection = this.selectAutomaticInput(agentId);
      if (!selection) return undefined;
      const id = randomUUID();
      // Persist only addressing metadata, never a second copy of message bodies or credentials.
      const refs = (items: MessageRef[]) => items.map(({ channelId, seq }) => ({ channelId, seq }));
      this.db
        .insert(steerBatches)
        .values({
          id,
          agentId,
          runId,
          turnId,
          status: 'pending',
          included: JSON.stringify(refs(selection.included)),
          skipped: JSON.stringify(refs(selection.skipped)),
          createdAt: now(),
        })
        .run();
      this.markClaim(agentId, selection.included, {
        status: 'in_flight',
        mode: 'steer',
        runId,
        turnId,
        steerId: id,
      });
      this.markClaim(agentId, selection.skipped, { status: 'folded', runId, turnId, steerId: id });
      return { id, input: this.claimedInput(selection) };
    });
  }
  getSteer(id: string) {
    const row = this.db.select().from(steerBatches).where(eq(steerBatches.id, id)).get();
    if (!row) throw new HttpError(404, 'Steer 批次不存在');
    return {
      ...row,
      included: JSON.parse(row.included) as MessageRef[],
      skipped: JSON.parse(row.skipped) as MessageRef[],
    };
  }
  private settleSteer(
    id: string,
    status: 'accepted' | 'rejected' | 'uncertain',
    error: string | null,
    delivery: 'seen' | 'pending' | 'dropped' | 'unknown' | 'rejected',
    acceptedRun?: { id: string; turnId: string },
  ) {
    const batch = this.getSteer(id);
    if (batch.status !== 'pending' && !(status === 'accepted' && batch.status === 'uncertain'))
      return;
    this.db
      .update(steerBatches)
      .set({ status, error, finishedAt: now() })
      .where(eq(steerBatches.id, id))
      .run();
    const batchDelivery = eq(deliveries.steerId, id);
    if (status === 'rejected')
      this.restoreClaim(and(batchDelivery, eq(deliveries.status, 'folded')), {
        runId: batch.runId,
        steerId: id,
      });
    if (delivery === 'pending') {
      this.restoreClaim(and(batchDelivery, eq(deliveries.status, 'in_flight')), {
        runId: batch.runId,
        steerId: id,
      });
      return;
    }
    const changed = this.db
      .update(deliveries)
      .set({
        status: delivery,
        reason: error ?? (delivery === 'seen' ? null : deliveryReasons[delivery]),
        ...(acceptedRun
          ? { mode: 'accepted', runId: acceptedRun.id, turnId: acceptedRun.turnId }
          : {}),
        updatedAt: now(),
      })
      .where(
        and(
          batchDelivery,
          eq(deliveries.mode, 'steer'),
          inArray(
            deliveries.status,
            status === 'accepted' ? ['in_flight', 'unknown', 'dropped', 'rejected'] : ['in_flight'],
          ),
        ),
      )
      .returning(deliveryAddress)
      .all();
    this.deliveryEvents(changed, delivery, { runId: acceptedRun?.id ?? batch.runId, steerId: id });
  }
  acceptSteer(id: string, acceptedTurnId: string, acceptedRunId?: string) {
    this.change(() => {
      const batch = this.getSteer(id);
      if (batch.status === 'accepted' || batch.status === 'rejected') return;
      const original = this.getRun(batch.runId);
      const accepted = acceptedRunId ? this.getRun(acceptedRunId) : original;
      if (
        accepted.agentId !== batch.agentId ||
        accepted.threadId !== original.threadId ||
        accepted.turnId !== acceptedTurnId ||
        (!acceptedRunId && batch.turnId !== acceptedTurnId)
      )
        throw new HttpError(409, 'Steer 确认的原生 turn 与执行不符');
      this.settleSteer(id, 'accepted', null, 'seen', {
        id: accepted.id,
        turnId: acceptedTurnId,
      });
      if (accepted.id !== original.id) {
        this.event('run', { agentId: batch.agentId }, { runId: original.id });
        this.event('run', { agentId: batch.agentId }, { runId: accepted.id });
      }
    });
  }
  rejectSteer(id: string, error: string, outcome: 'pending' | 'rejected' = 'pending') {
    this.change(() => this.settleSteer(id, 'rejected', error, outcome));
  }
  uncertainSteer(id: string, error: string) {
    this.change(() => this.settleSteer(id, 'uncertain', error, 'unknown'));
  }
  private settlePendingSteers(
    runId: string,
    delivery: 'dropped' | 'unknown',
    error: string | null,
  ) {
    const batches = this.db
      .select({ id: steerBatches.id })
      .from(steerBatches)
      .where(and(eq(steerBatches.runId, runId), eq(steerBatches.status, 'pending')))
      .all();
    for (const batch of batches) this.settleSteer(batch.id, 'uncertain', error, delivery);
  }

  private restoreClaim(scope: SQL | undefined, eventData: IslesEvent['data'] = {}): void {
    if (!scope) throw new Error('Delivery restoration requires a scope.');
    const liveMember = exists(
      this.db
        .select({ id: channels.id })
        .from(channels)
        .innerJoin(
          channelMembers,
          and(
            eq(channelMembers.channelId, channels.id),
            eq(channelMembers.participantId, deliveries.agentId),
          ),
        )
        .where(and(eq(deliveries.channelId, channels.id), this.liveChannel())),
    );
    const restored = this.db
      .update(deliveries)
      .set({
        status: 'pending',
        mode: null,
        reason: null,
        runId: null,
        turnId: null,
        steerId: null,
        updatedAt: now(),
      })
      .where(and(scope, liveMember))
      .returning(deliveryAddress)
      .all();
    this.deliveryEvents(restored, 'pending', eventData);
  }
  private initialRunDeliveries(runId: string) {
    return and(eq(deliveries.runId, runId), isNull(deliveries.steerId));
  }
  /** Restore only input that never crossed the native submission boundary. */
  requeueRunInput(runId: string): void {
    this.change(() => {
      this.getRun(runId);
      this.restoreClaim(
        and(this.initialRunDeliveries(runId), inArray(deliveries.status, ['in_flight', 'folded'])),
        { runId },
      );
    });
  }
  requeueUnsupportedImageDeliveries(agentId: string): void {
    this.change(() => {
      const agent = this.getAgent(agentId);
      if (!agent.threadId || agent.lifecycle === 'deleted') return;
      const failedRuns = this.db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.agentId, agentId),
            eq(runs.threadId, agent.threadId),
            ne(runs.rejectedImageModel, agent.model),
          ),
        );
      this.restoreClaim(
        and(
          eq(deliveries.agentId, agentId),
          eq(deliveries.status, 'rejected'),
          inArray(deliveries.runId, failedRuns),
        ),
      );
    });
  }

  /** Check that every selected delivery still belongs to this run and a live membership. */
  isRunInputPending(runId: string, refs: MessageRef[], steerId?: string): boolean {
    const run = this.db
      .select({ agentId: runs.agentId })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    if (!run) throw new HttpError(404, '执行不存在');
    if (!refs.length) return true;
    const found = this.db
      .select({ channelId: deliveries.channelId, seq: deliveries.seq })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(channels, eq(deliveries.channelId, channels.id))
      .innerJoin(channelMembers, this.recipientMembership(run.agentId))
      .leftJoin(attention, this.attentionSetting(run.agentId))
      .where(
        and(
          eq(deliveries.agentId, run.agentId),
          eq(deliveries.runId, runId),
          eq(deliveries.status, 'in_flight'),
          eq(deliveries.mode, steerId === undefined ? 'turn' : 'steer'),
          steerId === undefined ? isNull(deliveries.steerId) : eq(deliveries.steerId, steerId),
          messageReferences(refs),
          this.automaticEligibility(this.priorityMessage(run.agentId), now()),
        ),
      )
      .all();
    const keys = new Set(found.map(messageKey));
    return refs.every((ref) => keys.has(messageKey(ref)));
  }

  acceptRun(runId: string, turnId: string) {
    this.change(() => {
      const run = this.getRun(runId);
      if (run.turnId && run.turnId !== turnId)
        throw new HttpError(409, '输入确认的原生 turn 与执行不符');
      this.db
        .update(runs)
        .set({
          turnId,
          ...(run.status === 'active'
            ? { phase: run.phase === 'waiting' ? ('waiting' as const) : ('running' as const) }
            : {}),
        })
        .where(eq(runs.id, runId))
        .run();
      const accepted = this.db
        .update(deliveries)
        .set({ turnId, status: 'seen', mode: 'accepted', reason: null, updatedAt: now() })
        .where(
          and(
            this.initialRunDeliveries(runId),
            eq(deliveries.mode, 'turn'),
            inArray(deliveries.status, ['in_flight', 'unknown', 'dropped', 'rejected']),
          ),
        )
        .returning(deliveryAddress)
        .all();
      this.deliveryEvents(accepted, 'seen', { runId, mode: 'accepted' });
      this.event('run', { agentId: run.agentId }, { runId });
    });
  }
  setRunPhase(runId: string, phase: NonNullable<Run['phase']>): void {
    this.change(() => {
      const updated = this.db
        .update(runs)
        .set({ phase })
        .where(and(eq(runs.id, runId), eq(runs.status, 'active'), ne(runs.phase, phase)))
        .returning({ agentId: runs.agentId })
        .get();
      if (updated) this.event('run', updated, { runId, phase });
    });
  }
  finishRun(
    runId: string,
    status: Exclude<RunStatus, 'active'>,
    delivery: 'rejected' | 'dropped' | 'unknown',
    error: string | null = null,
    rejectedImageModel?: string,
  ) {
    this.change(() => {
      const run = this.getRun(runId);
      // Completion cannot acknowledge a pending steer. Stop/shutdown must settle it,
      // including when the native completion arrived before its submission ACK.
      if (status === 'interrupted' || status === 'unknown')
        this.settlePendingSteers(runId, 'unknown', error);
      if (run.finishedAt) return;
      this.db
        .update(runs)
        .set({ status, phase: null, error, rejectedImageModel, finishedAt: now() })
        .where(eq(runs.id, runId))
        .run();
      const finished = this.db
        .update(deliveries)
        .set({ status: delivery, reason: error ?? deliveryReasons[delivery], updatedAt: now() })
        .where(and(this.initialRunDeliveries(runId), eq(deliveries.status, 'in_flight')))
        .returning(deliveryAddress)
        .all();
      if (delivery === 'rejected')
        this.restoreClaim(and(this.initialRunDeliveries(runId), eq(deliveries.status, 'folded')), {
          runId,
        });
      this.expirePendingQuestions(eq(questions.runId, runId));
      this.event('run', { agentId: run.agentId }, { runId, status });
      this.deliveryEvents(finished, delivery, { runId });
    });
  }
  /** Admin decision for a delivery whose native outcome was rejected or unknown. */
  resolveDelivery(
    channelId: string,
    seq: number,
    agentId: string,
    action: 'redeliver' | 'dismiss',
  ): void {
    this.change(() => {
      const status = action === 'redeliver' ? 'pending' : 'dropped';
      const resolved = this.db
        .update(deliveries)
        .set({
          status,
          mode: null,
          reason: action === 'dismiss' ? 'Admin 已处理。' : null,
          runId: null,
          turnId: null,
          steerId: null,
          updatedAt: now(),
        })
        .where(
          and(
            eq(deliveries.channelId, channelId),
            eq(deliveries.seq, seq),
            eq(deliveries.agentId, agentId),
            inArray(deliveries.status, ['rejected', 'unknown']),
          ),
        )
        .returning(deliveryAddress)
        .all();
      if (!resolved.length) throw new HttpError(409, '请选择投递失败或待核对的消息');
      this.deliveryEvents(resolved, status);
    });
  }
  /** Admin confirmation that an unknown run has ended. */
  resolveRun(agentId: string, runId: string): void {
    this.change(() => {
      const resolved = this.db
        .update(runs)
        .set({ status: 'interrupted' })
        .where(and(eq(runs.id, runId), eq(runs.agentId, agentId), eq(runs.status, 'unknown')))
        .returning({ id: runs.id })
        .get();
      if (!resolved) throw new HttpError(409, '请选择待核对的执行');
      this.event('run', { agentId }, { runId, status: 'interrupted' });
    });
  }
  getRun(id: string): Run {
    const row = this.db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        threadId: runs.threadId,
        turnId: runs.turnId,
        status: runs.status,
        phase: runs.phase,
        error: runs.error,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
        inputRefs: runs.inputRefs,
      })
      .from(runs)
      .where(eq(runs.id, id))
      .get();
    if (!row) throw new HttpError(404, '执行不存在');
    const { inputRefs, ...run } = row;
    const inputs: Run['inputs'] = [];
    const added = new Set<string>();
    const add = (ref: MessageRef) => {
      const key = messageKey(ref);
      if (added.has(key)) return;
      added.add(key);
      const group = inputs.find((input) => input.channelId === ref.channelId);
      if (group) group.messageSeqs.push(ref.seq);
      else inputs.push({ channelId: ref.channelId, messageSeqs: [ref.seq] });
    };
    for (const ref of inputRefs) add(ref);
    for (const d of this.db
      .select({
        channelId: deliveries.channelId,
        seq: deliveries.seq,
        steerId: deliveries.steerId,
        included: steerBatches.included,
      })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .leftJoin(steerBatches, eq(steerBatches.id, deliveries.steerId))
      .where(and(eq(deliveries.runId, id), sql`${deliveries.steerId} is not null`))
      .orderBy(asc(messages.createdAt), asc(messages.seq))
      .all()) {
      if (
        d.steerId &&
        !(JSON.parse(d.included ?? '[]') as MessageRef[]).some(
          (ref) => messageKey(ref) === messageKey(d),
        )
      )
        continue;
      add(d);
    }
    const items = this.db
      .select({
        id: runItems.id,
        type: runItems.type,
        status: runItems.status,
        text: runItems.text,
      })
      .from(runItems)
      .where(eq(runItems.runId, id))
      .all();
    return { ...run, inputs, items };
  }
  /** Complete snapshots share one transaction and one execution notification. */
  updateItems(runId: string, items: RunItem[]) {
    if (!items.length) return;
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) throw new HttpError(404, '执行不存在');
    if (run.finishedAt) return;
    this.change(() => {
      for (const item of items) {
        const text = item.text.slice(-128_000);
        this.db
          .insert(runItems)
          .values({ ...item, text, key: `${runId}:${item.id}`, runId })
          .onConflictDoUpdate({ target: runItems.key, set: { ...item, text } })
          .run();
      }
      this.event('run', { agentId: run.agentId }, { runId });
    });
  }

  // Native questions

  private expirePendingQuestions(scope: SQL): void {
    const expired = this.db
      .update(questions)
      .set({ status: 'expired' })
      .where(and(scope, eq(questions.status, 'pending')))
      .returning({ questionId: questions.id, agentId: questions.agentId, runId: questions.runId })
      .all();
    for (const { agentId, ...data } of expired)
      this.event('question', { agentId }, { ...data, status: 'expired' });
  }
  createQuestion(
    agentId: string,
    runId: string,
    turnId: string,
    nativeRequestId: string | number,
    definition: QuestionDefinition[],
  ) {
    return this.change(() => {
      const id = randomUUID();
      this.db
        .insert(questions)
        .values({
          id,
          agentId,
          runId,
          turnId,
          nativeRequestId: JSON.stringify(nativeRequestId),
          definition: JSON.stringify(definition),
          status: 'pending',
          createdAt: now(),
        })
        .run();
      this.setRunPhase(runId, 'waiting');
      this.event('question', { agentId }, { questionId: id, runId, status: 'pending' });
      return id;
    });
  }
  getQuestion(id: string) {
    const row = this.db.select().from(questions).where(eq(questions.id, id)).get();
    if (!row) throw new HttpError(404, '问题不存在');
    return { ...row, questions: JSON.parse(row.definition) as QuestionDefinition[] };
  }
  answerQuestion(id: string, answers: QuestionAnswer) {
    this.change(() => {
      const q = this.getQuestion(id);
      const saved = structuredClone(answers);
      for (const question of q.questions)
        if (question.isSecret) saved.answers[question.id] = { answers: ['[redacted]'] };
      this.db
        .update(questions)
        .set({ status: 'answered', answer: JSON.stringify(saved) })
        .where(eq(questions.id, id))
        .run();
      const pending = this.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, q.runId), eq(questions.status, 'pending')))
        .get();
      if (!pending) this.setRunPhase(q.runId, 'running');
      this.event(
        'question',
        { agentId: q.agentId },
        { questionId: id, runId: q.runId, status: 'answered' },
      );
    });
  }
  /** A native phase can release an interaction while its public execution continues. */
  expireQuestion(id: string) {
    const question = this.getQuestion(id);
    if (question.status !== 'pending') return;
    this.change(() => {
      this.db.update(questions).set({ status: 'expired' }).where(eq(questions.id, id)).run();
      const pending = this.db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.runId, question.runId), eq(questions.status, 'pending')))
        .limit(1)
        .get();
      if (!pending) this.setRunPhase(question.runId, 'running');
      this.event(
        'question',
        { agentId: question.agentId },
        { questionId: id, runId: question.runId, status: 'expired' },
      );
    });
  }
  private pendingQuestions(agentIds: string[]): UserQuestion[] {
    if (!agentIds.length) return [];
    return this.db
      .select({
        id: questions.id,
        agentId: questions.agentId,
        runId: questions.runId,
        status: questions.status,
        definition: questions.definition,
        createdAt: questions.createdAt,
      })
      .from(questions)
      .where(and(inArray(questions.agentId, agentIds), eq(questions.status, 'pending')))
      .orderBy(asc(questions.createdAt))
      .all()
      .map(({ definition, ...q }) => ({
        ...q,
        questions: JSON.parse(definition) as QuestionDefinition[],
      }));
  }

  // Snapshots

  listPending(): PendingItem[] {
    const liveAgents = this.db
      .select({ id: agents.id })
      .from(agents)
      .where(ne(agents.lifecycle, 'deleted'));
    const items: PendingItem[] = [];
    for (const row of this.db
      .select({
        agentId: questions.agentId,
        questionId: questions.id,
        runId: questions.runId,
        createdAt: questions.createdAt,
      })
      .from(questions)
      .where(and(eq(questions.status, 'pending'), inArray(questions.agentId, liveAgents)))
      .all())
      items.push({ type: 'question', ...row });
    for (const row of this.db
      .select({
        ...deliveryAddress,
        status: deliveries.status,
        error: deliveries.reason,
        createdAt: deliveries.updatedAt,
      })
      .from(deliveries)
      .where(
        and(
          inArray(deliveries.status, PROBLEM_DELIVERY_STATUSES),
          inArray(deliveries.agentId, liveAgents),
        ),
      )
      .all()) {
      if (row.status === 'rejected' || row.status === 'unknown')
        items.push({ type: 'delivery', ...row, status: row.status });
    }
    for (const row of this.db
      .select({
        agentId: runs.agentId,
        runId: runs.id,
        error: runs.error,
        createdAt: runs.createdAt,
      })
      .from(runs)
      .where(and(eq(runs.status, 'unknown'), inArray(runs.agentId, liveAgents)))
      .all())
      items.push({ type: 'run', ...row });
    for (const row of this.db
      .select({
        agentId: accounts.agentId,
        channelId: outboundMessages.channelId,
        seq: outboundMessages.seq,
        accountId: outboundMessages.accountId,
        error: outboundMessages.error,
        status: outboundMessages.status,
        createdAt: outboundMessages.createdAt,
      })
      .from(outboundMessages)
      .innerJoin(accounts, eq(outboundMessages.accountId, accounts.id))
      .where(
        and(
          inArray(outboundMessages.status, PROBLEM_OUTBOUND_STATUSES),
          inArray(accounts.agentId, liveAgents),
        ),
      )
      .all()) {
      if (row.status === 'failed' || row.status === 'unknown')
        items.push({ type: 'outbound', ...row, status: row.status });
    }
    for (const row of this.db
      .select({
        agentId: accounts.agentId,
        accountId: accounts.id,
        error: accounts.error,
        createdAt: accounts.updatedAt,
      })
      .from(accounts)
      .where(
        and(
          eq(accounts.status, 'disconnected'),
          isNull(accounts.deletedAt),
          inArray(accounts.agentId, liveAgents),
        ),
      )
      .all())
      items.push({ type: 'account', ...row });
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  agentDetail(id: string): AgentDetail {
    const agent = this.publicAgent(id);
    const history = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.agentId, id))
      .orderBy(desc(runs.createdAt))
      .limit(30)
      .all();
    return {
      agent,
      contextUsage: this.contextUsage(id),
      pendingMessageCount: this.pendingMessageCount(id),
      runs: history.map((r) => this.getRun(r.id)),
      questions: this.pendingQuestions([id]),
      cursor: this.cursor(),
    };
  }
  channelDetail(id: string): ChannelDetail {
    const channel = this.publicChannel(id);
    return {
      channel,
      messages: this.listMessages(id),
      questions: this.pendingQuestions(this.memberIds(id)),
      cursor: this.cursor(),
    };
  }
  recoverOnBoot() {
    // Pending ACKs also exist after a normal native completion. They must never fall
    // through the active-run query and become eligible for redelivery.
    const pendingSteers = this.db
      .select({ id: steerBatches.id })
      .from(steerBatches)
      .where(eq(steerBatches.status, 'pending'))
      .all();
    this.change(() => {
      for (const batch of pendingSteers)
        this.settleSteer(
          batch.id,
          'uncertain',
          '服务在 steer 确认前退出，请核对原生执行结果。',
          'unknown',
        );
    });
    const active = this.db
      .select({ id: runs.id, agentId: runs.agentId })
      .from(runs)
      .where(eq(runs.status, 'active'))
      .all();
    for (const r of active) {
      if (this.getAgent(r.agentId).lifecycle === 'deleted') {
        this.finishRun(r.id, 'interrupted', 'dropped');
        continue;
      }
      this.finishRun(r.id, 'unknown', 'unknown', '服务在执行结束前退出，请核对原生执行结果。');
    }
    // Retry each running Agent's connection once on boot; only queued input is scheduled.
    for (const { id, control, health } of this.db
      .select({ id: agents.id, control: agents.control, health: agents.health })
      .from(agents)
      .where(ne(agents.lifecycle, 'deleted'))
      .all()) {
      if (control === 'running') this.updateAgent(id, { health: 'recovering', error: null });
      else if (health === 'recovering') this.updateAgent(id, { health: 'ok' });
    }
  }
}
