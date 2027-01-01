import type { Message, MessageRef } from '@isles/contracts';
import { inject, type InjectionKey } from 'vue';

export const openComparison: InjectionKey<(id: string) => void> = Symbol('openComparison');
export const openReference: InjectionKey<(message: MessageRef) => void> = Symbol('openReference');
export const openRun: InjectionKey<(id: string, run: string) => void> = Symbol('openRun');
export const citeMessage: InjectionKey<{
  enabled: () => boolean;
  reply: (message: Message) => void;
}> = Symbol('citeMessage');
export const comparisonId = (id: string) => /^compare-([0-9a-f-]{36})$/i.exec(id)?.[1];

export type InboxTab = 'questions' | 'important';
export interface WorkspaceActions {
  chat: (channelId: string) => void;
  locate: (id: string, kind?: 'agent' | 'group') => void;
  details: (channelId: string, runId?: string) => void;
  message: (message: MessageRef) => void;
  ask: (text?: string, members?: string[]) => void;
  group: (members?: string[], draft?: string) => void;
  alerts: (tab: InboxTab, memberId?: string) => void;
}
export const workspace: InjectionKey<WorkspaceActions> = Symbol('workspace');
export function useWorkspace() {
  const actions = inject(workspace);
  if (!actions) throw new Error('Workspace unavailable');
  return actions;
}

export type WorkspaceView = 'org' | 'chat' | 'split' | 'triage';
