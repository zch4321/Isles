import { agentDetailSchema, agentSchema, channelSchema, messagePageSchema } from '@isles/contracts';
import type { Agent } from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { buildApp } from '../src/app.js';
import type { TimerClock } from '../src/core/timer-service.js';
import { agentRoot } from '../src/runtime/workspace.js';
import { CodexAdapter } from '../src/harness/codex/adapter.js';
import type { HarnessCatalog } from '../src/harness/types.js';
import { MockHarness, codexAdapters, testCatalog, testConfig } from './helpers.js';

const secondCatalog: HarnessCatalog = {
  status: testCatalog.status,
  models: async () => [
    {
      id: 'second-other',
      model: 'second-other',
      displayName: 'Other',
      description: '',
      supportedReasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'high',
      isDefault: false,
    },
    {
      id: 'second-default',
      model: 'second-default',
      displayName: 'Default',
      description: '',
      supportedReasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'low',
      isDefault: true,
    },
  ],
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function text(result: Record<string, unknown>) {
  return (result.content as { type: string; text?: string }[])
    .filter(({ type }) => type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export async function fixture(options: { clock?: TimerClock; config?: string } = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'isles-orchestration-app-'));
  cleanups.push(() => temp.remove());
  if (options.config) await writeFile(join(temp.path, 'config.toml'), options.config);
  const harness = new MockHarness();
  // Native start-up of a named Agent waits until released, or fails when told to.
  const held = new Map<string, Promise<void>>();
  const failing = new Set<string>();
  const factory: typeof harness.factory = async (agent, handlers, baseUrl, connecting) => {
    await held.get(agent.name);
    if (failing.has(agent.name)) throw new Error('native start failed');
    return harness.factory(agent, handlers, baseUrl, connecting);
  };
  const app = await buildApp({
    config: testConfig(temp.path),
    ...(options.clock && { timerClock: options.clock }),
    adapterFactory: (workspace, config) => {
      const [codex] = codexAdapters(testCatalog, factory)(workspace, config) as [CodexAdapter];
      const second = Object.create(codex, {
        descriptor: { value: { ...codex.descriptor, id: 'second', displayName: 'Second' } },
        catalog: { value: secondCatalog },
      }) as CodexAdapter;
      return [codex, second];
    },
  });
  cleanups.push(() => app.close());
  harness.useStore(app.isles.store);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: Record<string, unknown>,
    expected = 200,
  ) => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body).toBe(expected);
    return response.body ? response.json() : undefined;
  };
  const detail = async (agent: Agent) =>
    agentDetailSchema.parse(await api('GET', `/api/agents/${agent.id}`));
  const create = async (name: string, extra: Record<string, unknown> = {}) => {
    const agent = agentSchema.parse(
      await api(
        'POST',
        '/api/agents',
        { harness: 'codex', name, model: 'test-model', reasoningEffort: 'high', ...extra },
        201,
      ),
    );
    await expect
      .poll(async () => (await detail(agent)).agent)
      .toMatchObject({ lifecycle: 'active', health: 'ok', onlineStatus: 'idle' });
    return (await detail(agent)).agent;
  };
  const connect = async (agent: Agent) => {
    const token = (
      await readFile(join(agentRoot(temp.path, agent), 'isles-mcp-token'), 'utf8')
    ).trim();
    const client = new Client({ name: 'orchestration-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`/mcp/${agent.id}`, base), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }) as Transport,
    );
    cleanups.push(() => client.close());
    return client;
  };
  const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: text(result) };
  };
  const ok = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await tool(client, name, args);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };
  const send = async (client: Client, channelId: string, body: string) =>
    JSON.parse(await ok(client, 'send_message', { channelId, body, clientId: randomUUID() })) as {
      seq: number;
      channelId: string;
      recipients: { id: string; name: string; status: string }[];
    };
  const channels = async (includeDeleted = false) =>
    channelSchema
      .array()
      .parse((await api('GET', `/api/channels?includeDeleted=${includeDeleted}`)).channels);
  const history = async (channelId: string) =>
    messagePageSchema.parse(await api('GET', `/api/channels/${channelId}/messages`)).messages;
  const input = (agent: Agent) =>
    (
      harness.latest(agent.id).calls.findLast((entry) => entry.method === 'turn/start')?.params
        .input as { text: string }[] | undefined
    )?.[0]?.text ?? '';
  const finish = async (agent: Agent, turns: number) => {
    await expect.poll(() => harness.bodies(agent.id).length).toBe(turns);
    const native = harness.latest(agent.id);
    await expect
      .poll(async () => (await detail(agent)).runs.some(({ turnId }) => turnId === native.turnId))
      .toBe(true);
    native.complete();
    await expect.poll(async () => (await detail(agent)).agent.onlineStatus).toBe('idle');
  };
  const ready = async (id: string) => {
    const agent = { id } as Agent;
    await expect
      .poll(async () => (await detail(agent)).agent)
      .toMatchObject({ lifecycle: 'active', health: 'ok', onlineStatus: 'idle' });
    return (await detail(agent)).agent;
  };
  const hold = (name: string) => {
    let release!: () => void;
    held.set(name, new Promise<void>((resolve) => (release = resolve)));
    return release;
  };
  return {
    app,
    harness,
    hold,
    ready,
    failing,
    temp,
    api,
    detail,
    create,
    connect,
    tool,
    ok,
    send,
    channels,
    history,
    input,
    finish,
  };
}
