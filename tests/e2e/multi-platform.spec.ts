import {
  expect,
  test as base,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import type { Account, Agent, AgentDetail, Channel } from '@isles/contracts';

const test = base.extend<{ createAgent: (name: string) => Promise<Agent> }>({
  createAgent: async ({ request }, use) => {
    const agents: Agent[] = [];
    await use(async (name) => {
      const agent = await json<Agent>(
        request.post('/api/agents', {
          data: { name, harness: 'codex', model: 'test-model', reasoningEffort: 'high' },
        }),
      );
      agents.push(agent);
      return agent;
    });
    await Promise.all(agents.map(({ id }) => request.delete(`/api/agents/${id}`)));
  },
});

async function json<T>(response: Promise<APIResponse>) {
  const result = await response;
  expect(result.ok(), `${result.status()} ${result.url()}`).toBe(true);
  return (await result.json()) as T;
}
const ready = (request: APIRequestContext, id: string) =>
  expect
    .poll(
      async () => (await json<AgentDetail>(request.get(`/api/agents/${id}`))).agent.onlineStatus,
    )
    .toBe('idle');

const inspector = (page: Page) => page.getByTestId('inspector');
const contacts = (page: Page) => page.getByRole('navigation', { name: 'Agents', exact: true });
const external = (page: Page) => page.getByRole('navigation', { name: '外部频道', exact: true });
const selectAgent = (page: Page, name: string) =>
  contacts(page)
    .getByRole('button', { name: new RegExp(`^${name}`) })
    .click();
const selectExternal = (page: Page, name: string) =>
  external(page)
    .getByRole('button', { name: new RegExp(`^${name}`) })
    .click();
const pending = (page: Page) => page.getByRole('dialog', { name: '待处理', exact: true });
async function openAgentDetails(page: Page, name: string) {
  await selectAgent(page, name);
  await page.getByRole('button', { name: 'Agent 详情', exact: true, expanded: false }).click();
}
async function send(page: Page, body: string) {
  await page.getByRole('textbox', { name: '消息输入' }).fill(body);
  await page.getByRole('button', { name: '发送消息' }).click();
}

const telegramProfile = (
  request: APIRequestContext,
  token: string,
  id: number,
  first_name: string,
  username: string,
) =>
  json(
    request.put('/api/__test/telegram/profiles', {
      data: { token, profile: { id, first_name, username, is_bot: true } },
    }),
  );
const telegramUpdates = (request: APIRequestContext, token: string, ...updates: object[]) =>
  json(request.post('/api/__test/telegram/updates', { data: { token, updates } }));
const telegramFault = (request: APIRequestContext, token: string, fault: object) =>
  json(request.put('/api/__test/telegram/faults', { data: { token, fault } }));
const bindBot = (request: APIRequestContext, agent: Agent, token: string) =>
  json<Account>(
    request.post(`/api/agents/${agent.id}/accounts`, {
      data: { platform: 'telegram', credentials: { botToken: token } },
    }),
  );

test('manages Telegram Bot credentials, locates a duplicate and reconnects from pending', async ({
  page,
  request,
  createAgent,
}) => {
  const [owner, other] = await Promise.all([
    createAgent('账号归属 Agent'),
    createAgent('账号查找 Agent'),
  ]);
  const token = '201:browser-account-token';
  const rotated = '201:browser-rotated-token';
  await telegramProfile(request, token, 201, '验收 Bot', 'browser_account_bot');
  await page.goto('/');
  await page.getByRole('button', { name: '打开聊天列表' }).click();
  await openAgentDetails(page, owner.name);

  async function submitAccount() {
    await inspector(page).getByRole('button', { name: '添加账号' }).click();
    const dialog = page.getByRole('dialog', { name: '添加外部账号' });
    await dialog.getByLabel('平台').selectOption({ label: 'Telegram' });
    await expect(dialog.getByText(/@BotFather.+Group Privacy/)).toBeVisible();
    await dialog.getByLabel('Bot Token').fill(token);
    await dialog.getByRole('button', { name: '连接账号' }).click();
    return dialog;
  }
  await expect(await submitAccount()).toBeHidden();
  const bot = inspector(page).getByRole('listitem').filter({ hasText: '验收 Bot' });
  await expect(bot).toContainText('已连接');
  await expect(bot).toContainText('@browser_account_bot');
  await expect(bot.getByText(/Group Privacy/)).toBeVisible();
  await inspector(page).getByRole('button', { name: '关闭详情' }).click();
  await openAgentDetails(page, other.name);
  const duplicate = await submitAccount();
  await expect(duplicate.getByRole('alert')).toHaveText('该平台账号已添加，请打开已有账号');
  await duplicate.getByRole('button', { name: '查看已有账号' }).click();
  await expect(page.getByRole('heading', { level: 1, name: owner.name })).toBeVisible();
  await expect(bot).toBeInViewport();

  await bot.getByRole('button', { name: '停用', exact: true }).click();
  await expect(bot).toContainText('已停用');
  await bot.getByRole('button', { name: '启用', exact: true }).click();
  await expect(bot).toContainText('已连接');

  await telegramFault(request, token, { disconnect: true });
  await expect(bot).toContainText('已断开');
  await expect(bot).toContainText('Telegram 接收消息失败，请检查 Bot 的访问权限');
  await inspector(page).getByRole('button', { name: '关闭详情' }).click();
  const pendingButton = page.getByRole('button', { name: '待处理', exact: true });
  await expect(pendingButton).toContainText(/\d/);
  await pendingButton.click();
  const issue = pending(page).getByRole('listitem').filter({ hasText: '验收 Bot' });
  await expect(issue).toContainText('账号已断开');
  await issue.getByRole('button', { name: '查看账号' }).click();
  await expect(bot).toBeInViewport();
  await inspector(page).getByRole('button', { name: '关闭详情' }).click();
  await pendingButton.click();
  await telegramFault(request, token, {});
  await issue.getByRole('button', { name: '重新连接' }).click();
  await expect(issue).toHaveCount(0);
  await pending(page).getByRole('button', { name: '关闭', exact: true }).click();
  await openAgentDetails(page, owner.name);
  await expect(bot).toContainText('已连接');

  await telegramProfile(request, rotated, 201, '验收 Bot（新凭据）', 'browser_rotated_bot');
  await bot.getByRole('button', { name: '更新凭据' }).click();
  const update = page.getByRole('dialog', { name: '更新凭据' });
  await expect(update.getByLabel('Bot Token')).toHaveValue('');
  await update.getByLabel('Bot Token').fill(rotated);
  await update.getByRole('button', { name: '保存凭据' }).click();
  await expect(bot).toContainText('@browser_rotated_bot');
  await expect(bot).toContainText('已连接');
  await bot.getByRole('button', { name: '删除账号' }).click();
  await page
    .getByRole('dialog', { name: '删除外部账号' })
    .getByRole('button', { name: '确认删除账号' })
    .click();
  await expect(bot).toHaveCount(0);
});

test('links Admin live and operates Telegram chats, receipts, outbound retry and attention', async ({
  page,
  context,
  request,
  createAgent,
}) => {
  const [alice, bob] = await Promise.all([
    createAgent('平台甲 Agent'),
    createAgent('平台乙 Agent'),
  ]);
  const tokenA = '211:browser-first-bot';
  const tokenB = '212:browser-second-bot';
  await Promise.all([
    telegramProfile(request, tokenA, 211, '群聊 Bot 甲', 'platform_first_bot'),
    telegramProfile(request, tokenB, 212, '群聊 Bot 乙', 'platform_second_bot'),
    ready(request, alice.id),
    ready(request, bob.id),
  ]);
  await Promise.all([bindBot(request, alice, tokenA), bindBot(request, bob, tokenB)]);
  await json(request.post(`/api/agents/${bob.id}/stop`));

  const group = { id: -1000000211, type: 'supergroup', title: '多平台验收群' };
  const admin = { id: 891, first_name: '外部管理员', username: 'browser_admin', is_bot: false };
  const visitor = { id: 892, first_name: '验收访客', username: 'browser_guest', is_bot: false };
  const direct = (from: typeof admin) => ({
    id: from.id,
    type: 'private',
    first_name: from.first_name,
  });
  const member = {
    update_id: 1,
    my_chat_member: { chat: group, new_chat_member: { status: 'member' } },
  };
  const message = (
    update_id: number,
    text: string,
    chat: typeof group | ReturnType<typeof direct> = group,
    from = admin,
    message_id = update_id,
  ) => ({ update_id, message: { message_id, text, chat, from } });
  await Promise.all([
    telegramUpdates(request, tokenA, member),
    telegramUpdates(request, tokenB, member),
  ]);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('button', { name: '打开聊天列表' }).click();
  await selectExternal(page, group.title);
  await page.getByRole('button', { name: '关联我的账号' }).click();
  let identities = page.getByRole('dialog', { name: '关联外部账号' });
  await expect(identities.getByLabel('平台')).toHaveValue('telegram');
  await identities.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '关联外部账号', exact: true }).click();
  identities = page.getByRole('dialog', { name: '关联外部账号' });
  await identities.getByRole('button', { name: '生成验证码' }).click();
  const code = await identities.getByLabel('验证码', { exact: true }).innerText();
  await expect(identities.getByText(/有效至/)).toBeVisible();
  await identities.getByRole('button', { name: '复制验证码' }).click();
  await expect(identities.getByRole('button', { name: '已复制' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await telegramUpdates(request, tokenA, message(2, code, direct(admin)));
  const linked = identities.getByRole('list', { name: '已关联账号' }).getByRole('listitem');
  await expect(linked).toContainText('外部管理员');
  await expect(linked).toContainText('Telegram · @browser_admin');
  await identities.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('button', { name: '关联我的账号' })).toHaveCount(0);

  await telegramUpdates(request, tokenA, message(3, '外部私聊消息', direct(visitor), visitor));
  await expect(external(page).getByRole('button', { name: /^验收访客/ })).toContainText('Telegram');
  await expect(external(page).getByRole('button', { name: /^多平台验收群/ })).toContainText(
    'Telegram',
  );
  await page.getByLabel('按平台筛选').selectOption({ label: 'Isles' });
  await expect(external(page)).toBeHidden();
  await page.getByLabel('按平台筛选').selectOption({ label: 'Telegram' });
  await expect(contacts(page)).toBeHidden();
  await page.getByLabel('按 Agent 筛选').selectOption(bob.id);
  await expect(external(page).getByRole('button', { name: /^验收访客/ })).toHaveCount(0);
  await expect(external(page).getByRole('button', { name: /^多平台验收群/ })).toBeVisible();
  await page.getByLabel('按 Agent 筛选').selectOption(alice.id);
  await selectExternal(page, '验收访客');
  await expect(page.getByRole('article', { name: '验收访客的消息' })).toContainText('已读');
  await expect(page.getByRole('textbox', { name: '消息输入' })).toHaveCount(0);
  await page.getByRole('button', { name: '暂停讨论' }).click();
  await expect(page.getByTestId('group-status')).toHaveText('已暂停');
  await page.getByRole('button', { name: '继续讨论' }).click();
  await expect(page.getByTestId('group-status')).toHaveCount(0);
  await page.getByRole('button', { name: `与 ${alice.name} 在 Isles 私聊` }).click();
  await expect(page.getByRole('textbox', { name: '消息输入' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: alice.name })).toBeVisible();

  await selectExternal(page, group.title);
  await expect(page.getByLabel('外部频道发言方式')).toContainText('在 Telegram 中使用你的账号发言');
  await expect(page.getByRole('button', { name: `与 ${bob.name} 在 Isles 私聊` })).toBeVisible();
  await page.getByRole('button', { name: '群聊详情' }).click();
  await expect(inspector(page)).toContainText('群聊 Bot 甲 · @platform_first_bot');
  await expect(inspector(page).getByRole('button', { name: '添加成员' })).toHaveCount(0);
  await expect(inspector(page).getByRole('button', { name: '删除群聊' })).toHaveCount(0);
  await inspector(page)
    .getByRole('button', { name: `查看 ${alice.name} 的详情` })
    .click();
  const attention = inspector(page).getByRole('combobox', { name: /多平台验收群 的注意力/ });
  await attention.selectOption('4');
  await expect(attention).toHaveValue('current');
  await expect(attention.locator('option:checked')).toContainText('仅提及 · 至');
  await inspector(page).getByRole('button', { name: '返回群聊详情' }).click();
  const groupAttention = inspector(page).getByRole('combobox', { name: `${alice.name} 的注意力` });
  await expect(groupAttention).toHaveValue('current');
  await groupAttention.selectOption('all');
  await expect(groupAttention.locator('option:checked')).toHaveText('全部唤醒');
  await inspector(page).getByRole('button', { name: '关闭详情' }).click();

  const snapshot = await json<{ channels: Channel[] }>(
    request.get('/api/channels?platform=telegram'),
  );
  const channelId = snapshot.channels.find(({ name }) => name === group.title)!.id;
  const messagePath = `/api/channels/${channelId}/messages`;
  const incremental = new Set<string>();
  page.on('request', (entry) => {
    const url = new URL(entry.url());
    if (url.pathname !== messagePath) return;
    for (const key of ['after', 'seqs']) if (url.searchParams.has(key)) incremental.add(key);
  });
  await telegramUpdates(request, tokenA, message(4, '多平台审阅请求', group, admin, 40));
  await telegramUpdates(request, tokenB, message(2, '多平台审阅请求', group, admin, 40));
  const inbound = page
    .getByRole('article', { name: 'Admin的消息' })
    .filter({ hasText: '多平台审阅请求' });
  const receipt = inbound.getByRole('button', { name: '已读 1/2' });
  await receipt.click();
  const breakdown = page.getByRole('list', { name: '成员已读状态' });
  await expect(breakdown.getByRole('listitem').filter({ hasText: alice.name })).toContainText(
    '已读',
  );
  await expect(breakdown.getByRole('listitem').filter({ hasText: bob.name })).toContainText('未读');
  await page.keyboard.press('Escape');
  const outbound = (body: string) =>
    page.getByRole('article', { name: `${alice.name}的消息` }).filter({ hasText: body });
  await expect(outbound('MCP 回复：多平台审阅请求')).toContainText('已发出');
  expect(incremental.has('after')).toBe(true);

  await telegramFault(request, tokenA, { send: { outcome: 'failed', match: '发送重试验证' } });
  await telegramUpdates(request, tokenA, message(5, '发送重试验证'));
  const failed = outbound('MCP 回复：发送重试验证');
  await expect(failed).toContainText('发送失败');
  await expect(failed).toContainText('Telegram 拒绝发信，请检查 Bot 的会话权限');
  await page.getByRole('button', { name: '待处理', exact: true }).click();
  const failedItem = pending(page).getByRole('listitem').filter({ hasText: '发送失败' });
  await expect(failedItem.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await pending(page).getByRole('button', { name: '关闭', exact: true }).click();
  await telegramFault(request, tokenA, {});
  await failed.getByRole('button', { name: '重试', exact: true }).click();
  await expect(failed).toContainText('已发出');
  expect(incremental.has('seqs')).toBe(true);

  await telegramFault(request, tokenA, { send: { outcome: 'unknown', match: '核对外部发送' } });
  await telegramUpdates(request, tokenA, message(6, '核对外部发送'));
  const unknown = outbound('MCP 回复：核对外部发送');
  await expect(unknown).toContainText('需处理');
  await expect(unknown.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '待处理', exact: true }).click();
  const unknownItem = pending(page).getByRole('listitem').filter({ hasText: '发送待核对' });
  await expect(unknownItem).toContainText(group.title);
  await unknownItem.getByRole('button', { name: '查看消息' }).click();
  await expect(unknown).toBeInViewport();

  await page.getByRole('button', { name: '聊天操作' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出聊天记录' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.md$/);
  await page.getByRole('button', { name: '关联外部账号', exact: true }).click();
  await linked.getByRole('button', { name: '解除关联' }).click();
  await expect(linked).toHaveCount(0);
});

test('shows six Agent states, opens pending questions and filters one session timeline', async ({
  page,
  request,
  createAgent,
}) => {
  const name = '在线状态 Agent';
  const startup = (hold: boolean) =>
    json(request.put('/api/__test/native/startup', { data: { name, hold } }));
  await startup(true);
  const agent = await createAgent(name);
  await page.goto('/');
  await page.getByRole('button', { name: '打开聊天列表' }).click();
  await selectAgent(page, name);
  const status = page.getByTestId('agent-status');
  await expect(status).toHaveText('启动中');
  await startup(false);
  await expect(status).toHaveText('空闲');
  await page.getByRole('button', { name: '停止 Agent', exact: true }).click();
  await expect(status).toHaveText('已停止');
  await page.getByRole('button', { name: '恢复 Agent', exact: true }).click();
  await expect(status).toHaveText('空闲');

  await send(page, '请向我提问');
  await expect(status).toHaveText('等你');
  await page.getByRole('button', { name: '待处理', exact: true }).click();
  await pending(page)
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByRole('button', { name: '查看问题' })
    .click();
  await expect(page.getByText('请选择下一步')).toBeVisible();
  await page.getByRole('radio', { name: /^继续/ }).check();
  await page.getByRole('button', { name: '提交回答' }).click();
  await expect(status).toHaveText('空闲');

  const group = await json<Channel>(
    request.post('/api/channels', { data: { name: '执行来源验收群', memberIds: [agent.id] } }),
  );
  await page
    .getByRole('navigation', { name: '群聊', exact: true })
    .getByRole('button', { name: /^执行来源验收群/ })
    .click();
  await send(page, '保持执行以验证 steer');
  await expect(page.getByText('正在处理', { exact: true })).toBeVisible();
  await openAgentDetails(page, name);
  await expect(status).toHaveText('忙碌');
  await expect(inspector(page)).toContainText(`正在处理 ${group.name}`);
  const source = inspector(page).getByRole('combobox', { name: '执行来源频道' });
  const runs = inspector(page).locator('details[data-run]');
  await expect(runs).toHaveCount(2);
  await source.selectOption(group.id);
  await expect(runs).toHaveCount(1);
  await expect(runs.first()).toContainText(group.name);
  await source.selectOption(agent.channelId);
  await expect(runs).toHaveCount(1);
  await expect(runs.first()).toContainText('私聊 1 条');
  await source.selectOption({ label: '全部频道' });
  await expect(runs).toHaveCount(2);
  await page.getByRole('button', { name: '停止 Agent', exact: true }).click();
  await expect(status).toHaveText('已停止');
  await inspector(page).getByRole('button', { name: '恢复', exact: true }).click();
  await expect(status).toHaveText('空闲');
  await inspector(page).getByRole('button', { name: '关闭详情' }).click();

  await json(
    request.put(`/api/__test/native/agents/${agent.id}/turn-failure`, {
      data: { failure: 'unknown' },
    }),
  );
  await send(page, '核对原生执行');
  await expect(status).toHaveText('需要处理');
  const message = page
    .getByRole('article', { name: '你的消息' })
    .filter({ hasText: '核对原生执行' });
  await message.getByRole('button', { name: '需处理' }).click();
  await expect(inspector(page).getByText('待核对', { exact: true })).toBeVisible();
  await inspector(page).getByRole('button', { name: '查看待处理' }).click();
  await expect(pending(page).getByRole('listitem').filter({ hasText: '投递待核对' })).toBeVisible();
  await expect(pending(page).getByRole('listitem').filter({ hasText: '执行待核对' })).toBeVisible();
});

test('catches up incrementally with polling and resumes the SSE stream', async ({
  page,
  request,
}) => {
  const channel = await json<Channel>(
    request.post('/api/channels', { data: { name: '断线补齐验收群', memberIds: [] } }),
  );
  await json(request.patch(`/api/channels/${channel.id}`, { data: { paused: true } }));
  await page.addInitScript((id) => localStorage.setItem('isles.channel', id), channel.id);
  let blockStream = true;
  let polls = 0;
  await page.route(
    (url) => url.pathname === '/api/events',
    (route) => {
      if (route.request().resourceType() !== 'eventsource') polls++;
      else if (blockStream) return route.fulfill({ status: 503, body: 'Stream paused for test' });
      return route.continue();
    },
  );
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: channel.name })).toBeVisible();
  await expect.poll(() => polls).toBeGreaterThan(0);
  const arrivals = page.getByRole('article', { name: '你的消息' });
  const afters = new Set<string>();
  page.on('request', (entry) => {
    const url = new URL(entry.url());
    const after = url.searchParams.get('after');
    if (url.pathname === `/api/channels/${channel.id}/messages` && after) afters.add(after);
  });
  for (let index = 1; index <= 105; index++)
    await json(
      request.post(`/api/channels/${channel.id}/messages`, {
        data: { body: `断线期间消息 ${index}`, clientId: `polling-${index}` },
      }),
    );
  await expect(arrivals).toHaveCount(105);
  await expect(arrivals.first()).toContainText('断线期间消息 1');
  await expect(arrivals.last()).toContainText('断线期间消息 105');
  expect(afters.size).toBeGreaterThan(1);
  blockStream = false;
  const live = await page.waitForResponse(
    (response) =>
      response.url().includes('/api/events?') &&
      response.request().resourceType() === 'eventsource' &&
      response.ok(),
  );
  expect(live.status()).toBe(200);
  await json(
    request.post(`/api/channels/${channel.id}/messages`, {
      data: { body: '恢复实时更新', clientId: 'stream-resumed' },
    }),
  );
  await expect(arrivals).toHaveCount(106);
  await expect(arrivals.last()).toContainText('恢复实时更新');
});
