import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Agent } from '@isles/contracts';

test('tracks real agent messages, consults two members from a decision and returns to it', async ({
  page,
  request,
}) => {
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
    await button('关闭成员信息').click();
    await send(dev, {
      channelId: 'agent:' + design.id,
      body: '我在等待设计稿',
      waitingFor: { agentId: design.id, reason: '窄屏稿' },
    });
    const wait = button(dev.name + ' → ' + design.name + ' 等待');
    await wait.click();
    await expect(page.locator('.graph-inspect')).toContainText('我在等待设计稿');
    await button('关闭成员信息').click();
    await send(dev, {
      channelId: 'private',
      body: '拿到设计稿了',
      important: true,
      waitingFor: { agentId: design.id, reason: null },
    });
    await expect(wait).toHaveCount(0);
    await page.locator('.alert-row').filter({ hasText: '拿到设计稿了' }).click();
    await button('标为已读').click();
    await page.reload();
    await expect(page.locator('.alert-row').filter({ hasText: '拿到设计稿了' })).toHaveCount(0);
    await button('全部').click();
    await expect(page.locator('.alert-row').filter({ hasText: '拿到设计稿了' })).toBeVisible();
    await request.post(`/api/channels/${root.channelId}/messages`, {
      data: { body: '请向我提问', clientId: randomUUID() },
    });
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
    await page.locator('.comparison input[type=checkbox]').first().check();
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
    await button('查看成员 ' + dev.name).click();
    await button('私聊').click();
    await button('对照回复 ↗').click();
    await expect(page.locator('.column')).toHaveCount(2);
    await expect(page.locator('.comparison')).toContainText('MCP 回复：请列出风险');
    await button('返回').click();
    await page.getByRole('button', { name: /^协作全景/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.tree-list')).toBeVisible();
    expect(await page.locator('.overview').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  } finally {
    await page.close();
    for (const a of agents.reverse()) await request.delete('/api/agents/' + a.id);
  }
});
