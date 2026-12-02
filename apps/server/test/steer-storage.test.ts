import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { Store } from '../src/storage/store.js';
import type { MessageRef } from '@isles/contracts';

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});

async function fixture(steerEnabled?: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'isles-steer-storage-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  let database = openDatabase(data);
  cleanup.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  let store = new Store(database, join(root, 'workspace'));
  const settings = {
    harness: 'codex',
    name: 'Steer agent',
    model: 'test-model',
    reasoningEffort: 'high',
    permissions: { createGroups: false },
    nativeHome: 'test-native-home',
    ...(steerEnabled === undefined ? {} : { steerEnabled }),
  };
  const agent = store.agents.create(settings);
  store.agents.update(agent.id, { lifecycle: 'active', health: 'ok', threadId: 'native-thread' });
  const send = (channelId = agent.channelId, body = 'new input', mentions?: string[]) =>
    store.messages.save(
      channelId,
      { type: 'admin' },
      { body, clientId: randomUUID(), ...(mentions ? { mentions } : {}) },
    );
  send();
  const run = store.runs.start(agent.id, 'native-thread')!.run;
  store.runs.accept(run.id, 'turn-one');
  const claim = () => store.steers.claim(agent.id, run.id, 'turn-one');
  const status = (ref: MessageRef) =>
    store.messages
      .list(ref.channelId, { after: ref.seq - 1, limit: 1 })[0]!
      .deliveries.find((d) => d.agentId === agent.id)!.status;
  const delivery = (ref: MessageRef) =>
    database.sqlite
      .prepare(
        'SELECT status, run_id, turn_id, steer_id FROM deliveries WHERE agent_id = ? AND channel_id = ? AND seq = ?',
      )
      .get(agent.id, ref.channelId, ref.seq);
  return {
    store,
    agent,
    run,
    send,
    claim,
    groupWithPeer(name: string) {
      const peer = store.agents.create({ ...settings, name: 'Peer' });
      const group = store.channels.createGroup('admin', name, [agent.id, peer.id]);
      return {
        ...group,
        send(body = 'new input', mentions?: string[]) {
          return store.messages.save(
            group.id,
            { type: 'agent', id: peer.id },
            { body, clientId: randomUUID(), mentions },
          );
        },
      };
    },
    status,
    delivery,
    reopen: () => {
      database.sqlite.close();
      database = openDatabase(data);
      store = new Store(database, join(root, 'workspace'));
      return store;
    },
  };
}

describe('steer delivery storage', () => {
  it.each(['completed', 'interrupted', 'failed', 'unknown'] as const)(
    'preserves a %s native activity when its question answer is persisted after completion',
    async (status) => {
      const f = await fixture(true);
      const questionId = f.store.questions.create(
        f.agent.id,
        f.run.id,
        'turn-one',
        'native-question',
        [
          {
            id: 'choice',
            header: 'Choice',
            question: 'Choose a result',
            isOther: true,
            isSecret: false,
            multiSelect: false,
            options: null,
          },
        ],
      );
      expect(f.store.runs.get(f.run.id).phase).toBe('waiting');
      // The native answer callback can end the turn before Runtime persists the answer.
      f.store.runs.finish(
        f.run.id,
        status,
        status === 'interrupted' ? 'dropped' : 'unknown',
        'native end',
      );
      const terminal = f.store.runs.get(f.run.id);
      const answers = { answers: { choice: { answers: ['result'] } } };
      f.store.questions.answer(questionId, answers);
      expect(f.store.questions.get(questionId)).toMatchObject({
        status: 'answered',
        answer: JSON.stringify(answers),
      });
      expect(f.store.runs.get(f.run.id)).toEqual(terminal);
    },
  );

  it('resumes a live waiting activity after its final question is answered', async () => {
    const f = await fixture(true);
    const questionId = f.store.questions.create(
      f.agent.id,
      f.run.id,
      'turn-one',
      'native-question',
      [
        {
          id: 'choice',
          header: 'Choice',
          question: 'Choose a result',
          isOther: true,
          isSecret: false,
          multiSelect: false,
          options: null,
        },
      ],
    );
    f.store.questions.answer(questionId, { answers: { choice: { answers: ['result'] } } });
    expect(f.store.runs.get(f.run.id)).toMatchObject({
      status: 'active',
      phase: 'running',
      finishedAt: null,
    });
  });

  it('observes autonomous activity once without claiming queued messages or changing Agent state', async () => {
    const f = await fixture(true);
    const queued = f.send();
    f.store.agents.update(f.agent.id, { control: 'stopped' });
    const cursor = f.store.cursor();
    const observed = f.store.runs.observe(f.agent.id, 'native-thread', 'automatic-turn');
    expect(observed).toMatchObject({
      status: 'active',
      phase: 'running',
      turnId: 'automatic-turn',
      inputs: [],
      items: [],
    });
    expect(f.store.runs.observe(f.agent.id, 'native-thread', 'automatic-turn')).toEqual(observed);
    expect(f.store.eventsAfter(cursor).filter((event) => event.type === 'run')).toHaveLength(1);
    expect(f.store.runs.findNative(f.agent.id, 'native-thread', 'automatic-turn')).toEqual(
      observed,
    );
    expect(f.store.runs.findNative(f.agent.id, 'other-session', 'automatic-turn')).toBeUndefined();
    expect(
      f.store.runs.findNative(randomUUID(), 'native-thread', 'automatic-turn'),
    ).toBeUndefined();
    expect(f.status(queued)).toBe('pending');
    expect(f.store.agents.get(f.agent.id)).toMatchObject({
      control: 'stopped',
    });
    f.store.runs.finish(observed.id, 'failed', 'rejected', 'background failure');
    expect(f.store.runs.observe(f.agent.id, 'native-thread', 'automatic-turn').status).toBe(
      'failed',
    );
    expect(f.status(queued)).toBe('pending');
  });

  it.each(['completed', 'interrupted', 'failed', 'unknown'] as const)(
    'keeps delivered messages accepted after a %s activity',
    async (status) => {
      const f = await fixture(true);
      const message = f.send();
      const batch = f.claim()!;
      f.store.steers.accept(batch.id, 'turn-one');
      f.store.runs.finish(f.run.id, status, status === 'interrupted' ? 'dropped' : 'unknown');
      expect(f.status(message)).toBe('seen');
      const first = f.store.runs.get(f.run.id).inputs[0]!;
      expect(f.status({ channelId: first.channelId, seq: first.messageSeqs[0]! })).toBe('seen');
      expect(f.store.runs.get(f.run.id).status).toBe(status);
    },
  );

  it.each(['completed', 'interrupted', 'failed', 'unknown'] as const)(
    'records a late initial receipt without reopening a %s activity',
    async (status) => {
      const f = await fixture(true);
      f.store.runs.finish(f.run.id, 'completed', 'unknown');
      const message = f.send();
      const next = f.store.runs.start(f.agent.id, 'native-thread')!.run;
      f.store.agents.update(f.agent.id, { control: 'stopped' });
      f.store.runs.finish(
        next.id,
        status,
        status === 'interrupted' ? 'dropped' : 'unknown',
        'terminal',
      );
      const terminal = f.store.runs.get(next.id);
      f.store.runs.accept(next.id, 'late-turn');
      expect(f.store.runs.get(next.id)).toMatchObject({
        status,
        error: terminal.error,
        finishedAt: terminal.finishedAt,
        turnId: 'late-turn',
      });
      expect(f.status(message)).toBe('seen');
      expect(f.store.agents.get(f.agent.id)).toMatchObject({
        control: 'stopped',
      });
      expect(() => f.store.runs.accept(next.id, 'other-turn')).toThrow('turn');
    },
  );

  it('binds a confirmed steer to its actual native activity and retains the target audit', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    const actual = f.store.runs.observe(f.agent.id, 'native-thread', 'automatic-next');
    f.store.runs.finish(actual.id, 'failed', 'rejected', 'model failed after receipt');
    f.store.steers.accept(batch.id, 'automatic-next', actual.id);
    expect(f.delivery(message)).toMatchObject({
      status: 'seen',
      run_id: actual.id,
      turn_id: 'automatic-next',
      steer_id: batch.id,
    });
    expect(f.store.runs.get(actual.id)).toMatchObject({
      status: 'failed',
      inputs: [{ channelId: message.channelId, messageSeqs: [message.seq] }],
    });
    expect(f.store.runs.get(f.run.id).inputs.flatMap((input) => input.messageSeqs)).not.toContain(
      message.seq,
    );
    expect(f.store.steers.get(batch.id)).toMatchObject({
      runId: f.run.id,
      turnId: 'turn-one',
      status: 'accepted',
    });
  });

  it('does not accept a steer receipt from another root session', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    const other = f.store.runs.observe(f.agent.id, 'different-session', 'other-turn');
    expect(() => f.store.steers.accept(batch.id, 'other-turn', other.id)).toThrow('turn');
    expect(f.status(message)).toBe('in_flight');
  });

  it.each(['delete-agent', 'delete-group', 'new-session'] as const)(
    'retains confirmed delivery facts after %s',
    async (action) => {
      const f = await fixture(true);
      const group = f.store.channels.createGroup('admin', 'confirmed delivery', [f.agent.id]);
      f.store.deliveries.receive(f.agent.id, { limit: 100 });
      const message = f.send(group.id);
      f.store.steers.accept(f.claim()!.id, 'turn-one');
      if (action === 'delete-agent') f.store.agents.delete(f.agent.id);
      else if (action === 'delete-group') f.store.channels.deleteGroup(group.id);
      else f.store.agents.beginNewSession(f.agent.id);
      expect(f.status(message)).toBe('seen');
    },
  );

  it('confirms only included steer references after their group membership was removed', async () => {
    const f = await fixture(true);
    const group = f.groupWithPeer('trimmed delivery');
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    const messages = Array.from({ length: 14 }, () => group.send());
    const batch = f.claim()!;
    f.store.channels.removeMember(group.id, f.agent.id);
    f.store.steers.accept(batch.id, 'turn-one');
    for (const message of messages.slice(0, 4)) expect(f.status(message)).toBe('dropped');
    for (const message of messages.slice(4)) expect(f.status(message)).toBe('seen');
  });

  it('defaults steering off, allows editing it, and refuses wrong or terminal run targets', async () => {
    const f = await fixture();
    const message = f.send();
    expect(f.store.agents.get(f.agent.id).steerEnabled).toBe(false);
    expect(f.claim()).toBeUndefined();
    f.store.agents.update(f.agent.id, { steerEnabled: true });
    expect(f.store.agents.public(f.agent.id).steerEnabled).toBe(true);
    expect(f.store.steers.claim(f.agent.id, f.run.id, 'other-turn')).toBeUndefined();
    expect(f.store.steers.claim(f.agent.id, 'missing-run', 'turn-one')).toBeUndefined();
    const other = f.store.agents.create({
      harness: 'codex',
      name: 'Other',
      model: 'test-model',
      reasoningEffort: 'high',
      permissions: { createGroups: false },
      steerEnabled: true,
      nativeHome: 'test-native-home',
    });
    f.store.agents.setState(other.id, { lifecycle: 'active', health: 'ok' });
    expect(f.store.steers.claim(other.id, f.run.id, 'turn-one')).toBeUndefined();
    f.store.agents.update(f.agent.id, { control: 'stopped' });
    expect(f.claim()).toBeUndefined();
    f.store.agents.update(f.agent.id, { control: 'running' });
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    expect(f.claim()).toBeUndefined();
    expect(f.status(message)).toBe('pending');
  });

  it.each(['steer-first', 'receipt-first'] as const)(
    'atomically claims without duplicate MCP receipt (%s)',
    async (order) => {
      const f = await fixture(true);
      const message = f.send();
      const steer = () => f.claim();
      const receipt = () => f.store.deliveries.receive(f.agent.id, { limit: 1 });
      if (order === 'steer-first') {
        const batch = steer()!;
        expect(batch.input.flatMap((c) => c.messages).map((m) => m.seq)).toEqual([message.seq]);
        expect(receipt().input).toEqual([]);
        // History can display it, but does not mark a claimed steer received.
        f.store.deliveries.markReceived(f.agent.id, [message]);
        expect(f.status(message)).toBe('in_flight');
        expect(steer()).toBeUndefined();
        f.store.runs.accept(f.run.id, 'turn-one');
        expect(f.status(message)).toBe('in_flight');
        f.store.steers.accept(batch.id, 'turn-one');
        expect(f.status(message)).toBe('seen');
      } else {
        expect(
          receipt()
            .input.flatMap((c) => c.messages)
            .map((m) => m.seq),
        ).toEqual([message.seq]);
        expect(steer()).toBeUndefined();
        expect(f.status(message)).toBe('seen');
      }
    },
  );

  it('keeps steering pending after native completion, and accepts only the expected turn', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    expect(f.status(message)).toBe('in_flight');
    expect(f.store.steers.get(batch.id).status).toBe('pending');
    expect(() => f.store.steers.accept(batch.id, 'wrong-turn')).toThrow('turn');
    expect(f.status(message)).toBe('in_flight');
    f.store.steers.accept(batch.id, 'turn-one');
    expect(f.status(message)).toBe('seen');
    expect(f.store.steers.get(batch.id).status).toBe('accepted');
    f.store.steers.reject(batch.id, 'late rejection');
    expect(f.status(message)).toBe('seen');
    expect(f.store.runs.start(f.agent.id, 'native-thread')).toBeUndefined();
  });

  it('rejects a completed-turn steer into the next input without retaining its old binding', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    f.store.steers.reject(batch.id, 'turn already finished');
    expect(f.delivery(message)).toEqual({
      status: 'pending',
      run_id: null,
      turn_id: null,
      steer_id: null,
    });
    expect(f.store.steers.get(batch.id).included).toEqual([
      { channelId: message.channelId, seq: message.seq },
    ]);
    const next = f.store.runs.start(f.agent.id, 'native-thread')!;
    expect(next.input.flatMap((c) => c.messages).map((m) => m.seq)).toEqual([message.seq]);
    f.store.runs.accept(next.run.id, 'turn-two');
    f.store.steers.accept(batch.id, 'turn-one');
    expect(f.delivery(message)).toMatchObject({
      status: 'seen',
      run_id: next.run.id,
      turn_id: 'turn-two',
      steer_id: null,
    });
  });

  it('settles an ACK after native failure against the same failed run', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    f.store.runs.finish(f.run.id, 'failed', 'rejected', 'model failure');
    expect(f.status(message)).toBe('in_flight');
    f.store.steers.accept(batch.id, 'turn-one');
    expect(f.status(message)).toBe('seen');
  });

  it('records a late confirmed receipt without requeueing an unknown outcome', async () => {
    const f = await fixture(true);
    const message = f.send();
    const batch = f.claim()!;
    f.store.steers.uncertain(batch.id, 'connection lost');
    f.store.steers.reject(batch.id, 'late rejection');
    f.store.steers.accept(batch.id, 'turn-one');
    expect(f.status(message)).toBe('seen');
    expect(f.store.steers.get(batch.id).status).toBe('accepted');
    expect(f.store.deliveries.receive(f.agent.id, { limit: 100 }).input).toEqual([]);
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    expect(f.store.runs.start(f.agent.id, 'native-thread')).toBeUndefined();
  });

  it.each(['stop', 'shutdown', 'delete-agent', 'stop-after-complete'] as const)(
    'keeps the run terminal while a late receipt confirms delivery (%s)',
    async (action) => {
      const f = await fixture(true);
      const message = f.send();
      const batch = f.claim()!;
      if (action === 'delete-agent') f.store.agents.delete(f.agent.id);
      else if (action === 'shutdown')
        f.store.runs.finish(f.run.id, 'unknown', 'unknown', 'shutdown');
      else {
        if (action === 'stop-after-complete') f.store.runs.finish(f.run.id, 'completed', 'unknown');
        f.store.agents.update(f.agent.id, { control: 'stopped' });
        f.store.runs.finish(f.run.id, 'interrupted', 'dropped');
      }
      const expected = action === 'delete-agent' ? 'dropped' : 'unknown';
      expect(f.status(message)).toBe(expected);
      expect(f.store.steers.get(batch.id).status).toBe('uncertain');
      f.store.steers.accept(batch.id, 'turn-one');
      f.store.steers.reject(batch.id, 'late refusal');
      expect(f.status(message)).toBe('seen');
      expect(f.store.agents.get(f.agent.id).control).toBe(
        action === 'shutdown' ? 'running' : 'stopped',
      );
    },
  );

  it.each([
    ['delete-group', 'accept'],
    ['delete-group', 'reject'],
    ['remove-member', 'accept'],
    ['remove-member', 'reject'],
  ] as const)('records confirmed group delivery after %s and late %s', async (action, outcome) => {
    const f = await fixture(true);
    const group = f.store.channels.createGroup('admin', 'group', [f.agent.id]);
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    const message = f.send(group.id);
    const privateMessage = f.send();
    const batch = f.claim()!;
    if (action === 'delete-group') f.store.channels.deleteGroup(group.id);
    else f.store.channels.removeMember(group.id, f.agent.id);
    expect(f.status(message)).toBe('dropped');
    if (outcome === 'accept') f.store.steers.accept(batch.id, 'turn-one');
    else f.store.steers.reject(batch.id, 'late refusal');
    f.store.deliveries.markReceived(f.agent.id, [message]);
    expect(f.status(message)).toBe(outcome === 'accept' ? 'seen' : 'dropped');
    expect(f.status(privateMessage)).toBe(outcome === 'accept' ? 'seen' : 'pending');
  });

  it('does not revive trimmed skipped references after membership revocation', async () => {
    const f = await fixture(true);
    const group = f.groupWithPeer('trim and remove');
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    const messages = Array.from({ length: 14 }, () => group.send());
    const batch = f.claim()!;
    expect(f.status(messages[0]!)).toBe('folded');
    f.store.channels.removeMember(group.id, f.agent.id);
    f.store.steers.reject(batch.id, 'late refusal');
    for (const message of messages) expect(f.status(message)).toBe('dropped');
    expect(f.store.steers.get(batch.id).skipped).toHaveLength(4);
  });

  it('continues a mixed active and paused backlog after definite rejection without discarding input', async () => {
    const f = await fixture(true);
    const active = f.groupWithPeer('active');
    const paused = f.store.channels.createGroup('admin', 'paused', [f.agent.id]);
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    f.store.channels.update(paused.id, { paused: true });
    const pausedMessage = f.send(paused.id);
    const messages = Array.from({ length: 14 }, () => active.send());
    const batch = f.claim()!;
    expect(batch.input).toHaveLength(1);
    f.store.steers.reject(batch.id, 'not accepted');
    const page = f.store.deliveries.receive(f.agent.id, { channelId: active.id, limit: 2 });
    expect(page.input[0]!.messages.map((m) => m.seq)).toEqual(
      messages.slice(0, 2).map((m) => m.seq),
    );
    expect(page.hasMore).toBe(true);
    expect(f.status(pausedMessage)).toBe('pending');
    const retried = f.claim()!;
    expect(retried.input[0]!.skipped).toBe(2);
    expect(retried.input[0]!.messages.map((m) => m.seq)).toEqual(
      messages.slice(-10).map((m) => m.seq),
    );
    f.store.steers.accept(retried.id, 'turn-one');
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    for (const message of messages.slice(-10)) expect(f.status(message)).toBe('seen');
    expect(f.status(pausedMessage)).toBe('pending');
  });

  it('uses recent ten plus mentions and private user input, and rolls back only unread references', async () => {
    const f = await fixture(true);
    const group = f.groupWithPeer('trim group');
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    const messages = Array.from({ length: 16 }, (_, i) =>
      group.send(`Group ${i}`, i === 1 ? [f.agent.id] : undefined),
    );
    const privateMessages = Array.from({ length: 13 }, (_, i) =>
      f.send(f.agent.channelId, `Private ${i}`),
    );
    const batch = f.claim()!;
    const groupInput = batch.input.find((c) => c.channel.id === group.id)!;
    expect(groupInput.messages.map((m) => m.seq)).toEqual([
      messages[1]!.seq,
      ...messages.slice(-10).map((m) => m.seq),
    ]);
    expect(groupInput.skipped).toBe(5);
    expect(batch.input.find((c) => c.channel.id === f.agent.channelId)!.messages).toHaveLength(13);
    expect(
      f.store.runs.get(f.run.id).inputs.find((c) => c.channelId === group.id)!.messageSeqs,
    ).toEqual(groupInput.messages.map((m) => m.seq));
    // History consumes a skipped reference, while an included reference stays steering.
    f.store.deliveries.markReceived(f.agent.id, [messages[0]!, messages[1]!]);
    expect(f.status(messages[0]!)).toBe('seen');
    expect(f.status(messages[1]!)).toBe('in_flight');
    f.store.steers.reject(batch.id, 'definite native refusal');
    expect(f.status(messages[0]!)).toBe('seen');
    for (const m of [...messages.slice(1), ...privateMessages]) expect(f.status(m)).toBe('pending');
    const audit = f.store.steers.get(batch.id);
    expect(audit.included).toHaveLength(24);
    expect(audit.skipped).toHaveLength(5);
    expect(JSON.stringify(audit)).not.toContain('Private');
    const page = f.store.deliveries.receive(f.agent.id, { limit: 3 });
    expect(page.input.flatMap((c) => c.messages)).toHaveLength(3);
    expect(page.hasMore).toBe(true);
    const remainder = f.claim()!;
    expect(
      remainder.input
        .flatMap((c) => c.messages)
        .some((m) =>
          page.input
            .flatMap((c) => c.messages)
            .some((p) => p.channelId === m.channelId && p.seq === m.seq),
        ),
    ).toBe(false);
  });

  it('leaves paused groups queued, while active private input can steer', async () => {
    const f = await fixture(true);
    const group = f.store.channels.createGroup('admin', 'paused', [f.agent.id]);
    f.store.deliveries.receive(f.agent.id, { limit: 100 });
    f.store.channels.update(group.id, { paused: true });
    const groupMessage = f.send(group.id);
    const privateMessage = f.send();
    const batch = f.claim()!;
    expect(batch.input.map((c) => c.channel.id)).toEqual([f.agent.channelId]);
    expect(f.status(groupMessage)).toBe('pending');
    expect(f.status(privateMessage)).toBe('in_flight');
    f.store.steers.accept(batch.id, 'turn-one');
    f.store.runs.finish(f.run.id, 'completed', 'unknown');
    expect(f.status(privateMessage)).toBe('seen');
    expect(f.status(groupMessage)).toBe('pending');
  });

  it.each(['active', 'completed'] as const)(
    'recovers pending ACKs to uncertain after reopening (%s run)',
    async (state) => {
      const f = await fixture(true);
      const message = f.send();
      const batch = f.claim()!;
      if (state === 'completed') f.store.runs.finish(f.run.id, 'completed', 'unknown');
      const recovered = f.reopen();
      recovered.runs.recoverOnBoot();
      expect(recovered.steers.get(batch.id)).toMatchObject({
        status: 'uncertain',
        included: [{ channelId: message.channelId, seq: message.seq }],
      });
      expect(recovered.agents.get(f.agent.id)).toMatchObject({ health: 'recovering', error: null });
      expect(f.status(message)).toBe('unknown');
      recovered.steers.accept(batch.id, 'turn-one');
      recovered.steers.reject(batch.id, 'late refusal');
      expect(f.status(message)).toBe('seen');
      expect(recovered.runs.start(f.agent.id, 'native-thread')).toBeUndefined();
    },
  );

  it.each(['stopped', 'deleted'] as const)(
    'does not overwrite %s Agent state during pending ACK recovery',
    async (state) => {
      const f = await fixture(true);
      const message = f.send();
      const batch = f.claim()!;
      f.store.runs.finish(f.run.id, 'completed', 'unknown');
      if (state === 'deleted') f.store.agents.delete(f.agent.id);
      else f.store.agents.update(f.agent.id, { control: 'stopped' });
      const recovered = f.reopen();
      recovered.runs.recoverOnBoot();
      const agent = recovered.agents.get(f.agent.id);
      expect(state === 'deleted' ? agent.lifecycle : agent.control).toBe(state);
      expect(recovered.steers.get(batch.id).status).toBe('uncertain');
      expect(f.status(message)).toBe(state === 'deleted' ? 'dropped' : 'unknown');
    },
  );
});
