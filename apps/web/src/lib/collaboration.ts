import {
  messageKey,
  type Activity,
  type Agent,
  type Channel,
  type Message,
  type MessageRef,
} from '@isles/contracts';
import type { InjectionKey } from 'vue';

export const openComparison: InjectionKey<(id: string) => void> = Symbol('openComparison');
export const openReference: InjectionKey<(message: MessageRef) => void> = Symbol('openReference');
export const openRun: InjectionKey<(id: string, run: string) => void> = Symbol('openRun');
export const citeMessage: InjectionKey<{
  enabled: () => boolean;
  reply: (message: Message) => void;
}> = Symbol('citeMessage');
export const comparisonId = (id: string) => /^compare-([0-9a-f-]{36})$/i.exec(id)?.[1];

export interface Point {
  x: number;
  y: number;
}
export interface TreeNode extends Point {
  agent: Agent;
  childCount: number;
  descendants: Agent[];
}
export const cardWidth = 192,
  cardHeight = 82,
  stepX = 234,
  stepY = 152;

/** A forest ordered by creation, independent of the latest incoming messages. */
export function layoutTeam(members: Agent[], folded: Set<string>) {
  const byParent = new Map<string, Agent[]>();
  const ids = new Set(members.map((a) => a.id));
  for (const agent of members.toSorted(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )) {
    const parent = ids.has(agent.createdBy) ? agent.createdBy : '';
    const siblings = byParent.get(parent) ?? [];
    siblings.push(agent);
    byParent.set(parent, siblings);
  }
  const nodes: TreeNode[] = [];
  let cursor = 0;
  function visit(agent: Agent, level: number): TreeNode {
    const children = byParent.get(agent.id) ?? [];
    const descendants: Agent[] = [];
    let x: number;
    if (children.length && !folded.has(agent.id)) {
      const visible = children.map((child) => visit(child, level + 1));
      x = (visible[0]!.x + visible.at(-1)!.x) / 2;
    } else {
      x = cursor + cardWidth / 2;
      cursor += stepX;
      if (children.length) {
        descendants.push(...children);
        for (const child of descendants) descendants.push(...(byParent.get(child.id) ?? []));
      }
    }
    const node = {
      agent,
      x,
      y: level * stepY + cardHeight / 2,
      childCount: children.length,
      descendants,
    };
    nodes.push(node);
    return node;
  }
  const roots = byParent.get('') ?? [];
  for (const root of roots) {
    visit(root, 0);
    cursor += 24;
  }
  return {
    nodes,
    width: Math.max(...nodes.map((n) => n.x + cardWidth / 2), 0),
    height: Math.max(...nodes.map((n) => n.y + cardHeight / 2), 0),
  };
}

export interface Exchange {
  id: string;
  from: string;
  to: string;
  kind: 'chat' | 'group' | 'wait';
  posts: Activity[];
}
export function conversations(activity: Activity[], waits: Activity[], channels: Channel[]) {
  const rooms = new Map(channels.map((c) => [c.id, c]));
  const links = new Map<string, Exchange>();
  for (const msg of activity) {
    const channel = rooms.get(msg.channelId);
    if (!channel) continue;
    const group = channel.kind === 'group';
    const target = group
      ? channel.id
      : channel.agentId === msg.senderId
        ? channel.peerAgentId
        : channel.agentId;
    if (!target || target === msg.senderId) continue;
    const id = msg.senderId + ':' + target;
    const item: Exchange = links.get(id) ?? {
      id,
      from: msg.senderId,
      to: target,
      kind: group ? 'group' : 'chat',
      posts: [],
    };
    item.posts.push(msg);
    links.set(id, item);
  }
  for (const msg of waits) {
    const wait = msg.sourceMeta?.waitingFor;
    if (wait?.reason)
      links.set(messageKey(msg), {
        id: messageKey(msg),
        from: msg.senderId,
        to: wait.agentId,
        kind: 'wait',
        posts: [msg],
      });
  }
  return [...links.values()];
}
