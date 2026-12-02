import { MAX_IMAGE_BYTES, MAX_READ_IMAGE_BYTES } from '@isles/contracts';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { takeMessagesWithinImageBudget } from '../src/storage/images.js';
import { Store } from '../src/storage/store.js';

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'isles-image-storage-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  let database = openDatabase(data);
  cleanups.push(() => {
    if (database.sqlite.open) database.sqlite.close();
  });
  let store = new Store(database, join(root, 'workspace'));
  const createAgent = (name: string) =>
    store.agents.create({
      harness: 'codex',
      name,
      model: 'test-model',
      reasoningEffort: 'high',
      permissions: { createGroups: false },
      nativeHome: 'test-native-home',
    });
  const agent = createAgent('Image agent');
  let nextImage = 0;
  const image = (channelId = agent.channelId, size = MAX_IMAGE_BYTES) => {
    const number = ++nextImage;
    return store.images.register({
      id: randomUUID(),
      channelId,
      name: `image-${number}.png`,
      mimeType: 'image/png',
      size,
      width: 3,
      height: 2,
      sha256: number.toString(16).padStart(64, '0'),
    });
  };
  const send = (channelId: string, imageIds: string[], clientId: string = randomUUID()) =>
    store.messages.save(channelId, { type: 'admin' }, { body: '', imageIds, clientId });
  const status = (channelId: string, seq: number) =>
    store.messages
      .list(channelId, { after: seq - 1, limit: 1 })[0]!
      .deliveries.find((delivery) => delivery.agentId === agent.id)?.status;
  return {
    get store() {
      return store;
    },
    agent,
    createAgent,
    image,
    send,
    status,
    reopen() {
      database.sqlite.close();
      database = openDatabase(data);
      store = new Store(database, join(root, 'workspace'));
    },
  };
}

describe('image storage', () => {
  it('persists ordered images, validates ownership and matches retries by ordered IDs', async () => {
    const f = await fixture();
    const first = f.image();
    const second = f.image();
    const duplicate = f.store.images.register({ ...first, id: randomUUID() });
    expect(duplicate).toEqual(first);
    expect(f.store.images.find(first.channelId, first.sha256, first.name)).toEqual(first);
    expect(f.store.images.find(first.channelId, first.sha256, 'different.png')).toBeUndefined();
    const foreignChannel = f.store.channels.createGroup('admin', 'Other channel', []);
    const foreign = f.image(foreignChannel.id);
    expect(() => f.store.images.get(foreignChannel.id, first.id)).toThrow('图片不存在');
    expect(() => f.send(f.agent.channelId, [foreign.id])).toThrow('请选择当前频道的图片');
    expect(() => f.send(f.agent.channelId, [first.id, first.id])).toThrow('请移除重复图片');
    expect(() => f.send(f.agent.channelId, [])).toThrow('请输入消息或添加图片');
    const tooMany = Array.from({ length: 5 }, () => f.image().id);
    expect(() => f.send(f.agent.channelId, tooMany)).toThrow('每条消息最多添加 4 张图片');
    const sent = f.send(f.agent.channelId, [second.id, first.id], 'retry');
    expect(sent.body).toBe('');
    expect(sent.images.map((image) => image.id)).toEqual([second.id, first.id]);
    expect(sent.images[0]).not.toHaveProperty('sha256');
    expect(f.send(f.agent.channelId, [second.id, first.id], 'retry').seq).toBe(sent.seq);
    expect(() => f.send(f.agent.channelId, [first.id, second.id], 'retry')).toThrow(
      '去重标识已用于不同内容',
    );
    f.reopen();
    expect(f.store.images.get(first.id)).toEqual(first);
    expect(f.store.messages.list(f.agent.channelId)[0]!.images).toEqual(sent.images);
    expect(f.store.views.chatExportSnapshot(f.agent.channelId).messages[0]!.images).toEqual(
      sent.images,
    );
  });

  it('keeps image history readable and protects deleted group and private channels', async () => {
    const f = await fixture();
    const group = f.store.channels.createGroup('admin', 'Images', [f.agent.id]);
    expect(group.lastMessage?.images).toEqual([]);
    const groupImage = f.image(group.id);
    const sent = f.send(group.id, [groupImage.id]);
    f.store.channels.deleteGroup(group.id);
    expect(
      f.store.messages.list(group.id).find((message) => message.seq === sent.seq)!.images[0],
    ).toMatchObject({ id: groupImage.id });
    expect(() => f.store.images.register({ ...groupImage, id: randomUUID() })).toThrow(
      '群聊已删除',
    );
    expect(() => f.send(group.id, [groupImage.id])).toThrow('群聊已删除');
    const privateImage = f.image();
    const privateMessage = f.send(f.agent.channelId, [privateImage.id]);
    f.store.agents.delete(f.agent.id);
    expect(
      f.store.messages
        .list(f.agent.channelId)
        .find((message) => message.seq === privateMessage.seq)!.images[0],
    ).toMatchObject({ id: privateImage.id });
    expect(() => f.store.images.register({ ...privateImage, id: randomUUID() })).toThrow(
      '该 Agent 已删除',
    );
    expect(() => f.send(f.agent.channelId, [privateImage.id])).toThrow('该 Agent 已删除');
  });

  it('limits receipt pages before recording delivery and reports remaining messages', async () => {
    const f = await fixture();
    const sent = Array.from({ length: 5 }, () => f.send(f.agent.channelId, [f.image().id]));
    const first = f.store.deliveries.receive(f.agent.id, { limit: 20 });
    expect(
      first.input.flatMap((channel) => channel.messages).map((message) => message.seq),
    ).toEqual(sent.slice(0, 4).map((message) => message.seq));
    expect(first.hasMore).toBe(true);
    expect(sent.map((message) => f.status(f.agent.channelId, message.seq))).toEqual([
      'seen',
      'seen',
      'seen',
      'seen',
      'pending',
    ]);
    const second = f.store.deliveries.receive(f.agent.id, { limit: 20 });
    expect(second.hasMore).toBe(false);
    expect(second.input[0]!.messages.map((message) => message.seq)).toEqual([sent[4]!.seq]);
    expect(f.status(f.agent.channelId, sent[4]!.seq)).toBe('seen');
  });

  it('limits native turn images while leaving overflow queued and retaining recent trimming', async () => {
    const f = await fixture();
    const peer = f.createAgent('Image sender');
    const group = f.store.channels.createGroup('admin', 'Queue', [f.agent.id, peer.id]);
    const sent = Array.from({ length: 12 }, () =>
      f.store.messages.save(
        group.id,
        { type: 'agent', id: peer.id },
        { body: '', clientId: randomUUID(), imageIds: [f.image(group.id).id] },
      ),
    );
    const run = f.store.runs.start(f.agent.id, 'native-thread')!;
    const included = run.input.flatMap((channel) => channel.messages);
    expect(included[0]?.senderKind).toBe('system');
    expect(
      included.filter((message) => message.senderKind === 'agent').map((message) => message.seq),
    ).toEqual(sent.slice(2, 6).map((message) => message.seq));
    expect(
      run.input[0]!.messages.flatMap((message) => message.images).reduce(
        (n, image) => n + image.size,
        0,
      ),
    ).toBe(MAX_READ_IMAGE_BYTES);
    expect(sent.map((message) => f.status(group.id, message.seq))).toEqual([
      'folded',
      'folded',
      'in_flight',
      'in_flight',
      'in_flight',
      'in_flight',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
  });

  it('trims forward and backward history pages at whole-message boundaries', async () => {
    const f = await fixture();
    const sent = Array.from({ length: 5 }, () => f.send(f.agent.channelId, [f.image().id]));
    expect(takeMessagesWithinImageBudget(sent).map((message) => message.seq)).toEqual(
      sent.slice(0, 4).map((message) => message.seq),
    );
    expect(takeMessagesWithinImageBudget(sent, 'end').map((message) => message.seq)).toEqual(
      sent.slice(1).map((message) => message.seq),
    );
  });
});
