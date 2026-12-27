import { z } from 'zod';
import { type Channel, attentionInputSchema, platformIdSchema } from '@isles/contracts';
import { channelView } from '../../runtime/envelope.js';
import { type ToolContext, messageChannel, result } from '../context.js';

const agentIds = z.array(z.uuid()).max(50).describe('Full Agent IDs from list_contacts.');

export function registerChannels({
  server,
  runtime,
  store,
  agent,
  id,
  member,
  resolveChannel,
}: ToolContext) {
  const models = () => new Map(store.agents.list().map((entry) => [entry.id, entry.model]));
  const viewChannel = (value: Channel, agentModels: ReturnType<typeof models>) => {
    const account = value.members.find(({ participant }) => participant.id === id);
    const peer = value.peerAgentId
      ? value.members.find(({ participant }) => participant.id !== id)
      : undefined;
    return {
      ...channelView(value),
      ...(peer && { name: peer.participant.displayName }),
      account_id: account?.accountId ?? null,
      workspace_paths: value.workspacePaths,
      paused: value.paused,
      attention: runtime.messages.getAttention(id, value.id),
      unread_count: store.deliveries.unreadCount(id, value.id),
      members: value.members.map(({ participant, accountId }) => ({
        id: participant.id,
        kind: participant.kind,
        name: participant.displayName,
        account_id: accountId,
        ...(participant.kind === 'agent' ? { model: agentModels.get(participant.id) ?? null } : {}),
      })),
    };
  };
  server.registerTool(
    'list_channels',
    {
      description:
        'List your channels, including your personal channel (self), optionally by platform, with full channel IDs, associated accounts, members, attention, unread counts, pause state, and workspace_paths. Use full channel IDs for chat tools and participant IDs for mentions.',
      inputSchema: { platform: platformIdSchema.optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ platform }) => {
      const agentModels = models();
      const channels = store.channels
        .forAgent(id)
        .filter((entry) => platform === undefined || entry.platform === platform)
        .map((entry) => viewChannel(entry, agentModels));
      return result({ channels });
    },
  );
  server.registerTool(
    'set_attention',
    {
      description:
        'Choose what wakes you in a group. all wakes on every regular message. mentions wakes on Admin messages, mentions of you, and replies to you. Set an ISO 8601 until time within the next 24 hours for mentions. Direct chats and your personal channel use all.',
      inputSchema: { channelId: messageChannel, ...attentionInputSchema.shape },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ channelId, ...attention }) => {
      const resolved = resolveChannel(channelId);
      member(resolved);
      return result(runtime.setAttention(id, resolved, attention));
    },
  );
  if (agent.permissions.createGroups) {
    server.registerTool(
      'create_group',
      {
        description: 'Create an Isles group with Admin, yourself and any invited Agents.',
        inputSchema: { name: z.string().trim().min(1).max(80), memberIds: agentIds },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      ({ name, memberIds }) =>
        result(viewChannel(runtime.createGroup(id, { name, memberIds }), models())),
    );
    server.registerTool(
      'invite_to_group',
      {
        description:
          'Invite existing Agents into an Isles group you belong to. New members can read its history.',
        inputSchema: { channelId: z.string().uuid(), agentIds: agentIds.min(1) },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      ({ channelId, agentIds }) => {
        member(channelId);
        return result(viewChannel(runtime.addMembers(channelId, id, agentIds), models()));
      },
    );
    server.registerTool(
      'remove_from_group',
      {
        description:
          'Remove Agents from an Isles group you created. Their unread messages in it are dropped.',
        inputSchema: { channelId: z.string().uuid(), agentIds: agentIds.min(1) },
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      ({ channelId, agentIds }) =>
        result(
          viewChannel(
            store.change(() => {
              let channel!: Channel;
              for (const target of new Set(agentIds))
                channel = runtime.removeFromGroup(channelId, id, target);
              return channel;
            }),
            models(),
          ),
        ),
    );
    server.registerTool(
      'delete_group',
      {
        description:
          'Delete an Isles group you created. Its history stays available to Admin and the members leave.',
        inputSchema: { channelId: z.string().uuid() },
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      ({ channelId }) => {
        const channel = runtime.deleteGroup(channelId, id);
        return result({ channelId: channel.id, deleted: true });
      },
    );
  }
}
