import { expect, test, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Agent } from '@isles/contracts';

function setupTeam(request: APIRequestContext) {
  const agents: Agent[] = [];
  const token = randomUUID().slice(0, 6);
  const create = async (label: string, creator?: Agent) => {
    const name = label + token;
    const res = await request.post(
      creator ? `/api/__test/agents/${creator.id}/created-agents` : '/api/agents',
      {
        data: {
          name,
          harness: 'codex',
          model: 'test-model',
          reasoningEffort: 'high',
          permissions: { createAgents: true },
        },
      },
    );
    expect(res.ok(), await res.text()).toBeTruthy();
    const data = await res.json();
    const id = creator ? data.agentId : data.id;
    const get = async () => (await (await request.get('/api/agents/' + id)).json()).agent as Agent;
    await expect.poll(async () => (await get()).onlineStatus).toBe('idle');
    const agent = await get();
    agents.push(agent);
    return agent;
  };

  return { agents, create };
}
test('tracks real agent messages, consults two members from a decision and returns to it', async ({
  page,
  request,
}) => {
  const { agents, create } = setupTeam(request);
  try {
    const root = await create('产品');
    const design = await create('设计', root);
    const dev = await create('研发');
    const send = async (agent: Agent, args: Record<string, unknown>) => {
      const res = await request.post(`/api/__test/agents/${agent.id}/tool`, {
        data: { name: 'send_message', args },
      });
      expect((await res.json()).isError).toBeFalsy();
    };
    await page.goto('/');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.getByRole('heading', { name: '协作全景' })).toBeVisible();
    await button('折叠' + root.name + '的下属').click();
    await expect(button('查看成员 ' + design.name)).toHaveCount(0);
    await page.getByLabel('定位成员').fill(design.name);
    await page.getByLabel('定位成员').press('Enter');
    await expect(button('查看成员 ' + design.name)).toBeVisible();
    await expect(
      page.getByTestId('org-inspector').getByRole('heading', { name: design.name, exact: true }),
    ).toBeVisible();
    await button('关闭成员信息').click();
    await send(dev, {
      channelId: 'agent:' + design.id,
      body: '我在等待设计稿',
      waitingFor: { agentId: design.id, reason: '窄屏稿' },
    });
    const wait = button(dev.name + ' → ' + design.name + ' 等待');
    await wait.click();
    await expect(page.getByTestId('org-inspector')).toContainText('我在等待设计稿');
    await button('关闭成员信息').click();
    await send(dev, {
      channelId: 'private',
      body: '拿到设计稿了',
      important: true,
      waitingFor: { agentId: design.id, reason: null },
    });
    await expect(wait).toHaveCount(0);
    await page.getByRole('button', { name: /^重要告知/ }).click();
    await page.locator('.alert-row').filter({ hasText: '拿到设计稿了' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '标为已读' }).click();
    await page.reload();
    await expect(page.locator('.alert-row').filter({ hasText: '拿到设计稿了' })).toHaveCount(0);
    await page.getByTestId('nav-org').click();
    await page.getByRole('button', { name: /^重要告知/ }).click();
    await page.getByRole('combobox', { name: '告知状态' }).click();
    await page.getByRole('option', { name: '全部告知' }).click();
    await expect(page.locator('.alert-row').filter({ hasText: '拿到设计稿了' })).toBeVisible();
    await request.post(`/api/channels/${root.channelId}/messages`, {
      data: { body: '请向我提问', clientId: randomUUID() },
    });
    await page.getByRole('button', { name: /^等我决定/ }).click();
    await page.locator('.alert-row').filter({ hasText: root.name }).click();
    await page.getByRole('radio', { name: /^继续/ }).check();
    await page.getByRole('dialog').getByRole('button', { name: '征求意见' }).click();
    for (const a of [dev, design])
      await page.getByRole('checkbox', { name: a.name, exact: true }).check();
    await button('分别发送给 2 人').click();
    await expect(page.locator('.comparison .markdown')).toHaveCount(2);
    await page.getByLabel('追问' + dev.name, { exact: true }).fill('请列出风险');
    await button('发送追问给' + dev.name).click();
    await expect(page.locator('.comparison')).toContainText('MCP 回复：请列出风险');
    await page.locator('.comparison').getByRole('checkbox').first().check();
    await button('带到群聊').click();
    const group = page.getByRole('dialog', { name: '新建群聊' });
    await expect(group.getByRole('checkbox', { checked: true })).toHaveCount(2);
    await group.getByRole('button', { name: '取消' }).click();
    await expect(page.getByRole('radio', { name: /^继续/ })).toBeChecked();
    await page.getByRole('dialog').getByRole('button', { name: '征求意见' }).click();
    await page
      .getByRole('dialog', { name: '分别私聊' })
      .getByRole('button', { name: '关闭' })
      .click();
    await expect(page.getByRole('radio', { name: /^继续/ })).toBeChecked();
    await button('提交回答').click();
    await expect(page.locator('.alert-row').filter({ hasText: root.name })).toHaveCount(0);
    await page.getByTestId('nav-org').click();
    await button('查看成员 ' + dev.name).click();
    await button('私聊').click();
    await button('对照回复 ↗').click();
    await expect(page.locator('.column')).toHaveCount(2);
    await expect(page.locator('.comparison')).toContainText('MCP 回复：请列出风险');
    await button('返回').click();
    await page.reload();
    await button('征求意见').click();
    const draft = page.getByLabel('向多位成员提问');
    await draft.fill('下个问题的草稿');
    await page.getByRole('combobox', { name: '选择历史提问' }).click();
    await page.getByRole('option').first().click();
    await expect(page.locator('.comparison')).toContainText('MCP 回复：请列出风险');
    await page.setViewportSize({ width: 390, height: 844 });
    const chooser = page.getByRole('combobox', { name: '切换对照成员' });
    await expect(chooser).toContainText('1 / 2');
    await button('下一位成员').click();
    await expect(chooser).toContainText('2 / 2');
    await expect(page.locator('.column').last()).toBeInViewport({ ratio: 0.75 });
    await chooser.click();
    await page.getByRole('option', { name: /1 \/ 2/ }).click();
    await expect(page.locator('.column').first()).toBeInViewport({ ratio: 0.75 });
    await button('返回提问').click();
    await expect(draft).toHaveValue('下个问题的草稿');
    await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: /^协作全景/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('org-outline')).toBeVisible();
    expect(
      await page.locator('.org-workspace').evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  } finally {
    await page.close();
    for (const a of agents.reverse()) await request.delete('/api/agents/' + a.id);
  }
});

test('filters the actual hierarchy with keyboard controls, finds clustered leaves, and tracks viewport changes', async ({
  page,
  request,
}) => {
  const { agents, create } = setupTeam(request);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    const root = await create('技术');
    const sibling = await create('运营');
    const lead = await create('前端', root);
    const workers = [];
    for (const name of ['交互', '视觉', '键盘', '触屏']) workers.push(await create(name, lead));
    const target = workers[2]!;
    await page.goto('/');
    await expect(button('展开' + lead.name + '的 4 位并行成员')).toBeVisible();
    await button('筛选组织').click();
    const filter = page.getByRole('combobox', { name: '按分支筛选' });
    await filter.press('Enter');
    await expect(page.getByRole('option', { name: root.name })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filter).toBeFocused();
    await filter.click();
    await page.getByRole('option', { name: root.name }).click();
    await page.keyboard.press('Escape');
    await expect(button('查看成员 ' + sibling.name)).toHaveCount(0);
    await expect(button('查看成员 ' + lead.name)).toBeVisible();
    await expect(button('查看成员 ' + lead.name)).toHaveAttribute(
      'title',
      [lead.name, lead.harness, lead.model, '空闲'].join(' · '),
    );
    const search = page.getByLabel('定位成员或群聊');
    await search.fill(target.name);
    await search.press('Enter');
    await expect(page.getByTestId('org-inspector')).toContainText(target.name);
    await expect(button('查看成员 ' + target.name)).toBeVisible();
    await button('关闭成员信息').click();
    await search.fill(sibling.name);
    await search.press('Enter');
    await expect(page.getByTestId('org-inspector')).toContainText(sibling.name);
    await page.getByTestId('nav-split').click();
    const chatTitle = (name: string) => page.getByRole('heading', { name, level: 1, exact: true });
    await expect(chatTitle(sibling.name)).toBeVisible();
    const message = page.getByRole('textbox', { name: '消息输入' });
    await message.fill('运营草稿');
    await button('查看成员 ' + lead.name).click();
    await expect(chatTitle(lead.name)).toBeVisible();
    await expect(message).toHaveValue('');
    await button('查看成员 ' + sibling.name).click();
    await expect(message).toHaveValue('运营草稿');
    await button('聊天操作').click();
    await page.getByRole('menuitem', { name: '在组织图中定位' }).click();
    await expect(page.getByTestId('org-inspector')).toContainText(sibling.name);
    await button('关闭成员信息').click();
    await page.getByTestId('islands-view').click();
    await expect(page.locator('.island-header').filter({ hasText: 'Codex' })).toBeVisible();
    const period = page.getByRole('combobox', { name: '选择交流时段' });
    await period.click();
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/overview?hours=1') && r.ok()),
      page.getByRole('option', { name: '最近 1 小时' }).click(),
    ]);
    await expect(period).toHaveText('最近 1 小时');
    await button('深色模式').click();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('org-outline')).toBeVisible();
    await page.getByTestId('tree-view').click();
    await expect(page.getByTestId('org-canvas')).toBeVisible();
    await expect(page.getByTestId('org-canvas')).toHaveClass(/vertical/);
    await button('查看成员 ' + lead.name).click();
    await page.getByRole('dialog').getByRole('button', { name: '私聊', exact: true }).click();
    const composer = page.getByRole('textbox', { name: '消息输入' });
    await composer.fill('切换分屏后继续写');
    await page.getByTestId('nav-split').click();
    await expect(composer).toHaveValue('切换分屏后继续写');
    await expect(page.getByTestId('org-canvas')).toBeVisible();
    await page.getByTestId('nav-org').click();
    await page.getByTestId('nav-split').click();
    await expect(composer).toHaveValue('切换分屏后继续写');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    for (const a of agents.reverse()) await request.delete('/api/agents/' + a.id);
  }
});

test('keeps pending answers when switching between the inbox, chat, and small-screen split view', async ({
  page,
  request,
}) => {
  const { agents, create } = setupTeam(request);
  try {
    const owner = await create('决策');
    await request.post('/api/channels/' + owner.channelId + '/messages', {
      data: { body: '请向我提问', clientId: randomUUID() },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: /^等我决定/ }).click();
    await page.locator('.alert-row').filter({ hasText: owner.name }).click();
    await page.getByRole('radio', { name: /^继续/ }).check();
    await page.getByRole('button', { name: '定位成员', exact: true }).click();
    await page
      .getByTestId('org-inspector')
      .getByRole('button', { name: '私聊', exact: true })
      .click();
    await expect(page.getByRole('radio', { name: /^继续/ })).toBeChecked();
    await page.getByTestId('nav-split').click();
    await expect(page.getByRole('textbox', { name: '消息输入' })).toBeInViewport();
    await page.getByRole('button', { name: /等待回答 1/ }).click();
    await expect(page.getByRole('radio', { name: /^继续/ })).toBeChecked();
    await page.getByRole('button', { name: '提交回答' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /等待回答 1/ })).toHaveCount(0);
    await page.getByTestId('nav-triage').click();
    await expect(page.locator('.alert-row').filter({ hasText: owner.name })).toHaveCount(0);
  } finally {
    await page.close();
    for (const a of agents.reverse()) await request.delete('/api/agents/' + a.id);
  }
});
