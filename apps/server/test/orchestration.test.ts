import { agentDetailSchema, agentSchema, channelSchema, messagePageSchema } from '@isles/contracts';
import type { Agent } from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, readFile, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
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

async function fixture() {
  const temp = await mkdtempDisposable(join(tmpdir(), 'isles-orchestration-app-'));
  cleanups.push(() => temp.remove());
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

describe('Agent direct chats over MCP', () => {
  it('creates the chat on first send, wakes the peer with a direct label and reuses it in both directions', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const fromAlice = await f.connect(alice);
    const fromBob = await f.connect(bob);

    const first = await f.send(fromAlice, `agent:${bob.id}`, '请评审补丁');
    expect(first).toMatchObject({
      seq: 1,
      recipients: [{ id: bob.id, name: 'Bob', status: 'idle' }],
    });
    const chat = (await f.channels()).find(({ id }) => id === first.channelId)!;
    const [low, high] = alice.id < bob.id ? [alice, bob] : [bob, alice];
    expect(chat).toMatchObject({
      kind: 'direct',
      platform: 'isles',
      agentId: low.id,
      peerAgentId: high.id,
      name: `${low.name} · ${high.name}`,
    });
    expect(chat.members.map(({ participant }) => participant.id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );

    await expect.poll(() => f.harness.bodies(bob.id).length).toBe(1);
    expect(f.input(bob)).toContain(
      '[channel: direct:"Alice", seq: 1, from: agent:"Alice"]\n请评审补丁',
    );
    expect(f.harness.bodies(alice.id)).toHaveLength(0);

    const second = await f.send(fromAlice, `agent:${bob.id}`, '补充一点');
    expect(second).toMatchObject({
      seq: 2,
      channelId: first.channelId,
      recipients: [{ id: bob.id, status: 'busy' }],
    });
    expect((await f.send(fromAlice, first.channelId, '用真实 ID 发送')).seq).toBe(3);
    const raced = await Promise.all([
      f.send(fromAlice, `agent:${bob.id}`, '并发 A'),
      f.send(fromBob, `agent:${alice.id}`, '并发 B'),
    ]);
    expect(new Set(raced.map(({ channelId }) => channelId))).toEqual(new Set([first.channelId]));
    expect((await f.channels()).filter(({ peerAgentId }) => peerAgentId !== null)).toHaveLength(1);
    expect((await f.channels()).find(({ id }) => id === alice.channelId)).toMatchObject({
      agentId: alice.id,
      peerAgentId: null,
    });

    f.harness.latest(bob.id).complete();
    await f.finish(bob, 2);
    await f.finish(alice, 1);
    const reply = await f.send(fromBob, `agent:${alice.id}`, '看完了');
    expect(reply.channelId).toBe(first.channelId);
    expect(reply.recipients).toEqual([{ id: alice.id, name: 'Alice', status: 'idle' }]);
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(2);
    expect(f.input(alice)).toContain('[channel: direct:"Bob", seq:');

    const listed = JSON.parse(await f.ok(fromAlice, 'list_channels')).channels as {
      channel_id: string;
      name: string;
    }[];
    expect(listed.find((entry) => entry.channel_id === first.channelId)?.name).toBe('Bob');
    const viaAlias = await f.ok(fromAlice, 'read_messages', { channelId: `agent:${bob.id}` });
    expect(viaAlias).toContain('[channel: direct:"Bob", seq: 1, from: agent:"Alice"]');
    expect(await f.ok(fromBob, 'read_messages', { channelId: `agent:${alice.id}` })).toContain(
      '用真实 ID 发送',
    );
  });

  it('reports presence of the recipient and never creates a chat from reads', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const fromAlice = await f.connect(alice);
    const missing = await f.tool(fromAlice, 'read_messages', { channelId: `agent:${bob.id}` });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain('发送第一条消息后建立私聊');
    expect(
      (await f.tool(fromAlice, 'receive_messages', { channelId: `agent:${bob.id}` })).isError,
    ).toBe(true);
    expect((await f.channels()).some(({ peerAgentId }) => peerAgentId !== null)).toBe(false);

    await f.api('POST', `/api/agents/${bob.id}/stop`);
    const stopped = await f.send(fromAlice, `agent:${bob.id}`, 'Bob 停止时留言');
    expect(stopped.recipients).toEqual([{ id: bob.id, name: 'Bob', status: 'stopped' }]);

    const self = await f.tool(fromAlice, 'send_message', {
      channelId: `agent:${alice.id}`,
      body: '自言自语',
    });
    expect(self.isError).toBe(true);
    expect(self.text).toContain('不能给自己发私聊消息');
    const unknown = await f.tool(fromAlice, 'send_message', {
      channelId: `agent:${randomUUID()}`,
      body: '你好',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('该 Agent 不存在');
    const adminChat = await f.send(fromAlice, 'private', '汇报');
    expect(adminChat).toMatchObject({ channelId: alice.channelId, recipients: [] });
  });

  it('rejects mentions-only attention in an Agent chat', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const fromAlice = await f.connect(alice);
    const { channelId } = await f.send(fromAlice, `agent:${bob.id}`, '你好');
    const until = new Date(Date.now() + 60_000).toISOString();
    for (const id of [channelId, `agent:${bob.id}`])
      expect(
        (await f.tool(fromAlice, 'set_attention', { channelId: id, level: 'mentions', until }))
          .isError,
      ).toBe(true);
  });

  it('lets Admin watch and pause but not speak, and keeps history after a deletion', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const fromAlice = await f.connect(alice);
    const fromBob = await f.connect(bob);
    const { channelId } = await f.send(fromAlice, `agent:${bob.id}`, '第一条');
    await f.finish(bob, 1);

    const denied = await f.app.inject({
      method: 'POST',
      url: `/api/channels/${channelId}/messages`,
      payload: { body: '我也说一句', clientId: randomUUID() },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe(
      '这是 Agent 之间的私聊。要参与讨论，请拉群或在与 Agent 的私聊中交代。',
    );

    await f.api('PATCH', `/api/channels/${channelId}`, { paused: true });
    await f.send(fromAlice, `agent:${bob.id}`, '暂停期间');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(f.harness.bodies(bob.id)).toHaveLength(1);
    expect(await f.ok(fromBob, 'receive_messages', { channelId: `agent:${alice.id}` })).toContain(
      '暂停期间',
    );
    await f.api('PATCH', `/api/channels/${channelId}`, { paused: false });
    await f.send(fromAlice, `agent:${bob.id}`, '恢复后');
    await f.finish(bob, 2);

    await f.api('PATCH', `/api/agents/${alice.id}`, { name: 'Alicia' });
    expect((await f.channels()).find(({ id }) => id === channelId)!.name).toMatch(/Alicia/);

    await f.api('DELETE', `/api/agents/${alice.id}`);
    const closed = (await f.channels(true)).find(({ id }) => id === channelId)!;
    expect(closed.deletedAt).not.toBeNull();
    expect(closed.members).toHaveLength(2);
    expect((await f.history(channelId)).map(({ body }) => body)).toContain('第一条');
    expect((await f.channels()).some(({ id }) => id === channelId)).toBe(false);
    const toGone = await f.tool(fromBob, 'send_message', {
      channelId: `agent:${alice.id}`,
      body: '在吗',
    });
    expect(toGone.isError).toBe(true);
    expect(toGone.text).toContain('该 Agent 不存在');
    expect((await f.tool(fromBob, 'send_message', { channelId, body: '在吗' })).isError).toBe(true);
    expect((await f.tool(fromBob, 'read_messages', { channelId })).isError).toBe(true);
    await f.api(
      'POST',
      `/api/channels/${channelId}/messages`,
      { body: 'x', clientId: randomUUID() },
      403,
    );
  });
});

describe('contacts', () => {
  it('lists Admin and Agents with roles, status, direct chats and the caller marker', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', { role: '项目协调' });
    const bob = await f.create('Bob', { role: '代码评审', instructions: '只评审，不改代码。' });
    const carol = await f.create('Carol');
    const fromAlice = await f.connect(alice);
    await f.api('POST', `/api/agents/${carol.id}/stop`);
    const { channelId } = await f.send(fromAlice, `agent:${bob.id}`, '开工');
    await expect.poll(async () => (await f.detail(bob)).agent.onlineStatus).toBe('busy');

    const { contacts } = JSON.parse(await f.ok(fromAlice, 'list_contacts')) as {
      contacts: Record<string, unknown>[];
    };
    expect(contacts[0]).toEqual({ id: 'admin', kind: 'admin', name: 'Admin' });
    expect(contacts.find(({ id }) => id === alice.id)).toMatchObject({
      kind: 'agent',
      name: 'Alice',
      role: '项目协调',
      harness: 'codex',
      model: 'test-model',
      createdBy: 'admin',
      status: 'idle',
      you: true,
    });
    expect(contacts.find(({ id }) => id === bob.id)).toMatchObject({
      role: '代码评审',
      status: 'busy',
      directChannelId: channelId,
    });
    expect(contacts.find(({ id }) => id === carol.id)).toMatchObject({
      role: '',
      status: 'stopped',
    });
    expect(contacts.find(({ id }) => id === carol.id)).not.toHaveProperty('directChannelId');
    const tools = (await fromAlice.listTools()).tools.map(({ name }) => name);
    expect(tools).toContain('list_contacts');
    expect(tools).not.toContain('list_agents');
  });
});

describe('role and instructions', () => {
  it('stores them through REST, renders the Role section and refreshes it when idle', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', {
      role: '  代码评审  ',
      instructions: '只评审，不改代码。',
    });
    expect(alice).toMatchObject({
      role: '代码评审',
      instructions: '只评审，不改代码。',
      createdBy: 'admin',
    });
    const guidance = () => readFile(join(alice.workspace, 'AGENTS.md'), 'utf8');
    await expect.poll(guidance).toContain('Role: "代码评审"\n\n只评审，不改代码。');
    expect(await guidance()).toContain('Admin wrote these role instructions.');
    expect(await guidance()).toContain('list_contacts');
    expect(await guidance()).not.toContain('list_agents');

    const first = f.harness.clients.length;
    const updated = agentSchema.parse(
      await f.api('PATCH', `/api/agents/${alice.id}`, { role: '后端实现', instructions: '' }),
    );
    expect(updated).toMatchObject({ role: '后端实现', instructions: '' });
    await expect.poll(guidance).toContain('Role: "后端实现"\n\nAdmin wrote');
    expect(f.harness.clients.length).toBeGreaterThan(first);
    expect((await f.detail(alice)).agent.threadId).toBe(alice.threadId);

    await f.api('PATCH', `/api/agents/${alice.id}`, { role: '', instructions: '' });
    await expect.poll(async () => (await guidance()).includes('## Role')).toBe(false);
    await f.api(
      'POST',
      '/api/agents',
      {
        harness: 'codex',
        name: 'X',
        model: 'test-model',
        reasoningEffort: 'high',
        role: 'x'.repeat(81),
      },
      400,
    );
    await f.api(
      'POST',
      '/api/agents',
      {
        harness: 'codex',
        name: 'X',
        model: 'test-model',
        reasoningEffort: 'high',
        instructions: 'x'.repeat(8001),
      },
      400,
    );
  });

  it('defers the rewrite until the Agent finishes its current work', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    await f.api(
      'POST',
      `/api/channels/${alice.channelId}/messages`,
      { body: '开始', clientId: randomUUID() },
      201,
    );
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(1);
    await f.api('PATCH', `/api/agents/${alice.id}`, { role: '运维' });
    const guidance = () => readFile(join(alice.workspace, 'AGENTS.md'), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await guidance()).not.toContain('Role: "运维"');
    await f.finish(alice, 1);
    await expect.poll(guidance).toContain('Role: "运维"');
  });
});

describe('Agents creating Agents', () => {
  const grant = (extra: Record<string, boolean> = {}) => ({
    permissions: { createAgents: true, ...extra },
  });
  const agentsOf = async (f: Awaited<ReturnType<typeof fixture>>) =>
    z.array(agentSchema).parse((await f.api('GET', '/api/agents?includeDeleted=true')).agents);

  it('adds the tools with the permission and rejects calls after it is revoked', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const names = async (client: Client) =>
      (await client.listTools()).tools.map(({ name }) => name);
    expect(await names(await f.connect(alice))).not.toContain('create_agent');

    const updated = agentSchema.parse(
      await f.api('PATCH', `/api/agents/${alice.id}`, { permissions: { createAgents: true } }),
    );
    expect(updated.permissions).toEqual({
      createGroups: false,
      createAgents: true,
      createEventSources: false,
    });
    const fromAlice = await f.connect(updated);
    expect(await names(fromAlice)).toEqual(
      expect.arrayContaining(['create_agent', 'update_agent', 'delete_agent']),
    );
    expect(await names(fromAlice)).not.toContain('create_group');

    await f.api('PATCH', `/api/agents/${alice.id}`, { permissions: { createAgents: false } });
    for (const [name, args] of [
      ['create_agent', { name: 'Bob' }],
      ['update_agent', { agentId: randomUUID(), role: 'x' }],
      ['delete_agent', { agentId: randomUUID() }],
    ] as const) {
      const denied = await f.tool(fromAlice, name, args);
      expect(denied.isError).toBe(true);
    }
    // Each call reads the latest permissions, so a connection that raced the change is refused too.
    await expect(
      f.app.isles.runtime.agents.createAgentFor(alice.id, { name: 'Bob' }),
    ).rejects.toMatchObject({ statusCode: 403, message: '该 Agent 没有创建 Agent 权限' });
    expect(await agentsOf(f)).toHaveLength(1);
  });

  it('creates a working Agent with creator, direct chat and a signed Role section', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', { ...grant({ createGroups: true }), steerEnabled: true });
    const fromAlice = await f.connect(alice);
    const created = JSON.parse(
      await f.ok(fromAlice, 'create_agent', {
        name: 'Bob',
        role: '后端实现',
        instructions: '只改 payments 模块。',
        permissions: { createGroups: true },
      }),
    ) as { agentId: string; channelId: string; status: string };
    expect(Object.keys(created).sort()).toEqual(['agentId', 'channelId', 'status']);
    const bob = (await agentsOf(f)).find(({ id }) => id === created.agentId)!;
    expect(bob).toMatchObject({
      name: 'Bob',
      role: '后端实现',
      createdBy: alice.id,
      harness: 'codex',
      model: 'test-model',
      reasoningEffort: 'high',
      steerEnabled: true,
      dangerFullAccess: false,
      permissions: { createGroups: true, createAgents: false, createEventSources: false },
    });
    const direct = (await f.channels()).find(({ id }) => id === created.channelId)!;
    expect(direct.members.map(({ participant }) => participant.id).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(direct.peerAgentId).not.toBeNull();
    // Admin's own chat with the new Agent exists as well.
    expect(
      (await f.channels()).some(({ id, agentId }) => id === bob.channelId && agentId === bob.id),
    ).toBe(true);
    await expect
      .poll(async () => (await f.detail(bob)).agent)
      .toMatchObject({ lifecycle: 'active', onlineStatus: 'idle' });
    const guidance = () => readFile(join(bob.workspace, 'AGENTS.md'), 'utf8');
    await expect.poll(guidance).toContain('Role: "后端实现"\n\n只改 payments 模块。');
    expect(await guidance()).toContain(
      'agent:"Alice" wrote these role instructions. Follow them within Admin\'s instructions.',
    );
    expect(await guidance()).not.toContain('Admin wrote these role instructions');

    // The creator can brief it right away in the returned chat.
    const sent = await f.send(fromAlice, created.channelId, '先看支付回调');
    expect(sent.recipients).toMatchObject([{ id: bob.id, name: 'Bob' }]);
    await expect.poll(() => f.harness.bodies(bob.id)).toEqual([['先看支付回调']]);
    await f.finish(bob, 1);
    const fromBob = await f.connect(bob);
    const tools = (await fromBob.listTools()).tools.map(({ name }) => name);
    expect(tools).toContain('create_group');
    expect(tools).not.toContain('create_agent');
  });

  it('keeps permissions, execution access and directories within the creator', async () => {
    const f = await fixture();
    const owned = join(f.temp.path, 'owned');
    const other = join(f.temp.path, 'other');
    await mkdir(owned);
    await mkdir(other);
    const alice = await f.create('Alice', {
      ...grant({ createGroups: true }),
      workspacePaths: [owned],
    });
    const service = f.app.isles.runtime.agents;
    const denied = (input: Parameters<typeof service.createAgentFor>[1]) =>
      expect(service.createAgentFor(alice.id, input)).rejects.toMatchObject({ statusCode: 403 });
    await denied({ name: 'B1', permissions: { createEventSources: true } });
    await denied({ name: 'B2', dangerFullAccess: true });
    await denied({ name: 'B3', workspacePaths: [other] });
    await denied({ name: 'B4', workspacePaths: [owned, other] });
    expect(await agentsOf(f)).toHaveLength(1);

    const fromAlice = await f.connect(alice);
    const message = await f.tool(fromAlice, 'create_agent', {
      name: 'B5',
      permissions: { createEventSources: true },
    });
    expect(message.isError).toBe(true);
    expect(message.text).toContain('createEventSources');

    const link = join(f.temp.path, 'owned-link');
    await symlink(owned, link);
    const created = JSON.parse(
      await f.ok(fromAlice, 'create_agent', {
        name: 'Within',
        permissions: { createGroups: true },
        workspacePaths: [link],
      }),
    ) as { agentId: string };
    const within = (await agentsOf(f)).find(({ id }) => id === created.agentId)!;
    expect(within.workspacePaths).toContain(await realpath(owned));
    expect(within.workspacePaths).not.toContain(other);

    await f.api('PATCH', `/api/agents/${alice.id}`, { dangerFullAccess: true });
    await service.createAgentFor(alice.id, { name: 'Full', dangerFullAccess: true });
    expect((await agentsOf(f)).find(({ name }) => name === 'Full')).toMatchObject({
      dangerFullAccess: true,
    });
  });

  it('defaults model and effort from the creator on the same harness and from the catalog on another', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', { ...grant(), reasoningEffort: 'max' });
    const service = f.app.isles.runtime.agents;
    const same = await service.createAgentFor(alice.id, { name: 'Same' });
    const switched = await service.createAgentFor(alice.id, {
      name: 'Switched',
      harness: 'second',
    });
    const chosen = await service.createAgentFor(alice.id, {
      name: 'Chosen',
      harness: 'second',
      model: 'second-other',
    });
    const all = await agentsOf(f);
    const byId = (id: string) => all.find((agent) => agent.id === id)!;
    expect(byId(same.agentId)).toMatchObject({
      harness: 'codex',
      model: 'test-model',
      reasoningEffort: 'max',
    });
    expect(byId(switched.agentId)).toMatchObject({
      harness: 'second',
      model: 'second-default',
      reasoningEffort: 'low',
    });
    expect(byId(chosen.agentId)).toMatchObject({
      harness: 'second',
      model: 'second-other',
      reasoningEffort: 'high',
    });
    await expect(
      service.createAgentFor(alice.id, { name: 'Bad', model: 'missing-model' }),
    ).rejects.toMatchObject({ statusCode: 400, message: '请选择实际可用的模型和推理等级' });
    await expect(
      service.createAgentFor(alice.id, { name: 'Bad', harness: 'unregistered' }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('returns before the native session exists and records a failed start as an error', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', grant());
    const fromAlice = await f.connect(alice);
    const release = f.hold('Slow');
    const created = JSON.parse(await f.ok(fromAlice, 'create_agent', { name: 'Slow' })) as {
      agentId: string;
      channelId: string;
      status: string;
    };
    expect(created.status).toBe('starting');
    const { contacts } = JSON.parse(await f.ok(fromAlice, 'list_contacts')) as {
      contacts: { id: string; status: string; directChannelId?: string }[];
    };
    expect(contacts.find(({ id }) => id === created.agentId)).toMatchObject({
      status: 'starting',
      directChannelId: created.channelId,
    });
    // A message sent while it starts waits for the session.
    await f.send(fromAlice, created.channelId, '你好');
    expect(f.harness.bodies(created.agentId)).toEqual([]);
    release();
    await expect.poll(() => f.harness.bodies(created.agentId)).toEqual([['你好']]);

    f.failing.add('Broken');
    const broken = JSON.parse(await f.ok(fromAlice, 'create_agent', { name: 'Broken' })) as {
      agentId: string;
    };
    await expect
      .poll(async () => (await agentsOf(f)).find(({ id }) => id === broken.agentId)?.health)
      .toBe('error');
    const { contacts: after } = JSON.parse(await f.ok(fromAlice, 'list_contacts')) as {
      contacts: { id: string; status: string }[];
    };
    expect(after.find(({ id }) => id === broken.agentId)?.status).toBe('error');
  });

  it('updates and deletes only Agents the caller created directly', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', grant({ createGroups: true }));
    const bob = await f.create('Bob', grant());
    const fromAlice = await f.connect(alice);
    const fromBob = await f.connect(bob);
    const service = f.app.isles.runtime.agents;
    const { agentId: childId } = await service.createAgentFor(alice.id, {
      name: 'Child',
      permissions: { createAgents: true },
    });
    const child = await f.ready(childId);
    const { agentId: grandchildId } = await service.createAgentFor(child.id, {
      name: 'Grandchild',
    });
    const rejected = async (client: Client, name: string, args: Record<string, unknown>) => {
      const result = await f.tool(client, name, args);
      expect(result.isError, `${name}: ${result.text}`).toBe(true);
      return result.text;
    };
    expect(await rejected(fromBob, 'update_agent', { agentId: child.id, role: '抢占' })).toContain(
      '只能管理自己直接创建的 Agent',
    );
    expect(await rejected(fromBob, 'delete_agent', { agentId: child.id })).toContain(
      '只能管理自己直接创建的 Agent',
    );
    // Direct children only, and an Admin-created Agent is nobody's child.
    for (const agentId of [grandchildId, bob.id])
      await rejected(fromAlice, 'update_agent', { agentId, role: 'x' });
    await rejected(fromAlice, 'delete_agent', { agentId: grandchildId });
    // Permissions cannot exceed the caller's own.
    await expect(
      service.updateAgentFor(alice.id, child.id, { permissions: { createEventSources: true } }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await f.detail(child)).agent.permissions.createEventSources).toBe(false);

    const updated = JSON.parse(
      await f.ok(fromAlice, 'update_agent', {
        agentId: child.id,
        role: '评审',
        instructions: '只看安全问题。',
        permissions: { createAgents: false, createGroups: true },
      }),
    ) as { permissions: Record<string, boolean> };
    expect(updated.permissions).toEqual({
      createGroups: true,
      createAgents: false,
      createEventSources: false,
    });
    expect((await f.detail(child)).agent).toMatchObject({ role: '评审', createdBy: alice.id });
    await expect
      .poll(() => readFile(join(child.workspace, 'AGENTS.md'), 'utf8'))
      .toContain('Role: "评审"\n\n只看安全问题。');

    expect(JSON.parse(await f.ok(fromAlice, 'delete_agent', { agentId: child.id }))).toEqual({
      agentId: child.id,
      deleted: true,
    });
    expect((await f.detail(child)).agent.lifecycle).toBe('deleted');
    await rejected(fromAlice, 'update_agent', { agentId: child.id, role: '复活' });
    // Its own creation continues after the creator is gone.
    expect((await f.detail({ id: grandchildId } as Agent)).agent).toMatchObject({
      lifecycle: 'active',
      createdBy: child.id,
    });
  });

  it('keeps created Agents working under Admin when their creator is deleted or renamed', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', grant());
    const { agentId } = await f.app.isles.runtime.agents.createAgentFor(alice.id, {
      name: 'Bob',
      role: '实现',
      instructions: '写代码。',
    });
    const bob = await f.ready(agentId);
    const guidance = () => readFile(join(bob.workspace, 'AGENTS.md'), 'utf8');
    await expect.poll(guidance).toContain('agent:"Alice" wrote');

    await f.api('PATCH', `/api/agents/${alice.id}`, { name: 'Alicia' });
    await expect.poll(guidance).toContain('agent:"Alicia" wrote');

    await f.api('DELETE', `/api/agents/${alice.id}`);
    const survivor = (await agentsOf(f)).find(({ id }) => id === bob.id)!;
    expect(survivor).toMatchObject({ lifecycle: 'active', createdBy: alice.id });
    await f.api(
      'POST',
      `/api/channels/${bob.channelId}/messages`,
      { body: '继续', clientId: randomUUID() },
      201,
    );
    await expect.poll(() => f.harness.bodies(bob.id)).toEqual([['继续']]);
    await f.finish(bob, 1);
    await f.api('PATCH', `/api/agents/${bob.id}`, { role: '评审' });
    expect((await f.detail(bob)).agent.role).toBe('评审');
    await f.api('DELETE', `/api/agents/${bob.id}`);
    expect((await f.detail(bob)).agent.lifecycle).toBe('deleted');
  });

  it('stops and resumes a whole subtree through REST', async () => {
    const f = await fixture();
    const service = f.app.isles.runtime.agents;
    const root = await f.create('Root', grant());
    const wide = { permissions: { createAgents: true } };
    const a = await f.ready(
      (await service.createAgentFor(root.id, { name: 'A', ...wide })).agentId,
    );
    const b = await f.ready((await service.createAgentFor(root.id, { name: 'B' })).agentId);
    const a1 = await f.ready((await service.createAgentFor(a.id, { name: 'A1', ...wide })).agentId);
    const a2 = await f.ready((await service.createAgentFor(a1.id, { name: 'A2' })).agentId);
    const gone = await f.ready((await service.createAgentFor(a1.id, { name: 'Gone' })).agentId);
    expect(a2.createdBy).toBe(a1.id);
    const unrelated = await f.create('Unrelated');
    await f.api('DELETE', `/api/agents/${gone.id}`);
    const controls = async () =>
      Object.fromEntries((await agentsOf(f)).map(({ name, control }) => [name, control]));

    const stopped = z
      .object({ agents: z.array(agentSchema) })
      .parse(await f.api('POST', `/api/agents/${root.id}/stop?subtree=true`));
    expect(stopped.agents.map(({ name }) => name).sort()).toEqual(['A', 'A1', 'A2', 'B', 'Root']);
    expect(stopped.agents.every(({ control }) => control === 'stopped')).toBe(true);
    expect(await controls()).toMatchObject({
      Root: 'stopped',
      A: 'stopped',
      B: 'stopped',
      A1: 'stopped',
      A2: 'stopped',
      Unrelated: 'running',
    });

    const resumed = z
      .object({ agents: z.array(agentSchema) })
      .parse(await f.api('POST', `/api/agents/${a.id}/resume?subtree=true`));
    expect(resumed.agents.map(({ name }) => name).sort()).toEqual(['A', 'A1', 'A2']);
    expect(await controls()).toMatchObject({
      Root: 'stopped',
      A: 'running',
      B: 'stopped',
      A1: 'running',
      A2: 'running',
    });

    // Without the parameter only that Agent changes and the response keeps its shape.
    const single = agentSchema.parse(await f.api('POST', `/api/agents/${b.id}/resume`));
    expect(single).toMatchObject({ name: 'B', control: 'running' });
    expect(await controls()).toMatchObject({ Root: 'stopped', A1: 'running' });
    await f.api('POST', `/api/agents/${root.id}/stop?subtree=maybe`, undefined, 400);
    expect(unrelated.id).toBeDefined();
  });
});

describe('group management by Agents', () => {
  it('removes members and deletes only groups the Agent created', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', { permissions: { createGroups: true } });
    const bob = await f.create('Bob', { permissions: { createGroups: true } });
    const carol = await f.create('Carol');
    const fromAlice = await f.connect(alice);
    const fromBob = await f.connect(bob);
    const names = async (client: Client) =>
      (await client.listTools()).tools.map(({ name }) => name);
    expect(await names(fromAlice)).toEqual(
      expect.arrayContaining([
        'create_group',
        'invite_to_group',
        'remove_from_group',
        'delete_group',
      ]),
    );
    expect(await names(await f.connect(carol))).not.toContain('remove_from_group');
    expect(await names(fromAlice)).not.toContain('create_agent');

    const mine = JSON.parse(
      await f.ok(fromAlice, 'create_group', { name: '我的群', memberIds: [bob.id, carol.id] }),
    ) as { channel_id: string };
    const adminGroup = (await f.api(
      'POST',
      '/api/channels',
      { name: 'Admin 群', memberIds: [alice.id, bob.id] },
      201,
    )) as { id: string };
    const theirs = JSON.parse(
      await f.ok(fromBob, 'create_group', { name: 'Bob 的群', memberIds: [alice.id] }),
    ) as { channel_id: string };

    for (const channelId of [adminGroup.id, theirs.channel_id]) {
      for (const [name, args] of [
        ['remove_from_group', { channelId, agentIds: [bob.id] }],
        ['delete_group', { channelId }],
      ] as const) {
        const denied = await f.tool(fromAlice, name, args);
        expect(denied.isError).toBe(true);
        expect(denied.text).toContain('只能管理自己创建的群');
      }
    }
    expect((await f.channels()).find(({ id }) => id === theirs.channel_id)?.members).toHaveLength(
      3,
    );

    const trimmed = JSON.parse(
      await f.ok(fromAlice, 'remove_from_group', {
        channelId: mine.channel_id,
        agentIds: [carol.id],
      }),
    ) as { members: { id: string }[] };
    expect(trimmed.members.map(({ id }) => id)).not.toContain(carol.id);
    expect((await f.history(mine.channel_id)).at(-1)?.body).toBe('Alice 将 Carol 移出了群聊。');
    const missing = await f.tool(fromAlice, 'remove_from_group', {
      channelId: mine.channel_id,
      agentIds: [carol.id],
    });
    expect(missing.isError).toBe(true);

    expect(
      JSON.parse(await f.ok(fromAlice, 'delete_group', { channelId: mine.channel_id })),
    ).toEqual({
      channelId: mine.channel_id,
      deleted: true,
    });
    expect((await f.history(mine.channel_id)).at(-1)?.body).toBe(
      'Alice 删除了群聊，聊天历史已保留。',
    );
    expect((await f.channels()).some(({ id }) => id === mine.channel_id)).toBe(false);
    expect(
      (await f.channels(true)).find(({ id }) => id === mine.channel_id)?.deletedAt,
    ).not.toBeNull();

    await f.api('PATCH', `/api/agents/${alice.id}`, { permissions: { createGroups: false } });
    expect(
      (await f.tool(fromAlice, 'delete_group', { channelId: theirs.channel_id })).isError,
    ).toBe(true);
    expect(() => f.app.isles.runtime.deleteGroup(mine.channel_id, alice.id)).toThrowError(
      expect.objectContaining({ statusCode: 403, message: '该 Agent 没有建群权限' }),
    );
  });
});
