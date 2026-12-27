import type { Message, MessageRef } from '@isles/contracts';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'isles-run-input-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  let database = openDatabase(data);
  cleanups.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  let store = new Store(database, join(root, 'workspace'));
  const agent = store.agents.create({
    harness: 'codex',
    name: 'Reader',
    model: 'test-model',
    reasoningEffort: 'high',
    permissions: { createGroups: false },
    steerEnabled: true,
    nativeHome: 'test-native-home',
  });
  store.agents.update(agent.id, { lifecycle: 'active', health: 'ok', threadId: 'native-thread' });
  const send = (channelId: string, body: string) =>
    store.messages.save(channelId, { type: 'admin' }, { body, clientId: randomUUID() });
  const status = (message: MessageRef) =>
    store.messages
      .list(message.channelId, { after: message.seq - 1, limit: 1 })[0]!
      .deliveries.find((delivery) => delivery.agentId === agent.id)?.status;
  return {
    get store() {
      return store;
    },
    agent,
    send,
    status,
    reopen() {
      database.sqlite.close();
      database = openDatabase(data);
      store = new Store(database, join(root, 'workspace'));
    },
  };
}

const references = (input: { messages: Message[] }[]) =>
  input.flatMap((entry) => entry.messages.map(({ channelId, seq }) => ({ channelId, seq })));

describe('run input admission', () => {
  it('requeues only live submitting deliveries and retains the original run inputs after retry', async () => {
    const f = await fixture();
    const group = f.store.channels.createGroup('admin', 'Group', [f.agent.id]);
    f.store.deliveries.receive(f.agent.id, { channelId: group.id, limit: 100 });
    const privateMessage = f.send(f.agent.channelId, 'private');
    const groupMessage = f.send(group.id, 'group');
    const start = f.store.runs.start(f.agent.id, 'native-thread')!;
    const refs = references(start.input);
    const originalInputs = structuredClone(start.run.inputs);
    expect(f.store.inputs.isRunInputPending(start.run.id, refs)).toBe(true);
    expect(f.store.inputs.isRunInputPending(start.run.id, refs, randomUUID())).toBe(false);
    f.store.channels.removeMember(group.id, f.agent.id);
    expect(f.status(groupMessage)).toBe('dropped');
    f.store.channels.addMembers(group.id, 'admin', [f.agent.id]);
    expect(f.store.inputs.isRunInputPending(start.run.id, refs)).toBe(false);
    const untouched = f.send(f.agent.channelId, 'later');
    const cursor = f.store.cursor();
    f.store.deliveries.requeueRunInput(start.run.id);
    expect(f.status(privateMessage)).toBe('pending');
    expect(f.status(groupMessage)).toBe('dropped');
    expect(f.status(untouched)).toBe('pending');
    expect(f.store.runs.get(start.run.id).inputs).toEqual(originalInputs);
    expect(f.store.runs.get(start.run.id)).not.toHaveProperty('inputRefs');
    expect(f.store.eventsAfter(cursor)).toContainEqual(
      expect.objectContaining({
        type: 'delivery',
        agentId: f.agent.id,
        channelId: f.agent.channelId,
        data: expect.objectContaining({ runId: start.run.id, status: 'pending' }),
      }),
    );
    f.store.runs.finish(start.run.id, 'interrupted', 'dropped');
    const retried = f.store.runs.start(f.agent.id, 'native-thread')!;
    expect(references(retried.input)).toContainEqual({
      channelId: privateMessage.channelId,
      seq: privateMessage.seq,
    });
    expect(references(retried.input)).not.toContainEqual({
      channelId: groupMessage.channelId,
      seq: groupMessage.seq,
    });
    f.store.runs.accept(retried.run.id, 'second-turn');
    expect(f.store.runs.get(start.run.id).inputs).toEqual(originalInputs);
    f.reopen();
    expect(f.store.runs.get(start.run.id).inputs).toEqual(originalInputs);
  });

  it('checks exact steer batch, membership, status and run without changing steering', async () => {
    const f = await fixture();
    const group = f.store.channels.createGroup('admin', 'Group', [f.agent.id]);
    f.store.deliveries.receive(f.agent.id, { channelId: group.id, limit: 100 });
    f.send(f.agent.channelId, 'initial');
    const run = f.store.runs.start(f.agent.id, 'native-thread')!.run;
    f.store.runs.accept(run.id, 'turn-one');
    const privateMessage = f.send(f.agent.channelId, 'private steer');
    const groupMessage = f.send(group.id, 'group steer');
    const batch = f.store.steers.claim(f.agent.id, run.id, 'turn-one')!;
    const refs = references(batch.input);
    expect(f.store.inputs.isRunInputPending(run.id, refs, batch.id)).toBe(true);
    expect(f.store.inputs.isRunInputPending(run.id, refs)).toBe(false);
    expect(f.store.inputs.isRunInputPending(run.id, refs, randomUUID())).toBe(false);
    f.store.deliveries.requeueRunInput(run.id);
    expect(f.status(privateMessage)).toBe('in_flight');
    f.store.channels.removeMember(group.id, f.agent.id);
    f.store.channels.addMembers(group.id, 'admin', [f.agent.id]);
    expect(f.status(groupMessage)).toBe('dropped');
    expect(f.store.inputs.isRunInputPending(run.id, refs, batch.id)).toBe(false);
    expect(f.store.inputs.isRunInputPending(run.id, [privateMessage], batch.id)).toBe(true);
    f.store.steers.reject(batch.id, 'not submitted');
    expect(f.status(privateMessage)).toBe('pending');
    expect(f.status(groupMessage)).toBe('dropped');
  });

  it('stops a previously claimed direct message from entering a paused channel and keeps it available to MCP', async () => {
    const f = await fixture();
    const channelId = f.agent.channelId;
    const message = f.send(channelId, 'Pause before native submission');
    const claim = f.store.runs.start(f.agent.id, 'native-thread')!;
    expect(f.store.inputs.isRunInputPending(claim.run.id, references(claim.input))).toBe(true);

    f.store.channels.update(channelId, { paused: true });
    expect(f.store.inputs.isRunInputPending(claim.run.id, references(claim.input))).toBe(false);
    f.store.deliveries.requeueRunInput(claim.run.id);
    f.store.runs.finish(claim.run.id, 'interrupted', 'dropped');
    expect(f.status(message)).toBe('pending');
    expect(f.store.inputs.hasPendingMessages(f.agent.id)).toBe(false);

    const { input } = f.store.deliveries.receive(f.agent.id, { channelId, limit: 1 });
    expect(input[0]!.messages[0]).toMatchObject({
      seq: message.seq,
      deliveries: [{ agentId: f.agent.id, status: 'seen', mode: 'mcp', runId: null }],
    });
  });
});

describe('turn-end delivery across sessions', () => {
  it('notifies on the real continuation after restart, with exactly one message for each sender and reference', async () => {
    const f = await fixture();
    const owner = f.store.agents.create({
      name: 'Caller',
      harness: 'codex',
      model: 'test-model',
      reasoningEffort: 'high',
      nativeHome: 'test-native-home',
    });
    const inbox = f.store.channels.selfChannelId(owner.id);
    const channel = f.store.channels.ensureAgentDirect(owner.id, f.agent.id);
    const send = () =>
      f.store.messages.save(
        channel.id,
        { type: 'agent', id: owner.id },
        { body: 'reply', clientId: randomUUID(), sourceMeta: { notifyOnIdle: true } },
      );
    send();
    const original = f.store.runs.start(f.agent.id, 'native-thread')!.run;
    f.store.runs.accept(original.id, 'turn-one');
    const queued = send();
    const batch = f.store.steers.claim(f.agent.id, original.id, 'turn-one')!;
    f.store.runs.finish(original.id, 'completed', 'unknown');
    expect(f.store.messages.list(inbox)).toHaveLength(1);
    const next = f.store.runs.observe(f.agent.id, 'native-thread', 'continuation');
    f.store.runs.finish(next.id, 'failed', 'unknown');
    f.reopen();
    expect(f.store.inputs.hasPendingMessages(owner.id)).toBe(true);
    f.store.steers.accept(batch.id, 'continuation', next.id);
    f.store.steers.accept(batch.id, 'continuation', next.id);
    f.store.runs.finish(next.id, 'failed', 'unknown');
    expect(f.store.messages.list(inbox)).toMatchObject([
      { sourceMeta: { turnEnd: { runId: original.id, status: 'completed' } } },
      { sourceMeta: { turnEnd: { runId: next.id, seq: queued.seq, status: 'failed' } } },
    ]);
  });
  it('holds an uncertain run until resolution, respecting the sender’s paused personal channel', async () => {
    const f = await fixture();
    const sender = f.store.agents.create({
      name: 'Caller',
      harness: 'codex',
      model: 'test-model',
      reasoningEffort: 'high',
      nativeHome: 'test-native-home',
    });
    const inbox = f.store.channels.selfChannelId(sender.id);
    const channel = f.store.channels.ensureAgentDirect(sender.id, f.agent.id);
    f.store.messages.save(
      channel.id,
      { type: 'agent', id: sender.id },
      { body: 'read', clientId: randomUUID(), sourceMeta: { notifyOnIdle: true } },
    );
    const run = f.store.runs.start(f.agent.id, 'native-thread')!.run;
    f.store.runs.accept(run.id, 'consumed');
    f.store.channels.update(inbox, { paused: true });
    f.reopen();
    f.store.runs.recoverOnBoot();
    const notices = () =>
      f.store.messages.list(inbox).filter((message) => message.sourceMeta?.turnEnd);
    expect(notices()).toHaveLength(0);
    f.store.runs.resolve(f.agent.id, run.id);
    expect(notices()).toMatchObject([
      { sourceMeta: { turnEnd: { runId: run.id, status: 'interrupted' } } },
    ]);
    expect(f.store.inputs.hasPendingMessages(sender.id)).toBe(false);
    f.store.channels.update(inbox, { paused: false });
    expect(f.store.inputs.hasPendingMessages(sender.id)).toBe(true);
  });
});
