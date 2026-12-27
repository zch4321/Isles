import type { DeliveryStatus, IslesEvent, MessageRef } from '@isles/contracts';
import { and, asc, eq, exists, inArray, ne, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { HttpError } from '../errors.js';
import { liveChannel } from './delivery-rules.js';
import {
  deliveryAddress,
  deliveryMessageJoin,
  initialRunDeliveries,
  messageReferences,
  QUERY_CHUNK_SIZE,
} from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  attention,
  channelMembers,
  channels,
  deliveries,
  messages,
  runs,
  SYSTEM_ID,
} from './schema.js';
import { takeMessagesWithinImageBudget } from './images.js';
import type { ClaimedChannel } from './inputs.js';

export class DeliveryRepository extends Repository {
  events(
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
      this.store.event('delivery', { agentId, channelId }, { ...data, status, seqs });
  }

  drop(scope: SQL | undefined, reason: string): void {
    if (!scope) throw new Error('Delivery cancellation requires a scope.');
    const dropped = this.db
      .update(deliveries)
      .set({ status: 'dropped', reason, updatedAt: now() })
      .where(and(scope, inArray(deliveries.status, ['pending', 'in_flight', 'folded'])))
      .returning(deliveryAddress)
      .all();
    this.events(dropped, 'dropped', { reason });
  }

  dropForMember(channelId: string, agentId: string, reason: string): void {
    this.store.change(() => {
      this.db
        .delete(attention)
        .where(and(eq(attention.channelId, channelId), eq(attention.agentId, agentId)))
        .run();
      this.drop(and(eq(deliveries.channelId, channelId), eq(deliveries.agentId, agentId)), reason);
    });
  }

  /** Record only the messages actually returned, without changing existing run outcomes. */
  private recordReceipt(agentId: string, refs: MessageRef[], runId?: string) {
    refs = refs.filter(
      (ref) =>
        !this.store.channels.deletedAt(ref.channelId) &&
        this.store.channels.isMember(ref.channelId, agentId),
    );
    if (!refs.length) return;
    const updated = this.db
      .update(deliveries)
      .set({
        status: 'seen',
        mode: 'mcp',
        reason: null,
        runId: runId ?? null,
        steerId: null,
        turnId: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(deliveries.agentId, agentId),
          messageReferences(refs),
          inArray(deliveries.status, ['pending', 'folded']),
        ),
      )
      .returning(deliveryAddress)
      .all();
    this.events(updated, 'seen', { mode: 'mcp', ...(runId && { runId }) });
    if (updated.length && runId) this.store.runs.notifySenders(runId);
  }

  markReceived(agentId: string, refs: MessageRef[], runId?: string) {
    this.store.change(() => this.recordReceipt(agentId, refs, runId));
  }

  /** Pull pending messages into the current native turn. */
  receive(
    agentId: string,
    query: { channelId?: string | undefined; platform?: string | undefined; limit: number },
    acknowledge = true,
  ): { input: ClaimedChannel[]; hasMore: boolean } {
    return this.store.change(() => {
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
            liveChannel(),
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
        takeMessagesWithinImageBudget(
          this.store.messages.withImages(candidates.map((r) => r.message)),
        ).length,
      );
      if (acknowledge)
        this.recordReceipt(
          agentId,
          page.map((r) => r.message),
        );
      const byChannel = new Map<string, ClaimedChannel>();
      const received = this.store.messages.withDeliveries(page.map((r) => r.message));
      page.forEach(({ channel }, index) => {
        const entry = byChannel.get(channel.id) ?? { channel, messages: [], skipped: 0 };
        entry.messages.push(received[index]!);
        byChannel.set(channel.id, entry);
      });
      return { input: [...byChannel.values()], hasMore: rows.length > page.length };
    });
  }

  add(channelId: string, seq: number, agentId: string): boolean {
    return this.store.change(() => {
      const message = this.db
        .select({ senderId: messages.senderId })
        .from(messages)
        .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq)))
        .get();
      if (!message) throw new Error('Delivery requires an existing message.');
      return this.addMany({ channelId, seq, ...message }, [agentId]) > 0;
    });
  }

  addMany(message: MessageRef & { senderId: string }, agentIds: string[]): number {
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
    this.events(inserted, 'pending');
    return inserted.length;
  }

  markClaim(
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
    this.events(changed, set.status, {
      runId: set.runId ?? undefined,
      steerId: set.steerId ?? undefined,
      mode: set.mode ?? undefined,
    });
  }

  restoreClaim(scope: SQL | undefined, eventData: IslesEvent['data'] = {}): void {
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
        .where(and(eq(deliveries.channelId, channels.id), liveChannel())),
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
    this.events(restored, 'pending', eventData);
  }

  /** Restore only input that never crossed the native submission boundary. */
  requeueRunInput(runId: string): void {
    this.store.change(() => {
      this.store.runs.get(runId);
      this.restoreClaim(
        and(initialRunDeliveries(runId), inArray(deliveries.status, ['in_flight', 'folded'])),
        { runId },
      );
    });
  }

  requeueUnsupportedImageDeliveries(agentId: string): void {
    this.store.change(() => {
      const agent = this.store.agents.get(agentId);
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

  /** Admin decision for a delivery whose native outcome was rejected or unknown. */
  resolve(channelId: string, seq: number, agentId: string, action: 'redeliver' | 'dismiss'): void {
    this.store.change(() => {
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
      this.events(resolved, status);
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
  pendingCount(agentId: string): number {
    return this.db
      .select({ count: sql<number>`count(*)` })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(channels, eq(deliveries.channelId, channels.id))
      .where(
        and(
          eq(deliveries.agentId, agentId),
          inArray(deliveries.status, ['pending', 'in_flight']),
          liveChannel(),
          ne(messages.senderId, SYSTEM_ID),
        ),
      )
      .get()!.count;
  }
}
