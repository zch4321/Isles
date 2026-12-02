import Database from 'better-sqlite3';
import { link, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { acquireDataLock } from '../src/storage/lock.js';
import {
  agents,
  channelMembers,
  channels,
  deliveries,
  events,
  imageAssets,
  messages,
  participants,
  questions,
  runItems,
  runs,
} from '../src/storage/schema.js';

const cleanups: (() => unknown | Promise<unknown>)[] = [];
const time = '2026-10-03T00:00:00.000Z';

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

async function tempDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'isles-database-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture() {
  const dataDir = join(await tempDirectory(), 'data');
  const database = openDatabase(dataDir);
  database.db
    .insert(participants)
    .values(
      ['a', 'b', 'other', 'different-home'].map((id) => ({
        id,
        kind: 'agent' as const,
        displayName: id,
        createdAt: time,
        updatedAt: time,
      })),
    )
    .run();
  cleanups.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  return { ...database, dataDir };
}

function agent(id: string) {
  return {
    id,
    name: id,
    harness: 'codex',
    model: 'test-model',
    reasoningEffort: 'high',
    workspace: `workspace-${id}`,
    nativeHome: `home-${id}`,
    lifecycle: 'active' as const,
    createdAt: time,
    updatedAt: time,
  };
}

function group(id: string) {
  return {
    id,
    platform: 'isles',
    kind: 'group' as const,
    name: id,
    createdBy: 'admin',
    createdAt: time,
    updatedAt: time,
  };
}

function message(channelId: string, seq: number, clientId = `client-${seq}`) {
  return {
    channelId,
    seq,
    senderId: 'admin',
    body: `Message ${seq}`,
    clientId,
    createdAt: time,
  };
}

describe('database baseline', () => {
  it('physically replaces a verified pre-P1 database under the matching directory lock', async () => {
    const dataDir = await tempDirectory();
    const filename = join(dataDir, 'isles.sqlite');
    const legacy = new Database(filename);
    legacy.pragma('journal_mode = WAL');
    legacy.exec(`
      create table __drizzle_migrations (id serial primary key, hash text not null, created_at numeric);
      create table agents (id text primary key, desired_state text, status text);
      create table channel_members (channel_id text, agent_id text);
      create table channels (id text primary key, kind text);
      create table deliveries (status text);
      create table events (type text);
      create table image_assets (id text primary key);
      create table messages (channel_id text, seq integer, sender text);
      create table questions (id text primary key);
      create table run_items (run_id text);
      create table runs (status text);
      create table steer_batches (id text primary key);
      insert into agents values ('old-agent', 'running', 'ready');
    `);
    legacy
      .prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)')
      .run('dd7723c3922eb3c1507046327fffe6c76d4ad78dab9ae927c6f083634c3d5202', 1793259213562);
    legacy.close();
    const original = await stat(filename, { bigint: true });
    const unrelatedFile = join(dataDir, 'keep.txt');
    await writeFile(unrelatedFile, 'keep');
    expect(() => openDatabase(dataDir)).toThrow('独占锁');
    const foreignLock = acquireDataLock(join(dataDir, 'different-directory'));
    try {
      expect(() => openDatabase(dataDir, foreignLock)).toThrow('独占锁');
      expect((await stat(filename, { bigint: true })).ino).toBe(original.ino);
    } finally {
      foreignLock();
    }

    const release = acquireDataLock(dataDir);
    try {
      const reopened = openDatabase(dataDir, release);
      try {
        expect(reopened.db.select().from(agents).all()).toEqual([]);
        expect(reopened.db.select({ id: participants.id }).from(participants).all()).toEqual([
          { id: 'admin' },
          { id: 'system' },
        ]);
        expect(reopened.sqlite.pragma('foreign_key_check')).toEqual([]);
      } finally {
        reopened.sqlite.close();
      }
      expect((await stat(filename, { bigint: true })).ino).not.toBe(original.ino);
      expect(await readFile(unrelatedFile, 'utf8')).toBe('keep');
      expect((await readdir(dataDir)).filter((name) => name.startsWith('isles.sqlite'))).toEqual([
        'isles.sqlite',
      ]);
    } finally {
      release();
    }
  });

  it('preserves an unrelated database even when the directory ownership lock is held', async () => {
    const dataDir = await tempDirectory();
    const filename = join(dataDir, 'isles.sqlite');
    const original = new Database(filename);
    original.exec("create table unrelated (name text); insert into unrelated values ('keep')");
    original.close();
    const before = await readFile(filename);
    const release = acquireDataLock(dataDir);
    try {
      expect(() => openDatabase(dataDir, release)).toThrow('数据库标记');
      expect(await readFile(filename)).toEqual(before);
    } finally {
      release();
    }
  });

  it('rejects a hardlinked database path before opening it', async () => {
    const dataDir = await tempDirectory();
    const unrelated = join(dataDir, 'unrelated.sqlite');
    await writeFile(unrelated, 'keep');
    await link(unrelated, join(dataDir, 'isles.sqlite'));
    const release = acquireDataLock(dataDir);
    try {
      expect(() => openDatabase(dataDir, release)).toThrow('独立普通文件');
      expect(await readFile(unrelated, 'utf8')).toBe('keep');
    } finally {
      release();
    }
  });

  it('initializes the current schema in a new data directory', async () => {
    const { sqlite } = await fixture();
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all(),
    ).toEqual(
      [
        '__drizzle_migrations',
        'accounts',
        'admin_link_codes',
        'agents',
        'attention',
        'channel_account_memberships',
        'channel_members',
        'channels',
        'deliveries',
        'event_receipts',
        'event_sources',
        'events',
        'external_identities',
        'image_assets',
        'message_refs',
        'messages',
        'outbound_messages',
        'participants',
        'questions',
        'run_items',
        'runs',
        'steer_batches',
        'timers',
      ].map((name) => ({ name })),
    );
    expect(sqlite.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get()).toEqual({
      count: 1,
    });
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    const messageColumns = sqlite.pragma('table_info(messages)') as {
      name: string;
      type: string;
      pk: number;
    }[];
    expect(messageColumns.filter((column) => column.pk).map((column) => column.name)).toEqual([
      'channel_id',
      'seq',
    ]);
    expect(messageColumns.find((column) => column.name === 'reply_to')?.type).toBe('INTEGER');
    expect(messageColumns.map((column) => column.name)).not.toContain('id');
  });

  it('reopens the current database without reapplying the baseline or changing stored data', async () => {
    const { db, sqlite, dataDir } = await fixture();
    db.insert(agents)
      .values({ ...agent('a'), threadId: 'native-thread' })
      .run();
    db.insert(channels)
      .values({ ...group('left'), nextMessageSeq: 8 })
      .run();
    db.insert(messages).values(message('left', 7)).run();
    const expectedAgent = db.select().from(agents).all();
    const expectedChannel = db.select().from(channels).all();
    const expectedMessage = db.select().from(messages).all();
    const migrations = sqlite.prepare('SELECT * FROM __drizzle_migrations').all();
    sqlite.close();

    const reopened = openDatabase(dataDir);
    cleanups.push(() => reopened.sqlite.close());
    expect(reopened.db.select().from(agents).all()).toEqual(expectedAgent);
    expect(reopened.db.select().from(channels).all()).toEqual(expectedChannel);
    expect(reopened.db.select().from(messages).all()).toEqual(expectedMessage);
    expect(reopened.sqlite.prepare('SELECT * FROM __drizzle_migrations').all()).toEqual(migrations);
    expect(reopened.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('enforces channel-scoped message identity, positive sequences and sender-scoped deduplication', async () => {
    const { db } = await fixture();
    db.insert(channels)
      .values([group('left'), group('right')])
      .run();
    db.insert(messages)
      .values(message('left', 1, 'same-client'))
      .run();
    db.insert(messages)
      .values(message('right', 1, 'same-client'))
      .run();
    expect(() =>
      db
        .insert(messages)
        .values(message('left', 1, 'another-client'))
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db
        .insert(messages)
        .values(message('left', 2, 'same-client'))
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    for (const seq of [0, -1])
      expect(() => db.insert(messages).values(message('left', seq)).run()).toThrow(
        /CHECK constraint failed/,
      );
    db.insert(messages)
      .values({ ...message('left', 2, 'same-client'), senderId: 'a' })
      .run();
    db.insert(messages)
      .values({ ...message('left', 3, 'same-client'), senderId: 'b' })
      .run();
    expect(() => db.insert(messages).values(message('missing', 1)).run()).toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });

  it('requires replies to reference a message in the same channel', async () => {
    const { db, sqlite } = await fixture();
    db.insert(channels)
      .values([group('left'), group('right')])
      .run();
    db.insert(messages).values(message('left', 1)).run();
    db.insert(messages).values(message('right', 2)).run();
    expect(() =>
      db
        .insert(messages)
        .values({ ...message('left', 3), replyTo: 2 })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db
        .insert(messages)
        .values({ ...message('left', 3), replyTo: 99 })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.insert(messages)
      .values({ ...message('left', 3), replyTo: 1 })
      .run();
    expect(() =>
      sqlite.prepare('DELETE FROM messages WHERE channel_id = ? AND seq = ?').run('left', 1),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('stores image assets by channel and gives messages an empty image list by default', async () => {
    const { db, sqlite } = await fixture();
    db.insert(channels)
      .values([group('left'), group('right')])
      .run();
    const image = {
      id: 'image',
      channelId: 'left',
      name: 'image.png',
      mimeType: 'image/png' as const,
      size: 2,
      width: 1,
      height: 1,
      sha256: 'a'.repeat(64),
      createdAt: time,
    };
    db.insert(imageAssets).values(image).run();
    expect(() =>
      db
        .insert(imageAssets)
        .values({ ...image, id: 'duplicate' })
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    db.insert(imageAssets)
      .values({ ...image, id: 'other-channel', channelId: 'right' })
      .run();
    db.insert(imageAssets)
      .values({ ...image, id: 'other-name', name: 'other.png' })
      .run();
    expect(() =>
      db
        .insert(imageAssets)
        .values({ ...image, id: 'missing', channelId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.insert(messages).values(message('left', 1)).run();
    expect(db.select().from(messages).get()!.imageIds).toEqual([]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('requires deliveries to reference the receiving agent and exact channel sequence', async () => {
    const { db, sqlite } = await fixture();
    db.insert(agents)
      .values([agent('a'), agent('b')])
      .run();
    db.insert(channels)
      .values([group('left'), group('right')])
      .run();
    db.insert(messages)
      .values([message('left', 1), message('right', 2)])
      .run();
    const delivery = {
      channelId: 'left',
      seq: 1,
      agentId: 'a',
      status: 'pending' as const,
      updatedAt: time,
    };
    db.insert(deliveries).values(delivery).run();
    db.insert(deliveries)
      .values({ ...delivery, agentId: 'b' })
      .run();
    expect(() => db.insert(deliveries).values(delivery).run()).toThrow(/UNIQUE constraint failed/);
    for (const invalid of [
      { ...delivery, agentId: 'missing' },
      { ...delivery, channelId: 'right' },
      { ...delivery, seq: 2 },
      { ...delivery, channelId: 'missing' },
    ])
      expect(() => db.insert(deliveries).values(invalid).run()).toThrow(
        /FOREIGN KEY constraint failed/,
      );
    expect(() =>
      sqlite.prepare('DELETE FROM messages WHERE channel_id = ? AND seq = ?').run('left', 1),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('preserves agent uniqueness, channel shape and membership relationships', async () => {
    const { db } = await fixture();
    db.insert(agents)
      .values({ ...agent('a'), nativeHome: 'shared-home', threadId: 'native-thread' })
      .run();
    expect(() =>
      db
        .insert(agents)
        .values({ ...agent('b'), nativeHome: 'shared-home', threadId: 'native-thread' })
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    db.insert(agents)
      .values({
        ...agent('other'),
        harness: 'other',
        nativeHome: 'shared-home',
        threadId: 'native-thread',
      })
      .run();
    db.insert(agents)
      .values({ ...agent('different-home'), threadId: 'native-thread' })
      .run();
    db.insert(agents).values(agent('b')).run();
    const directChannel = {
      ...group('private-a'),
      kind: 'direct' as const,
      agentId: 'a',
    };
    db.insert(channels).values(directChannel).run();
    expect(() =>
      db
        .insert(channels)
        .values({ ...directChannel, id: 'duplicate-private' })
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    for (const invalid of [
      { ...directChannel, id: 'missing-direct-agent', agentId: null },
      {
        ...directChannel,
        id: 'external-without-account',
        platform: 'fake',
        agentId: null,
        externalId: 'remote',
      },
      { ...group('agent-group'), agentId: 'b' },
    ])
      expect(() => db.insert(channels).values(invalid).run()).toThrow(/CHECK constraint failed/);
    const member = { channelId: 'private-a', participantId: 'a', addedBy: 'admin', joinedAt: time };
    db.insert(channelMembers).values(member).run();
    expect(() => db.insert(channelMembers).values(member).run()).toThrow(
      /UNIQUE constraint failed/,
    );
    expect(() =>
      db
        .insert(channelMembers)
        .values({ ...member, participantId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db
        .insert(channelMembers)
        .values({ ...member, channelId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('preserves run, question and event foreign keys', async () => {
    const { db, sqlite } = await fixture();
    db.insert(agents).values(agent('a')).run();
    const run = {
      id: 'run',
      agentId: 'a',
      threadId: 'thread',
      status: 'active' as const,
      phase: 'running' as const,
      createdAt: time,
    };
    expect(() =>
      db
        .insert(runs)
        .values({ ...run, agentId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.insert(runs).values(run).run();
    const item = {
      key: 'key',
      runId: 'run',
      id: 'item',
      type: 'message',
      status: 'completed',
      text: 'text',
    };
    expect(() =>
      db
        .insert(runItems)
        .values({ ...item, runId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.insert(runItems).values(item).run();
    const question = {
      id: 'question',
      agentId: 'a',
      runId: 'run',
      nativeRequestId: 'request',
      turnId: 'turn',
      status: 'pending' as const,
      definition: '{}',
      createdAt: time,
    };
    for (const invalid of [
      { ...question, agentId: 'missing' },
      { ...question, runId: 'missing' },
    ])
      expect(() => db.insert(questions).values(invalid).run()).toThrow(
        /FOREIGN KEY constraint failed/,
      );
    db.insert(questions).values(question).run();
    const event = { type: 'agent' as const, agentId: 'a', data: '{}', createdAt: time };
    expect(() =>
      db
        .insert(events)
        .values({ ...event, agentId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db
        .insert(events)
        .values({ ...event, channelId: 'missing' })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    db.insert(events).values(event).run();
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
