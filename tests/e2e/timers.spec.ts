import { expect, test, type Page } from '@playwright/test';
import type { Agent } from '@isles/contracts';
import { randomUUID } from 'node:crypto';

async function createAgent(page: Page, name: string) {
  const response = await page.request.post('/api/agents', {
    data: { harness: 'codex', name, model: 'test-model', reasoningEffort: 'max' },
  });
  expect(response.status()).toBe(201);
  const agent = (await response.json()) as Agent;
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/agents/${agent.id}`)).json()).agent.onlineStatus,
    )
    .toBe('idle');
  return agent;
}

async function removeTimers(page: Page, names: string[]) {
  const { timers } = (await (await page.request.get('/api/timers')).json()) as {
    timers: { id: string; name: string }[];
  };
  for (const timer of timers)
    if (names.includes(timer.name)) await page.request.delete(`/api/timers/${timer.id}`);
}

test('creates, pauses, resumes and deletes a timer from the timers page', async ({ page }) => {
  const suffix = randomUUID().slice(0, 6);
  const name = `日报-${suffix}`;
  const agentName = `定时目标-${suffix}`;
  let agent: Agent | undefined;
  try {
    agent = await createAgent(page, agentName);
    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    await page.getByRole('button', { name: '定时与事件', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '定时与事件', exact: true });
    await dialog.getByRole('button', { name: '新建定时', exact: true }).click();
    const form = dialog.getByRole('form', { name: '新建定时' });
    await form.getByLabel('名称', { exact: true }).fill(name);
    await form.getByLabel('目标频道').selectOption({ label: `与 ${agentName} 的私聊` });
    await form.getByLabel('正文').fill('请汇报今天的进度');
    await form.getByLabel('规则', { exact: true }).selectOption('cron');
    await form.getByLabel('Cron', { exact: true }).fill('not a cron');
    await form.getByLabel('时区').fill('Asia/Shanghai');
    await form.getByRole('button', { name: '创建定时', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('cron');
    await form.getByLabel('Cron', { exact: true }).fill('0 18 * * 1-5');
    await form.getByRole('button', { name: '创建定时', exact: true }).click();

    const row = dialog.getByTestId('timer-row').filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Admin');
    await expect(row).toContainText(`与 ${agentName} 的私聊`);
    await expect(row).toContainText('cron 0 18 * * 1-5 · Asia/Shanghai');
    await expect(row).toContainText('请汇报今天的进度');
    await expect(row.getByTestId('timer-status')).toHaveText('运行中');
    await expect(row).not.toContainText('下次触发—');

    await row.getByRole('button', { name: `暂停定时 ${name}`, exact: true }).click();
    await expect(row.getByTestId('timer-status')).toHaveText('已暂停');
    await row.getByRole('button', { name: `恢复定时 ${name}`, exact: true }).click();
    await expect(row.getByTestId('timer-status')).toHaveText('运行中');

    await row.getByRole('button', { name: `删除定时 ${name}`, exact: true }).click();
    await expect(row).toHaveCount(0);
    expect(
      ((await (await page.request.get('/api/timers')).json()) as { timers: unknown[] }).timers.some(
        (timer) => (timer as { name: string }).name === name,
      ),
    ).toBe(false);
  } finally {
    await removeTimers(page, [name]);
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});

test('shows the personal channel read-only from Agent details with its timer messages', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 6);
  const name = `个人-${suffix}`;
  const adminTimer = `检查 CI-${suffix}`;
  const agentTimer = `自己的提醒-${suffix}`;
  let agent: Agent | undefined;
  try {
    agent = await createAgent(page, name);
    const created = await page.request.post(`/api/__test/agents/${agent.id}/timers`, {
      data: { name: agentTimer, channelId: agent.selfChannelId, body: '稍后查看', after: 'PT1H' },
    });
    expect(created.ok()).toBe(true);
    const fired = await page.request.post('/api/timers', {
      data: { name: adminTimer, channelId: agent.selfChannelId, body: '看 PR #42', after: 'PT2S' },
    });
    expect(fired.status()).toBe(201);

    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    await expect(page.getByRole('navigation', { name: 'Agents' })).not.toContainText('个人频道');
    await page
      .getByRole('button', { name: new RegExp(name) })
      .first()
      .click();
    await page.getByRole('button', { name: 'Agent 详情', exact: true }).click();
    const inspector = page.getByTestId('inspector');
    await expect(inspector.getByTestId('agent-timer')).toContainText(agentTimer);
    await inspector.getByTestId('open-self-channel').click();

    await expect(page.getByRole('heading', { name: `${name} · 个人频道`, level: 1 })).toBeVisible();
    await expect(page.getByTestId('self-chat-notice')).toHaveText(
      `这是 ${name} 的个人频道，接收定时与事件消息。`,
    );
    await expect(page.getByRole('textbox', { name: '消息输入' })).toHaveCount(0);
    const message = page.locator('[data-sender="timer"]').first();
    await expect(message).toContainText(adminTimer, { timeout: 15_000 });
    await expect(message).toContainText('看 PR #42');
    await expect(message.getByTestId('source-badge')).toHaveText('定时');
    await expect(message.getByTestId('source-meta')).toContainText('预定');

    await page.getByRole('button', { name: '暂停讨论', exact: true }).click();
    await expect(page.getByTestId('group-status')).toHaveText('已暂停');
    await expect(page.getByTestId('self-chat-notice')).toBeVisible();
    await page.getByRole('button', { name: '继续讨论', exact: true }).click();
    await expect(page.getByTestId('group-status')).toHaveCount(0);

    await page.getByRole('button', { name: '定时与事件', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '定时与事件', exact: true });
    await expect(dialog.getByTestId('timer-row').filter({ hasText: adminTimer })).toContainText(
      '已完成',
    );
    await expect(dialog.getByTestId('timer-row').filter({ hasText: agentTimer })).toContainText(
      name,
    );
  } finally {
    await removeTimers(page, [adminTimer, agentTimer]);
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});
