import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  advance,
  formatInZone,
  MISSED_LIMIT,
  parseDuration,
  resolveRule,
} from '../src/core/timer-rules.js';
import { TimerService, type TimerClock } from '../src/core/timer-service.js';
import { Redactor } from '../src/errors.js';
import type { Logger } from '../src/logging.js';
import { openDatabase } from '../src/storage/database.js';
import { channelMembers, channels } from '../src/storage/schema.js';
import { Store } from '../src/storage/store.js';
import { fakeClock } from './helpers.js';

const NOW = new Date('2026-12-02T02:00:00.000Z');
const failure = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    return error as { statusCode: number; message: string };
  }
  throw new Error('Expected the call to fail');
};

describe('timer rules', () => {
  it('parses ISO 8601 durations made of weeks, days, hours, minutes and seconds', () => {
    expect(parseDuration('PT30M')).toBe(30 * 60_000);
    expect(parseDuration('P1W')).toBe(7 * 24 * 3600_000);
    expect(parseDuration('P1DT2H30M15S')).toBe(((24 + 2) * 60 + 30) * 60_000 + 15_000);
    expect(parseDuration('P2W3D')).toBe(17 * 24 * 3600_000);
    expect(parseDuration('pt90s')).toBe(90_000);
    for (const bad of ['', 'P', 'PT', 'P1DT', '30M', 'PT1.5H', 'P1M', 'P1Y', 'PT0S', '1h'])
      expect(failure(() => parseDuration(bad)).statusCode, bad).toBe(400);
  });

  it('resolves exactly one of at, after, every and cron', () => {
    const at = resolveRule({ at: '2026-12-02T18:00:00+08:00', timezone: 'Asia/Shanghai' }, NOW);
    expect(at).toMatchObject({ kind: 'at', schedule: '2026-12-02T18:00:00+08:00' });
    expect(at.firstFireAt.toISOString()).toBe('2026-12-02T10:00:00.000Z');
    const after = resolveRule({ after: 'PT30M', timezone: 'UTC' }, NOW);
    expect(after).toMatchObject({ kind: 'at', schedule: '2026-12-02T02:30:00+00:00' });
    const every = resolveRule({ every: 'pt1h', timezone: 'UTC' }, NOW);
    expect(every).toMatchObject({ kind: 'every', schedule: 'PT1H' });
    expect(every.firstFireAt.toISOString()).toBe('2026-12-02T03:00:00.000Z');
    const cron = resolveRule({ cron: '0  18 * * 1-5', timezone: 'Asia/Shanghai' }, NOW);
    expect(cron).toMatchObject({
      kind: 'cron',
      schedule: '0 18 * * 1-5',
      timezone: 'Asia/Shanghai',
    });
    expect(cron.firstFireAt.toISOString()).toBe('2026-12-02T10:00:00.000Z');
    expect(resolveRule({ after: 'PT1M' }, NOW).timezone).toBe(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  });

  it('rejects invalid, missing, conflicting and past values', () => {
    const bad: Record<string, unknown>[] = [
      {},
      { after: 'PT5M', every: 'PT5M' },
      { at: '2026-12-02T18:00:00' },
      { at: 'tomorrow' },
      { at: '2026-12-02T01:00:00Z' },
      { after: 'soon' },
      { every: 'PT30S' },
      { every: 'PT59S' },
      { cron: '* * * *' },
      { cron: '* * * * * *' },
      { cron: '61 * * * *' },
      { cron: '0 0 31 2 *' },
      { cron: '0 0 * * *', timezone: 'Mars/Base' },
      { after: 'PT5M', until: '2026-12-03T00:00:00Z' },
      { every: 'PT1H', until: '2026-12-01T00:00:00Z' },
      { every: 'PT1H', until: '2026-12-02T02:30:00Z' },
    ];
    for (const rule of bad)
      expect(failure(() => resolveRule(rule, NOW)).statusCode, JSON.stringify(rule)).toBe(400);
    expect(resolveRule({ every: 'PT1M', timezone: 'UTC' }, NOW).kind).toBe('every');
  });

  it('computes cron in the timer zone across daylight saving changes', () => {
    const rule = resolveRule(
      { cron: '30 9 * * *', timezone: 'America/New_York' },
      new Date('2026-03-07T20:00:00Z'),
    );
    expect(rule.firstFireAt.toISOString()).toBe('2026-03-08T13:30:00.000Z');
    const next = advance(
      { scheduleKind: 'cron', schedule: '30 9 * * *', timezone: 'America/New_York', until: null },
      rule.firstFireAt,
      rule.firstFireAt,
    );
    expect(next.next!.toISOString()).toBe('2026-03-09T13:30:00.000Z');
    expect(formatInZone(rule.firstFireAt, 'America/New_York')).toBe('2026-03-08T09:30:00-04:00');
    expect(formatInZone(new Date('2026-03-07T20:00:00Z'), 'America/New_York')).toBe(
      '2026-03-07T15:00:00-05:00',
    );
  });

  it('folds missed occurrences into one and stops at until', () => {
    const every = {
      scheduleKind: 'every',
      schedule: 'PT10M',
      timezone: 'UTC',
      until: null,
    } as const;
    const first = new Date('2026-12-02T03:00:00Z');
    expect(advance(every, first, first)).toEqual({
      missed: 0,
      next: new Date('2026-12-02T03:10:00Z'),
    });
    expect(advance(every, first, new Date('2026-12-02T03:35:00Z'))).toEqual({
      missed: 3,
      next: new Date('2026-12-02T03:40:00Z'),
    });
    const bounded = { ...every, until: '2026-12-02T03:25:00.000Z' };
    expect(advance(bounded, first, new Date('2026-12-02T05:00:00Z'))).toEqual({
      missed: 2,
      next: null,
    });
    const cron = {
      scheduleKind: 'cron',
      schedule: '*/15 * * * *',
      timezone: 'UTC',
      until: null,
    } as const;
    expect(advance(cron, first, new Date('2026-12-02T04:20:00Z'))).toEqual({
      missed: 5,
      next: new Date('2026-12-02T04:30:00Z'),
    });
    const capped = advance(
      { ...cron, schedule: '* * * * *' },
      first,
      new Date(first.getTime() + (MISSED_LIMIT + 500) * 60_000),
    );
    expect(capped.missed).toBe(MISSED_LIMIT);
    expect(capped.next!.getTime()).toBeGreaterThan(first.getTime() + MISSED_LIMIT * 60_000);
    expect(
      advance({ ...every, scheduleKind: 'at' }, first, new Date('2026-12-02T05:00:00Z')),
    ).toEqual({ missed: 0, next: null });
  });
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const log = { error: vi.fn() } as unknown as Logger;

function open(dir: string, clock: TimerClock) {
  const database = openDatabase(join(dir, 'data'));
  cleanups.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  const store = new Store(database, join(dir, 'workspace'));
  const timers = new TimerService(store, new Redactor(), log, clock);
  cleanups.push(() => timers.close());
  return { store, timers, database };
}

function fixture(start = '2026-12-02T02:00:00.000Z') {
  const dir = mkdtempSync(join(tmpdir(), 'isles-timers-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock(start);
  const { store, timers, database } = open(dir, clock);
  const create = (name: string) => {
    const agent = store.agents.create({
      harness: 'codex',
      name,
      model: 'test-model',
      reasoningEffort: 'high',
      nativeHome: join(dir, 'native'),
    });
    store.agents.update(agent.id, {
      lifecycle: 'active',
      health: 'ok',
      threadId: `thread-${agent.id}`,
      threadCreationAttempted: true,
    });
    return store.agents.get(agent.id);
  };
  const messages = (channelId: string) => store.messages.list(channelId);
  const timer = (actor: string, channelId: string, extra: Record<string, unknown> = {}) =>
    timers.create(actor, { name: '提醒', channelId, body: '到点了', ...extra }).timer;
  return { dir, clock, store, timers, database, create, messages, timer };
}

describe('timer service', () => {
  it('writes a one-shot timer into the personal channel once and completes it', () => {
    const f = fixture();
    const agent = f.create('Alice');
    f.timers.start();
    const self = f.store.channels.selfChannelId(agent.id);
    const { timer, now } = f.timers.create(agent.id, {
      name: '检查 CI',
      channelId: self,
      body: '看一下 PR #42',
      after: 'PT30M',
      timezone: 'Asia/Shanghai',
    });
    expect(now.toISOString()).toBe('2026-12-02T02:00:00.000Z');
    expect(timer).toMatchObject({
      scheduleKind: 'at',
      status: 'active',
      nextFireAt: '2026-12-02T02:30:00.000Z',
    });
    expect(f.clock.delays()).toEqual([30 * 60_000]);
    f.clock.set('2026-12-02T02:29:59.000Z');
    expect(f.messages(self)).toHaveLength(0);
    f.clock.set('2026-12-02T02:30:00.000Z');
    const [message] = f.messages(self);
    expect(message).toMatchObject({
      senderKind: 'timer',
      senderName: '检查 CI',
      body: '看一下 PR #42',
      sourceMeta: { scheduledAt: '2026-12-02T10:30:00+08:00' },
    });
    expect(message!.sourceMeta).not.toHaveProperty('missed');
    expect(f.store.timers.get(timer.id)).toMatchObject({
      status: 'completed',
      completedReason: '已触发',
      nextFireAt: null,
      lastFiredAt: '2026-12-02T02:30:00.000Z',
    });
    expect(f.clock.delays()).toEqual([]);
    f.clock.set('2026-12-03T02:30:00.000Z');
    expect(f.messages(self)).toHaveLength(1);
    expect(f.store.inputs.hasPendingMessages(agent.id)).toBe(true);
  });

  it('repeats every and cron timers on their schedule until the end time', () => {
    const f = fixture();
    const agent = f.create('Alice');
    f.timers.start();
    const self = f.store.channels.selfChannelId(agent.id);
    const every = f.timer(agent.id, self, {
      every: 'PT10M',
      until: '2026-12-02T02:25:00Z',
      timezone: 'UTC',
    });
    const cron = f.timer('admin', f.store.channels.get(self).id, {
      name: '每日',
      cron: '0 10 * * *',
      timezone: 'Asia/Shanghai',
    });
    for (const time of ['02:10', '02:20', '02:30', '02:40'])
      f.clock.set(`2026-12-02T${time}:00.000Z`);
    expect(f.store.timers.get(every.id)).toMatchObject({
      status: 'completed',
      completedReason: '已到结束时间',
      lastFiredAt: '2026-12-02T02:20:00.000Z',
    });
    f.clock.set('2026-12-03T02:00:05.000Z');
    f.clock.set('2026-12-04T02:00:05.000Z');
    expect(
      f
        .messages(self)
        .filter(({ senderName }) => senderName === '提醒')
        .map(({ sourceMeta }) => sourceMeta!.scheduledAt),
    ).toEqual(['2026-12-02T02:10:00+00:00', '2026-12-02T02:20:00+00:00']);
    expect(
      f
        .messages(self)
        .filter(({ senderName }) => senderName === '每日')
        .map(({ sourceMeta }) => sourceMeta!.scheduledAt),
    ).toEqual(['2026-12-03T10:00:00+08:00', '2026-12-04T10:00:00+08:00']);
    expect(f.store.timers.get(cron.id)).toMatchObject({
      status: 'active',
      nextFireAt: '2026-12-05T02:00:00.000Z',
    });
  });

  it('pauses and resumes without replaying what came due meanwhile', () => {
    const f = fixture();
    const agent = f.create('Alice');
    f.timers.start();
    const self = f.store.channels.selfChannelId(agent.id);
    const timer = f.timer(agent.id, self, { every: 'PT10M', timezone: 'UTC' });
    f.timers.setStatus(timer.id, 'paused');
    expect(f.clock.delays()).toEqual([]);
    f.clock.set('2026-12-02T03:00:00.000Z');
    expect(f.messages(self)).toHaveLength(0);
    f.timers.setStatus(timer.id, 'active');
    expect(f.store.timers.get(timer.id)).toMatchObject({
      status: 'active',
      nextFireAt: '2026-12-02T03:10:00.000Z',
    });
    f.clock.set('2026-12-02T03:10:00.000Z');
    expect(f.messages(self)).toHaveLength(1);
    expect(f.messages(self)[0]!.sourceMeta).toEqual({
      scheduledAt: '2026-12-02T03:10:00+00:00',
    });
    f.timers.setStatus(timer.id, 'paused');
    f.timers.setStatus(timer.id, 'paused');
    f.store.timers.complete(timer.id, '测试');
    expect(failure(() => f.timers.setStatus(timer.id, 'active')).statusCode).toBe(409);
  });

  it('splits waits beyond the timeout limit into segments', () => {
    const f = fixture();
    const agent = f.create('Alice');
    f.timers.start();
    const self = f.store.channels.selfChannelId(agent.id);
    f.timer(agent.id, self, { at: '2027-02-01T00:00:00Z' });
    expect(f.clock.delays()).toEqual([2 ** 31 - 1]);
    f.clock.set('2026-12-27T00:00:00.000Z');
    expect(f.messages(self)).toHaveLength(0);
    expect(f.clock.delays()).toHaveLength(1);
    f.clock.set('2027-02-01T00:00:00.000Z');
    expect(f.messages(self)).toHaveLength(1);
  });

  it('merges triggers missed while stopped into one message after a restart', () => {
    const f = fixture();
    const agent = f.create('Alice');
    f.timers.start();
    const self = f.store.channels.selfChannelId(agent.id);
    const repeating = f.timer(agent.id, self, {
      name: '每十分钟',
      every: 'PT10M',
      timezone: 'UTC',
    });
    const cron = f.timer(agent.id, self, { name: '每小时', cron: '0 * * * *', timezone: 'UTC' });
    const once = f.timer(agent.id, self, {
      name: '一次',
      at: '2026-12-02T02:30:00Z',
      timezone: 'UTC',
    });
    const future = f.timer(agent.id, self, { name: '明天', after: 'P1D' });
    f.timers.close();
    f.database.sqlite.close();

    const restarted = open(f.dir, fakeClock('2026-12-02T05:35:00.000Z'));
    restarted.timers.start();
    const bySender = (name: string) =>
      restarted.store.messages.list(self).filter((message) => message.senderName === name);
    expect(bySender('每十分钟')).toHaveLength(1);
    expect(bySender('每十分钟')[0]!.sourceMeta).toEqual({
      scheduledAt: '2026-12-02T02:10:00+00:00',
      missed: 20,
    });
    expect(bySender('每小时')[0]!.sourceMeta).toEqual({
      scheduledAt: '2026-12-02T03:00:00+00:00',
      missed: 2,
    });
    expect(bySender('一次')).toHaveLength(1);
    expect(bySender('一次')[0]!.sourceMeta).toEqual({ scheduledAt: '2026-12-02T02:30:00+00:00' });
    expect(bySender('明天')).toHaveLength(0);
    expect(restarted.store.timers.get(repeating.id)).toMatchObject({
      status: 'active',
      nextFireAt: '2026-12-02T05:40:00.000Z',
    });
    expect(restarted.store.timers.get(cron.id).nextFireAt).toBe('2026-12-02T06:00:00.000Z');
    expect(restarted.store.timers.get(once.id).status).toBe('completed');
    expect(restarted.store.timers.get(future.id).status).toBe('active');
  });

  it('writes messages into paused channels without waking, and queues them for stopped Agents', () => {
    const f = fixture();
    const alice = f.create('Alice');
    const bob = f.create('Bob');
    f.timers.start();
    const group = f.store.channels.createGroup('admin', '群', [alice.id, bob.id]);
    f.store.channels.update(group.id, { paused: true });
    f.timer('admin', group.id, { name: '暂停期间', after: 'PT5M' });
    f.clock.set('2026-12-02T02:05:00.000Z');
    expect(f.messages(group.id).at(-1)).toMatchObject({ senderKind: 'timer' });
    expect(f.store.inputs.hasPendingMessages(alice.id)).toBe(false);
    expect(f.store.deliveries.pendingCount(alice.id)).toBe(1);
    f.store.channels.update(group.id, { paused: false });
    expect(f.store.inputs.hasPendingMessages(alice.id)).toBe(true);
    expect(f.store.inputs.hasPendingMessages(bob.id)).toBe(true);
    f.store.agents.update(bob.id, { control: 'stopped' });
    f.timer('admin', f.store.channels.selfChannelId(bob.id), { name: '给 Bob', after: 'PT5M' });
    f.clock.set('2026-12-02T02:10:00.000Z');
    expect(f.store.deliveries.pendingCount(bob.id)).toBeGreaterThan(0);
  });

  it('completes timers when the channel is deleted or the creator leaves it, and removes an Agent timers', () => {
    const f = fixture();
    const alice = f.create('Alice');
    const bob = f.create('Bob');
    f.timers.start();
    const group = f.store.channels.createGroup('admin', '群', [alice.id, bob.id]);
    const other = f.store.channels.createGroup('admin', '另一个群', [alice.id, bob.id]);
    const byAlice = f.timer(alice.id, group.id, { every: 'PT10M' });
    const byBob = f.timer(bob.id, group.id, { every: 'PT10M' });
    const byAdmin = f.timer('admin', group.id, { every: 'PT10M' });
    f.store.channels.removeMember(group.id, alice.id);
    expect(f.store.timers.get(byAlice.id)).toMatchObject({
      status: 'completed',
      completedReason: '创建者已离开该频道',
      nextFireAt: null,
    });
    expect(f.store.timers.get(byBob.id).status).toBe('active');
    f.store.channels.deleteGroup(group.id);
    for (const id of [byBob.id, byAdmin.id])
      expect(f.store.timers.get(id)).toMatchObject({
        status: 'completed',
        completedReason: '群聊已删除',
      });
    expect(failure(() => f.timer('admin', group.id, { every: 'PT10M' })).statusCode).toBe(409);

    const remaining = f.timer(bob.id, other.id, { every: 'PT10M' });
    const toBobAdminChat = f.timer('admin', bob.channelId, { every: 'PT10M' });
    const toBobSelf = f.timer('admin', f.store.channels.selfChannelId(bob.id), { every: 'PT10M' });
    f.clock.set('2026-12-02T02:05:00.000Z');
    f.store.agents.delete(bob.id);
    expect(() => f.store.timers.get(remaining.id)).toThrow('定时不存在');
    expect(f.store.timers.get(toBobAdminChat.id)).toMatchObject({
      status: 'completed',
      completedReason: 'Agent 已删除',
    });
    expect(f.store.timers.get(toBobSelf.id)).toMatchObject({
      status: 'completed',
      completedReason: '个人频道已关闭',
    });
    expect(f.store.channels.get(f.store.channels.selfChannelId(bob.id)).deletedAt).not.toBeNull();
    expect(failure(() => f.timer('admin', bob.channelId, { every: 'PT10M' })).statusCode).toBe(409);
    f.clock.set('2026-12-02T03:00:00.000Z');
    expect(f.messages(other.id).filter(({ senderKind }) => senderKind === 'timer')).toHaveLength(0);
  });

  it('accepts only Isles channels the creator belongs to', () => {
    const f = fixture();
    const alice = f.create('Alice');
    const bob = f.create('Bob');
    const group = f.store.channels.createGroup('admin', '群', [bob.id]);
    const external = { id: randomUUID() };
    const at = new Date().toISOString();
    f.store.db
      .insert(channels)
      .values({
        id: external.id,
        platform: 'telegram',
        kind: 'group',
        name: 'TG',
        externalId: 'chat',
        createdBy: 'admin',
        createdAt: at,
        updatedAt: at,
      })
      .run();
    f.store.db
      .insert(channelMembers)
      .values({ channelId: external.id, participantId: alice.id, addedBy: 'admin', joinedAt: at })
      .run();
    expect(failure(() => f.timer(alice.id, external.id, { after: 'PT5M' }))).toMatchObject({
      statusCode: 400,
      message: '定时可以发往 Isles 频道',
    });
    expect(failure(() => f.timer('admin', external.id, { after: 'PT5M' })).statusCode).toBe(400);
    expect(failure(() => f.timer(alice.id, group.id, { after: 'PT5M' })).statusCode).toBe(403);
    expect(
      failure(() => f.timer(alice.id, f.store.channels.selfChannelId(bob.id), { after: 'PT5M' }))
        .statusCode,
    ).toBe(403);
    expect(
      failure(() => f.timer(bob.id, group.id, { after: 'PT5M', mentions: [alice.id] })).statusCode,
    ).toBe(400);
    expect(f.timer(bob.id, group.id, { after: 'PT5M', mentions: [bob.id] }).mentions).toEqual([
      bob.id,
    ]);
    const direct = f.store.channels.ensureAgentDirect(alice.id, bob.id);
    expect(f.timer('admin', direct.id, { after: 'PT5M' }).channelId).toBe(direct.id);
    expect(f.timer(alice.id, direct.id, { after: 'PT5M' }).channelId).toBe(direct.id);
  });

  it('deletes only timers the Agent created', () => {
    const f = fixture();
    const alice = f.create('Alice');
    const bob = f.create('Bob');
    const group = f.store.channels.createGroup('admin', '群', [alice.id, bob.id]);
    const mine = f.timer(alice.id, group.id, { every: 'PT10M' });
    expect(failure(() => f.timers.delete(mine.id, bob.id)).statusCode).toBe(403);
    expect(f.store.timers.listFor(bob.id).map(({ id }) => id)).toEqual([mine.id]);
    expect(f.store.timers.forCreator(bob.id)).toEqual([]);
    f.timers.delete(mine.id, alice.id);
    expect(f.store.timers.list()).toEqual([]);
    expect(f.messages(group.id).some(({ senderKind }) => senderKind === 'timer')).toBe(false);
  });
});
