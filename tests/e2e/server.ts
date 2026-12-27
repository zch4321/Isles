// Browser tests use a simulated native adapter and real REST/SSE/MCP/storage.
// This executable is test-only and is never selected by the production server.
import { ConfigManager } from '@isles/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildApp } from '../../apps/server/src/app.js';
import type { Store } from '../../apps/server/src/storage/store.js';
import { claudeFixture } from '../../apps/server/test/claude-fixture.js';
import { kimiWebFixture } from '../../apps/server/test/kimi-web-fixture.js';
import { claudeBrowserAdapter } from './claude.js';
import { kimiBrowserAdapter } from './kimi.js';
import { opencodeBrowserAdapter } from './opencode.js';
import { dshBrowserAdapter } from './dsh.js';
import { antigravityBrowserAdapter } from './antigravity.js';
import { antigravityFixture } from '../../apps/server/test/antigravity-fixture.js';
import { opencodeConfig } from '../../apps/server/test/opencode-fixture.js';
import { dshConfig } from '../../apps/server/test/dsh-fixture.js';
import { agentRoot } from '../../apps/server/src/runtime/workspace.js';
import { NativeRpcError } from '../../apps/server/src/harness/codex/protocol.js';
import { apiError, startTelegramMock } from '../../apps/server/test/telegram-fixture.js';
import {
  MockHarness,
  codexAdapters,
  parseMessageText,
  testCatalog,
  type MockClient,
  type Envelope,
} from '../../apps/server/test/helpers.js';

const root = process.env.ISLES_CONFIG_FILE
  ? dirname(resolve(process.env.ISLES_CONFIG_FILE))
  : await mkdtemp(join(tmpdir(), 'isles-e2e-'));
if (!root.startsWith(join(tmpdir(), 'isles-')))
  throw new Error('Browser tests require a temporary config directory');
const telegram = await startTelegramMock();
const config = new ConfigManager({
  configFilePath: join(root, 'config.toml'),
  homeDir: root,
  environment: {
    ISLES_SERVER_PORT: process.env.ISLES_SERVER_PORT ?? '54310',
    ISLES_DSH_HOME: join(root, 'native-home'),
    ISLES_TELEGRAM_API_BASE_URL: telegram.baseUrl,
  },
});
const { dataDir } = config.current;
const claude = await claudeFixture(root);
await config.configureCliBinary('claude', claude.binary);
const kimi = await kimiWebFixture(root);
await config.configureCliBinary('kimi', kimi.binary);
const opencode = await opencodeConfig(root);
await config.configureCliBinary('opencode', opencode.binary);
const dsh = await dshConfig(root);
await config.configureCliBinary('dsh', dsh.binary);
// The fixture binary answers version discovery; the browser adapter simulates its ACP server.
const agy = await antigravityFixture(root);
await config.configureCliBinary('antigravity', agy.binary);
const harness = new MockHarness();
const startup = new Map<string, { wait: Promise<void>; release: () => void }>();
const turnFailures = new Map<string, 'reject' | 'unknown'>();
const tokens = new Map<string, string>();
const factory = harness.factory;
harness.factory = async (agent, handlers, baseUrl, connecting) => {
  await startup.get(agent.name)?.wait;
  const token = tokens.get(agent.id) ?? randomBytes(32).toString('hex');
  tokens.set(agent.id, token);
  await mkdir(agentRoot(dataDir, agent), { recursive: true });
  await writeFile(join(agentRoot(dataDir, agent), 'isles-mcp-token'), token, { mode: 0o600 });
  const client = await factory(agent, handlers, baseUrl, connecting);
  const request = client.request.bind(client);
  client.request = async (method, params) => {
    if (method === 'turn/start') {
      const failure = turnFailures.get(agent.id);
      if (failure === 'reject') throw new NativeRpcError('测试原生输入拒绝');
      if (failure === 'unknown') throw new Error('测试原生连接中断');
    }
    return request(method, params);
  };
  return client;
};
const app = await buildApp({
  config,
  adapterFactory: (workspace, configuration) => [
    ...codexAdapters(
      {
        ...testCatalog,
        models: async () => [
          ...(await testCatalog.models()),
          {
            id: 'test-model-2',
            model: 'test-model-2',
            displayName: '测试模型 2',
            description: '模拟模型，仅用于编辑验证',
            supportedReasoningEfforts: ['high', 'max'],
            defaultReasoningEffort: 'high',
            isDefault: false,
          },
        ],
      },
      harness.factory,
    )(workspace, configuration),
    claudeBrowserAdapter(workspace, configuration, () => browserStore),
    kimiBrowserAdapter(workspace, configuration, () => browserStore),
    opencodeBrowserAdapter(workspace, configuration, () => browserStore),
    dshBrowserAdapter(workspace, configuration, () => browserStore),
    antigravityBrowserAdapter(workspace, configuration, () => browserStore),
  ],
});
const browserStore: Store = app.isles.store;
harness.useStore(app.isles.store);
app.put<{ Body: { name: string; hold: boolean } }>('/api/__test/native/startup', ({ body }) => {
  startup.get(body.name)?.release();
  startup.delete(body.name);
  if (body.hold) {
    const gate = Promise.withResolvers<void>();
    startup.set(body.name, { wait: gate.promise, release: gate.resolve });
  }
  return { ok: true };
});
app.put<{ Params: { id: string }; Body: { failure: 'reject' | 'unknown' | null } }>(
  '/api/__test/native/agents/:id/turn-failure',
  ({ params, body }) => {
    if (body.failure) turnFailures.set(params.id, body.failure);
    else turnFailures.delete(params.id);
    return { ok: true };
  },
);

type TelegramFault = {
  disconnect?: boolean;
  send?: { outcome: 'failed' | 'unknown'; match: string };
};
const telegramFaults = new Map<string, TelegramFault>();
telegram.handlers.set('getUpdates', ({ token, res }) => {
  if (!telegramFaults.get(token)?.disconnect) return false;
  apiError(res, 403, '测试轮询权限待恢复');
});
telegram.handlers.set('sendMessage', ({ token, params, req, res }) => {
  const fault = telegramFaults.get(token)?.send;
  if (!fault || typeof params.text !== 'string' || !params.text.includes(fault.match)) return false;
  if (fault.outcome === 'unknown') req.socket.destroy();
  else apiError(res, 403, '测试发信权限待恢复');
});
app.put<{ Body: { token: string; profile: unknown } }>(
  '/api/__test/telegram/profiles',
  ({ body }) => {
    telegram.profiles.set(body.token, body.profile);
    return { ok: true };
  },
);
app.post<{ Body: { token: string; updates: Parameters<typeof telegram.enqueue>[1][] } }>(
  '/api/__test/telegram/updates',
  ({ body }) => {
    telegram.enqueue(body.token, ...body.updates);
    return { ok: true };
  },
);
app.put<{ Body: { token: string; fault: TelegramFault } }>(
  '/api/__test/telegram/faults',
  ({ body }) => {
    telegramFaults.set(body.token, body.fault);
    return { ok: true };
  },
);
app.post<{ Body: { from: string; to: string; body: string } }>(
  '/api/__test/agent-chats',
  ({ body }) => {
    const chat = browserStore.channels.ensureAgentDirect(body.from, body.to);
    browserStore.messages.save(
      chat.id,
      { type: 'agent', id: body.from },
      { body: body.body, clientId: randomUUID() },
    );
    return { channelId: chat.id };
  },
);
app.post<{
  Params: { id: string };
  Body: Parameters<typeof app.isles.runtime.agents.createAgentFor>[1];
}>('/api/__test/agents/:id/created-agents', ({ params, body }) =>
  app.isles.runtime.agents.createAgentFor(params.id, body),
);
app.post<{
  Params: { id: string };
  Body: Parameters<typeof app.isles.runtime.createTimer>[1];
}>('/api/__test/agents/:id/timers', ({ params, body }) => {
  const { timer } = app.isles.runtime.createTimer(params.id, body);
  return { timerId: timer.id };
});
app.post<{
  Params: { id: string };
  Body: Parameters<typeof app.isles.runtime.createEventSource>[1];
}>('/api/__test/agents/:id/event-sources', ({ params, body }) => {
  const { source } = app.isles.runtime.createEventSource(params.id, body);
  return { sourceId: source.id };
});
const backgroundScenarios = new Map<string, () => void>();
app.post<{ Params: { id: string } }>(
  '/api/__test/agents/:id/background/finish',
  (request, reply) => {
    const finish = backgroundScenarios.get(request.params.id);
    if (!finish) return reply.code(404).send({ error: 'Background scenario is not running' });
    backgroundScenarios.delete(request.params.id);
    finish();
    return { ok: true };
  },
);

async function rawTool(client: MockClient, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${client.baseUrl}/mcp/${client.agent.id}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.get(client.agent.id)}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  if (!response.ok) throw new Error('Test MCP request failed');
  const rpc = (await response.json()) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
  if (!rpc.result) throw new Error('Test MCP response missing');
  return rpc.result;
}

app.post<{ Params: { id: string }; Body: { name: string; args: Record<string, unknown> } }>(
  '/api/__test/agents/:id/tool',
  ({ params, body }) => rawTool(harness.latest(params.id), body.name, body.args),
);

async function callMcp<T>(client: MockClient, name: string, args: Record<string, unknown>) {
  const rpc = { result: await rawTool(client, name, args) };
  if (rpc.result.isError) throw new Error('Test MCP tool failed');
  return (
    name === 'receive_messages'
      ? parseMessageText(
          rpc.result.content[0]!.text,
          client.agent.channelId,
          client.agent.id,
          harness.directory(),
        )
      : JSON.parse(rpc.result.content[0]!.text)
  ) as T;
}

// Replies once per channel to the latest user message; other Agents' messages get no reply,
// so a group discussion settles after one round.
harness.onTurn = (client) => {
  const { envelope } = harness.inputs.at(-1)!;
  const targets = envelope.channels.flatMap((channel) => {
    const latest = channel.messages.filter((m) => m.sender.type === 'admin').at(-1);
    return latest ? [{ channelId: channel.channel_id, message: latest }] : [];
  });
  const receiveDuringTurn = targets.some((t) => t.message.body === '请在执行中收信');
  if (targets.some((t) => t.message.body === '验证原生后台活动')) {
    const childId = `${client.threadId}-background`;
    const childTurn = 'background-turn';
    const wakeTurn = 'autonomous-wake';
    client.handlers.notification('thread/started', {
      thread: { id: childId, parentThreadId: client.threadId },
    });
    client.handlers.notification('turn/started', {
      threadId: childId,
      turn: { id: childTurn, status: 'inProgress' },
    });
    client.handlers.notification('item/started', {
      threadId: childId,
      turnId: childTurn,
      item: {
        id: 'background-progress',
        type: 'subAgentActivity',
        kind: 'spawn',
        text: '后台检查进行中',
      },
    });
    client.complete();
    backgroundScenarios.set(client.agent.id, () => {
      client.handlers.notification('item/completed', {
        threadId: childId,
        turnId: childTurn,
        item: { id: 'background-output', type: 'agentMessage', text: '后台检查已完成' },
      });
      client.handlers.notification('turn/completed', {
        threadId: childId,
        turn: { id: childTurn, status: 'completed', error: null },
      });
      client.handlers.notification('turn/started', {
        threadId: client.threadId,
        turn: { id: wakeTurn, status: 'inProgress' },
      });
      client.handlers.request('autonomous-question', 'item/tool/requestUserInput', {
        threadId: client.threadId,
        turnId: wakeTurn,
        itemId: 'wake-question',
        isBlocking: true,
        questions: [
          {
            id: 'choice',
            header: '后续处理',
            question: '确认后台检查结果',
            isOther: false,
            isSecret: false,
            options: [{ label: '确认', description: '记录检查结果' }],
          },
        ],
      });
      const respond = client.respond.bind(client);
      client.respond = (id, answer) => {
        respond(id, answer);
        if (id !== 'autonomous-question') return;
        client.handlers.notification('item/completed', {
          threadId: client.threadId,
          turnId: wakeTurn,
          item: { id: 'wake-output', type: 'agentMessage', text: '自动唤醒后已记录结果' },
        });
        client.handlers.notification('turn/completed', {
          threadId: client.threadId,
          turn: { id: wakeTurn, status: 'completed', error: null },
        });
      };
    });
    return;
  }
  if (targets.some((t) => t.message.body === '保持执行以验证 steer')) return;
  const publish = async () => {
    if (receiveDuringTurn) {
      const inbox = await callMcp<Envelope>(client, 'receive_messages', {});
      for (const channel of inbox.channels) {
        const message = channel.messages.filter((m) => m.sender.type === 'admin').at(-1);
        if (message) targets.push({ channelId: channel.channel_id, message });
      }
    }
    for (const { channelId, message } of targets) {
      if (client.closed) return;
      await callMcp(client, 'send_message', {
        channelId,
        body: `MCP 回复：${message.body}`,
        replyTo: message.seq,
        clientId: `reply-${message.seq}`,
      });
    }
    client.complete();
  };
  const nativePermission = targets.some((t) => t.message.body === '请请求原生执行授权');
  if (
    receiveDuringTurn ||
    nativePermission ||
    targets.some((t) => t.message.body === '请向我提问')
  ) {
    setTimeout(() => {
      if (nativePermission)
        client.handlers.request(701, 'item/commandExecution/requestApproval', {
          threadId: client.threadId,
          turnId: client.turnId,
          itemId: 'native-command',
          command: 'write outside workspace',
          cwd: client.agent.workspace,
          reason: '原生执行请求授权',
        });
      else client.question();
    }, 30);
    const respond = client.respond.bind(client);
    client.respond = (id, result) => {
      respond(id, result);
      void publish();
    };
  } else
    setTimeout(() => {
      void publish();
    }, 250);
};
harness.onSteer = async (client) => {
  const { envelope } = harness.steers.at(-1)!;
  // Keep the RPC pending long enough to observe the delivery state through SSE.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (client.closed) return;
  for (const channel of envelope.channels) {
    const message = channel.messages.filter((item) => item.sender.type === 'admin').at(-1);
    if (message)
      await callMcp(client, 'send_message', {
        channelId: channel.channel_id,
        body: `MCP steer 回复：${message.body}`,
        replyTo: message.seq,
        clientId: `steer-reply-${message.seq}`,
      });
  }
  client.complete();
};
await app.listen({ host: config.current.host, port: config.current.port });
const close = async () => {
  for (const gate of startup.values()) gate.release();
  await app.close();
  await telegram.close();
  await rm(root, { recursive: true, force: true });
};
process.once('SIGTERM', () => {
  void close();
});
process.once('SIGINT', () => {
  void close();
});
