import { expect, test, type Page } from '@playwright/test';
import type { Agent } from '@isles/contracts';
import { randomUUID } from 'node:crypto';

const none = { createGroups: false, createAgents: false, createEventSources: false };

async function agentState(page: Page, id: string) {
  const { agent } = await (await page.request.get(`/api/agents/${id}`)).json();
  return agent as Agent;
}

async function createRoot(page: Page, name: string) {
  const response = await page.request.post('/api/agents', {
    data: {
      harness: 'codex',
      name,
      model: 'test-model',
      reasoningEffort: 'high',
      permissions: { createAgents: true },
    },
  });
  expect(response.status()).toBe(201);
  const agent = (await response.json()) as Agent;
  await expect.poll(async () => (await agentState(page, agent.id)).onlineStatus).toBe('idle');
  return agent;
}

async function createChild(page: Page, creator: Agent, name: string, createAgents: boolean) {
  const response = await page.request.post(`/api/__test/agents/${creator.id}/created-agents`, {
    data: { name, role: '子角色', permissions: { createAgents } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const { agentId } = (await response.json()) as { agentId: string };
  await expect.poll(async () => (await agentState(page, agentId)).onlineStatus).toBe('idle');
  return agentState(page, agentId);
}

const openAgent = async (page: Page, name: string) => {
  await page
    .getByRole('navigation', { name: 'Agents', exact: true })
    .getByRole('button', { name: new RegExp(name) })
    .first()
    .click();
  const inspector = page.getByTestId('inspector');
  if (!(await inspector.isVisible()))
    await page.getByRole('button', { name: 'Agent 详情', exact: true }).click();
  return inspector;
};

test('sets the three permissions at creation, in the details and in the edit dialog', async ({
  page,
}) => {
  const name = `权限-${randomUUID().slice(0, 6)}`;
  let agent: Agent | undefined;
  try {
    await page.goto('/');
    await page.getByRole('button', { name: '新建 Agent', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: '新建 Agent', exact: true });
    const boxes = ['建群与管理自己建的群', '创建 Agent', '创建事件源'];
    for (const box of boxes)
      await expect(dialog.getByRole('checkbox', { name: box, exact: true })).not.toBeChecked();
    await dialog.getByLabel('名称').fill(name);
    await dialog.getByLabel('模型', { exact: true }).selectOption('test-model');
    await dialog.getByLabel('推理等级').selectOption('max');
    await dialog.getByRole('checkbox', { name: '创建 Agent', exact: true }).check();
    await dialog.getByRole('checkbox', { name: '创建事件源', exact: true }).check();
    const [created] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/agents/batch') && response.request().method() === 'POST',
      ),
      dialog.getByRole('button', { name: '创建 Agent', exact: true }).click(),
    ]);
    expect(created.request().postDataJSON().permissions).toEqual({
      createGroups: false,
      createAgents: true,
      createEventSources: true,
    });
    agent = ((await created.json()).agents as Agent[])[0]!;
    await expect.poll(async () => (await agentState(page, agent!.id)).onlineStatus).toBe('idle');

    const inspector = await openAgent(page, name);
    const groups = inspector.getByRole('checkbox', { name: '建群与管理自己建的群' });
    await expect(groups).not.toBeChecked();
    await expect(inspector.getByRole('checkbox', { name: '创建 Agent' })).toBeChecked();
    await expect(inspector.getByRole('checkbox', { name: '创建事件源' })).toBeChecked();
    const [patch] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/agents/${agent!.id}`) &&
          response.request().method() === 'PATCH',
      ),
      groups.check(),
    ]);
    expect(patch.request().postDataJSON()).toEqual({
      permissions: { createGroups: true, createAgents: true, createEventSources: true },
    });
    await expect(groups).toBeChecked();

    await inspector.getByRole('button', { name: '编辑 Agent', exact: true }).click();
    const edit = page.getByRole('dialog', { name: '编辑 Agent', exact: true });
    await expect(edit.getByRole('checkbox', { name: '创建 Agent' })).toBeChecked();
    await edit.getByRole('checkbox', { name: '创建 Agent' }).uncheck();
    await edit.getByRole('checkbox', { name: '创建事件源' }).uncheck();
    const [saved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith(`/api/agents/${agent!.id}`) &&
          response.request().method() === 'PATCH',
      ),
      edit.getByRole('button', { name: '保存修改', exact: true }).click(),
    ]);
    expect(saved.request().postDataJSON()).toEqual({
      permissions: { createGroups: true, createAgents: false, createEventSources: false },
    });
    await expect(edit).not.toBeVisible();
    await expect(inspector.getByRole('checkbox', { name: '创建 Agent' })).not.toBeChecked();
    expect((await agentState(page, agent.id)).permissions).toEqual({
      ...none,
      createGroups: true,
    });
  } finally {
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});

test('shows creators and created Agents, nests the sidebar and controls a whole subtree', async ({
  page,
}) => {
  const prefix = `编排-${randomUUID().slice(0, 6)}`;
  const created: Agent[] = [];
  try {
    const root = await createRoot(page, `${prefix}-根`);
    created.push(root);
    const child = await createChild(page, root, `${prefix}-子`, true);
    created.push(child);
    const grandchild = await createChild(page, child, `${prefix}-孙`, false);
    created.push(grandchild);
    expect([child.createdBy, grandchild.createdBy]).toEqual([root.id, child.id]);

    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    const nav = page.getByRole('navigation', { name: 'Agents', exact: true });
    const entry = (name: string) =>
      nav.getByRole('button', { name: new RegExp(`${name}(?!-)`) }).first();
    await expect(entry(`${prefix}-根`)).toHaveAttribute('data-depth', '0');
    await expect(entry(`${prefix}-子`)).toHaveAttribute('data-depth', '1');
    await expect(entry(`${prefix}-孙`)).toHaveAttribute('data-depth', '2');
    const order = await nav
      .getByRole('button')
      .evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ''));
    const at = (name: string) => order.findIndex((text) => text.includes(name));
    expect(at(`${prefix}-子`)).toBe(at(`${prefix}-根`) + 1);
    expect(at(`${prefix}-孙`)).toBe(at(`${prefix}-子`) + 1);

    // Searching lists matches flat.
    await page.getByLabel('搜索聊天').fill(prefix);
    await expect(entry(`${prefix}-孙`)).toHaveAttribute('data-depth', '0');
    await page.getByLabel('搜索聊天').fill('');
    await expect(entry(`${prefix}-孙`)).toHaveAttribute('data-depth', '2');

    let inspector = await openAgent(page, `${prefix}-根`);
    await expect(inspector.getByTestId('agent-creator')).toHaveText('由 Admin 创建');
    const children = inspector.getByRole('list', { name: '创建的 Agent' });
    await expect(children.getByRole('button')).toHaveCount(1);
    await expect(children).toContainText(`${prefix}-子`);

    const controls = async () =>
      Promise.all(created.map(async ({ id }) => (await agentState(page, id)).control));
    await inspector.getByRole('button', { name: '停止全部', exact: true }).click();
    await expect.poll(controls).toEqual(['stopped', 'stopped', 'stopped']);
    await inspector.getByRole('button', { name: '恢复全部', exact: true }).click();
    await expect.poll(controls).toEqual(['running', 'running', 'running']);
    await expect
      .poll(async () => (await agentState(page, grandchild.id)).onlineStatus)
      .toBe('idle');

    await children.getByRole('button', { name: new RegExp(`${prefix}-子`) }).click();
    inspector = page.getByTestId('inspector');
    await expect(page.getByRole('heading', { name: `${prefix}-子`, level: 1 })).toBeVisible();
    await expect(inspector.getByTestId('agent-creator')).toContainText(`由 ${prefix}-根 创建`);
    await expect(
      inspector.getByRole('list', { name: '创建的 Agent' }).getByRole('button'),
    ).toHaveCount(1);
    // The grandchild has no descendants and no tree controls.
    await openAgent(page, `${prefix}-孙`);
    await expect(inspector.getByRole('button', { name: '停止全部', exact: true })).toHaveCount(0);
    await expect(
      inspector.getByRole('button', { name: `${prefix}-子`, exact: true }),
    ).toBeVisible();

    // A deleted creator leaves its Agents at the top level, with its name kept.
    expect((await page.request.delete(`/api/agents/${root.id}`)).ok()).toBe(true);
    await expect(entry(`${prefix}-子`)).toHaveAttribute('data-depth', '0');
    await expect(entry(`${prefix}-孙`)).toHaveAttribute('data-depth', '1');
    await openAgent(page, `${prefix}-子`);
    await expect(inspector.getByTestId('agent-creator')).toHaveText(
      `由 ${prefix}-根（已删除）创建`,
    );
  } finally {
    for (const agent of created) await page.request.delete(`/api/agents/${agent.id}`);
  }
});

test('selects tools and skills for one member, then revokes them in the editor', async ({
  page,
}, testInfo) => {
  const name = '技能验证-' + randomUUID().slice(0, 6);
  let agent: Agent | undefined;
  try {
    await page.goto('/');
    await page.getByRole('button', { name: '新建 Agent', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: '新建 Agent', exact: true });
    await dialog.getByLabel('名称').fill(name);
    await dialog.getByLabel('模型', { exact: true }).selectOption('test-model');
    const labels = ['独立浏览器', 'preview', 'accessibility'];
    for (const option of labels) {
      const box = dialog.getByRole('checkbox', { name: option, exact: true });
      await expect(box).not.toBeChecked();
      await box.check();
    }
    await expect(dialog.getByText('检查键盘焦点')).toBeVisible();
    await dialog.getByText('工具和技能', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('capabilities.png') });
    const [created] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/agents/batch')),
      dialog.getByRole('button', { name: '创建 Agent', exact: true }).click(),
    ]);
    agent = (await created.json()).agents[0] as Agent;
    expect(agent.tools).toEqual(['browser', 'preview']);
    expect(agent.skills).toEqual(['accessibility']);
    await expect.poll(async () => (await agentState(page, agent!.id)).onlineStatus).toBe('idle');
    const inspector = await openAgent(page, name);
    await expect(inspector.getByLabel('成员工具和技能')).toContainText('独立浏览器、preview');
    await expect(inspector.getByLabel('成员工具和技能')).toContainText('accessibility');
    await inspector.getByRole('button', { name: '编辑 Agent', exact: true }).click();
    const edit = page.getByRole('dialog', { name: '编辑 Agent', exact: true });
    for (const option of labels) {
      const box = edit.getByRole('checkbox', { name: option, exact: true });
      await expect(box).toBeChecked();
      await box.uncheck();
    }
    const [saved] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/agents/' + agent!.id) &&
          response.request().method() === 'PATCH',
      ),
      edit.getByRole('button', { name: '保存修改', exact: true }).click(),
    ]);
    expect(saved.request().postDataJSON()).toEqual({ tools: [], skills: [] });
    await expect(edit).not.toBeVisible();
    await expect(inspector.getByLabel('成员工具和技能')).not.toContainText('preview');
    const current = await agentState(page, agent.id);
    expect(current.tools).toEqual([]);
    expect(current.skills).toEqual([]);
  } finally {
    if (agent) await page.request.delete('/api/agents/' + agent.id);
  }
});
