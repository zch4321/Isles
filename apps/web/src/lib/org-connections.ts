import type { Box, OrgLayout } from './org-layout';
import type { Exchange } from './org-model';

interface Point {
  x: number;
  y: number;
}
type Kind = Exchange['kind'] | 'structural';
const point = (x: number, y: number) => ({ x, y });
const swap = (p: Point) => point(p.y, p.x);
const coords = (p: Point) => p.x + ' ' + p.y;
const center = (box: Box) => point(box.x + box.width / 2, box.y + box.height / 2);
const transpose = (b: Box): Box => ({ x: b.y, y: b.x, width: b.height, height: b.width });
const times = [0.5, 0.42, 0.58, 0.35, 0.65, 0.26, 0.74, 0.16, 0.84];

function bezier(
  a: Point,
  b: Point,
  c: Point,
  d: Point,
  vertical = false,
): { path: string; sites: () => Point[] } {
  if (vertical) return bezier(swap(a), swap(b), swap(c), swap(d));
  function at(t: number) {
    const u = 1 - t;
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t] as const;
    return point(
      a.x * w[0] + b.x * w[1] + c.x * w[2] + d.x * w[3],
      a.y * w[0] + b.y * w[1] + c.y * w[2] + d.y * w[3],
    );
  }
  return {
    path: `M ${coords(a)} C ${coords(b)}, ${coords(c)}, ${coords(d)}`,
    sites: () => times.map(at),
  };
}

// Keep the long part of a route inside the gaps between columns and above the room dock.
function route(points: Point[]) {
  let path = 'M ' + coords(points[0]!);
  const sites: Point[] = [];
  function approach(a: Point, b: Point) {
    const ratio = Math.min(0.5, 14 / (Math.hypot(b.x - a.x, b.y - a.y) || 1));
    return point(a.x + (b.x - a.x) * ratio, a.y + (b.y - a.y) * ratio);
  }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!,
      next = points[i + 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) > 34) sites.push(point((a.x + b.x) / 2, (a.y + b.y) / 2));
    path += next
      ? ` L ${coords(approach(b, a))} Q ${coords(b)} ${coords(approach(b, next))}`
      : ' L ' + coords(b);
  }
  return { path, sites: () => sites };
}

export function connection(layout: OrgLayout, source: Box, target: Box, kind: Kind) {
  const vertical = layout.vertical && kind !== 'group';
  const from = vertical ? transpose(source) : source;
  const to = vertical ? transpose(target) : target;
  const a = center(from),
    d = center(to);
  const isTree = !layout.islands.length;
  const dx = d.x - a.x,
    dy = d.y - a.y;
  const sign = dx >= 0 ? 1 : -1;
  if (isTree && kind === 'group' && !layout.vertical && layout.groups.length) {
    // Leave via the nearer side, so a group link never passes through a sibling card.
    const side = dx < 0 ? -1 : 1;
    const begin = point(a.x + (side * from.width) / 2, a.y + from.height * 0.24);
    const laneX = begin.x + side * (side > 0 ? 26 : 19);
    const below = layout.groups[0]!.y - 18 - (Math.round(from.y) % 3) * 6;
    const entry = d.x + Math.max(-to.width * 0.32, Math.min(to.width * 0.32, (laneX - d.x) * 0.16));
    const points = [begin, point(laneX, begin.y), point(laneX, below)];
    if (to.y > layout.groups[0]!.y)
      points.push(point(to.x - 14, below), point(to.x - 14, to.y - 8), point(entry, to.y - 8));
    else points.push(point(entry, below));
    return route([...points, point(entry, to.y)]);
  }
  if (isTree && kind !== 'group' && Math.abs(dx) > 40) {
    const nudge = kind === 'structural' ? 0 : kind === 'waiting' ? -16 : sign * 15;
    const start = point(a.x + (sign * from.width) / 2, a.y + nudge);
    const end = point(d.x - (sign * to.width) / 2, d.y + nudge);
    const middle = (start.x + end.x) / 2;
    if (Math.abs(end.x - start.x) > 110 && !vertical) {
      const left = start.x + sign * 42,
        right = end.x - sign * 42;
      const y =
        kind === 'waiting'
          ? 4
          : layout.groups[0]
            ? layout.groups[0].y - 43
            : layout.bounds.height - 5;
      return route([
        start,
        point(left, start.y),
        point(left, y),
        point(right, y),
        point(right, end.y),
        end,
      ]);
    }
    return bezier(start, point(middle, start.y), point(middle, end.y), end, vertical);
  }
  if (Math.abs(dx) < 80 && Math.abs(dy) > 36) {
    const side =
      kind === 'group' || (isTree && a.x > layout.bounds.width - 165 && !vertical) ? -1 : 1;
    const start = point(a.x + (side * from.width) / 2, a.y + (kind === 'waiting' ? -10 : 8));
    const end = point(d.x + (side * to.width) / 2, d.y + (kind === 'waiting' ? 9 : -8));
    const gap = side * (isTree ? (kind === 'waiting' ? 65 : 45) : 15);
    return bezier(start, point(start.x + gap, start.y), point(end.x + gap, end.y), end, vertical);
  }
  // Cards in a grid can be neighbours in any direction.
  const direction = dy >= 0 ? 1 : -1;
  if (Math.abs(dy) < 36) {
    const start = point(a.x + (sign * from.width) / 2, a.y - 12);
    const end = point(d.x - (sign * to.width) / 2, d.y - 12);
    return bezier(
      start,
      point(start.x + sign * 9, start.y - 4),
      point(end.x - sign * 9, end.y - 4),
      end,
    );
  }
  const start = point(a.x, a.y + (direction * from.height) / 2),
    end = point(d.x, d.y - (direction * to.height) / 2);
  const mid = (start.y + end.y) / 2;
  return bezier(start, point(start.x, mid), point(end.x, mid), end);
}
