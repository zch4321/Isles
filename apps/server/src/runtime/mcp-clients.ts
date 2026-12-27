import type { McpServerConfig } from '@isles/config';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { HttpError, type Redactor } from '../errors.js';

type Connection = {
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  connected: Promise<void>;
};

function configuredValues(values: Record<string, string> | undefined, redactor: Redactor) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, raw]) => {
      const value = raw.replace(/\$\{([a-zA-Z_][a-zA-Z_0-9]*)\}/g, (_, name: string) => {
        const env = process.env[name];
        if (env === undefined)
          throw new HttpError(503, `MCP 缺少环境变量 ${name}，请检查 Isles 的启动环境`);
        redactor.add(env);
        return env;
      });
      redactor.add({ [key]: value });
      return [key, value];
    }),
  );
}

/** Each configured server runs lazily in the calling Agent's own MCP session. */
export class McpClients {
  private readonly connections = new Map<string, Connection>();
  constructor(private readonly redactor: Redactor) {}

  private connect(id: string, spec: McpServerConfig, workspace: string) {
    const current = this.connections.get(id);
    if (current) return current;
    const transport =
      'url' in spec
        ? new StreamableHTTPClientTransport(new URL(spec.url), {
            requestInit: {
              headers: configuredValues(spec.headers, this.redactor),
              redirect: 'error',
            },
            // Also bound best-effort HTTP session deletion on shutdown.
            fetch: (url, init) =>
              fetch(url, {
                ...init,
                ...(init?.method === 'DELETE' && { signal: AbortSignal.timeout(2500) }),
              }),
          })
        : new StdioClientTransport({
            command: spec.command,
            args: spec.args ?? [],
            env: configuredValues(spec.env, this.redactor),
            cwd: spec.cwd ?? workspace,
            stderr: 'ignore',
          });
    const client = new Client({ name: 'isles', version: '0.4.0' });
    const forget = () => {
      if (this.connections.get(id)?.client === client) this.connections.delete(id);
    };
    client.onclose = forget;
    const connected = client
      .connect(transport as Transport, { timeout: 15_000 })
      .catch(async (error: unknown) => {
        forget();
        await client.close().catch(() => {});
        throw error;
      });
    const connection = { client, transport, connected };
    this.connections.set(id, connection);
    return connection;
  }

  async use<T>(
    id: string,
    spec: McpServerConfig,
    workspace: string,
    check: () => unknown,
    action: (client: Client) => Promise<T>,
  ) {
    try {
      const connection = this.connect(id, spec, workspace);
      await connection.connected;
      check();
      if (this.connections.get(id) !== connection)
        throw new HttpError(409, 'MCP 连接已更换，请重新查询工具');
      const value = await action(connection.client);
      check();
      return value;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `MCP 服务 ${id} 调用失败，请检查服务配置和连接`);
    }
  }

  async list(client: Client, spec: McpServerConfig, cursor?: string) {
    const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 20_000 });
    const tools = page.tools
      .filter((tool) => !spec.enabled_tools || spec.enabled_tools.includes(tool.name))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    return { tools, ...(page.nextCursor && { nextCursor: page.nextCursor }) };
  }
  async call(
    client: Client,
    spec: McpServerConfig,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    if (spec.enabled_tools && !spec.enabled_tools.includes(name))
      throw new HttpError(403, '请选择该服务已启用的工具');
    const value = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, CallToolResultSchema, {
        signal,
        timeout: 45_000,
      }),
    );
    // Keep native content blocks (including screenshots) but omit host-only metadata.
    const content = value.content.map((block) =>
      block.type === 'text'
        ? { type: 'text' as const, text: this.redactor.output(block.text) }
        : block,
    );
    if (value.structuredContent)
      content.push({
        type: 'text',
        text: this.redactor.output(JSON.stringify(value.structuredContent)),
      });
    return { content, isError: value.isError ?? false };
  }

  async close() {
    const opened = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(
      opened.map(async ({ client, transport }) => {
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId)
          await transport.terminateSession().catch(() => {});
        await client.close();
      }),
    );
  }
}
