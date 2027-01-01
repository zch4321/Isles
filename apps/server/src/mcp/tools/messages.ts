import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_MESSAGE_IMAGES,
  memberWaitSchema,
  participantIdSchema,
  platformIdSchema,
} from '@isles/contracts';
import { SELF_CHANNEL_MESSAGE } from '../../storage/channels.js';
import { takeMessagesWithinImageBudget } from '../../storage/images.js';
import type { ClaimedChannel } from '../../storage/store.js';
import { HttpError } from '../../errors.js';
import {
  formatChannelMessages,
  formatImageLabel,
  formatMessages,
  messageLabelsFor,
} from '../../runtime/envelope.js';
import { type ToolContext, messageChannel, result } from '../context.js';

export function registerMessages({
  server,
  runtime,
  store,
  id,
  member,
  resolveChannel,
}: ToolContext) {
  // Personal channels only receive timer and event messages.
  const speakable = (channelId: string) => {
    if (store.channels.get(channelId).kind === 'self')
      throw new HttpError(400, SELF_CHANNEL_MESSAGE);
  };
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
  server.registerTool(
    'send_message',
    {
      description:
        'Publish text or images to a channel. Use agent:<agentId> for a direct chat, replyTo for a sequence in this channel, clientId to deduplicate retries, and notifyOnIdle to wake you after a recipient turn ends. Your self channel receives notices only. Returns { seq, channelId, recipients } with the saved sequence, actual channel and other Isles Agents with their status. Use read_messages for external send status.',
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
        important: z
          .boolean()
          .optional()
          .describe('Mark a private message to Admin as an important in-app update.'),
        waitingFor: memberWaitSchema
          .optional()
          .describe(
            'State whom you are waiting for and why. Use the same agentId with reason null to clear this wait.',
          ),
        notifyOnIdle: z
          .boolean()
          .default(false)
          .describe(
            'Wake me in self when each recipient Agent finishes the turn that consumed this message. The notice identifies that run and the original message.',
          ),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({
      channelId,
      body,
      imagePaths,
      replyTo,
      mentions,
      clientId,
      notifyOnIdle,
      important,
      waitingFor,
    }) => {
      if (!body && !imagePaths.length) throw new HttpError(400, '请输入文字或添加图片');
      const sourceMeta = {
        ...(notifyOnIdle && { notifyOnIdle: true as const }),
        ...(important && { important: true as const }),
        ...(waitingFor && { waitingFor }),
      };
      const input = {
        body,
        clientId: clientId ?? randomUUID(),
        ...(Object.keys(sourceMeta).length && { sourceMeta }),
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
}
