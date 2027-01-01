import { expect, test } from '@playwright/test';
import type { Agent, Channel } from '@isles/contracts';
import { randomUUID } from 'node:crypto';

async function waitIdle(page: import('@playwright/test').Page, agent: Agent) {
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/agents/${agent.id}`)).json()).agent.onlineStatus,
    )
    .toBe('idle');
}

test('creates an Agent with a role, shows it in the sidebar and details, and edits it', async ({
  page,
}) => {
  const name = `角色-${randomUUID().slice(0, 6)}`;
  let agent: Agent | undefined;
  try {
    await page.goto('/');
    await page.getByRole('button', { name: '新建 Agent', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: '新建 Agent', exact: true });
    await expect(dialog.getByLabel('角色', { exact: true })).toHaveAttribute(
      'placeholder',
      '例如：代码评审',
    );
    await dialog.getByLabel('名称').fill(name);
    await dialog.getByLabel('角色', { exact: true }).fill('代码评审');
    await dialog.getByLabel('角色说明', { exact: true }).fill('只评审，不改代码。');
    await dialog.getByLabel('模型', { exact: true }).selectOption('test-model');
    await dialog.getByLabel('推理等级').selectOption('max');
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/agents/batch') && response.request().method() === 'POST',
      ),
      dialog.getByRole('button', { name: '创建 Agent', exact: true }).click(),
    ]);
    expect(response.request().postDataJSON()).toMatchObject({
      role: '代码评审',
      instructions: '只评审，不改代码。',
    });
    agent = ((await response.json()).agents as Agent[])[0]!;
    expect(agent).toMatchObject({ role: '代码评审', createdBy: 'admin' });
    await waitIdle(page, agent);

    const entry = page.getByRole('button', { name: new RegExp(name) }).first();
    await expect(entry.getByTestId('agent-role')).toHaveText('代码评审');
    await page.getByRole('button', { name: 'Agent 详情', exact: true }).click();
    const inspector = page.getByTestId('inspector');
    await expect(inspector.getByTestId('agent-role')).toHaveText('代码评审');

    await inspector.getByRole('button', { name: '编辑 Agent', exact: true }).click();
    const edit = page.getByRole('dialog', { name: '编辑 Agent', exact: true });
    await expect(edit.getByLabel('角色', { exact: true })).toHaveValue('代码评审');
    await expect(edit.getByLabel('角色说明', { exact: true })).toHaveValue('只评审，不改代码。');
    await edit.getByLabel('角色', { exact: true }).fill('后端实现');
    const [patch] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/agents/${agent!.id}`) &&
          response.request().method() === 'PATCH',
      ),
      edit.getByRole('button', { name: '保存修改', exact: true }).click(),
    ]);
    expect(patch.request().postDataJSON()).toEqual({ role: '后端实现' });
    await expect(edit).not.toBeVisible();
    await expect(entry.getByTestId('agent-role')).toHaveText('后端实现');
    await expect(inspector.getByTestId('agent-role')).toHaveText('后端实现');

    await page.getByRole('button', { name: '编辑 Agent', exact: true }).click();
    await edit.getByLabel('角色', { exact: true }).fill('');
    await edit.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(edit).not.toBeVisible();
    await expect(entry.getByTestId('agent-role')).toHaveCount(0);
    await expect(inspector.getByTestId('agent-role')).toHaveCount(0);
  } finally {
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});

test('lists Agent chats read-only with a hint and lets Admin pause and resume them', async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 6);
  const created: Agent[] = [];
  try {
    for (const name of [`甲-${suffix}`, `乙-${suffix}`]) {
      const response = await page.request.post('/api/agents', {
        data: { harness: 'codex', name, model: 'test-model', reasoningEffort: 'max' },
      });
      expect(response.status()).toBe(201);
      created.push((await response.json()) as Agent);
    }
    for (const agent of created) await waitIdle(page, agent);
    const [first, second] = created as [Agent, Agent];
    const chat = await page.request.post('/api/__test/agent-chats', {
      data: { from: first.id, to: second.id, body: '请看一下这个方案' },
    });
    expect(chat.ok()).toBe(true);
    const { channelId } = (await chat.json()) as { channelId: string };
    const channel = (await (await page.request.get(`/api/channels/${channelId}`)).json())
      .channel as Channel;
    expect(channel.peerAgentId).not.toBeNull();

    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    const section = page.getByRole('navigation', { name: 'Agent 私聊' });
    const item = section.getByRole('button', { name: new RegExp(channel.name) });
    await expect(item).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Agents' })).not.toContainText(' · ');
    await item.click();
    await expect(page.getByRole('heading', { name: channel.name, level: 1 })).toBeVisible();
    await expect(page.locator('[data-sender="agent"]').first()).toContainText('请看一下这个方案');
    await expect(page.getByRole('textbox', { name: '消息输入' })).toHaveCount(0);
    const [left, right] = channel.members.map(({ participant }) => participant.displayName);
    await expect(page.getByTestId('agent-chat-notice')).toHaveText(
      `这是 ${left} 与 ${right} 的私聊。要参与讨论，请拉群或在私聊中交代。`,
    );

    await page.getByRole('button', { name: '暂停讨论', exact: true }).click();
    await expect(page.getByTestId('group-status')).toHaveText('已暂停');
    await expect(page.getByTestId('agent-chat-notice')).toBeVisible();
    await page.getByRole('button', { name: '继续讨论', exact: true }).click();
    await expect(page.getByTestId('group-status')).toHaveCount(0);

    expect((await page.request.delete(`/api/agents/${first.id}`)).ok()).toBe(true);
    created.shift();
    await expect(page.getByRole('navigation', { name: '历史对话' })).toContainText(channel.name);
    await expect(page.getByTestId('group-status')).toHaveText('已删除');
    await expect(page.getByRole('textbox', { name: '消息输入' })).toHaveCount(0);
  } finally {
    for (const agent of created) await page.request.delete(`/api/agents/${agent.id}`);
  }
});
