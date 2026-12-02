import type { Delivery } from '@isles/contracts';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { channelMembers, channels, deliveries, events } from '../src/storage/schema.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups.length = 0;
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'isles-group-deletion-'));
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
    });
    return store.agents.get(agent.id);
  };
  const say = (channelId: string, body: string) =>
    store.messages.save(channelId, { type: 'admin' }, { body, clientId: randomUUID() });
  return { store, open, create, say };
}

describe('group logical deletion', () => {
  it('atomically retires only the group while preserving native runs, questions, authors and files', () => {
    const { store, create, say } = fixture();
    const a = create('A');
    const b = create('B');
    const group = store.channels.createGroup('admin', '删除的群', [a.id, b.id]);
    const outside = store.channels.createGroup('admin', '保留的群', [a.id, b.id]);
    say(group.id, '群输入');
    say(a.channelId, '私聊输入');
    say(outside.id, '其他群输入');
    const run = store.runs.start(a.id, a.threadId!)!.run;
    store.runs.accept(run.id, 'native-turn');
    store.runs.updateItems(run.id, [
      {
        id: 'reasoning',
        type: 'reasoning',
        status: 'completed',
        text: '保留原生记录',
      },
    ]);
    const question = store.questions.create(a.id, run.id, 'native-turn', 1, [
      {
        id: 'choice',
        header: '选择',
        question: '继续吗？',
        options: [],
        isOther: false,
        isSecret: false,
        multiSelect: false,
      },
    ]);
    const authored = store.messages.save(
      group.id,
      { type: 'agent', id: a.id },
      { body: '保留作者', clientId: 'authored' },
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
        .set({ ...delivery, runId: run.id, turnId: 'native-turn' })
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
    const file = join(a.workspace, 'history.txt');
    writeFileSync(file, 'keep workspace');
    const beforeAgents = store.agents.list(true);
    const beforeRun = store.runs.get(run.id);
    const beforePrivate = store.views.channelDetail(a.channelId);
    const beforeOutside = store.views.channelDetail(outside.id);
    const beforeSeq = store.channels.get(group.id).nextMessageSeq;
    const cursor = store.cursor();
    const observations: unknown[] = [];
    const unsubscribe = store.subscribe(() => {
      const channel = store.channels.public(group.id);
      observations.push({
        paused: channel.paused,
        members: channel.members,
        deletedAt: channel.deletedAt,
        pending: store.database.db
          .select()
          .from(deliveries)
          .where(eq(deliveries.channelId, group.id))
          .all()
          .some((d) => ['pending', 'folded', 'in_flight'].includes(d.status)),
      });
    });

    const deleted = store.channels.deleteGroup(group.id);
    unsubscribe();
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations)
      expect(observation).toEqual({
        paused: true,
        members: [],
        deletedAt: deleted.deletedAt,
        pending: false,
      });
    expect(deleted).toMatchObject({
      id: group.id,
      name: group.name,
      paused: true,
      members: [],
      deletedAt: expect.any(String),
    });
    expect(store.channels.list().map((c) => c.id)).not.toContain(group.id);
    expect(store.channels.list(true).map((c) => c.id)).toContain(group.id);
    for (const agent of [a, b])
      expect(
        store.channels
          .forAgent(agent.id)
          .map((c) => c.id)
          .sort(),
      ).toEqual([agent.channelId, store.channels.selfChannelId(agent.id), outside.id].sort());
    expect(store.channels.public(a.channelId).deletedAt).toBeNull();
    expect(store.agents.list(true)).toEqual(beforeAgents);
    expect(store.runs.get(run.id)).toEqual(beforeRun);
    expect(store.questions.get(question).status).toBe('pending');
    expect(store.views.channelDetail(a.channelId)).toEqual({
      ...beforePrivate,
      cursor: store.cursor(),
    });
    expect(store.views.channelDetail(outside.id)).toEqual({
      ...beforeOutside,
      cursor: store.cursor(),
    });
    expect(store.messages.list(group.id).find((m) => m.seq === authored.seq)).toMatchObject({
      senderKind: 'agent',
      senderId: a.id,
      body: '保留作者',
    });
    expect(store.messages.list(group.id).at(-1)).toMatchObject({
      seq: beforeSeq,
      senderKind: 'system',
      body: 'Admin 删除了群聊，聊天历史已保留。',
      deliveries: expect.arrayContaining([
        expect.objectContaining({ agentId: a.id, status: 'dropped' }),
        expect.objectContaining({ agentId: b.id, status: 'dropped' }),
      ]),
    });
    expect(store.channels.get(group.id).nextMessageSeq).toBe(beforeSeq + 1);
    expect(readFileSync(file, 'utf8')).toBe('keep workspace');
    expect(store.agents.get(a.id).nativeHome).toBe(a.nativeHome);
    const deletionEvents = store.eventsAfter(cursor);
    expect(deletionEvents.find((e) => e.type === 'group_deleted')).toMatchObject({
      channelId: group.id,
    });
    expect(deleted.deletedAt).toBe(store.channels.get(group.id).deletedAt);
    expect(
      deletionEvents.filter((e) => e.type === 'delivery' && e.data.status === 'dropped'),
    ).toHaveLength(2);
    expect(deletionEvents.filter((e) => e.type === 'delivery')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channelId: group.id,
          agentId: a.id,
          data: expect.objectContaining({ status: 'dropped' }),
        }),
        expect.objectContaining({
          channelId: group.id,
          agentId: b.id,
          data: expect.objectContaining({ status: 'dropped' }),
        }),
      ]),
    );

    store.runs.finish(run.id, 'completed', 'unknown');
    for (const [index, message] of seeded.entries()) {
      const delivery = store.database.db
        .select()
        .from(deliveries)
        .where(
          and(
            eq(deliveries.agentId, a.id),
            eq(deliveries.channelId, group.id),
            eq(deliveries.seq, message.seq),
          ),
        )
        .get()!;
      expect(delivery).toMatchObject({
        status: index < 4 ? 'dropped' : states[index]!.status,
        runId: run.id,
        turnId: 'native-turn',
      });
    }
    expect(store.runs.get(run.id)).toMatchObject({
      status: 'completed',
      threadId: a.threadId,
      inputs: beforeRun.inputs,
      items: beforeRun.items,
    });
    expect(store.messages.list(a.channelId)[0]!.deliveries).toMatchObject([
      { agentId: a.id, status: 'seen' },
    ]);
    expect(
      store.eventsAfter(deletionEvents.at(-1)!.id).filter((e) => e.type === 'delivery'),
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ channelId: group.id })]));
  });

  it('keeps deleted history read-only before deduplication and rejects all group mutations', () => {
    const { store, create } = fixture();
    const a = create('A');
    const group = store.channels.createGroup('admin', '群', [a.id]);
    const input = { body: '原始输入', clientId: 'same-id' };
    store.messages.save(group.id, { type: 'admin' }, input);
    store.channels.deleteGroup(group.id);
    const cursor = store.cursor();
    for (const operation of [
      () => store.channels.update(group.id, { name: '新名称' }),
      () => store.channels.update(group.id, { paused: true }),
      () => store.channels.update(group.id, { paused: false }),
      () => store.channels.addMembers(group.id, 'admin', [a.id]),
      () => store.channels.addMembers(group.id, a.id, []),
      () => store.channels.removeMember(group.id, a.id),
    ])
      expect(operation).toThrow(
        expect.objectContaining({ statusCode: 410, message: '群聊已删除' }),
      );
    for (const sender of [{ type: 'admin' as const }, { type: 'agent' as const, id: a.id }])
      expect(() => store.messages.save(group.id, sender, input)).toThrow(
        expect.objectContaining({ statusCode: 409, message: '群聊已删除，历史只读' }),
      );
    expect(() => store.channels.deleteGroup(a.channelId)).toThrow(
      expect.objectContaining({ statusCode: 400, message: '请选择 Isles 群聊' }),
    );
    expect(() => store.channels.deleteGroup('missing')).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(store.views.channelDetail(group.id).messages).toHaveLength(3);
    expect(store.cursor()).toBe(cursor);
  });

  it('is idempotent and remains deleted across reopening, boot and stale scheduling records', () => {
    const { store, open, create, say } = fixture();
    const a = create('A');
    const group = store.channels.createGroup('admin', '群', [a.id]);
    const message = say(group.id, '群输入');
    say(a.channelId, '私聊输入');
    const run = store.runs.start(a.id, a.threadId!)!.run;
    const deleted = store.channels.deleteGroup(group.id);
    const cursor = store.cursor();
    expect(store.channels.deleteGroup(group.id)).toEqual(deleted);
    expect(store.cursor()).toBe(cursor);
    store.database.sqlite.close();
    const reopened = open();
    reopened.runs.recoverOnBoot();
    expect(reopened.channels.public(group.id)).toEqual(deleted);
    expect(reopened.runs.get(run.id)).toMatchObject({ status: 'unknown', threadId: a.threadId });
    expect(
      reopened.messages.list(group.id).find((m) => m.seq === message.seq)!.deliveries,
    ).toMatchObject([{ agentId: a.id, status: 'dropped' }]);
    expect(reopened.messages.list(a.channelId)[0]!.deliveries).toMatchObject([
      { agentId: a.id, status: 'unknown' },
    ]);

    // A marker is authoritative even if stale callback/data bypasses normal domain mutations.
    reopened.database.db
      .insert(channelMembers)
      .values({
        channelId: group.id,
        participantId: a.id,
        addedBy: 'admin',
        joinedAt: new Date().toISOString(),
      })
      .run();
    reopened.database.db
      .update(channels)
      .set({ paused: false })
      .where(eq(channels.id, group.id))
      .run();
    reopened.database.db
      .update(deliveries)
      .set({ status: 'pending' })
      .where(eq(deliveries.channelId, group.id))
      .run();
    // The deletion marker lives on the channel row, independent of replayable SSE history.
    reopened.database.db.delete(events).run();
    expect(reopened.channels.deletedAt(group.id)).toBe(deleted.deletedAt);
    expect(reopened.channels.list().map((c) => c.id)).not.toContain(group.id);
    expect(
      reopened.channels
        .forAgent(a.id)
        .map((c) => c.id)
        .sort(),
    ).toEqual([a.channelId, reopened.channels.selfChannelId(a.id)].sort());
    expect(reopened.inputs.hasPendingMessages(a.id)).toBe(false);
    expect(reopened.runs.start(a.id, a.threadId!)).toBeUndefined();
    expect(reopened.deliveries.receive(a.id, { limit: 10 })).toEqual({ input: [], hasMore: false });
    expect(reopened.deliveries.receive(a.id, { channelId: group.id, limit: 10 })).toEqual({
      input: [],
      hasMore: false,
    });
    reopened.deliveries.markReceived(a.id, [message]);
    expect(
      reopened.messages.list(group.id).find((m) => m.seq === message.seq)!.deliveries,
    ).toMatchObject([{ agentId: a.id, status: 'pending' }]);
  });

  it('rolls back every deletion change if the durable marker cannot be stored', () => {
    const { store, create, say } = fixture();
    const a = create('A');
    const group = store.channels.createGroup('admin', '群', [a.id]);
    say(group.id, '待处理');
    const before = store.views.channelDetail(group.id);
    store.database.sqlite.exec(`
      CREATE TRIGGER reject_group_deletion BEFORE INSERT ON events
      WHEN NEW.type = 'group_deleted'
      BEGIN SELECT RAISE(ABORT, 'test marker failure'); END;
    `);
    const observed: unknown[] = [];
    const unsubscribe = store.subscribe((event) => observed.push(event));
    expect(() => store.channels.deleteGroup(group.id)).toThrow('test marker failure');
    unsubscribe();
    expect(observed).toEqual([]);
    expect(store.views.channelDetail(group.id)).toEqual(before);
    expect(store.channels.deletedAt(group.id)).toBeNull();
    expect(store.channels.get(group.id).nextMessageSeq).toBe(3);
    expect(store.inputs.hasPendingMessages(a.id)).toBe(true);
  });
});
