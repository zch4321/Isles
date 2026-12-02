import { agentDetailSchema, agentSchema, channelSchema, messagePageSchema } from '@isles/contracts';
import type { Agent, Channel } from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { agentRoot } from '../src/runtime/workspace.js';
import { MockHarness, codexAdapters, testCatalog, testConfig } from './helpers.js';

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
  const app = await buildApp({
    config: testConfig(temp.path),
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
  return {
    app,
    harness,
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

export type { Channel };
