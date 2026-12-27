import process from 'node:process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'external-fixture', version: '1.0.0' });
let calls = 0;
server.registerTool('echo', { inputSchema: { message: z.string() } }, ({ message }) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        message,
        cwd: process.cwd(),
        calls: ++calls,
        token: process.env.TEST_TOKEN,
      }),
    },
  ],
}));
server.registerTool('unlisted', {}, () => ({ content: [{ type: 'text', text: 'not allowed' }] }));
await server.connect(new StdioServerTransport());
