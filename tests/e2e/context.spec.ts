import { expect, test, type Page } from '@playwright/test';
import type { Agent, AgentDetail, Channel, Message } from '@isles/contracts';

const agentId = 'b3b1bbc2-738c-49ea-9bba-202f296a2089';
const channelId = 'd6fc4986-c852-4b3e-af1c-25ce3f595408';
const groupId = '136cfb10-49e0-4a4e-a191-584ce3a77752';
const timestamp = '2026-10-09T06:00:00.000Z';

async function contextFixture(page: Page) {
  const detail: AgentDetail = {
    agent: {
      id: agentId,
      channelId,
      selfChannelId: '00000000-0000-4000-8000-000000000001',
      name: '上下文 Agent',
      role: '',
      instructions: '',
      createdBy: 'admin',
      harness: 'codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
      workspace: '/isles/agents/context/workspace',
      workspacePaths: [],
      tools: [],
      skills: [],
      threadId: 'session-before',
      permissions: { createGroups: false, createAgents: false, createEventSources: false },
      steerEnabled: false,
      dangerFullAccess: false,
      lifecycle: 'active',
      control: 'running',
      health: 'ok',
      onlineStatus: 'idle',
      activeChannels: [],
      error: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    contextUsage: {
      sessionId: 'session-before',
      usedTokens: 25_000,
      maxTokens: 100_000,
      estimated: true,
      updatedAt: timestamp,
    },
    pendingMessageCount: 0,
    runs: [],
    questions: [],
    cursor: 0,
  };
  const message = (channelId: string, body: string, seq = 1): Message => ({
    channelId,
    seq,
    senderKind: 'admin',
    sourceMeta: null,
    senderId: 'admin',
    senderName: 'Admin',
    body,
    images: [],
    clientId: `context-${seq}`,
    replyTo: null,
    mentions: [],
    createdAt: timestamp,
    deliveries: [],
  });
  const privateMessages = [message(channelId, '已有私聊记录')];
  const groupMessages = [message(groupId, '已有群聊记录')];
  const messagesByChannel = new Map([
    [channelId, privateMessages],
    [groupId, groupMessages],
  ]);
  const members: Channel['members'] = [
    {
      participant: { id: 'admin', kind: 'admin', displayName: 'Admin' },
      accountId: null,
    },
    {
      participant: { id: agentId, kind: 'agent', displayName: detail.agent.name },
      accountId: null,
    },
  ];
  const channels: Channel[] = [
    {
      id: channelId,
      platform: 'isles',
      kind: 'direct',
      name: detail.agent.name,
      peerAgentId: null,
      agentId,
      accountId: null,
      externalId: null,
      paused: false,
      workspacePaths: [],
      deletedAt: null,
      createdBy: 'admin',
      members,
      lastMessage: privateMessages[0]!,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: groupId,
      platform: 'isles',
      kind: 'group',
      peerAgentId: null,
      name: '上下文群聊',
      agentId: null,
      accountId: null,
      externalId: null,
      paused: true,
      workspacePaths: [],
      deletedAt: null,
      createdBy: 'admin',
      members,
      lastMessage: groupMessages[0]!,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ];
  const requests: string[] = [];
  let failure = '';
  let hold: Promise<void> | undefined;
  let release = () => {};
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() !== 'GET') requests.push(`${request.method()} ${path}`);
      if (path === `/api/agents/${agentId}/new-session`) {
        if (hold) await hold;
        if (failure) return route.fulfill({ status: 409, json: { error: failure } });
        detail.agent.threadId = 'session-after';
        detail.contextUsage = null;
        detail.pendingMessageCount = 0;
        privateMessages.push({
          ...message(channelId, '已新建会话，后续消息使用新的上下文。', 2),
          senderKind: 'system',
          senderId: 'system',
          senderName: 'Isles',
        });
        return route.fulfill({ json: detail.agent });
      }
      if (path === '/api/health')
        return route.fulfill({ json: { status: 'ok', service: 'isles', database: 'ready' } });
      if (path === '/api/events' && request.resourceType() !== 'eventsource')
        return route.fulfill({ json: { events: [], cursor: 0, latestCursor: 0 } });
      if (path === '/api/pending') return route.fulfill({ json: { items: [] } });
      if (path === '/api/admin/identities') return route.fulfill({ json: { identities: [] } });
      if (path === '/api/accounts' || path.endsWith('/accounts'))
        return route.fulfill({ json: { accounts: [] } });
      if (path === '/api/attention') return route.fulfill({ json: { attention: [] } });
      if (path === '/api/platforms') {
        const capabilities = {
          reply: true,
          mentions: true,
          images: true,
          markdown: true,
          typing: true,
        };
        return route.fulfill({
          json: {
            platforms: [
              { id: 'isles', displayName: 'Isles', identityScope: 'platform', capabilities },
              { id: 'telegram', displayName: 'Telegram', identityScope: 'platform', capabilities },
            ],
          },
        });
      }
      if (path === '/api/workspaces')
        return route.fulfill({
          json: {
            workspacePaths: [],
            defaultSharedDir: '/isles/shared',
            configFilePath: '/isles/config.toml',
          },
        });
      if (path === '/api/agents')
        return route.fulfill({ json: { agents: [detail.agent], cursor: 0 } });
      if (path === `/api/agents/${agentId}`) return route.fulfill({ json: detail });
      if (path === '/api/channels') return route.fulfill({ json: { channels, cursor: 0 } });
      const channel = channels.find((channel) => path === `/api/channels/${channel.id}`);
      if (channel)
        return route.fulfill({
          json: {
            channel,
            messages: messagesByChannel.get(channel.id) ?? [],
            questions: [],
            cursor: 0,
          },
        });
      if (path === '/api/harnesses')
        return route.fulfill({
          json: {
            harnesses: [
              {
                id: 'codex',
                displayName: 'Codex',
                configuration: 'cli-path',
                capabilities: {
                  sessionResume: true,
                  interrupt: true,
                  steer: true,
                  userQuestions: true,
                  nativeSubagents: true,
                  mcp: true,
                  workspaceInstructions: true,
                },
              },
            ],
          },
        });
      if (path.endsWith('/models'))
        return route.fulfill({
          json: {
            models: [
              {
                id: 'same-model',
                model: 'gpt-6.1-sol',
                displayName: 'GPT-6.1 Sol',
                description: '',
                supportedReasoningEfforts: ['high'],
                defaultReasoningEffort: 'high',
                isDefault: true,
              },
            ],
          },
        });
      return route.abort();
    },
  );
  await page.addInitScript((id) => localStorage.setItem('isles.channel', id), channelId);
  return {
    detail,
    requests,
    channels,
    messagesByChannel,
    fail: (error: string) => {
      failure = error;
    },
    hold: () => {
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release: () => release(),
  };
}

async function openContext(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '上下文', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '上下文', exact: true });
  await expect(dialog.getByRole('button', { name: '新建会话', exact: true })).toBeVisible();
  return dialog;
}

test('shows an external direct chat with its sender and membership, and keeps chat read-only', async ({
  page,
}) => {
  const fixture = await contextFixture(page);
  const id = '478ccbc8-8033-4fb6-9d90-5a261885c8be';
  const accountId = '577a36f6-f7c2-46aa-8f82-45e5ea194da3';
  const person = {
    id: '53261717-b8d6-4270-8c29-e27e247a5e31',
    kind: 'person',
    displayName: '小王',
  } as const;
  const incoming: Message = {
    channelId: id,
    seq: 1,
    senderKind: person.kind,
    sourceMeta: null,
    senderId: person.id,
    senderName: person.displayName,
    body: '外部私聊消息',
    images: [],
    clientId: 'external-message',
    replyTo: null,
    mentions: [],
    createdAt: timestamp,
    deliveries: [
      { agentId, status: 'seen', mode: 'accepted', runId: null, turnId: null, steerId: null },
    ],
  };
  fixture.channels.push({
    ...fixture.channels[0]!,
    id,
    platform: 'telegram',
    name: person.displayName,
    agentId: null,
    accountId,
    externalId: 'telegram-chat',
    createdBy: person.id,
    members: [
      { participant: person, accountId: null },
      {
        participant: { id: agentId, kind: 'agent', displayName: fixture.detail.agent.name },
        accountId,
      },
    ],
    lastMessage: incoming,
  });
  fixture.messagesByChannel.set(id, [incoming]);
  await page.goto('/');
  await page
    .getByRole('navigation', { name: '外部频道' })
    .getByRole('button', { name: /小王/ })
    .click();
  await expect(page.getByRole('heading', { name: '小王', level: 1 })).toBeVisible();
  const article = page.getByRole('article', { name: '小王的消息' });
  await expect(article).toContainText('外部私聊消息');
  await expect(article).toContainText('已读');
  await expect(page.getByText('在 Telegram 中使用你的账号发言')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '消息输入' })).toHaveCount(0);
  await page.getByRole('button', { name: '频道详情' }).click();
  const inspector = page.getByRole('complementary', { name: '频道详情' });
  await expect(inspector.getByRole('list', { name: '频道成员' })).toContainText('小王');
  await expect(inspector.getByRole('button', { name: '添加成员' })).toHaveCount(0);
  expect(fixture.requests).toEqual([]);
});

test('context shows native usage and percentage independently of the same real model name', async ({
  page,
}, testInfo) => {
  const fixture = await contextFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let dialog = await openContext(page);
  await expect(dialog.getByText('25,000 / 100,000')).toBeVisible();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('aria-valuetext', '25%');
  await expect(dialog.getByText(/估算 · 更新于/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false,
  );
  await page.screenshot({
    path: testInfo.outputPath('context-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
  fixture.detail.contextUsage!.maxTokens = 200_000;
  dialog = await openContext(page);
  await expect(dialog.getByText('25,000 / 200,000')).toBeVisible();
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('aria-valuetext', '12.5%');
  fixture.detail.contextUsage!.maxTokens = null;
  dialog = await openContext(page);
  await expect(dialog.getByText('等待窗口大小更新')).toBeVisible();
  await expect(dialog.getByRole('progressbar')).toHaveCount(0);
  await expect(dialog.getByText('25,000')).toBeVisible();
  fixture.detail.contextUsage = null;
  dialog = await openContext(page);
  await expect(dialog.getByText('等待用量更新')).toBeVisible();
  await expect(dialog.getByRole('progressbar')).toHaveCount(0);
  await expect(dialog.getByText(/tokens/)).toHaveCount(0);
});

for (const state of ['running', 'deleted', 'waiting'] as const) {
  test(`context blocks a new session while ${state}`, async ({ page }) => {
    const fixture = await contextFixture(page);
    if (state === 'deleted') fixture.detail.agent.lifecycle = 'deleted';
    else
      fixture.detail.runs.push({
        id: 'a3b1bbc2-738c-49ea-9bba-202f296a2089',
        agentId,
        threadId: 'session-before',
        turnId: 'turn-1',
        status: 'active',
        phase: state,
        error: null,
        createdAt: timestamp,
        finishedAt: null,
        inputs: [],
        items: [],
      });
    const dialog = await openContext(page);
    await expect(dialog.getByRole('button', { name: '新建会话', exact: true })).toBeDisabled();
    await expect(
      dialog.getByText(state === 'deleted' ? /Agent 已删除/ : /请先停止 Agent/),
    ).toBeVisible();
    expect(fixture.requests).toEqual([]);
  });
}

const inactiveStates = {
  idle: {},
  stopped: { control: 'stopped', onlineStatus: 'stopped' },
  error: { health: 'error', onlineStatus: 'needs_attention' },
  creating: { lifecycle: 'creating', onlineStatus: 'starting' },
  recovering: { health: 'recovering', onlineStatus: 'starting' },
} satisfies Record<string, Partial<Agent>>;
for (const [state, fields] of Object.entries(inactiveStates)) {
  test(`context allows clearing queued input from an inactive ${state} Agent`, async ({ page }) => {
    const fixture = await contextFixture(page);
    Object.assign(fixture.detail.agent, fields);
    fixture.detail.pendingMessageCount = 2;
    const dialog = await openContext(page);
    await expect(dialog.getByRole('button', { name: '新建会话', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(dialog.getByText(/取消当前待投递消息/).first()).toBeVisible();
    await dialog.getByRole('button', { name: '确认新建', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText('新会话已建立。');
    expect(fixture.detail.pendingMessageCount).toBe(0);
    expect(fixture.requests).toEqual([`POST /api/agents/${agentId}/new-session`]);
  });
}

test('context confirms and creates a session while preserving stopped intent, histories and membership', async ({
  page,
}) => {
  const fixture = await contextFixture(page);
  Object.assign(fixture.detail.agent, inactiveStates.stopped);
  fixture.hold();
  const dialog = await openContext(page);
  await expect(dialog.getByRole('button', { name: '新建会话', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click();
  expect(fixture.requests).toEqual([]);
  await expect(
    dialog.getByText(
      '新会话将从新的上下文开始，取消当前待投递消息。聊天记录、群成员和工作文件保留。',
    ),
  ).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(fixture.requests).toEqual([]);
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click();
  await dialog.getByRole('button', { name: '确认新建', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在新建…', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeDisabled();
  fixture.release();
  await expect(dialog.getByRole('status')).toHaveText('新会话已建立。');
  await expect(dialog.getByText('等待用量更新')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('article', { name: '你的消息' })).toContainText('已有私聊记录');
  await expect(page.getByText('已新建会话，后续消息使用新的上下文。')).toBeVisible();
  await expect(page.getByRole('button', { name: '恢复 Agent', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /上下文群聊/ }).click();
  await expect(page.getByRole('article', { name: '你的消息' })).toContainText('已有群聊记录');
  await expect(page.getByText('2 位成员', { exact: true })).toBeVisible();
  expect(fixture.detail.agent.workspace).toBe('/isles/agents/context/workspace');
  expect(fixture.channels[1]!.members.map(({ participant }) => participant.id)).toEqual([
    'admin',
    agentId,
  ]);
  expect(fixture.requests).toEqual([`POST /api/agents/${agentId}/new-session`]);
});

test('context reports session creation failure and allows retry from Agent details', async ({
  page,
}) => {
  const fixture = await contextFixture(page);
  Object.assign(fixture.detail.agent, inactiveStates.error);
  fixture.fail('原生会话正在初始化，请稍后重试');
  await page.goto('/');
  await page.getByRole('button', { name: 'Agent 详情', exact: true }).click();
  await page.getByRole('button', { name: '查看上下文', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '上下文', exact: true });
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click();
  await dialog.getByRole('button', { name: '确认新建', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('原生会话正在初始化，请稍后重试');
  expect(fixture.detail.agent.threadId).toBe('session-before');
  await expect(dialog.getByRole('button', { name: '确认新建', exact: true })).toBeEnabled();
  fixture.fail('');
  await dialog.getByRole('button', { name: '确认新建', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('新会话已建立。');
});
