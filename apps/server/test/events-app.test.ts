import {
  agentDetailSchema,
  agentSchema,
  eventSourceListSchema,
  eventSourceWithUrlSchema,
  messagePageSchema,
} from '@isles/contracts';
import type { Agent } from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { mkdtempDisposable, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { agentRoot } from '../src/runtime/workspace.js';
import { MockHarness, codexAdapters, freePort, testCatalog, testConfig } from './helpers.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const text = (result: Record<string, unknown>) =>
  (result.content as { type: string; text?: string }[])
    .filter(({ type }) => type === 'text')
    .map((block) => block.text)
    .join('\n');

async function fixture(options: { events?: boolean; logs?: string[] } = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'isles-events-app-'));
  cleanups.push(() => temp.remove());
  const harness = new MockHarness();
  const port = options.events === false ? undefined : await freePort();
  const app = await buildApp({
    config: testConfig(temp.path, {
      ...(port && { ISLES_EVENTS_LISTEN: `127.0.0.1:${port}` }),
      ...(options.logs && { ISLES_LOG_LEVEL: 'trace' }),
    }),
    ...(options.logs && {
      logStream: { write: (line: string) => void options.logs!.push(line), close() {} },
    }),
    adapterFactory: codexAdapters(testCatalog, harness.factory),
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
    const client = new Client({ name: 'events-test', version: '1' });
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
  const input = (agent: Agent) =>
    (
      harness.latest(agent.id).calls.findLast((entry) => entry.method === 'turn/start')?.params
        .input as { text: string }[] | undefined
    )?.[0]?.text ?? '';
  const history = async (channelId: string) =>
    messagePageSchema.parse(await api('GET', `/api/channels/${channelId}/messages`)).messages;
  const hook = (
    url: string,
    body: string | Buffer,
    headers: Record<string, string> = { 'content-type': 'application/json' },
  ) => fetch(url, { method: 'POST', body: new Uint8Array(Buffer.from(body)), headers });
  return {
    app,
    harness,
    temp,
    port,
    base,
    api,
    detail,
    create,
    connect,
    tool,
    ok,
    input,
    history,
    hook,
  };
}

const grant = (f: Awaited<ReturnType<typeof fixture>>, agent: Agent) =>
  f.api('PATCH', `/api/agents/${agent.id}`, { permissions: { createEventSources: true } });

describe('event listener', () => {
  it('starts with the app on its own port and serves only /hooks', async () => {
    const f = await fixture();
    const address = f.app.eventsAddress();
    expect(address).toEqual({ host: '127.0.0.1', port: f.port });
    const hooks = `http://127.0.0.1:${f.port}`;
    for (const [method, path] of [
      ['GET', '/api/health'],
      ['GET', '/'],
      ['POST', '/api/agents'],
      ['GET', '/api/events'],
      ['POST', '/mcp/x'],
      ['POST', '/hooks/x'],
    ] as const)
      expect((await fetch(hooks + path, { method })).status, `${method} ${path}`).toBe(404);
    expect((await fetch(`${f.base}/hooks/x/y`, { method: 'POST' })).status).toBe(404);
    const created = eventSourceWithUrlSchema.parse(
      await f.api(
        'POST',
        '/api/event-sources',
        { name: 'CI', channelId: (await f.create('Alice')).selfChannelId },
        201,
      ),
    );
    expect(created.url).toBe(`${hooks}/hooks/${created.id}/${created.url.split('/').pop()}`);
    expect((await f.hook(created.url, '{}')).status).toBe(202);
    await f.app.close();
    cleanups.length = 0;
    await expect(fetch(created.url, { method: 'POST' })).rejects.toThrow();
  });

  it('stays off without [events]', async () => {
    const f = await fixture({ events: false });
    expect(f.app.eventsAddress()).toBeNull();
    expect(await f.api('GET', '/api/event-sources')).toEqual({
      enabled: false,
      publicUrl: null,
      sources: [],
    });
    const alice = await f.create('Alice');
    expect(
      (
        await f.api(
          'POST',
          '/api/event-sources',
          { name: 'CI', channelId: alice.selfChannelId },
          409,
        )
      ).error,
    ).toContain('[events]');
    await grant(f, alice);
    const denied = await f.tool(await f.connect(alice), 'create_event_source', { name: 'CI' });
    expect(denied).toMatchObject({ isError: true });
    expect(denied.text).toBe(
      '开启事件接收后可以创建事件源，请 Admin 在 config.toml 的 [events] 中设置 listen 与 public_url。',
    );
  });
});

describe('event sources over MCP', () => {
  it('shows the tools with the permission, wakes the Agent and renders the event header', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const names = async (client: Client) =>
      (await client.listTools()).tools.map(({ name }) => name);
    expect(await names(await f.connect(alice))).not.toContain('create_event_source');
    const granted = agentSchema.parse(await grant(f, alice));
    expect(granted.permissions.createEventSources).toBe(true);
    const fromAlice = await f.connect(granted);
    expect(await names(fromAlice)).toEqual(
      expect.arrayContaining(['create_event_source', 'list_event_sources', 'delete_event_source']),
    );

    const created = JSON.parse(
      await f.ok(fromAlice, 'create_event_source', { name: 'GitHub' }),
    ) as {
      sourceId: string;
      url: string;
    };
    expect(created.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${f.port}/hooks/${created.sourceId}/[\\w-]{43}$`),
    );
    const listed = await f.ok(fromAlice, 'list_event_sources');
    expect(listed).not.toContain(created.url.split('/').pop());
    expect(listed).not.toContain('url');
    expect(JSON.parse(listed).sources).toEqual([
      {
        id: created.sourceId,
        name: 'GitHub',
        channelId: alice.selfChannelId,
        channel: 'self',
        status: 'active',
        lastReceivedAt: null,
      },
    ]);

    const response = await f.hook(created.url, '{"action":"opened","number":42}', {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ channelId: alice.selfChannelId, seq: 1 });
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(1);
    expect(f.input(alice)).toContain(
      '[channel: self, seq: 1, from: event:"GitHub", type: "pull_request"]\n{"action":"opened","number":42}',
    );
    expect(
      JSON.parse(await f.ok(fromAlice, 'list_event_sources')).sources[0].lastReceivedAt,
    ).toEqual(expect.any(String));

    const big = JSON.stringify({ data: 'x'.repeat(40_000) });
    await f.hook(created.url, big);
    const read = await f.ok(fromAlice, 'read_messages', { channelId: 'self' });
    const encoded = /payload: ("(?:[^"\\]|\\.)*")/.exec(read)?.[1];
    const file = JSON.parse(encoded!) as string;
    expect(file).toContain(join(sep, '.isles', 'events', created.sourceId) + sep);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).toBe(big);
    expect(read).toContain('[truncated]');

    await f.ok(fromAlice, 'delete_event_source', { sourceId: created.sourceId });
    expect((await f.hook(created.url, '{}')).status).toBe(404);
    expect(JSON.parse(await f.ok(fromAlice, 'list_event_sources')).sources).toEqual([]);
  });

  it('targets private, direct and group channels, lists only its own and refuses others', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    await grant(f, alice);
    await grant(f, bob);
    const fromAlice = await f.connect(alice);
    const fromBob = await f.connect(bob);
    const group = (await f.api(
      'POST',
      '/api/channels',
      { name: '支付重构', memberIds: [alice.id] },
      201,
    )) as { id: string };
    const toPrivate = JSON.parse(
      await f.ok(fromAlice, 'create_event_source', { name: 'A', channelId: 'private' }),
    ) as { sourceId: string; url: string };
    const toGroup = JSON.parse(
      await f.ok(fromAlice, 'create_event_source', { name: 'B', channelId: group.id }),
    ) as { sourceId: string; url: string };
    expect((await f.hook(toPrivate.url, '"x"')).status).toBe(202);
    expect((await f.hook(toGroup.url, '"y"')).status).toBe(202);
    expect((await f.history(alice.channelId)).at(-1)).toMatchObject({
      senderKind: 'event',
      senderName: 'A',
    });
    expect((await f.history(group.id)).at(-1)).toMatchObject({ senderName: 'B' });

    expect(
      (await f.tool(fromBob, 'create_event_source', { name: 'X', channelId: group.id })).isError,
    ).toBe(true);
    expect(JSON.parse(await f.ok(fromBob, 'list_event_sources')).sources).toEqual([]);
    const stolen = await f.tool(fromBob, 'delete_event_source', { sourceId: toGroup.sourceId });
    expect(stolen).toMatchObject({ isError: true });
    expect(
      (await f.tool(fromAlice, 'create_event_source', { name: 'X', channelId: 'agent:' + bob.id }))
        .text,
    ).toContain('发送第一条消息后建立私聊');

    await f.api('PATCH', `/api/agents/${alice.id}`, { permissions: { createEventSources: false } });
    for (const [name, args] of [
      ['create_event_source', { name: 'Z' }],
      ['list_event_sources', {}],
      ['delete_event_source', { sourceId: toPrivate.sourceId }],
    ] as const)
      expect((await f.tool(fromAlice, name, args)).isError, name).toBe(true);
    await expect(
      (async () =>
        f.app.isles.runtime.createEventSource(alice.id, {
          name: 'Z',
          channelId: alice.selfChannelId,
        }))(),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('event sources over REST', () => {
  it('lets Admin create, disable, enable, rotate and delete sources and announces changes', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const group = (await f.api(
      'POST',
      '/api/channels',
      { name: '支付重构', memberIds: [alice.id] },
      201,
    )) as { id: string };
    const cursor = f.app.isles.store.cursor();
    const created = eventSourceWithUrlSchema.parse(
      await f.api('POST', '/api/event-sources', { name: 'GitHub', channelId: group.id }, 201),
    );
    expect(created).toMatchObject({
      createdBy: 'admin',
      createdByName: 'Admin',
      channelId: group.id,
      status: 'active',
      lastReceivedAt: null,
    });
    expect(JSON.stringify(created)).not.toContain('tokenHash');
    const events = () =>
      f.app.isles.store
        .eventsAfter(cursor)
        .filter(
          (event) => event.type === 'event_source' && event.data.eventSourceId === created.id,
        );
    expect(events()).toHaveLength(1);

    const list = eventSourceListSchema.parse(await f.api('GET', '/api/event-sources'));
    expect(list).toMatchObject({
      enabled: true,
      publicUrl: `http://127.0.0.1:${f.port}`,
      sources: [{ id: created.id }],
    });
    expect(JSON.stringify(list)).not.toContain(created.url.split('/').pop());

    await f.hook(created.url, '{"a":1}', {
      'content-type': 'application/json',
      'x-github-event': 'ping',
    });
    expect(f.app.isles.store.eventSources.get(created.id).lastReceivedAt).not.toBeNull();
    expect(events().length).toBeGreaterThan(1);

    expect(
      await f.api('PATCH', `/api/event-sources/${created.id}`, { status: 'disabled' }),
    ).toMatchObject({
      status: 'disabled',
      disabledReason: 'Admin 已停用',
    });
    expect((await f.hook(created.url, '{}')).status).toBe(404);
    expect(
      await f.api('PATCH', `/api/event-sources/${created.id}`, { status: 'active' }),
    ).toMatchObject({
      status: 'active',
      disabledReason: null,
    });

    const rotated = eventSourceWithUrlSchema.parse(
      await f.api('POST', `/api/event-sources/${created.id}/rotate`),
    );
    expect(rotated.id).toBe(created.id);
    expect(rotated.url).not.toBe(created.url);
    expect((await f.hook(created.url, '{}')).status).toBe(404);
    expect((await f.hook(rotated.url, '{}')).status).toBe(202);

    await f.api('DELETE', `/api/channels/${group.id}`);
    expect((await f.api('GET', '/api/event-sources')).sources[0]).toMatchObject({
      status: 'disabled',
      disabledReason: '群聊已删除',
    });
    expect(
      (await f.api('PATCH', `/api/event-sources/${created.id}`, { status: 'active' }, 409)).error,
    ).toContain('目标频道已删除');
    await f.api('DELETE', `/api/event-sources/${created.id}`, undefined, 204);
    await f.api('DELETE', `/api/event-sources/${created.id}`, undefined, 404);
    await f.api('POST', '/api/event-sources', { name: 'x', channelId: group.id }, 409);
    await f.api('POST', '/api/event-sources', { name: '', channelId: alice.selfChannelId }, 400);
  });

  it('exports the event type and payload path with the chat history', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const created = eventSourceWithUrlSchema.parse(
      await f.api(
        'POST',
        '/api/event-sources',
        { name: 'GitHub', channelId: alice.channelId },
        201,
      ),
    );
    await f.hook(created.url, JSON.stringify({ data: 'x'.repeat(20_000) }), {
      'content-type': 'application/json',
      'x-github-event': 'push',
    });
    const response = await f.app.inject({
      method: 'GET',
      url: `/api/channels/${alice.channelId}/export`,
    });
    expect(response.body).toContain('GitHub（事件）');
    expect(response.body).toContain('事件类型：push');
    expect(response.body).toContain(`完整载荷：`);
  });
});

describe('event logging', () => {
  it('keeps tokens and address paths out of every log line', async () => {
    const logs: string[] = [];
    const f = await fixture({ logs });
    const alice = await f.create('Alice');
    await grant(f, alice);
    const fromAlice = await f.connect(alice);
    const viaTool = JSON.parse(await f.ok(fromAlice, 'create_event_source', { name: 'A' })) as {
      url: string;
    };
    const viaRest = eventSourceWithUrlSchema.parse(
      await f.api('POST', '/api/event-sources', { name: 'B', channelId: alice.selfChannelId }, 201),
    );
    const rotated = eventSourceWithUrlSchema.parse(
      await f.api('POST', `/api/event-sources/${viaRest.id}/rotate`),
    );
    const urls = [viaTool.url, viaRest.url, rotated.url];
    for (const url of urls) {
      await f.hook(url, '{}');
      await f.hook(url, '{', { 'content-type': 'application/json' });
      await f.hook(url, '<x/>', { 'content-type': 'application/xml' });
      await f.hook(url, Buffer.alloc(1024 * 1024 + 5, 0x61), { 'content-type': 'text/plain' });
      await f.hook(`${url}-wrong`, '{}');
    }
    f.app.isles.runtime.workspace.log.error(
      { err: new Error(`failed at ${rotated.url}`) },
      'Probe',
    );
    expect(logs.length).toBeGreaterThan(0);
    for (const url of urls) {
      const token = url.split('/').pop()!;
      for (const line of logs) {
        expect(line).not.toContain(token);
        expect(line).not.toContain(new URL(url).pathname);
      }
    }
  });
});
