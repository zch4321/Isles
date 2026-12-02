import { randomUUID } from 'node:crypto';
import { HttpError, type Redactor } from '../errors.js';
import type { Logger } from '../logging.js';
import { isAdminDirect } from '../storage/channels.js';
import { ADMIN_ID } from '../storage/schema.js';
import type { Actor, ChannelRecord, Store, TimerRecord } from '../storage/store.js';
import { advance, formatInZone, resolveRule, type RuleInput } from './timer-rules.js';

/** setTimeout accepts at most 2^31 - 1 ms. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** Time and scheduling are injectable, so tests drive timers without waiting. */
export interface TimerClock {
  now(): number;
  /** Runs `run` once after `delayMs`; the returned function cancels it. */
  schedule(run: () => void, delayMs: number): () => void;
}

export const systemClock: TimerClock = {
  now: () => Date.now(),
  schedule(run, delayMs) {
    const handle = setTimeout(run, delayMs);
    handle.unref();
    return () => clearTimeout(handle);
  },
};

export interface TimerCreation extends RuleInput {
  name: string;
  channelId: string;
  body: string;
  mentions?: string[] | undefined;
}

/** Timers write messages into Isles channels; delivery and wake-up follow the usual rules. */
export class TimerService {
  private cancel: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly redactor: Redactor,
    private readonly log: Logger,
    private readonly clock: TimerClock = systemClock,
  ) {}

  /** Delivers triggers that came due while the service was down, then follows the clock. */
  start() {
    this.closed = false;
    this.unsubscribe ??= this.store.subscribe((event) => {
      if (event.type === 'timer') this.arm();
    });
    this.tick();
  }

  close() {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancel?.();
    this.cancel = undefined;
  }

  now(): Date {
    return new Date(this.clock.now());
  }

  /** Fires every timer that is due at the clock's current time. */
  tick() {
    if (this.closed) return;
    const at = this.now();
    for (const timer of this.store.timers.due(at)) {
      try {
        this.fire(timer.id, at);
      } catch (error) {
        this.log.error({ err: error, timerId: timer.id }, 'Timer failed to fire');
        this.store.timers.complete(timer.id, '触发失败，请重新创建定时');
      }
    }
    this.arm();
  }

  private arm() {
    this.cancel?.();
    this.cancel = undefined;
    if (this.closed) return;
    const next = this.store.timers.nextFireAt();
    if (next === null) return;
    const delay = Math.max(0, Date.parse(next) - this.clock.now());
    this.cancel = this.clock.schedule(
      () => {
        this.cancel = undefined;
        this.tick();
      },
      Math.min(delay, MAX_DELAY_MS),
    );
  }

  private requireTarget(actor: Actor, channel: ChannelRecord) {
    if (channel.platform !== 'isles') throw new HttpError(400, '定时可以发往 Isles 频道');
    if (channel.deletedAt) throw new HttpError(409, '该频道已删除，请选择其他频道');
    if (isAdminDirect(channel) && this.store.agents.get(channel.agentId!).lifecycle === 'deleted')
      throw new HttpError(409, '该 Agent 已删除，请选择其他频道');
    if (actor !== ADMIN_ID && !this.store.channels.isMember(channel.id, actor))
      throw new HttpError(403, '只能为自己所在的频道创建定时');
  }

  create(actor: Actor, input: TimerCreation) {
    const now = this.now();
    const rule = resolveRule(input, now);
    const timer = this.store.change(() => {
      const channel = this.store.channels.get(input.channelId);
      this.requireTarget(actor, channel);
      const mentions = [...new Set(input.mentions ?? [])];
      if (mentions.some((id) => !this.store.channels.isMember(channel.id, id)))
        throw new HttpError(400, '只能 @ 该频道的成员');
      return this.store.timers.create({
        name: input.name,
        createdBy: actor,
        channelId: channel.id,
        body: this.redactor.text(input.body),
        mentions,
        scheduleKind: rule.kind,
        schedule: rule.schedule,
        timezone: rule.timezone,
        until: rule.until,
        nextFireAt: rule.firstFireAt,
      });
    });
    return { timer, now };
  }

  /** Pausing keeps the schedule. Resuming skips what came due meanwhile, except for a one-shot. */
  setStatus(id: string, status: 'active' | 'paused') {
    this.store.change(() => {
      const timer = this.store.timers.get(id);
      if (timer.status === 'completed') throw new HttpError(409, '定时已完成，请新建定时');
      if (timer.status === status) return;
      if (status === 'paused' || timer.scheduleKind === 'at') {
        this.store.timers.setStatus(id, status);
        return;
      }
      const { next } = advance(timer, new Date(timer.nextFireAt!), this.now());
      if (next === null) this.store.timers.complete(id, '已到结束时间');
      else this.store.timers.setStatus(id, status, next);
    });
    return this.store.timers.get(id);
  }

  delete(id: string, actor: Actor = ADMIN_ID) {
    const timer = this.store.timers.get(id);
    if (actor !== ADMIN_ID && timer.createdBy !== actor)
      throw new HttpError(403, '只能删除自己创建的定时');
    this.store.timers.remove(id);
  }

  /** Why a trigger cannot be delivered anymore, if so. */
  private blocked(timer: TimerRecord): string | undefined {
    const channel = this.store.channels.get(timer.channelId);
    if (channel.deletedAt) return '目标频道已删除';
    if (isAdminDirect(channel) && this.store.agents.get(channel.agentId!).lifecycle === 'deleted')
      return '目标 Agent 已删除';
    if (timer.createdBy !== ADMIN_ID && !this.store.channels.isMember(channel.id, timer.createdBy))
      return '创建者已离开该频道';
    return undefined;
  }

  private fire(id: string, at: Date) {
    this.store.change(() => {
      const timer = this.store.timers.get(id);
      if (timer.status !== 'active' || timer.nextFireAt === null) return;
      if (Date.parse(timer.nextFireAt) > at.getTime()) return;
      const reason = this.blocked(timer);
      if (reason) {
        this.store.timers.complete(id, reason);
        return;
      }
      const scheduled = new Date(timer.nextFireAt);
      const { missed, next } = advance(timer, scheduled, at);
      this.store.messages.insert(
        timer.channelId,
        timer.participantId,
        {
          body: timer.body,
          clientId: randomUUID(),
          mentions: timer.mentions.filter((member) =>
            this.store.channels.isMember(timer.channelId, member),
          ),
          sourceMeta: {
            scheduledAt: formatInZone(scheduled, timer.timezone),
            ...(missed > 0 && { missed }),
          },
        },
        this.store.channels.memberIds(timer.channelId),
      );
      this.store.timers.recordFired(
        id,
        at,
        next,
        timer.scheduleKind === 'at' ? '已触发' : '已到结束时间',
      );
    });
  }
}
