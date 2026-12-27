import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fixture } from './orchestration-fixture.js';

async function pair(steerEnabled = false) {
  const f = await fixture();
  const sender = await f.create('Alice');
  const receiver = await f.create('Bob', { steerEnabled });
  const alice = await f.connect(sender);
  const bob = await f.connect(receiver);
  const channelId = 'agent:' + receiver.id;
  const send = async (extra: Record<string, unknown> = {}) =>
    JSON.parse(
      await f.ok(alice, 'send_message', {
        channelId,
        body: 'check this',
        notifyOnIdle: true,
        ...extra,
      }),
    ) as { seq: number; channelId: string };
  const notices = async () =>
    (await f.history(sender.selfChannelId)).filter((m) => m.sourceMeta?.turnEnd);
  return { ...f, sender, receiver, alice, bob, sendNotice: send, address: channelId, notices };
}

describe('turn-end notifications', () => {
  it('wakes the sender once for the consuming turn, even if a different turn is already running', async () => {
    const f = await pair();
    await f.send(f.alice, f.address, 'unrelated');
    await expect.poll(() => f.harness.bodies(f.receiver.id)).toEqual([['unrelated']]);
    const clientId = randomUUID();
    const original = await f.sendNotice({ clientId });
    await f.sendNotice({ clientId });
    expect(
      (
        await f.tool(f.alice, 'send_message', {
          clientId,
          body: 'check this',
          channelId: f.address,
        })
      ).isError,
    ).toBe(true);
    expect(await f.notices()).toHaveLength(0);
    f.harness.latest(f.receiver.id).complete();
    await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(2);
    expect(await f.notices()).toHaveLength(0);
    const runId = (await f.detail(f.receiver)).runs.find((run) => run.status === 'active')!.id;
    await f.finish(f.receiver, 2);
    await expect.poll(() => f.harness.bodies(f.sender.id).length).toBe(1);
    expect(f.input(f.sender)).toContain('from: system, type: "turn_end"');
    expect(f.input(f.sender)).toContain('source_channel: "' + original.channelId + '"');
    expect(f.input(f.sender)).toContain('source_seq: ' + original.seq);
    expect(f.input(f.sender)).toContain(runId);
    expect(await f.notices()).toMatchObject([
      {
        sourceMeta: {
          turnEnd: {
            channelId: original.channelId,
            seq: original.seq,
            agentId: f.receiver.id,
            runId,
            status: 'completed',
          },
        },
      },
    ]);
    await f.sendNotice({ clientId });
    f.harness.latest(f.receiver.id).complete();
    await f.finish(f.sender, 1);
    expect(await f.notices()).toHaveLength(1);
    expect(f.harness.bodies(f.receiver.id).length).toBe(2);
    expect((await f.history(original.channelId)).length).toBe(2);
  });
  it.each(['receive_messages', 'read_messages'])(
    'binds %s to the current run and never rebinds an already seen message',
    async (tool) => {
      const f = await pair();
      await f.send(f.alice, f.address, 'working');
      await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(1);
      const original = await f.sendNotice();
      const runId = (await f.detail(f.receiver)).runs[0]!.id;
      expect(await f.ok(f.bob, tool, { channelId: original.channelId })).toContain('check this');
      expect(await f.notices()).toHaveLength(0);
      await f.finish(f.receiver, 1);
      await expect.poll(f.notices).toHaveLength(1);
      expect((await f.notices())[0]?.sourceMeta?.turnEnd?.runId).toBe(runId);
      await f.send(f.alice, f.address, 'another');
      await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(2);
      await f.ok(f.bob, 'read_messages', { channelId: original.channelId });
      await f.finish(f.receiver, 2);
      expect(await f.notices()).toHaveLength(1);
    },
  );
  it('keeps the initiating turn while an MCP response finishes preparing its content', async () => {
    const f = await pair();
    await f.send(f.alice, f.address, 'working');
    await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(1);
    const runId = (await f.detail(f.receiver)).runs[0]!.id;
    const { channelId } = await f.sendNotice();
    const runtime = f.app.isles.runtime;
    await runtime.receiveWithContent(f.receiver.id, { channelId, limit: 1 }, async (page) => {
      expect(page.input[0]?.messages[0]?.body).toBe('check this');
      f.harness.latest(f.receiver.id).complete();
      expect(await f.notices()).toHaveLength(0);
    });
    await expect.poll(f.notices).toHaveLength(1);
    expect((await f.notices())[0]?.sourceMeta?.turnEnd?.runId).toBe(runId);
    expect(f.harness.bodies(f.receiver.id).length).toBe(1);
  });
  it('waits for a late steer ACK even when the turn finished first', async () => {
    const f = await pair(true);
    await f.send(f.alice, f.address, 'first');
    await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(1);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.harness.onSteer = () => hold;
    try {
      await f.sendNotice();
      await expect.poll(() => f.harness.steers.length).toBe(1);
      f.harness.latest(f.receiver.id).complete();
      expect(await f.notices()).toHaveLength(0);
    } finally {
      release();
    }
    await expect.poll(f.notices).toHaveLength(1);
    expect(f.harness.bodies(f.receiver.id).length).toBe(1);
    expect((await f.notices())[0]?.sourceMeta?.turnEnd?.status).toBe('completed');
  });
  it('notifies on each group recipient separately and preserves notices while the sender is stopped', async () => {
    const f = await pair();
    const third = await f.create('Carol');
    const group = await f.api(
      'POST',
      '/api/channels',
      { name: 'Room', memberIds: [f.sender.id, f.receiver.id, third.id] },
      201,
    );
    await f.sendNotice({ channelId: group.id });
    const original = (await f.history(group.id)).map((message) => message.seq);
    await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(1);
    await expect.poll(() => f.harness.bodies(third.id).length).toBe(1);
    await f.api('POST', '/api/agents/' + f.sender.id + '/stop');
    await f.api('POST', '/api/agents/' + f.receiver.id + '/stop');
    f.harness.latest(third.id).complete('failed');
    await expect.poll(f.notices).toHaveLength(2);
    expect((await f.notices()).map((m) => m.sourceMeta?.turnEnd)).toMatchObject([
      { agentId: f.receiver.id, status: 'interrupted' },
      { agentId: third.id, status: 'failed' },
    ]);
    expect(f.harness.bodies(f.sender.id)).toHaveLength(0);
    await f.api('POST', '/api/agents/' + f.sender.id + '/resume');
    await f.finish(f.sender, 1);
    expect(f.input(f.sender).match(/type: "turn_end"/g)).toHaveLength(2);
    expect((await f.history(group.id)).map((message) => message.seq)).toEqual(original);
  });
  it('ignores background activity and never wakes a deleted sender', async () => {
    const f = await pair();
    await f.sendNotice();
    await expect.poll(() => f.harness.bodies(f.receiver.id).length).toBe(1);
    const store = f.app.isles.store;
    const bg = store.runs.observe(f.receiver.id, 'different-session', 'different-turn');
    store.runs.finish(bg.id, 'completed', 'unknown');
    expect(await f.notices()).toHaveLength(0);
    await f.api('DELETE', '/api/agents/' + f.sender.id);
    await f.finish(f.receiver, 1);
    expect(await f.notices()).toHaveLength(0);
  });
});
