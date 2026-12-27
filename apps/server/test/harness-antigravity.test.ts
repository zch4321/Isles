import { ConfigManager } from '@isles/config';
import type { Agent } from '@isles/contracts';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { AcpAdapter } from '../src/harness/acp/adapter.js';
import { AntigravityEnvironment } from '../src/harness/antigravity/environment.js';
import { findAntigravityExecutable } from '../src/harness/antigravity/executable.js';
import {
  HarnessSubmissionRejected,
  type HarnessEvent,
  type HarnessHandlers,
  type HarnessQuestion,
} from '../src/harness/types.js';
import { AgentWorkspace } from '../src/runtime/workspace.js';
import type { AgentRecord } from '../src/storage/store.js';
import { antigravityFixture } from './antigravity-fixture.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

async function fixture(agentSettings: Partial<AgentRecord> = {}, home?: string) {
  const root = await mkdtemp(join(tmpdir(), 'isles-antigravity-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = await antigravityFixture(root);
  const config = new ConfigManager({
    configFilePath: join(root, 'config.toml'),
    homeDir: root,
    environment: {
      ISLES_ANTIGRAVITY_BIN: cli.binary,
      ...(home ? { ISLES_ANTIGRAVITY_HOME: home } : {}),
    },
  });
  const workspace = new AgentWorkspace(config);
  // The fixture root stands in for the user's home, so ~/.gemini is the native default.
  const environment = new AntigravityEnvironment(config, workspace, root);
  const adapter = new AcpAdapter(environment);
  const agent: AgentRecord = {
    id: randomUUID(),
    channelId: randomUUID(),
    name: 'Antigravity fixture',
    harness: 'antigravity',
    model: 'gemini-4-neon',
    reasoningEffort: 'low',
    workspace: join(root, 'workspace'),
    workspacePaths: [],
    nativeHome: environment.home,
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
  const output: HarnessHandlers = {
    connected: vi.fn(),
    event: (event) => events.push(event),
    question: (question) => questions.push(question),
    exit: vi.fn(),
  };
  const connect = async () => {
    const session = await adapter.connect(agent, 'http://127.0.0.1:4310', output);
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
  const frames = async (method: string) =>
    (await cli.records()).filter((frame) => frame.method === method);
  const completed = (turnId: string) =>
    vi.waitFor(() => {
      const event = events.find(
        (value) => value.type === 'turn_completed' && value.turnId === turnId,
      );
      if (!event) throw new Error('turn still running');
      return event;
    });
  const text = (turnId: string) =>
    events
      .filter(
        (event) =>
          (event.type === 'item' || event.type === 'item_delta') &&
          event.turnId === turnId &&
          event.item.type === 'agentMessage',
      )
      .map((event) => (event.type === 'item' || event.type === 'item_delta' ? event.item.text : ''))
      .join('');
  return {
    root,
    cli,
    environment,
    adapter,
    agent,
    events,
    questions,
    connect,
    created,
    input,
    frames,
    completed,
    text,
  };
}

describe('Antigravity CLI discovery and launch', () => {
  it('accepts the bare version agy prints and rejects other programs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'isles-agy-bin-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const binary = join(root, 'agy');
    await writeFile(binary, '#!/bin/sh\n', { mode: 0o755 });
    await expect(
      findAntigravityExecutable({ binary }, async () => '1.6.4\n'),
    ).resolves.toMatchObject({ path: binary, version: '1.6.4' });
    await expect(findAntigravityExecutable({ binary }, async () => 'kimi 2.9.0')).rejects.toThrow(
      'Antigravity CLI',
    );
  });

  it('starts one ACP server per Agent with HTTP MCP workers and full access only when granted', async () => {
    const ordinary = await fixture();
    await ordinary.created();
    const full = await fixture({ dangerFullAccess: true });
    await full.created();
    const home = join(tmpdir(), 'isles-custom-gemini');
    const custom = await fixture({}, home);
    await custom.created();
    const launch = async (f: Awaited<ReturnType<typeof fixture>>) =>
      (await f.cli.records()).find((frame) => frame.type === 'launch')!.args;
    expect(await launch(ordinary)).toEqual(['acp', '--process-per-session']);
    expect(await launch(full)).toEqual([
      'acp',
      '--process-per-session',
      '--dangerously-skip-permissions',
    ]);
    expect(await launch(custom)).toEqual(['acp', '--process-per-session', '--gemini-dir', home]);
  });
});

describe('Antigravity sessions', () => {
  it('creates the session with Isles MCP, then applies auto mode, model and thinking', async () => {
    const f = await fixture({ workspacePaths: [] });
    const { id } = await f.created();
    const [created] = await f.frames('session/new');
    expect(created).toMatchObject({
      params: {
        cwd: f.agent.workspace,
        mcpServers: [
          {
            type: 'http',
            name: 'isles',
            url: `http://127.0.0.1:4310/mcp/${f.agent.id}`,
            headers: [
              { name: 'Authorization', value: expect.stringMatching(/^Bearer [0-9a-f]+$/) },
            ],
          },
        ],
      },
    });
    expect((await f.frames('session/set_config_option')).map((frame) => frame.params)).toEqual([
      { sessionId: id, configId: 'mode', value: 'auto' },
      { sessionId: id, configId: 'thought_level', value: 'low' },
    ]);
  });

  it('resumes the same session and reapplies the mode and thinking agy resets', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    await session.close();
    const resumed = await f.connect();
    expect(await resumed.resumeSession(id)).toBe(id);
    const resumes = await f.frames('session/resume');
    expect(resumes).toMatchObject([{ params: { sessionId: id, cwd: f.agent.workspace } }]);
    expect(
      (await f.frames('session/set_config_option')).slice(2).map((frame) => frame.params),
    ).toEqual([
      { sessionId: id, configId: 'mode', value: 'auto' },
      { sessionId: id, configId: 'thought_level', value: 'low' },
    ]);
    const input = f.input('hello', id);
    expect(await resumed.submit(input)).toEqual({ turnId: input.runId });
    await f.completed(input.runId);
    expect(f.text(input.runId)).toBe('Reply: hello');
  });

  it('reports a session agy cannot read instead of creating a replacement', async () => {
    const f = await fixture();
    const session = await f.connect();
    await expect(session.resumeSession(randomUUID())).rejects.toThrow(
      'Antigravity 无法恢复原 session：Failed to read session',
    );
    expect(await f.frames('session/new')).toEqual([]);
  });
});

describe('Antigravity turns', () => {
  it('continues a steered turn as the steer turn', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const input = f.input('hold', id);
    await session.submit(input);
    const batchId = randomUUID();
    await expect(
      session.steer!({ sessionId: id, expectedTurnId: input.runId, batchId, text: 'add ZEBRA' }),
    ).resolves.toEqual({ turnId: batchId });
    expect(await f.completed(input.runId)).toMatchObject({ status: 'completed', error: null });
    expect(await f.completed(batchId)).toMatchObject({ status: 'completed', error: null });
    expect(f.text(batchId)).toBe('Continued: add ZEBRA');
    const order = f.events
      .filter((event) => event.type === 'turn_started' || event.type === 'turn_completed')
      .map((event) => `${event.type}:${event.turnId === input.runId ? 'steered' : 'steer'}`);
    expect(order).toEqual([
      'turn_started:steered',
      'turn_completed:steered',
      'turn_started:steer',
      'turn_completed:steer',
    ]);
    // The held command finishes inside the continuation.
    expect(
      f.events.some(
        (event) =>
          event.type === 'item' &&
          event.turnId === batchId &&
          event.item.type === 'commandExecution' &&
          event.item.status === 'completed',
      ),
    ).toBe(true);
  });

  it('keeps the running turn when a steer is refused', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const input = f.input('hold', id);
    await session.submit(input);
    const steer = (expectedTurnId: string) =>
      session.steer!({ sessionId: id, expectedTurnId, batchId: randomUUID(), text: 'more' });
    await expect(steer(randomUUID())).rejects.toBeInstanceOf(HarnessSubmissionRejected);
    await f.cli.set({ refuseSteer: true });
    await expect(steer(input.runId)).rejects.toThrow('waiting for a permission or question');
    await f.cli.set({ releaseHeld: true });
    expect(await f.completed(input.runId)).toMatchObject({ status: 'completed' });
    expect(f.text(input.runId)).toBe('Released');
  });

  it('refuses a steer while the turn waits for an answer without sending it', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const input = f.input('command', id);
    await session.submit(input);
    await vi.waitFor(() => expect(f.questions).toHaveLength(1));
    await expect(
      session.steer!({
        sessionId: id,
        expectedTurnId: input.runId,
        batchId: randomUUID(),
        text: 'x',
      }),
    ).rejects.toThrow('Antigravity 正在等待回答');
    expect(await f.frames('session/prompt')).toHaveLength(1);
    session.answer(f.questions[0]!.requestId, {
      answers: { permission: { answers: ['允许本次'] } },
    });
    expect(await f.completed(input.runId)).toMatchObject({ status: 'completed' });
    expect(f.text(input.runId)).toBe('Ran it');
    const [permission] = (await f.cli.records()).filter(
      (frame) => frame.result && (frame.result as { outcome?: unknown }).outcome,
    );
    expect(permission).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
  });

  it('approves Isles MCP calls once each and asks for other MCP servers', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const isles = f.input('mcp', id);
    await session.submit(isles);
    expect(await f.completed(isles.runId)).toMatchObject({ status: 'completed' });
    expect(f.text(isles.runId)).toBe('Sent');
    expect(f.questions).toEqual([]);
    const responses = (await f.cli.records()).filter(
      (frame) => frame.result && (frame.result as { outcome?: unknown }).outcome,
    );
    expect(responses).toMatchObject([
      { result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
    ]);

    const other = f.input('mcp-other', id);
    await session.submit(other);
    await vi.waitFor(() => expect(f.questions).toHaveLength(1));
    expect(f.questions[0]!.questions[0]).toMatchObject({
      id: 'permission',
      question: expect.stringContaining('"ServerName":"linter"'),
    });
    session.answer(f.questions[0]!.requestId, { answers: { permission: { answers: ['拒绝'] } } });
    expect(await f.completed(other.runId)).toMatchObject({ status: 'completed' });
    expect(f.text(other.runId)).toBe('Denied');
  });

  it('marks a steer that has not taken over as uncertain when the connection closes', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    await f.cli.set({ holdSteer: true });
    const input = f.input('hold', id);
    await session.submit(input);
    const batchId = randomUUID();
    const steered = await session.steer!({
      sessionId: id,
      expectedTurnId: input.runId,
      batchId,
      text: 'more',
    });
    expect(steered).toEqual({ turnId: batchId });
    await session.interrupt(id, batchId);
    expect(await f.completed(batchId)).toMatchObject({ status: 'interrupted' });
  });

  it('cancels a running turn as interrupted', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const input = f.input('hold', id);
    await session.submit(input);
    await session.interrupt(id, input.runId);
    expect(await f.completed(input.runId)).toMatchObject({ status: 'interrupted' });
    expect(await f.frames('session/cancel')).toMatchObject([{ params: { sessionId: id } }]);
  });
});

describe('Antigravity questions', () => {
  it('asks with option titles and returns option values or free text', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const first = f.input('ask', id);
    await session.submit(first);
    await vi.waitFor(() => expect(f.questions).toHaveLength(1));
    expect(f.questions[0]!.questions).toEqual([
      {
        id: 'q1',
        header: '',
        question: 'Please choose between Alpha and Beta.',
        isOther: true,
        isSecret: false,
        multiSelect: false,
        options: [
          { label: 'Alpha', description: '' },
          { label: 'Beta', description: '' },
        ],
      },
    ]);
    session.answer(f.questions[0]!.requestId, { answers: { q1: { answers: ['Beta'] } } });
    await f.completed(first.runId);
    expect(f.text(first.runId)).toBe('Answer: {"action":"accept","content":{"q1":"2"}}');

    const typed = f.input('ask', id);
    await session.submit(typed);
    await vi.waitFor(() => expect(f.questions).toHaveLength(2));
    session.answer(f.questions[1]!.requestId, { answers: { q1: { answers: ['Gamma'] } } });
    await f.completed(typed.runId);
    expect(f.text(typed.runId)).toBe(
      'Answer: {"action":"accept","content":{"q1":"","q1_other":"Gamma"}}',
    );
  });

  it('maps several questions and multi-select answers', async () => {
    const f = await fixture();
    const { session, id } = await f.created();
    const input = f.input('ask-many', id);
    await session.submit(input);
    await vi.waitFor(() => expect(f.questions).toHaveLength(1));
    expect(
      f.questions[0]!.questions.map(({ id, question, multiSelect, isOther, options }) => ({
        id,
        question,
        multiSelect,
        isOther,
        labels: options?.map((option) => option.label),
      })),
    ).toEqual([
      {
        id: 'q1',
        question: 'Please choose between Alpha and Beta.',
        multiSelect: false,
        isOther: true,
        labels: ['Alpha', 'Beta'],
      },
      {
        id: 'q2',
        question: 'Choose colors:',
        multiSelect: true,
        isOther: true,
        labels: ['Red', 'Green', 'Blue'],
      },
    ]);
    session.answer(f.questions[0]!.requestId, {
      answers: { q1: { answers: ['Alpha'] }, q2: { answers: ['Red', 'Blue', 'Teal'] } },
    });
    await f.completed(input.runId);
    expect(f.text(input.runId)).toBe(
      'Answer: {"action":"accept","content":{"q1":"1","q2":["1","3"],"q2_other":"Teal"}}',
    );
  });
});

describe('Antigravity catalog', () => {
  it('reads per-model thinking levels and reuses one saved catalog session', async () => {
    const f = await fixture();
    expect(await f.adapter.catalog.status()).toMatchObject({
      available: true,
      authenticated: true,
      version: '1.6.4',
      error: null,
    });
    expect(
      (await f.adapter.catalog.models()).map((model) => ({
        id: model.id,
        isDefault: model.isDefault,
        efforts: model.supportedReasoningEfforts,
        effort: model.defaultReasoningEffort,
      })),
    ).toEqual([
      {
        id: 'gemini-4-neon',
        isDefault: true,
        efforts: ['low', 'medium', 'high', 'xhigh'],
        effort: 'high',
      },
      {
        id: 'gemini-4-carbon',
        isDefault: false,
        efforts: ['low', 'medium', 'high'],
        effort: 'high',
      },
      { id: 'gemini-pro-orchestrator', isDefault: false, efforts: ['default'], effort: 'default' },
    ]);
    const saved = (
      await readFile(join(f.root, 'data', 'acp-catalog', 'antigravity.session'), 'utf8')
    ).trim();
    f.adapter.invalidate();
    await f.adapter.catalog.models();
    expect(await f.frames('session/new')).toHaveLength(1);
    expect(await f.frames('session/resume')).toMatchObject([{ params: { sessionId: saved } }]);
    expect(await f.frames('session/close')).toHaveLength(2);
    expect(await f.frames('session/prompt')).toEqual([]);
  });

  it('leaves OAuth files to agy during catalog discovery and agent startup', async () => {
    const f = await fixture();
    const { home, redactor } = f.environment;
    await mkdir(join(home, 'config'), { recursive: true });
    await writeFile(join(home, 'config', 'mcp_config.json'), '');
    await writeFile(join(home, '.env'), 'GEMINI_API_KEY=fixture-api-secret');
    expect(await f.adapter.catalog.status()).toMatchObject({ available: true, error: null });
    await f.created();
    const paths = vi.mocked(readFile).mock.calls.map(([path]) => path);
    expect(paths).toContain(join(home, '.env'));
    expect(paths).not.toContain(join(home, 'jetski-standalone-oauth-token'));
    expect(paths).not.toContain(join(home, 'oauth_creds.json'));
    expect(redactor.text('fixture-api-secret ya29.native-access-token-value')).toBe(
      '[redacted] [redacted]',
    );
  });

  it('replaces a missing catalog session and reports a missing login', async () => {
    const f = await fixture();
    await f.adapter.catalog.models();
    await rm(join(f.root, 'agy-sessions'), { recursive: true });
    f.adapter.invalidate();
    expect(await f.adapter.catalog.models()).toHaveLength(3);
    expect(await f.frames('session/new')).toHaveLength(2);
    await f.cli.set({ unauthenticated: true });
    f.adapter.invalidate();
    expect(await f.adapter.catalog.status()).toMatchObject({
      available: true,
      authenticated: false,
      error: '本机 Antigravity 尚未登录，请先在原生 CLI 完成登录。',
    });
    expect(await f.adapter.catalog.models()).toEqual([]);
  });
});

describe('Antigravity through the Isles runtime', () => {
  it('records a steer during a run as a separate continuation run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'isles-antigravity-app-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const cli = await antigravityFixture(root);
    const config = new ConfigManager({
      configFilePath: join(root, 'config.toml'),
      homeDir: root,
      environment: { ISLES_ANTIGRAVITY_HOME: cli.home },
    });
    await config.configureCliBinary('antigravity', cli.binary);
    const app = await buildApp({ config, runtimeUrl: 'http://127.0.0.1:4310' });
    cleanups.push(() => app.close());
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        harness: 'antigravity',
        name: 'Antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'low',
        steerEnabled: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const agent = created.json() as Agent;
    await vi.waitFor(
      () => expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
      { timeout: 5_000 },
    );
    const send = (body: string) =>
      app.inject({
        method: 'POST',
        url: `/api/channels/${agent.channelId}/messages`,
        payload: { body, clientId: randomUUID() },
      });
    await send('hold');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
        { status: 'active' },
      ]),
    );
    await send('add ZEBRA');
    await vi.waitFor(() => {
      const runs = app.isles.store.views.agentDetail(agent.id).runs;
      expect(runs).toHaveLength(2);
      expect(runs.every((run) => run.status === 'completed')).toBe(true);
    });
    const runs = app.isles.store.views.agentDetail(agent.id).runs;
    const continuation = runs.find((run) => run.turnId !== run.id)!;
    expect(continuation.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'agentMessage',
          text: expect.stringContaining('add ZEBRA'),
        }),
      ]),
    );
    expect(
      app.isles.store.messages
        .list(agent.channelId)
        .every((message) =>
          (message.deliveries ?? []).every((delivery) => delivery.status !== 'pending'),
        ),
    ).toBe(true);
  });
});
