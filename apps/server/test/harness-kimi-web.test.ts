import { ConfigManager } from '@isles/config';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KimiWebAdapter } from '../src/harness/kimi/web-adapter.js';
import { KimiWebEnvironment } from '../src/harness/kimi/web-environment.js';
import {
  HarnessImageInputUnsupported,
  HarnessSubmissionRejected,
  type HarnessEvent,
  type HarnessHandlers,
  type HarnessQuestion,
} from '../src/harness/types.js';
import { AgentWorkspace } from '../src/runtime/workspace.js';
import type { AgentRecord } from '../src/storage/store.js';
import { kimiWebFixture } from './kimi-web-fixture.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

type Frame = Record<string, unknown>;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
/** A native turn as the public API returns it. */
const turn = (id: string, extra: Frame = {}): Frame => ({
  turn_id: id,
  ordinal: 0,
  kind: 'agent',
  status: 'running',
  started_at: iso(),
  steps: [],
  ...extra,
});
const endedTurn = (id: string, outcome = 'completed', extra: Frame = {}) =>
  turn(id, { status: 'ended', outcome, ended_at: iso(), continuation: 'none', ...extra });
const message = (id: string, text: string, extra: Frame = {}): Frame => ({
  type: 'assistant_message',
  item_id: id,
  step_index: 1,
  status: 'ended',
  outcome: 'completed',
  created_at: iso(),
  text,
  ...extra,
});
const live = (item: Frame): Frame => ({ ...item, status: 'running', outcome: undefined });
const tool = (id: string, extra: Frame = {}): Frame => ({
  type: 'tool_call',
  item_id: id,
  name: 'Shell',
  input_text: 'echo hi',
  status: 'running',
  created_at: iso(),
  ...extra,
});
const itemStarted = (turnId: string, item: Frame, agentId = 'main'): Frame => ({
  type: 'item.started',
  agent_id: agentId,
  turn_id: turnId,
  item,
});
const itemEnded = (turnId: string, item: Frame, agentId = 'main'): Frame => ({
  type: 'item.ended',
  agent_id: agentId,
  turn_id: turnId,
  item,
});
const itemDelta = (turnId: string, itemId: string, delta: string, agentId = 'main'): Frame => ({
  type: 'item.delta',
  agent_id: agentId,
  turn_id: turnId,
  item_id: itemId,
  field: 'text',
  delta,
});
const childRef = (agentId: string) => ({ agent_id: agentId, role: 'child' });
const interactionFrame = (interaction: Frame, extra: Frame = {}): Frame => {
  const wire = { ...interaction };
  delete wire.turn_id;
  return { type: 'interaction', ...wire, ...extra };
};

async function fixture(agentSettings: Partial<AgentRecord> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'isles-kimi-web-adapter-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = await kimiWebFixture(root);
  const config = new ConfigManager({
    configFilePath: join(root, 'config.toml'),
    homeDir: root,
    environment: { ISLES_KIMI_BIN: cli.binary, ISLES_KIMI_HOME: cli.home },
  });
  const workspace = new AgentWorkspace(config);
  const adapter = new KimiWebAdapter(new KimiWebEnvironment(config, workspace));
  const agent: AgentRecord = {
    id: randomUUID(),
    channelId: randomUUID(),
    name: 'Kimi Web fixture',
    harness: 'kimi',
    model: 'kimi-code/k3',
    reasoningEffort: 'high',
    workspace: join(root, 'workspace'),
    workspacePaths: [],
    nativeHome: cli.home,
    threadId: null,
    threadCreationAttempted: false,
    role: '',
    instructions: '',
    createdBy: 'admin',
    creatorName: 'Admin',
    tools: [],
    skills: [],
    permissions: { createGroups: false, createAgents: false, createEventSources: false },
    dangerFullAccess: false,
    steerEnabled: true,
    control: 'running',
    lifecycle: 'creating',
    health: 'ok',
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...agentSettings,
  };
  const events: HarnessEvent[] = [];
  const questions: HarnessQuestion[] = [];
  const handlers: HarnessHandlers = {
    connected: vi.fn(),
    event: (event) => events.push(event),
    question: (question) => questions.push(question),
    exit: vi.fn(),
  };
  const connect = async () => {
    const session = await adapter.connect(agent, 'http://127.0.0.1:4310', handlers);
    cleanups.push(() => session.close());
    return session;
  };
  const created = async () => {
    const session = await connect();
    return { session, id: await session.createSession(() => {}) };
  };
  const input = (text: string, sessionId: string) => ({
    sessionId,
    runId: randomUUID(),
    text,
    model: agent.model,
    reasoningEffort: agent.reasoningEffort,
    workspace: agent.workspace,
  });
  const nativeId = (id: string) => `isles-${agent.id}-${id}`;
  const requests = async (tail: string, method = 'POST') =>
    (await cli.records()).filter(
      (record) => record.type === 'http' && record.method === method && record.path?.endsWith(tail),
    );
  /** Every REST call in order, with generated identifiers replaced. */
  const calls = async () =>
    (await cli.records())
      .filter((record) => record.type === 'http')
      .map((record) =>
        `${record.method} ${record.path}`
          .replace(/session_[0-9a-f-]+/g, '{session}')
          .replace(/wm_[0-9a-f-]+/g, '{workspace}'),
      );
  /** Subscriptions the adapter sent over the WebSocket, as their agent lists. */
  const subscriptions = async () =>
    (await cli.records())
      .filter((record) => record.type === 'ws' && record.frame?.type === 'subscribe')
      .map((record) => record.frame!.agent_ids as string[] | undefined);
  const completed = (turnId: string) =>
    vi.waitFor(() => {
      const event = events.find(
        (event) => event.type === 'turn_completed' && event.turnId === turnId,
      );
      if (!event) throw new Error('Turn still running');
      return event;
    });
  const started = (sessionId: string, turnId: string) =>
    vi.waitFor(() => expect(events).toContainEqual({ type: 'turn_started', sessionId, turnId }));
  const items = () => {
    const result = new Map<string, { type: string; status: string; text: string }>();
    for (const event of events)
      if (event.type === 'item' || event.type === 'item_delta') {
        const previous = result.get(event.item.id);
        result.set(event.item.id, {
          type: event.item.type,
          status: event.item.status,
          text: (event.append ? (previous?.text ?? '') : '') + event.item.text,
        });
      }
    return [...result.values()];
  };
  const contexts = () =>
    events.flatMap((event) => (event.type === 'context_usage' ? [event.usage] : []));
  const kinds = (type: HarnessEvent['type']) => events.filter((event) => event.type === type);
  let marker = 1_000_000;
  /** Frames apply in order, so a processed marker proves earlier frames were consumed. */
  const sync = async (sessionId: string) => {
    const tokens = ++marker;
    await cli.emit(sessionId, { type: 'context', context_tokens: tokens, max_context_tokens: 9 });
    await vi.waitFor(() =>
      expect(contexts().some((usage) => usage?.usedTokens === tokens)).toBe(true),
    );
  };
  const posted = (sessionId: string, interactionId: string) =>
    requests(`/api/v1/sessions/${sessionId}/interactions/${interactionId}`);
  return {
    nativeId,
    root,
    cli,
    config,
    workspace,
    adapter,
    agent,
    events,
    questions,
    handlers,
    connect,
    created,
    input,
    requests,
    calls,
    subscriptions,
    completed,
    started,
    items,
    contexts,
    kinds,
    sync,
    posted,
  };
}

/** A session whose first turn runs until the test ends it. */
async function running(settings: Frame = {}, agent: Partial<AgentRecord> = {}) {
  const f = await fixture(agent);
  await f.cli.set({ manualOutput: true, holdTurn: true, ...settings });
  const { session, id } = await f.created();
  const { turnId } = await session.submit(f.input('work', id));
  return { f, session, id, turnId };
}

const imageModels = (capabilities: string[]) => [
  {
    provider: 'kimi-code',
    model: 'kimi-code/k3',
    max_context_size: 262144,
    capabilities,
    support_efforts: ['high'],
  },
];
const image = (agent: AgentRecord) => ({
  id: 'image-1',
  path: join(agent.workspace, '.isles-images', 'one.png'),
  mimeType: 'image/png' as const,
  data: 'aW1hZ2U=',
  label: '[channel: test, message 1, image 1]',
});
const planRequest = (extra: Frame = {}) => ({
  tool_name: 'ExitPlanMode',
  action: 'present plan',
  display: {
    kind: 'plan_review',
    plan: 'Fixture plan',
    options: [{ label: 'Option A' }, { label: 'Option B' }],
  },
  ...extra,
});

describe('Kimi Code local KAP adapter', () => {
  describe('startup', () => {
    it('reads thinking metadata and auth without creating a native session or changing global settings', async () => {
      const f = await fixture();
      const nativeConfig = 'default_model = "kimi-code/k3"\n';
      const globalMcp = '{"mcpServers":{"personal":{"command":"personal-tool"}}}\n';
      await writeFile(join(f.cli.home, 'config.toml'), nativeConfig);
      await writeFile(join(f.cli.home, 'mcp.json'), globalMcp);
      expect(await f.adapter.catalog.status()).toMatchObject({
        available: true,
        authenticated: true,
        version: '2.9.0',
        binaryPath: f.cli.binary,
      });
      expect(await f.adapter.catalog.models()).toMatchObject([
        {
          model: 'kimi-code/k3',
          supportedReasoningEfforts: ['low', 'high', 'max'],
          defaultReasoningEffort: 'max',
          isDefault: true,
        },
        {
          model: 'kimi-code/fast',
          supportedReasoningEfforts: ['default'],
          defaultReasoningEffort: 'default',
          isDefault: false,
        },
      ]);
      expect(await f.calls()).toEqual(
        expect.arrayContaining(['GET /api/v1/models', 'GET /api/v1/config', 'GET /api/v1/auth']),
      );
      expect(await f.requests('/sessions')).toEqual([]);
      expect(await f.requests('/workspaces')).toEqual([]);
      expect(
        (await f.cli.records()).filter((record) => record.method && record.method !== 'GET'),
      ).toEqual([]);
      expect(await readFile(join(f.cli.home, 'config.toml'), 'utf8')).toBe(nativeConfig);
      expect(await readFile(join(f.cli.home, 'mcp.json'), 'utf8')).toBe(globalMcp);
      await f.cli.set({ unauthenticated: true });
      f.adapter.invalidate();
      expect(await f.adapter.catalog.status()).toMatchObject({
        available: true,
        authenticated: false,
        error: expect.stringContaining('尚未登录'),
      });
      expect(await f.adapter.catalog.models()).toEqual([]);
    });

    it('starts the web server on an ephemeral loopback port and accepts any 1.x protocol', async () => {
      const f = await fixture();
      await f.cli.set({ protocolVersion: '1.9.3' });
      const { id } = await f.created();
      expect(id).toMatch(/^session_/);
      expect((await f.cli.records()).find((record) => record.type === 'launch')).toMatchObject({
        args: ['web', '--port', '0', '--json'],
        cwd: await realpath(f.agent.workspace),
        home: f.cli.home,
        hasToken: true,
      });
      expect((await f.cli.records()).filter((record) => record.type === 'upgrade')).toEqual([
        { type: 'upgrade', path: '/api/v1/ws' },
      ]);
    });

    it.each([
      ['an unreadable ready line', { readyLine: 'listening on 3000' }, /启动信息无效/],
      [
        'a ready line without a protocol version',
        { readyLine: { origin: 'http://127.0.0.1:1', token: 'fixture-token-value' } },
        /启动信息无效/,
      ],
      ['protocol major 2', { protocolVersion: '2.0.0' }, /协议版本 2\.0\.0 不受支持/],
      ['protocol major 0', { protocolVersion: '0.9.0' }, /协议版本 0\.9\.0 不受支持/],
      [
        'a non-loopback origin',
        {
          readyLine: {
            origin: 'http://example.com:8080',
            token: 'fixture-token-value',
            kimi_agent_protocol_version: '1.0.0',
          },
        },
        /无效本机地址/,
      ],
    ])('fails to start with a clear message for %s', async (_name, settings, message) => {
      const f = await fixture();
      await f.cli.set(settings);
      await expect(f.connect()).rejects.toThrow(message);
      expect(await f.requests('/workspaces')).toEqual([]);
      await f.cli.set({});
      f.adapter.invalidate();
    });

    it('reports an unsupported protocol through catalog status', async () => {
      const f = await fixture();
      await f.cli.set({ protocolVersion: '2.0.0' });
      expect(await f.adapter.catalog.status()).toMatchObject({
        available: false,
        error: expect.stringMatching(/协议版本 2\.0\.0 不受支持/),
      });
      expect(await f.adapter.catalog.models()).toEqual([]);
    });

    it('refuses a Kimi Code version that predates the web protocol', async () => {
      const f = await fixture();
      await f.cli.set({ version: '2.3.1' });
      await expect(f.connect()).rejects.toThrow(/请升级到 2\.4/);
      expect((await f.cli.records()).filter((record) => record.type === 'launch')).toEqual([]);
      expect(await f.requests('/workspaces')).toEqual([]);
      expect(await f.adapter.catalog.status()).toMatchObject({
        available: false,
        authenticated: false,
        version: '2.3.1',
        error: expect.stringMatching(/当前 Kimi Code 为 2\.3\.1，请升级到 2\.4/),
      });
      expect(await f.adapter.catalog.models()).toEqual([]);
      await f.cli.set({ version: '2.4.0' });
      f.adapter.invalidate();
      expect(await f.adapter.catalog.status()).toMatchObject({ available: true, version: '2.4.0' });
      expect(await f.created()).toMatchObject({ id: expect.stringMatching(/^session_/) });
    });

    it('does not construct or launch a native client after stop during executable discovery', async () => {
      const f = await fixture();
      const command = await f.adapter.environment.executable();
      let release: (value: typeof command) => void = () => {};
      const discovery = new Promise<typeof command>((resolve) => {
        release = resolve;
      });
      const executable = vi.spyOn(f.adapter.environment, 'executable').mockReturnValue(discovery);
      const factory = vi.fn(() => {
        throw new Error('Native client must not be constructed after stop');
      });
      const adapter = new KimiWebAdapter(f.adapter.environment, undefined, factory);
      const pending = adapter.connect(f.agent, 'http://127.0.0.1:4310', f.handlers);
      void pending.catch(() => {});
      await vi.waitFor(() => expect(executable).toHaveBeenCalled());
      const published = vi.mocked(f.handlers.connected).mock.calls[0]![0];
      await published.close();
      release(command);
      await expect(pending).rejects.toThrow('停止');
      expect(factory).not.toHaveBeenCalled();
      expect((await f.cli.records()).filter((record) => record.type === 'launch')).toEqual([]);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('answers native heartbeat pings while keeping control frames out of run events', async () => {
      const f = await fixture();
      await f.cli.set({ heartbeatMs: 40, manualOutput: true });
      const { session, id } = await f.created();
      await vi.waitFor(async () =>
        expect(
          (await f.cli.records()).filter(
            (record) => record.type === 'ws' && record.frame?.type === 'pong',
          ).length,
        ).toBeGreaterThanOrEqual(3),
      );
      expect(f.handlers.exit).not.toHaveBeenCalled();
      expect(f.events.filter((event) => event.type !== 'context_usage')).toEqual([]);
      const result = await session.submit(f.input('after heartbeat', id));
      await f.cli.finish(id);
      expect(await f.completed(result.turnId)).toMatchObject({ status: 'completed' });
      expect(f.handlers.exit).not.toHaveBeenCalled();
      expect(f.events.filter((event) => event.type === 'turn_started')).toHaveLength(1);
    });

    it('reports a lost connection once and keeps its pending submission uncertain', async () => {
      const f = await fixture();
      await f.cli.set({ manualOutput: true, holdTurn: true });
      const { session, id } = await f.created();
      await f.cli.drop();
      await vi.waitFor(() => expect(f.handlers.exit).toHaveBeenCalledTimes(1));
      expect(vi.mocked(f.handlers.exit).mock.calls[0]![0].message).toMatch(/WebSocket/);
      await expect(session.submit(f.input('after loss', id))).rejects.toBeInstanceOf(
        HarnessSubmissionRejected,
      );
      expect(f.kinds('turn_started')).toEqual([]);
    });

    it('closes the connection when a native frame cannot be parsed', async () => {
      const { f, id } = await running();
      await f.cli.emit(id, itemStarted('t_1', { type: 'assistant_message' }));
      await vi.waitFor(() => expect(f.handlers.exit).toHaveBeenCalledTimes(1));
      expect(vi.mocked(f.handlers.exit).mock.calls[0]![0].message).toContain('格式无效');
    });
  });

  describe('create and resume', () => {
    it('registers the workspace, persists the new ID before binding and preserves other workspace MCP entries', async () => {
      const f = await fixture();
      const dir = join(f.agent.workspace, '.kimi-code');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'mcp.json'),
        JSON.stringify({
          label: 'personal',
          mcpServers: { personal: { command: 'own-tool' }, isles: { url: 'old-url' } },
        }),
      );
      const session = await f.connect();
      const saved: string[] = [];
      const id = await session.createSession((value) => saved.push(value));
      expect(saved).toEqual([id]);
      expect(id).toMatch(/^session_/);
      expect(await f.calls()).toEqual([
        'POST /api/v1/workspaces',
        'PATCH /api/v1/workspaces/{workspace}',
        'POST /api/v1/workspaces/{workspace}/trust',
        'POST /api/v1/sessions',
        'GET /api/v1/sessions/{session}/prompts',
        'GET /api/v1/sessions/{session}',
        'POST /api/v1/sessions/{session}/profile',
      ]);
      const configuration = { permission_mode: 'yolo', model: 'kimi-code/k3', thinking: 'high' };
      const [workspace] = await f.requests('/api/v1/workspaces');
      expect(workspace!.body).toEqual({
        root: f.agent.workspace,
        additional_dirs: [f.workspace.sharedDir],
        idempotency_key: `isles-${f.agent.id}`,
      });
      expect((await f.requests('/api/v1/sessions'))[0]!.body).toEqual({
        workspace_id: expect.stringMatching(/^wm_/),
        title: 'Kimi Web fixture',
        metadata: { isles_agent_id: f.agent.id },
        agent_config: configuration,
      });
      expect((await f.requests('/profile'))[0]!.body).toEqual({ agent_config: configuration });
      expect((await f.requests('/trust')).length).toBe(1);
      expect((await f.requests(`/workspaces/${await workspaceId(f)}`, 'PATCH'))[0]!.body).toEqual({
        additional_dirs: [f.workspace.sharedDir],
      });
      expect((await f.cli.records()).find((record) => record.type === 'loaded')).toMatchObject({
        cwd: f.agent.workspace,
        mcp: {
          label: 'personal',
          mcpServers: {
            personal: { command: 'own-tool' },
            isles: {
              url: `http://127.0.0.1:4310/mcp/${f.agent.id}`,
              bearerTokenEnvVar: 'ISLES_KIMI_MCP_TOKEN',
            },
          },
        },
      });
      expect(JSON.parse(await readFile(join(dir, 'mcp.json'), 'utf8')).mcpServers.personal).toEqual(
        { command: 'own-tool' },
      );
      expect(await f.subscriptions()).toEqual([undefined]);
      expect(await f.requests('/prompts')).toEqual([]);
      expect(f.kinds('turn_started')).toEqual([]);
    });

    it('does not bind the session when the new ID cannot be persisted', async () => {
      const f = await fixture();
      const session = await f.connect();
      await expect(
        session.createSession(() => {
          throw new Error('storage unavailable');
        }),
      ).rejects.toThrow('storage unavailable');
      expect(await f.requests('/api/v1/sessions')).toHaveLength(1);
      expect(await f.requests('/profile')).toEqual([]);
      expect(await f.subscriptions()).toEqual([]);
    });

    it('keeps the created ID when native thinking is unsupported and omits only default selections', async () => {
      const f = await fixture({ model: 'kimi-code/fast', reasoningEffort: 'high' });
      const session = await f.connect();
      const saved: string[] = [];
      await expect(session.createSession((id) => saved.push(id))).rejects.toThrow(
        'Unsupported model or thinking',
      );
      expect(saved).toEqual([expect.stringMatching(/^session_/)]);
      expect(await f.requests('/api/v1/sessions')).toHaveLength(1);
      expect(await f.requests('/prompts')).toEqual([]);
      expect(await f.subscriptions()).toEqual([]);
      await session.close();
      const defaults = await fixture({ model: 'default', reasoningEffort: 'default' });
      await defaults.created();
      expect((await defaults.requests('/profile'))[0]!.body).toEqual({
        agent_config: { permission_mode: 'yolo' },
      });
      expect((await defaults.requests('/api/v1/sessions'))[0]!.body).toMatchObject({
        agent_config: { permission_mode: 'yolo' },
      });
    });

    it('reuses the Agent workspace for a replacement session', async () => {
      const f = await fixture();
      const first = await f.created();
      await first.session.close();
      const second = await f.created();
      expect(second.id).not.toBe(first.id);
      const bodies = (await f.requests('/api/v1/workspaces')).map((record) => record.body);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]!.idempotency_key).toBe(`isles-${f.agent.id}`);
      expect(bodies[1]).toEqual(bodies[0]);
      const sessions = (await f.requests('/api/v1/sessions')).map(
        (record) => record.body!.workspace_id,
      );
      expect(sessions[1]).toBe(sessions[0]);
    });

    it('registers all additional directories and keeps yolo after full access', async () => {
      const f = await fixture({ dangerFullAccess: true });
      f.agent.workspacePaths = await Promise.all(
        ['external one', 'external-two'].map(async (name) => {
          const path = join(f.root, name);
          await mkdir(path);
          return realpath(path);
        }),
      );
      const directories = [f.workspace.sharedDir, ...f.agent.workspacePaths];
      const first = await f.created();
      expect((await f.requests('/profile')).at(-1)?.body).toMatchObject({
        agent_config: { permission_mode: 'yolo' },
      });
      await first.session.close();
      f.agent.dangerFullAccess = false;
      const restored = await f.connect();
      await restored.resumeSession(first.id);
      expect((await f.requests('/profile')).at(-1)?.body).toMatchObject({
        agent_config: { permission_mode: 'yolo' },
      });
      const records = await f.cli.records();
      expect(
        records
          .filter((record) => record.path === '/api/v1/workspaces')
          .map((record) => record.body),
      ).toEqual([
        {
          root: f.agent.workspace,
          additional_dirs: directories,
          idempotency_key: `isles-${f.agent.id}`,
        },
      ]);
      expect(
        records.filter((record) => record.method === 'PATCH').map((record) => record.body),
      ).toEqual([{ additional_dirs: directories }, { additional_dirs: directories }]);
      expect(await f.requests('/trust')).toHaveLength(2);
    });

    it('resumes the same session after restart, trusts its own workspace and keeps history out of a new run', async () => {
      const f = await fixture();
      const first = await f.created();
      const turn1 = await first.session.submit(f.input('hello', first.id));
      await f.completed(turn1.turnId);
      await first.session.close();
      const before = f.kinds('turn_started').length;
      const itemsBefore = f.items().length;
      const session = await f.connect();
      expect(await session.resumeSession(first.id)).toBe(first.id);
      const calls = (await f.calls()).slice(-6);
      expect(calls).toEqual([
        'GET /api/v1/sessions/{session}',
        'PATCH /api/v1/workspaces/{workspace}',
        'POST /api/v1/workspaces/{workspace}/trust',
        'GET /api/v1/sessions/{session}/prompts',
        'GET /api/v1/sessions/{session}',
        'POST /api/v1/sessions/{session}/profile',
      ]);
      expect(await f.requests('/api/v1/sessions')).toHaveLength(1);
      expect(await f.requests('/api/v1/workspaces')).toHaveLength(1);
      expect(await f.requests('/profile')).toHaveLength(2);
      await f.sync(first.id);
      expect(f.kinds('turn_started')).toHaveLength(before);
      expect(f.items()).toHaveLength(itemsBefore);
      // The finished native turn stays history even if the server resends its items.
      await f.cli.emit(first.id, itemEnded(turn1.turnId, message('late', 'History text')));
      await f.sync(first.id);
      expect(f.items().some((item) => item.text === 'History text')).toBe(false);
      const next = await session.submit(f.input('after restart', first.id));
      await f.completed(next.turnId);
      expect((await f.requests('/prompts')).map((record) => record.path)).toEqual([
        `/api/v1/sessions/${first.id}/prompts`,
        `/api/v1/sessions/${first.id}/prompts`,
      ]);
    });

    it('reports an unknown session without creating a replacement', async () => {
      const f = await fixture();
      const session = await f.connect();
      await expect(session.resumeSession('session_missing')).rejects.toThrow();
      expect(await f.requests('/api/v1/sessions')).toEqual([]);
      expect(await f.requests('/api/v1/workspaces')).toEqual([]);
      expect(await f.requests('/prompts')).toEqual([]);
    });

    it('refuses a session or workspace whose directory differs from the Agent', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await session.close();
      const sessionFile = join(f.cli.home, 'sessions', `${id}.json`);
      const stored = JSON.parse(await readFile(sessionFile, 'utf8')) as Record<string, unknown>;
      await writeFile(sessionFile, JSON.stringify({ ...stored, workspace_root: f.root }));
      await expect((await f.connect()).resumeSession(id)).rejects.toThrow(/session 的工作目录/);
      await writeFile(sessionFile, JSON.stringify(stored));
      const workspacesFile = join(f.cli.home, 'workspaces.json');
      const workspaces = JSON.parse(await readFile(workspacesFile, 'utf8')) as { root: string }[];
      await writeFile(
        workspacesFile,
        JSON.stringify(workspaces.map((workspace) => ({ ...workspace, root: f.root }))),
      );
      await expect((await f.connect()).resumeSession(id)).rejects.toThrow(
        /工作目录与 Agent 不一致/,
      );
      expect(await f.requests('/profile')).toHaveLength(1);
    });

    it('refuses a session that is already running a native turn', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await session.close();
      const sessionFile = join(f.cli.home, 'sessions', `${id}.json`);
      const stored = JSON.parse(await readFile(sessionFile, 'utf8')) as Record<string, unknown>;
      await writeFile(
        sessionFile,
        JSON.stringify({ ...stored, active: { turn_id: 't_9', prompt_id: 'human-prompt' } }),
      );
      await expect((await f.connect()).resumeSession(id)).rejects.toThrow(/正在执行/);
      expect(await f.requests('/profile')).toHaveLength(1);
      const running = JSON.parse(await readFile(sessionFile, 'utf8')) as Record<string, unknown>;
      await writeFile(
        sessionFile,
        JSON.stringify({
          ...running,
          active: null,
          blocked: { prompt_id: 'human-prompt', status: 'running' },
        }),
      );
      await expect((await f.connect()).resumeSession(id)).rejects.toThrow(/正在执行/);
      expect(await f.requests(':abort')).toEqual([]);
    });

    it('cancels leftover owned prompts on restart and binds the original session', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await session.close();
      const sessionFile = join(f.cli.home, 'sessions', `${id}.json`);
      const stored = JSON.parse(await readFile(sessionFile, 'utf8')) as Record<string, unknown>;
      const leftover = f.nativeId(randomUUID());
      const blocked = f.nativeId(randomUUID());
      const prompt = (prompt_id: string, status: string) => ({
        prompt_id,
        user_message_id: `message-${prompt_id}`,
        status,
        content: [{ type: 'text', text: 'leftover' }],
        created_at: new Date().toISOString(),
      });
      await writeFile(
        sessionFile,
        JSON.stringify({
          ...stored,
          queue: [prompt(leftover, 'queued')],
          blocked: prompt(blocked, 'blocked'),
        }),
      );
      const resumed = await f.connect();
      expect(await resumed.resumeSession(id)).toBe(id);
      expect(await f.requests(`/${leftover}:abort`)).toHaveLength(1);
      expect(await f.requests(`/${blocked}:abort`)).toHaveLength(1);
      expect(await f.requests('/api/v1/sessions')).toHaveLength(1);
      expect(await f.requests('/prompts')).toEqual([]);
      expect(f.kinds('turn_started')).toEqual([]);
      const next = await resumed.submit(f.input('fresh', id));
      await f.completed(next.turnId);
      expect(await f.requests('/prompts')).toHaveLength(1);
    });

    it('recovers owned queued inputs after a restart while preserving foreign pending prompts', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await session.close();
      const sessionFile = join(f.cli.home, 'sessions', `${id}.json`);
      const stored = JSON.parse(await readFile(sessionFile, 'utf8')) as Record<string, unknown>;
      const ownedId = f.nativeId(randomUUID());
      const foreignId = 'human-prompt';
      const prompt = (prompt_id: string) => ({
        prompt_id,
        user_message_id: `message-${prompt_id}`,
        status: 'queued',
        content: [{ type: 'text', text: prompt_id }],
        created_at: new Date().toISOString(),
      });
      await writeFile(
        sessionFile,
        JSON.stringify({ ...stored, queue: [prompt(ownedId), prompt(foreignId)] }),
      );
      const restarted = await f.connect();
      await expect(restarted.resumeSession(id)).rejects.toThrow(/原生会话有待处理输入/);
      expect(await f.requests(`/${ownedId}:abort`)).toHaveLength(1);
      expect(await f.requests(`/${foreignId}:abort`)).toEqual([]);
      expect(await f.requests('/api/v1/sessions')).toHaveLength(1);
      expect(await f.requests('/prompts')).toEqual([]);
    });
  });

  describe('submit', () => {
    it.each(['preparing', 'submitting'] as const)(
      'keeps the input retryable when the %s callback rejects',
      async (blockedState) => {
        const f = await fixture();
        const { session, id } = await f.created();
        const input = f.input('callback test', id);
        const error = new Error('input invalidated');
        const states: string[] = [];
        await expect(
          session.submit({
            ...input,
            submissionState(state) {
              states.push(state);
              if (state === blockedState) throw error;
            },
          }),
        ).rejects.toBe(error);
        expect(states).toEqual(
          blockedState === 'preparing' ? ['preparing'] : ['preparing', 'submitting'],
        );
        expect(await f.requests('/prompts')).toEqual([]);
        const retryStates: string[] = [];
        const retry = await session.submit({
          ...input,
          submissionState: (state) => retryStates.push(state),
        });
        expect(retryStates).toEqual(['preparing', 'submitting']);
        await f.completed(retry.turnId);
        expect(await f.requests('/prompts')).toHaveLength(1);
      },
    );

    it('rejects input for a different session or configuration before native submission', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      const input = f.input('invalid binding', id);
      for (const invalid of [
        { sessionId: 'other-session' },
        { model: 'other-model' },
        { reasoningEffort: 'low' },
        { workspace: f.root },
      ]) {
        await expect(session.submit({ ...input, ...invalid })).rejects.toBeInstanceOf(
          HarnessSubmissionRejected,
        );
      }
      expect(await f.requests('/prompts')).toEqual([]);
      expect(f.kinds('turn_started')).toEqual([]);
    });

    it('keeps the input retryable while another client has pending native input', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.queue(id, {
        prompt_id: 'human-prompt',
        user_message_id: 'human-message',
        status: 'queued',
        content: [{ type: 'text', text: 'typed in the native UI' }],
        created_at: new Date().toISOString(),
      });
      await expect(session.submit(f.input('blocked', id))).rejects.toThrow(/待处理输入/);
      await expect(session.submit(f.input('blocked', id))).rejects.toBeInstanceOf(
        HarnessSubmissionRejected,
      );
      expect(await f.requests('/prompts')).toEqual([]);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('uses runId as a stable prompt ID and waits for consumption rather than a queued receipt', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ holdAdmission: true, manualOutput: true });
      const input = f.input('waiting', id);
      let accepted = false;
      const submission = session.submit(input).then((result) => {
        accepted = true;
        return result;
      });
      void submission.catch(() => {});
      await vi.waitFor(async () => expect(await f.requests('/prompts')).toHaveLength(1));
      expect((await f.requests('/prompts'))[0]!.body).toEqual({
        prompt_id: f.nativeId(input.runId),
        content: [{ type: 'text', text: 'waiting' }],
        metadata: { isles_agent_id: f.agent.id },
      });
      expect(accepted).toBe(false);
      expect(f.kinds('turn_started')).toEqual([]);
      await f.cli.begin(id, f.nativeId(input.runId));
      expect(await submission).toEqual({ turnId: 't_1' });
      await f.cli.finish(id);
      await f.completed('t_1');
    });

    it('accepts the user message before its turn starts', async () => {
      const f = await fixture();
      await f.cli.set({ userBeforeTurn: true });
      const { session, id } = await f.created();
      const result = await session.submit(f.input('reordered', id));
      expect(result).toEqual({ turnId: 't_1' });
      expect(await f.completed('t_1')).toMatchObject({ status: 'completed' });
      expect(f.kinds('turn_started')).toEqual([
        { type: 'turn_started', sessionId: id, turnId: 't_1' },
      ]);
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'completed', text: 'Reply: reordered' },
      ]);
    });

    it('withdraws its unconsumed prompt on stop and resumes without consuming it', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ holdAdmission: true });
      const input = f.input('unconsumed', id);
      const pending = session.submit(input);
      void pending.catch(() => {});
      await vi.waitFor(async () => expect(await f.requests('/prompts')).toHaveLength(1));
      await session.close();
      await expect(pending).rejects.not.toBeInstanceOf(HarnessSubmissionRejected);
      expect(await f.requests(`/${f.nativeId(input.runId)}:abort`)).toHaveLength(1);
      expect(f.handlers.exit).not.toHaveBeenCalled();
      await f.cli.set({});
      const resumed = await f.connect();
      expect(await resumed.resumeSession(id)).toBe(id);
      const result = await resumed.submit(f.input('new input', id));
      await f.completed(result.turnId);
      expect(
        (await f.requests('/prompts')).filter(
          (record) => record.body?.prompt_id === f.nativeId(input.runId),
        ),
      ).toHaveLength(1);
    });

    it.each([40001, 40931, 40926, 40932, 40401])(
      'keeps the input retryable after a definite %s refusal',
      async (code) => {
        const f = await fixture();
        const { session, id } = await f.created();
        await f.cli.set({ rejectPrompt: true, rejectPromptCode: code });
        await expect(session.submit(f.input('refused', id))).rejects.toBeInstanceOf(
          HarnessSubmissionRejected,
        );
        expect(f.handlers.exit).not.toHaveBeenCalled();
        expect(f.kinds('turn_started')).toEqual([]);
        await f.cli.set({});
        await expect(session.submit(f.input('after release', id))).resolves.toEqual({
          turnId: 't_1',
        });
      },
    );

    it('treats a refusal outside the pre-admission codes as uncertain', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ rejectPrompt: true, rejectPromptCode: 50001 });
      await expect(session.submit(f.input('unknown', id))).rejects.not.toBeInstanceOf(
        HarnessSubmissionRejected,
      );
      expect(f.handlers.exit).toHaveBeenCalledTimes(1);
    });

    it('distinguishes transport loss before acceptance from a refusal', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ loseBeforeAcceptance: true });
      await expect(session.submit(f.input('lost', id))).rejects.not.toBeInstanceOf(
        HarnessSubmissionRejected,
      );
      expect(f.handlers.exit).toHaveBeenCalledTimes(1);
      expect(f.kinds('turn_completed')).toEqual([]);
    });

    it('keeps a proven start accepted if the HTTP response fails later and reports stream loss once', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ loseAfterAcceptance: true });
      await expect(session.submit(f.input('accepted', id))).resolves.toEqual({ turnId: 't_1' });
      await vi.waitFor(() => expect(f.handlers.exit).toHaveBeenCalledTimes(1));
      expect(f.kinds('turn_started')).toHaveLength(1);
      expect(f.kinds('turn_completed')).toEqual([]);
    });

    it('treats an unconsumed receipt with a different prompt ID as uncertain', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ holdAdmission: true, invalidReceipt: true });
      const input = f.input('invalid identity', id);
      await expect(session.submit(input)).rejects.not.toBeInstanceOf(HarnessSubmissionRejected);
      await session.close();
      expect(f.handlers.exit).toHaveBeenCalledTimes(1);
      expect(await f.requests(`/${f.nativeId(input.runId)}:abort`)).toHaveLength(1);
      expect(f.kinds('turn_started')).toEqual([]);
    });
  });

  describe('images', () => {
    it('sends labeled path image parts for normal input and text alone for steer', async () => {
      const f = await fixture();
      await f.cli.set({
        holdTurn: true,
        manualOutput: true,
        models: imageModels(['image_in']),
      });
      const { session, id } = await f.created();
      const picture = image(f.agent);
      const input = f.input('inspect', id);
      const { turnId } = await session.submit({ ...input, images: [picture] });
      const batchId = randomUUID();
      const steered = await session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId,
        text: 'append path only',
        ...{ images: [picture] },
      });
      expect(steered).toEqual({ turnId: 't_2' });
      expect((await f.requests('/prompts'))[0]!.body).toEqual({
        prompt_id: f.nativeId(input.runId),
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'text', text: picture.label },
          { type: 'image', name: picture.label, source: { kind: 'path', path: picture.path } },
        ],
        metadata: { isles_agent_id: f.agent.id },
      });
      expect((await f.requests('/steer'))[0]!.body).toEqual({
        prompt_id: f.nativeId(batchId),
        content: [{ type: 'text', text: 'append path only' }],
        metadata: { isles_agent_id: f.agent.id },
      });
    });

    it('rejects images before prompting when the selected model lacks image input', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      const refusal = await session
        .submit({ ...f.input('inspect', id), images: [image(f.agent)] })
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(HarnessImageInputUnsupported);
      expect((refusal as Error).message).toContain('请选择支持图片输入的模型并恢复 Agent');
      expect(await f.requests('/prompts')).toEqual([]);
      expect(await f.requests('/prompts', 'GET')).toHaveLength(1);
      const plain = await session.submit(f.input('text only', id));
      await f.completed(plain.turnId);
      expect((await f.requests('/prompts'))[0]!.body).toMatchObject({
        content: [{ type: 'text', text: 'text only' }],
      });
    });

    it.each([
      [['image_in'], true],
      [['thinking'], false],
    ])(
      'resolves the default model from the native agent state (capabilities %j)',
      async (capabilities, supported) => {
        const f = await fixture({ model: 'default', reasoningEffort: 'default' });
        await f.cli.set({ models: imageModels(capabilities) });
        const { session, id } = await f.created();
        await vi.waitFor(() => expect(f.contexts()).toHaveLength(1));
        const result = session.submit({ ...f.input('inspect', id), images: [image(f.agent)] });
        if (supported) {
          await f.completed((await result).turnId);
          expect(await f.requests('/prompts')).toHaveLength(1);
        } else {
          await expect(result).rejects.toBeInstanceOf(HarnessImageInputUnsupported);
          expect(await f.requests('/prompts')).toEqual([]);
        }
      },
    );

    it('allows native handling when the model list is unavailable or lacks the model', async () => {
      const f = await fixture();
      await f.cli.set({ modelsUnavailable: true });
      const { session, id } = await f.created();
      const result = await session.submit({ ...f.input('inspect', id), images: [image(f.agent)] });
      await f.completed(result.turnId);
      expect(await f.requests('/prompts')).toHaveLength(1);
      await f.cli.set({ models: [{ ...imageModels([])[0], model: 'kimi-code/other' }] });
      const second = await session.submit({ ...f.input('again', id), images: [image(f.agent)] });
      await f.completed(second.turnId);
      expect(await f.requests('/prompts')).toHaveLength(2);
    });
  });

  describe('projection', () => {
    it('projects text, reasoning, tools and usage from native items', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(
        id,
        itemStarted(turnId, live({ type: 'reasoning', item_id: 'r1', text: '' })),
        itemDelta(turnId, 'r1', 'Think '),
        itemDelta(turnId, 'r1', 'carefully'),
        itemEnded(turnId, {
          type: 'reasoning',
          item_id: 'r1',
          status: 'ended',
          outcome: 'completed',
          text: 'Think carefully',
        }),
        itemStarted(turnId, live(message('a1', ''))),
        itemDelta(turnId, 'a1', 'Hello '),
        itemDelta(turnId, 'a1', 'world'),
        itemEnded(turnId, message('a1', 'Hello world')),
        itemStarted(turnId, tool('c1')),
        { type: 'item.updated', turn_id: turnId, item_id: 'c1', set: { output: 'hi' } },
        itemEnded(turnId, tool('c1', { status: 'ended', outcome: 'completed', output: 'hi' })),
        itemStarted(turnId, tool('m1', { name: 'mcp__isles__read', input_text: '{"id":"x"}' })),
        itemEnded(
          turnId,
          tool('m1', {
            name: 'mcp__isles__read',
            input_text: '{"id":"x"}',
            status: 'ended',
            outcome: 'completed',
            output: 'ok',
          }),
        ),
        { type: 'context', context_tokens: 12345, max_context_tokens: 262144 },
      );
      await vi.waitFor(() => expect(f.contexts().at(-1)?.usedTokens).toBe(12345));
      expect(f.items()).toEqual([
        { type: 'reasoning', status: 'completed', text: 'Think carefully' },
        { type: 'agentMessage', status: 'completed', text: 'Hello world' },
        { type: 'toolCall', status: 'completed', text: 'Shell\necho hi\nhi' },
        { type: 'mcpToolCall', status: 'completed', text: 'mcp__isles__read\n{"id":"x"}\nok' },
      ]);
      const events = f.events.filter(
        (event) => event.type === 'item' || event.type === 'item_delta',
      );
      expect(events[0]).toMatchObject({
        type: 'item',
        sessionId: id,
        turnId,
        append: false,
        item: { id: `main:${turnId}:r1`, type: 'reasoning', status: 'running' },
      });
      expect(
        events.filter((event) => event.type === 'item_delta' && event.item.id.endsWith(':a1')),
      ).toMatchObject([
        { append: true, item: { text: 'Hello ' } },
        { append: true, item: { text: 'world' } },
      ]);
      expect(
        events.filter((event) => event.type === 'item_delta' && event.item.id.endsWith(':c1')),
      ).toMatchObject([{ append: false, item: { text: 'Shell\necho hi\nhi' } }]);
      expect(f.contexts().at(-1)).toEqual({
        usedTokens: 12345,
        maxTokens: 262144,
        estimated: true,
      });
      await f.cli.finish(id);
      expect(await f.completed(turnId)).toMatchObject({ status: 'completed', error: null });
    });

    it('isolates every text chunk as an appended delta and completes the full segment', async () => {
      const { f, id, turnId } = await running();
      const chunks = Array.from({ length: 200 }, (_, index) => `${index},${'x'.repeat(400)}`);
      await f.cli.emit(
        id,
        itemStarted(turnId, live(message('long', ''))),
        ...chunks.map((chunk) => itemDelta(turnId, 'long', chunk)),
      );
      await vi.waitFor(() => expect(f.kinds('item_delta')).toHaveLength(200));
      const deltas = f.kinds('item_delta') as Extract<
        HarnessEvent,
        { type: 'item' | 'item_delta' }
      >[];
      expect(deltas.map((event) => event.item.text)).toEqual(chunks);
      expect(deltas.every((event) => event.append)).toBe(true);
      expect(f.kinds('item')).toHaveLength(1);
      await f.cli.emit(id, itemEnded(turnId, message('long', chunks.join(''))));
      await f.cli.finish(id);
      await f.completed(turnId);
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'completed', text: chunks.join('') },
      ]);
    });

    it('applies an update that arrives before its item starts', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(
        id,
        { type: 'item.updated', turn_id: turnId, item_id: 'c1', set: { output: 'early output' } },
        itemDelta(turnId, 'c1', 'stray'),
        itemStarted(turnId, tool('c1')),
      );
      await vi.waitFor(() =>
        expect(f.items()).toEqual([
          { type: 'toolCall', status: 'running', text: 'Shell\necho hi\nearly output' },
        ]),
      );
      await f.cli.emit(
        id,
        { type: 'item.updated', turn_id: turnId, item_id: 'c1', set: { output: 'later' } },
        itemEnded(turnId, tool('c1', { status: 'ended', outcome: 'completed', output: 'final' })),
      );
      await f.cli.finish(id);
      await f.completed(turnId);
      expect(f.items()).toEqual([
        { type: 'toolCall', status: 'completed', text: 'Shell\necho hi\nfinal' },
      ]);
    });

    it('settles items from the authoritative read when frames trail the turn end', async () => {
      const f = await fixture();
      await f.cli.set({ trailingItemsAfterEnd: true });
      const { session, id } = await f.created();
      const { turnId } = await session.submit(f.input('hello', id));
      await f.completed(turnId);
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'completed', text: 'Reply: hello' },
      ]);
      const lastItem = f.events.findLastIndex((event) => event.type === 'item');
      expect(lastItem).toBeLessThan(f.events.findIndex((event) => event.type === 'turn_completed'));
      expect(await f.requests('/agents/main/turns?page_size=5', 'GET')).toHaveLength(1);
      // The trailing item.ended arrives after the turn closed and changes nothing.
      const count = f.events.length;
      await f.sync(id);
      expect(f.events.slice(count).filter((event) => event.type !== 'context_usage')).toEqual([]);
    });

    it('publishes items only the authoritative read knows about', async () => {
      const { f, id, turnId } = await running();
      await f.cli.store(
        id,
        turnId,
        tool('stored', { status: 'ended', outcome: 'completed', output: 'from store' }),
      );
      await f.cli.finish(id);
      await f.completed(turnId);
      expect(f.items()).toEqual([
        { type: 'toolCall', status: 'completed', text: 'Shell\necho hi\nfrom store' },
      ]);
    });

    it('ignores frames for a turn after it ended', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(id, itemStarted(turnId, live(message('a1', 'Partial'))));
      await f.cli.finish(id);
      await f.completed(turnId);
      const count = f.events.length;
      await f.cli.emit(
        id,
        itemDelta(turnId, 'a1', ' late'),
        itemEnded(turnId, message('a1', 'Partial late')),
        itemEnded(turnId, message('a2', 'Another late item')),
        { type: 'item.removed', turn_id: turnId, item_id: 'a1' },
      );
      await f.sync(id);
      expect(f.events.slice(count).filter((event) => event.type !== 'context_usage')).toEqual([]);
      expect(f.items()).toEqual([{ type: 'agentMessage', status: 'completed', text: 'Partial' }]);
    });

    it.each([
      ['completed', 'completed', null],
      ['interrupted', 'interrupted', null],
      ['failed', 'failed', 'Native model request failed'],
    ] as const)(
      'settles unfinished items with the turn status (%s)',
      async (outcome, status, error) => {
        const { f, id, turnId } = await running();
        await f.cli.emit(
          id,
          itemStarted(turnId, live(message('a1', 'Partial text'))),
          itemStarted(turnId, tool('c1')),
        );
        await f.cli.finish(id, outcome, error ? { error: { message: error } } : {});
        expect(await f.completed(turnId)).toEqual({
          type: 'turn_completed',
          sessionId: id,
          turnId,
          status,
          error,
        });
        expect(f.items()).toEqual([
          { type: 'agentMessage', status, text: 'Partial text' },
          { type: 'toolCall', status, text: 'Shell\necho hi' },
        ]);
      },
    );

    it('names the native end reason when a failed turn carries no message', async () => {
      const { f, id, turnId } = await running();
      await f.cli.finish(id, 'failed', { end_reason: 'api_error' });
      expect(await f.completed(turnId)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('api_error'),
      });
    });

    it('interrupts an item the native side removed', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(
        id,
        itemStarted(turnId, live(message('a1', 'Retracted'))),
        { type: 'item.removed', turn_id: turnId, item_id: 'a1' },
        { type: 'item.removed', turn_id: turnId, item_id: 'unknown' },
      );
      await vi.waitFor(() =>
        expect(f.items()).toEqual([
          { type: 'agentMessage', status: 'interrupted', text: 'Retracted' },
        ]),
      );
      await f.cli.finish(id);
      await f.completed(turnId);
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'interrupted', text: 'Retracted' },
      ]);
    });

    it('reports main context while idle, deduplicated and without child context', async () => {
      const f = await fixture();
      const { id } = await f.created();
      await f.cli.emit(
        id,
        { type: 'context', context_tokens: 77, max_context_tokens: 999999 },
        { type: 'context', context_tokens: 77, max_context_tokens: 999999 },
        { type: 'context', context_tokens: 77, max_context_tokens: 123456 },
        { type: 'context', context_tokens: 5 },
        { type: 'context', context_tokens: 5, max_context_tokens: 0 },
        { type: 'context', context_tokens: 6, max_context_tokens: 0 },
      );
      await vi.waitFor(() => expect(f.contexts().at(-1)?.usedTokens).toBe(6));
      expect(f.contexts()).toEqual([
        { usedTokens: 0, maxTokens: 262144, estimated: true },
        { usedTokens: 77, maxTokens: 999999, estimated: true },
        { usedTokens: 77, maxTokens: 123456, estimated: true },
        { usedTokens: 5, maxTokens: null, estimated: true },
        { usedTokens: 6, maxTokens: null, estimated: true },
      ]);
      expect(
        f.events.every((event) => event.type === 'context_usage' && event.sessionId === id),
      ).toBe(true);
    });
  });

  describe('subagents', () => {
    const dispatch = (turnId: string, extra: Frame = {}) =>
      itemStarted(
        turnId,
        tool('dispatch', {
          name: 'Agent',
          input_text: '{"task":"research"}',
          fields: { task: { subagentType: 'Research', model: 'kimi-code/fast' } },
          agent_refs: [childRef('agent-0')],
          ...extra,
        }),
      );

    it('subscribes to a child agent and publishes its turns under a child address', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(id, dispatch(turnId));
      await vi.waitFor(async () =>
        expect(await f.subscriptions()).toEqual([undefined, ['agent-0']]),
      );
      const child = `${id}/agents/agent-0`;
      await f.cli.emit(
        id,
        { agent_id: 'agent-0', type: 'turn.started', turn: turn('c_1') },
        itemStarted('c_1', live(message('ca', '')), 'agent-0'),
        itemDelta('c_1', 'ca', 'Child result', 'agent-0'),
        itemDelta('c_1', 'ca', ' continued', 'agent-0'),
        { agent_id: 'agent-0', type: 'context', context_tokens: 99999, max_context_tokens: 100000 },
        itemEnded('c_1', message('ca', 'Child result continued'), 'agent-0'),
        { agent_id: 'agent-0', type: 'turn.ended', turn: endedTurn('c_1') },
        { type: 'context', context_tokens: 12345, max_context_tokens: 262144 },
      );
      await vi.waitFor(() => expect(f.contexts().at(-1)?.usedTokens).toBe(12345));
      expect(f.kinds('turn_started')).toEqual([
        { type: 'turn_started', sessionId: id, turnId },
        { type: 'turn_started', sessionId: child, turnId: 'c_1' },
      ]);
      expect(f.kinds('turn_completed')).toEqual([
        {
          type: 'turn_completed',
          sessionId: child,
          turnId: 'c_1',
          status: 'completed',
          error: null,
        },
      ]);
      const childEvents = f.events.filter(
        (event) =>
          (event.type === 'item' || event.type === 'item_delta') && event.sessionId === child,
      ) as Extract<HarnessEvent, { type: 'item' | 'item_delta' }>[];
      expect(
        childEvents.every(
          (event) => event.turnId === 'c_1' && event.item.id.startsWith('agent-0:c_1:'),
        ),
      ).toBe(true);
      expect(childEvents[0]!.item.text).toMatch(/^子代理 Research \(agent-0\)/);
      expect(
        childEvents
          .filter((event) => event.type === 'item_delta')
          .map((event) => [event.append, event.item.text]),
      ).toEqual([
        [true, 'Child result'],
        [true, ' continued'],
      ]);
      expect(childEvents.at(-1)).toMatchObject({
        type: 'item',
        item: {
          status: 'completed',
          text: expect.stringMatching(
            /^子代理 Research \(agent-0\) · kimi-code\/fast\nChild result continued$/,
          ),
        },
      });
      expect(f.items().find((item) => item.type === 'subagent')).toMatchObject({
        status: 'running',
        text: expect.stringMatching(/^子代理 Research \(agent-0\) · kimi-code\/fast\nAgent\n/),
      });
      expect(f.contexts().some((usage) => usage?.usedTokens === 99999)).toBe(false);
      await f.cli.finish(id);
      expect(await f.completed(turnId)).toMatchObject({ status: 'completed' });
    });

    it('registers a child that a later update links to its tool call and ignores unrelated references', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emit(
        id,
        itemStarted(turnId, tool('dispatch', { name: 'Agent', agent_refs: [] })),
        {
          type: 'item.updated',
          turn_id: turnId,
          item_id: 'dispatch',
          set: {
            agent_refs: [
              { agent_id: 'parent-agent', role: 'parent' },
              { agent_id: 'main', role: 'child' },
              childRef('agent-0'),
              childRef('agent-0'),
            ],
          },
        },
      );
      await vi.waitFor(async () =>
        expect(await f.subscriptions()).toEqual([undefined, ['agent-0']]),
      );
      await f.sync(id);
      expect(await f.subscriptions()).toEqual([undefined, ['agent-0']]);
      await f.cli.emit(id, { agent_id: 'agent-0', type: 'turn.started', turn: turn('c_1') });
      await f.started(`${id}/agents/agent-0`, 'c_1');
    });

    it('replays child turns started at or after the parent tool call and never main history', async () => {
      const { f, id, turnId } = await running();
      await f.cli.turn(id, {
        agent_id: 'agent-0',
        ...endedTurn('c_old', 'completed', { started_at: iso(-600_000) }),
        items: [message('old', 'Old child text')],
      });
      await f.cli.turn(id, {
        agent_id: 'agent-0',
        ...endedTurn('c_new', 'completed', { started_at: iso(600_000) }),
        items: [message('new', 'New child text')],
      });
      await f.cli.turn(id, {
        agent_id: 'agent-0',
        ...turn('c_live', { started_at: iso(-600_000) }),
        items: [live(message('live', 'Live child text'))],
      });
      await f.cli.emit(id, dispatch(turnId, { created_at: iso() }));
      const child = `${id}/agents/agent-0`;
      await f.completed('c_new');
      expect(f.kinds('turn_started')).toEqual([
        { type: 'turn_started', sessionId: id, turnId },
        { type: 'turn_started', sessionId: child, turnId: 'c_new' },
        { type: 'turn_started', sessionId: child, turnId: 'c_live' },
      ]);
      const texts = f.items().map((item) => item.text);
      expect(texts.some((text) => text.includes('New child text'))).toBe(true);
      expect(texts.some((text) => text.includes('Live child text'))).toBe(true);
      expect(texts.some((text) => text.includes('Old child text'))).toBe(false);
      expect(f.items().find((item) => item.text.includes('Live child text'))?.status).toBe(
        'running',
      );
      // The child's old turn stays history even when the server sends its frames.
      await f.cli.emit(id, itemEnded('c_old', message('old', 'Old child text'), 'agent-0'));
      await f.sync(id);
      expect(f.items().some((item) => item.text.includes('Old child text'))).toBe(false);
    });

    it('ignores frames from unknown agents, other sessions and global events', async () => {
      const { f, id, turnId } = await running();
      await f.cli.emitRaw(
        id,
        { agent_id: 'orphan', type: 'turn.started', turn: turn('o_1') },
        itemStarted('o_1', live(message('o', 'Orphan output')), 'orphan'),
        { session_id: 'other-session', type: 'turn.started', turn: turn('x_1') },
        itemStarted(turnId, live(message('x', 'Main output'))),
        { session_id: undefined, type: 'workspace.updated', workspace: { id: 'wm_1' } },
        {
          agent_id: 'orphan',
          type: 'interaction',
          interaction_id: 'q',
          status: 'pending',
          kind: 'question',
          request: {
            questions: [{ id: 'q_0', question: 'Hidden?', options: [{ id: 'o', label: 'A' }] }],
          },
        },
        { agent_id: 'orphan', type: 'context', context_tokens: 4321 },
      );
      await f.cli.emitRaw(id, {
        session_id: 'other-session',
        ...itemStarted(turnId, live(message('y', 'Other session text'))),
      });
      await f.sync(id);
      expect(f.kinds('turn_started')).toEqual([{ type: 'turn_started', sessionId: id, turnId }]);
      expect(f.items().map((item) => item.text)).toEqual(['Main output']);
      expect(f.questions).toEqual([]);
      expect(f.contexts().some((usage) => usage?.usedTokens === 4321)).toBe(false);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('continues descendants after the parent turn ends and during a new root wake', async () => {
      const { f, session, id, turnId } = await running();
      const child = `${id}/agents/agent-0`;
      const nested = `${id}/agents/agent-1`;
      await f.cli.emit(id, dispatch(turnId));
      await vi.waitFor(async () => expect(await f.subscriptions()).toHaveLength(2));
      await f.cli.emit(
        id,
        { agent_id: 'agent-0', type: 'turn.started', turn: turn('c_1') },
        itemStarted(
          'c_1',
          tool('nested-dispatch', { name: 'Agent', agent_refs: [childRef('agent-1')] }),
          'agent-0',
        ),
      );
      await vi.waitFor(async () => expect(await f.subscriptions()).toHaveLength(3));
      expect((await f.subscriptions()).at(-1)).toEqual(['agent-1']);
      await f.cli.emit(id, { agent_id: 'agent-1', type: 'turn.started', turn: turn('n_1') });
      await f.cli.finish(id);
      expect(await f.completed(turnId)).toMatchObject({ status: 'completed' });
      const asked = await f.cli.question(id, false, { agent_id: 'agent-0', turn_id: 'c_1' });
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(f.questions[0]).toMatchObject({
        sessionId: child,
        turnId: 'c_1',
        requestId: asked.interaction_id,
      });
      const wake = await f.cli.wake(id);
      await f.started(id, wake.turnId);
      await f.cli.emit(
        id,
        itemStarted('c_1', live(message('ca', 'Child keeps running')), 'agent-0'),
        itemStarted('n_1', live(message('na', 'Nested keeps running')), 'agent-1'),
        { agent_id: 'agent-1', type: 'turn.ended', turn: endedTurn('n_1') },
      );
      await session.interrupt(id, wake.turnId);
      expect(await f.completed(wake.turnId)).toMatchObject({ status: 'interrupted' });
      expect(await f.posted(id, asked.interaction_id)).toEqual([]);
      session.answer(asked.interaction_id, { answers: { q_0: { answers: ['One'] } } });
      await vi.waitFor(async () =>
        expect(await f.posted(id, asked.interaction_id)).toHaveLength(1),
      );
      await f.cli.emit(id, itemEnded('c_1', message('ca', 'Child done'), 'agent-0'), {
        agent_id: 'agent-0',
        type: 'turn.ended',
        turn: endedTurn('c_1'),
      });
      await f.completed('c_1');
      expect(f.kinds('turn_completed')).toEqual(
        expect.arrayContaining([
          {
            type: 'turn_completed',
            sessionId: child,
            turnId: 'c_1',
            status: 'completed',
            error: null,
          },
          {
            type: 'turn_completed',
            sessionId: nested,
            turnId: 'n_1',
            status: 'completed',
            error: null,
          },
        ]),
      );
      const nestedEvents = f.events.filter(
        (event) =>
          (event.type === 'item' || event.type === 'item_delta') &&
          event.item.text.includes('Nested keeps running'),
      );
      expect(nestedEvents.length).toBeGreaterThan(0);
      expect(nestedEvents.every((event) => event.sessionId === nested)).toBe(true);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });
  });

  describe('steer', () => {
    it('steers one batch into a continuation turn and refuses stale or idle targets without another post', async () => {
      const { f, session, id, turnId } = await running();
      const batchId = randomUUID();
      const steering = {
        sessionId: id,
        expectedTurnId: turnId,
        batchId,
        text: 'append',
      };
      expect(await session.steer!(steering)).toEqual({ turnId: 't_2' });
      expect(await f.requests('/prompts')).toHaveLength(1);
      expect(await f.requests('/steer')).toHaveLength(1);
      expect((await f.requests('/steer'))[0]).toMatchObject({
        path: `/api/v1/sessions/${id}/steer`,
        body: {
          prompt_id: f.nativeId(batchId),
          content: [{ type: 'text', text: 'append' }],
        },
      });
      expect(f.kinds('turn_started')).toEqual([
        { type: 'turn_started', sessionId: id, turnId: 't_1' },
        { type: 'turn_started', sessionId: id, turnId: 't_2' },
      ]);
      await f.completed('t_1');
      expect(f.kinds('turn_completed')).toEqual([
        { type: 'turn_completed', sessionId: id, turnId: 't_1', status: 'completed', error: null },
      ]);
      for (const stale of ['other', 't_1'])
        await expect(
          session.steer!({ ...steering, batchId: randomUUID(), expectedTurnId: stale }),
        ).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      await expect(
        session.steer!({
          ...steering,
          sessionId: 'other-session',
          batchId: randomUUID(),
          expectedTurnId: 't_2',
        }),
      ).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      expect(await f.requests('/steer')).toHaveLength(1);
      await f.cli.finish(id);
      await f.completed('t_2');
      await expect(
        session.steer!({ ...steering, batchId: randomUUID(), expectedTurnId: 't_2' }),
      ).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      expect(await f.requests('/steer')).toHaveLength(1);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('completes a whole steered cycle when the continuation answers on its own', async () => {
      const f = await fixture();
      await f.cli.set({ holdTurn: true });
      const { session, id } = await f.created();
      const { turnId } = await session.submit(f.input('initial', id));
      await vi.waitFor(() =>
        expect(f.items()).toEqual([
          { type: 'agentMessage', status: 'completed', text: 'Reply: initial' },
        ]),
      );
      await f.cli.set({});
      const batchId = randomUUID();
      expect(
        await session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId,
          text: 'automatic continuation',
        }),
      ).toEqual({ turnId: 't_2' });
      await f.completed('t_1');
      await f.completed('t_2');
      expect(f.items().map((item) => item.text)).toEqual([
        'Reply: initial',
        'Reply: automatic continuation',
      ]);
      expect(f.items().every((item) => item.status === 'completed')).toBe(true);
      expect(f.kinds('turn_started')).toHaveLength(2);
      expect(f.kinds('turn_completed')).toHaveLength(2);
      expect(await f.requests('/prompts')).toHaveLength(1);
      expect(await f.requests(':abort')).toEqual([]);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it.each([
      ['the previous turn ends first', 'native order'],
      ['the continuation starts before the previous turn ends', 'continuation first'],
      ['the opener message precedes its turn', 'opener first'],
    ])('resolves with the consuming native turn when %s', async (_name, order) => {
      const { f, session, id, turnId } = await running({ holdSteer: true });
      const batchId = randomUUID();
      const steering = session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId,
        text: 'late batch',
      });
      await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(1));
      const opener = itemEnded('t_2', {
        type: 'user_message',
        item_id: f.nativeId(batchId),
        status: 'ended',
        outcome: 'completed',
        created_at: iso(),
        prompt_ids: [f.nativeId(batchId)],
        placement: 'opener',
        origin: { kind: 'user' },
        text: 'late batch',
        attachments: [],
        skills: [],
      });
      const start = { type: 'turn.started', turn: turn('t_2') };
      const end = {
        type: 'turn.ended',
        turn: endedTurn('t_1', 'completed', { continuation: 'turn' }),
      };
      const late = itemEnded('t_1', message('late', 'old late output'));
      const frames = {
        'native order': [end, start, opener],
        'continuation first': [start, opener, end],
        'opener first': [opener, start, end],
      }[order]!;
      await f.cli.emit(id, ...frames, late);
      expect(await steering).toEqual({ turnId: 't_2' });
      await f.completed('t_1');
      expect(f.kinds('turn_started')).toEqual([
        { type: 'turn_started', sessionId: id, turnId: 't_1' },
        { type: 'turn_started', sessionId: id, turnId: 't_2' },
      ]);
      expect(f.kinds('turn_completed')).toEqual([
        { type: 'turn_completed', sessionId: id, turnId: 't_1', status: 'completed', error: null },
      ]);
      expect(f.items().some((item) => item.text.includes('old late output'))).toBe(false);
      expect(await f.requests(':abort')).toEqual([]);
      await f.cli.emit(id, { type: 'turn.ended', turn: endedTurn('t_2') });
      expect(await f.completed('t_2')).toMatchObject({ status: 'completed' });
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('routes continuation output and questions to their own turn identities', async () => {
      const { f, session, id, turnId } = await running();
      await f.cli.emit(
        id,
        itemStarted(turnId, live(message('a1', 'Answer one'))),
        itemEnded(turnId, message('a1', 'Answer one')),
      );
      const second = await session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId: randomUUID(),
        text: 'phase two',
      });
      expect(second).toEqual({ turnId: 't_2' });
      await f.cli.emit(
        id,
        itemStarted('t_2', live(message('a2', 'Answer two'))),
        itemDelta('t_2', 'a2', ' continued'),
        itemEnded('t_1', message('old', 'old late output')),
      );
      const asked = await f.cli.question(id, true);
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(f.questions[0]).toMatchObject({
        sessionId: id,
        turnId: 't_2',
        requestId: asked.interaction_id,
        questions: [{ multiSelect: false }, { multiSelect: true }],
      });
      session.answer(asked.interaction_id, {
        answers: { q_0: { answers: ['One'] }, q_1: { answers: ['One', 'Two'] } },
      });
      await vi.waitFor(async () =>
        expect(await f.posted(id, asked.interaction_id)).toHaveLength(1),
      );
      expect((await f.posted(id, asked.interaction_id))[0]!.body).toEqual({
        kind: 'question',
        method: 'click',
        answers: {
          q_0: { kind: 'single', option_id: 'opt_0_0' },
          q_1: { kind: 'multi', option_ids: ['opt_1_0', 'opt_1_1'] },
        },
      });
      await f.cli.finish(id);
      await f.completed('t_2');
      expect(f.items()).toEqual(
        expect.arrayContaining([
          { type: 'agentMessage', status: 'completed', text: 'Answer one' },
          expect.objectContaining({ type: 'agentMessage', text: 'Answer two continued' }),
        ]),
      );
      expect(f.items().some((item) => item.text.includes('old late output'))).toBe(false);
      expect(
        f.events.every(
          (event) =>
            (event.type !== 'item' && event.type !== 'item_delta') ||
            ['t_1', 't_2'].includes(event.turnId!),
        ),
      ).toBe(true);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('reports a continuation failure on its own native turn', async () => {
      const { f, session, id, turnId } = await running();
      const batchId = randomUUID();
      expect(
        await session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId,
          text: 'continuation',
        }),
      ).toEqual({ turnId: 't_2' });
      await f.cli.emit(id, itemStarted('t_2', live(message('a2', 'Partial continuation'))));
      const error = 'Native model request failed: HTTP 502, request fixture-continuation';
      await f.cli.finish(id, 'failed', { error: { message: error } });
      expect(await f.completed('t_2')).toEqual({
        type: 'turn_completed',
        sessionId: id,
        turnId: 't_2',
        status: 'failed',
        error,
      });
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'failed', text: 'Partial continuation' },
      ]);
      expect(f.kinds('turn_completed')).toHaveLength(2);
      expect(await f.requests('/prompts')).toHaveLength(1);
      expect(await f.requests(':abort')).toEqual([]);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it.each(['invalidReceipt', 'loseBeforeAcceptance', 'dropAfterAdmission'] as const)(
      'keeps steering uncertain when confirmation is missing (%s)',
      async (failure) => {
        const { f, session, id, turnId } = await running(
          failure === 'dropAfterAdmission' ? { holdSteer: true } : {},
        );
        if (failure !== 'dropAfterAdmission')
          await f.cli.set({ manualOutput: true, holdTurn: true, [failure]: true });
        const batchId = randomUUID();
        const pending = session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId,
          text: 'uncertain',
        });
        void pending.catch(() => {});
        if (failure === 'dropAfterAdmission') {
          await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(1));
          await f.cli.drop();
        }
        await expect(pending).rejects.not.toBeInstanceOf(HarnessSubmissionRejected);
        await session.close();
        expect(f.handlers.exit).toHaveBeenCalledTimes(1);
        expect(f.kinds('turn_started')).toHaveLength(1);
        expect(
          (await f.requests('/steer')).filter(
            (record) => record.body?.prompt_id === f.nativeId(batchId),
          ),
        ).toHaveLength(1);
      },
    );

    it('rejects steer before posting when the steer is refused natively', async () => {
      const { f, session, id, turnId } = await running();
      await f.cli.set({
        manualOutput: true,
        holdTurn: true,
        rejectPrompt: true,
        rejectPromptCode: 40001,
      });
      await expect(
        session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId: randomUUID(),
          text: 'refused',
        }),
      ).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      expect(f.handlers.exit).not.toHaveBeenCalled();
      await f.cli.set({ manualOutput: true, holdTurn: true });
      expect(
        await session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId: randomUUID(),
          text: 'retry',
        }),
      ).toEqual({ turnId: 't_2' });
    });
  });

  describe('interrupt and close', () => {
    it('interrupts the active continuation using its native turn ID', async () => {
      const { f, session, id, turnId } = await running();
      const steering = await session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId: randomUUID(),
        text: 'continuation',
      });
      expect(steering).toEqual({ turnId: 't_2' });
      await f.cli.emit(id, itemStarted('t_2', live(message('a2', 'Partial continuation'))));
      // The finished turn and unknown IDs are not interruptible.
      await session.interrupt(id, 't_1');
      await session.interrupt('other-session', 't_2');
      expect(await f.requests(':cancel')).toEqual([]);
      await session.interrupt(id, 't_2');
      expect(await f.completed('t_2')).toMatchObject({ status: 'interrupted', error: null });
      expect(f.items()).toEqual([
        { type: 'agentMessage', status: 'interrupted', text: 'Partial continuation' },
      ]);
      expect(await f.requests(':cancel')).toHaveLength(1);
      expect((await f.requests(':cancel'))[0]).toMatchObject({
        path: `/api/v1/sessions/${id}:cancel`,
        body: {},
      });
      expect(await f.requests(':abort')).toEqual([]);
      await session.interrupt(id, 't_2');
      expect(await f.requests(':cancel')).toHaveLength(1);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('withdraws a steer the native side has not consumed before cancelling', async () => {
      const { f, session, id, turnId } = await running({ holdSteer: true, steerAbortable: true });
      const batchId = randomUUID();
      const pending = session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId,
        text: 'waiting',
      });
      void pending.catch(() => {});
      await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(1));
      await session.interrupt(id, turnId);
      await expect(pending).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      expect(await f.requests(`/${f.nativeId(batchId)}:abort`)).toHaveLength(1);
      expect(await f.requests(':cancel')).toHaveLength(1);
      expect(await f.completed(turnId)).toMatchObject({ status: 'interrupted' });
      expect(f.kinds('turn_started')).toHaveLength(1);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('lets a steer the native side cannot withdraw resolve with its continuation', async () => {
      const { f, session, id, turnId } = await running({
        holdSteer: true,
        steerBlocksCancel: true,
      });
      const batchId = randomUUID();
      const pending = session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId,
        text: 'waiting for a tool',
      });
      await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(1));
      await session.interrupt(id, turnId);
      expect(await f.requests(`/${f.nativeId(batchId)}:abort`)).toHaveLength(1);
      expect(await f.requests(':cancel')).toHaveLength(1);
      expect(f.kinds('turn_completed')).toEqual([]);
      await f.cli.set({ manualOutput: true, holdTurn: true });
      await f.cli.finish(id);
      expect(await pending).toEqual({ turnId: 't_2' });
      expect(await f.completed(turnId)).toMatchObject({ status: 'completed' });
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('cancels a pending batch but not the consumed continuation prompt when stopped', async () => {
      const { f, session, id, turnId } = await running();
      const active = randomUUID();
      await session.steer!({
        sessionId: id,
        expectedTurnId: turnId,
        batchId: active,
        text: 'active continuation',
      });
      await f.cli.set({
        manualOutput: true,
        holdTurn: true,
        holdSteer: true,
        steerAbortable: true,
      });
      const pendingBatch = randomUUID();
      const pending = session.steer!({
        sessionId: id,
        expectedTurnId: 't_2',
        batchId: pendingBatch,
        text: 'pending batch',
      });
      void pending.catch(() => {});
      await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(2));
      await session.close();
      await expect(pending).rejects.not.toBeInstanceOf(HarnessSubmissionRejected);
      expect((await f.requests(':abort')).map((record) => record.path)).toEqual([
        `/api/v1/sessions/${id}/prompts/${f.nativeId(pendingBatch)}:abort`,
      ]);
      expect(f.kinds('turn_started')).toHaveLength(2);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });
  });

  describe('native turns', () => {
    it('observes autonomous native turns, rejects competing input and lets them be steered or interrupted', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({
        manualOutput: true,
        holdTurn: true,
        holdSteer: true,
        steerAbortable: true,
      });
      const wake = await f.cli.wake(id);
      await f.started(id, wake.turnId);
      expect(await f.requests('/prompts')).toHaveLength(0);
      await f.cli.emit(id, itemStarted(wake.turnId, live(message('w1', 'Autonomous output'))));
      await expect(session.submit(f.input('competing', id))).rejects.toBeInstanceOf(
        HarnessSubmissionRejected,
      );
      expect(await f.requests('/prompts')).toHaveLength(0);
      await expect(
        session.steer!({
          sessionId: id,
          expectedTurnId: 'other',
          batchId: randomUUID(),
          text: 'wrong turn',
        }),
      ).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      const batchId = randomUUID();
      const steering = session.steer!({
        sessionId: id,
        expectedTurnId: wake.turnId,
        batchId,
        text: 'Steer native wake',
      });
      void steering.catch(() => {});
      await vi.waitFor(async () => expect(await f.requests('/steer')).toHaveLength(1));
      await session.interrupt(id, wake.turnId);
      await expect(steering).rejects.toBeInstanceOf(HarnessSubmissionRejected);
      expect(await f.completed(wake.turnId)).toMatchObject({ status: 'interrupted' });
      expect(f.items()).toContainEqual({
        type: 'agentMessage',
        status: 'interrupted',
        text: 'Autonomous output',
      });
      expect(await f.requests(`/${f.nativeId(batchId)}:abort`)).toHaveLength(1);
      expect(await f.requests(':cancel')).toHaveLength(1);
      const next = await f.cli.wake(id, 'Next native wake', false);
      await f.started(id, next.turnId);
      await f.cli.finish(id);
      expect(await f.completed(next.turnId)).toMatchObject({ status: 'completed' });
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('accepts new input after an autonomous native turn finishes', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      await f.cli.set({ manualOutput: true, holdTurn: true });
      const wake = await f.cli.wake(id, 'Untracked native wake', false);
      await f.started(id, wake.turnId);
      await session.interrupt(id, wake.turnId);
      await f.completed(wake.turnId);
      await f.cli.set({});
      const result = await session.submit(f.input('after wake', id));
      expect(result.turnId).not.toBe(wake.turnId);
      await f.completed(result.turnId);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });
  });

  describe('questions and approvals', () => {
    it('maps native single, multiple and free-form choices and completes the turn', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      const first = await session.submit(f.input('ask', id));
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(f.questions[0]).toMatchObject({
        sessionId: id,
        turnId: first.turnId,
        questions: [
          {
            id: 'q_0',
            header: 'Result',
            question: 'Which result?',
            isOther: true,
            isSecret: false,
            multiSelect: false,
            options: [
              { label: 'One', description: 'First' },
              { label: 'Two', description: 'Second' },
            ],
          },
        ],
      });
      const [asked] = f.questions;
      session.answer(asked!.requestId, { answers: { q_0: { answers: ['Two'] } } });
      await f.completed(first.turnId);
      expect((await f.posted(id, String(asked!.requestId)))[0]!.body).toEqual({
        kind: 'question',
        answers: { q_0: { kind: 'single', option_id: 'opt_0_1' } },
        method: 'click',
      });
      expect(() =>
        session.answer(asked!.requestId, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/已失效/);
      const many = await session.submit(f.input('ask-many', id));
      await vi.waitFor(() => expect(f.questions).toHaveLength(2));
      expect(f.questions[1]!.questions.map((question) => question.multiSelect)).toEqual([
        false,
        true,
      ]);
      session.answer(f.questions[1]!.requestId, {
        answers: { q_0: { answers: ['my own idea'] }, q_1: { answers: ['One', 'extra'] } },
      });
      await f.completed(many.turnId);
      expect((await f.posted(id, String(f.questions[1]!.requestId)))[0]!.body).toEqual({
        kind: 'question',
        method: 'click',
        answers: {
          q_0: { kind: 'other', text: 'my own idea' },
          q_1: { kind: 'multi_with_other', option_ids: ['opt_1_0'], other_text: 'extra' },
        },
      });
    });

    it('keeps a question pending when its answer is incomplete', async () => {
      const { f, session, id } = await running();
      const asked = await f.cli.question(id, true);
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(() =>
        session.answer(asked.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/尚未填写/);
      expect(() =>
        session.answer(asked.interaction_id, {
          answers: { q_0: { answers: ['One', 'Two'] }, q_1: { answers: ['One'] } },
        }),
      ).toThrow(/请选择一个答案/);
      expect(await f.posted(id, asked.interaction_id)).toEqual([]);
      session.answer(asked.interaction_id, {
        answers: { q_0: { answers: ['Two'] }, q_1: { answers: ['One'] } },
      });
      await vi.waitFor(async () =>
        expect(await f.posted(id, asked.interaction_id)).toHaveLength(1),
      );
    });

    it('dismisses open questions with the interrupt and stops accepting their answers', async () => {
      const f = await fixture();
      const { session, id } = await f.created();
      const run = await session.submit(f.input('ask', id));
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      const requestId = String(f.questions[0]!.requestId);
      await session.interrupt(id, run.turnId);
      expect(await f.completed(run.turnId)).toMatchObject({ status: 'interrupted' });
      const dismissals = await f.posted(id, requestId);
      expect(dismissals).toHaveLength(1);
      expect(dismissals[0]!.body).toEqual({ kind: 'question', dismissed: true });
      expect(() => session.answer(requestId, { answers: { q_0: { answers: ['One'] } } })).toThrow(
        /已失效/,
      );
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('dismisses a question or cancels an approval the user rejects', async () => {
      const { f, session, id } = await running();
      const question = await f.cli.question(id);
      const approval = await f.cli.approval(id);
      await vi.waitFor(() => expect(f.questions).toHaveLength(2));
      session.rejectQuestion(question.interaction_id);
      session.rejectQuestion(approval.interaction_id);
      session.rejectQuestion('unknown-request');
      await vi.waitFor(async () => {
        expect(await f.posted(id, question.interaction_id)).toHaveLength(1);
        expect(await f.posted(id, approval.interaction_id)).toHaveLength(1);
      });
      expect((await f.posted(id, question.interaction_id))[0]!.body).toEqual({
        kind: 'question',
        dismissed: true,
      });
      expect((await f.posted(id, approval.interaction_id))[0]!.body).toEqual({
        kind: 'approval',
        decision: 'cancelled',
      });
      expect(() =>
        session.answer(question.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/已失效/);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it.each([
      ['允许本次', 'approved'],
      ['拒绝', 'rejected'],
    ])('forwards native tool approval %s', async (label, decision) => {
      const { f, session, id, turnId } = await running();
      const asked = await f.cli.approval(id, {
        tool_name: 'Bash',
        action: 'Run fixture',
        display: { kind: 'command', command: 'echo fixture' },
      });
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(f.questions[0]).toMatchObject({
        sessionId: id,
        turnId,
        requestId: asked.interaction_id,
        questions: [
          {
            id: 'permission',
            header: '执行授权',
            question: expect.stringMatching(/^Bash\nRun fixture\n.*echo fixture/),
          },
        ],
      });
      expect(await f.posted(id, asked.interaction_id)).toEqual([]);
      session.answer(asked.interaction_id, { answers: { permission: { answers: [label] } } });
      await vi.waitFor(async () =>
        expect((await f.posted(id, asked.interaction_id))[0]?.body).toEqual({
          kind: 'approval',
          decision,
        }),
      );
      expect(() =>
        session.answer(asked.interaction_id, {
          answers: { permission: { answers: ['允许本次'] } },
        }),
      ).toThrow(/已失效/);
      expect(() =>
        session.answer('other', { answers: { permission: { answers: ['拒绝'] } } }),
      ).toThrow(/已失效/);
    });

    it('rejects an invalid permission answer without replying', async () => {
      const { f, session, id } = await running();
      const asked = await f.cli.approval(id);
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(() =>
        session.answer(asked.interaction_id, { answers: { permission: { answers: ['随便'] } } }),
      ).toThrow(/允许本次或拒绝/);
      expect(await f.posted(id, asked.interaction_id)).toEqual([]);
    });

    it.each([
      ['Option B', { decision: 'approved', selected_label: 'Option B' }],
      ['Reject', { decision: 'rejected', selected_label: 'Reject' }],
      ['Revise', { decision: 'rejected', selected_label: 'Revise' }],
      [
        'Cover edge cases too',
        { decision: 'rejected', selected_label: 'Revise', feedback: 'Cover edge cases too' },
      ],
    ])('answers a plan review with %s', async (label, expected) => {
      const f = await fixture();
      const { session, id } = await f.created();
      const run = await session.submit(f.input('plan', id));
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      expect(f.questions[0]).toMatchObject({
        sessionId: id,
        turnId: run.turnId,
        questions: [
          {
            id: 'approval',
            header: '计划确认',
            question: 'Fixture plan',
            isOther: true,
            multiSelect: false,
            options: ['Option A', 'Option B', 'Reject', 'Revise'].map((option) => ({
              label: option,
            })),
          },
        ],
      });
      const requestId = String(f.questions[0]!.requestId);
      session.answer(requestId, { answers: { approval: { answers: [label] } } });
      await vi.waitFor(async () =>
        expect((await f.posted(id, requestId))[0]?.body).toEqual({ kind: 'approval', ...expected }),
      );
      await f.completed(run.turnId);
    });

    it('offers a single approval for a plan without options and requires one answer', async () => {
      const { f, session, id } = await running();
      const asked = await f.cli.approval(id, {
        tool_name: 'ExitPlanMode',
        action: 'Review the plan',
        display: { kind: 'plan_review', plan: 'Only plan' },
      });
      const other = await f.cli.approval(id, {
        tool_name: 'ExitPlanMode',
        action: 'Review without display',
        display: { text: 'raw' },
      });
      await vi.waitFor(() => expect(f.questions).toHaveLength(2));
      expect(f.questions[0]!.questions[0]).toMatchObject({
        header: '计划确认',
        question: 'Only plan',
        options: [{ label: 'Approve' }, { label: 'Reject' }, { label: 'Revise' }],
      });
      expect(f.questions[1]!.questions[0]).toMatchObject({
        header: '计划确认',
        question: 'Review without display',
      });
      expect(() =>
        session.answer(asked.interaction_id, {
          answers: { approval: { answers: ['Approve', 'Reject'] } },
        }),
      ).toThrow(/一个答案/);
      session.answer(asked.interaction_id, { answers: { approval: { answers: ['Approve'] } } });
      await vi.waitFor(async () =>
        expect((await f.posted(id, asked.interaction_id))[0]?.body).toEqual({
          kind: 'approval',
          decision: 'approved',
          selected_label: 'Approve',
        }),
      );
      expect(await f.posted(id, other.interaction_id)).toEqual([]);
    });

    it('expires a native approval resolved elsewhere without sending a reply', async () => {
      const { f, session, id, turnId } = await running();
      const asked = await f.cli.approval(id, {
        tool_name: 'Bash',
        action: 'Run fixture',
        display: { kind: 'command', command: 'echo fixture' },
      });
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      await f.cli.emit(id, interactionFrame(asked, { status: 'ended', outcome: 'rejected' }));
      await vi.waitFor(() =>
        expect(f.events).toContainEqual({
          type: 'question_expired',
          sessionId: id,
          turnId,
          requestId: asked.interaction_id,
        }),
      );
      expect(() =>
        session.answer(asked.interaction_id, {
          answers: { permission: { answers: ['允许本次'] } },
        }),
      ).toThrow(/已失效/);
      expect(await f.posted(id, asked.interaction_id)).toEqual([]);
    });

    it('does not ask again for an interaction the server sends again', async () => {
      const { f, session, id } = await running();
      const asked = await f.cli.question(id);
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      await f.cli.emit(id, interactionFrame(asked));
      await f.sync(id);
      expect(f.questions).toHaveLength(1);
      session.answer(asked.interaction_id, { answers: { q_0: { answers: ['One'] } } });
      await vi.waitFor(async () =>
        expect(await f.posted(id, asked.interaction_id)).toHaveLength(1),
      );
      await f.cli.emit(id, interactionFrame(asked));
      await f.sync(id);
      expect(f.questions).toHaveLength(1);
      expect(await f.posted(id, asked.interaction_id)).toHaveLength(1);
    });

    it('ignores a native refusal that says the interaction already ended', async () => {
      const { f, session, id } = await running();
      await f.cli.emit(id, {
        type: 'interaction',
        interaction_id: 'question_ghost',
        status: 'pending',
        tool_call_id: 'call_ghost',
        kind: 'question',
        request: {
          questions: [{ id: 'q_0', question: 'Ghost?', options: [{ id: 'o_0', label: 'A' }] }],
        },
      });
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      session.answer('question_ghost', { answers: { q_0: { answers: ['A'] } } });
      await vi.waitFor(async () => expect(await f.posted(id, 'question_ghost')).toHaveLength(1));
      await f.sync(id);
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it.each([
      ['question', 'question', { kind: 'question', dismissed: true }],
      ['approval', 'approval', { kind: 'approval', decision: 'cancelled' }],
    ] as const)(
      'dismisses a native %s that belongs to no running turn',
      async (_name, kind, body) => {
        const f = await fixture();
        const { id } = await f.created();
        const asked = kind === 'question' ? await f.cli.question(id) : await f.cli.approval(id);
        await vi.waitFor(async () =>
          expect(await f.posted(id, asked.interaction_id)).toHaveLength(1),
        );
        expect((await f.posted(id, asked.interaction_id))[0]!.body).toEqual(body);
        expect(f.questions).toEqual([]);
        expect(f.handlers.exit).not.toHaveBeenCalled();
      },
    );

    it('expires cached interactions on handoff and keeps fresh questions answerable', async () => {
      const { f, session, id, turnId } = await running();
      const old = await f.cli.question(id);
      const plan = await f.cli.approval(id, planRequest());
      await vi.waitFor(() => expect(f.questions).toHaveLength(2));
      expect(f.questions[1]!.requestId).toBe(plan.interaction_id);
      expect(
        await session.steer!({
          sessionId: id,
          expectedTurnId: turnId,
          batchId: randomUUID(),
          text: 'phase two',
        }),
      ).toEqual({ turnId: 't_2' });
      const expired = () => f.kinds('question_expired');
      await vi.waitFor(() =>
        expect(expired()).toEqual([
          { type: 'question_expired', sessionId: id, turnId, requestId: old.interaction_id },
          { type: 'question_expired', sessionId: id, turnId, requestId: plan.interaction_id },
        ]),
      );
      expect(() =>
        session.answer(old.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/已失效/);
      expect(() =>
        session.answer(plan.interaction_id, { answers: { approval: { answers: ['Reject'] } } }),
      ).toThrow(/已失效/);
      await f.cli.emit(id, interactionFrame(old), interactionFrame(plan));
      const fresh = await f.cli.question(id);
      await vi.waitFor(() => expect(f.questions).toHaveLength(3));
      expect(f.questions[2]).toMatchObject({
        sessionId: id,
        turnId: 't_2',
        requestId: fresh.interaction_id,
      });
      session.answer(fresh.interaction_id, { answers: { q_0: { answers: ['Two'] } } });
      await vi.waitFor(async () =>
        expect(await f.posted(id, fresh.interaction_id)).toHaveLength(1),
      );
      expect(expired()).toHaveLength(2);
      expect(await f.posted(id, old.interaction_id)).toEqual([]);
      expect(await f.posted(id, plan.interaction_id)).toEqual([]);
      await f.cli.finish(id);
      expect(await f.completed('t_2')).toMatchObject({ status: 'completed' });
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });

    it('expires an agent’s older interactions when a new turn of that agent starts', async () => {
      const { f, session, id, turnId } = await running();
      const old = await f.cli.question(id);
      await vi.waitFor(() => expect(f.questions).toHaveLength(1));
      await f.cli.emit(id, { type: 'turn.started', turn: turn('t_2') });
      await vi.waitFor(() =>
        expect(f.kinds('question_expired')).toEqual([
          { type: 'question_expired', sessionId: id, turnId, requestId: old.interaction_id },
        ]),
      );
      expect(() =>
        session.answer(old.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/已失效/);
      expect(await f.posted(id, old.interaction_id)).toEqual([]);
    });

    it('expires externally ended forms and dismisses open ones on close without expiry callbacks', async () => {
      const { f, session, id, turnId } = await running();
      const externalQuestion = await f.cli.question(id);
      const externalPlan = await f.cli.approval(id, planRequest());
      await vi.waitFor(() => expect(f.questions).toHaveLength(2));
      await f.cli.emit(
        id,
        interactionFrame(externalQuestion, { status: 'ended', outcome: 'answered' }),
        interactionFrame(externalPlan, { status: 'ended', outcome: 'approved' }),
      );
      const expired = () => f.kinds('question_expired');
      await vi.waitFor(() =>
        expect(expired()).toEqual([
          {
            type: 'question_expired',
            sessionId: id,
            turnId,
            requestId: externalQuestion.interaction_id,
          },
          {
            type: 'question_expired',
            sessionId: id,
            turnId,
            requestId: externalPlan.interaction_id,
          },
        ]),
      );
      expect(() =>
        session.answer(externalQuestion.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow(/已失效/);
      const closeQuestion = await f.cli.question(id);
      const closePlan = await f.cli.approval(id, planRequest());
      await vi.waitFor(() => expect(f.questions).toHaveLength(4));
      await session.close();
      expect(expired()).toHaveLength(2);
      expect((await f.posted(id, closeQuestion.interaction_id))[0]!.body).toEqual({
        kind: 'question',
        dismissed: true,
      });
      expect((await f.posted(id, closePlan.interaction_id))[0]!.body).toEqual({
        kind: 'approval',
        decision: 'cancelled',
      });
      expect(await f.posted(id, externalQuestion.interaction_id)).toEqual([]);
      expect(await f.posted(id, externalPlan.interaction_id)).toEqual([]);
      expect(() =>
        session.answer(closeQuestion.interaction_id, { answers: { q_0: { answers: ['One'] } } }),
      ).toThrow();
      expect(f.handlers.exit).not.toHaveBeenCalled();
    });
  });
});

async function workspaceId(f: Awaited<ReturnType<typeof fixture>>) {
  const stored = JSON.parse(await readFile(join(f.cli.home, 'workspaces.json'), 'utf8')) as {
    id: string;
  }[];
  return stored[0]!.id;
}
