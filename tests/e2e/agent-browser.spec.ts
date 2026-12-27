import { expect, test } from '@playwright/test';
import type { Agent } from '@isles/contracts';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

test('member browser opens a real page, acts by ref and captures a shareable image in isolation', async ({
  request,
}) => {
  const web = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>Isles preview</title><label>Title <input></label>
    <button>Save</button><output></output>
    <script>
      const result=document.querySelector('output');
      result.textContent=localStorage.getItem('saved')||'No record';
      document.querySelector('button').onclick=()=>{
        result.textContent=document.querySelector('input').value;
        localStorage.setItem('saved',result.textContent);
      }
    </script>`);
  });
  await new Promise<void>((ready) => web.listen(0, '127.0.0.1', ready));
  const created: Agent[] = [];
  try {
    const address = web.address();
    if (!address || typeof address === 'string') throw Error('Missing test host');
    const url = 'http://127.0.0.1:' + address.port;
    async function member() {
      const response = await request.post('/api/agents', {
        data: {
          harness: 'codex',
          name: 'Browser-' + randomUUID().slice(0, 6),
          tools: ['browser'],
          model: 'test-model',
          reasoningEffort: 'high',
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      const agent: Agent = await response.json();
      created.push(agent);
      await expect
        .poll(
          async () =>
            (await (await request.get('/api/agents/' + agent.id)).json()).agent.onlineStatus,
        )
        .toBe('idle');
      return agent;
    }
    async function call(
      agent: Agent,
      name: string,
      args: Record<string, unknown>,
      failure = false,
    ) {
      const response = await request.post('/api/__test/agents/' + agent.id + '/tool', {
        data: { name, args },
      });
      expect(response.ok(), await response.text()).toBe(true);
      const reply = await response.json();
      expect(Boolean(reply.isError), JSON.stringify(reply).slice(0, 600)).toBe(failure);
      return reply.content;
    }
    const a = await member(),
      b = await member();
    const act = async (agent: Agent, name: string, args: Record<string, unknown>) =>
      JSON.parse((await call(agent, 'browser_' + name, args))[0].text);
    const opened = await act(a, 'open', { url });
    expect(opened.title).toBe('Isles preview');
    const { tabId } = opened;
    expect((await act(a, 'tabs', {})).tabs).toHaveLength(1);
    const tree = async (agent: Agent, tabId: string): Promise<string> =>
      (await act(agent, 'snapshot', { tabId })).snapshot;
    const before = await tree(a, tabId);
    expect(before).toContain('No record');
    const ref = (label: string) =>
      before
        .split('\n')
        .find((line) => line.includes(label))
        ?.match(/ref=([a-z0-9]+)/)?.[1];
    await act(a, 'act', { tabId, action: 'fill', ref: ref('textbox'), value: 'Only Alice' });
    await act(a, 'act', { tabId, action: 'click', ref: ref('button') });
    await act(a, 'act', { tabId, action: 'reload' });
    expect(await tree(a, tabId)).toContain('Only Alice');
    const [image, saved] = await call(a, 'browser_screenshot', { tabId, save: true });
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(dirname(saved.text)).toBe(a.workspace);
    expect((await readFile(saved.text)).toString('base64')).toBe(image.data);
    await call(a, 'send_message', { imagePaths: [saved.text], channelId: 'private' });
    const messages = (
      await (await request.get('/api/channels/' + a.channelId + '/messages')).json()
    ).messages;
    expect(messages.at(-1).images[0].mimeType).toBe('image/png');
    await call(b, 'browser_snapshot', { tabId }, true);
    await request.patch('/api/agents/' + a.id, { data: { tools: ['browser', 'preview'] } });
    expect(await tree(a, tabId)).toContain('Only Alice');
    const other = await act(b, 'open', { url });
    expect(await tree(b, other.tabId)).toContain('No record');
    await call(a, 'browser_open', { url: 'file:///tmp/private' }, true);
    await act(a, 'close', { tabId });
    expect((await act(a, 'tabs', {})).tabs).toHaveLength(0);
    await request.patch('/api/agents/' + b.id, { data: { tools: [] } });
    await call(b, 'browser_tabs', {}, true);
    await request.patch('/api/agents/' + b.id, { data: { tools: ['browser'] } });
    expect((await act(b, 'tabs', {})).tabs).toHaveLength(0);
  } finally {
    for (const agent of created) await request.delete('/api/agents/' + agent.id);
    web.closeAllConnections();
    await new Promise<void>((done) => web.close(() => done()));
  }
});
