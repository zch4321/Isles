import type { EventSource } from '@isles/contracts';
import { and, asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { Repository, now } from './repository.js';
import { eventReceipts, eventSources, participants } from './schema.js';

export type EventSourceRecord = typeof eventSources.$inferSelect;

export interface NewEventSource {
  name: string;
  createdBy: string;
  channelId: string;
  tokenHash: string;
}

/** Event sources are participants that write messages into one Isles channel on external requests. */
export class EventSourceRepository extends Repository {
  get(id: string): EventSourceRecord {
    const source = this.find(id);
    if (!source) throw new HttpError(404, '事件源不存在');
    return source;
  }

  find(id: string): EventSourceRecord | undefined {
    return this.db.select().from(eventSources).where(eq(eventSources.id, id)).get();
  }

  create(input: NewEventSource): EventSourceRecord {
    return this.store.change(() => {
      const id = randomUUID();
      const participantId = randomUUID();
      const timestamp = now();
      this.db
        .insert(participants)
        .values({
          id: participantId,
          kind: 'event',
          displayName: input.name,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      this.db
        .insert(eventSources)
        .values({
          id,
          participantId,
          name: input.name,
          createdBy: input.createdBy,
          channelId: input.channelId,
          tokenHash: input.tokenHash,
          status: 'active',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      this.changed(id, input.channelId, { created: true });
      return this.get(id);
    });
  }

  public(record: EventSourceRecord): EventSource {
    const creator = this.db
      .select({ name: participants.displayName })
      .from(participants)
      .where(eq(participants.id, record.createdBy))
      .get();
    return {
      id: record.id,
      name: record.name,
      createdBy: record.createdBy,
      createdByName: creator?.name ?? 'Admin',
      channelId: record.channelId,
      status: record.status,
      disabledReason: record.disabledReason,
      lastReceivedAt: record.lastReceivedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  list(): EventSourceRecord[] {
    return this.db
      .select()
      .from(eventSources)
      .orderBy(asc(eventSources.createdAt), asc(eventSources.id))
      .all();
  }

  forCreator(agentId: string): EventSourceRecord[] {
    return this.list().filter((source) => source.createdBy === agentId);
  }

  setStatus(id: string, status: EventSourceRecord['status'], reason: string | null = null) {
    const source = this.get(id);
    if (source.status === status && source.disabledReason === reason) return;
    this.update(id, { status, disabledReason: status === 'active' ? null : reason });
  }

  rotate(id: string, tokenHash: string) {
    this.update(id, { tokenHash });
  }

  /** Disables the active sources matching the filter; used when a target or its creator leaves. */
  disableWhere(reason: string, scope: { channelId?: string; creatorId?: string }) {
    for (const source of this.list()) {
      if (source.status === 'disabled') continue;
      if (scope.channelId && source.channelId !== scope.channelId) continue;
      if (scope.creatorId && source.createdBy !== scope.creatorId) continue;
      this.setStatus(source.id, 'disabled', reason);
    }
  }

  receipt(sourceId: string, dedupeKey: string): { channelId: string; seq: number } | undefined {
    return this.db
      .select({ channelId: eventReceipts.channelId, seq: eventReceipts.seq })
      .from(eventReceipts)
      .where(and(eq(eventReceipts.sourceId, sourceId), eq(eventReceipts.dedupeKey, dedupeKey)))
      .get();
  }

  /** Stores the receipt and the receive time of one accepted request. */
  received(
    sourceId: string,
    at: string,
    message: { channelId: string; seq: number },
    key?: string,
  ) {
    this.db
      .update(eventSources)
      .set({ lastReceivedAt: at, updatedAt: at })
      .where(eq(eventSources.id, sourceId))
      .run();
    if (key !== undefined)
      this.db
        .insert(eventReceipts)
        .values({ sourceId, dedupeKey: key, ...message })
        .run();
    this.changed(sourceId, message.channelId, { received: true });
  }

  remove(id: string) {
    this.store.change(() => {
      const source = this.get(id);
      this.db.delete(eventSources).where(eq(eventSources.id, id)).run();
      this.changed(id, source.channelId, { deleted: true });
    });
  }

  removeForCreator(agentId: string) {
    for (const source of this.forCreator(agentId)) this.remove(source.id);
  }

  private update(
    id: string,
    set: Partial<Pick<EventSourceRecord, 'status' | 'disabledReason' | 'tokenHash'>>,
  ) {
    this.store.change(() => {
      this.db
        .update(eventSources)
        .set({ ...set, updatedAt: now() })
        .where(eq(eventSources.id, id))
        .run();
      this.changed(id, this.get(id).channelId, {
        ...(set.status && { status: set.status }),
        ...(set.tokenHash && { rotated: true }),
      });
    });
  }

  private changed(sourceId: string, channelId: string, data: Record<string, unknown>) {
    this.store.event('event_source', { channelId }, { ...data, eventSourceId: sourceId });
  }
}
