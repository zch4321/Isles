import { randomUUID } from 'node:crypto';
import { channelDetailSchema, overviewSchema, messageSchema } from '@isles/contracts';
import { expect, it } from 'vitest';
import { fixture } from './orchestration-fixture.js';

it('records explicit waits and important updates independently of turn notifications', async () => {
  const f = await fixture();
  const sender = await f.create('发起人');
  const peer = await f.create('设计');
  const client = await f.connect(sender);
  const overview = async () => overviewSchema.parse(await f.api('GET', '/api/overview'));
  const send = (args: Record<string, unknown>) => f.ok(client, 'send_message', args);
  const channelId = 'agent:' + peer.id;
  await send({ channelId, body: '发一份草稿', notifyOnIdle: true });
  expect((await overview()).waits).toEqual([]);
  await f.finish(peer, 1);
  const clientId = randomUUID();
  const notice = { channelId: 'private', body: '两份报告可查', important: true, clientId };
  await send(notice);
  await send(notice);
  expect((await f.tool(client, 'send_message', { ...notice, important: false })).isError).toBe(
    true,
  );
  expect((await f.tool(client, 'send_message', { ...notice, channelId })).isError).toBe(true);
  const waitingFor = { agentId: peer.id, reason: '等待初稿' };
  await send({ channelId, body: '我在等草稿', waitingFor });
  const snapshot = await overview();
  expect(snapshot.important).toMatchObject([
    { body: notice.body, channelId: sender.channelId, senderId: sender.id },
  ]);
  expect(snapshot.waits).toMatchObject([{ senderId: sender.id, sourceMeta: { waitingFor } }]);
  expect(snapshot.activity.map((a) => a.body)).toEqual(['我在等草稿', '发一份草稿']);
  await f.finish(peer, 2);
  expect((await overview()).waits).toHaveLength(1);
  await send({
    channelId: 'private',
    body: '已收到初稿',
    waitingFor: { agentId: peer.id, reason: null },
  });
  expect((await overview()).waits).toEqual([]);
  expect(
    (
      await f.tool(client, 'send_message', {
        channelId,
        body: 'self',
        waitingFor: { ...waitingFor, agentId: sender.id },
      })
    ).isError,
  ).toBe(true);
});

it('links a request to its execution without sharing it with unrelated groups', async () => {
  const f = await fixture();
  const a = await f.create('提问人');
  const b = await f.create('同行');
  const room = async (name: string) =>
    String((await f.api('POST', '/api/channels', { name, memberIds: [a.id, b.id] }, 201)).id);
  const first = await room('第一组');
  const other = await room('第二组');
  await f.api(
    'POST',
    '/api/channels/' + a.channelId + '/messages',
    { body: '收取入群消息', clientId: randomUUID() },
    201,
  );
  await f.finish(a, 1);
  const questions = async (id: string) =>
    channelDetailSchema.parse(await f.api('GET', '/api/channels/' + id)).questions;
  await f.api(
    'POST',
    '/api/channels/' + first + '/messages',
    { body: '测试', clientId: randomUUID() },
    201,
  );
  await expect.poll(() => f.harness.bodies(a.id).length).toBe(2);
  f.harness.latest(a.id).question();
  await expect.poll(async () => (await questions(first)).length).toBe(1);
  expect(await questions(other)).toHaveLength(0);
  const snapshot = overviewSchema.parse(await f.api('GET', '/api/overview'));
  expect(snapshot.questions[0]?.agentId).toBe(a.id);
  await f.api('POST', '/api/agents/' + a.id + '/interrupt', { runId: randomUUID() }, 409);
  expect((await f.detail(a)).runs[0]?.status).toBe('active');
  await f.api('POST', '/api/agents/' + a.id + '/interrupt', {
    runId: snapshot.questions[0]!.runId,
  });
  await expect.poll(async () => (await f.detail(a)).runs[0]?.status).toBe('interrupted');
});

it('groups only the separately addressed original messages and deduplicates retries', async () => {
  const f = await fixture();
  const a = await f.create('甲');
  const b = await f.create('乙');
  const id = randomUUID();
  const input = { body: '给出独立意见', clientId: 'compare-' + id };
  for (const member of [a, b, a])
    await f.api('POST', '/api/channels/' + member.channelId + '/messages', input, 201);
  await f.api(
    'POST',
    '/api/channels/' + a.channelId + '/messages',
    { ...input, clientId: randomUUID() },
    201,
  );
  const recent = await f.api('GET', '/api/comparisons');
  expect(recent.items).toMatchObject([{ id, title: input.body, count: 2 }]);
  const messages = messageSchema
    .array()
    .parse((await f.api('GET', '/api/comparisons/' + id)).messages);
  expect(messages.map((m) => m.channelId).sort()).toEqual([a.channelId, b.channelId].sort());
});
