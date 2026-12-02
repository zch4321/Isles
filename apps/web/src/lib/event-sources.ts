import type { EventSource } from '@isles/contracts';

export const eventSourceStatusLabels: Record<EventSource['status'], string> = {
  active: '接收中',
  disabled: '已停用',
};

export const eventSourceStatusBadge: Record<EventSource['status'], string> = {
  active: 'bg-st-running-soft text-st-running',
  disabled: 'bg-st-paused-soft text-ink-2',
};
