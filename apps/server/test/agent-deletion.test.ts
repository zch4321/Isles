import type { Delivery } from '@isles/contracts';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { deliveries, runs } from '../src/storage/schema.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups.length = 0;
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'isles-agent-deletion-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => {
    const database = openDatabase(join(dir, 'data'));
    cleanups.push(() => {
      if (database.sqlite.open) database.sqlite.close();
    });
    return new Store(database, join(dir, 'workspace'));
  };
  const store = open();
  const create = (name: string) => {
    const agent = store.agents.create({
      harness: 'codex',
      name,
      model: 'test-model',
      reasoningEffort: 'high',
      permissions: { createGroups: true },
      nativeHome: join(dir, 'native'),
    });
    store.agents.update(agent.id, {
      lifecycle: 'active',
      health: 'ok',
      threadId: `thread-${agent.id}`,
      threadCreationAttempted: true,
    });
    return store.agents.get(agent.id);
  };
  const say = (channelId: string, body: string) =>
    store.messages.save(channelId, { type: 'admin' }, { body, clientId: randomUUID() });
  return { dir, store, open, create, say };
}

describe('Agent logical deletion', () => {
  it('removes memberships, cancels unfinished deliveries, expires questions and preserves history and files', () => {
    const { store, create, say } = fixture();
    const a = create('历史成员');
    const b = create('保留成员');
    const group = store.channels.createGroup('admin', '讨论', [a.id, b.id]);
    const outside = store.channels.createGroup('admin', '未加入', [b.id]);
    const privateMessage = say(a.channelId, '待执行的私聊');
    const run = store.runs.start(a.id, a.threadId!)!.run;
    store.runs.accept(run.id, 'turn-1');
    store.runs.updateItems(run.id, [
      {
        id: 'item-1',
        type: 'reasoning',
        status: 'completed',
        text: '记录',
      },
    ]);
    const question = store.questions.create(a.id, run.id, 'turn-1', 1, [
      {
        id: 'choice',
        header: '决定',
        question: '选一个',
        options: [],
        isOther: false,
        isSecret: false,
        multiSelect: false,
      },
    ]);
    const authored = store.messages.save(
      group.id,
      { type: 'agent', id: a.id },
      { body: '历史发言', clientId: 'authored' },
    );
    const states: Pick<Delivery, 'status' | 'mode'>[] = [
      { status: 'pending' },
      { status: 'folded' },
      { status: 'in_flight', mode: 'turn' },
      { status: 'in_flight', mode: 'steer' },
      { status: 'seen', mode: 'accepted' },
      { status: 'seen', mode: 'mcp' },
      { status: 'rejected' },
      { status: 'unknown' },
      { status: 'dropped' },
    ];
    const seeded = states.map((delivery) => {
      const message = say(group.id, delivery.status);
      store.database.db
        .update(deliveries)
        .set(delivery)
        .where(
          and(
            eq(deliveries.agentId, a.id),
            eq(deliveries.channelId, group.id),
            eq(deliveries.seq, message.seq),
          ),
        )
        .run();
      return message;
    });
    mkdirSync(a.workspace, { recursive: true });
    const file = join(a.workspace, 'retained.txt');
    writeFileSync(file, 'keep this workspace');
    const outsideBefore = store.messages.list(outside.id);
    const cursor = store.cursor();
    const observations: unknown[] = [];
    const unsubscribe = store.subscribe(() => {
      // Observers see the complete deletion after the transaction commits.
      observations.push({
        lifecycle: store.agents.get(a.id).lifecycle,
        channels: store.channels.forAgent(a.id),
        questionStatus: store.questions.get(question).status,
      });
    });

    expect(store.agents.delete(a.id)).toMatchObject({
      id: a.id,
      name: a.name,
      lifecycle: 'deleted',
      control: 'stopped',
      permissions: { createGroups: false },
      error: null,
      threadId: a.threadId,
      workspace: a.workspace,
    });
    unsubscribe();
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations)
      expect(observation).toEqual({
        lifecycle: 'deleted',
        channels: [],
        questionStatus: 'expired',
      });
    expect(store.agents.list().map((agent) => agent.id)).toEqual([b.id]);
    expect(store.agents.list(true).map((agent) => agent.id)).toEqual([a.id, b.id]);
    expect(store.channels.memberIds(a.channelId)).toEqual([]);
    expect(store.channels.memberIds(group.id)).toEqual([b.id]);
    expect(store.messages.list(a.channelId)).toMatchObject([
      {
        seq: privateMessage.seq,
        body: privateMessage.body,
        deliveries: [{ agentId: a.id, status: 'seen', mode: 'accepted' }],
      },
    ]);
    expect(store.messages.list(group.id).find((m) => m.seq === authored.seq)).toEqual(authored);
    for (const [index, message] of seeded.entries()) {
      const expected = index < 4 ? 'dropped' : states[index]!.status;
      expect(
        store.messages.list(group.id).find((m) => m.seq === message.seq)!.deliveries,
      ).toContainEqual(expect.objectContaining({ agentId: a.id, status: expected }));
    }
    expect(store.messages.list(group.id).at(-1)).toMatchObject({
      senderKind: 'system',
      body: 'Admin 删除了 历史成员，该 Agent 已退出群聊。',
      deliveries: [{ agentId: b.id, status: 'pending' }],
    });
    expect(store.messages.list(outside.id)).toEqual(outsideBefore);
    expect(store.views.agentDetail(a.id)).toMatchObject({
      agent: { lifecycle: 'deleted' },
      runs: [{ id: run.id, status: 'interrupted', items: [{ id: 'item-1', text: '记录' }] }],
      questions: [],
    });
    expect(store.questions.get(question).status).toBe('expired');
    expect(readFileSync(file, 'utf8')).toBe('keep this workspace');
    expect(store.agents.get(a.id).nativeHome).toBe(a.nativeHome);
    expect(store.eventsAfter(cursor)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'agent',
          agentId: a.id,
          data: {
            lifecycle: 'deleted',
            control: 'stopped',
            health: 'ok',
            permissions: { createGroups: false, createAgents: false, createEventSources: false },
            error: null,
          },
        }),
        expect.objectContaining({ type: 'channel', agentId: a.id, channelId: group.id }),
        expect.objectContaining({
          type: 'delivery',
          agentId: a.id,
          channelId: group.id,
          data: expect.objectContaining({ status: 'dropped' }),
        }),
        expect.objectContaining({
          type: 'question',
          agentId: a.id,
          data: expect.objectContaining({ status: 'expired' }),
        }),
      ]),
    );
  });

  it('keeps deletion notices readable without waking the remaining group members', () => {
    const { store, create } = fixture();
    const a = create('A');
    const b = create('B');
    const group = store.channels.createGroup('admin', '群', [a.id, b.id]);
    store.agents.delete(a.id);
    expect(store.inputs.hasPendingMessages(a.id)).toBe(false);
    expect(store.inputs.hasPendingMessages(b.id)).toBe(false);
    expect(
      store.deliveries.receive(b.id, { channelId: group.id, limit: 10 }).input[0]!.messages,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: 'Admin 删除了 A，该 Agent 已退出群聊。' }),
      ]),
    );
    expect(store.runs.start(a.id, a.threadId!)).toBeUndefined();
  });

  it('rejects deleted private-chat writes and new group memberships while history remains readable', () => {
    const { store, create, say } = fixture();
    const a = create('A');
    const b = create('B');
    const before = say(a.channelId, '保留历史');
    const group = store.channels.createGroup('admin', '群', [b.id]);
    store.agents.delete(a.id);
    for (const sender of [{ type: 'admin' as const }, { type: 'agent' as const, id: a.id }])
      expect(() =>
        store.messages.save(a.channelId, sender, { body: '拒绝', clientId: 'after' }),
      ).toThrow('私聊历史只读');
    expect(() => store.channels.createGroup('admin', '拒绝', [a.id])).toThrow(
      '只能添加已有的 Agent',
    );
    expect(() => store.channels.createGroup(a.id, '拒绝', [b.id])).toThrow('只能添加已有的 Agent');
    expect(() => store.channels.addMembers(group.id, 'admin', [a.id])).toThrow(
      '只能添加已有的 Agent',
    );
    expect(() =>
      store.agents.update(a.id, { lifecycle: 'active', health: 'ok', control: 'running' }),
    ).toThrow('该 Agent 已删除');
    expect(() =>
      store.messages.save(
        group.id,
        { type: 'agent', id: a.id },
        { body: '拒绝', clientId: 'group' },
      ),
    ).toThrow('只能在自己所在的频道发言');
    expect(store.views.channelDetail(a.channelId).messages).toMatchObject([{ body: before.body }]);
    expect(store.agents.public(a.id).name).toBe('A');
  });

  it('is idempotent and survives reopening and boot recovery without restoring deleted Agents', () => {
    const { store, open, create, say } = fixture();
    const a = create('A');
    say(a.channelId, '运行记录');
    const run = store.runs.start(a.id, a.threadId!)!.run;
    const deleted = store.agents.delete(a.id);
    const cursor = store.cursor();
    expect(store.agents.delete(a.id)).toEqual(deleted);
    expect(store.cursor()).toBe(cursor);
    // Simulate a stale active run from an interrupted callback; boot must not resurrect identity.
    store.database.db
      .update(runs)
      .set({ status: 'active', phase: 'running', finishedAt: null })
      .where(eq(runs.id, run.id))
      .run();
    store.database.sqlite.close();
    const reopened = open();
    reopened.runs.recoverOnBoot();
    expect(reopened.agents.public(a.id)).toEqual(deleted);
    expect(reopened.runs.get(run.id)).toMatchObject({ status: 'interrupted' });
    expect(reopened.runs.get(run.id).finishedAt).not.toBeNull();
    expect(reopened.agents.list()).toEqual([]);
    expect(reopened.channels.memberIds(a.channelId)).toEqual([]);
    expect(reopened.inputs.hasPendingMessages(a.id)).toBe(false);
    expect(reopened.messages.list(a.channelId)[0]!.deliveries).toMatchObject([
      { agentId: a.id, status: 'dropped' },
    ]);
  });

  it('rolls the entire deletion back when an event cannot be stored', () => {
    const { store, create, say } = fixture();
    const a = create('A');
    const group = store.channels.createGroup('admin', '群', [a.id]);
    say(a.channelId, '待处理');
    const before = store.agents.public(a.id);
    const cursor = store.cursor();
    store.database.sqlite.exec(`
      CREATE TRIGGER reject_deletion_event BEFORE INSERT ON events
      WHEN NEW.type = 'agent' AND json_extract(NEW.data, '$.lifecycle') = 'deleted'
      BEGIN SELECT RAISE(ABORT, 'test event failure'); END;
    `);
    expect(() => store.agents.delete(a.id)).toThrow('test event failure');
    expect(store.agents.public(a.id)).toEqual(before);
    expect(store.channels.memberIds(a.channelId)).toEqual([a.id]);
    expect(store.channels.memberIds(group.id)).toEqual([a.id]);
    expect(store.messages.list(a.channelId)[0]!.deliveries).toMatchObject([
      { agentId: a.id, status: 'pending' },
    ]);
    expect(store.messages.list(group.id)).toHaveLength(1);
    expect(store.cursor()).toBe(cursor);
  });
});
