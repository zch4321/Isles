import type { Channel, Timer, TimerStatus } from '@isles/contracts';
import { isAgentDirect, isIslesDirect, isSelfChannel } from './channels';

export type RuleKind = 'after' | 'at' | 'every' | 'cron';

export const ruleKinds: { id: RuleKind; label: string; placeholder: string; hint: string }[] = [
  { id: 'after', label: '多久之后', placeholder: 'PT30M', hint: 'ISO 8601 时长，如 PT30M、P1D' },
  {
    id: 'at',
    label: '指定时间',
    placeholder: '2026-12-02T18:00:00+08:00',
    hint: '带时区偏移的 ISO 8601 时间',
  },
  { id: 'every', label: '重复间隔', placeholder: 'PT1H', hint: '至少 PT1M，如 PT1H、P1D' },
  { id: 'cron', label: 'Cron', placeholder: '0 18 * * 1-5', hint: '分 时 日 月 周' },
];

export const timerStatusLabels: Record<TimerStatus, string> = {
  active: '运行中',
  paused: '已暂停',
  completed: '已完成',
};

export const timerStatusBadge: Record<TimerStatus, string> = {
  active: 'bg-st-running-soft text-st-running',
  paused: 'bg-st-paused-soft text-ink-2',
  completed: 'bg-st-idle-soft text-st-idle',
};

/** The rule as people read it: the stored value plus its time zone for cron. */
export function ruleLabel(timer: Pick<Timer, 'scheduleKind' | 'schedule' | 'timezone'>) {
  if (timer.scheduleKind === 'at') return `一次 · ${timer.schedule}`;
  if (timer.scheduleKind === 'every') return `每隔 ${timer.schedule}`;
  return `cron ${timer.schedule} · ${timer.timezone}`;
}

/** Channels a timer can write into, named by what they are. */
export function timerChannelName(channel: Channel) {
  if (isIslesDirect(channel)) return `与 ${channel.name} 的私聊`;
  if (isAgentDirect(channel)) return `Agent 私聊 · ${channel.name}`;
  return isSelfChannel(channel) ? channel.name : `群聊 · ${channel.name}`;
}

export function timerTarget(channel: Channel) {
  return channel.platform === 'isles' && !channel.deletedAt;
}
