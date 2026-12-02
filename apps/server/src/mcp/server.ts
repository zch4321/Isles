import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { FastifyInstance } from 'fastify';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  agentInstructionsSchema,
  agentPermissionsInputSchema,
  agentRoleSchema,
  attentionInputSchema,
  harnessIdSchema,
  MAX_MESSAGE_IMAGES,
  participantIdSchema,
  platformIdSchema,
  eventSourceNameSchema,
  timerBodySchema,
  timerNameSchema,
  workspacePathsSchema,
  type Channel,
} from '@isles/contracts';
import { formatInZone } from '../core/timer-rules.js';
import { SELF_CHANNEL_MESSAGE } from '../storage/channels.js';
import { takeMessagesWithinImageBudget } from '../storage/images.js';
import type { ClaimedChannel } from '../storage/store.js';
import { agentRoot } from '../runtime/workspace.js';
import { HttpError } from '../errors.js';
import {
  channelView,
  formatChannelMessages,
  formatImageLabel,
  formatMessages,
  messageLabelsFor,
} from '../runtime/envelope.js';
import type { Runtime } from '../runtime/runtime.js';

const agentIds = z.array(z.uuid()).max(50).describe('Full Agent IDs from list_contacts.');
const agentAlias = /^agent:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const messageChannel = z
  .union([z.literal('private'), z.literal('self'), z.uuid(), z.string().regex(agentAlias)])
  .describe(
    'Full channel ID from list_channels, private for your Isles chat with Admin, self for your personal channel, or agent:<agentId> for your direct chat with another Agent.',
  );
const toolCallSchema = z.looseObject({
  method: z.literal('tools/call'),
  params: z.looseObject({ arguments: z.record(z.string(), z.unknown()).default({}) }),
});

function withToolArguments(body: unknown) {
  // The SDK expects an object for tool input even when all fields are optional.
  const result = toolCallSchema.safeParse(body);
  return result.success ? result.data : body;
}

export function registerMcp(app: FastifyInstance, runtime: Runtime) {
  const transports = new Set<StreamableHTTPServerTransport>();
  let closing = false;
  app.route<{ Params: { id: string } }>({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/:id',
    async handler(request, reply) {
      const store = runtime.store;
      const agent = store.agents.get(request.params.id);
      if (agent.lifecycle === 'deleted') throw new HttpError(401, 'Agent 已删除，MCP 身份已失效');
      let token: string;
      try {
        token = (
          await readFile(
            join(agentRoot(runtime.workspace.dataDir, agent), 'isles-mcp-token'),
            'utf8',
          )
        ).trim();
      } catch {
        throw new HttpError(401, 'MCP Agent 身份无效');
      }
      const authorization = Buffer.from(request.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${token}`);
      if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected))
        throw new HttpError(401, 'MCP Agent 身份无效');
      if (store.agents.get(agent.id).lifecycle === 'deleted')
        throw new HttpError(401, 'Agent 已删除，MCP 身份已失效');
      const id = agent.id;
      const server = new McpServer({ name: 'isles', version: '0.4.0' });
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
        if (!store.channels.isMember(channelId, id))
          throw new HttpError(403, '只能访问自己所在的频道');
      };
      // Personal channels only receive timer and event messages.
      const speakable = (channelId: string) => {
        if (store.channels.get(channelId).kind === 'self')
          throw new HttpError(400, SELF_CHANNEL_MESSAGE);
      };
      const result = (value: unknown) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
      });
      const messageResult = async (input: ClaimedChannel[], text: string) => {
        const content: (
          { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        )[] = [{ type: 'text', text }];
        const labels = messageLabelsFor(store, id);
        for (const entry of input) {
          member(entry.channel.id);
          for (const message of entry.messages)
            for (const [index, image] of message.images.entries()) {
              const loaded = await runtime.images.load(image);
              member(entry.channel.id);
              content.push(
                {
                  type: 'text',
                  text: formatImageLabel(labels, entry.channel, message, image, index),
                },
                { type: 'image', ...loaded },
              );
            }
        }
        // A group or Agent may have been removed while image bytes were being read.
        if (store.agents.get(id).lifecycle === 'deleted')
          throw new HttpError(401, 'Agent 已删除，MCP 身份已失效');
        for (const entry of input) member(entry.channel.id);
        return { content };
      };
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
            ...(participant.kind === 'agent'
              ? { model: agentModels.get(participant.id) ?? null }
              : {}),
          })),
        };
      };
      server.registerTool(
        'send_message',
        {
          description:
            'Publish a text or image message in a channel you belong to. Pass agent:<agentId> to message another Agent directly; the chat is created on first send. Your personal channel (self) takes timer and event messages only. External channels use your bound platform account. Use replyTo for a sequence in the same channel and a stable clientId to deduplicate retries. Returns { seq, channelId, recipients }: the saved sequence, the actual channel, and the other Isles Agents in it with their status. Check read_messages for the external send result.',
          inputSchema: {
            channelId: messageChannel,
            body: z.string().trim().max(32_000).default(''),
            imagePaths: z
              .array(z.string().min(1).max(4096))
              .max(MAX_MESSAGE_IMAGES)
              .default([])
              .describe(
                'Absolute paths of PNG, JPEG, WebP or GIF images in your accessible workspaces. Up to 4 images, 10 MiB each.',
              ),
            replyTo: z.number().int().positive().optional(),
            mentions: z
              .array(participantIdSchema)
              .max(50)
              .optional()
              .describe(
                'Participant IDs of channel members from list_channels, including admin or system when listed.',
              ),
            clientId: z.string().min(1).max(120).optional(),
          },
          annotations: { destructiveHint: false, openWorldHint: true },
        },
        async ({ channelId, body, imagePaths, replyTo, mentions, clientId }) => {
          if (!body && !imagePaths.length) throw new HttpError(400, '请输入文字或添加图片');
          const input = {
            body,
            clientId: clientId ?? randomUUID(),
            replyTo,
            mentions,
          };
          // Statuses are read before this message wakes anyone: idle means it is handled now.
          const recipientsOf = () =>
            store.channels
              .memberIds(channelId)
              .filter((recipient) => recipient !== id)
              .map((recipient) => {
                const record = store.agents.get(recipient);
                return {
                  id: recipient,
                  name: record.name,
                  status: runtime.directory.presence(record).status,
                };
              });
          let recipients: ReturnType<typeof recipientsOf> = [];
          let message;
          if (imagePaths.length) {
            channelId = store.change(() => {
              runtime.scheduler.running(id);
              return resolveChannel(channelId, true);
            });
            member(channelId);
            speakable(channelId);
            recipients = recipientsOf();
            message = await runtime.publishImages(id, channelId, input, imagePaths);
          } else {
            // Creating the chat and publishing commit together.
            message = store.change(() => {
              runtime.scheduler.running(id);
              channelId = resolveChannel(channelId, true);
              member(channelId);
              speakable(channelId);
              recipients = recipientsOf();
              return runtime.publish(id, channelId, input);
            });
          }
          return result({ seq: message.seq, channelId, recipients });
        },
      );
      server.registerTool(
        'read_messages',
        {
          description:
            'Read channel history and inline images, including paused channels. A channelId of agent:<agentId> reads your existing chat with that Agent, and self reads your personal channel. The latest page is the default. Use next_after or next_before to continue. Your outgoing messages in external channels show their send status. Returned messages count as seen.',
          inputSchema: {
            channelId: messageChannel,
            after: z.number().int().min(0).optional(),
            before: z.number().int().min(1).optional(),
            limit: z.number().int().min(1).max(100).default(50),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        ({ channelId, after, before, limit }) =>
          runtime.readWithContent(id, async () => {
            channelId = resolveChannel(channelId);
            member(channelId);
            if (after !== undefined && before !== undefined)
              throw new HttpError(400, '不能同时指定 after 和 before');
            const all = runtime.listAgentMessages(id, channelId, {
              ...(after !== undefined ? { after } : {}),
              ...(before !== undefined ? { before } : {}),
              limit: limit + 1,
            });
            const forward = after !== undefined;
            const page = takeMessagesWithinImageBudget(
              forward ? all.slice(0, limit) : all.slice(-limit),
              forward ? 'start' : 'end',
            );
            const more = all.length > page.length;
            const storedChannel = store.channels.get(channelId);
            const labels = messageLabelsFor(store, id);
            let text =
              formatChannelMessages(labels, storedChannel, page, { showOutbound: true }) ||
              '[history: empty]';
            if (more)
              text += `\n\n[channel: ${labels.channel(storedChannel)}, ${forward ? 'next_after' : 'next_before'}: ${forward ? page.at(-1)!.seq : page[0]!.seq}]`;
            const response = await messageResult(
              [{ channel: storedChannel, messages: page, skipped: 0 }],
              text,
            );
            return {
              value: response,
              input: [{ channel: storedChannel, messages: page, skipped: 0 }],
            };
          }),
      );
      server.registerTool(
        'receive_messages',
        {
          description:
            'Receive unread messages and inline images immediately, including paused channels and channels with mentions-only attention. Pass channelId (self for your personal channel, agent:<agentId> for a direct chat with an Agent) or platform to filter, or omit both for all channels. Call again on [has_more: true]. Returned messages count as seen. Folded history is available through read_messages.',
          inputSchema: {
            channelId: messageChannel.optional(),
            platform: platformIdSchema.optional(),
            limit: z.number().int().min(1).max(100).default(50),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        ({ channelId, platform, limit }) => {
          if (channelId !== undefined && platform !== undefined)
            throw new HttpError(400, '请指定频道或平台中的一项');
          const resolved = channelId === undefined ? undefined : resolveChannel(channelId);
          if (resolved !== undefined) member(resolved);
          return runtime.receiveWithContent(
            id,
            { channelId: resolved, platform, limit },
            async ({ input, hasMore }) => {
              const text = formatMessages(messageLabelsFor(store, id), input) || '[unread: none]';
              return messageResult(input, text + (hasMore ? '\n\n[has_more: true]' : ''));
            },
          );
        },
      );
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
      server.registerTool(
        'list_contacts',
        {
          description:
            'List Admin and every Isles Agent with full IDs, roles, harnesses, models and current status (idle, busy, waiting, starting, stopped, error). directChannelId appears when you already have a direct chat. Use full IDs to message Agents with agent:<agentId> and to invite them to groups.',
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        () => result({ contacts: runtime.directory.contacts(id) }),
      );
      server.registerTool(
        'create_timer',
        {
          description:
            'Schedule a message that Isles writes into a channel you belong to. channelId defaults to self, your personal channel, which always wakes you; use private, agent:<agentId>, a group ID or self. Choose exactly one of at (ISO 8601 time with offset), after (ISO 8601 duration such as PT30M), every (repeating duration, at least PT1M) or cron (5 fields: minute hour day month weekday). timezone (IANA, default the server zone) applies to cron. until ends a repeating timer. The message body is what you will read when it fires. Returns { timerId, nextFireAt, now }.',
          inputSchema: {
            name: timerNameSchema.describe('Shown as the sender of the message.'),
            channelId: messageChannel.default('self'),
            body: timerBodySchema,
            mentions: z
              .array(participantIdSchema)
              .max(50)
              .optional()
              .describe('Participant IDs of channel members to mention.'),
            at: z.string().max(64).optional().describe('Example: 2026-12-02T18:00:00+08:00'),
            after: z.string().max(64).optional().describe('Example: PT30M, P1D, P1DT2H30M, P1W'),
            every: z.string().max(64).optional().describe('Example: PT1H'),
            cron: z.string().max(200).optional().describe('Example: 0 18 * * 1-5'),
            timezone: z.string().max(64).optional().describe('Example: Asia/Shanghai'),
            until: z.string().max(64).optional().describe('ISO 8601 time with offset.'),
          },
          annotations: { destructiveHint: false, openWorldHint: false },
        },
        ({ channelId, ...input }) => {
          const { timer, now } = runtime.createTimer(id, {
            ...input,
            channelId: resolveChannel(channelId),
          });
          return result({
            timerId: timer.id,
            nextFireAt: formatInZone(timer.nextFireAt!, timer.timezone),
            now: formatInZone(now, timer.timezone),
          });
        },
      );
      server.registerTool(
        'list_timers',
        {
          description:
            'List the timers you created and the timers that write into channels you belong to, with channel labels, rules, next and last trigger times, status and mine. Times carry the timer zone offset.',
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        () => {
          const labels = messageLabelsFor(store, id);
          const label = (channelId: string) => {
            try {
              return labels.channel(channelId);
            } catch {
              return store.channels.get(channelId).name;
            }
          };
          const local = (value: string | null, timezone: string) =>
            value === null ? null : formatInZone(value, timezone);
          return result({
            timers: store.timers.listFor(id).map((timer) => ({
              id: timer.id,
              name: timer.name,
              createdBy: timer.createdBy,
              createdByName: store.timers.public(timer).createdByName,
              channelId: timer.channelId,
              channel: label(timer.channelId),
              body: timer.body,
              rule: {
                kind: timer.scheduleKind,
                value: timer.schedule,
                timezone: timer.timezone,
                until: local(timer.until, timer.timezone),
              },
              nextFireAt: local(timer.nextFireAt, timer.timezone),
              lastFiredAt: local(timer.lastFiredAt, timer.timezone),
              status: timer.status,
              ...(timer.completedReason !== null && { completedReason: timer.completedReason }),
              mine: timer.createdBy === id,
            })),
          });
        },
      );
      server.registerTool(
        'delete_timer',
        {
          description: 'Delete a timer you created.',
          inputSchema: { timerId: z.uuid() },
          annotations: { destructiveHint: true, openWorldHint: false },
        },
        ({ timerId }) => {
          runtime.deleteTimer(id, timerId);
          return result({ timerId, deleted: true });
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
      if (agent.permissions.createAgents) {
        server.registerTool(
          'create_agent',
          {
            description:
              'Create an Isles Agent with its own session and a direct chat with you. It starts in the background: the result is { agentId, channelId, status } where channelId is your direct chat; hand over its first task there. harness defaults to yours (any ready harness). model and reasoningEffort default to yours on the same harness, otherwise to that harness default. permissions, dangerFullAccess and workspacePaths must stay within what you hold. Live message intake follows yours.',
            inputSchema: {
              name: z.string().trim().min(1).max(80),
              role: agentRoleSchema.optional().describe('One-line role shown in list_contacts.'),
              instructions: agentInstructionsSchema
                .optional()
                .describe('Detailed role instructions written into its AGENTS.md.'),
              harness: harnessIdSchema.optional(),
              model: z.string().min(1).max(120).optional(),
              reasoningEffort: z.string().min(1).max(24).optional(),
              permissions: agentPermissionsInputSchema
                .optional()
                .describe('Permissions to grant, each one you hold yourself.'),
              workspacePaths: workspacePathsSchema
                .optional()
                .describe('Additional directories, chosen from your own.'),
              dangerFullAccess: z.boolean().optional(),
            },
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          async (input) => {
            const created = await runtime.agents.createAgentFor(id, input);
            return result({
              ...created,
              status: runtime.directory.presence(store.agents.get(created.agentId)).status,
            });
          },
        );
        server.registerTool(
          'update_agent',
          {
            description:
              'Update the role, role instructions or permissions of an Agent you created directly. Permissions you pass are merged into its current ones and must stay within yours. Changes take effect when it finishes its current work.',
            inputSchema: {
              agentId: z.uuid(),
              role: agentRoleSchema.optional(),
              instructions: agentInstructionsSchema.optional(),
              permissions: agentPermissionsInputSchema.optional(),
            },
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          async ({ agentId, ...update }) => {
            const updated = await runtime.agents.updateAgentFor(id, agentId, update);
            return result({
              agentId,
              role: updated.role,
              instructions: updated.instructions,
              permissions: updated.permissions,
            });
          },
        );
        server.registerTool(
          'delete_agent',
          {
            description:
              'Delete an Agent you created directly. Its native process stops and it leaves its groups; its history stays available to Admin.',
            inputSchema: { agentId: z.uuid() },
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          async ({ agentId }) => {
            await runtime.agents.deleteAgentFor(id, agentId);
            return result({ agentId, deleted: true });
          },
        );
      }
      if (agent.permissions.createEventSources) {
        server.registerTool(
          'create_event_source',
          {
            description:
              'Create an address that receives HTTP webhooks (POST with application/json or text/plain) and writes each request as a message into a channel you belong to. channelId defaults to self, your personal channel, which always wakes you; use private, agent:<agentId>, a group ID or self. The URL contains a secret: set it only in the external system (for example a GitHub webhook with JSON content) and never post it in chat or write it to files. It is returned once, here. Returns { sourceId, url }.',
            inputSchema: {
              name: eventSourceNameSchema.describe('Shown as the sender of the messages.'),
              channelId: messageChannel.default('self'),
            },
            annotations: { destructiveHint: false, openWorldHint: false },
          },
          ({ name, channelId }) => {
            const { source, url } = runtime.createEventSource(id, {
              name,
              channelId: resolveChannel(channelId),
            });
            return result({ sourceId: source.id, url });
          },
        );
        server.registerTool(
          'list_event_sources',
          {
            description:
              'List the event sources you created, with channel labels, status and last receive time. Addresses are not shown.',
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          () => {
            const labels = messageLabelsFor(store, id);
            const label = (channelId: string) => {
              try {
                return labels.channel(channelId);
              } catch {
                return store.channels.get(channelId).name;
              }
            };
            return result({
              sources: store.eventSources.forCreator(id).map((source) => ({
                id: source.id,
                name: source.name,
                channelId: source.channelId,
                channel: label(source.channelId),
                status: source.status,
                ...(source.disabledReason !== null && { disabledReason: source.disabledReason }),
                lastReceivedAt: source.lastReceivedAt,
              })),
            });
          },
        );
        server.registerTool(
          'delete_event_source',
          {
            description: 'Delete an event source you created. Its address stops working at once.',
            inputSchema: { sourceId: z.uuid() },
            annotations: { destructiveHint: true, openWorldHint: false },
          },
          ({ sourceId }) => {
            runtime.deleteEventSource(id, sourceId);
            return result({ sourceId, deleted: true });
          },
        );
      }
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      // SDK 1.31's Node transport declares optional callback values differently
      // under exactOptionalPropertyTypes; its runtime implements Transport.
      await server.connect(transport as Transport);
      if (closing) {
        await server.close();
        throw new HttpError(503, 'Isles 正在关闭，请稍后重试');
      }
      transports.add(transport);
      reply.hijack();
      reply.raw.once('close', () => {
        transports.delete(transport);
        void transport.close();
        void server.close();
      });
      const body = request.body;
      await transport.handleRequest(
        request.raw,
        reply.raw,
        Array.isArray(body) ? body.map(withToolArguments) : withToolArguments(body),
      );
    },
  });
  return async () => {
    closing = true;
    await Promise.all([...transports].map((transport) => transport.close()));
  };
}
