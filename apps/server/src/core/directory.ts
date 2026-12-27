import type { AgentPresence } from '@isles/contracts';
import { ADMIN_ID, type AgentRecord, type Store } from '../storage/store.js';

export interface AdminContact {
  id: typeof ADMIN_ID;
  kind: 'admin';
  name: string;
}

export interface AgentContact {
  id: string;
  kind: 'agent';
  name: string;
  role: string;
  instructions: string;
  reasoningEffort: string;
  tools: string[];
  skills: string[];
  harness: string;
  model: string;
  createdBy: string;
  status: AgentPresence;
  detail?: string;
  directChannelId?: string;
  you?: true;
}

/** The address book Agents see: who exists, what they do and whether they can respond now. */
export class Directory {
  constructor(private readonly store: Store) {}

  /** First matching state wins; it reads the same signals as the UI online status. */
  presence(agent: AgentRecord): { status: AgentPresence; detail?: string } {
    const signals = this.store.agents.signals(agent);
    if (signals.starting) return { status: 'starting' };
    if (signals.error)
      return { status: 'error', ...(agent.error !== null && { detail: agent.error }) };
    if (signals.stopped) return { status: 'stopped' };
    if (signals.waiting) return { status: 'waiting' };
    return { status: signals.busy ? 'busy' : 'idle' };
  }

  contacts(forAgentId: string): (AdminContact | AgentContact)[] {
    const agents = this.store.agents.records();
    return [
      { id: ADMIN_ID, kind: 'admin', name: 'Admin' },
      ...agents.map((agent): AgentContact => {
        const { status, detail } = this.presence(agent);
        const direct =
          agent.id === forAgentId
            ? undefined
            : this.store.channels.findAgentDirect(forAgentId, agent.id);
        return {
          id: agent.id,
          kind: 'agent',
          name: agent.name,
          role: agent.role,
          instructions: agent.instructions,
          reasoningEffort: agent.reasoningEffort,
          tools: agent.tools,
          skills: agent.skills,
          harness: agent.harness,
          model: agent.model,
          createdBy: agent.createdBy,
          status,
          ...(detail !== undefined && { detail }),
          ...(direct && { directChannelId: direct.id }),
          ...(agent.id === forAgentId && { you: true as const }),
        };
      }),
    ];
  }
}
