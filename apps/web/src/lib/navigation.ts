export type AgentFocus = { kind: 'account' | 'run' | 'question'; id: string };
export type MessageFocus = { seq: number };

export function focusSection(id: string) {
  const element = document.getElementById(id);
  element?.scrollIntoView({ block: 'nearest' });
  element?.focus({ preventScroll: true });
}
