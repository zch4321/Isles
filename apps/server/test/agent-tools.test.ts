import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'smol-toml';
import { expect, describe, it } from 'vitest';
import { fixture } from './orchestration-fixture.js';

const config = stringify({
  mcp_servers: {
    desktop: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./external-mcp-fixture.mjs', import.meta.url))],
      env: { TEST_TOKEN: 'fixture-secret-xyz' },
      enabled_tools: ['echo'],
      description: 'UI control',
    },
    other: {
      url: 'http://127.0.0.1:1/mcp',
      headers: { Authorization: 'Bearer hidden-credential' },
    },
  },
  skills: {
    design: { path: 'skills/design', description: 'Visual review' },
    other: { path: 'skills/other/SKILL.md' },
  },
});

describe('managed tools and skills', () => {
  it('only exposes configured descriptions, reads granted skill resources and revokes stale clients', async () => {
    const f = await fixture({ config });
    const root = join(f.temp.path, 'skills', 'design');
    await mkdir(join(root, 'references'), { recursive: true });
    await writeFile(join(root, 'SKILL.md'), 'Check contrast first.');
    await writeFile(join(root, 'references', 'steps.md'), 'Then check focus.');
    const catalog = await f.api('GET', '/api/capabilities');
    expect(catalog.tools).toMatchObject([
      { id: 'browser' },
      { id: 'desktop', description: 'UI control' },
      { id: 'other' },
    ]);
    expect(JSON.stringify(catalog)).not.toMatch(
      /hidden-credential|fixture-secret|127\.0\.0\.1|SKILL.md/,
    );
    const owner = await f.create('Owner', {
      tools: ['desktop'],
      skills: ['design'],
      permissions: { createAgents: true },
    });
    const client = await f.connect(owner);
    const visible = JSON.parse(await f.ok(client, 'list_capabilities'));
    expect(visible.tools).toEqual([{ id: 'desktop', kind: 'mcp', description: 'UI control' }]);
    expect(visible.skills).toEqual([{ id: 'design', kind: 'skill', description: 'Visual review' }]);
    expect(await f.ok(client, 'read_skill', { skill: 'design' })).toContain('Check contrast');
    expect(
      await f.ok(client, 'read_skill', { skill: 'design', resource: 'references/steps.md' }),
    ).toContain('check focus');
    for (const args of [
      { skill: 'other' },
      { skill: 'design', resource: '../config.toml' },
      { skill: 'design', resource: join(root, 'SKILL.md') },
    ])
      expect((await f.tool(client, 'read_skill', args)).isError).toBe(true);
    for (const args of [
      { tools: ['browser'] },
      { tools: ['other'] },
      { skills: ['other'] },
      { tools: ['unknown'] },
    ]) {
      expect((await f.tool(client, 'create_agent', { name: 'Forbidden', ...args })).isError).toBe(
        true,
      );
    }
    const { agentId } = JSON.parse(
      await f.ok(client, 'create_agent', {
        name: 'Reviewer',
        harness: 'second',
        skills: ['design'],
        tools: ['desktop'],
      }),
    );
    const child = await f.ready(agentId);
    expect(child).toMatchObject({ tools: ['desktop'], skills: ['design'] });
    expect(await readFile(join(child.workspace, 'AGENTS.md'), 'utf8')).toContain(
      'Isles skills enabled for this member: "design"',
    );
    const fromChild = await f.connect(child);
    expect(await f.ok(fromChild, 'read_skill', { skill: 'design' })).toContain('Check contrast');
    expect((await f.tool(client, 'update_agent', { agentId, tools: ['other'] })).isError).toBe(
      true,
    );
    await f.ok(client, 'update_agent', { agentId, tools: [], skills: [] });
    expect((await f.tool(fromChild, 'read_skill', { skill: 'design' })).isError).toBe(true);
    expect((await fromChild.listTools()).tools.map((x) => x.name)).not.toContain('list_mcp_tools');
    await f.api('PATCH', '/api/agents/' + agentId, { tools: ['missing'] }, 400);
  });
  it('keeps a single skill file and its adjacent secrets separate', async () => {
    const f = await fixture({ config: '[skills.one]\npath="SKILL.md"' });
    await writeFile(join(f.temp.path, 'SKILL.md'), 'One file only');
    const client = await f.connect(await f.create('Reader', { skills: ['one'] }));
    expect(await f.ok(client, 'read_skill', { skill: 'one' })).toContain('One file only');
    expect(
      (await f.tool(client, 'read_skill', { skill: 'one', resource: 'config.toml' })).isError,
    ).toBe(true);
  });
  it('discovers and calls real stdio MCP tools in separate workspaces and releases them on stop', async () => {
    const f = await fixture({ config });
    const a = await f.create('A', { tools: ['desktop'] });
    const b = await f.create('B', { tools: ['desktop'] });
    const fromA = await f.connect(a);
    const fromB = await f.connect(b);
    const service = { server: 'desktop' };
    const list = JSON.parse(await f.ok(fromA, 'list_mcp_tools', service));
    expect(list.tools).toMatchObject([
      { name: 'echo', inputSchema: { properties: { message: { type: 'string' } } } },
    ]);
    expect((await f.tool(fromA, 'call_mcp_tool', { ...service, tool: 'unlisted' })).isError).toBe(
      true,
    );
    expect((await f.tool(fromA, 'list_mcp_tools', { server: 'other' })).isError).toBe(true);
    const call = async (client: typeof fromA) =>
      JSON.parse(
        await f.ok(client, 'call_mcp_tool', {
          ...service,
          tool: 'echo',
          arguments: { message: 'hello' },
        }),
      );
    expect(await call(fromA)).toEqual({
      message: 'hello',
      cwd: a.workspace,
      calls: 1,
      token: '[redacted]',
    });
    expect(await call(fromA)).toMatchObject({ calls: 2 });
    await f.api('PATCH', '/api/agents/' + a.id, { tools: ['desktop', 'browser'] });
    expect(await call(fromA)).toMatchObject({ calls: 3 });
    expect(await call(fromB)).toMatchObject({ calls: 1, cwd: b.workspace });
    await f.api('POST', '/api/agents/' + a.id + '/stop');
    expect((await f.tool(fromA, 'list_mcp_tools', service)).isError).toBe(true);
    await f.api('POST', '/api/agents/' + a.id + '/resume');
    await f.ready(a.id);
    expect(await call(fromA)).toMatchObject({ calls: 1 });
    await f.api('PATCH', '/api/agents/' + a.id, { tools: [] });
    expect(
      (
        await f.tool(fromA, 'call_mcp_tool', {
          ...service,
          tool: 'echo',
          arguments: { message: 'blocked' },
        })
      ).isError,
    ).toBe(true);
    expect(await call(fromB)).toMatchObject({ calls: 2 });
  });
  it('connects to an external HTTP MCP endpoint using server-side headers', async () => {
    const proxy = createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer fixture-key-010') {
        res.writeHead(403).end();
        return;
      }
      const server = new McpServer({ name: 'remote-fixture', version: '1' });
      server.registerTool('screen', {}, () => ({
        content: [{ type: 'text' as const, text: 'screen ready' }],
      }));
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      await server.connect(transport as Transport);
      res.once('close', () => {
        void server.close();
      });
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('No TCP address');
      const remote = stringify({
        mcp_servers: {
          desktop: {
            url: 'http://127.0.0.1:' + address.port + '/mcp',
            headers: { Authorization: 'Bearer fixture-key-010' },
          },
        },
      });
      const f = await fixture({ config: remote });
      const from = await f.connect(await f.create('A', { tools: ['desktop'] }));
      expect(await f.ok(from, 'call_mcp_tool', { server: 'desktop', tool: 'screen' })).toBe(
        'screen ready',
      );
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
