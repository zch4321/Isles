import {
  accountSchema,
  adminIdentityListSchema,
  adminLinkCodeSchema,
  agentSchema,
  channelSchema,
  MAX_IMAGE_BYTES,
  messagePageSchema,
  platformListSchema,
  type Account,
  type Agent,
  type Channel,
} from '@isles/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  lstat,
  mkdtempDisposable,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { createConnection, createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { silentLogger, type LogStream } from '../src/logging.js';
import { FakePlatformAdapter } from '../src/platforms/fake/adapter.js';
import { TelegramPlatformAdapter } from '../src/platforms/telegram/adapter.js';
import type { InboundSink, OutboundJob, PlatformAdapter } from '../src/platforms/types.js';
import { agentRoot } from '../src/runtime/workspace.js';
import { MockHarness, codexAdapters, testCatalog, testConfig } from './helpers.js';
import {
  apiError,
  apiResult,
  listen,
  startTelegramMock,
  type MockTelegram,
} from './telegram-fixture.js';

const tokenA = '101:bot-one-secret';
const tokenB = '102:bot-two-secret';
const person = { id: 800, first_name: 'Visitor', username: 'visitor', is_bot: false };
const direct = { id: person.id, type: 'private', first_name: person.first_name };
const group = { id: -1001234567890, type: 'supergroup', title: 'Telegram Group' };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mockTelegram() {
  const mock = await startTelegramMock();
  mock.profiles.set(tokenA, { id: 101, is_bot: true, first_name: 'Bot A', username: 'first_bot' });
  mock.profiles.set(tokenB, { id: 102, is_bot: true, first_name: 'Bot B', username: 'second_bot' });
  cleanups.push(mock.close);
  return mock;
}

function incoming(
  updateId: number,
  messageId: number,
  text: string,
  chat: typeof direct | typeof group = direct,
  fields = {},
) {
  return {
    update_id: updateId,
    message: { message_id: messageId, from: person, chat, text, ...fields },
  };
}

async function fixture(
  mock: MockTelegram,
  options: {
    adapters?: PlatformAdapter[];
    environment?: NodeJS.ProcessEnv;
  } = {},
) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'isles-telegram-'));
  cleanups.push(() => dir.remove());
  const harness = new MockHarness();
  const logs: string[] = [];
  const logStream: LogStream = { write: (line) => logs.push(line), close: () => {} };
  const config = testConfig(dir.path, {
    ISLES_TELEGRAM_API_BASE_URL: `${mock.baseUrl}/`,
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ISLES_LOG_LEVEL: 'debug',
    ...options.environment,
  });
  const open = async () => {
    const app = await buildApp({
      config,
      logStream,
      adapterFactory: codexAdapters(testCatalog, harness.factory),
      ...(options.adapters && { platformAdapters: options.adapters }),
    });
    const close = () => app.close();
    cleanups.push(close);
    harness.useStore(app.isles.store);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    return { app, base, close };
  };
  let service = await open();
  const api = async (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    payload?: object,
    status = 200,
  ) => {
    const result = await service.app.inject({ method, url, ...(payload && { payload }) });
    expect(result.statusCode, result.body).toBe(status);
    return result.body ? result.json() : undefined;
  };
  const create = async (name: string) => {
    const agent = agentSchema.parse(
      await api(
        'POST',
        '/api/agents',
        {
          harness: 'codex',
          name,
          model: 'test-model',
          reasoningEffort: 'high',
        },
        201,
      ),
    );
    await expect
      .poll(() => service.app.isles.store.agents.public(agent.id).lifecycle)
      .toBe('active');
    return agent;
  };
  const add = async (agent: Agent, botToken = tokenA) => {
    const account = accountSchema.parse(
      await api(
        'POST',
        `/api/agents/${agent.id}/accounts`,
        {
          platform: 'telegram',
          credentials: { botToken },
        },
        201,
      ),
    );
    await expect.poll(() => service.app.isles.accounts.get(account.id).status).toBe('connected');
    return account;
  };
  const channels = async () =>
    channelSchema.array().parse((await api('GET', '/api/channels?platform=telegram')).channels);
  const history = async (channel: Channel) =>
    messagePageSchema.parse(await api('GET', `/api/channels/${channel.id}/messages`)).messages;
  const statePath = (account: Account) => join(dir.path, 'accounts', account.id, 'state.json');
  const finish = async (agent: Agent, turns: number) => {
    await expect.poll(() => harness.bodies(agent.id)).toHaveLength(turns);
    harness.latest(agent.id).complete();
    await expect
      .poll(() => service.app.isles.store.agents.public(agent.id).onlineStatus)
      .toBe('idle');
  };
  const mcp = async (agent: Agent) => {
    const token = (
      await readFile(join(agentRoot(dir.path, agent), 'isles-mcp-token'), 'utf8')
    ).trim();
    const client = new Client({ name: 'telegram-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`/mcp/${agent.id}`, service.base), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }) as Transport,
    );
    cleanups.push(() => client.close());
    return client;
  };
  return {
    get app() {
      return service.app;
    },
    close: () => service.close(),
    reopen: async () => {
      service = await open();
    },
    api,
    create,
    add,
    channels,
    history,
    statePath,
    finish,
    harness,
    mcp,
    logs,
  };
}

function testAccount(): Account {
  return accountSchema.parse({
    id: randomUUID(),
    agentId: randomUUID(),
    platform: 'telegram',
    externalId: '101',
    displayName: 'Bot A',
    username: 'first_bot',
    avatarUrl: null,
    error: null,
    status: 'connecting',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

async function connectAdapter(
  adapter: TelegramPlatformAdapter,
  sink: Partial<InboundSink> = {},
  initialState?: unknown,
) {
  const controller = new AbortController();
  let state: unknown = initialState;
  const connection = await adapter.connect(
    {
      account: testAccount(),
      credentials: { botToken: tokenA },
      signal: controller.signal,
      readState: async () => state,
      writeState: async (value) => {
        state = value;
      },
    },
    { message: async () => {}, status: () => {}, ...sink },
  );
  cleanups.push(() => connection.close());
  return { connection, controller, state: () => state };
}

function job(body: string, fields: Partial<OutboundJob> = {}): OutboundJob {
  return {
    channelId: null,
    seq: null,
    accountId: randomUUID(),
    externalConversationId: String(group.id),
    body,
    format: 'markdown',
    images: [],
    mentions: [],
    ...fields,
  };
}

describe('Telegram accounts and polling', () => {
  it('registers Telegram by default, verifies getMe, and keeps invalid tokens out of errors and logs', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Telegram Agent');
    const summary = platformListSchema.parse(await f.api('GET', '/api/platforms')).platforms;
    expect(summary.map(({ id }) => id)).toEqual(['isles', 'telegram']);
    expect(summary[1]).toMatchObject({
      identityScope: 'platform',
      displayName: 'Telegram',
      setupHint: expect.stringContaining('Group Privacy'),
      capabilities: { reply: true, mentions: true, images: true, markdown: true, typing: true },
    });
    const invalid = '999:bogus-secret-token';
    const error = await f.api(
      'POST',
      `/api/agents/${agent.id}/accounts`,
      {
        platform: 'telegram',
        credentials: { botToken: invalid },
      },
      400,
    );
    expect(error.error).toContain('Bot Token 无效');
    expect(JSON.stringify(error)).not.toContain(invalid);
    expect(JSON.stringify(error)).not.toContain(encodeURIComponent(invalid));
    const adapter = new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl });
    mock.handlers.set('getMe', ({ token, req, res }) => {
      if (token !== invalid) return false;
      apiError(res, 404, `getMe returned ${req.url}`);
    });
    await expect(adapter.verify({ botToken: invalid })).rejects.toThrow('Bot Token 无效');
    mock.profiles.set(tokenB, { id: 102, is_bot: false, first_name: 'Human' });
    await expect(adapter.verify({ botToken: tokenB })).rejects.toThrow('请使用 Telegram Bot');
    const calls = mock.calls('getMe').length;
    await expect(adapter.verify({ botToken: 'malformed/token' })).rejects.toThrow('BotFather');
    expect(mock.calls('getMe')).toHaveLength(calls);
    expect(await f.add(agent, `  ${tokenA} `)).toMatchObject({
      externalId: '101',
      displayName: 'Bot A',
      username: 'first_bot',
    });
    expect(mock.calls('getMe', tokenA)).toHaveLength(1);
    expect(f.logs.join('')).not.toMatch(/bot-one-secret|bogus-secret-token/);
    expect(mock.calls('getUpdates', tokenA)[0]?.params).toEqual({
      offset: 0,
      timeout: 30,
      allowed_updates: ['message', 'my_chat_member'],
    });
  });

  it('keeps a failed sink update unacknowledged, commits in order, and aborts a held poll', async () => {
    const mock = await mockTelegram();
    mock.enqueue(tokenA, incoming(52, 4, 'next'), incoming(51, 3, 'first'));
    let held = false;
    let released = false;
    mock.handlers.set('getUpdates', ({ params, res }) => {
      if (params.offset !== 53) return false;
      held = true;
      res.once('close', () => {
        released = true;
      });
    });
    const processed: string[] = [];
    const statuses: string[] = [];
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let attempts = 0;
    const adapter = new TelegramPlatformAdapter(
      { apiBaseUrl: mock.baseUrl },
      { pollTimeoutSeconds: 1, retryDelayMs: 25 },
    );
    const { connection, state, controller } = await connectAdapter(adapter, {
      message: async ({ externalMessageId }) => {
        if (++attempts === 1) {
          await blocked;
          throw new Error(`Transient commit failure ${tokenA}`);
        }
        processed.push(externalMessageId);
      },
      status: (status) => statuses.push(status),
    });
    try {
      await expect.poll(() => attempts).toBe(1);
      expect(state()).toBeUndefined();
      expect(mock.calls('getUpdates').map(({ params }) => params.offset)).toEqual([0]);
    } finally {
      unblock();
    }
    await expect.poll(state).toMatchObject({ lastUpdateId: 52 });
    expect(processed).toEqual(['3', '4']);
    expect(statuses).toEqual(['connected', 'disconnected', 'connected']);
    await expect.poll(() => held).toBe(true);
    expect(mock.calls('getUpdates').map(({ params }) => params.offset)).toEqual([0, 0, 53]);
    controller.abort();
    await connection.close();
    await expect.poll(() => released).toBe(true);
  });

  it('resumes exactly at the stored offset after service restart and removes state on deletion', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Resume');
    const account = await f.add(agent);
    mock.enqueue(
      tokenA,
      incoming(45, 12, 'second'),
      { update_id: 42, message: `malformed ${tokenA}` },
      {
        update_id: 44,
        message: {
          message_id: 48,
          chat: { id: -1, type: 'channel' },
          text: 'ignored',
          from: person,
        },
      },
      incoming(43, 11, 'first'),
    );
    await expect
      .poll(async () => JSON.parse(await readFile(f.statePath(account), 'utf8')), { timeout: 4000 })
      .toMatchObject({ lastUpdateId: 45 });
    if (process.platform !== 'win32')
      expect((await stat(f.statePath(account))).mode & 0o777).toBe(0o600);
    const [channel] = await f.channels();
    expect(channel).toMatchObject({
      externalId: String(direct.id),
      kind: 'direct',
      accountId: account.id,
    });
    expect((await f.history(channel!)).map(({ body }) => body)).toEqual(['first', 'second']);
    expect(f.logs.join('')).toContain('已跳过格式无效的 Telegram 消息');
    expect(f.logs.join('')).not.toContain(tokenA);
    await f.close();
    const cutoff = mock.calls('getUpdates', tokenA).length;
    mock.enqueue(tokenA, incoming(46, 13, 'after restart'));
    await f.reopen();
    await expect
      .poll(async () => JSON.parse(await readFile(f.statePath(account), 'utf8')), { timeout: 4000 })
      .toMatchObject({ lastUpdateId: 46 });
    expect(mock.calls('getUpdates', tokenA)[cutoff]?.params.offset).toBe(46);
    expect((await f.history(channel!)).map(({ body }) => body)).toEqual([
      'first',
      'second',
      'after restart',
    ]);
    await f.api('DELETE', `/api/agents/${agent.id}/accounts/${account.id}`, undefined, 204);
    await expect(stat(f.statePath(account))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a linked state path on writes and on reconnect without touching the target', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Linked state path');
    const account = await f.add(agent);
    const target = await mkdtempDisposable(join(tmpdir(), 'isles-telegram-state-target-'));
    cleanups.push(() => target.remove());
    await writeFile(join(target.path, 'original.json'), JSON.stringify({ lastUpdateId: 100 }));
    const path = f.statePath(account);
    await symlink(target.path, path, process.platform === 'win32' ? 'junction' : 'dir');
    mock.enqueue(tokenA, incoming(1, 1, 'commit without state'));
    await expect
      .poll(() => f.app.isles.accounts.get(account.id))
      .toMatchObject({
        status: 'disconnected',
        error: expect.stringContaining('更新保存失败'),
      });
    const accountUrl = `/api/agents/${agent.id}/accounts/${account.id}`;
    await f.api('POST', `${accountUrl}/disable`);
    expect(await f.api('POST', `${accountUrl}/enable`)).toMatchObject({
      status: 'disconnected',
      error: '平台账号状态文件无效',
    });
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readdir(target.path)).toEqual(['original.json']);
    expect(JSON.parse(await readFile(join(target.path, 'original.json'), 'utf8'))).toEqual({
      lastUpdateId: 100,
    });
    await f.api('DELETE', accountUrl, undefined, 204);
    expect(await readdir(target.path)).toEqual(['original.json']);
  });

  it('backs off on HTTP 502, 429, and 409 and reports recovered connections', async () => {
    const mock = await mockTelegram();
    let attempts = 0;
    mock.handlers.set('getUpdates', ({ res, req }) => {
      switch (++attempts) {
        case 2:
          res.writeHead(502).end(`Proxy error ${req.url}`);
          return;
        case 3:
          apiError(res, 429, `Rate limit ${req.url}`, 1);
          return;
        case 5:
          apiError(res, 409, 'Conflict: terminated by other getUpdates request');
          return;
        case 7:
          apiError(res, 401, `Unauthorized ${req.url}`);
          return;
        default:
          return false;
      }
    });
    const statuses: string[] = [];
    const adapter = new TelegramPlatformAdapter(
      { apiBaseUrl: mock.baseUrl },
      { pollTimeoutSeconds: 1, retryDelayMs: 40 },
    );
    const { connection } = await connectAdapter(adapter, {
      status: (status, reason) => statuses.push(reason ?? status),
    });
    await expect
      .poll(() => statuses, { timeout: 3000 })
      .toEqual([
        'connected',
        expect.stringContaining('服务暂时'),
        expect.stringContaining('请求过于频繁'),
        'connected',
        expect.stringContaining('停止另一处轮询'),
        'connected',
        expect.stringContaining('请更新凭据'),
        'connected',
      ]);
    await connection.close();
    const calls = mock.calls('getUpdates');
    expect(calls[2]!.at - calls[1]!.at).toBeGreaterThanOrEqual(35);
    expect(calls[3]!.at - calls[2]!.at).toBeGreaterThanOrEqual(990);
    expect(calls[5]!.at - calls[4]!.at).toBeGreaterThanOrEqual(35);
    expect(statuses.join('')).not.toContain(tokenA);
  });
});

describe('Telegram inbound in Isles', () => {
  it('consumes an Admin link code in a DM and applies that identity across Bot accounts', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const alpha = await f.create('Alpha');
    const beta = await f.create('Beta');
    const a = await f.add(alpha);
    const b = await f.add(beta, tokenB);
    mock.enqueue(tokenA, incoming(1, 1, 'hello'));
    await f.finish(alpha, 1);
    const code = adminLinkCodeSchema.parse(
      await f.api('POST', '/api/admin/link-codes', { platform: 'telegram' }, 201),
    ).code;
    mock.enqueue(tokenA, incoming(2, 2, code));
    await expect
      .poll(() => mock.calls('sendMessage', tokenA)[0]?.params)
      .toMatchObject({ chat_id: direct.id, text: 'Admin 身份已关联。' });
    expect(mock.calls('sendMessage', tokenA)[0]?.params.parse_mode).toBeUndefined();
    const { identities } = adminIdentityListSchema.parse(
      await f.api('GET', '/api/admin/identities'),
    );
    expect(identities).toMatchObject([
      { platform: 'telegram', externalId: String(person.id), accountId: null },
    ]);
    mock.enqueue(tokenB, incoming(10, 1, 'Admin to second account'));
    await f.finish(beta, 1);
    const channels = await f.channels();
    expect(channels).toHaveLength(2);
    expect(channels.map(({ accountId }) => accountId)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
    expect(await f.history(channels.find(({ accountId }) => accountId === a.id)!)).toMatchObject([
      {
        body: 'hello',
        senderKind: 'person',
      },
    ]);
    expect(await f.history(channels.find(({ accountId }) => accountId === b.id)!)).toMatchObject([
      {
        body: 'Admin to second account',
        senderId: 'admin',
        senderKind: 'admin',
      },
    ]);
    await f.api('DELETE', `/api/admin/identities/${identities[0]!.id}`, undefined, 204);
    mock.enqueue(tokenA, incoming(3, 3, code));
    await f.finish(alpha, 2);
    expect(
      adminIdentityListSchema.parse(await f.api('GET', '/api/admin/identities')).identities,
    ).toEqual([]);
    expect(mock.calls('sendMessage', tokenA)).toHaveLength(1);
  });

  it('discovers both Bots in one group and wakes the sibling when an Agent replies via its bound Bot', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const alpha = await f.create('Alice');
    const beta = await f.create('Bob');
    const a = await f.add(alpha);
    const b = await f.add(beta, tokenB);
    mock.enqueue(
      tokenA,
      incoming(20, 87, 'shared question', group, { message_thread_id: 30, is_topic_message: true }),
    );
    await f.finish(alpha, 1);
    mock.enqueue(
      tokenB,
      incoming(900, 87, 'shared question', group, {
        message_thread_id: 30,
        is_topic_message: true,
      }),
    );
    await f.finish(beta, 1);
    const [channel] = await f.channels();
    expect(await f.channels()).toHaveLength(1);
    expect(channel).toMatchObject({
      externalId: String(group.id),
      kind: 'group',
      members: expect.arrayContaining([
        { accountId: a.id, participant: { id: alpha.id, displayName: 'Alice', kind: 'agent' } },
        { accountId: b.id, participant: { id: beta.id, displayName: 'Bob', kind: 'agent' } },
      ]),
    });
    const [parent] = await f.history(channel!);
    expect(await f.history(channel!)).toHaveLength(1);
    expect(parent?.deliveries?.map(({ agentId }) => agentId)).toEqual(
      expect.arrayContaining([alpha.id, beta.id]),
    );
    const client = await f.mcp(alpha);
    const result = await client.callTool({
      name: 'send_message',
      arguments: {
        channelId: channel!.id,
        body: '**Answer** for @SECOND_BOT',
        replyTo: parent!.seq,
        mentions: [beta.id],
      },
    });
    expect(result.isError).not.toBe(true);
    await expect
      .poll(() => f.harness.bodies(beta.id))
      .toEqual([['shared question'], ['**Answer** for @SECOND_BOT']]);
    await expect
      .poll(async () => (await f.history(channel!))[1]?.outbound)
      .toMatchObject({ accountId: a.id, status: 'sent', externalMessageIds: ['1000'] });
    expect(mock.calls('sendMessage', tokenA).map(({ params }) => params)).toEqual([
      {
        chat_id: group.id,
        text: '<b>Answer</b> for @SECOND_BOT',
        parse_mode: 'HTML',
        message_thread_id: 30,
        reply_parameters: { message_id: 87, allow_sending_without_reply: true },
      },
    ]);
    expect(mock.calls('sendMessage', tokenB)).toHaveLength(0);
    expect(mock.calls('sendChatAction', tokenA)[0]?.params).toEqual({
      chat_id: group.id,
      action: 'typing',
    });
  });

  it('downloads the largest photo and image documents, filters synthetic topic replies, and syncs membership and title', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Images');
    const account = await f.add(agent);
    const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer();
    mock.handlers.set('getFile', ({ res, params }) =>
      apiResult(res, { file_path: `photos/${params.file_id}.png`, file_size: bytes.length }),
    );
    mock.handlers.set('download', ({ res }) =>
      res
        .writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length })
        .end(bytes),
    );
    const members = (status: string, updateId: number, chat: typeof group = group) => ({
      update_id: updateId,
      my_chat_member: { chat, new_chat_member: { status } },
    });
    mock.enqueue(tokenA, members('administrator', 1));
    await expect.poll(async () => (await f.channels())[0]?.members[0]?.accountId).toBe(account.id);
    const [channel] = await f.channels();

    const caption = '😀 @First_Bot caption';
    const docCaption = '😀 Named Bot';
    mock.enqueue(
      tokenA,
      incoming(2, 75, '😀 Bot at topic root', group, {
        message_thread_id: 75,
        entities: [{ type: 'text_mention', offset: 3, length: 3, user: { id: 101 } }],
      }),
      incoming(3, 76, '', group, {
        message_thread_id: 75,
        caption,
        caption_entities: [
          { type: 'mention', offset: caption.indexOf('@'), length: '@First_Bot'.length },
        ],
        reply_to_message: { message_id: 75, forum_topic_created: { name: 'Open topic' } },
        photo: [
          { file_id: 'large', width: 100, height: 100 },
          { file_id: 'tiny', width: 50, height: 50, file_size: 20 },
        ],
      }),
      incoming(4, 77, '', group, {
        message_thread_id: 75,
        caption: docCaption,
        caption_entities: [
          {
            type: 'text_mention',
            offset: docCaption.indexOf('Named'),
            length: 'Named Bot'.length,
            user: { id: 101 },
          },
        ],
        reply_to_message: { message_id: 76 },
        document: { file_id: 'image-document', file_name: 'sample.png', mime_type: 'image/png' },
      }),
      incoming(5, 78, '', group, { new_chat_title: 'Renamed Group' }),
    );
    await expect.poll(async () => (await f.channels())[0]?.name).toBe('Renamed Group');
    const messages = await f.history(channel!);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ body: '😀 Bot at topic root', mentions: [agent.id] });
    expect(messages[1]).toMatchObject({
      body: caption,
      mentions: [agent.id],
      replyTo: null,
      images: [{ width: 3, height: 2, mimeType: 'image/png' }],
    });
    expect(messages[2]).toMatchObject({
      body: docCaption,
      mentions: [agent.id],
      replyTo: messages[1]!.seq,
      images: [{ name: 'sample.png', mimeType: 'image/png' }],
    });
    expect(mock.calls('getFile').map(({ params }) => params.file_id)).toEqual([
      'large',
      'image-document',
    ]);
    expect(mock.calls('download').map(({ req }) => req.url)).toEqual([
      `/bot-api/file/bot${tokenA}/photos/large.png`,
      `/bot-api/file/bot${tokenA}/photos/image-document.png`,
    ]);
    const downloaded = await f.app.inject(
      `/api/channels/${channel!.id}/images/${messages[1]!.images[0]!.id}`,
    );
    expect(downloaded.rawPayload).toEqual(bytes);
    mock.enqueue(tokenA, members('kicked', 6, { ...group, title: 'Renamed Group' }));
    await expect
      .poll(async () =>
        (await f.channels())[0]?.members.some(({ accountId }) => accountId === account.id),
      )
      .toBe(false);
    mock.enqueue(tokenA, members('member', 7, { ...group, title: 'Renamed Group' }));
    await expect
      .poll(async () =>
        (await f.channels())[0]?.members.some(({ accountId }) => accountId === account.id),
      )
      .toBe(true);
  });

  it('limits image downloads from Telegram metadata and streamed bytes and advances past them', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Bounded images');
    const account = await f.add(agent);
    mock.handlers.set('getFile', ({ res, params }) =>
      apiResult(res, { file_path: `images/${params.file_id}.png` }),
    );
    mock.handlers.set('download', ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.write(Buffer.alloc(MAX_IMAGE_BYTES));
      res.end(Buffer.from([1]));
    });
    mock.enqueue(
      tokenA,
      incoming(1, 1, '', direct, {
        document: { file_id: 'oversize', file_size: MAX_IMAGE_BYTES + 1, mime_type: 'image/png' },
      }),
      incoming(2, 2, '', direct, { document: { file_id: 'stream', mime_type: 'image/png' } }),
      incoming(3, 3, 'after oversized images'),
    );
    await expect
      .poll(async () => JSON.parse(await readFile(f.statePath(account), 'utf8')))
      .toMatchObject({ lastUpdateId: 3 });
    const [channel] = await f.channels();
    expect(await f.history(channel!)).toMatchObject([
      { body: '[图片无法读取]', images: [] },
      { body: '[图片无法读取]', images: [] },
      { body: 'after oversized images' },
    ]);
    expect(mock.calls('getFile').map(({ params }) => params.file_id)).toEqual(['stream']);
    expect(mock.calls('download')).toHaveLength(1);
    expect(f.logs.join('')).toContain('Telegram 图片超过 10 MiB');
    expect(f.logs.join('')).not.toContain(tokenA);
  });
});

describe('Telegram outbound', () => {
  it('uses Telegram HTML with safe links and escaping, and retries an entity rejection in plain text', async () => {
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
    );
    mock.handlers.set('sendMessage', ({ params, res, req }) => {
      if (!params.parse_mode) return false;
      apiError(res, 400, `Bad Request: can't parse entities in ${req.url}`);
    });
    const body = [
      '**Bold** *Italic* ~~Strike~~ `a<b` @FIRST_BOT <script>',
      '> Quoted [site](https://example.com/?a=1&b=2)',
      '```js\nconst value = "<&>";\n```',
    ].join('\n\n');
    await expect(
      connection.send(
        job(body, {
          mentions: [
            { displayName: 'First', username: 'first_bot', externalId: '101' },
            { displayName: 'Visitor <name>', externalId: '800' },
          ],
        }),
      ),
    ).resolves.toEqual({ status: 'sent', externalMessageIds: ['1000'] });
    const [formatted, fallback] = mock.calls('sendMessage');
    expect(formatted?.params).toMatchObject({ parse_mode: 'HTML', chat_id: group.id });
    expect(formatted?.params.text).toBe(
      [
        '<b>Bold</b> <i>Italic</i> <s>Strike</s> <code>a&lt;b</code> @FIRST_BOT &lt;script&gt;',
        '<blockquote>Quoted <a href="https://example.com/?a=1&amp;b=2">site</a></blockquote>',
        '<pre><code>const value = &quot;&lt;&amp;&gt;&quot;;</code></pre>',
        '<a href="tg://user?id=800">@Visitor &lt;name&gt;</a>',
      ].join('\n\n'),
    );
    expect(fallback?.params).toEqual({
      chat_id: group.id,
      text: [
        'Bold Italic Strike a<b @FIRST_BOT <script>',
        'Quoted site',
        'const value = "<&>";',
        '@Visitor <name>',
      ].join('\n\n'),
    });
  });

  it('splits long formatted messages at paragraph and codepoint boundaries and retains all IDs', async () => {
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
    );
    const first = 'a'.repeat(4095);
    const second = `😀${'b'.repeat(3000)}`;
    const last = 'last paragraph '.repeat(110).trim();
    await expect(connection.send(job(`**${first}${second}**\n\n${last}`))).resolves.toEqual({
      status: 'sent',
      externalMessageIds: ['1000', '1001', '1002'],
    });
    expect(mock.calls('sendMessage').map(({ params }) => params.text)).toEqual([
      `<b>${first}</b>`,
      `<b>${second}</b>\n\n`,
      last,
    ]);
  });

  it('removes a stale native reply and preserves its topic on the plain message', async () => {
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
    );
    mock.handlers.set('sendMessage', ({ params, res }) => {
      if (!params.reply_parameters) return false;
      apiError(res, 400, 'Bad Request: message to be replied not found');
    });
    await expect(
      connection.send(
        job('reply in topic', { replyToExternalId: '76', platformRef: { messageThreadId: 75 } }),
      ),
    ).resolves.toMatchObject({ status: 'sent' });
    expect(mock.calls('sendMessage').map(({ params }) => params)).toEqual([
      {
        chat_id: group.id,
        text: 'reply in topic',
        parse_mode: 'HTML',
        message_thread_id: 75,
        reply_parameters: { message_id: 76, allow_sending_without_reply: true },
      },
      { chat_id: group.id, text: 'reply in topic', parse_mode: 'HTML', message_thread_id: 75 },
    ]);
  });

  it.each([
    [1, 1024],
    [1, 1025],
    [2, 1024],
    [4, 1025],
  ])(
    'uploads %s images with text of length %s and uses captions only within their limit',
    async (count, length) => {
      const mock = await mockTelegram();
      const { connection } = await connectAdapter(
        new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
      );
      const caption = 'x'.repeat(length!);
      const images = Array.from({ length: count! }, (_, index) => ({
        id: randomUUID(),
        name: `test-${index}.png`,
        mimeType: 'image/png' as const,
        bytes: Buffer.from([1, 2, 3, index]),
      }));
      const fits = caption.length <= 1024;
      await expect(
        connection.send(
          job(`**${caption}**`, {
            images,
            replyToExternalId: '58',
            platformRef: { messageThreadId: 39 },
          }),
        ),
      ).resolves.toEqual({
        status: 'sent',
        externalMessageIds: Array.from({ length: images.length + Number(!fits) }, (_, i) =>
          String(1000 + i),
        ),
      });
      const method = count === 1 ? 'sendPhoto' : 'sendMediaGroup';
      const [upload] = mock.calls(method);
      expect(upload?.params).toMatchObject({
        chat_id: String(group.id),
        message_thread_id: '39',
        reply_parameters: JSON.stringify({ message_id: 58, allow_sending_without_reply: true }),
      });
      const formatted = fits ? { caption: `<b>${caption}</b>`, parse_mode: 'HTML' } : {};
      if (count === 1) {
        expect(upload?.params.caption).toBe(formatted.caption);
        expect(upload?.params.parse_mode).toBe(formatted.parse_mode);
      } else {
        expect(JSON.parse(upload?.params.media as string)).toEqual(
          images.map((_, index) => ({
            type: 'photo',
            media: `attach://photo${index}`,
            ...(index === 0 && formatted),
          })),
        );
      }
      for (const [index, image] of images.entries()) {
        const file = upload?.form?.get(count === 1 ? 'photo' : `photo${index}`) as File;
        expect(file).toMatchObject({ name: image.name, type: image.mimeType });
        expect(Buffer.from(await file.arrayBuffer())).toEqual(image.bytes);
      }
      expect(mock.calls('sendMessage').map(({ params }) => params.text)).toEqual(
        fits ? [] : [`<b>${caption}</b>`],
      );
    },
  );

  it('keeps a partial multi-chunk send unknown and avoids repeating accepted content', async () => {
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
    );
    let attempts = 0;
    mock.handlers.set('sendMessage', ({ res }) => {
      if (++attempts === 1) return false;
      apiError(res, 429, 'Too Many Requests', 1);
    });
    await expect(connection.send(job('x'.repeat(10_000)))).resolves.toEqual({
      status: 'unknown',
      reason: expect.stringContaining('已发送部分内容'),
    });
    expect(mock.calls('sendMessage')).toHaveLength(2);
  });

  it('returns unknown for mid-flight resets, timeouts, and 5xx responses', async () => {
    const mock = await mockTelegram();
    const adapter = new TelegramPlatformAdapter(
      { apiBaseUrl: mock.baseUrl },
      { requestTimeoutMs: 300 },
    );
    const { connection } = await connectAdapter(adapter);
    mock.handlers.set('sendMessage', ({ req }) => req.socket.destroy());
    await expect(connection.send(job('connection reset'))).resolves.toMatchObject({
      status: 'unknown',
    });
    mock.handlers.set('sendMessage', () => {});
    await expect(connection.send(job('timeout after receiving'))).resolves.toMatchObject({
      status: 'unknown',
    });
    mock.handlers.set('sendMessage', ({ res }) => res.writeHead(502).end('Gateway error'));
    await expect(connection.send(job('gateway failure'))).resolves.toMatchObject({
      status: 'unknown',
    });
    expect(mock.calls('sendMessage').map(({ params }) => params.text)).toEqual([
      'connection reset',
      'timeout after receiving',
      'gateway failure',
    ]);
  });

  it('retries a refused connection to the proxy as a failure before dispatch', async () => {
    const server = createServer();
    const port = await listen(server);
    const close = once(server, 'close');
    server.close();
    await close;
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl, proxy: `http://127.0.0.1:${port}` }),
    );
    await expect(connection.send(job('connection refused'))).resolves.toMatchObject({
      status: 'failed',
      retryable: true,
    });
    expect(mock.calls('sendMessage')).toHaveLength(0);
  });

  it('lets Core retry a rate limit, and logs terminal block and unknown outcomes for the Agent', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Outbound');
    await f.add(agent);
    mock.enqueue(tokenA, incoming(1, 1, 'Telegram DM'));
    await f.finish(agent, 1);
    const [channel] = await f.channels();
    const publish = (body: string) =>
      f.app.isles.runtime.publish(agent.id, channel!.id, { body, clientId: randomUUID() }).seq;
    const status = async (seq: number) =>
      (await f.history(channel!)).find((message) => message.seq === seq)?.outbound;
    let retried = false;
    mock.handlers.set('sendMessage', ({ res, req }) => {
      if (retried) return false;
      retried = true;
      apiError(res, 429, `rate limit ${req.url}`, 1);
    });
    const rateLimited = publish('rate limited');
    await expect.poll(async () => (await status(rateLimited))?.status).toBe('retrying');
    await expect
      .poll(() => status(rateLimited), { timeout: 3000 })
      .toMatchObject({ status: 'sent', attempts: 2 });
    const [first, second] = mock.calls('sendMessage');
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(990);

    mock.handlers.set('sendMessage', ({ res, req }) =>
      apiError(res, 403, `Forbidden: bot was blocked by the user (${req.url})`),
    );
    const blocked = publish('blocked');
    await expect
      .poll(() => status(blocked))
      .toMatchObject({
        status: 'failed',
        attempts: 1,
        error: expect.stringContaining('用户已屏蔽 Bot'),
      });
    mock.handlers.set('sendMessage', ({ req }) => req.socket.destroy());
    const dropped = publish('maybe accepted');
    await expect.poll(() => status(dropped)).toMatchObject({ status: 'unknown', attempts: 1 });
    const failedNotices = (await f.history(channel!)).filter(
      ({ senderKind }) => senderKind === 'system',
    );
    expect(failedNotices).toMatchObject([
      {
        body: expect.stringContaining('用户已屏蔽 Bot'),
        deliveries: [{ agentId: agent.id, status: 'pending' }],
      },
      {
        body: expect.stringContaining('发送结果待核对'),
        deliveries: [{ agentId: agent.id, status: 'pending' }],
      },
    ]);
    expect(JSON.stringify(failedNotices)).not.toContain(tokenA);
    expect(f.logs.join('')).not.toContain(tokenA);
    expect(mock.calls('sendMessage')).toHaveLength(4);
  });
});

describe('Telegram proxies', () => {
  it('routes Telegram through the configured HTTP proxy and supports a registry with Fake', async () => {
    const mock = await mockTelegram();
    const targets: string[] = [];
    const proxy = createServer((req, res) => {
      const target = URL.parse(req.url ?? '');
      if (!target || target.origin !== new URL(mock.baseUrl).origin) {
        res.writeHead(400).end();
        return;
      }
      targets.push(target.href);
      const headers = { ...req.headers };
      delete headers['proxy-authorization'];
      const forward = request(target, { method: req.method, headers, agent: false }, (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      });
      forward.once('error', () => res.destroy());
      res.once('close', () => forward.destroy());
      req.pipe(forward);
    });
    const port = await listen(proxy);
    cleanups.push(async () => {
      const closed = once(proxy, 'close');
      proxy.close();
      proxy.closeAllConnections();
      await closed;
    });
    const proxyUrl = `http://127.0.0.1:${port}`;
    const f = await fixture(mock, {
      environment: { ISLES_TELEGRAM_PROXY: proxyUrl, NO_PROXY: '*' },
    });
    await f.add(await f.create('Proxied Bot'));
    expect(targets).toContain(`${mock.baseUrl}/bot${tokenA}/getMe`);
    expect(targets).toContain(`${mock.baseUrl}/bot${tokenA}/getUpdates`);
    expect(mock.calls('getMe')).toHaveLength(1);
    const explicit = await fixture(mock, {
      adapters: [
        new FakePlatformAdapter(),
        new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl, proxy: proxyUrl }),
      ],
    });
    const summary = platformListSchema.parse(await explicit.api('GET', '/api/platforms')).platforms;
    expect(summary.map(({ id }) => id)).toEqual(['isles', 'fake', 'telegram']);
  });

  it('resolves the Bot API host at a SOCKS5h proxy and completes the request through its tunnel', async () => {
    const mock = await mockTelegram();
    let destination: { host: string; port: number } | undefined;
    const sockets = new Set<Socket>();
    const proxy = createTcpServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
      socket.once('data', () => {
        socket.write(Buffer.from([5, 0]));
        socket.once('data', (bytes) => {
          if (bytes[0] !== 5 || bytes[1] !== 1 || bytes[3] !== 3) {
            socket.destroy();
            return;
          }
          const end = 5 + bytes[4]!;
          const host = bytes.toString('utf8', 5, end);
          const port = bytes.readUInt16BE(end);
          destination = { host, port };
          const upstream = createConnection({ host: '127.0.0.1', port: mock.port }, () => {
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            socket.pipe(upstream).pipe(socket);
          });
          upstream.on('error', () => socket.destroy());
          socket.once('close', () => upstream.destroy());
        });
      });
    });
    const port = await listen(proxy);
    cleanups.push(async () => {
      const closed = once(proxy, 'close');
      proxy.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    });
    const apiBaseUrl = mock.baseUrl.replace('127.0.0.1', 'resolved-by-proxy.test');
    const adapter = new TelegramPlatformAdapter({
      apiBaseUrl,
      proxy: `socks5h://127.0.0.1:${port}`,
    });
    await expect(adapter.verify({ botToken: tokenA })).resolves.toMatchObject({
      externalId: '101',
    });
    expect(destination).toEqual({ host: 'resolved-by-proxy.test', port: mock.port });
    expect(mock.calls('getMe')).toHaveLength(1);
  });

  it('cancels a pending proxy CONNECT handshake when the account closes', async () => {
    const mock = await mockTelegram();
    let tunnel: Socket | undefined;
    let closed = false;
    const proxy = createServer();
    proxy.on('connect', (_req, socket: Socket) => {
      tunnel = socket;
      socket.once('end', () => socket.end());
      socket.on('close', () => {
        closed = true;
      });
      socket.resume();
    });
    const port = await listen(proxy);
    cleanups.push(async () => {
      const stopped = once(proxy, 'close');
      tunnel?.destroy();
      proxy.close();
      await stopped;
    });
    const adapter = new TelegramPlatformAdapter({
      apiBaseUrl: mock.baseUrl.replace('http:', 'https:'),
      proxy: `http://127.0.0.1:${port}`,
    });
    const { connection } = await connectAdapter(adapter);
    await expect.poll(() => tunnel).toBeDefined();
    await connection.close();
    await expect.poll(() => closed).toBe(true);
  });
});

const oldGroup = { id: -4242, type: 'group', title: 'Old Group' };
const day = 24 * 60 * 60 * 1000;

describe('Telegram runtime hardening', () => {
  it('clears a stale Webhook before polling and once more after a 409 conflict', async () => {
    const mock = await mockTelegram();
    let conflicts = 0;
    mock.handlers.set('getUpdates', ({ res }) => {
      if (++conflicts > 1) return false;
      apiError(res, 409, "Conflict: can't use getUpdates method while webhook is active");
    });
    const statuses: string[] = [];
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter(
        { apiBaseUrl: mock.baseUrl },
        { pollTimeoutSeconds: 1, retryDelayMs: 20 },
      ),
      { status: (status, reason) => statuses.push(reason ?? status) },
    );
    await expect.poll(() => statuses).toEqual([expect.stringContaining('其他程序'), 'connected']);
    await connection.close();
    const order = [...mock.calls('deleteWebhook'), ...mock.calls('getUpdates')]
      .sort((a, b) => a.at - b.at)
      .map(({ method }) => method);
    expect(order.slice(0, 4)).toEqual([
      'deleteWebhook',
      'getUpdates',
      'deleteWebhook',
      'getUpdates',
    ]);
    for (const call of mock.calls('deleteWebhook')) expect(call.params).toEqual({});
  });

  it('migrates the channel when a group becomes a supergroup and keeps one history', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Migration');
    await f.add(agent);
    mock.enqueue(tokenA, incoming(1, 1, 'before upgrade', oldGroup));
    await expect.poll(async () => (await f.channels()).length).toBe(1);
    const [channel] = await f.channels();
    expect(channel?.externalId).toBe(String(oldGroup.id));
    mock.enqueue(
      tokenA,
      {
        update_id: 2,
        message: { message_id: 2, chat: oldGroup, from: person, migrate_to_chat_id: group.id },
      },
      {
        update_id: 3,
        message: { message_id: 1, chat: group, from: person, migrate_from_chat_id: oldGroup.id },
      },
      incoming(4, 2, 'after upgrade', group),
    );
    await expect.poll(async () => (await f.history(channel!)).length).toBe(2);
    expect(await f.channels()).toMatchObject([{ id: channel!.id, externalId: String(group.id) }]);
    expect((await f.history(channel!)).map(({ body }) => body)).toEqual([
      'before upgrade',
      'after upgrade',
    ]);
  });

  it('keeps both channels and logs a warning when the new supergroup already has one', async () => {
    const mock = await mockTelegram();
    const f = await fixture(mock);
    const agent = await f.create('Migration conflict');
    await f.add(agent);
    mock.enqueue(tokenA, incoming(1, 1, 'old', oldGroup), incoming(2, 1, 'new', group), {
      update_id: 3,
      message: { message_id: 2, chat: oldGroup, from: person, migrate_to_chat_id: group.id },
    });
    await expect.poll(() => f.logs.join('')).toContain('迁移的目标频道已存在');
    expect((await f.channels()).map(({ externalId }) => externalId).sort()).toEqual(
      [String(oldGroup.id), String(group.id)].sort(),
    );
  });

  it('resends to the migrated chat after a 400 and reports the migration', async () => {
    const mock = await mockTelegram();
    mock.handlers.set('sendMessage', ({ params, res }) => {
      if (params.chat_id !== oldGroup.id) return false;
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: 'Bad Request: group chat was upgraded to a supergroup chat',
          parameters: { migrate_to_chat_id: group.id },
        }),
      );
    });
    const events: unknown[] = [];
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
      { conversation: async (event) => void events.push(event) },
    );
    await expect(
      connection.send(job('hello', { externalConversationId: String(oldGroup.id) })),
    ).resolves.toMatchObject({ status: 'sent' });
    expect(mock.calls('sendMessage').map(({ params }) => params.chat_id)).toEqual([
      oldGroup.id,
      group.id,
    ]);
    expect(events).toEqual([
      {
        conversation: { externalId: String(oldGroup.id), kind: 'group' },
        migratedTo: String(group.id),
      },
    ]);
  });

  it('records a topic reference only for topic messages', async () => {
    const mock = await mockTelegram();
    mock.enqueue(
      tokenA,
      incoming(1, 10, 'reply chain', group, { message_thread_id: 9 }),
      incoming(2, 11, 'topic', group, { message_thread_id: 9, is_topic_message: true }),
    );
    const refs: unknown[] = [];
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }, { pollTimeoutSeconds: 1 }),
      { message: async ({ platformRef }) => void refs.push(platformRef) },
    );
    await expect.poll(() => refs.length).toBe(2);
    await connection.close();
    expect(refs).toEqual([undefined, { messageThreadId: 9 }]);
  });

  it('polls without an offset or cursor filter after a week of silence', async () => {
    const mock = await mockTelegram();
    mock.enqueue(tokenA, incoming(7, 3, 'after reset'));
    const processed: string[] = [];
    const { connection, state } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }, { pollTimeoutSeconds: 1 }),
      { message: async ({ externalMessageId }) => void processed.push(externalMessageId) },
      { lastUpdateId: 500, receivedAt: Date.now() - 7 * day },
    );
    await expect.poll(state).toMatchObject({ lastUpdateId: 7 });
    await expect.poll(() => mock.calls('getUpdates').length).toBeGreaterThan(1);
    await connection.close();
    expect(processed).toEqual(['3']);
    const offsets = mock.calls('getUpdates').map(({ params }) => params.offset);
    expect(offsets[0]).toBeUndefined();
    expect(offsets[1]).toBe(8);
  });

  it('skips an update that fails five times in a row and keeps polling', async () => {
    const mock = await mockTelegram();
    mock.enqueue(tokenA, incoming(1, 1, `secret body ${tokenA}`), incoming(2, 2, 'fine'));
    const errors: string[] = [];
    const log = {
      ...silentLogger,
      error: (...args: unknown[]) => errors.push(JSON.stringify(args)),
    };
    const processed: string[] = [];
    let attempts = 0;
    const { connection, state } = await connectAdapter(
      new TelegramPlatformAdapter(
        { apiBaseUrl: mock.baseUrl },
        { pollTimeoutSeconds: 1, retryDelayMs: 5, log: log as never },
      ),
      {
        message: async ({ externalMessageId }) => {
          if (externalMessageId === '1') {
            attempts++;
            throw new Error('poison');
          }
          processed.push(externalMessageId);
        },
      },
    );
    await expect.poll(state, { timeout: 4000 }).toMatchObject({ lastUpdateId: 2 });
    await connection.close();
    expect(attempts).toBe(5);
    expect(processed).toEqual(['2']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('"updateId":1');
    expect(errors[0]).not.toContain('secret body');
    expect(errors[0]).not.toContain(tokenA);
  });

  it('scales the request timeout with the upload size', async () => {
    const mock = await mockTelegram();
    mock.handlers.set('sendPhoto', async () => {
      await wait(600);
      return false;
    });
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }, { requestTimeoutMs: 300 }),
    );
    const image = (size: number) => ({
      id: randomUUID(),
      name: 'big.png',
      mimeType: 'image/png' as const,
      bytes: Buffer.alloc(size, 1),
    });
    await expect(connection.send(job('', { images: [image(1024 * 1024)] }))).resolves.toMatchObject(
      { status: 'sent' },
    );
    await expect(connection.send(job('', { images: [image(1024)] }))).resolves.toMatchObject({
      status: 'unknown',
    });
  });

  it.each([
    ['restricted', false, 'left'],
    ['restricted', true, 'joined'],
  ])('maps my_chat_member %s with is_member=%s to %s', async (status, isMember, membership) => {
    const mock = await mockTelegram();
    mock.enqueue(tokenA, {
      update_id: 1,
      my_chat_member: { chat: group, new_chat_member: { status, is_member: isMember } },
    });
    const events: unknown[] = [];
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }, { pollTimeoutSeconds: 1 }),
      { conversation: async (event) => void events.push(event) },
    );
    await expect.poll(() => events.length).toBe(1);
    await connection.close();
    expect(events[0]).toMatchObject({ membership });
  });

  it('attaches the reply only to the first chunk of a long message', async () => {
    const mock = await mockTelegram();
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }),
    );
    await expect(
      connection.send(job('x'.repeat(10_000), { replyToExternalId: '5' })),
    ).resolves.toMatchObject({ status: 'sent' });
    const calls = mock.calls('sendMessage');
    expect(calls).toHaveLength(3);
    expect(calls.map(({ params }) => 'reply_parameters' in params)).toEqual([true, false, false]);
  });

  it('keeps polling when the status sink throws', async () => {
    const mock = await mockTelegram();
    mock.enqueue(tokenA, incoming(1, 1, 'hello'));
    const processed: string[] = [];
    const { connection } = await connectAdapter(
      new TelegramPlatformAdapter({ apiBaseUrl: mock.baseUrl }, { pollTimeoutSeconds: 1 }),
      {
        message: async ({ externalMessageId }) => void processed.push(externalMessageId),
        status: () => {
          throw new Error('status sink failed');
        },
      },
    );
    await expect.poll(() => processed).toEqual(['1']);
    await connection.close();
  });
});
