import { randomUUID } from 'node:crypto';
import { expect, describe, it, vi } from 'vitest';
import { fixture } from './orchestration-fixture.js';

const grant = { permissions: { createAgents: true } };

async function team() {
  const f = await fixture();
  const alice = await f.create('Alice', grant);
  const outsider = await f.create('Other', grant);
  const client = await f.connect(alice);
  const other = await f.connect(outsider);
  const create = async (parent: typeof client, name: string) => {
    const { agentId } = JSON.parse(await f.ok(parent, 'create_agent', { name, ...grant }));
    return f.ready(agentId);
  };
  const bob = await create(client, 'Bob');
  const child = await f.connect(bob);
  const carol = await create(child, 'Carol');
  return { ...f, alice, bob, carol, client, other, child, outsider };
}

describe('Agent capability discovery and execution control over MCP', () => {
  it('finds a different harness and configures a direct child within current grants', async () => {
    const f = await fixture();
    const alice = await f.create('Alice', grant);
    const client = await f.connect(alice);
    const directory = JSON.parse(await f.ok(client, 'list_capabilities'));
    expect(directory.harnesses).toMatchObject([
      { id: 'codex', available: true, authenticated: true },
      { id: 'second', available: true },
    ]);
    expect(directory.harnesses[0]).not.toHaveProperty('binaryPath');
    const match = JSON.parse(await f.ok(client, 'list_capabilities', { harness: 'second' }));
    expect(match.harnesses[0].models).toContainEqual(
      expect.objectContaining({
        model: 'second-other',
        supportedReasoningEfforts: ['low', 'high'],
      }),
    );
    expect((await f.tool(client, 'list_capabilities', { harness: 'missing' })).isError).toBe(true);
    const { agentId } = JSON.parse(
      await f.ok(client, 'create_agent', { harness: 'second', name: 'Worker', steerEnabled: true }),
    );
    const worker = await f.ready(agentId);
    expect(worker.steerEnabled).toBe(true);
    const updated = JSON.parse(
      await f.ok(client, 'update_agent', {
        agentId,
        name: 'Review',
        model: 'second-other',
        reasoningEffort: 'low',
        steerEnabled: false,
      }),
    );
    expect(updated).toMatchObject({
      name: 'Review',
      model: 'second-other',
      reasoningEffort: 'low',
      steerEnabled: false,
    });
    for (const change of [
      { dangerFullAccess: true },
      { workspacePaths: [f.temp.path] },
      { permissions: { createGroups: true } },
      { model: 'absent' },
    ])
      expect((await f.tool(client, 'update_agent', { agentId, ...change })).isError).toBe(true);
    await expect.poll(() => f.harness.latest(agentId).agent.model).toBe('second-other');
    await expect
      .poll(
        async () =>
          JSON.parse(await f.ok(client, 'list_contacts')).contacts.find(
            (entry: { id: string }) => entry.id === agentId,
          )?.status,
      )
      .toBe('idle');
    const fresh = JSON.parse(await f.ok(client, 'new_agent_session', { agentId }));
    expect(fresh.sessionId).not.toBe(worker.threadId);
    expect((await f.detail(worker)).agent.threadId).toBe(fresh.sessionId);
  });
  it('reads bounded activity only for live descendants and keeps interruption separate from stopping', async () => {
    const f = await team();
    const agentId = f.carol.id;
    const address = 'agent:' + agentId;
    await f.send(f.client, address, 'first');
    await expect.poll(() => f.harness.bodies(agentId)).toEqual([['first']]);
    const runId = (await f.detail(f.carol)).runs[0]!.id;
    const inspect = async (args: Record<string, unknown> = {}) =>
      JSON.parse(await f.ok(f.client, 'inspect_agent', { agentId, ...args }));
    expect(await inspect()).toMatchObject({
      agentId,
      status: 'busy',
      runs: [{ runId, status: 'active' }],
    });
    f.app.isles.store.runs.updateItems(runId, [
      { id: 'hidden', type: 'reasoning', status: 'completed', text: 'private' },
      { id: 'a', type: 'commandExecution', status: 'completed', text: 'a'.repeat(4096) + 'tail' },
      { id: 'b', type: 'subAgentActivity', status: 'running', text: 'testing' },
    ]);
    const page = await inspect({ runId, limit: 1 });
    expect(page.items[0]).toMatchObject({ id: 'a', nextTextOffset: 4096, offset: 0 });
    expect(page.nextOffset).toBe(1);
    expect((await inspect({ runId, textOffset: 4096 })).items[0].text).toBe('tail');
    expect((await inspect({ runId, offset: 1 })).items).toMatchObject([
      { type: 'subAgentActivity', text: 'testing' },
    ]);
    expect((await f.tool(f.client, 'inspect_agent', { agentId: f.bob.id, runId })).isError).toBe(
      true,
    );
    for (const tool of [
      'inspect_agent',
      'interrupt_agent',
      'stop_agent',
      'resume_agent',
      'new_agent_session',
    ]) {
      expect((await f.tool(f.other, tool, { agentId })).isError).toBe(true);
      expect((await f.tool(f.child, tool, { agentId: f.alice.id })).isError).toBe(true);
      expect((await f.tool(f.client, tool, { agentId: f.alice.id })).isError).toBe(true);
    }
    expect(
      (await f.tool(f.client, 'interrupt_agent', { agentId, runId: randomUUID() })).isError,
    ).toBe(true);
    await f.send(f.client, address, 'second');
    expect(JSON.parse(await f.ok(f.client, 'interrupt_agent', { agentId, runId }))).toMatchObject({
      runId,
      status: 'interrupted',
    });
    await expect.poll(() => f.harness.bodies(agentId)).toEqual([['first'], ['second']]);
    expect((await f.detail(f.carol)).agent).toMatchObject({
      control: 'running',
      threadId: f.carol.threadId,
    });
    await f.finish(f.carol, 2);
    expect((await inspect({ runId })).run.status).toBe('interrupted');
    expect((await f.tool(f.client, 'interrupt_agent', { agentId })).isError).toBe(true);
  });
  it('holds and resumes a subtree, with immediate revocation and no traversal across a deleted parent', async () => {
    const f = await team();
    const agentId = f.carol.id;
    const target = { agentId: f.bob.id, subtree: true };
    const stopped = JSON.parse(await f.ok(f.client, 'stop_agent', target));
    expect(stopped.agents).toMatchObject([
      { agentId: f.bob.id, control: 'stopped' },
      { agentId, control: 'stopped' },
    ]);
    await f.send(f.client, 'agent:' + agentId, 'queued');
    expect(f.harness.bodies(agentId)).toEqual([]);
    await f.ok(f.client, 'resume_agent', target);
    await f.finish(f.carol, 1);
    await f.ok(f.client, 'delete_agent', { agentId: f.bob.id });
    expect((await f.tool(f.client, 'inspect_agent', { agentId })).isError).toBe(true);
    await f.api('PATCH', '/api/agents/' + f.alice.id, { permissions: { createAgents: false } });
    expect((await f.tool(f.client, 'stop_agent', { agentId })).isError).toBe(true);
    expect((await f.detail(f.carol)).agent.control).toBe('running');
  });
  it('checks creator grants again after awaiting the model catalog', async () => {
    const f = await team();
    const catalog = f.app.isles.runtime.harnesses.get('codex').catalog;
    const original = catalog.models.bind(catalog);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(catalog, 'models').mockImplementationOnce(async () => {
      await ready;
      return original();
    });
    try {
      const update = f.tool(f.client, 'update_agent', {
        agentId: f.bob.id,
        reasoningEffort: 'max',
      });
      await expect.poll(() => spy.mock.calls.length).toBe(1);
      await f.api('PATCH', '/api/agents/' + f.alice.id, { permissions: { createAgents: false } });
      release();
      expect((await update).isError).toBe(true);
      expect((await f.detail(f.bob)).agent.reasoningEffort).toBe('high');
    } finally {
      release();
      spy.mockRestore();
    }
  });
});
