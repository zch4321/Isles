import {
  descendants,
  isRunning,
  subtreeStats,
  type OrgMember,
  type Room,
  type SubtreeStats,
  type Team,
} from './org-model';

export type OrgLayoutMode = 'tree' | 'islands';
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface MemberBox extends Box {
  id: string;
  agent: OrgMember;
  depth: number;
  collapsed: boolean;
  subtree: SubtreeStats;
}
export interface ClusterBox extends Box {
  id: string;
  label: string;
  members: OrgMember[];
  running: number;
  decisions: number;
  notices: number;
}
interface Island extends Box {
  harness: { id: string; name: string };
  count: number;
  running: number;
}
interface Anchor extends Box {
  visibleId: string;
}
export interface OrgLayout {
  vertical: boolean;
  admin: Box;
  nodes: MemberBox[];
  clusters: ClusterBox[];
  islands: Island[];
  groups: (Box & { id: string; group: Room })[];
  structuralEdges: { fromId: string; toId: string }[];
  anchorOf: Map<string, Anchor>;
  bounds: { width: number; height: number };
}
interface LayoutOptions {
  vertical?: boolean;
  mode: OrgLayoutMode;
  dense: boolean;
  autoCluster: boolean;
  collapsed: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
}
const width = 224;
const pad = 24;
const colGap = 91;
const firstX = pad + 112 + colGap;
const anchor = (visibleId: string, { x, y, width, height }: Box) => ({
  x,
  y,
  width,
  height,
  visibleId,
});
export const clusterId = (parentId: string) => 'cluster:' + parentId;

export function filterTeam(team: Team, root: string, harness: string) {
  const allowed = new Set<string>();
  if (root) {
    const children = descendants(team.members);
    allowed.add(root);
    for (const id of allowed) {
      for (const child of children.get(id) ?? []) allowed.add(child.id);
    }
  }
  return team.members.filter(
    (a) => (!root || allowed.has(a.id)) && (!harness || a.harness === harness),
  );
}

// Wrap group cards below the tree instead of stretching a small team across a single long row.
function placeGroups(layout: OrgLayout, groups: Room[], dense: boolean) {
  const cardWidth = layout.vertical ? 178 : 204;
  const start = layout.vertical ? pad : firstX;
  const slots = Math.max(2, Math.floor((layout.bounds.width - start + 28) / (cardWidth + 28)));
  const height = dense ? 46 : 54;
  let count = 0;
  const top = layout.bounds.height + 38;
  for (const group of groups) {
    if (!group.memberIds.some((id) => layout.anchorOf.has(id))) continue;
    const box = {
      x: start + (count % slots) * (cardWidth + 28),
      y: top + Math.floor(count / slots) * (height + 16),
      width: cardWidth,
      height,
    };
    layout.groups.push({ ...box, group, id: group.id });
    layout.anchorOf.set(group.id, anchor(group.id, box));
    layout.bounds.width = Math.max(layout.bounds.width, box.x + cardWidth + pad);
    layout.bounds.height = box.y + height + pad;
    count++;
  }
}
export function computeOrgLayout(
  team: Team,
  members: OrgMember[],
  options: LayoutOptions,
): OrgLayout {
  const { dense, mode, collapsed, autoCluster, expanded } = options;
  const vertical = mode === 'tree' && !!options.vertical;
  // Reserve space along the sibling axis. The same traversal packs top-down and horizontal trees.
  const height = vertical ? 144 : dense ? 56 : 76;
  const gap = dense ? 15 : 18;
  const baseY = dense ? 12 : 20;
  const ids = new Set(members.map((m) => m.id));
  const roots = members.filter((a) => !ids.has(a.createdBy));
  const children = descendants(members);
  const stats = subtreeStats(members, children);
  const layout: OrgLayout = {
    vertical,
    admin: { x: pad, y: 0, width: 112, height: dense ? 54 : 60 },
    nodes: [],
    clusters: [],
    islands: [],
    groups: [],
    structuralEdges: [],
    anchorOf: new Map(),
    bounds: { width: 300, height: 0 },
  };
  function card(x: number, y: number, depth: number) {
    const box = vertical
      ? { x: y, y: 126 + (depth - 1) * 146, width: height, height: 74 }
      : { x, y, width, height };
    if (vertical) layout.bounds.height = Math.max(layout.bounds.height, box.y + box.height + 18);
    else layout.bounds.width = Math.max(layout.bounds.width, box.x + width + pad);
    return box;
  }
  function put(member: OrgMember, x: number, y: number, depth: number, folded: boolean) {
    const box = card(x, y, depth);
    layout.nodes.push({
      ...box,
      id: member.id,
      agent: member,
      depth,
      collapsed: folded,
      subtree: stats.get(member.id)!,
    });
    layout.anchorOf.set(member.id, anchor(member.id, box));
    // A missing creator (removed or filtered) must never appear as a direct user creation.
    if (member.createdBy === 'admin' || ids.has(member.createdBy))
      layout.structuralEdges.push({ fromId: member.createdBy, toId: member.id });
  }
  if (mode === 'islands') {
    const byHarness = new Map<string, OrgMember[]>();
    for (const member of members) {
      const hosts = byHarness.get(member.harness) ?? [];
      hosts.push(member);
      byHarness.set(member.harness, hosts);
    }
    const depths = new Map<string, number>();
    const depth = (member: OrgMember): number => {
      const cached = depths.get(member.id);
      if (cached) return cached;
      const parent = team.byId.get(member.createdBy);
      const value = parent ? depth(parent) + 1 : 1;
      depths.set(member.id, value);
      return value;
    };
    const tiles = team.harnesses
      .filter((h) => byHarness.has(h.id))
      .map((harness) => {
        const list = byHarness.get(harness.id)!.toSorted((a, b) => depth(a) - depth(b));
        const cols = Math.min(4, list.length, Math.max(2, Math.ceil(Math.sqrt(list.length / 2))));
        const rows = Math.ceil(list.length / cols);
        return {
          harness,
          list,
          cols,
          width: 40 + cols * width + (cols - 1) * 18,
          height: 76 + rows * height + (rows - 1) * gap,
        };
      })
      .sort((a, b) => b.height - a.height || b.width - a.width);
    const columns: { x: number; width: number; next: number }[] = [];
    const tallest = Math.max(tiles[0]?.height ?? 0, tiles.length > 2 ? 360 : 0);
    let right = firstX - 46;
    for (const tile of tiles) {
      let column = columns.find((c) => c.width >= tile.width && c.next + tile.height <= tallest);
      if (!column) {
        column = { x: right, width: tile.width, next: 0 };
        columns.push(column);
        right += tile.width + 26;
      }
      const x = column.x,
        y = baseY + column.next;
      column.next += tile.height + 26;
      layout.islands.push({
        x,
        y,
        width: tile.width,
        height: tile.height,
        harness: tile.harness,
        count: tile.list.length,
        running: tile.list.filter(isRunning).length,
      });
      tile.list.forEach((member, i) =>
        put(
          member,
          x + 20 + (i % tile.cols) * (width + 18),
          y + 58 + Math.floor(i / tile.cols) * (height + gap),
          depth(member),
          false,
        ),
      );
      layout.bounds.height = Math.max(layout.bounds.height, y + tile.height + baseY);
    }
    layout.bounds.width = Math.max(layout.bounds.width, right - 26 + pad);
  } else {
    let cursorY = baseY;
    function place(member: OrgMember, depth: number) {
      const x = firstX + (depth - 1) * (width + colGap);
      const start = cursorY;
      const kids = children.get(member.id) ?? [];
      const folded = kids.length > 0 && collapsed.has(member.id);
      const cid = clusterId(member.id);
      if (!kids.length || folded) cursorY += height + gap;
      else {
        // Cluster only sibling leaves. A status or message update cannot change their order.
        const leaves =
          autoCluster && !expanded.has(cid) ? kids.filter((child) => !children.has(child.id)) : [];
        const cluster = leaves.length >= 4;
        let placed = false;
        for (const child of kids) {
          if (!cluster || children.has(child.id)) {
            place(child, depth + 1);
            continue;
          }
          if (placed) continue;
          placed = true;
          const box = card(x + width + colGap, cursorY, depth + 1);
          const at = anchor(cid, box);
          const totals = leaves.reduce(
            (s, a) => ({ decisions: s.decisions + a.decisions, notices: s.notices + a.notices }),
            { decisions: 0, notices: 0 },
          );
          layout.clusters.push({
            ...box,
            ...totals,
            id: cid,
            label: '并行成员',
            members: leaves,
            running: leaves.filter(isRunning).length,
          });
          layout.anchorOf.set(cid, at);
          for (const leaf of leaves) layout.anchorOf.set(leaf.id, at);
          layout.structuralEdges.push({ fromId: member.id, toId: cid });

          cursorY += height + gap;
        }
      }
      put(member, x, (start + cursorY - gap - height) / 2, depth, folded);
      if (folded) {
        const at = layout.anchorOf.get(member.id)!;
        const stack = [...kids];
        while (stack.length) {
          const child = stack.pop()!;
          layout.anchorOf.set(child.id, at);
          for (const item of children.get(child.id) ?? []) stack.push(item);
        }
      }
    }
    for (const root of roots) {
      place(root, 1);
      cursorY += 10;
    }
    layout.nodes.sort((a, b) => a.depth - b.depth || a.y - b.y);
    const extent = cursorY - gap - 10 + baseY;
    if (vertical) layout.bounds.width = Math.max(180, extent);
    else layout.bounds.height = extent;
  }
  layout.bounds.height = Math.max(layout.bounds.height, layout.admin.height + 2 * baseY);

  if (!vertical) layout.admin.y = (layout.bounds.height - layout.admin.height) / 2;
  const originalWidth = layout.bounds.width;
  placeGroups(layout, team.groups, dense);
  if (vertical) {
    // Centre both rows, even when the rooms occupy more space than a single branch.
    const shift = (layout.bounds.width - originalWidth) / 2;
    for (const box of [...layout.nodes, ...layout.clusters]) box.x += shift;
    for (const point of new Set(layout.anchorOf.values())) point.x += shift;
    layout.admin.x = (layout.bounds.width - layout.admin.width) / 2;
    layout.admin.y = 6;
    const firstGroup = layout.groups[0];
    if (firstGroup) {
      const row = layout.groups.filter((g) => g.y === firstGroup.y);
      const last = row.at(-1)!;
      const offset = (layout.bounds.width - last.x - last.width - firstGroup.x) / 2;
      for (const room of layout.groups) {
        room.x += offset;
        layout.anchorOf.set(room.id, anchor(room.id, room));
      }
    }
  }
  layout.anchorOf.set('admin', anchor('admin', layout.admin));
  return layout;
}
