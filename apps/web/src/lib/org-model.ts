import {
  messageKey,
  type Activity,
  type Agent,
  type Channel,
  type CollaborationOverview,
} from '@isles/contracts';
import { isAgentDirect, isIslesGroup, preview } from './channels';
import { agentStatusLabels } from './format';

export type NoticeMark = 'read' | 'later' | 'unread';
export type NoticeMarks = Record<string, Exclude<NoticeMark, 'unread'>>;
export type Selection = { kind: 'agent' | 'group' | 'edge'; id: string };
export interface OrgMember extends Agent {
  decisions: number;
  notices: number;
  activity: string;
}
export interface Room {
  id: string;
  name: string;
  memberIds: string[];
  count: number;
  snippet: string;
  paused: boolean;
}
export interface Exchange {
  id: string;
  kind: 'waiting' | 'direct' | 'group';
  fromId: string;
  toId: string;
  posts: Activity[];
}
export interface Team {
  members: OrgMember[];
  byId: Map<string, OrgMember>;
  groups: Room[];
  edges: Exchange[];
  harnesses: { id: string; name: string }[];
}

export const isRunning = (member: Agent) =>
  member.onlineStatus === 'busy' || member.onlineStatus === 'starting';
export const summaryOf = (m: Activity) => m.body.trim() || '图片';
export function nameOf(team: Team, id: string) {
  return team.byId.get(id)?.name ?? team.groups.find((g) => g.id === id)?.name ?? '已移除成员';
}
export const edgeLabel = (team: Team, edge: Exchange) =>
  `${nameOf(team, edge.fromId)} → ${nameOf(team, edge.toId)} ${edge.kind === 'waiting' ? '等待' : edge.kind === 'direct' ? '私聊' : '群聊'}`;

// Member activity reflects the current execution. Only an explicit message creates a wait.
function activity(agent: Agent) {
  const channels = agent.activeChannels.map((c) => c.name).filter(Boolean);
  return channels.length && agent.onlineStatus === 'busy'
    ? '正在处理 ' + channels.join('、')
    : agentStatusLabels[agent.onlineStatus];
}
function byCreation(a: Agent | Channel, b: Agent | Channel) {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}
export function buildTeam(
  agents: readonly Agent[],
  channels: readonly Channel[],
  overview: CollaborationOverview | undefined,
  marks: NoticeMarks,
  names: ReadonlyMap<string, string>,
): Team {
  const members = agents
    .filter((a) => a.lifecycle !== 'deleted')
    .sort(byCreation)
    .map((a) => ({ ...a, decisions: 0, notices: 0, activity: activity(a) }));
  const byId = new Map(members.map((a) => [a.id, a]));
  const rooms = new Map(channels.filter((c) => !c.deletedAt).map((c) => [c.id, c]));
  const groups = channels
    .filter((c) => !c.deletedAt && isIslesGroup(c))
    .sort(byCreation)
    .map((c) => ({
      id: c.id,
      name: c.name,
      paused: c.paused,
      memberIds: c.members.filter((m) => byId.has(m.participant.id)).map((m) => m.participant.id),
      count: c.members.length,
      snippet: c.paused ? '群聊已暂停' : preview(c) || '暂无消息',
    }));
  const harnesses = [...new Set(members.map((a) => a.harness))]
    .sort()
    .map((id) => ({ id, name: names.get(id) ?? id }));
  for (const q of overview?.questions ?? []) {
    const member = byId.get(q.agentId);
    if (member) member.decisions++;
  }
  for (const note of overview?.important ?? []) {
    const member = byId.get(note.senderId);
    if (member && marks[messageKey(note)] !== 'read') member.notices++;
  }
  const edges = new Map<string, Exchange>();
  for (const post of overview?.waits ?? []) {
    const wait = post.sourceMeta?.waitingFor;
    if (
      !wait?.reason ||
      !byId.has(post.senderId) ||
      !byId.has(wait.agentId) ||
      !rooms.has(post.channelId)
    )
      continue;
    const id = 'wait:' + messageKey(post);
    edges.set(id, {
      id,
      kind: 'waiting',
      fromId: post.senderId,
      toId: wait.agentId,
      posts: [post],
    });
  }
  for (const post of overview?.activity ?? []) {
    const channel = rooms.get(post.channelId);
    if (!channel || !byId.has(post.senderId)) continue;
    const group = isIslesGroup(channel);
    if (!group && !isAgentDirect(channel)) continue;
    const toId = group
      ? channel.id
      : post.senderId === channel.agentId
        ? channel.peerAgentId
        : channel.agentId;
    if (!toId || (!group && !byId.has(toId))) continue;
    const id = channel.id + ':' + post.senderId;
    const edge: Exchange = edges.get(id) ?? {
      id,
      kind: group ? 'group' : 'direct',
      fromId: post.senderId,
      toId,
      posts: [],
    };
    edge.posts.push(post);
    edges.set(id, edge);
  }
  return { members, byId, groups, edges: [...edges.values()], harnesses };
}

export function ancestors(id: string, byId: ReadonlyMap<string, OrgMember>) {
  const chain: OrgMember[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = byId.get(current.createdBy);
  }
  return chain.reverse();
}

export interface SubtreeStats {
  total: number;
  running: number;
  decisions: number;
  notices: number;
}
export function descendants(members: readonly OrgMember[]) {
  const children = new Map<string, OrgMember[]>();
  for (const member of members) {
    const list = children.get(member.createdBy) ?? [];
    list.push(member);
    children.set(member.createdBy, list);
  }
  return children;
}
export function subtreeStats(
  members: readonly OrgMember[],
  children: ReadonlyMap<string, OrgMember[]>,
) {
  const cache = new Map<string, SubtreeStats>();
  function visit(id: string) {
    const prev = cache.get(id);
    if (prev) return prev;
    const stats = { total: 0, running: 0, decisions: 0, notices: 0 };
    cache.set(id, stats);
    for (const child of children.get(id) ?? []) {
      const sub = visit(child.id);
      stats.total += 1 + sub.total;
      stats.running += Number(isRunning(child)) + sub.running;
      stats.decisions += child.decisions + sub.decisions;
      stats.notices += child.notices + sub.notices;
    }
    return stats;
  }
  for (const m of members) visit(m.id);
  return cache;
}
