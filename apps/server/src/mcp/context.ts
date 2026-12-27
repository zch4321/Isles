import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgentRecord } from '../storage/store.js';
import type { Runtime } from '../runtime/runtime.js';
import { HttpError } from '../errors.js';

const agentAlias = /^agent:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const messageChannel = z
  .union([z.literal('private'), z.literal('self'), z.uuid(), z.string().regex(agentAlias)])
  .describe(
    'Full channel ID from list_channels, private for your Isles chat with Admin, self for your personal channel, or agent:<agentId> for your direct chat with another Agent.',
  );

export function toolContext(server: McpServer, runtime: Runtime, agent: AgentRecord) {
  const { store } = runtime;
  const { id } = agent;
  // agent:<id> opens the direct chat with another Agent; only sending may create it.
  const resolveChannel = (channelId: string, create = false) => {
    if (channelId === 'private') return agent.channelId;
    if (channelId === 'self') return store.channels.selfChannelId(id);
    const target = agentAlias.exec(channelId)?.[1]?.toLowerCase();
    if (!target) return channelId;
    return create
      ? store.channels.ensureAgentDirect(id, target).id
      : store.channels.requireAgentDirect(id, target).id;
  };
  // Membership and permissions are read again on every call, not from this connection.
  const member = (channelId: string) => {
    store.channels.get(channelId);
    if (store.channels.deletedAt(channelId) !== null)
      throw new HttpError(
        410,
        store.channels.get(channelId).peerAgentId
          ? '私聊已关闭，不能继续访问'
          : '群聊已删除，不能继续访问',
      );
    if (!store.channels.isMember(channelId, id)) throw new HttpError(403, '只能访问自己所在的频道');
  };
  return { server, runtime, store, agent, id, resolveChannel, member };
}

export type ToolContext = ReturnType<typeof toolContext>;
export const result = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
});
