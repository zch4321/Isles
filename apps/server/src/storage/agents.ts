import { agentSchema, contextUsageSchema, workspacePathsSchema } from '@isles/contracts';
import type {
  Agent,
  AgentPermissions,
  AgentPermissionsInput,
  ContextUsage,
} from '@isles/contracts';
import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HttpError } from '../errors.js';
import { mergeWorkspacePaths } from '../runtime/workspace-paths.js';
import { selfChannelName } from './channels.js';
import { PROBLEM_DELIVERY_STATUSES } from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  accounts,
  ADMIN_ID,
  agents,
  attention,
  channelMembers,
  channels,
  deliveries,
  events,
  participants,
  questions,
  runs,
  steerBatches,
} from './schema.js';

export const NO_PERMISSIONS: AgentPermissions = {
  createGroups: false,
  createAgents: false,
  createEventSources: false,
};

export function mergePermissions(
  base: AgentPermissions,
  update: AgentPermissionsInput | undefined,
): AgentPermissions {
  const merged = { ...base };
  for (const key of Object.keys(merged) as (keyof AgentPermissions)[])
    if (typeof update?.[key] === 'boolean') merged[key] = update[key];
  return merged;
}

export type AgentRecord = typeof agents.$inferSelect & { channelId: string; creatorName: string };
type AgentState = Pick<AgentRecord, 'lifecycle' | 'control' | 'health' | 'error'>;
type AgentUpdate = Partial<
  Pick<
    AgentRecord,
    | 'threadId'
    | 'threadCreationAttempted'
    | 'permissions'
    | 'tools'
    | 'skills'
    | 'steerEnabled'
    | 'dangerFullAccess'
    | 'name'
    | 'role'
    | 'instructions'
    | 'model'
    | 'reasoningEffort'
    | 'workspacePaths'
  > &
    AgentState
>;
export interface NewAgent {
  harness: string;
  name: string;
  role?: string | undefined;
  instructions?: string | undefined;
  model: string;
  reasoningEffort: string;
  permissions?: AgentPermissionsInput;
  tools?: string[] | undefined;
  skills?: string[] | undefined;
  /** Admin by default; an Agent creator also gets a direct chat with the new Agent. */
  createdBy?: string;
  steerEnabled?: boolean;
  dangerFullAccess?: boolean;
  workspacePaths?: string[] | undefined;
  /** Native storage scope of the Agent's fixed session. */
  nativeHome: string;
}

export class AgentRepository extends Repository {
  private recordsQuery() {
    return this.db
      .select({
        ...getTableColumns(agents),
        channelId: channels.id,
        creatorName: participants.displayName,
      })
      .from(agents)
      .innerJoin(
        channels,
        and(
          eq(channels.agentId, agents.id),
          eq(channels.platform, 'isles'),
          eq(channels.kind, 'direct'),
          isNull(channels.peerAgentId),
        ),
      )
      .innerJoin(participants, eq(participants.id, agents.createdBy));
  }

  get(id: string): AgentRecord {
    const agent = this.recordsQuery().where(eq(agents.id, id)).get();
    if (!agent) throw new HttpError(404, 'Agent 不存在');
    return agent;
  }

  public(id: string): Agent {
    const agent = this.get(id);
    const onlineStatus = this.onlineStatus(agent);
    return agentSchema.parse({
      ...agent,
      selfChannelId: this.store.channels.selfChannelId(id),
      onlineStatus,
      activeChannels: onlineStatus === 'busy' ? this.activeChannels(id) : [],
    });
  }

  /** The facts behind both the UI status and the Agent-facing presence. */
  signals(agent: AgentRecord) {
    const starting = agent.lifecycle === 'creating' || agent.health === 'recovering';
    const error = agent.health === 'error';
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
    const question = this.db
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.agentId, agent.id), eq(questions.status, 'pending')))
      .get();
    return {
      starting,
      error,
      needsReview: Boolean(problem || unknown),
      stopped: agent.control === 'stopped' || agent.lifecycle === 'deleted',
      waiting: Boolean(question),
      busy: this.store.runs.hasActive(agent.id),
    };
  }

  private onlineStatus(agent: AgentRecord): Agent['onlineStatus'] {
    const signals = this.signals(agent);
    if (signals.starting) return 'starting';
    if (signals.error || signals.needsReview) return 'needs_attention';
    if (signals.stopped) return 'stopped';
    if (signals.waiting) return 'waiting_for_user';
    return signals.busy ? 'busy' : 'idle';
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
        peerAgentId: channels.peerAgentId,
      })
      .from(channels)
      .where(inArray(channels.id, [...channelIds]))
      .all();
  }

  /** Existing Agents in creation order, without UI projections. */
  records(creatorId?: string): AgentRecord[] {
    return this.recordsQuery()
      .where(
        and(
          ne(agents.lifecycle, 'deleted'),
          creatorId === undefined ? undefined : eq(agents.createdBy, creatorId),
        ),
      )
      .orderBy(asc(agents.createdAt), sql`${agents}.rowid`)
      .all();
  }

  list(includeDeleted = false): Agent[] {
    return this.db
      .select({ id: agents.id })
      .from(agents)
      .where(includeDeleted ? undefined : ne(agents.lifecycle, 'deleted'))
      .orderBy(asc(agents.createdAt))
      .all()
      .map((r) => this.public(r.id));
  }

  create(input: NewAgent): AgentRecord {
    return this.store.change(() => this.insertAgent(input));
  }

  createMany(input: NewAgent, count: number): AgentRecord[] {
    if (!Number.isInteger(count) || count < 1 || count > 50)
      throw new HttpError(400, '创建数量须为 1 到 50 的整数');
    return this.store.change(() => {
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
    const root = join(this.store.workspaceDir, 'agents', id);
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
        permissions: mergePermissions(NO_PERMISSIONS, input.permissions),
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
    this.store.channels.createSelf({ id, name: input.name }, timestamp);
    this.store.event(
      'agent',
      { agentId: id },
      { lifecycle: 'creating', dangerFullAccess: input.dangerFullAccess ?? false },
    );
    this.store.event('channel', { channelId }, { created: true });
    if (input.createdBy && input.createdBy !== ADMIN_ID)
      this.store.channels.ensureAgentDirect(input.createdBy, id);
    return this.get(id);
  }

  /** Agents created directly by this Agent, excluding deleted ones. */
  children(id: string): AgentRecord[] {
    return this.records(id);
  }

  /** The Agent followed by every existing descendant, parents before children. */
  subtree(id: string): AgentRecord[] {
    const root = this.get(id);
    if (root.lifecycle === 'deleted') throw new HttpError(410, 'Agent 已删除，历史仅供查看');
    const children = new Map<string, AgentRecord[]>();
    for (const agent of this.records()) {
      const siblings = children.get(agent.createdBy);
      if (siblings) siblings.push(agent);
      else children.set(agent.createdBy, [agent]);
    }
    const result = [root];
    for (let index = 0; index < result.length; index++)
      result.push(...(children.get(result[index]!.id) ?? []));
    return result;
  }

  update(id: string, update: AgentUpdate): void {
    const record = { ...update };
    if (record.workspacePaths !== undefined)
      record.workspacePaths = this.validWorkspacePaths(record.workspacePaths);
    this.store.change(() => {
      const agent = this.get(id);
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
        this.store.event('channel', { channelId: agent.channelId }, { name: record.name });
        const selfChannelId = this.store.channels.selfChannelId(id);
        this.db
          .update(channels)
          .set({ name: selfChannelName(record.name), updatedAt: timestamp })
          .where(eq(channels.id, selfChannelId))
          .run();
        this.store.event(
          'channel',
          { channelId: selfChannelId },
          { name: selfChannelName(record.name) },
        );
        // The creator's name appears in each created Agent's role instructions.
        for (const child of this.children(id))
          this.store.event('agent', { agentId: child.id }, { creatorName: record.name });
        for (const direct of this.db
          .select()
          .from(channels)
          .where(
            and(
              sql`${channels.peerAgentId} is not null`,
              sql`(${channels.agentId} = ${id} or ${channels.peerAgentId} = ${id})`,
            ),
          )
          .all()) {
          const [first, second] = [direct.agentId!, direct.peerAgentId!].map((agentId) =>
            agentId === id ? record.name! : this.get(agentId).name,
          );
          this.db
            .update(channels)
            .set({ name: `${first} · ${second}`, updatedAt: timestamp })
            .where(eq(channels.id, direct.id))
            .run();
          this.store.event('channel', { channelId: direct.id }, { name: `${first} · ${second}` });
        }
      }
      this.store.event('agent', { agentId: id }, record);
    });
  }

  setState(id: string, state: Partial<AgentState>): Agent {
    this.update(id, state);
    return this.public(id);
  }

  validWorkspacePaths(paths: readonly string[]): string[] {
    const result = workspacePathsSchema.safeParse(paths);
    if (!result.success)
      throw new HttpError(400, '工作目录路径须为 1 到 4096 个字符，并使用单行文本');
    return mergeWorkspacePaths(result.data);
  }

  /** Append once; later edits and group removal retain the Agent's own directory list. */
  appendWorkspacePaths(agentIds: string[], paths: readonly string[]): string[] {
    return this.store.change(() => this.appendPaths(agentIds, paths));
  }

  appendPaths(agentIds: string[], paths: readonly string[]): string[] {
    if (!paths.length) return [];
    const changed: string[] = [];
    for (const id of new Set(agentIds)) {
      const agent = this.get(id);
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
      this.store.event('agent', { agentId: id }, { workspacePaths });
      changed.push(id);
    }
    return changed;
  }

  /** Latest native context snapshot belongs to the current session, including after restart. */
  contextUsage(id: string): ContextUsage | null {
    const agent = this.get(id);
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
    const agent = this.get(id);
    if (agent.lifecycle === 'deleted' || agent.threadId !== sessionId) return;
    if (usage === null) {
      this.store.change(() => this.store.event('agent', { agentId: id }, { contextUsage: null }));
      return;
    }
    const snapshot = contextUsageSchema.safeParse({ ...usage, sessionId, updatedAt: now() });
    if (!snapshot.success) return;
    this.store.change(() =>
      this.store.event('agent', { agentId: id }, { contextUsage: snapshot.data }),
    );
  }

  /** Cancel existing admissions at the replacement boundary while retaining their history. */
  beginNewSession(id: string) {
    this.store.change(() => {
      const agent = this.get(id);
      if (agent.lifecycle === 'deleted') throw new HttpError(410, '该 Agent 已删除');
      const reason = '新建会话已取消待投递消息。';
      this.store.deliveries.drop(eq(deliveries.agentId, id), reason);
      // Pending deliveries retain their original session binding for later native receipts.
      for (const batch of this.db
        .select({ runId: steerBatches.runId })
        .from(steerBatches)
        .where(and(eq(steerBatches.agentId, id), eq(steerBatches.status, 'pending')))
        .all())
        this.store.steers.settlePending(batch.runId, 'dropped', reason);
      this.store.questions.expirePending(eq(questions.agentId, id));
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
      this.store.event(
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
    this.store.change(() => {
      const agent = this.get(id);
      this.store.messages.system(agent.channelId, '已新建会话，后续消息使用新的上下文。');
      this.store.event(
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
  delete(id: string): Agent {
    return this.store.change(() => {
      const agent = this.get(id);
      if (agent.lifecycle === 'deleted') return this.public(id);
      const joined = this.store.channels.labelChannels(id);
      const update = {
        lifecycle: 'deleted' as const,
        control: 'stopped' as const,
        health: 'ok' as const,
        permissions: NO_PERMISSIONS,
        error: null,
      };
      this.db
        .update(agents)
        .set({ ...update, updatedAt: now() })
        .where(eq(agents.id, id))
        .run();
      // Agent chats keep both members: they become read-only history.
      this.db
        .delete(channelMembers)
        .where(
          and(
            eq(channelMembers.participantId, id),
            sql`${channelMembers.channelId} not in (select ${channels.id} from ${channels} where ${channels.peerAgentId} is not null)`,
          ),
        )
        .run();
      this.db.delete(attention).where(eq(attention.agentId, id)).run();
      this.db
        .update(accounts)
        .set({ status: 'disabled', deletedAt: now(), updatedAt: now() })
        .where(and(eq(accounts.agentId, id), eq(accounts.platform, 'isles')))
        .run();
      const reason = 'Agent 已删除。';
      this.store.deliveries.drop(eq(deliveries.agentId, id), reason);
      const interrupted = this.db
        .update(runs)
        .set({ status: 'interrupted', phase: null, finishedAt: now() })
        .where(and(eq(runs.agentId, id), eq(runs.status, 'active')))
        .returning({ id: runs.id })
        .all();
      this.store.questions.expirePending(eq(questions.agentId, id));
      for (const batch of this.db
        .select({ runId: steerBatches.runId })
        .from(steerBatches)
        .where(and(eq(steerBatches.agentId, id), eq(steerBatches.status, 'pending')))
        .all())
        this.store.steers.settlePending(batch.runId, 'dropped', reason);
      this.store.channels.closeAgentDirects(id, `${agent.name} 已被删除，私聊历史只读。`);
      this.store.channels.closeSelf(id);
      this.store.timers.removeForCreator(id);
      this.store.timers.completeWhere('Agent 已删除', { channelId: agent.channelId });
      this.store.eventSources.removeForCreator(id);
      this.store.eventSources.disableWhere('Agent 已删除', { channelId: agent.channelId });
      this.store.event('agent', { agentId: id }, update);
      for (const channel of joined) {
        if (channel.platform === 'isles' && channel.kind === 'group')
          this.store.messages.system(
            channel.id,
            `Admin 删除了 ${agent.name}，该 Agent 已退出群聊。`,
          );
        this.store.event('channel', { agentId: id, channelId: channel.id }, { members: 'removed' });
      }
      for (const run of interrupted)
        this.store.event('run', { agentId: id }, { runId: run.id, status: 'interrupted' });
      return this.public(id);
    });
  }
}
