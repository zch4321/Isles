import { Cron } from 'croner';
import { HttpError } from '../errors.js';

export const MIN_EVERY_MS = 60_000;
/** Occurrences merged into one message after downtime stop being counted here. */
export const MISSED_LIMIT = 1000;

const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

export type ScheduleKind = 'at' | 'every' | 'cron';

export interface ScheduleRule {
  kind: ScheduleKind;
  schedule: string;
  timezone: string;
  until: string | null;
}

export interface RuleInput {
  at?: string | undefined;
  after?: string | undefined;
  every?: string | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
  until?: string | undefined;
}

export function serviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** ISO 8601 duration made of weeks, days, hours, minutes and seconds. */
export function parseDuration(text: string): number {
  const match = DURATION.exec(text.trim());
  const valid = match && match.slice(1).some((part) => part !== undefined) && !/T$/i.test(text);
  if (!valid)
    throw new HttpError(
      400,
      `时长“${text}”无法识别，请使用 ISO 8601 格式，例如 PT30M、P1D、P1W、P1DT2H30M`,
    );
  const [weeks, days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  const total =
    ((weeks! * 7 + days!) * 24 * 3600 + hours! * 3600 + minutes! * 60 + seconds!) * 1000;
  if (!Number.isSafeInteger(total) || total <= 0)
    throw new HttpError(400, `时长“${text}”需要大于 0`);
  return total;
}

export function parseInstant(text: string, field: string): Date {
  const date = ISO_TIME.test(text.trim()) ? new Date(text.trim()) : undefined;
  if (!date || Number.isNaN(date.getTime()))
    throw new HttpError(
      400,
      `${field} 请使用带时区偏移的 ISO 8601 时间，例如 2026-12-02T18:00:00+08:00`,
    );
  return date;
}

export function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new HttpError(400, `时区“${timeZone}”无法识别，请使用 IANA 时区，例如 Asia/Shanghai`);
  }
  return timeZone;
}

/** An ISO 8601 time with the zone's own UTC offset, truncated to whole seconds. */
export function formatInZone(date: Date | string, timeZone: string): string {
  const instant = typeof date === 'string' ? new Date(date) : date;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName!.replace('GMT', '');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

function cronOf(expression: string, timezone: string): Cron {
  try {
    return new Cron(expression, { timezone, paused: true });
  } catch (error) {
    throw new HttpError(
      400,
      `cron 表达式“${expression}”无法识别：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function nextCron(cron: Cron, after: Date): Date | null {
  try {
    return cron.nextRun(after);
  } catch {
    throw new HttpError(400, 'cron 表达式或时区无法计算下一次触发时间');
  }
}

export interface ResolvedRule extends ScheduleRule {
  firstFireAt: Date;
}

/** Validates the one chosen rule and computes its first trigger. */
export function resolveRule(input: RuleInput, now: Date): ResolvedRule {
  const chosen = (['at', 'after', 'every', 'cron'] as const).filter(
    (key) => input[key] !== undefined,
  );
  if (chosen.length !== 1) throw new HttpError(400, '请在 at、after、every、cron 中选择一项');
  const timezone = validateTimeZone(input.timezone ?? serviceTimeZone());
  const until = input.until === undefined ? null : parseInstant(input.until, 'until');
  let kind: ScheduleKind;
  let schedule: string;
  let firstFireAt: Date;
  if (input.at !== undefined || input.after !== undefined) {
    if (until) throw new HttpError(400, 'until 用于重复定时，请改用 every 或 cron');
    kind = 'at';
    firstFireAt =
      input.at !== undefined
        ? parseInstant(input.at, 'at')
        : new Date(now.getTime() + parseDuration(input.after!));
    if (firstFireAt.getTime() <= now.getTime())
      throw new HttpError(400, `触发时间需要晚于当前时间 ${formatInZone(now, timezone)}`);
    schedule = formatInZone(firstFireAt, timezone);
  } else if (input.every !== undefined) {
    const interval = parseDuration(input.every);
    if (interval < MIN_EVERY_MS) throw new HttpError(400, '重复间隔至少 1 分钟，例如 PT1M');
    kind = 'every';
    schedule = input.every.trim().toUpperCase();
    firstFireAt = new Date(now.getTime() + interval);
  } else {
    const expression = input.cron!.trim().replace(/\s+/g, ' ');
    if (expression.split(' ').length !== 5)
      throw new HttpError(400, 'cron 表达式需要 5 段：分 时 日 月 周，例如 0 18 * * 1-5');
    const next = nextCron(cronOf(expression, timezone), now);
    if (!next) throw new HttpError(400, `cron 表达式“${expression}”没有后续触发时间`);
    kind = 'cron';
    schedule = expression;
    firstFireAt = next;
  }
  if (until) {
    if (until.getTime() <= now.getTime()) throw new HttpError(400, 'until 需要晚于当前时间');
    if (firstFireAt.getTime() > until.getTime())
      throw new HttpError(400, '第一次触发时间晚于 until，请延后结束时间');
  }
  return { kind, schedule, timezone, until: until?.toISOString() ?? null, firstFireAt };
}

export interface Advance {
  /** Further occurrences up to now that fold into one message. */
  missed: number;
  /** The first occurrence after now; null once the timer is finished. */
  next: Date | null;
}

/**
 * Moves a repeating timer past `now`, counting the extra occurrences between `first`
 * (the one being delivered) and `now`.
 */
export function advance(
  rule: { scheduleKind: ScheduleKind; schedule: string; timezone: string; until: string | null },
  first: Date,
  now: Date,
): Advance {
  if (rule.scheduleKind === 'at') return { missed: 0, next: null };
  const until = rule.until === null ? Infinity : Date.parse(rule.until);
  const limit = Math.min(now.getTime(), until);
  let missed = 0;
  let next: Date | null;
  if (rule.scheduleKind === 'every') {
    const interval = parseDuration(rule.schedule);
    missed = limit >= first.getTime() ? Math.floor((limit - first.getTime()) / interval) : 0;
    next = new Date(first.getTime() + (missed + 1) * interval);
  } else {
    const cron = cronOf(rule.schedule, rule.timezone);
    let cursor = first;
    for (;;) {
      const candidate = nextCron(cron, cursor);
      if (!candidate) {
        next = null;
        break;
      }
      if (candidate.getTime() > limit) {
        next = candidate;
        break;
      }
      missed++;
      cursor = candidate;
      if (missed >= MISSED_LIMIT) {
        next = nextCron(cron, new Date(Math.max(limit, cursor.getTime())));
        break;
      }
    }
  }
  if (next && next.getTime() > until) next = null;
  return { missed, next };
}
