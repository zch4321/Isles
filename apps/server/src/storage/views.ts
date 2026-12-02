import type {
  AgentDetail,
  ChannelDetail,
  Message,
  Participant,
  PendingItem,
} from '@isles/contracts';
import { and, asc, desc, eq, inArray, isNull, lte, ne } from 'drizzle-orm';
import {
  PROBLEM_DELIVERY_STATUSES,
  PROBLEM_OUTBOUND_STATUSES,
  deliveryAddress,
} from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  accounts,
  agents,
  deliveries,
  messages,
  outboundMessages,
  questions,
  runs,
} from './schema.js';
import type { ChannelRecord } from './channels.js';

export interface ChatExportSnapshot {
  channel: Pick<ChannelRecord, 'id' | 'platform' | 'kind' | 'name' | 'agentId' | 'peerAgentId'>;
  exportedAt: string;
  participants: Participant[];
  messages: Omit<Message, 'channelId' | 'clientId' | 'deliveries'>[];
}

export class ViewRepository extends Repository {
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

  /** All formal history in one read snapshot; exporting does not acknowledge deliveries. */
  chatExportSnapshot(channelId: string): ChatExportSnapshot {
    return this.store.database.sqlite.transaction(() => {
      const channel = this.store.channels.get(channelId);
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
          peerAgentId: channel.peerAgentId,
        },
        exportedAt,
        participants: this.store.channels.labelParticipants(),
        messages: this.store.messages
          .withImages(rows)
          .map(
            ({
              seq,
              senderKind,
              senderName,
              senderId,
              body,
              replyTo,
              mentions,
              images,
              sourceMeta,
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
              sourceMeta,
              createdAt,
            }),
          ),
      };
    })();
  }

  agentDetail(id: string): AgentDetail {
    const agent = this.store.agents.public(id);
    const history = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.agentId, id))
      .orderBy(desc(runs.createdAt))
      .limit(30)
      .all();
    return {
      agent,
      contextUsage: this.store.agents.contextUsage(id),
      pendingMessageCount: this.store.deliveries.pendingCount(id),
      runs: history.map((r) => this.store.runs.get(r.id)),
      questions: this.store.questions.pending([id]),
      cursor: this.store.cursor(),
    };
  }

  channelDetail(id: string): ChannelDetail {
    const channel = this.store.channels.public(id);
    return {
      channel,
      messages: this.store.messages.list(id),
      questions: this.store.questions.pending(this.store.channels.memberIds(id)),
      cursor: this.store.cursor(),
    };
  }
}
