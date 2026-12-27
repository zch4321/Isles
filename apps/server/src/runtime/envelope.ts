import type { Channel, Message, MessageImage } from '@isles/contracts';
import type { AttentionNotice, ChannelRecord, ClaimedChannel, Store } from '../storage/store.js';
import { nameLabels } from './names.js';

export const channelView = (channel: ChannelRecord | Channel) => ({
  channel_id: channel.id,
  platform: channel.platform,
  account_id: channel.accountId,
  kind: channel.kind,
  name: channel.name,
});

type NamedParticipant = { id: string; displayName: string };
type NamedChannel = Pick<Channel, 'id' | 'platform' | 'kind' | 'name' | 'agentId' | 'peerAgentId'>;
const quote = (name: string) =>
  JSON.stringify(name).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

export function messageLabelsFor(store: Store, agentId: string) {
  return new MessageLabels(
    agentId,
    store.channels.labelParticipants(),
    store.channels.labelChannels(agentId),
  );
}

/** One fresh directory snapshot is shared by all headers and paging markers in a result. */
export class MessageLabels {
  private readonly participantLabels: Map<string, string>;
  private readonly channelLabels: Map<string, string>;

  constructor(
    private readonly recipientId: string,
    participants: readonly NamedParticipant[],
    channels: readonly NamedChannel[],
  ) {
    this.participantLabels = nameLabels(
      participants.map(({ id, displayName }) => ({ id, name: displayName })),
      quote,
    );
    this.channelLabels = nameLabels(
      channels
        .filter(
          (channel) =>
            !this.isPrivate(channel) && !this.counterpart(channel) && channel.kind !== 'self',
        )
        .map(({ id, name, platform }) => ({ id, name, scope: platform })),
      quote,
    );
    for (const channel of channels) {
      const other = this.counterpart(channel);
      if (this.isPrivate(channel)) this.channelLabels.set(channel.id, 'private');
      else if (channel.kind === 'self') this.channelLabels.set(channel.id, 'self');
      else if (other) this.channelLabels.set(channel.id, `direct:${this.participant(other)}`);
      else if (channel.platform !== 'isles')
        this.channelLabels.set(
          channel.id,
          `${channel.platform}:${this.channelLabels.get(channel.id)!}`,
        );
    }
  }

  private isPrivate(channel: NamedChannel) {
    return (
      channel.platform === 'isles' &&
      channel.kind === 'direct' &&
      channel.agentId === this.recipientId &&
      channel.peerAgentId === null
    );
  }

  /** The other Agent of an Agent-to-Agent chat, seen from the recipient. */
  private counterpart(channel: NamedChannel) {
    if (channel.platform !== 'isles' || channel.kind !== 'direct' || !channel.peerAgentId)
      return undefined;
    return channel.agentId === this.recipientId ? channel.peerAgentId : channel.agentId!;
  }

  participant(id: string) {
    const label = this.participantLabels.get(id);
    if (label === undefined) throw new Error(`消息目录缺少参与者：${id}`);
    return label;
  }

  channel(channel: NamedChannel | string) {
    if (typeof channel !== 'string' && this.isPrivate(channel)) return 'private';
    const id = typeof channel === 'string' ? channel : channel.id;
    const label = this.channelLabels.get(id);
    if (label === undefined) throw new Error(`消息目录缺少频道：${id}`);
    return label;
  }
}

/** Only platform-generated headers begin with '['. Escape reserved body lines reversibly. */
export function escapeMessageBody(body: string): string {
  return body
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (['[', '\\'].includes(line.trimStart()[0] ?? '') ? `\\${line}` : line))
    .join('\n');
}

interface ChannelFormatOptions {
  skipped?: number;
  imagePaths?: ReadonlyMap<string, string> | undefined;
  showOutbound?: boolean;
}

export function formatChannelMessages(
  labels: MessageLabels,
  channel: ChannelRecord | Channel,
  messages: Message[],
  { skipped = 0, imagePaths, showOutbound = false }: ChannelFormatOptions = {},
) {
  const label = labels.channel(channel);
  const blocks: string[] = [];
  if (channel.kind === 'group' && channel.workspacePaths.length && (messages.length || skipped))
    blocks.push(
      `[channel: ${label}, workspace_paths: ${channel.workspacePaths.map(quote).join('|')}]`,
    );
  if (skipped) blocks.push(`[channel: ${label}, skipped_unread: ${skipped}]`);
  for (const message of messages) {
    const { senderKind, senderId } = message;
    const sender =
      senderKind === 'admin' || senderKind === 'system'
        ? senderKind
        : `${senderKind}:${labels.participant(senderId)}`;
    const fields = [`channel: ${label}`, `seq: ${message.seq}`, `from: ${sender}`];
    const end = message.sourceMeta?.turnEnd;
    if (end)
      fields.push(
        'type: "turn_end"',
        `agent_id: ${quote(end.agentId)}`,
        `source_channel: ${quote(end.channelId)}`,
        `source_seq: ${end.seq}`,
        `run_id: ${quote(end.runId)}`,
        `status: ${quote(end.status)}`,
      );
    if (message.sourceMeta?.scheduledAt)
      fields.push(`scheduled_at: ${quote(message.sourceMeta.scheduledAt)}`);
    if (message.sourceMeta?.missed) fields.push(`missed: ${message.sourceMeta.missed}`);
    if (message.sourceMeta?.type) fields.push(`type: ${quote(message.sourceMeta.type)}`);
    if (message.sourceMeta?.payload) fields.push(`payload: ${quote(message.sourceMeta.payload)}`);
    if (message.replyTo !== null) fields.push(`reply_to: ${message.replyTo}`);
    if (message.mentions.length)
      fields.push(`mentions: ${message.mentions.map((id) => labels.participant(id)).join('|')}`);
    if (message.images.length)
      fields.push(
        `${imagePaths ? 'image_paths' : 'images'}: ${message.images.map((image) => quote(imagePaths ? imagePaths.get(image.id)! : image.id)).join('|')}`,
      );
    if (showOutbound && message.outbound) {
      fields.push(`outbound: ${message.outbound.status}`);
      if (message.outbound.error) fields.push(`outbound_error: ${quote(message.outbound.error)}`);
    }
    blocks.push(`[${fields.join(', ')}]\n${escapeMessageBody(message.body)}`);
  }
  return blocks.join('\n\n');
}

/** The same text representation is used for turn input and MCP inbox/history results. */
export function formatMessages(
  labels: MessageLabels,
  input: ClaimedChannel[],
  options: {
    imagePaths?: ReadonlyMap<string, string>;
    attention?: readonly AttentionNotice[];
  } = {},
) {
  const attention = (options.attention ?? []).map((notice) => {
    const channel = labels.channel(notice.channelId);
    return notice.level === 'all'
      ? `[attention: ${channel}, restored: all]`
      : `[attention: ${channel}, level: mentions, until: ${quote(notice.until)}, unread: ${notice.unread}]`;
  });
  const channels = input.map(({ channel, messages, skipped }) =>
    formatChannelMessages(labels, channel, messages, { skipped, imagePaths: options.imagePaths }),
  );
  return [...attention, ...channels].filter(Boolean).join('\n\n');
}

export function formatImageLabel(
  labels: MessageLabels,
  channel: ChannelRecord | Channel,
  message: Pick<Message, 'seq'>,
  image: MessageImage,
  index: number,
) {
  return `[channel: ${labels.channel(channel)}, seq: ${message.seq}, image: ${index + 1}, id: ${quote(image.id)}, name: ${quote(image.name)}]`;
}
