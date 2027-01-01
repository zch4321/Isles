import type {
  AgentDetail,
  ChannelDetail,
  CollaborationOverview,
  Message,
  Participant,
  PendingItem,
} from '@isles/contracts';
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import {
  PROBLEM_DELIVERY_STATUSES,
  PROBLEM_OUTBOUND_STATUSES,
  deliveryAddress,
} from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  accounts,
  ADMIN_ID,
  agents,
  channels,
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
  /** Read the team's public activity without claiming inputs or starting agent sessions. */
  overview(hours: number): CollaborationOverview {
    const ids = this.db
      .select({ id: agents.id })
      .from(agents)
      .where(ne(agents.lifecycle, 'deleted'))
      .all()
      .map((row) => row.id);
    if (!ids.length)
      return { questions: [], important: [], waits: [], activity: [], truncated: false };
    const since = new Date(Date.now() - hours * 3600000).toISOString();
    const fields = {
      channelId: messages.channelId,
      seq: messages.seq,
      senderId: messages.senderId,
      body: sql<string>`substr(${messages.body}, 1, 300)`.as('body'),
      createdAt: messages.createdAt,
      mentions: messages.mentions,
      replyTo: messages.replyTo,
      sourceMeta: messages.sourceMeta,
    };
    const recent = desc(sql`${messages}.rowid`);
    const activity = this.db
      .select(fields)
      .from(messages)
      .innerJoin(channels, eq(messages.channelId, channels.id))
      .where(
        and(
          gte(messages.createdAt, since),
          isNull(channels.deletedAt),
          inArray(messages.senderId, ids),
          eq(channels.platform, 'isles'),
          sql`(${channels.kind} = 'group' or ${channels.peerAgentId} is not null)`,
        ),
      )
      .orderBy(recent)
      .limit(301)
      .all();
    // A wait may predate the chosen time range. A later explicit clear supersedes it.
    const latest = this.db
      .select({
        ...fields,
        rank: sql<number>`row_number() over (partition by ${messages.senderId}, json_extract(${messages.sourceMeta}, '$.waitingFor.agentId') order by ${messages}.rowid desc)`.as(
          'position',
        ),
      })
      .from(messages)
      .where(sql`json_extract(${messages.sourceMeta}, '$.waitingFor') is not null`)
      .as('latest');
    const live = new Set(ids);
    const waits = this.db
      .select()
      .from(latest)
      .where(eq(latest.rank, 1))
      .all()
      .filter((row) => {
        const wait = row.sourceMeta?.waitingFor;
        return wait?.reason && live.has(row.senderId) && live.has(wait.agentId);
      });
    const important = this.db
      .select(fields)
      .from(messages)
      .where(
        and(
          inArray(messages.senderId, ids),
          sql`json_extract(${messages.sourceMeta}, '$.important') = 1`,
        ),
      )
      .orderBy(recent)
      .all();
    return {
      questions: this.store.questions.pending(ids),
      important,
      waits,
      activity: activity.slice(0, 300),
      truncated: activity.length > 300,
    };
  }

  /** The original private messages are the durable record of a consultation. */
  recentComparisons() {
    return this.db
      .select({
        id: sql<string>`substr(${messages.clientId}, 9)`,
        title: sql<string>`substr(${messages.body}, 1, 90)`,
        createdAt: sql<string>`min(${messages.createdAt})`,
        count: sql<number>`count(*)`,
      })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          eq(messages.senderId, ADMIN_ID),
          eq(channels.platform, 'isles'),
          eq(channels.kind, 'direct'),
          isNull(channels.peerAgentId),
          sql`${messages.clientId} glob 'compare-????????-????-????-????-????????????'`,
        ),
      )
      .groupBy(messages.clientId)
      .orderBy(desc(sql`min(${messages}.rowid)`))
      .limit(40)
      .all();
  }

  comparison(id: string) {
    const rows = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.senderId, ADMIN_ID), eq(messages.clientId, 'compare-' + id)))
      .orderBy(asc(messages.createdAt))
      .all();
    return this.store.messages.withDeliveries(rows);
  }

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
      questions: this.store.questions
        .pending(this.store.channels.memberIds(id))
        .filter((question) => {
          if (
            channel.kind === 'direct' &&
            !channel.peerAgentId &&
            channel.agentId === question.agentId
          )
            return true;
          const source = this.db
            .select({ inputs: runs.inputRefs })
            .from(runs)
            .where(eq(runs.id, question.runId))
            .get();
          return (
            source?.inputs.some((input) => input.channelId === id) ||
            Boolean(
              this.db
                .select({ seq: deliveries.seq })
                .from(deliveries)
                .where(
                  and(
                    eq(deliveries.runId, question.runId),
                    eq(deliveries.channelId, id),
                    eq(deliveries.status, 'seen'),
                  ),
                )
                .get(),
            )
          );
        }),
      cursor: this.store.cursor(),
    };
  }
}
