import {
  accountSchema,
  accountsListSchema,
  adminIdentityListSchema,
  adminLinkCodeSchema,
  agentDetailSchema,
  agentSchema,
  attentionSchema,
  channelSchema,
  eventSchema,
  messagePageSchema,
  outboundMessageSchema,
  pendingResponseSchema,
  platformListSchema,
  type Account,
  type Agent,
  type Channel,
  type Message,
} from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { FakePlatformAdapter } from '../src/platforms/fake/adapter.js';
import type { InboundMessage } from '../src/platforms/types.js';
import { agentRoot } from '../src/runtime/workspace.js';
import { MockHarness, codexAdapters, testCatalog, testConfig } from './helpers.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const visitor: InboundMessage['sender'] = {
  externalId: 'person-1',
  displayName: 'Visitor',
  username: 'visitor',
  isBot: false,
  isSelf: false,
};
const lobby = { externalId: 'group-1', kind: 'group', name: 'Lobby' } as const;
const direct = { externalId: 'direct-1', kind: 'direct' } as const;

function message(
  id: string,
  body: string,
  overrides: Partial<Omit<InboundMessage, 'externalMessageId' | 'dedupeKey'>> = {},
): InboundMessage {
  const conversation = overrides.conversation ?? lobby;
  return {
    conversation,
    dedupeKey: `${conversation.kind}:${conversation.externalId}:${id}`,
    externalMessageId: id,
    sender: visitor,
    parts: [{ type: 'text', text: body }],
    mentions: [],
    ...overrides,
  };
}

function delivery(message: Message, agent: Agent) {
  return message.deliveries?.find(({ agentId }) => agentId === agent.id);
}

const roster = (channel: Channel) =>
  Object.fromEntries(
    channel.members.map(({ participant, accountId }) => [participant.id, accountId]),
  );

function text(result: Record<string, unknown>) {
  return (result.content as { type: string; text?: string }[])
    .filter(({ type }) => type === 'text')
    .map((block) => block.text)
    .join('\n');
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, text(result)).not.toBe(true);
  return text(result);
}

async function fixture(fake = new FakePlatformAdapter()) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'isles-multiplatform-'));
  cleanups.push(() => temp.remove());
  const harness = new MockHarness();
  const app = await buildApp({
    config: testConfig(temp.path),
    adapterFactory: codexAdapters(testCatalog, harness.factory),
    platformAdapters: [fake],
  });
  cleanups.push(() => app.close());
  harness.useStore(app.isles.store);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = async (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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
  const create = async (name: string, steerEnabled = false) => {
    const agent = agentSchema.parse(
      await api(
        'POST',
        '/api/agents',
        { harness: 'codex', name, model: 'test-model', reasoningEffort: 'high', steerEnabled },
        201,
      ),
    );
    await expect
      .poll(async () => (await detail(agent)).agent)
      .toMatchObject({
        lifecycle: 'active',
        control: 'running',
        health: 'ok',
        onlineStatus: 'idle',
        error: null,
      });
    return (await detail(agent)).agent;
  };
  const add = async (agent: Agent, externalId: string, token = `secret-${externalId}`) => {
    fake.setProfile(token, { externalId, displayName: externalId, username: externalId });
    const account = accountSchema.parse(
      await api(
        'POST',
        `/api/agents/${agent.id}/accounts`,
        { platform: fake.id, credentials: { token } },
        201,
      ),
    );
    await expect
      .poll(async () =>
        accountSchema.parse(await api('GET', `/api/agents/${agent.id}/accounts/${account.id}`)),
      )
      .toMatchObject({ status: 'connected' });
    return account;
  };
  const connect = async (agent: Agent) => {
    const token = (
      await readFile(join(agentRoot(temp.path, agent), 'isles-mcp-token'), 'utf8')
    ).trim();
    const client = new Client({ name: 'multi-platform-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`/mcp/${agent.id}`, base), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }) as Transport,
    );
    cleanups.push(() => client.close());
    return client;
  };
  const channels = async (platform = fake.id) =>
    channelSchema.array().parse((await api('GET', `/api/channels?platform=${platform}`)).channels);
  const history = async (channel: Channel) =>
    messagePageSchema.parse(await api('GET', `/api/channels/${channel.id}/messages`)).messages;
  const receive = (account: Account, event: InboundMessage) => fake.receive(account.id, event);
  const say = (channelId: string, body: string) =>
    api('POST', `/api/channels/${channelId}/messages`, { body, clientId: randomUUID() }, 201);
  const action = (agent: Agent, operation: 'stop' | 'resume' | 'new-session') =>
    api('POST', `/api/agents/${agent.id}/${operation}`);
  const finish = async (agent: Agent, count: number) => {
    await expect.poll(() => harness.bodies(agent.id).length).toBe(count);
    const native = harness.latest(agent.id);
    await expect
      .poll(async () => (await detail(agent)).runs.some(({ turnId }) => turnId === native.turnId))
      .toBe(true);
    native.complete();
    await expect.poll(async () => (await detail(agent)).agent.onlineStatus).toBe('idle');
  };
  const send = async (
    client: Client,
    channel: Channel,
    body: string,
    options: Record<string, unknown> = {},
  ) =>
    Number(
      JSON.parse(
        await call(client, 'send_message', {
          channelId: channel.id,
          body,
          clientId: randomUUID(),
          ...options,
        }),
      ).seq,
    );
  return {
    app,
    base,
    fake,
    harness,
    temp,
    api,
    detail,
    create,
    add,
    connect,
    channels,
    history,
    receive,
    say,
    action,
    finish,
    send,
  };
}

describe('P1 multi-platform Core', () => {
  it('deduplicates a shared group and discovers sibling Bots while direct chats keep their account identity', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const a = await f.add(alice, 'alice-bot');
    const b = await f.add(bob, 'bob-bot');
    await f.action(alice, 'stop');
    await f.action(bob, 'stop');
    const platforms = platformListSchema.parse(await f.api('GET', '/api/platforms')).platforms;
    expect(platforms.map(({ id }) => id)).toEqual(expect.arrayContaining(['isles', f.fake.id]));
    const islesChannels = await f.channels('isles');
    expect(islesChannels.find(({ id }) => id === alice.channelId)).toMatchObject({
      kind: 'direct',
      platform: 'isles',
      members: expect.arrayContaining([
        { participant: { id: 'admin', kind: 'admin', displayName: 'Admin' }, accountId: null },
        { participant: { id: alice.id, kind: 'agent', displayName: 'Alice' }, accountId: null },
      ]),
    });

    const bytes = await sharp({
      create: { width: 2, height: 3, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
    let downloads = 0;
    const original = message('in-1', 'Photo', {
      parts: [
        { type: 'text', text: 'Photo' },
        {
          type: 'image',
          fileName: 'photo.png',
          fetch: async () => {
            downloads++;
            return bytes;
          },
        },
      ],
    });
    await f.receive(a, original);
    const [room] = await f.channels();
    expect(room).toMatchObject({ accountId: null, kind: 'group', externalId: lobby.externalId });
    const first = (await f.history(room!))[0]!;
    expect(first).toMatchObject({
      seq: 1,
      senderKind: 'person',
      senderName: 'Visitor',
      images: [{ width: 2, height: 3, mimeType: 'image/png' }],
      deliveries: [{ agentId: alice.id, status: 'pending' }],
    });
    await f.receive(b, original);
    const cursor = f.app.isles.store.cursor();
    await f.receive(b, original);
    expect(f.app.isles.store.cursor()).toBe(cursor);
    expect(downloads).toBe(1);
    expect(await f.history(room!)).toMatchObject([
      {
        seq: 1,
        deliveries: expect.arrayContaining(
          [
            { agentId: alice.id, status: 'pending', runId: null, steerId: null, turnId: null },
            { agentId: bob.id, status: 'pending', runId: null, steerId: null, turnId: null },
          ].map((value) => expect.objectContaining(value)),
        ),
      },
    ]);
    const [joined] = await f.channels();
    expect(roster(joined!)).toEqual({ [alice.id]: a.id, [bob.id]: b.id, [first.senderId]: null });

    await f.receive(
      b,
      message('in-2', 'A linked Bot responds', {
        sender: { ...visitor, externalId: 'alice-bot', isBot: true },
        replyToExternalId: 'in-1',
        mentions: [{ isSelf: true }, { externalId: visitor.externalId, isSelf: false }],
      }),
    );
    expect((await f.history(room!)).at(-1)).toMatchObject({
      senderId: alice.id,
      senderKind: 'agent',
      senderName: 'Alice',
      replyTo: 1,
      mentions: expect.arrayContaining([bob.id, first.senderId]),
      deliveries: [{ agentId: bob.id, status: 'pending' }],
    });
    await Promise.all([
      f.receive(a, message('dm', 'For Alice', { conversation: direct })),
      f.receive(b, message('dm', 'For Bob', { conversation: direct })),
    ]);
    const directs = (await f.channels()).filter(({ kind }) => kind === 'direct');
    expect(directs).toHaveLength(2);
    for (const channel of directs) {
      expect(channel.name).toBe('Visitor');
      expect(await f.history(channel)).toMatchObject([{ seq: 1, senderId: first.senderId }]);
    }
    expect(directs.map(({ accountId }) => accountId).sort()).toEqual([a.id, b.id].sort());
  });

  it('uses account-scoped conversations and identities when declared by the adapter', async () => {
    const f = await fixture(new FakePlatformAdapter({ identityScope: 'account' }));
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const a = await f.add(alice, 'account-a');
    const b = await f.add(bob, 'account-b');
    await f.action(alice, 'stop');
    await f.action(bob, 'stop');
    const inbound = message('shared-id', 'Shared platform IDs');
    await Promise.all([f.receive(a, inbound), f.receive(b, inbound)]);
    const rooms = await f.channels();
    expect(rooms.map(({ accountId }) => accountId).sort()).toEqual([a.id, b.id].sort());
    const histories = await Promise.all(rooms.map(f.history));
    expect(histories.map((messages) => messages.length)).toEqual([1, 1]);
    expect(histories[0]![0]!.senderId).not.toBe(histories[1]![0]!.senderId);
    expect(histories[0]![0]!.deliveries).toHaveLength(1);
    expect(histories[1]![0]!.deliveries).toHaveLength(1);
  });

  it('delivers a shared message once to each Agent whose account observes it', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const a = await f.add(alice, 'alice-bot');
    const b = await f.add(bob, 'bob-bot');
    await f.action(alice, 'stop');
    await f.action(bob, 'stop');
    const earlier = message('earlier', 'Earlier history');
    await f.receive(a, earlier);
    await f.receive(b, message('joined', 'Bob first observes the room'));
    await f.receive(b, earlier);
    await f.receive(b, earlier);
    const [room] = await f.channels();
    const [old, current] = await f.history(room!);
    expect(old!.deliveries!.map(({ agentId }) => agentId).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
    expect(current!.deliveries!.map(({ agentId }) => agentId).sort()).toEqual(
      [alice.id, bob.id].sort(),
    );
  });

  it('disambiguates identical external channel and participant names in native input', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const a = await f.add(alice, 'alice-bot');
    await f.action(alice, 'stop');
    await f.receive(a, message('start', 'First Lobby'));
    await f.receive(
      a,
      message('start', 'Second Lobby', {
        conversation: { ...lobby, externalId: 'other-group' },
        sender: { ...visitor, externalId: 'other-visitor' },
      }),
    );
    const rooms = await f.channels();
    expect(rooms.map(({ name }) => name)).toEqual(['Lobby', 'Lobby']);
    expect(rooms[0]!.lastMessage?.senderId).not.toBe(rooms[1]!.lastMessage?.senderId);
    await f.action(alice, 'resume');
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(1);
    const input = f.harness.latest(alice.id).calls.find(({ method }) => method === 'turn/start');
    expect(input?.params.input).toMatchObject([
      {
        text: expect.stringMatching(
          /:"Lobby"#[0-9a-f]{8,}, seq: 1, from: person:"Visitor"#[0-9a-f]{8,}/,
        ),
      },
    ]);
    expect(
      f.harness.inputs[0]!.envelope.channels.map(({ channel_id, messages }) => ({
        channel_id,
        senderId: messages[0]?.sender.id,
      })),
    ).toEqual(
      expect.arrayContaining(
        rooms.map((room) => ({
          channel_id: room.id,
          senderId: room.lastMessage!.senderId,
        })),
      ),
    );
    await f.finish(alice, 1);
  });

  it('delivers a formal external send to peers before the adapter confirms it and reconciles echoes', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const a = await f.add(alice, 'alice-bot');
    const b = await f.add(bob, 'bob-bot');
    const inbound = message('intro', 'First hello', { platformRef: { thread: 42 } });
    await f.receive(a, inbound);
    await f.receive(b, inbound);
    await Promise.all([f.finish(alice, 1), f.finish(bob, 1)]);
    const [room] = await f.channels();
    const mcp = await f.connect(alice);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const echo = message('out-1', 'External discussion reply', {
      sender: { ...visitor, externalId: 'alice-bot', isBot: true, isSelf: true },
    });
    f.fake.setSendHandler(async () => {
      await f.receive(a, echo);
      await gate;
      return { status: 'sent', externalMessageIds: ['out-1', 'out-2'] };
    });
    try {
      const seq = await f.send(mcp, room!, 'External discussion reply', {
        mentions: [bob.id],
        replyTo: 1,
      });
      await expect.poll(() => f.harness.bodies(bob.id).length).toBe(2);
      await expect.poll(() => f.fake.jobs.length).toBe(1);
      const [job] = f.fake.jobs;
      expect(job).toMatchObject({
        accountId: a.id,
        channelId: room!.id,
        seq,
        externalConversationId: lobby.externalId,
        replyToExternalId: 'intro',
        platformRef: { thread: 42 },
        mentions: [{ externalId: 'bob-bot', displayName: 'bob-bot' }],
      });
      expect(await f.history(room!)).toMatchObject([
        { seq: 1 },
        { seq, senderKind: 'agent', senderId: alice.id, outbound: { status: 'sending' } },
      ]);
      expect((await f.detail(bob)).agent).toMatchObject({
        onlineStatus: 'busy',
        activeChannels: [{ id: room!.id, platform: f.fake.id }],
      });
      release();
      await expect
        .poll(async () => (await f.history(room!)).at(-1)?.outbound)
        .toMatchObject({
          seq,
          status: 'sent',
          externalMessageIds: ['out-1', 'out-2'],
          attempts: 1,
        });
      await f.receive(b, { ...echo, sender: { ...echo.sender, isSelf: false } });
      const charlie = await f.create('Charlie');
      const c = await f.add(charlie, 'charlie-bot');
      await f.receive(
        c,
        message('out-2', 'External discussion reply', {
          sender: { ...echo.sender, isSelf: false },
        }),
      );
      expect(roster((await f.channels())[0]!)[charlie.id]).toBe(c.id);
      expect(f.harness.bodies(charlie.id)).toHaveLength(0);
      const history = await f.history(room!);
      expect(history).toHaveLength(2);
      expect(history[1]!.deliveries?.map(({ agentId }) => agentId)).toEqual([bob.id]);
      const read = await call(mcp, 'read_messages', { channelId: room!.id });
      expect(read).toContain(`[channel: ${f.fake.id}:"Lobby", seq: ${seq}, from: agent:"Alice"`);
      expect(read).toMatch(/outbound: sent/);
      const events = eventSchema.array().parse((await f.api('GET', '/api/events')).events);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'outbound',
          agentId: alice.id,
          channelId: room!.id,
          data: expect.objectContaining({ seq, accountId: a.id, status: 'sent' }),
        }),
      );
    } finally {
      release();
    }
  });

  it('keeps muted messages pending while mentions, replies, direct messages and linked Admin wake the same session', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', true);
    const a = await f.add(alice, 'alice-bot');
    await f.receive(a, message('initial', 'Group introduction'));
    await f.finish(alice, 1);
    const [room] = await f.channels();
    const mcp = await f.connect(alice);
    const attentionUrl = `/api/channels/${room!.id}/attention/${alice.id}`;
    const until = new Date(Date.now() + 60_000).toISOString();
    await call(mcp, 'set_attention', { channelId: room!.id, level: 'mentions', until });
    expect(attentionSchema.parse(await f.api('GET', attentionUrl))).toMatchObject({
      level: 'mentions',
      until,
      updatedBy: 'agent',
    });
    await f.api(
      'PUT',
      attentionUrl,
      {
        level: 'mentions',
        until: new Date(Date.now() + 24 * 60 * 60 * 1000 + 60_000).toISOString(),
      },
      400,
    );
    await f.api('PUT', attentionUrl, { level: 'mentions' }, 400);
    const invalidDirect = await mcp.callTool({
      name: 'set_attention',
      arguments: { channelId: 'private', level: 'mentions', until },
    });
    expect(invalidDirect.isError).toBe(true);

    await f.receive(a, message('muted', 'Plain group chatter'));
    expect(f.harness.bodies(alice.id)).toHaveLength(1);
    expect(delivery((await f.history(room!)).at(-1)!, alice)?.status).toBe('pending');
    const raw = (method = 'turn/start') =>
      (
        f.harness.latest(alice.id).calls.findLast((entry) => entry.method === method)?.params
          .input as { text: string }[] | undefined
      )?.[0]?.text ?? '';
    await f.receive(a, message('wake-dm', 'Reach Alice directly', { conversation: direct }));
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(2);
    expect(raw()).toContain(
      `[attention: ${f.fake.id}:"Lobby", level: mentions, until: "${until}", unread: 1]`,
    );
    expect(raw()).toContain(`[channel: ${f.fake.id}:"Visitor", seq: 1, from: person:"Visitor"]`);
    expect(raw()).not.toContain('Plain group chatter');
    await f.receive(a, message('steer-mention', 'Agent mention', { mentions: [{ isSelf: true }] }));
    await expect.poll(() => f.harness.steers.length).toBe(1);
    expect(raw('turn/steer')).toContain('unread: 1');
    expect(raw('turn/steer')).toContain('Agent mention');
    expect(raw('turn/steer')).not.toContain('Plain group chatter');
    await f.finish(alice, 2);

    const formal = await f.send(mcp, room!, 'Message to reply to');
    const own = () => f.history(room!).then((history) => history.find(({ seq }) => seq === formal));
    await expect.poll(async () => (await own())?.outbound?.status).toBe('sent');
    await f.receive(
      a,
      message('reply', 'Reply to Alice', {
        replyToExternalId: (await own())!.outbound!.externalMessageIds[0]!,
        sender: { ...visitor, externalId: 'other-bot', displayName: 'Helper', isBot: true },
      }),
    );
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(3);
    expect(raw()).toContain(`from: bot:"Helper", reply_to: ${formal}`);
    await f.finish(alice, 3);

    const { code } = adminLinkCodeSchema.parse(
      await f.api('POST', '/api/admin/link-codes', { platform: f.fake.id }, 201),
    );
    const proof = message('proof', code, { conversation: direct });
    await f.receive(a, proof);
    await f.receive(a, proof);
    const { identities } = adminIdentityListSchema.parse(
      await f.api('GET', '/api/admin/identities'),
    );
    expect(identities).toMatchObject([
      { platform: f.fake.id, accountId: null, externalId: visitor.externalId },
    ]);
    await expect
      .poll(() => f.fake.sent.filter(({ seq }) => seq === null).length)
      .toBeGreaterThan(0);
    const directChannel = (await f.channels()).find(({ kind }) => kind === 'direct')!;
    expect(await f.history(directChannel)).toMatchObject([{ body: 'Reach Alice directly' }]);
    await f.receive(a, message('admin', 'Admin wakes the group'));
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(4);
    expect(raw()).toMatch(/from: admin\][\s\S]*Admin wakes the group/);
    expect((await f.detail(alice)).agent.threadId).toBe(alice.threadId);
    await f.finish(alice, 4);

    await f.api('PATCH', `/api/channels/${directChannel.id}`, { paused: true });
    await f.receive(a, message('paused', 'Paused Admin direct message', { conversation: direct }));
    expect(f.harness.bodies(alice.id)).toHaveLength(4);
    expect(delivery((await f.history(directChannel)).at(-1)!, alice)?.status).toBe('pending');
    const listed = JSON.parse(await call(mcp, 'list_channels', { platform: f.fake.id })).channels;
    expect(listed).toHaveLength(2);
    const received = await call(mcp, 'receive_messages', { platform: f.fake.id });
    expect(received).toContain('Plain group chatter');
    expect(received).toContain('Paused Admin direct message');
    expect(delivery((await f.history(directChannel)).at(-1)!, alice)).toMatchObject({
      status: 'seen',
      mode: 'mcp',
    });
    await f.api('DELETE', `/api/admin/identities/${identities[0]!.id}`, undefined, 204);
    await f.receive(a, message('unlinked', 'Person again'));
    expect((await f.history(room!)).at(-1)?.senderKind).toBe('person');
    expect(f.harness.bodies(alice.id)).toHaveLength(4);
    expect(attentionSchema.parse(await f.api('DELETE', attentionUrl))).toMatchObject({
      level: 'all',
      until: null,
      updatedBy: 'admin',
    });
    await f.finish(alice, 5);
  });

  it('restores expired attention and includes the restoration in the next input', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const a = await f.add(alice, 'alice-bot');
    await f.receive(a, message('initial', 'Open room'));
    await f.finish(alice, 1);
    const [room] = await f.channels();
    const url = `/api/channels/${room!.id}/attention/${alice.id}`;
    await f.api('PUT', url, { level: 'mentions', until: new Date(Date.now() + 600).toISOString() });
    await f.receive(a, message('after', 'Queued until attention expires'));
    expect(delivery((await f.history(room!)).at(-1)!, alice)?.status).toBe('pending');
    await expect.poll(() => f.harness.bodies(alice.id).length, { timeout: 3000 }).toBe(2);
    const request = f.harness
      .latest(alice.id)
      .calls.findLast(({ method }) => method === 'turn/start');
    expect(request?.params.input).toMatchObject([
      { text: expect.stringContaining(`[attention: ${f.fake.id}:"Lobby", restored: all]`) },
    ]);
    expect(attentionSchema.parse(await f.api('GET', url))).toMatchObject({
      level: 'all',
      until: null,
    });
    expect(f.harness.bodies(alice.id)[1]).toEqual(['Queued until attention expires']);
    await f.finish(alice, 2);
  });

  it('dispatches in channel order, degrades capabilities, and exposes terminal outcomes and retry', async () => {
    const f = await fixture(
      new FakePlatformAdapter({
        capabilities: { reply: false, mentions: false, markdown: false, images: false },
      }),
    );
    const alice = await f.create('Alice');
    const a = await f.add(alice, 'alice-bot');
    await f.receive(a, message('reply-source', 'The original message'));
    await f.finish(alice, 1);
    const [room] = await f.channels();
    const first = (await f.history(room!))[0]!;
    const mcp = await f.connect(alice);
    let attempts = 0;
    let retryGranted = false;
    f.fake.setSendHandler((job) => {
      if (job.body.includes('First message') && attempts++ === 0)
        return { status: 'failed', retryable: true, retryAfterMs: 80, reason: 'Rate limit' };
      if (job.body === 'Terminal' && !retryGranted)
        return { status: 'failed', retryable: false, reason: 'Permission denied on platform' };
      if (job.body === 'Uncertain') return { status: 'unknown', reason: 'Response lost' };
      if (job.body === 'Rate-limited')
        return { status: 'failed', retryable: true, retryAfterMs: 0, reason: 'Rate limit' };
      return { status: 'sent', externalMessageIds: [`remote-${job.seq}`] };
    });
    const firstSeq = await f.send(mcp, room!, '**First message**', {
      replyTo: first.seq,
      mentions: [first.senderId],
      clientId: 'repeatable',
    });
    expect(
      await f.send(mcp, room!, '**First message**', {
        replyTo: first.seq,
        mentions: [first.senderId],
        clientId: 'repeatable',
      }),
    ).toBe(firstSeq);
    const secondSeq = await f.send(mcp, room!, 'Second message');
    const outbound = (seq: number) =>
      f.history(room!).then((history) => history.find((entry) => entry.seq === seq)?.outbound);
    await expect.poll(async () => (await outbound(secondSeq))?.status).toBe('sent');
    expect(f.fake.jobs.map(({ seq }) => seq)).toEqual([firstSeq, firstSeq, secondSeq]);
    expect(f.fake.jobs[0]).toMatchObject({ format: 'text', mentions: [] });
    expect(f.fake.jobs[0]!.body).toContain('The original message');
    expect(f.fake.jobs[0]!.body).toContain('@Visitor');
    expect(f.fake.jobs[0]!.body).toContain('First message');
    expect(f.fake.jobs[0]!.body).not.toContain('**');
    expect(f.fake.jobs[0]!.replyToExternalId).toBeUndefined();
    expect(await outbound(firstSeq)).toMatchObject({ attempts: 2, status: 'sent' });

    const terminal = await f.send(mcp, room!, 'Terminal');
    const unknown = await f.send(mcp, room!, 'Uncertain');
    const exhausted = await f.send(mcp, room!, 'Rate-limited');
    const asset = join(alice.workspace, 'attachment.png');
    const bytes = await sharp({
      create: { width: 1, height: 1, channels: 3, background: 'blue' },
    })
      .png()
      .toBuffer();
    await writeFile(asset, bytes);
    const image = await f.send(mcp, room!, '', { imagePaths: [asset] });
    await expect.poll(async () => (await outbound(terminal))?.status).toBe('failed');
    await expect.poll(async () => (await outbound(unknown))?.status).toBe('unknown');
    await expect.poll(() => outbound(exhausted)).toMatchObject({ status: 'failed', attempts: 4 });
    await expect.poll(async () => (await outbound(image))?.status).toBe('failed');
    expect(f.fake.jobs.some(({ seq }) => seq === image)).toBe(false);
    expect(f.harness.bodies(alice.id)).toHaveLength(1);
    const pending = pendingResponseSchema.parse(await f.api('GET', '/api/pending')).items;
    for (const [seq, status] of [
      [terminal, 'failed'],
      [unknown, 'unknown'],
      [image, 'failed'],
      [exhausted, 'failed'],
    ])
      expect(pending).toContainEqual(
        expect.objectContaining({
          type: 'outbound',
          agentId: alice.id,
          channelId: room!.id,
          accountId: a.id,
          seq,
          status,
        }),
      );
    const events = eventSchema.array().parse((await f.api('GET', '/api/events')).events);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'outbound',
        channelId: room!.id,
        data: expect.objectContaining({ seq: firstSeq, status: 'retrying' }),
      }),
    );
    const notices = (await f.history(room!)).filter(({ senderKind }) => senderKind === 'system');
    expect(notices).toHaveLength(4);
    for (const notice of notices) {
      expect(notice).toMatchObject({ senderId: 'system', senderName: 'Isles' });
      expect(delivery(notice, alice)?.status).toBe('pending');
    }
    await f.say(alice.channelId, 'Follow-up from Admin');
    await expect.poll(() => f.harness.bodies(alice.id).length).toBe(2);
    expect(f.harness.bodies(alice.id)[1]).toEqual(
      expect.arrayContaining(notices.map(({ body }) => body)),
    );
    await f.finish(alice, 2);

    retryGranted = true;
    const retry = (seq: number, expected = 200) =>
      f.api('POST', `/api/channels/${room!.id}/messages/${seq}/retry`, undefined, expected);
    expect(outboundMessageSchema.parse(await retry(terminal))).toMatchObject({ seq: terminal });
    await expect.poll(async () => (await outbound(terminal))?.status).toBe('sent');
    expect(
      outboundMessageSchema.parse(
        await f.api('POST', `/api/channels/${room!.id}/messages/${unknown}/confirm-sent`),
      ),
    ).toMatchObject({ seq: unknown, status: 'sent' });
    await retry(unknown, 409);
    expect(f.fake.jobs.filter(({ seq }) => seq === unknown)).toHaveLength(1);
    await retry(exhausted);
    await expect.poll(async () => (await outbound(exhausted))?.status).toBe('failed');
    expect(f.fake.jobs.filter(({ seq }) => seq === exhausted).length).toBeGreaterThan(4);
  });

  it('records the result of a send that completes during shutdown', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const a = await f.add(alice, 'alice-bot');
    await f.receive(a, message('hello', 'Hello'));
    await f.finish(alice, 1);
    const [room] = await f.channels();
    const mcp = await f.connect(alice);
    let release!: () => void;
    const started = new Promise<void>((resolve) =>
      f.fake.setSendHandler(
        (job) =>
          new Promise((done) => {
            release = () => done({ status: 'sent', externalMessageIds: [`remote-${job.seq}`] });
            resolve();
          }),
      ),
    );
    const seq = await f.send(mcp, room!, 'In flight');
    await started;
    const closing = f.app.isles.runtime.outbound.close();
    release();
    await closing;
    const history = await f.history(room!);
    expect(history.find((entry) => entry.seq === seq)?.outbound).toMatchObject({ status: 'sent' });
  });

  it('protects credentials, locates duplicate accounts, and respects account and Agent lifecycles', async () => {
    const f = await fixture();
    const alice = await f.create('Alice');
    const bob = await f.create('Bob');
    const primary = await f.add(alice, 'primary');
    const sibling = await f.add(alice, 'sibling');
    const secret = 'secret-primary';
    const adminAccounts = `/api/agents/${alice.id}/accounts`;
    const accountUrl = (account: Account) => `${adminAccounts}/${account.id}`;
    const accounts = accountsListSchema.parse(await f.api('GET', adminAccounts)).accounts;
    expect(accounts.map(({ id }) => id)).toEqual(expect.arrayContaining([primary.id, sibling.id]));
    expect(JSON.stringify(accounts)).not.toContain(secret);
    const saved = join(f.temp.path, 'accounts', primary.id, 'credentials.json');
    expect(JSON.parse(await readFile(saved, 'utf8'))).toEqual({ token: secret });
    if (process.platform !== 'win32') expect((await stat(saved)).mode & 0o777).toBe(0o600);
    expect(f.app.isles.runtime.workspace.redactor.text(`token=${secret}`)).not.toContain(secret);
    expect(
      await f.api(
        'POST',
        `/api/agents/${bob.id}/accounts`,
        { platform: f.fake.id, credentials: { token: secret } },
        409,
      ),
    ).toMatchObject({ accountId: primary.id, agentId: alice.id });
    f.fake.setProfile('rotated-secret', { externalId: 'primary', displayName: 'Updated profile' });
    expect(
      accountSchema.parse(
        await f.api('PATCH', accountUrl(primary), {
          credentials: { token: 'rotated-secret' },
        }),
      ),
    ).toMatchObject({ id: primary.id, displayName: 'Updated profile' });
    expect(JSON.parse(await readFile(saved, 'utf8'))).toEqual({ token: 'rotated-secret' });

    const discover = message('first', 'Discover all Bot memberships');
    await f.receive(primary, discover);
    await f.receive(sibling, discover);
    await f.finish(alice, 1);
    const [room] = await f.channels();
    expect(roster(room!)[alice.id]).toBe(primary.id);
    await f.api('POST', `${accountUrl(primary)}/disable`);
    expect(roster((await f.channels())[0]!)[alice.id]).toBe(sibling.id);
    await f.api('POST', `${accountUrl(primary)}/enable`);
    expect(roster((await f.channels())[0]!)[alice.id]).toBe(sibling.id);
    const abandoned = { ...direct, externalId: 'abandoned-direct', name: 'A private chat' };
    await f.fake.conversation(sibling.id, { conversation: abandoned, membership: 'joined' });
    const retained = (await f.channels()).find(
      ({ externalId }) => externalId === abandoned.externalId,
    )!;
    const mcp = await f.connect(alice);
    await f.api('POST', `${accountUrl(sibling)}/disable`);
    const abandonedSeq = await f.send(mcp, retained, 'Queued on disabled sibling');
    await f.api('DELETE', accountUrl(sibling), undefined, 204);
    expect(roster((await f.channels()).find(({ id }) => id === room!.id)!)[alice.id]).toBe(
      primary.id,
    );
    expect(
      (await f.history(retained)).find(({ seq }) => seq === abandonedSeq)?.outbound,
    ).toMatchObject({
      status: 'failed',
      attempts: 0,
      accountId: sibling.id,
    });

    await f.api('POST', `${accountUrl(primary)}/disable`);
    const deferred = await f.send(mcp, room!, 'Send once enabled');
    expect((await f.history(room!)).at(-1)?.outbound).toMatchObject({
      seq: deferred,
      accountId: primary.id,
      status: 'queued',
      attempts: 0,
    });
    expect(f.fake.jobs).toHaveLength(0);
    await f.api('POST', `${accountUrl(primary)}/enable`);
    await expect.poll(async () => (await f.history(room!)).at(-1)?.outbound?.status).toBe('sent');
    f.fake.setStatus(primary.id, 'disconnected', 'Simulated connection issue');
    expect(pendingResponseSchema.parse(await f.api('GET', '/api/pending')).items).toContainEqual(
      expect.objectContaining({ type: 'account', accountId: primary.id, agentId: alice.id }),
    );
    f.fake.setStatus(primary.id, 'connected');

    await f.action(alice, 'stop');
    await f.receive(primary, message('while-stopped', 'Inbound while Agent stopped'));
    expect(delivery((await f.history(room!)).at(-1)!, alice)?.status).toBe('pending');
    await f.action(alice, 'resume');
    await f.finish(alice, 2);
    await f.action(alice, 'stop');
    await f.receive(primary, message('future', 'Drop on new session'));
    await f.receive(
      primary,
      message('future-dm', 'External direct history', { conversation: direct }),
    );
    await f.say(alice.channelId, 'Isles direct history');
    await f.action(alice, 'new-session');
    expect((await f.detail(alice)).agent.threadId).not.toBe(alice.threadId);
    const resetChannels = (await f.channels()).filter(({ id }) => id !== retained.id);
    resetChannels.push((await f.channels('isles')).find(({ id }) => id === alice.channelId)!);
    for (const channel of resetChannels) {
      const pendingHistory = (await f.history(channel)).find(({ body }) =>
        ['Drop on new session', 'External direct history', 'Isles direct history'].includes(body),
      );
      expect(delivery(pendingHistory!, alice)).toMatchObject({
        status: 'dropped',
        reason: expect.any(String),
      });
    }
    expect(f.harness.bodies(alice.id)).toHaveLength(2);
    const b = await f.add(bob, 'bob-bot');
    await f.receive(b, message('bob-membership', 'Shared history for Bob'));
    await f.api('DELETE', `/api/agents/${alice.id}`);
    expect((await f.detail(alice)).agent.lifecycle).toBe('deleted');
    await f.api('GET', accountUrl(primary), undefined, 404);
    await expect(readFile(saved)).rejects.toMatchObject({ code: 'ENOENT' });
    const shared = (await f.channels()).find(({ id }) => id === room!.id);
    expect(roster(shared!)).toMatchObject({ [bob.id]: b.id });
    expect(roster(shared!)).not.toHaveProperty(alice.id);
    expect(await f.history(room!)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          body: 'Send once enabled',
          senderKind: 'agent',
          senderId: alice.id,
        }),
      ]),
    );
  });

  it('uses a private, one-time unexpired code and scopes the linked identity to the receiving account', async () => {
    const f = await fixture(new FakePlatformAdapter({ identityScope: 'account' }));
    const alice = await f.create('Alice');
    const a = await f.add(alice, 'first-bot');
    const b = await f.add(alice, 'second-bot');
    await f.action(alice, 'stop');
    const issue = async () =>
      adminLinkCodeSchema.parse(await f.api('POST', '/api/admin/link-codes', {}, 201));
    const get = async () =>
      adminIdentityListSchema.parse(await f.api('GET', '/api/admin/identities')).identities;
    const expired = await issue();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.parse(expired.expiresAt) + 1));
    await f.receive(a, message('expired', expired.code, { conversation: direct }));
    expect(await get()).toHaveLength(0);
    const current = await issue();
    await f.receive(a, message('public', current.code));
    expect(await get()).toHaveLength(0);
    await f.receive(a, message('private', current.code, { conversation: direct }));
    expect(await get()).toMatchObject([{ accountId: a.id, externalId: visitor.externalId }]);
    await f.receive(b, message('used', current.code, { conversation: direct }));
    expect(await get()).toHaveLength(1);
    await f.receive(a, message('admin', 'Admin in first account'));
    await f.receive(b, message('person', 'Person in second account'));
    for (const channel of (await f.channels()).filter(({ kind }) => kind === 'group'))
      expect((await f.history(channel)).at(-1)?.senderKind).toBe(
        channel.accountId === a.id ? 'admin' : 'person',
      );
  });
});
