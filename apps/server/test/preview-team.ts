// Isolated walkthrough using real storage and messaging with test-only harnesses.
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Agent, SourceMeta } from '@isles/contracts';
import { buildApp } from '../src/app.js';
import { codexAdapters, MockHarness, testCatalog, testConfig } from './helpers.js';

const temp = await mkdtempDisposable(join(tmpdir(), 'isles-overview-preview-'));
const harness = new MockHarness();
const app = await buildApp({
  config: testConfig(temp.path),
  webRoot: fileURLToPath(new URL('../../web/dist', import.meta.url)),
  adapterFactory(workspace, config) {
    const [adapter] = codexAdapters(testCatalog, harness.factory)(workspace, config);
    if (!adapter) throw new Error('Missing preview adapter');
    return [
      adapter,
      {
        descriptor: {
          ...adapter.descriptor,
          id: 'review-mock',
          displayName: '评审模拟',
          configuration: null,
        },
        nativeHome: adapter.nativeHome,
        catalog: testCatalog,
        connect: adapter.connect.bind(adapter),
        invalidate: adapter.invalidate.bind(adapter),
      },
    ];
  },
  platformAdapters: [],
});
const { store, runtime } = app.isles;
harness.useStore(store);
const url = await app.listen({
  host: '127.0.0.1',
  port: Number(process.env.ISLES_PREVIEW_PORT ?? 0),
});
const close = async () => {
  await app.close();
  await temp.remove();
};
process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
async function member(name: string, role: string, parent?: Agent, provider = 'codex') {
  const input = {
    name,
    role,
    permissions: { createAgents: true, createGroups: true },
    instructions: '',
    model: 'test-model',
    reasoningEffort: 'high',
    harness: provider,
  };
  const id = parent
    ? (await runtime.agents.createAgentFor(parent.id, input)).agentId
    : (await runtime.agents.createAgent(input)).id;
  for (let i = 0; i < 100; i++) {
    const agent = store.agents.public(id);
    if (agent.onlineStatus === 'idle') return agent;
    await delay(30);
  }
  throw new Error('成员启动失败 ' + name);
}
const atlas = await member('Atlas', '产品负责人');
const nova = await member('Nova', '研发负责人');
const iris = await member('Iris', '交互设计', atlas);
const echo = await member('Echo', '用户研究', atlas);
const pixel = await member('Pixel', '前端开发', nova);
const sage = await member('Sage', '质量保障', nova, 'review-mock');
const scout = await member('Scout', '无障碍检查', pixel);
await member('Focus', '键盘焦点检查', scout, 'review-mock');
for (const [name, role] of [
  ['Touch', '触屏回归'],
  ['Trace', '消息追踪'],
  ['Flint', '多端对照'],
  ['Dawn', '暗色可读性'],
] as const)
  await member(name, role, sage, 'review-mock');
const decisions = new Map([
  [atlas.id, '手机上打开 Isles 时，优先展示提醒还是组织图？'],
  [sage.id, '发布前要把键盘导航检查加入每次回归吗？'],
]);
const opinions: Record<string, string> = {
  Atlas: '建议先显示需要决定的事，让人能快速处理会影响团队的选择。',
  Echo: '我会先放提醒。小屏幕上先看清谁在等自己，再按需展开团队关系。',
  Iris: '建议在首屏保留一张紧凑的组织图，底部露出待决定数量。点成员就能看上下文。',
  Nova: '可以将组织图与提醒分开加载，先提供可行动的内容，图按需展开。',
  Pixel: '先显示两条提醒，组织图提供缩放和定位。返回时恢复刚才展开的分支。',
  Sage: '我倾向于先展示重要信息，同时保留一键切换到团队全景的入口。',
  Scout: '建议先展示提醒，方便键盘和屏幕阅读器用户按顺序处理。',
  Focus: '我会首先检查关掉窗口后，焦点能不能回到刚刚选中的成员。',
  Touch: '触屏先展示成员大纲，点开成员再读原话。',
  Trace: '我建议保留每次决定涉及的原消息入口，方便回看讨论过程。',
  Flint: '建议让电脑和手机都能从待答问题回到原对话。',
  Dawn: '我会用文字和颜色共同标记重要进展和明确等待。',
};
harness.onTurn = (client) => {
  const { agent, turnId, threadId } = client;
  const envelope = harness.inputs.at(-1)!.envelope;
  const targets = envelope.channels.flatMap((c) =>
    c.messages
      .filter((m) => m.sender.type === 'admin')
      .map((m) => ({ channel: c.channel_id, msg: m })),
  );
  const prompt = decisions.get(agent.id);
  const active = () => !client.closed && client.turnId === turnId;
  const finish = () => {
    if (!active()) return;
    for (const { channel, msg } of targets) {
      runtime.publish(agent.id, channel, {
        body: opinions[agent.name] ?? '已收到你的消息。',
        replyTo: msg.seq,
        clientId: randomUUID(),
      });
    }
    client.complete();
  };
  if (prompt && targets.some((t) => t.msg.body === '请确认移动端评审方案。')) {
    decisions.delete(agent.id);
    const respond = client.respond.bind(client);
    client.respond = (id, value) => {
      respond(id, value);
      client.respond = respond;
      setTimeout(finish, 180);
    };
    const options =
      agent.id === atlas.id ? ['提醒优先', '组织图优先'] : ['加入回归', '本次单独验证'];
    setTimeout(() => {
      if (active())
        client.handlers.request(700, 'item/tool/requestUserInput', {
          threadId,
          turnId,
          itemId: 'decision',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            {
              id: 'choice',
              header: '移动端评审',
              question: prompt,
              isOther: true,
              isSecret: false,
              options: options.map((label) => ({ label, description: '' })),
            },
          ],
        });
    }, 40);
  } else setTimeout(finish, targets.length ? 900 : 60);
};
function post(agent: Agent, channel: string, body: string, sourceMeta?: SourceMeta) {
  runtime.publish(agent.id, channel, { body, clientId: randomUUID(), sourceMeta });
}
const group = (name: string, agents: Agent[]) =>
  runtime.createGroup('admin', { name, memberIds: agents.map((a) => a.id) }).id;
const review = group('版本评审', [atlas, nova, echo, sage]);
const mobile = group('移动端联调', [iris, pixel, scout]);
post(iris, mobile, '窄屏方案补了折叠态和横向对照，请看下单手操作。');
post(pixel, mobile, '收到，我会保留返回前的缩放比例。');
post(atlas, review, '这次先把用户需要决定的事集中起来。');
post(nova, review, '我在等 Iris 的窄屏设计稿，收到后会继续联调。', {
  waitingFor: { agentId: iris.id, reason: '等窄屏设计稿' },
});
post(
  echo,
  store.channels.ensureAgentDirect(echo.id, iris.id).id,
  '评审意见已整理，提醒和团队结构都需要一个直接入口。',
);
post(scout, scout.channelId, '键盘导航验证通过，所有操作都能用 Tab 依次访问。', {
  important: true,
});
post(iris, iris.channelId, '移动端的两套布局已整理好，可以对照查看。', { important: true });
await delay(500);
for (const a of [atlas, sage])
  runtime.send(a.channelId, { body: '请确认移动端评审方案。', clientId: randomUUID() });
console.log('Isles 交互预览 · 临时数据和模拟模型', url);
