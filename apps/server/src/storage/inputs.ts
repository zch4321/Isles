import { messageKey } from '@isles/contracts';
import type { MessageRef } from '@isles/contracts';
import { and, asc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { HttpError } from '../errors.js';
import {
  attentionSetting,
  automaticEligibility,
  planAutomaticInput,
  priorityMessage,
  recipientMembership,
} from './delivery-rules.js';
import { deliveryMessageJoin, messageReferences } from './delivery-sql.js';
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
import type { ChannelRecord } from './channels.js';
import type { StoredMessage } from './messages.js';

/** One channel's share of a merged input. */
export interface ClaimedChannel {
  channel: ChannelRecord;
  messages: StoredMessage[];
  /** Earlier unread messages folded into a single count. */
  skipped: number;
}

export class InputRepository extends Repository {
  /** Return whether pending input warrants waking this Agent. */
  hasPendingMessages(agentId: string): boolean {
    return Boolean(
      this.db
        .select({ seq: deliveries.seq })
        .from(deliveries)
        .innerJoin(messages, deliveryMessageJoin)
        .innerJoin(channels, eq(deliveries.channelId, channels.id))
        .innerJoin(channelMembers, recipientMembership(agentId))
        .leftJoin(attention, attentionSetting(agentId))
        .where(
          and(
            eq(deliveries.agentId, agentId),
            eq(deliveries.status, 'pending'),
            automaticEligibility(priorityMessage(this.db, agentId), now()),
            or(
              ne(messages.senderId, SYSTEM_ID),
              sql`json_extract(${messages.sourceMeta}, '$.turnEnd') is not null`,
            ),
          ),
        )
        .limit(1)
        .get(),
    );
  }

  /** Initial turns and steering share the same selection and folding policy. */
  select(agentId: string) {
    const at = now();
    this.store.attention.restoreExpired(at);
    const priority = priorityMessage(this.db, agentId);
    const rows = this.db
      .select({ message: messages, channel: channels, priority })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(channels, eq(deliveries.channelId, channels.id))
      .innerJoin(channelMembers, recipientMembership(agentId))
      .leftJoin(attention, attentionSetting(agentId))
      .where(
        and(
          eq(deliveries.agentId, agentId),
          eq(deliveries.status, 'pending'),
          automaticEligibility(priority, at),
        ),
      )
      .orderBy(asc(channels.createdAt), asc(messages.seq))
      .all();
    if (!rows.some(({ message }) => message.senderId !== SYSTEM_ID || message.sourceMeta?.turnEnd))
      return undefined;
    return planAutomaticInput(rows, this.store.images.load(rows.map((row) => row.message)));
  }

  claimed(selection: NonNullable<ReturnType<InputRepository['select']>>): ClaimedChannel[] {
    const messagesByKey = new Map(
      this.store.messages.withDeliveries(selection.included).map((m) => [messageKey(m), m]),
    );
    return selection.claims.map((claim) => ({
      channel: claim.channel,
      messages: claim.refs.map((m) => messagesByKey.get(messageKey(m))!),
      skipped: claim.skipped,
    }));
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
      .innerJoin(channelMembers, recipientMembership(run.agentId))
      .leftJoin(attention, attentionSetting(run.agentId))
      .where(
        and(
          eq(deliveries.agentId, run.agentId),
          eq(deliveries.runId, runId),
          eq(deliveries.status, 'in_flight'),
          eq(deliveries.mode, steerId === undefined ? 'turn' : 'steer'),
          steerId === undefined ? isNull(deliveries.steerId) : eq(deliveries.steerId, steerId),
          messageReferences(refs),
          automaticEligibility(priorityMessage(this.db, run.agentId), now()),
        ),
      )
      .all();
    const keys = new Set(found.map(messageKey));
    return refs.every((ref) => keys.has(messageKey(ref)));
  }
}
