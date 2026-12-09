import { ConfigManager } from '@isles/config';
import type { Agent } from '@isles/contracts';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { kimiWebFixture } from './kimi-web-fixture.js';

const iso = () => new Date().toISOString();
const message = (id: string, text: string) => ({
  type: 'assistant_message',
  item_id: id,
  step_index: 1,
  status: 'ended',
  outcome: 'completed',
  created_at: iso(),
  text,
});
const itemStarted = (turnId: string, item: Record<string, unknown>) => ({
  type: 'item.started',
  turn_id: turnId,
  item,
});
const itemEnded = (turnId: string, item: Record<string, unknown>) => ({
  type: 'item.ended',
  turn_id: turnId,
  item,
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'isles-kimi-app-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = await kimiWebFixture(root);
  const config = new ConfigManager({
    configFilePath: join(root, 'config.toml'),
    homeDir: root,
    environment: { ISLES_KIMI_HOME: cli.home },
  });
  await config.configureCliBinary('kimi', cli.binary);
  const app = await buildApp({ config, runtimeUrl: 'http://127.0.0.1:4310' });
  cleanups.push(() => app.close());
  const create = async (payload: Record<string, unknown> = {}) => {
    const result = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        harness: 'kimi',
        name: 'Kimi',
        model: 'kimi-code/k3',
        reasoningEffort: 'high',
        ...payload,
      },
    });
    expect(result.statusCode).toBe(201);
    const agent = result.json() as Agent;
    await vi.waitFor(
      () => expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
      {
        timeout: 5_000,
      },
    );
    return agent;
  };
  const send = (agent: Agent, body: string) =>
    app.inject({
      method: 'POST',
      url: `/api/channels/${agent.channelId}/messages`,
      payload: { body, clientId: randomUUID() },
    });
  const frames = async (tail: string, method = 'POST') =>
    (await cli.records()).filter(
      (frame) => frame.type === 'http' && frame.method === method && frame.path?.endsWith(tail),
    );
  return { root, cli, config, app, create, send, frames };
}

describe('Kimi Code application integration', () => {
  it('registers Kimi with steer and keeps its path and catalog independent', async () => {
    const { app, config, cli, root } = await fixture();
    const harnesses = (await app.inject('/api/harnesses')).json().harnesses as {
      id: string;
      configuration: string | null;
      capabilities: Record<string, boolean>;
    }[];
    expect(harnesses.map((harness) => harness.id)).toEqual([
      'codex',
      'claude',
      'kimi',
      'opencode',
      'dsh',
      'antigravity',
    ]);
    expect(harnesses[2]).toMatchObject({
      configuration: 'cli-path',
      capabilities: { steer: true, sessionResume: true, mcp: true, userQuestions: true },
    });
    expect((await app.inject('/api/harnesses/kimi/status')).json()).toMatchObject({
      available: true,
      authenticated: true,
      version: '2.9.0',
      binaryPath: cli.binary,
    });
    expect(
      (await app.inject('/api/harnesses/kimi/models'))
        .json()
        .models.map((model: { model: string }) => model.model),
    ).toEqual(['kimi-code/k3', 'kimi-code/fast']);
    const missing = join(root, 'missing-kimi');
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/harnesses/kimi/config',
          payload: { binaryPath: missing },
        })
      ).json(),
    ).toMatchObject({ binaryPath: missing, configFilePath: config.current.configFilePath });
    expect((await app.inject('/api/harnesses/kimi/status')).json()).toMatchObject({
      available: false,
      error: expect.stringContaining(missing),
    });
    expect(parse(await readFile(config.current.configFilePath, 'utf8'))).toMatchObject({
      kimi: { binary_path: missing },
    });
    await app.inject({
      method: 'PUT',
      url: '/api/harnesses/kimi/config',
      payload: { binaryPath: cli.binary },
    });
    const steered = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: {
        harness: 'kimi',
        name: 'Steer',
        model: 'kimi-code/k3',
        reasoningEffort: 'high',
        steerEnabled: true,
      },
    });
    expect(steered.statusCode).toBe(201);
    const enabled = steered.json() as Agent;
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(enabled.id).onlineStatus).toBe('idle'),
    );
    expect(enabled.steerEnabled).toBe(true);
  });

  it('creates a Kimi Agent, completes a private run and resumes the same session after stop', async () => {
    const { app, create, send, frames } = await fixture();
    const agent = await create();
    const binding = app.isles.store.agents.public(agent.id).threadId;
    expect(binding).toMatch(/^session_/);
    expect(app.isles.store.views.agentDetail(agent.id).runs).toEqual([]);
    expect(await frames('/prompts')).toEqual([]);
    await send(agent, 'hello');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
        { status: 'completed' },
      ]),
    );
    const [run] = app.isles.store.views.agentDetail(agent.id).runs;
    expect(run).toMatchObject({ threadId: binding, turnId: 't_1' });
    expect(run!.items).toMatchObject([
      { type: 'agentMessage', status: 'completed', text: expect.stringContaining('Reply: ') },
    ]);
    expect(app.isles.store.messages.list(agent.channelId)[0]!.deliveries[0]!.status).toBe('seen');
    await app.inject({ method: 'POST', url: `/api/agents/${agent.id}/stop`, payload: {} });
    await app.inject({ method: 'POST', url: `/api/agents/${agent.id}/resume`, payload: {} });
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
    );
    expect(app.isles.store.agents.public(agent.id).threadId).toBe(binding);
    // Resume reads and binds the stored session; it creates neither workspace nor session.
    expect(await frames('/api/v1/sessions')).toHaveLength(1);
    expect(await frames('/api/v1/workspaces')).toHaveLength(1);
    expect(await frames(`/sessions/${binding}`, 'GET')).toHaveLength(3);
    expect(app.isles.store.views.agentDetail(agent.id).runs).toHaveLength(1);
  });

  it('queues busy input for the next Kimi turn in the same session', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create();
    await cli.set({ holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('busy'),
    );
    await send(agent, 'pending');
    expect(app.isles.store.messages.list(agent.channelId).at(-1)!.deliveries[0]!.status).toBe(
      'pending',
    );
    await vi.waitFor(async () => expect(await frames('/prompts')).toHaveLength(1));
    await cli.set({ holdTurn: true, releaseHeld: true });
    await vi.waitFor(() =>
      expect(
        app.isles.store.views
          .agentDetail(agent.id)
          .runs.filter((run) => run.status === 'completed'),
      ).toHaveLength(2),
    );
    expect(
      new Set(app.isles.store.views.agentDetail(agent.id).runs.map((run) => run.threadId)).size,
    ).toBe(1);
    expect(await frames('/steer')).toEqual([]);
  });

  it('keeps the service alive and the delivery uncertain when native acceptance is lost', async () => {
    const { app, cli, create, send } = await fixture();
    const agent = await create();
    await cli.set({ loseBeforeAcceptance: true });
    await send(agent, 'invalid response');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
        { status: 'unknown' },
      ]),
    );
    expect(app.isles.store.agents.public(agent.id).health).toBe('error');
    expect(app.isles.store.messages.list(agent.channelId)[0]!.deliveries[0]!.status).toBe(
      'unknown',
    );
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('records a definite native refusal as a failed run with a rejected delivery', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create();
    await cli.set({ rejectPrompt: true, rejectPromptCode: 40931 });
    await send(agent, 'refused');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
        { status: 'failed' },
      ]),
    );
    expect(app.isles.store.messages.list(agent.channelId)[0]!.deliveries[0]!.status).toBe(
      'rejected',
    );
    expect(app.isles.store.agents.public(agent.id).health).toBe('error');
    expect(await frames('/prompts')).toHaveLength(1);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('opens a new native run for a steered message and finishes it separately', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create({ steerEnabled: true });
    await cli.set({ holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('busy'),
    );
    await send(agent, 'append');
    await vi.waitFor(async () => expect(await frames('/steer')).toHaveLength(1));
    await vi.waitFor(() =>
      expect(
        app.isles.store.messages
          .list(agent.channelId)
          .map((message) => message.deliveries[0]!.status),
      ).toEqual(['seen', 'seen']),
    );
    await cli.finish(app.isles.store.agents.public(agent.id).threadId!);
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
        { turnId: 't_2', status: 'completed' },
        { turnId: 't_1', status: 'completed' },
      ]),
    );
    expect(await frames('/prompts')).toHaveLength(1);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('tracks a steered continuation as a separate native run with its own inputs and questions', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create({ steerEnabled: true });
    await cli.set({ manualOutput: true, holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs[0]?.turnId).toBe('t_1'),
    );
    const runId = app.isles.store.views.agentDetail(agent.id).runs[0]!.id;
    const nativeId = app.isles.store.agents.public(agent.id).threadId!;
    await send(agent, 'late append');
    await vi.waitFor(() =>
      expect(
        app.isles.store.messages
          .list(agent.channelId)
          .map((message) => message.deliveries[0]!.status),
      ).toEqual(['seen', 'seen']),
    );
    expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('busy');
    expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
      { turnId: 't_2', status: 'active', phase: 'running' },
      { id: runId, turnId: 't_1', status: 'completed' },
    ]);
    const continuationId = app.isles.store.views.agentDetail(agent.id).runs[0]!.id;
    expect(await frames('/prompts')).toHaveLength(1);
    const [steer] = await frames('/steer');
    await cli.emit(
      nativeId,
      itemEnded('t_1', message('old', 'Old late output')),
      itemStarted('t_2', { ...message('new', 'Continuation reply'), status: 'running' }),
      itemEnded('t_2', message('new', 'Continuation reply')),
    );
    await cli.question(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).questions).toHaveLength(1),
    );
    const question = app.isles.store.views.agentDetail(agent.id).questions[0]!;
    expect(question).toMatchObject({ runId: continuationId, status: 'pending' });
    const nativeQuestion = app.isles.store.questions.get(question.id);
    expect(nativeQuestion.turnId).toBe('t_2');
    const answer = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/questions/${question.id}/answer`,
      payload: { answers: { q_0: { answers: ['Two'] } } },
    });
    expect(answer.statusCode).toBe(200);
    await vi.waitFor(async () =>
      expect(
        await frames('/interactions/' + JSON.parse(nativeQuestion.nativeRequestId)),
      ).toHaveLength(1),
    );
    await cli.finish(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
    );
    const detail = app.isles.store.views.agentDetail(agent.id);
    expect(detail.runs).toHaveLength(2);
    expect(detail.runs[0]).toMatchObject({
      id: continuationId,
      turnId: 't_2',
      status: 'completed',
      inputs: [{ channelId: agent.channelId, messageSeqs: [2] }],
    });
    expect(detail.runs[1]).toMatchObject({
      id: runId,
      turnId: 't_1',
      status: 'completed',
      inputs: [{ channelId: agent.channelId, messageSeqs: [1] }],
    });
    const text = detail.runs[0]!.items.map((item) => item.text).join('\n');
    expect(text).toContain('Continuation reply');
    expect(text).not.toContain('Old late output');
    expect(
      app.isles.store.messages
        .list(agent.channelId)
        .map((message) => message.deliveries[0]!.status),
    ).toEqual(['seen', 'seen']);
    expect(steer!.body!.prompt_id).toEqual(expect.stringContaining('isles-'));
    expect(await frames(':abort')).toHaveLength(0);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('withdraws a pending steer when the Agent stops and leaves its delivery uncertain', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create({ steerEnabled: true });
    await cli.set({ manualOutput: true, holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs[0]?.turnId).toBe('t_1'),
    );
    await send(agent, 'native continuation');
    await vi.waitFor(() =>
      expect(
        app.isles.store.messages
          .list(agent.channelId)
          .map((message) => message.deliveries[0]!.status),
      ).toEqual(['seen', 'seen']),
    );
    await cli.set({ manualOutput: true, holdTurn: true, holdSteer: true, steerAbortable: true });
    await send(agent, 'cancel pending batch');
    await vi.waitFor(async () => expect(await frames('/steer')).toHaveLength(2));
    const steers = await frames('/steer');
    await app.isles.runtime.scheduler.stop(agent.id);
    const aborts = await frames(':abort');
    expect(aborts.map((record) => record.path)).toEqual([
      expect.stringContaining(String(steers[1]!.body!.prompt_id)),
    ]);
    const starts = (await cli.records()).filter(
      (record) => record.type === 'event' && record.frame?.type === 'turn.started',
    );
    expect(starts).toHaveLength(2);
    expect(app.isles.store.agents.public(agent.id).control).toBe('stopped');
    expect(app.isles.store.views.agentDetail(agent.id).runs).toMatchObject([
      { turnId: 't_2', status: 'interrupted' },
      { turnId: 't_1', status: 'completed' },
    ]);
    expect(
      app.isles.store.messages
        .list(agent.channelId)
        .map((message) => message.deliveries[0]!.status),
    ).toEqual(['seen', 'seen', 'unknown']);
    expect(await frames('/steer')).toHaveLength(2);
    expect(await frames('/prompts')).toHaveLength(1);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('expires a previous phase form while the continuation remains active and its new question stays answerable', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create({ steerEnabled: true });
    await cli.set({ manualOutput: true, holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs[0]?.turnId).toBe('t_1'),
    );
    const nativeId = app.isles.store.agents.public(agent.id).threadId!;
    await cli.question(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).questions).toHaveLength(1),
    );
    const old = app.isles.store.views.agentDetail(agent.id).questions[0]!;
    const oldRequestId = JSON.parse(app.isles.store.questions.get(old.id).nativeRequestId);
    await send(agent, 'continuation');
    await vi.waitFor(() =>
      expect(
        app.isles.store.messages
          .list(agent.channelId)
          .map((message) => message.deliveries[0]!.status),
      ).toEqual(['seen', 'seen']),
    );
    expect(app.isles.store.questions.get(old.id).status).toBe('expired');
    expect(app.isles.store.views.agentDetail(agent.id).questions).toEqual([]);
    expect(app.isles.store.views.agentDetail(agent.id).runs[0]).toMatchObject({
      status: 'active',
      phase: 'running',
    });
    const stale = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/questions/${old.id}/answer`,
      payload: { answers: { q_0: { answers: ['One'] } } },
    });
    expect(stale.statusCode).toBe(409);
    expect(await frames('/interactions/' + oldRequestId)).toHaveLength(0);
    await cli.question(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).questions).toHaveLength(1),
    );
    const current = app.isles.store.views.agentDetail(agent.id).questions[0]!;
    expect(current.runId).not.toBe(old.runId);
    expect(app.isles.store.questions.get(current.id).turnId).toBe('t_2');
    const result = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/questions/${current.id}/answer`,
      payload: { answers: { q_0: { answers: ['Two'] } } },
    });
    expect(result.statusCode).toBe(200);
    await cli.finish(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
    );
    expect(app.isles.store.questions.get(old.id).status).toBe('expired');
    expect(app.isles.store.questions.get(current.id).status).toBe('answered');
  });

  it('answers native approvals and plan reviews through the question API', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create();
    await cli.set({ manualOutput: true, holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs[0]?.turnId).toBe('t_1'),
    );
    const nativeId = app.isles.store.agents.public(agent.id).threadId!;
    const approval = await cli.approval(nativeId, {
      tool_name: 'Bash',
      action: 'Run fixture',
      display: { kind: 'command', command: 'echo fixture' },
    });
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).questions).toHaveLength(1),
    );
    const permission = app.isles.store.views.agentDetail(agent.id).questions[0]!;
    expect(permission.questions[0]).toMatchObject({ id: 'permission', header: '执行授权' });
    const approved = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/questions/${permission.id}/answer`,
      payload: { answers: { permission: { answers: ['允许本次'] } } },
    });
    expect(approved.statusCode).toBe(200);
    await vi.waitFor(async () =>
      expect((await frames('/interactions/' + approval.interaction_id))[0]?.body).toEqual({
        kind: 'approval',
        decision: 'approved',
      }),
    );
    const plan = await cli.approval(nativeId, {
      tool_name: 'ExitPlanMode',
      action: 'present plan',
      display: { kind: 'plan_review', plan: 'Fixture plan', options: [{ label: 'Option A' }] },
    });
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).questions).toHaveLength(1),
    );
    const review = app.isles.store.views.agentDetail(agent.id).questions[0]!;
    expect(review.questions[0]).toMatchObject({ header: '计划确认' });
    const revised = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/questions/${review.id}/answer`,
      payload: { answers: { approval: { answers: ['Shorter please'] } } },
    });
    expect(revised.statusCode).toBe(200);
    await vi.waitFor(async () =>
      expect((await frames('/interactions/' + plan.interaction_id))[0]?.body).toEqual({
        kind: 'approval',
        decision: 'rejected',
        selected_label: 'Revise',
        feedback: 'Shorter please',
      }),
    );
    await cli.finish(nativeId);
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
    );
  });

  it('preserves a continuation native failure without closing the service or resending its input', async () => {
    const { app, cli, create, send, frames } = await fixture();
    const agent = await create({ steerEnabled: true });
    await cli.set({ manualOutput: true, holdTurn: true });
    await send(agent, 'initial');
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).runs[0]?.turnId).toBe('t_1'),
    );
    await send(agent, 'failing continuation');
    await vi.waitFor(() =>
      expect(
        app.isles.store.messages
          .list(agent.channelId)
          .map((message) => message.deliveries[0]!.status),
      ).toEqual(['seen', 'seen']),
    );
    const nativeId = app.isles.store.agents.public(agent.id).threadId!;
    await cli.emit(
      nativeId,
      itemStarted('t_2', { ...message('partial', 'Partial continuation'), status: 'running' }),
    );
    await cli.finish(nativeId, 'failed', { error: { message: 'Fixture native failure' } });
    await vi.waitFor(() => expect(app.isles.store.agents.public(agent.id).health).toBe('error'));
    const run = app.isles.store.views.agentDetail(agent.id).runs[0]!;
    expect(run).toMatchObject({ turnId: 't_2', status: 'failed', error: 'Fixture native failure' });
    expect(app.isles.store.views.agentDetail(agent.id).runs[1]).toMatchObject({
      turnId: 't_1',
      status: 'completed',
      error: null,
    });
    expect(run.items).toContainEqual(
      expect.objectContaining({
        type: 'agentMessage',
        status: 'failed',
        text: 'Partial continuation',
      }),
    );
    expect(
      app.isles.store.messages
        .list(agent.channelId)
        .map((message) => message.deliveries[0]!.status),
    ).toEqual(['seen', 'seen']);
    expect(await frames('/prompts')).toHaveLength(1);
    expect(await frames('/steer')).toHaveLength(1);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('publishes context usage for the current session and resets it when creating a new session', async () => {
    const { app, cli, create, frames } = await fixture();
    const agent = await create();
    const firstId = app.isles.store.agents.public(agent.id).threadId!;
    await cli.emit(firstId, { type: 'context', context_tokens: 12345, max_context_tokens: 262144 });
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).contextUsage).toMatchObject({
        sessionId: firstId,
        usedTokens: 12345,
        maxTokens: 262144,
        estimated: true,
      }),
    );
    const response = await app.inject({
      method: 'POST',
      url: `/api/agents/${agent.id}/new-session`,
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(app.isles.store.agents.public(agent.id).onlineStatus).toBe('idle'),
    );
    const newId = app.isles.store.agents.public(agent.id).threadId!;
    expect(newId).not.toBe(firstId);
    await vi.waitFor(() =>
      expect(app.isles.store.views.agentDetail(agent.id).contextUsage).toMatchObject({
        sessionId: newId,
        usedTokens: 0,
      }),
    );
    expect(await frames('/api/v1/sessions')).toHaveLength(2);
    expect(await frames('/api/v1/workspaces')).toHaveLength(2);
    expect(app.isles.store.views.agentDetail(agent.id).runs).toEqual([]);
  });
});
