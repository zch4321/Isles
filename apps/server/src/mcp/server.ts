import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { agentRoot } from '../runtime/workspace.js';
import { HttpError } from '../errors.js';
import type { Runtime } from '../runtime/runtime.js';
import { toolContext } from './context.js';
import { registerMessages } from './tools/messages.js';
import { registerChannels } from './tools/channels.js';
import { registerAgents } from './tools/agents.js';
import { registerExecution } from './tools/execution.js';
import { registerCapabilities } from './tools/capabilities.js';
import { registerExternal } from './tools/external.js';
import { registerBrowser } from './tools/browser.js';
import { registerSources } from './tools/sources.js';

const toolCallSchema = z.looseObject({
  method: z.literal('tools/call'),
  params: z.looseObject({ arguments: z.record(z.string(), z.unknown()).default({}) }),
});

function withToolArguments(body: unknown) {
  // The SDK expects an object for tool input even when all fields are optional.
  const result = toolCallSchema.safeParse(body);
  return result.success ? result.data : body;
}

export function registerMcp(app: FastifyInstance, runtime: Runtime) {
  const transports = new Set<StreamableHTTPServerTransport>();
  let closing = false;
  app.route<{ Params: { id: string } }>({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/:id',
    async handler(request, reply) {
      const store = runtime.store;
      const agent = store.agents.get(request.params.id);
      if (agent.lifecycle === 'deleted') throw new HttpError(401, 'Agent 已删除，MCP 身份已失效');
      let token: string;
      try {
        token = (
          await readFile(
            join(agentRoot(runtime.workspace.dataDir, agent), 'isles-mcp-token'),
            'utf8',
          )
        ).trim();
      } catch {
        throw new HttpError(401, 'MCP Agent 身份无效');
      }
      const authorization = Buffer.from(request.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${token}`);
      if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected))
        throw new HttpError(401, 'MCP Agent 身份无效');
      const current = store.agents.get(agent.id);
      if (current.lifecycle === 'deleted') throw new HttpError(401, 'Agent 已删除，MCP 身份已失效');
      const server = new McpServer({ name: 'isles', version: '0.4.0' });
      const context = toolContext(server, runtime, current);
      registerMessages(context);
      registerChannels(context);
      registerAgents(context);
      registerCapabilities(context);
      registerExternal(context);
      registerBrowser(context);
      registerExecution(context);
      registerSources(context);
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      // SDK 1.31's Node transport declares optional callback values differently
      // under exactOptionalPropertyTypes; its runtime implements Transport.
      await server.connect(transport as Transport);
      if (closing) {
        await server.close();
        throw new HttpError(503, 'Isles 正在关闭，请稍后重试');
      }
      transports.add(transport);
      reply.hijack();
      reply.raw.once('close', () => {
        transports.delete(transport);
        void transport.close();
        void server.close();
      });
      const body = request.body;
      await transport.handleRequest(
        request.raw,
        reply.raw,
        Array.isArray(body) ? body.map(withToolArguments) : withToolArguments(body),
      );
    },
  });
  return async () => {
    closing = true;
    await Promise.all([...transports].map((transport) => transport.close()));
  };
}
