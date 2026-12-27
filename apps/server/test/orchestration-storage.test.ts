import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Directory } from '../src/core/directory.js';
import { messageLabelsFor } from '../src/runtime/envelope.js';
import { openDatabase } from '../src/storage/database.js';
import { deliveries } from '../src/storage/schema.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups.length = 0;
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'isles-orchestration-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const database = openDatabase(join(dir, 'data'));
  cleanups.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  const store = new Store(database, join(dir, 'workspace'));
  const directory = new Directory(store);
  const create = (name: string, role = '') => {
    const agent = store.agents.create({
      harness: 'codex',
      name,
      role,
      model: 'test-model',
      reasoningEffort: 'high',
      permissions: { createGroups: false },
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
  const say = (channelId: string, agentId: string, body: string) =>
    store.messages.save(
      channelId,
      { type: 'agent', id: agentId },
      { body, clientId: randomUUID() },
    );
  return { dir, store, directory, create, say };
}

const question = {
  id: 'choice',
  header: '决定',
  question: '选一个',
  options: [],
  isOther: false,
  isSecret: false,
  multiSelect: false,
};

describe('Agent presence and contacts', () => {
  it('projects the six states in priority order from the signals behind the UI status', () => {
    const { store, directory, create } = fixture();
    const [idle, busy, waiting, starting, stopped, error] = [
      'idle',
      'busy',
      'waiting',
      'starting',
      'stopped',
      'error',
    ].map((name) => create(name));
    const run = (agentId: string, threadId: string) =>
      store.runs.start(agentId, threadId) ??
      (() => {
        store.messages.save(
          store.agents.get(agentId).channelId,
          { type: 'admin' },
          { body: '开始', clientId: randomUUID() },
        );
        return store.runs.start(agentId, threadId)!;
      })();
    run(busy!.id, busy!.threadId!);
    const waitingRun = run(waiting!.id, waiting!.threadId!).run;
    store.questions.create(waiting!.id, waitingRun.id, 'turn', 1, [question]);
    store.agents.update(starting!.id, { health: 'recovering' });
    store.agents.update(stopped!.id, { control: 'stopped' });
    store.agents.update(error!.id, { health: 'error', error: 'Codex 登录已过期' });
    const status = (id: string) => directory.presence(store.agents.get(id));
    expect(status(idle!.id)).toEqual({ status: 'idle' });
    expect(status(busy!.id)).toEqual({ status: 'busy' });
    expect(status(waiting!.id)).toEqual({ status: 'waiting' });
    expect(status(starting!.id)).toEqual({ status: 'starting' });
    expect(status(stopped!.id)).toEqual({ status: 'stopped' });
    expect(status(error!.id)).toEqual({ status: 'error', detail: 'Codex 登录已过期' });
    expect(
      Object.fromEntries(
        [idle, busy, waiting, starting, stopped, error].map((agent) => [
          agent!.name,
          store.agents.public(agent!.id).onlineStatus,
        ]),
      ),
    ).toEqual({
      idle: 'idle',
      busy: 'busy',
      waiting: 'waiting_for_user',
      starting: 'starting',
      stopped: 'stopped',
      error: 'needs_attention',
    });

    // Order: starting > error > stopped > waiting > busy.
    store.agents.update(waiting!.id, { control: 'stopped' });
    expect(status(waiting!.id).status).toBe('stopped');
    store.agents.update(waiting!.id, { health: 'error', error: '连接中断' });
    expect(status(waiting!.id).status).toBe('error');
    store.agents.update(waiting!.id, { health: 'recovering', error: null });
    expect(status(waiting!.id).status).toBe('starting');
    store.agents.update(busy!.id, { control: 'stopped' });
    expect(status(busy!.id).status).toBe('stopped');
  });

  it('shows unresolved deliveries as needs-attention in the UI while Agents still see idle', () => {
    const { store, directory, create, say } = fixture();
    const a = create('Alice');
    const b = create('Bob');
    const chat = store.channels.ensureAgentDirect(a.id, b.id);
    const message = say(chat.id, a.id, '你好');
    store.db
      .update(deliveries)
      .set({ status: 'unknown' })
      .where(and(eq(deliveries.agentId, b.id), eq(deliveries.seq, message.seq)))
      .run();
    expect(store.agents.public(b.id).onlineStatus).toBe('needs_attention');
    expect(directory.presence(store.agents.get(b.id))).toEqual({ status: 'idle' });
  });

  it('lists Admin and existing Agents with roles, direct chats and the caller marker', () => {
    const { store, directory, create } = fixture();
    const a = create('Alice', '项目协调');
    const b = create('Bob', '代码评审');
    const c = create('Carol');
    store.agents.update(c.id, { health: 'error', error: '登录已过期' });
    const gone = create('Gone');
    store.agents.delete(gone.id);
    const chat = store.channels.ensureAgentDirect(a.id, b.id);
    const contacts = directory.contacts(a.id);
    expect(contacts[0]).toEqual({ id: 'admin', kind: 'admin', name: 'Admin' });
    expect(contacts.map(({ id }) => id)).toEqual(['admin', a.id, b.id, c.id]);
    expect(contacts[1]).toEqual({
      id: a.id,
      kind: 'agent',
      name: 'Alice',
      role: '项目协调',
      instructions: '',
      reasoningEffort: 'high',
      tools: [],
      skills: [],
      harness: 'codex',
      model: 'test-model',
      createdBy: 'admin',
      status: 'idle',
      you: true,
    });
    expect(contacts[2]).toMatchObject({
      role: '代码评审',
      status: 'idle',
      directChannelId: chat.id,
    });
    expect(contacts[2]).not.toHaveProperty('you');
    expect(contacts[3]).toMatchObject({ status: 'error', detail: '登录已过期', role: '' });
    expect(contacts[3]).not.toHaveProperty('directChannelId');
    expect(directory.contacts(c.id).find(({ id }) => id === a.id)).not.toHaveProperty(
      'directChannelId',
    );
  });
});

describe('creation tree', () => {
  it('walks live branches once, preserving the creator and each private channel', () => {
    const { store, create } = fixture();
    const root = create('Lead');
    const child = (name: string, createdBy: string) =>
      store.agents.create({
        name,
        createdBy,
        harness: 'codex',
        model: 'test-model',
        reasoningEffort: 'high',
        nativeHome: 'test',
      });
    const a = child('A', root.id);
    const b = child('B', root.id);
    const grandchild = child('C', a.id);
    create('Outside');
    expect(store.agents.subtree(root.id)).toEqual([root, a, b, grandchild]);
    store.agents.update(root.id, { name: 'Coordinator' });
    expect(store.agents.children(root.id).map((member) => member.creatorName)).toEqual([
      'Coordinator',
      'Coordinator',
    ]);
    store.agents.delete(a.id);
    expect(store.agents.subtree(root.id).map((agent) => agent.id)).toEqual([root.id, b.id]);
    expect(() => store.agents.subtree(a.id)).toThrow('已删除');
    expect(store.agents.get(grandchild.id).channelId).toBe(grandchild.channelId);
  });
});

describe('Agent direct chats', () => {
  it('creates one chat per Agent pair and keeps it apart from the chat with Admin', () => {
    const { store, create } = fixture();
    const a = create('Alice');
    const b = create('Bob');
    const [low, high] = a.id < b.id ? [a, b] : [b, a];
    const chat = store.channels.ensureAgentDirect(high.id, low.id);
    expect(chat).toMatchObject({
      platform: 'isles',
      kind: 'direct',
      agentId: low.id,
      peerAgentId: high.id,
      name: `${low.name} · ${high.name}`,
      createdBy: high.id,
    });
    expect(store.channels.ensureAgentDirect(low.id, high.id).id).toBe(chat.id);
    expect(store.channels.public(chat.id).members.map(({ participant }) => participant.id)).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
    expect(store.channels.public(chat.id).members).toHaveLength(2);
    expect(store.agents.get(a.id).channelId).toBe(a.channelId);
    expect(store.agents.get(b.id).channelId).toBe(b.channelId);
    expect(store.channels.isMember(chat.id, 'admin')).toBe(false);

    const sqlite = store.database.sqlite;
    const insert = (agentId: string, peerAgentId: string | null) =>
      sqlite
        .prepare(
          `insert into channels (id, platform, kind, name, agent_id, peer_agent_id, created_by, created_at, updated_at)
           values (?, 'isles', 'direct', 'x', ?, ?, 'admin', 'now', 'now')`,
        )
        .run(randomUUID(), agentId, peerAgentId);
    expect(() => insert(low.id, high.id)).toThrow(/UNIQUE/);
    expect(() => insert(high.id, low.id)).toThrow(/CHECK/);
    expect(() => insert(a.id, null)).toThrow(/UNIQUE/);
  });

  it('rejects self, unknown and deleted targets, and reading never creates a chat', () => {
    const { store, create } = fixture();
    const a = create('Alice');
    const b = create('Bob');
    expect(() => store.channels.ensureAgentDirect(a.id, a.id)).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    expect(() => store.channels.ensureAgentDirect(a.id, randomUUID())).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(() => store.channels.requireAgentDirect(a.id, b.id)).toThrow(
      expect.objectContaining({ statusCode: 404, message: '发送第一条消息后建立私聊' }),
    );
    expect(store.channels.findAgentDirect(a.id, b.id)).toBeNull();
    const chat = store.channels.ensureAgentDirect(a.id, b.id);
    expect(store.channels.requireAgentDirect(b.id, a.id).id).toBe(chat.id);
    store.agents.delete(b.id);
    expect(() => store.channels.ensureAgentDirect(a.id, b.id)).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
  });

  it('labels the chat by the other Agent, with a short ID only for duplicate names', () => {
    const { store, create } = fixture();
    const alice = create('Alice');
    const bob = create('Bob');
    const sameName = create('Bob');
    const withBob = store.channels.ensureAgentDirect(alice.id, bob.id);
    const withSame = store.channels.ensureAgentDirect(alice.id, sameName.id);
    const labels = messageLabelsFor(store, alice.id);
    const suffix = (id: string) => id.replaceAll('-', '').slice(0, 8);
    expect(labels.channel(withBob.id)).toBe(`direct:"Bob"#${suffix(bob.id)}`);
    expect(labels.channel(withSame.id)).toBe(`direct:"Bob"#${suffix(sameName.id)}`);
    expect(labels.channel(alice.channelId)).toBe('private');
    expect(messageLabelsFor(store, bob.id).channel(withBob.id)).toBe('direct:"Alice"');
    expect(messageLabelsFor(store, bob.id).channel(bob.channelId)).toBe('private');
  });

  it('always wakes the other Agent, rejects Admin and strangers, and follows renames', () => {
    const { store, create, say } = fixture();
    const a = create('Alice');
    const b = create('Bob');
    const chat = store.channels.ensureAgentDirect(a.id, b.id);
    expect(() =>
      store.attention.set(
        b.id,
        chat.id,
        'mentions',
        new Date(Date.now() + 60_000).toISOString(),
        'agent',
      ),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() =>
      store.messages.save(chat.id, { type: 'admin' }, { body: '插话', clientId: 'x' }),
    ).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(() => say(chat.id, create('Carol').id, '外人')).toThrow(
      expect.objectContaining({ statusCode: 403 }),
    );
    say(chat.id, a.id, '请评审');
    expect(store.inputs.hasPendingMessages(b.id)).toBe(true);
    expect(store.inputs.hasPendingMessages(a.id)).toBe(false);
    store.channels.update(chat.id, { paused: true });
    expect(store.inputs.hasPendingMessages(b.id)).toBe(false);
    store.channels.update(chat.id, { paused: false });
    expect(store.inputs.hasPendingMessages(b.id)).toBe(true);

    store.agents.update(a.id, { name: 'Alicia' });
    const names = a.id < b.id ? ['Alicia', 'Bob'] : ['Bob', 'Alicia'];
    expect(store.channels.get(chat.id).name).toBe(names.join(' · '));
    expect(store.channels.get(a.channelId).name).toBe('Alicia');
  });

  it('turns the chat into read-only history when one of its Agents is deleted', () => {
    const { store, create, say } = fixture();
    const a = create('Alice');
    const b = create('Bob');
    const chat = store.channels.ensureAgentDirect(a.id, b.id);
    say(chat.id, a.id, '请评审');
    store.agents.delete(a.id);
    const closed = store.channels.get(chat.id);
    expect(closed.deletedAt).not.toBeNull();
    expect(store.channels.public(chat.id).members).toHaveLength(2);
    expect(() => store.channels.writable(chat.id)).toThrow(
      expect.objectContaining({ statusCode: 409 }),
    );
    expect(store.inputs.hasPendingMessages(b.id)).toBe(false);
    expect(
      store.channels
        .labelChannels(b.id)
        .map(({ id }) => id)
        .sort(),
    ).toEqual([b.channelId, store.channels.selfChannelId(b.id)].sort());
    expect(store.messages.list(chat.id).map(({ body }) => body)).toEqual([
      '请评审',
      'Alice 已被删除，私聊历史只读。',
    ]);
    expect(() => store.channels.update(chat.id, { paused: true })).toThrow(
      expect.objectContaining({ statusCode: 410 }),
    );
    expect(store.channels.writable(b.channelId).id).toBe(b.channelId);
  });
});
