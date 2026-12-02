import type { Timer } from '@isles/contracts';
import { and, asc, eq, isNotNull, lte } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { liveChannel } from './delivery-rules.js';
import { Repository, now } from './repository.js';
import { channelMembers, channels, participants, timers } from './schema.js';

export type TimerRecord = typeof timers.$inferSelect;

export interface NewTimer {
  name: string;
  createdBy: string;
  channelId: string;
  body: string;
  mentions: string[];
  scheduleKind: TimerRecord['scheduleKind'];
  schedule: string;
  timezone: string;
  until: string | null;
  nextFireAt: Date;
}

/** Timers are participants that write messages into one Isles channel on a schedule. */
export class TimerRepository extends Repository {
  get(id: string): TimerRecord {
    const timer = this.db.select().from(timers).where(eq(timers.id, id)).get();
    if (!timer) throw new HttpError(404, '定时不存在');
    return timer;
  }

  create(input: NewTimer): TimerRecord {
    return this.store.change(() => {
      const id = randomUUID();
      const participantId = randomUUID();
      const timestamp = now();
      this.db
        .insert(participants)
        .values({
          id: participantId,
          kind: 'timer',
          displayName: input.name,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      this.db
        .insert(timers)
        .values({
          id,
          participantId,
          name: input.name,
          createdBy: input.createdBy,
          channelId: input.channelId,
          body: input.body,
          mentions: input.mentions,
          scheduleKind: input.scheduleKind,
          schedule: input.schedule,
          timezone: input.timezone,
          until: input.until,
          nextFireAt: input.nextFireAt.toISOString(),
          status: 'active',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      this.changed(id, input.channelId, { created: true });
      return this.get(id);
    });
  }

  public(record: TimerRecord): Timer {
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
      body: record.body,
      mentions: record.mentions,
      scheduleKind: record.scheduleKind,
      schedule: record.schedule,
      timezone: record.timezone,
      until: record.until,
      nextFireAt: record.nextFireAt,
      lastFiredAt: record.lastFiredAt,
      status: record.status,
      completedReason: record.completedReason,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  list(): TimerRecord[] {
    return this.db.select().from(timers).orderBy(asc(timers.createdAt), asc(timers.id)).all();
  }

  /** Timers the Agent created, plus timers that write into channels it is in. */
  listFor(agentId: string): TimerRecord[] {
    const joined = new Set(
      this.db
        .select({ id: channels.id })
        .from(channels)
        .innerJoin(
          channelMembers,
          and(eq(channelMembers.channelId, channels.id), eq(channelMembers.participantId, agentId)),
        )
        .where(liveChannel())
        .all()
        .map((row) => row.id),
    );
    return this.list().filter(
      (timer) => timer.createdBy === agentId || joined.has(timer.channelId),
    );
  }

  forCreator(agentId: string): TimerRecord[] {
    return this.list().filter((timer) => timer.createdBy === agentId);
  }

  due(at: Date): TimerRecord[] {
    return this.db
      .select()
      .from(timers)
      .where(and(eq(timers.status, 'active'), lte(timers.nextFireAt, at.toISOString())))
      .orderBy(asc(timers.nextFireAt), asc(timers.id))
      .all();
  }

  nextFireAt(): string | null {
    return (
      this.db
        .select({ at: timers.nextFireAt })
        .from(timers)
        .where(and(eq(timers.status, 'active'), isNotNull(timers.nextFireAt)))
        .orderBy(asc(timers.nextFireAt))
        .limit(1)
        .get()?.at ?? null
    );
  }

  /** Persists a trigger; a null next time completes the timer. */
  recordFired(id: string, firedAt: Date, next: Date | null, completedReason: string) {
    this.update(id, {
      lastFiredAt: firedAt.toISOString(),
      ...(next
        ? { nextFireAt: next.toISOString() }
        : { nextFireAt: null, status: 'completed' as const, completedReason }),
    });
  }

  setStatus(id: string, status: 'active' | 'paused', next?: Date | null) {
    const timer = this.get(id);
    if (timer.status === 'completed') throw new HttpError(409, '定时已完成，请新建定时');
    if (timer.status === status) return;
    this.update(id, {
      status,
      ...(next === undefined ? {} : { nextFireAt: next?.toISOString() ?? null }),
    });
  }

  complete(id: string, reason: string) {
    const timer = this.get(id);
    if (timer.status === 'completed') return;
    this.update(id, { status: 'completed', nextFireAt: null, completedReason: reason });
  }

  /** Completes the active timers matching the filter; used when a target or its creator goes away. */
  completeWhere(
    reason: string,
    scope: { channelIds?: string[]; creatorId?: string; channelId?: string },
  ) {
    for (const timer of this.list()) {
      if (timer.status === 'completed') continue;
      if (scope.channelIds && !scope.channelIds.includes(timer.channelId)) continue;
      if (scope.channelId && timer.channelId !== scope.channelId) continue;
      if (scope.creatorId && timer.createdBy !== scope.creatorId) continue;
      this.complete(timer.id, reason);
    }
  }

  remove(id: string) {
    this.store.change(() => {
      const timer = this.get(id);
      this.db.delete(timers).where(eq(timers.id, id)).run();
      this.changed(id, timer.channelId, { deleted: true });
    });
  }

  removeForCreator(agentId: string) {
    for (const timer of this.forCreator(agentId)) this.remove(timer.id);
  }

  private update(
    id: string,
    set: Partial<Pick<TimerRecord, 'status' | 'nextFireAt' | 'lastFiredAt' | 'completedReason'>>,
  ) {
    this.store.change(() => {
      this.db
        .update(timers)
        .set({ ...set, updatedAt: now() })
        .where(eq(timers.id, id))
        .run();
      this.changed(id, this.get(id).channelId, set);
    });
  }

  private changed(timerId: string, channelId: string, data: Record<string, unknown>) {
    this.store.event('timer', { channelId }, { ...data, timerId });
  }
}
