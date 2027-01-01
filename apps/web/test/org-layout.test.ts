import type { Activity, Agent, Channel, CollaborationOverview } from '@isles/contracts';
import { connection } from '../src/lib/org-connections';
import { describe, expect, it } from 'vitest';
import { ancestors, buildTeam, type Team } from '../src/lib/org-model';
import { clusterId, computeOrgLayout, filterTeam, type Box } from '../src/lib/org-layout';

const date = '2026-06-01T08:00:00.000Z';
function member(id: string, createdBy = 'admin', harness = 'codex'): Agent {
  return {
    id,
    name: id,
    createdBy,
    harness,
    role: '',
    instructions: '',
    model: 'test',
    reasoningEffort: 'high',
    channelId: 'private-' + id,
    selfChannelId: 'self-' + id,
    workspace: '',
    workspacePaths: [],
    threadId: null,
    permissions: { createAgents: true, createGroups: true, createEventSources: false },
    tools: [],
    skills: [],
    steerEnabled: false,
    dangerFullAccess: false,
    lifecycle: 'active',
    control: 'running',
    health: 'ok',
    error: null,
    onlineStatus: 'idle',
    activeChannels: [],
    createdAt: date,
    updatedAt: date,
  };
}
function room(id: string, ids: string[]): Channel {
  return {
    id,
    platform: 'isles',
    kind: 'group',
    name: id,
    createdAt: date,
    updatedAt: date,
    deletedAt: null,
    accountId: null,
    externalId: null,
    agentId: null,
    peerAgentId: null,
    paused: false,
    createdBy: 'admin',
    members: ids.map((id) => ({
      participant: { id, displayName: id, kind: 'agent' },
      accountId: null,
    })),
    workspacePaths: [],
    lastMessage: null,
  };
}
const summary: CollaborationOverview = {
  activity: [],
  waits: [],
  questions: [],
  important: [],
  truncated: false,
};
const options = {
  mode: 'tree' as const,
  dense: false,
  autoCluster: true,
  collapsed: new Set<string>(),
  expanded: new Set<string>(),
};
const team = (members: Agent[], rooms: Channel[] = []) =>
  buildTeam(members, rooms, summary, {}, new Map());
const graph = (t: Team) => computeOrgLayout(t, t.members, options);
const post = (senderId: string, channelId: string, seq: number): Activity => ({
  senderId,
  channelId,
  seq,
  body: '等一下',
  createdAt: date,
  replyTo: null,
  mentions: [],
  sourceMeta: null,
});
function checkBounds(t: Team, mode: 'tree' | 'islands', dense: boolean, vertical = false) {
  const layout = computeOrgLayout(t, t.members, { ...options, mode, dense, vertical });
  const boxes: Box[] = [layout.admin, ...layout.nodes, ...layout.groups, ...layout.clusters];
  for (const [i, a] of boxes.entries()) {
    expect(a.x).toBeGreaterThanOrEqual(0);
    expect(a.y).toBeGreaterThanOrEqual(0);
    expect(a.x + a.width).toBeLessThanOrEqual(layout.bounds.width);
    expect(a.y + a.height).toBeLessThanOrEqual(layout.bounds.height);
    expect(
      boxes
        .slice(i + 1)
        .some(
          (b) =>
            a.x < b.x + b.width &&
            b.x < a.x + a.width &&
            a.y < b.y + b.height &&
            b.y < a.y + a.height,
        ),
    ).toBe(false);
  }
  for (const m of t.members) expect(layout.anchorOf.has(m.id)).toBe(true);
  for (const e of layout.structuralEdges)
    expect(layout.anchorOf.has(e.fromId) && layout.anchorOf.has(e.toId)).toBe(true);
}

describe('organization map', () => {
  it('keeps cards stable under updates and preserves endpoints and counts for clusters and folded subtrees', () => {
    const leaves = Array.from({ length: 6 }, (_, i) => member('leaf-' + i, 'manager'));
    const members = [member('root'), member('manager', 'root'), ...leaves, member('other')];
    const t = team(members);
    const before = graph(t);
    const changed = team(members.toReversed());
    const child = changed.byId.get('leaf-3')!;
    child.onlineStatus = 'busy';
    child.decisions = 2;
    child.notices = 1;
    const current = graph(changed);
    expect(current.anchorOf).toEqual(before.anchorOf);
    expect(current.clusters[0]).toMatchObject({ running: 1, decisions: 2, notices: 1 });
    expect(current.anchorOf.get(child.id)?.visibleId).toBe(clusterId('manager'));
    const folded = computeOrgLayout(changed, changed.members, {
      ...options,
      collapsed: new Set(['root']),
    });
    expect(folded.nodes.find((n) => n.id === 'root')?.subtree).toEqual({
      total: 7,
      running: 1,
      decisions: 2,
      notices: 1,
    });
    expect(folded.anchorOf.get(child.id)?.visibleId).toBe('root');
    const expanded = computeOrgLayout(t, t.members, {
      ...options,
      expanded: new Set([clusterId('manager')]),
    });
    expect(expanded.anchorOf.get(child.id)?.visibleId).toBe(child.id);
    expect(ancestors(child.id, t.byId).map((a) => a.id)).toEqual(['root', 'manager', 'leaf-3']);
  });
  it('uses explicit waits, separates conversation directions and ignores deleted participants and groups', () => {
    const group = room('g', ['a', 'b']),
      dm = { ...room('d', ['a', 'b']), kind: 'direct' as const, agentId: 'a', peerAgentId: 'b' };
    const gone = { ...room('gone', ['a']), deletedAt: date };
    const messages = [
      post('b', 'd', 3),
      post('a', 'd', 2),
      post('b', 'd', 1),
      post('a', 'g', 2),
      post('a', 'gone', 1),
      post('c', 'g', 1),
    ];
    const members = [member('a'), member('b'), { ...member('c'), lifecycle: 'deleted' as const }];
    const data = {
      ...summary,
      activity: messages,
      important: [post('b', 'bchat', 1), post('b', 'bchat', 2)],
    };
    const marks = { 'bchat:1': 'read', 'bchat:2': 'later' } as const;
    const t = buildTeam(members, [dm, group, gone], data, marks, new Map());
    expect(t.edges.map((e) => [e.kind, e.fromId, e.toId, e.posts.length])).toEqual([
      ['direct', 'b', 'a', 2],
      ['direct', 'a', 'b', 1],
      ['group', 'a', 'g', 1],
    ]);
    expect(t.byId.get('b')?.notices).toBe(1);
    const waits = [
      { ...post('b', 'g', 1), sourceMeta: { waitingFor: { agentId: 'a', reason: '设计稿' } } },
    ];
    expect(
      buildTeam(members, [group], { ...summary, waits }, marks, new Map()).edges,
    ).toMatchObject([{ kind: 'waiting', fromId: 'b', toId: 'a' }]);
  });
  it('filters branch and harness together without inventing a creator', () => {
    const t = team(
      [
        member('a'),
        member('b', 'a', 'claude'),
        member('c', 'b', 'claude'),
        member('d', 'admin', 'claude'),
      ],
      [room('other', ['a', 'd']), room('match', ['b', 'd'])],
    );
    const members = filterTeam(t, 'a', 'claude');
    expect(members.map((a) => a.id)).toEqual(['b', 'c']);
    for (const mode of ['tree', 'islands'] as const) {
      const part = computeOrgLayout(t, members, { ...options, mode });
      expect(part.structuralEdges).toEqual([{ fromId: 'b', toId: 'c' }]);
      expect(part.groups.map((g) => g.id)).toEqual(['match']);
    }
  });
  it('links a compact portrait tree from bottom to top without moving the group dock over its nodes', () => {
    const t = team([member('a'), member('b', 'a'), member('c', 'a')], [room('group', ['a', 'c'])]);
    const layout = computeOrgLayout(t, t.members, { ...options, vertical: true });
    const a = layout.anchorOf.get('a')!,
      b = layout.anchorOf.get('b')!;
    expect(layout.admin.y + layout.admin.height).toBeLessThan(a.y);
    expect(b.y).toBeGreaterThan(a.y + a.height);
    const path = connection(layout, a, b, 'structural');
    expect(path.sites().every((p) => p.y >= a.y + a.height && p.y <= b.y)).toBe(true);
    expect(layout.groups[0]!.y).toBeGreaterThan(b.y + b.height);
    checkBounds(t, 'tree', false, true);
  });
  it('fits every node with uneven branches, many groups and multiple harnesses', () => {
    const members = Array.from({ length: 72 }, (_, i) =>
      member(
        'm' + i,
        i < 5 ? 'admin' : 'm' + Math.floor(i / 6),
        ['codex', 'claude', 'kimi', 'mock'][i % 4]!,
      ),
    );
    const t = team(
      members,
      Array.from({ length: 21 }, (_, i) => room('r' + i, ['m1', 'm15'])),
    );
    for (const mode of ['tree', 'islands'] as const)
      for (const dense of [true, false]) checkBounds(t, mode, dense);
    checkBounds(t, 'tree', false, true);
  });
});
