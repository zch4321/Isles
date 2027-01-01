import { messageKey, MAX_MESSAGE_IMAGES } from '@isles/contracts';
import type { Delivery, Message, Participant, SourceMeta } from '@isles/contracts';
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { SELF_CHANNEL_MESSAGE } from './channels.js';
import { messageReferences, QUERY_CHUNK_SIZE, deliveryAddress } from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  ADMIN_ID,
  channelMembers,
  channels,
  deliveries,
  imageAssets,
  messages,
  outboundMessages,
  participants,
  SYSTEM_ID,
} from './schema.js';

export type StoredMessage = Message & { deliveries: Delivery[] };
export type Sender = { type: 'admin' } | { type: 'agent'; id: string };
/** The Admin ID or the ID of the acting Agent. */
export type Actor = string;
export interface MessageInput {
  body: string;
  clientId: string;
  replyTo?: number | undefined;
  mentions?: string[] | undefined;
  imageIds?: string[] | undefined;
  sourceMeta?: SourceMeta | undefined;
}

export class MessageRepository extends Repository {
  withImages(rows: (typeof messages.$inferSelect)[]): Omit<Message, 'deliveries'>[] {
    const images = this.store.images.load(rows);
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

  withDeliveries(rows: (typeof messages.$inferSelect)[]): StoredMessage[] {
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

  get(channelId: string, seq: number): StoredMessage {
    const row = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq)))
      .get();
    if (!row) throw new HttpError(404, '消息不存在');
    return this.withDeliveries([row])[0]!;
  }

  list(
    channelId: string,
    query: { after?: number; before?: number; seqs?: number[]; limit?: number } = {},
  ): StoredMessage[] {
    this.store.channels.get(channelId);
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

  /** Persist trusted Core input within a transaction. */
  insert(
    channelId: string,
    senderId: string,
    input: MessageInput,
    recipients: string[],
  ): StoredMessage {
    return this.store.change(() => {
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
        sourceMeta: input.sourceMeta ?? null,
        createdAt: now(),
      };
      this.db.insert(messages).values(message).run();
      const channel = this.store.channels.get(channelId);
      this.store.event('message', { channelId, agentId: channel.agentId }, { seq, senderId });
      this.store.deliveries.addMany(message, recipients);
      return this.withDeliveries([message])[0]!;
    });
  }

  system(
    channelId: string,
    body: string,
    recipientIds: string[] = this.store.channels.memberIds(channelId),
  ) {
    return this.insert(channelId, SYSTEM_ID, { body, clientId: randomUUID() }, recipientIds);
  }

  save(channelId: string, sender: Sender, input: MessageInput): StoredMessage {
    return this.store.change(() => {
      if (sender.type === 'admin') this.store.channels.requireIsles(channelId);
      const channel = this.store.channels.writable(channelId);
      if (channel.kind === 'self') throw new HttpError(400, SELF_CHANNEL_MESSAGE);
      const senderId = sender.type === 'admin' ? ADMIN_ID : sender.id;
      if (sender.type === 'agent' && !this.store.channels.isMember(channelId, sender.id))
        throw new HttpError(403, '只能在自己所在的频道发言');
      if (
        input.sourceMeta?.important &&
        (sender.type !== 'agent' || this.store.agents.get(sender.id).channelId !== channelId)
      )
        throw new HttpError(400, '请在与用户的私聊中发送重要告知');
      const wait = input.sourceMeta?.waitingFor;
      if (
        wait &&
        (sender.type !== 'agent' ||
          wait.agentId === sender.id ||
          (wait.reason !== null && this.store.agents.get(wait.agentId).lifecycle === 'deleted'))
      )
        throw new HttpError(400, '请选择团队中的其他在用成员');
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
          existing.sourceMeta?.notifyOnIdle !== input.sourceMeta?.notifyOnIdle ||
          existing.sourceMeta?.important !== input.sourceMeta?.important ||
          existing.sourceMeta?.waitingFor?.agentId !== wait?.agentId ||
          existing.sourceMeta?.waitingFor?.reason !== wait?.reason ||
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
      return this.insert(
        channelId,
        senderId,
        { ...input, mentions, imageIds },
        this.store.channels.memberIds(channelId),
      );
    });
  }
}
