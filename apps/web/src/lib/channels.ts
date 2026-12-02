import type { Agent, Channel, ChannelRef, Message } from '@isles/contracts';

export type Directory = ReadonlyMap<string, Agent>;

/** An Isles chat between Admin and one Agent. */
export const isIslesDirect = (channel: ChannelRef) =>
  channel.platform === 'isles' && channel.kind === 'direct' && channel.peerAgentId === null;

/** An Isles chat between two Agents; Admin can read and pause it. */
export const isAgentDirect = (channel: ChannelRef) =>
  channel.platform === 'isles' && channel.kind === 'direct' && channel.peerAgentId !== null;

/** The two Agent names of an Agent chat, in the channel's own order. */
export const agentDirectNames = (channel: Channel) => {
  const names = channel.members.map(({ participant }) => participant.displayName);
  return names.length === 2 ? (names as [string, string]) : null;
};

/** An Agent's personal channel for timer and event messages; Admin can read and pause it. */
export const isSelfChannel = (channel: ChannelRef) => channel.kind === 'self';

export const isIslesGroup = (channel: ChannelRef) =>
  channel.platform === 'isles' && channel.kind === 'group';

export const canManageGroup = (channel: Channel) => isIslesGroup(channel) && !channel.deletedAt;

export const channelDetailsTitle = (channel: ChannelRef) => {
  if (isIslesDirect(channel)) return 'Agent 详情';
  if (isAgentDirect(channel)) return 'Agent 私聊详情';
  if (isSelfChannel(channel)) return '个人频道详情';
  return channel.kind === 'group' ? '群聊详情' : '频道详情';
};

export const directAgent = (channel: Channel, directory: Directory) =>
  isIslesDirect(channel) && channel.agentId ? directory.get(channel.agentId) : undefined;

export const channelAgents = (channel: Channel, directory: Directory) =>
  channel.members.flatMap(({ participant }) =>
    participant.kind === 'agent' ? (directory.get(participant.id) ?? []) : [],
  );

export const workingIn = (agent: Agent, channelId: string) =>
  agent.onlineStatus === 'busy' && agent.activeChannels.some((channel) => channel.id === channelId);

export const platformName = (platform: string) =>
  platform === 'isles' ? 'Isles' : platform === 'telegram' ? 'Telegram' : platform;

export const channelLabel = (channel: ChannelRef, nameOfPlatform = platformName) => {
  if (isIslesDirect(channel)) return '私聊';
  if (isAgentDirect(channel)) return `Agent 私聊 · ${channel.name}`;
  if (isSelfChannel(channel)) return channel.name;
  return channel.platform === 'isles'
    ? channel.name
    : `${nameOfPlatform(channel.platform)} · ${channel.name}`;
};

export const senderName = (message: Message, channel: Channel) =>
  channel.platform === 'isles' && message.senderKind === 'admin' ? '你' : message.senderName;

export const lastActivity = (channel: Channel) =>
  channel.lastMessage?.createdAt ?? channel.createdAt;

/**
 * Orders Admin chats with each Agent directly under its creator. An Agent whose creator is
 * deleted or has no chat here stays at the top level. Input order is kept among siblings.
 */
export function byCreation(directs: Channel[], directory: Directory) {
  const chats = new Map(directs.map((channel) => [channel.agentId, channel]));
  const children = new Map<string, Channel[]>();
  const roots: Channel[] = [];
  for (const channel of directs) {
    const creator = directory.get(channel.agentId ?? '')?.createdBy;
    if (creator && creator !== channel.agentId && chats.has(creator))
      children.set(creator, [...(children.get(creator) ?? []), channel]);
    else roots.push(channel);
  }
  const ordered: Channel[] = [];
  const depths = new Map<string, number>();
  const visit = (channel: Channel, depth: number) => {
    ordered.push(channel);
    depths.set(channel.id, depth);
    for (const child of children.get(channel.agentId ?? '') ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return { ordered, depths };
}

export const byActivity = (a: Channel, b: Channel) =>
  lastActivity(b).localeCompare(lastActivity(a));

/** One-line preview of the latest message for chat lists. */
export function preview(channel: Channel) {
  const message = channel.lastMessage;
  if (!message) return undefined;
  const text =
    message.body
      .replace(/[`*_#>~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim() || (message.images.length ? '[图片]' : '');
  if (
    channel.kind === 'group' ||
    channel.kind === 'self' ||
    channel.platform !== 'isles' ||
    channel.peerAgentId !== null ||
    message.senderKind === 'admin'
  )
    return `${senderName(message, channel)}：${text}`;
  return text;
}
