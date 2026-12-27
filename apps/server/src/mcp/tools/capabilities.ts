import { z } from 'zod';
import { harnessIdSchema, capabilityIdSchema } from '@isles/contracts';
import { type ToolContext, result } from '../context.js';

export function registerCapabilities({ server, runtime, id }: ToolContext) {
  server.registerTool(
    'list_capabilities',
    {
      description:
        'Discover your tools, MCP servers, skills, registered harnesses, availability and native capabilities. Pass a harness ID to include its selectable models, defaults and reasoning levels.',
      inputSchema: { harness: harnessIdSchema.optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ harness }) => {
      const current = runtime.scheduler.controlGuard(id, '当前运行状态已变化，请重新查询可用能力');
      const descriptors = harness
        ? [runtime.harnesses.get(harness).descriptor]
        : runtime.harnesses.list();
      const harnesses = await Promise.all(
        descriptors.map(async ({ id, displayName, capabilities }) => {
          const { catalog } = runtime.harnesses.get(id);
          const entry = { id, displayName, capabilities };
          try {
            const { available, authenticated, error, version } = await catalog.status();
            const models =
              harness && available && authenticated ? await catalog.models() : undefined;
            return {
              ...entry,
              available,
              authenticated,
              version,
              models,
              ...(error && { error: runtime.workspace.redactor.text(error) }),
            };
          } catch (error) {
            return { ...entry, available: false, error: runtime.workspace.redactor.text(error) };
          }
        }),
      );
      current();
      return result({ harnesses, ...runtime.tools.list(runtime.scheduler.running(id)) });
    },
  );
  if (runtime.tools.list(runtime.store.agents.get(id)).skills.length) {
    server.registerTool(
      'read_skill',
      {
        description:
          'Load an enabled SKILL.md or one of its referenced text resources. Use relative paths inside the skill directory.',
        inputSchema: {
          skill: capabilityIdSchema,
          resource: z.string().min(1).max(1024).optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ skill, resource }) => result(await runtime.tools.readSkill(id, skill, resource)),
    );
  }
}
