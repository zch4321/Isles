import { z } from 'zod';
import { type ToolContext, result } from '../context.js';

export function registerExternal({ server, runtime, id, agent }: ToolContext) {
  const names = runtime.tools
    .list(agent)
    .tools.filter((tool) => tool.kind === 'mcp')
    .map((tool) => tool.id);
  if (!names.length) return;
  const service = z.enum(names);
  server.registerTool(
    'list_mcp_tools',
    {
      description:
        'List the tools and input schemas of one enabled external MCP server. Pass nextCursor as cursor for more.',
      inputSchema: { server: service, cursor: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server, cursor }) => result(await runtime.tools.external(id, server).list(cursor)),
  );
  server.registerTool(
    'call_mcp_tool',
    {
      description:
        'Call an enabled external MCP tool using the schema returned by list_mcp_tools. Desktop actions run on the configured host.',
      inputSchema: {
        server: service,
        tool: z.string().min(1).max(256),
        arguments: z.record(z.string(), z.unknown()).default({}),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    ({ server, tool, arguments: args }, { signal }) =>
      runtime.tools.external(id, server).call(tool, args, signal),
  );
}
