import { z } from 'zod';
import {
  agentInstructionsSchema,
  agentPermissionsInputSchema,
  agentRoleSchema,
  harnessIdSchema,
  workspacePathsSchema,
} from '@isles/contracts';
import { type ToolContext, result } from '../context.js';

export function registerAgents({ server, runtime, store, agent, id }: ToolContext) {
  server.registerTool(
    'list_contacts',
    {
      description:
        'List Admin and every Isles Agent with full IDs, roles, harnesses, models and current status (idle, busy, waiting, starting, stopped, error). directChannelId appears when you already have a direct chat. Use full IDs to message Agents with agent:<agentId> and to invite them to groups.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => result({ contacts: runtime.directory.contacts(id) }),
  );
  if (agent.permissions.createAgents) {
    server.registerTool(
      'create_agent',
      {
        description:
          'Create an Isles Agent with its own session and a direct chat with you. It starts in the background: the result is { agentId, channelId, status } where channelId is your direct chat; hand over its first task there. harness defaults to yours (any ready harness). model and reasoningEffort default to yours on the same harness, otherwise to that harness default. permissions, dangerFullAccess and workspacePaths must stay within what you hold. Live message intake follows yours.',
        inputSchema: {
          name: z.string().trim().min(1).max(80),
          role: agentRoleSchema.optional().describe('One-line role shown in list_contacts.'),
          instructions: agentInstructionsSchema
            .optional()
            .describe('Detailed role instructions written into its AGENTS.md.'),
          harness: harnessIdSchema.optional(),
          model: z.string().min(1).max(120).optional(),
          reasoningEffort: z.string().min(1).max(24).optional(),
          permissions: agentPermissionsInputSchema
            .optional()
            .describe('Permissions to grant, each one you hold yourself.'),
          workspacePaths: workspacePathsSchema
            .optional()
            .describe('Additional directories, chosen from your own.'),
          dangerFullAccess: z.boolean().optional(),
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      async (input) => {
        const created = await runtime.agents.createAgentFor(id, input);
        return result({
          ...created,
          status: runtime.directory.presence(store.agents.get(created.agentId)).status,
        });
      },
    );
    server.registerTool(
      'update_agent',
      {
        description:
          'Update the role, role instructions or permissions of an Agent you created directly. Permissions you pass are merged into its current ones and must stay within yours. Changes take effect when it finishes its current work.',
        inputSchema: {
          agentId: z.uuid(),
          role: agentRoleSchema.optional(),
          instructions: agentInstructionsSchema.optional(),
          permissions: agentPermissionsInputSchema.optional(),
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      async ({ agentId, ...update }) => {
        const updated = await runtime.agents.updateAgentFor(id, agentId, update);
        return result({
          agentId,
          role: updated.role,
          instructions: updated.instructions,
          permissions: updated.permissions,
        });
      },
    );
    server.registerTool(
      'delete_agent',
      {
        description:
          'Delete an Agent you created directly. Its native process stops and it leaves its groups; its history stays available to Admin.',
        inputSchema: { agentId: z.uuid() },
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      async ({ agentId }) => {
        await runtime.agents.deleteAgentFor(id, agentId);
        return result({ agentId, deleted: true });
      },
    );
  }
}
