import type {
  Agent,
  AgentOnlineStatus,
  Delivery,
  DeliveryStatus,
  Run,
  RunPhase,
  RunStatus,
} from '@isles/contracts';

export type AgentDisplayStatus = AgentOnlineStatus | 'deleted';
type RunDisplayStatus = Exclude<RunStatus, 'active'> | RunPhase;

export const agentDisplayStatus = (agent: Agent): AgentDisplayStatus =>
  agent.lifecycle === 'deleted' ? 'deleted' : agent.onlineStatus;

export const runDisplayStatus = (run: Run): RunDisplayStatus =>
  run.status === 'active' ? (run.phase ?? 'starting') : run.status;

export const agentStatusLabels: Record<AgentDisplayStatus, string> = {
  starting: '启动中',
  needs_attention: '需要处理',
  stopped: '已停止',
  waiting_for_user: '等你',
  busy: '忙碌',
  idle: '空闲',
  deleted: '已删除',
};

export const deliveryLabels: Record<DeliveryStatus, string> = {
  pending: '排队中',
  in_flight: '投递中',
  seen: '已送达',
  folded: '已折叠',
  dropped: '已取消',
  rejected: '投递失败',
  unknown: '待核对',
};

export const deliveryLabel = ({ status, mode }: Delivery) =>
  status === 'seen' && mode === 'mcp' ? '已通过 MCP 接收' : deliveryLabels[status];

export const runStatusLabels: Record<RunDisplayStatus, string> = {
  starting: '启动中',
  running: '执行中',
  waiting: '等待回答',
  completed: '已完成',
  interrupted: '已中断',
  failed: '失败',
  unknown: '待核对',
};

/** Background utilities for the status dots on avatars, badges and runs. */
export const agentStatusTone: Record<AgentDisplayStatus, string> = {
  starting: 'bg-st-paused',
  needs_attention: 'bg-st-error',
  stopped: 'bg-st-paused',
  waiting_for_user: 'bg-st-waiting',
  busy: 'bg-st-running',
  idle: 'bg-st-idle',
  deleted: 'bg-st-paused/50',
};

export const runStatusTone: Record<RunDisplayStatus, string> = {
  starting: 'bg-st-queued',
  running: 'bg-st-running',
  waiting: 'bg-st-waiting',
  completed: 'bg-st-idle',
  interrupted: 'bg-st-paused',
  failed: 'bg-st-error',
  unknown: 'bg-st-waiting',
};

/** Text + soft background pairs for status badges. */
export const agentStatusBadge: Record<AgentDisplayStatus, string> = {
  starting: 'bg-st-paused-soft text-ink-2',
  needs_attention: 'bg-st-error-soft text-st-error',
  stopped: 'bg-st-paused-soft text-ink-2',
  waiting_for_user: 'bg-attention-soft text-attention-ink',
  busy: 'bg-st-running-soft text-st-running',
  idle: 'bg-st-idle-soft text-st-idle',
  deleted: 'bg-st-paused-soft text-ink-3',
};

const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' });

export const formatTime = (value: string) => time.format(new Date(value));
export const formatDateTime = (value: string) => dateTime.format(new Date(value));

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export function dateLabel(value: string) {
  const date = new Date(value);
  const now = new Date();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) return '今天';
  if (days === 1) return '昨天';
  return date.toLocaleDateString(
    'zh-CN',
    date.getFullYear() === now.getFullYear()
      ? { month: 'long', day: 'numeric' }
      : { year: 'numeric', month: 'long', day: 'numeric' },
  );
}

/** Time for today, otherwise the day, as chat lists usually show. */
export function listTime(value: string) {
  const label = dateLabel(value);
  return label === '今天' ? formatTime(value) : label;
}

export const sameDay = (a: string, b: string) =>
  startOfDay(new Date(a)) === startOfDay(new Date(b));

export function formatDuration(from: string, to: string) {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : '操作失败';
