import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { EventService, MAX_INLINE_BYTES, truncateUtf8 } from '../src/core/event-service.js';
import { Redactor } from '../src/errors.js';
import { buildEventServer } from '../src/events/http.js';
import { silentLogger } from '../src/logging.js';
import { openDatabase } from '../src/storage/database.js';
import { channelMembers, channels, participants } from '../src/storage/schema.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const failure = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    return error as { statusCode: number; message: string };
  }
  throw new Error('Expected the call to fail');
};

const config = { host: '127.0.0.1', port: 4311, publicUrl: 'https://hooks.example.com' };

function fixture(events: typeof config | null = config) {
  const dir = mkdtempSync(join(tmpdir(), 'isles-events-'));
  const database = openDatabase(join(dir, 'data'));
  const store = new Store(database, join(dir, 'workspace'));
  const shared = join(dir, 'shared');
  const service = new EventService(store, new Redactor(), silentLogger, events, shared);
  const server = buildEventServer(service, silentLogger);
  cleanups.push(async () => {
    await server.close();
    if (database.sqlite.open) database.sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const agent = (
    name: string,
    permissions: { createEventSources: boolean } = { createEventSources: true },
  ) => {
    const created = store.agents.create({
      harness: 'codex',
      name,
      model: 'test-model',
      reasoningEffort: 'high',
      nativeHome: join(dir, 'native'),
    });
    store.agents.update(created.id, {
      lifecycle: 'active',
      health: 'ok',
      threadId: `thread-${created.id}`,
      threadCreationAttempted: true,
      permissions: {
        createGroups: false,
        createAgents: false,
        ...permissions,
      },
    });
    return store.agents.get(created.id);
  };
  const source = (actor: string, channelId: string, name = 'GitHub') =>
    service.create(actor, { name, channelId });
  const post = (
    created: { source: { id: string }; url: string },
    options: { headers?: Record<string, string>; payload?: string | Buffer } = {},
  ) =>
    server.inject({
      method: 'POST',
      url: new URL(created.url).pathname,
      headers: { 'content-type': 'application/json', ...options.headers },
      payload: options.payload ?? '{}',
    });
  const messages = (channelId: string) => store.messages.list(channelId);
  return { dir, shared, store, service, server, agent, source, post, messages, database };
}

describe('event sources', () => {
  it('creates a participant and an address that carries the token once', () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self);
    const token = created.url.split('/').pop()!;
    expect(created.url).toBe(`https://hooks.example.com/hooks/${created.source.id}/${token}`);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(created.source).toMatchObject({
      createdBy: alice.id,
      channelId: self,
      status: 'active',
    });
    expect(created.source.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.source.tokenHash).not.toContain(token);
    expect(
      f.store.db
        .select()
        .from(participants)
        .where(eq(participants.id, created.source.participantId))
        .get(),
    ).toMatchObject({ kind: 'event', displayName: 'GitHub' });
    expect(JSON.stringify(f.store.eventSources.public(created.source))).not.toContain('tokenHash');
  });

  it('answers 404 for unknown, disabled and mismatching addresses before reading the body', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const created = f.source(alice.id, f.store.channels.selfChannelId(alice.id));
    const id = created.source.id;
    const token = created.url.split('/').pop()!;
    for (const url of [
      `/hooks/${id}/${token}x`,
      `/hooks/${id}/wrong`,
      `/hooks/${randomUUID()}/${token}`,
      '/hooks/nothing/nothing',
    ]) {
      const response = await f.server.inject({
        method: 'POST',
        url,
        payload: '{}',
        headers: { 'content-type': 'text/css' },
      });
      expect(response.statusCode, url).toBe(404);
      expect(response.body).not.toContain(token);
    }
    expect((await f.post(created)).statusCode).toBe(202);
    f.service.setStatus(id, 'disabled');
    expect((await f.post(created)).statusCode).toBe(404);
    f.service.setStatus(id, 'active');
    expect((await f.post(created)).statusCode).toBe(202);
    f.service.delete(id);
    expect((await f.post(created)).statusCode).toBe(404);
  });

  it('serves nothing but POST /hooks/:sourceId/:token', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const created = f.source(alice.id, f.store.channels.selfChannelId(alice.id));
    const path = new URL(created.url).pathname;
    for (const [method, url] of [
      ['GET', path],
      ['PUT', path],
      ['DELETE', path],
      ['POST', '/'],
      ['GET', '/api/health'],
      ['POST', '/api/agents'],
      ['POST', '/hooks'],
      ['POST', `/hooks/${created.source.id}`],
      ['POST', `${path}/extra`],
      ['GET', '/mcp/anything'],
    ] as const)
      expect((await f.server.inject({ method, url })).statusCode, `${method} ${url}`).toBe(404);
  });

  it('writes JSON as compact JSON and text verbatim, with the event type header', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self, 'GitHub');
    const response = await f.post(created, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-github-event': 'pull_request',
      },
      payload: '{ "action": "opened",\n  "number": 42 }',
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ channelId: self, seq: 1 });
    const text = await f.post(created, {
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-gitlab-event': 'Push Hook' },
      payload: '  deploy finished\n  ok  ',
    });
    expect(text.json()).toEqual({ channelId: self, seq: 2 });
    const bare = await f.post(created, {
      headers: { 'x-isles-event-type': 'build' },
      payload: '[1, 2]',
    });
    expect(bare.statusCode).toBe(202);
    await f.post(created, { payload: '"plain"' });
    const [json, plain, custom, none] = f.messages(self);
    expect(json).toMatchObject({
      senderKind: 'event',
      senderName: 'GitHub',
      body: '{"action":"opened","number":42}',
      sourceMeta: { type: 'pull_request' },
    });
    expect(plain).toMatchObject({
      body: '  deploy finished\n  ok  ',
      sourceMeta: { type: 'Push Hook' },
    });
    expect(custom).toMatchObject({ body: '[1,2]', sourceMeta: { type: 'build' } });
    expect(none).toMatchObject({ body: '"plain"', sourceMeta: null });
    expect(f.store.eventSources.get(created.source.id).lastReceivedAt).not.toBeNull();
  });

  it('rejects other content types, oversized bodies and invalid JSON', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self);
    for (const type of ['application/x-www-form-urlencoded', 'application/xml', 'text/html'])
      expect((await f.post(created, { headers: { 'content-type': type } })).statusCode, type).toBe(
        415,
      );
    const bare = await f.server.inject({ method: 'POST', url: new URL(created.url).pathname });
    expect(bare.statusCode).toBe(415);
    expect(
      (await f.post(created, { payload: Buffer.alloc(1024 * 1024 + 1, 0x61) })).statusCode,
    ).toBe(413);
    expect(
      (
        await f.post(created, {
          headers: { 'content-type': 'text/plain' },
          payload: Buffer.alloc(1024 * 1024 + 1, 0x61),
        })
      ).statusCode,
    ).toBe(413);
    expect((await f.post(created, { payload: '{"a":' })).statusCode).toBe(400);
    expect((await f.post(created, { payload: '' })).statusCode).toBe(400);
    expect(
      (await f.post(created, { headers: { 'content-type': 'text/plain' }, payload: ' ' }))
        .statusCode,
    ).toBe(400);
    expect(f.messages(self)).toHaveLength(0);
    expect(
      (await f.post(created, { payload: Buffer.alloc(1024 * 1024 - 16, 0x20) + '{}' })).statusCode,
    ).toBe(202);
  });

  it.each([
    ['x-github-delivery', 'delivery-1'],
    ['x-gitlab-event-uuid', 'uuid-1'],
    ['idempotency-key', 'key-1'],
  ])('deduplicates by %s and returns the existing message', async (header, value) => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self);
    const first = await f.post(created, { headers: { [header]: value }, payload: '{"n":1}' });
    expect(first.statusCode).toBe(202);
    const again = await f.post(created, { headers: { [header]: value }, payload: '{"n":2}' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    const other = await f.post(created, { headers: { [header]: `${value}-2` } });
    expect(other.statusCode).toBe(202);
    expect(other.json()).toEqual({ channelId: self, seq: 2 });
    expect(f.messages(self).map(({ body }) => body)).toEqual(['{"n":1}', '{}']);
    const second = f.source(alice.id, self, 'Other');
    expect((await f.post(second, { headers: { [header]: value } })).statusCode).toBe(202);
    f.service.delete(created.source.id);
    expect(f.store.db.$client.prepare('select count(*) as n from event_receipts').get()).toEqual({
      n: 1,
    });
  });

  it('keeps large payloads in a private file and truncates the message without splitting characters', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self);
    const sourceId = created.source.id;
    const filler = 'a'.repeat(MAX_INLINE_BYTES - 2);
    const emoji = `${filler}😀${'b'.repeat(100)}`;
    const response = await f.post(created, {
      headers: { 'content-type': 'text/plain', 'x-github-event': 'push' },
      payload: emoji,
    });
    expect(response.statusCode).toBe(202);
    const [message] = f.messages(self);
    expect(message!.body).toBe(`${filler}\n[truncated]`);
    expect(message!.body).not.toContain('�');
    const payload = message!.sourceMeta!.payload!;
    expect(payload.startsWith(join(f.shared, '.isles', 'events', sourceId))).toBe(true);
    expect(payload).toMatch(/\d{8}T\d{9}Z-[0-9a-f-]{36}\.txt$/);
    expect(readFileSync(payload, 'utf8')).toBe(emoji);
    if (process.platform !== 'win32') {
      expect(statSync(payload).mode & 0o777).toBe(0o600);
      expect(statSync(join(f.shared, '.isles', 'events', sourceId)).mode & 0o777).toBe(0o700);
    }
    expect(message!.sourceMeta!.type).toBe('push');

    const json = JSON.stringify({ items: Array.from({ length: 3000 }, (_, index) => ({ index })) });
    const pretty = JSON.stringify(JSON.parse(json), null, 2);
    expect((await f.post(created, { payload: pretty })).statusCode).toBe(202);
    const large = f.messages(self)[1]!;
    expect(Buffer.byteLength(large.body)).toBeLessThanOrEqual(MAX_INLINE_BYTES + 12);
    expect(large.body.endsWith('\n[truncated]')).toBe(true);
    expect(large.sourceMeta!.payload).toMatch(/\.json$/);
    expect(readFileSync(large.sourceMeta!.payload!, 'utf8')).toBe(pretty);

    const small = await f.post(created, { payload: '{"small":true}' });
    expect(small.statusCode).toBe(202);
    expect(f.messages(self)[2]!.sourceMeta).toBeNull();
  });

  it('truncates on character boundaries', () => {
    expect(truncateUtf8('abc', 5)).toBe('abc');
    expect(truncateUtf8('ab😀', 3)).toBe('ab');
    expect(truncateUtf8('ab😀', 6)).toBe('ab😀');
    expect(truncateUtf8('中文字', 4)).toBe('中');
    expect(truncateUtf8('a😀😀', 4)).toBe('a');
  });

  it('removes a duplicate payload file and keeps none for rejected requests', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const self = f.store.channels.selfChannelId(alice.id);
    const created = f.source(alice.id, self);
    const body = JSON.stringify({ data: 'x'.repeat(MAX_INLINE_BYTES * 2) });
    const headers = { 'x-github-delivery': 'same' };
    expect((await f.post(created, { headers, payload: body })).statusCode).toBe(202);
    expect((await f.post(created, { headers, payload: body })).statusCode).toBe(200);
    expect((await f.post(created, { payload: `${body.slice(0, -1)}` })).statusCode).toBe(400);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(join(f.shared, '.isles', 'events', created.source.id))).toHaveLength(1);
  });

  it('stops the old address when the token is rotated or the source is disabled or deleted', async () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const created = f.source(alice.id, f.store.channels.selfChannelId(alice.id));
    const rotated = f.service.rotate(created.source.id);
    expect(rotated.url).not.toBe(created.url);
    expect(new URL(rotated.url).pathname.split('/')[2]).toBe(created.source.id);
    expect((await f.post(created)).statusCode).toBe(404);
    expect((await f.post(rotated)).statusCode).toBe(202);
    expect(rotated.source.tokenHash).not.toBe(created.source.tokenHash);
  });

  it('disables sources when the channel closes or the creator leaves, and removes an Agent sources', () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const bob = f.agent('Bob');
    const group = f.store.channels.createGroup('admin', '群', [alice.id, bob.id]);
    const other = f.store.channels.createGroup('admin', '另一个群', [alice.id, bob.id]);
    const inGroup = f.source(alice.id, group.id, '群里');
    const bobs = f.source(bob.id, group.id, 'Bob 的');
    const admins = f.source('admin', group.id, 'Admin 的');
    const kept = f.source(alice.id, other.id, '另一个');
    const self = f.source(alice.id, f.store.channels.selfChannelId(alice.id), '个人');

    f.store.channels.removeMember(group.id, alice.id);
    expect(f.store.eventSources.get(inGroup.source.id)).toMatchObject({
      status: 'disabled',
      disabledReason: '创建者已离开该频道',
    });
    expect(f.store.eventSources.get(bobs.source.id).status).toBe('active');
    expect(f.store.eventSources.get(kept.source.id).status).toBe('active');
    expect(failure(() => f.service.setStatus(inGroup.source.id, 'active'))).toMatchObject({
      statusCode: 409,
    });

    f.store.channels.deleteGroup(group.id);
    for (const source of [bobs, admins])
      expect(f.store.eventSources.get(source.source.id)).toMatchObject({
        status: 'disabled',
        disabledReason: '群聊已删除',
      });
    expect(failure(() => f.service.setStatus(bobs.source.id, 'active')).statusCode).toBe(409);

    f.service.setStatus(kept.source.id, 'disabled');
    expect(f.store.eventSources.get(kept.source.id).disabledReason).toBe('Admin 已停用');
    expect(f.service.setStatus(kept.source.id, 'active')).toMatchObject({
      status: 'active',
      disabledReason: null,
    });
    f.store.channels.removeMember(other.id, alice.id);
    expect(f.store.eventSources.get(kept.source.id).status).toBe('disabled');
    f.store.channels.addMembers(other.id, 'admin', [alice.id]);
    expect(f.service.setStatus(kept.source.id, 'active').status).toBe('active');

    f.store.agents.delete(alice.id);
    expect(f.store.eventSources.forCreator(alice.id)).toEqual([]);
    expect(f.store.eventSources.find(self.source.id)).toBeUndefined();
  });

  it('removes an Agent sources with the Agent and disables sources aimed at its channels', () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const bob = f.agent('Bob');
    const direct = f.store.channels.ensureAgentDirect(alice.id, bob.id);
    const toDirect = f.source(bob.id, direct.id, '给私聊');
    const toAdminChat = f.source('admin', alice.channelId, '给 Alice');
    const own = f.source(alice.id, f.store.channels.selfChannelId(alice.id), '自己的');
    f.store.agents.delete(alice.id);
    expect(f.store.eventSources.find(own.source.id)).toBeUndefined();
    expect(f.store.eventSources.get(toDirect.source.id)).toMatchObject({ status: 'disabled' });
    expect(f.store.eventSources.get(toAdminChat.source.id)).toMatchObject({ status: 'disabled' });
  });

  it('accepts only Isles channels the creator belongs to and permitted Agents', () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const bob = f.agent('Bob');
    const plain = f.agent('Plain', { createEventSources: false });
    const group = f.store.channels.createGroup('admin', '群', [bob.id]);
    const external = randomUUID();
    const at = new Date().toISOString();
    f.store.db
      .insert(channels)
      .values({
        id: external,
        platform: 'telegram',
        kind: 'group',
        name: 'TG',
        externalId: 'chat',
        createdBy: 'admin',
        createdAt: at,
        updatedAt: at,
      })
      .run();
    f.store.db
      .insert(channelMembers)
      .values({ channelId: external, participantId: alice.id, addedBy: 'admin', joinedAt: at })
      .run();
    expect(failure(() => f.source(alice.id, external))).toMatchObject({
      statusCode: 400,
      message: '事件源可以发往 Isles 频道',
    });
    expect(failure(() => f.source('admin', external)).statusCode).toBe(400);
    expect(failure(() => f.source(alice.id, group.id)).statusCode).toBe(403);
    expect(
      failure(() => f.source(alice.id, f.store.channels.selfChannelId(bob.id))).statusCode,
    ).toBe(403);
    expect(
      failure(() => f.source(plain.id, f.store.channels.selfChannelId(plain.id))).statusCode,
    ).toBe(403);
    expect(f.source('admin', f.store.channels.selfChannelId(bob.id)).source.createdBy).toBe(
      'admin',
    );
    expect(f.source(bob.id, group.id).source.channelId).toBe(group.id);
    f.store.channels.deleteGroup(group.id);
    expect(failure(() => f.source('admin', group.id)).statusCode).toBe(409);
  });

  it('deletes only sources the Agent created', () => {
    const f = fixture();
    const alice = f.agent('Alice');
    const bob = f.agent('Bob');
    const mine = f.source(alice.id, f.store.channels.selfChannelId(alice.id));
    expect(failure(() => f.service.delete(mine.source.id, bob.id)).statusCode).toBe(403);
    f.service.delete(mine.source.id, alice.id);
    expect(failure(() => f.service.delete(mine.source.id, alice.id)).statusCode).toBe(404);
  });

  it('refuses to create sources while event reception is off', () => {
    const f = fixture(null);
    const alice = f.agent('Alice');
    expect(
      failure(() => f.source(alice.id, f.store.channels.selfChannelId(alice.id))),
    ).toMatchObject({
      statusCode: 409,
      message:
        '开启事件接收后可以创建事件源，请 Admin 在 config.toml 的 [events] 中设置 listen 与 public_url。',
    });
  });
});
