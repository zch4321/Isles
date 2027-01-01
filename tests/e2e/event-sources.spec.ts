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

async function removeSources(page: Page, names: string[]) {
  const { sources } = (await (await page.request.get('/api/event-sources')).json()) as {
    sources: { id: string; name: string }[];
  };
  for (const source of sources)
    if (names.includes(source.name)) await page.request.delete(`/api/event-sources/${source.id}`);
}

const hook = (page: Page, url: string, body = '{"action":"opened"}') =>
  page.request.post(url, {
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'pull_request' },
    data: body,
  });

test('creates an event source, receives a request, then disables, rotates and deletes it', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const suffix = randomUUID().slice(0, 6);
  const name = `GitHub-${suffix}`;
  const agentName = `事件目标-${suffix}`;
  let agent: Agent | undefined;
  try {
    agent = await createAgent(page, agentName);
    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    await page.getByRole('button', { name: '定时与事件', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '定时与事件', exact: true });
    await expect(dialog.getByTestId('events-disabled')).toHaveCount(0);
    await dialog.getByRole('button', { name: '新建事件源', exact: true }).click();
    const form = dialog.getByRole('form', { name: '新建事件源' });
    await form.getByLabel('名称', { exact: true }).fill(name);
    await form.getByLabel('目标频道').selectOption({ label: `与 ${agentName} 的私聊` });
    await form.getByRole('button', { name: '创建事件源', exact: true }).click();

    const panel = dialog.getByTestId('event-source-url-panel');
    await expect(panel).toContainText('请现在复制这个地址，之后可以轮换生成新地址。');
    const url = await panel.getByTestId('event-source-url').inputValue();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hooks\/[\w-]+\/[\w-]{43}$/);
    await panel.getByRole('button', { name: '复制接收地址' }).click();
    await expect(panel).toContainText('已复制');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);

    const row = dialog.getByTestId('event-source-row').filter({ hasText: name });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Admin');
    await expect(row).toContainText(`与 ${agentName} 的私聊`);
    await expect(row.getByTestId('event-source-status')).toHaveText('接收中');
    await expect(row.getByTestId('event-source-received')).toHaveText('—');
    await expect(row).not.toContainText(url.split('/').pop()!);

    const response = await hook(page, url);
    expect(response.status()).toBe(202);
    await expect(row.getByTestId('event-source-received')).not.toHaveText('—');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page
      .getByRole('button', { name: new RegExp(agentName) })
      .first()
      .click();
    const message = page.locator('[data-sender="event"]').first();
    await expect(message).toContainText(name, { timeout: 15_000 });
    await expect(message).toContainText('{"action":"opened"}');
    await expect(message.getByTestId('source-badge')).toHaveText('事件');
    await expect(message.getByTestId('source-type')).toContainText('pull_request');

    await page.getByRole('button', { name: '定时与事件', exact: true }).click();
    await row.getByRole('button', { name: `停用事件源 ${name}`, exact: true }).click();
    await expect(row.getByTestId('event-source-status')).toHaveText('已停用');
    expect((await hook(page, url)).status()).toBe(404);
    await row.getByRole('button', { name: `启用事件源 ${name}`, exact: true }).click();
    await expect(row.getByTestId('event-source-status')).toHaveText('接收中');
    expect((await hook(page, url)).status()).toBe(202);

    await row.getByRole('button', { name: `轮换事件源 ${name} 的地址`, exact: true }).click();
    await expect(panel).toContainText('请现在复制这个地址');
    const rotated = await panel.getByTestId('event-source-url').inputValue();
    expect(rotated).not.toBe(url);
    expect(rotated.split('/')[4]).toBe(url.split('/')[4]);
    expect((await hook(page, url)).status()).toBe(404);
    expect((await hook(page, rotated)).status()).toBe(202);

    await row.getByRole('button', { name: `删除事件源 ${name}`, exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    expect((await hook(page, rotated)).status()).toBe(404);
  } finally {
    await removeSources(page, [name]);
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});

test('shows how to turn on event reception when it is off', async ({ page }) => {
  await page.route('**/api/event-sources', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { enabled: false, publicUrl: null, sources: [] } })
      : route.continue(),
  );
  await page.goto('/');
  await page.getByRole('button', { name: '打开聊天列表' }).click();
  await page.getByRole('button', { name: '定时与事件', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '定时与事件', exact: true });
  await expect(dialog.getByTestId('events-disabled')).toContainText(
    '在 config.toml 的 [events] 中设置 listen 与 public_url，重启 Isles 后生效。',
  );
  await expect(dialog.getByRole('button', { name: '新建事件源', exact: true })).toBeDisabled();
});

test('lists the event sources an Agent created in its details', async ({ page }) => {
  const suffix = randomUUID().slice(0, 6);
  const name = `Agent 事件源-${suffix}`;
  const agentName = `事件创建者-${suffix}`;
  let agent: Agent | undefined;
  try {
    agent = await createAgent(page, agentName);
    const granted = await page.request.patch(`/api/agents/${agent.id}`, {
      data: { permissions: { createEventSources: true } },
    });
    expect(granted.ok()).toBe(true);
    const created = await page.request.post(`/api/__test/agents/${agent.id}/event-sources`, {
      data: { name, channelId: agent.selfChannelId },
    });
    expect(created.ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: '打开聊天列表' }).click();
    await page
      .getByRole('button', { name: new RegExp(agentName) })
      .first()
      .click();
    await page.getByRole('button', { name: 'Agent 详情', exact: true }).click();
    const item = page.getByTestId('inspector').getByTestId('agent-event-source');
    await expect(item).toContainText(name);
    await expect(item).toContainText('接收中');
    await expect(item).toContainText('尚未收到请求');
  } finally {
    await removeSources(page, [name]);
    if (agent) await page.request.delete(`/api/agents/${agent.id}`);
  }
});
