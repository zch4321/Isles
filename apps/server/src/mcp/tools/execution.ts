import { z } from 'zod';
import { type ToolContext, result } from '../context.js';

const target = {
  agentId: z
    .uuid()
    .describe('ID from list_contacts of a member in your creation tree, excluding yourself.'),
};

export function registerExecution({ server, runtime, agent, id, store }: ToolContext) {
  if (!agent.permissions.createAgents) return;
  server.registerTool(
    'inspect_agent',
    {
      description:
        'Inspect a descendant’s execution without consuming messages. Omit runId to list recent runs including native subagent activity. Pass runId to read output and tool items. Use nextOffset for more; for truncated text repeat with that item’s offset and nextTextOffset as textOffset.',
      inputSchema: {
        ...target,
        runId: z.uuid().optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(20).default(8),
        textOffset: z.number().int().min(0).max(128000).default(0),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ agentId, ...query }) => {
      const member = runtime.agents.executionTarget(id, agentId);
      return result({
        agentId,
        name: member.name,
        ...runtime.directory.presence(member),
        sessionId: member.threadId,
        ...store.runs.inspect(agentId, query),
      });
    },
  );
  server.registerTool(
    'interrupt_agent',
    {
      description:
        'Interrupt the current main turn of a descendant. Pass runId to avoid interrupting a newer turn. Further messages can still run. An active result means cancellation is pending.',
      inputSchema: { ...target, runId: z.uuid().optional() },
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    async ({ agentId, runId }) => {
      runtime.agents.executionTarget(id, agentId);
      return result(await runtime.scheduler.interrupt(agentId, runId));
    },
  );
  for (const action of ['stop', 'resume'] as const) {
    const stop = action === 'stop';
    server.registerTool(
      stop ? 'stop_agent' : 'resume_agent',
      {
        description: stop
          ? 'Stop a descendant and queue new messages until resumed. Set subtree to include its descendants.'
          : 'Resume a stopped descendant in its existing session and process pending input. Set subtree to include its descendants.',
        inputSchema: { ...target, subtree: z.boolean().default(false) },
        annotations: { destructiveHint: stop, openWorldHint: false },
      },
      async ({ agentId, subtree }) => {
        runtime.agents.executionTarget(id, agentId);
        const control = stop ? 'stopped' : 'running';
        const members = subtree
          ? await runtime.setSubtreeControl(agentId, control)
          : [await runtime.setAgentControl(agentId, control)];
        return result({
          agents: members.map((member) => ({
            agentId: member.id,
            control: member.control,
            status: member.onlineStatus,
          })),
        });
      },
    );
  }
}
