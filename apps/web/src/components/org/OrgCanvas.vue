<script setup lang="ts">
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  Maximize2,
  Minus,
  Plus,
  Boxes,
  UserRound,
  Users,
  MessagesSquare,
} from '@lucide/vue';
import { computed, ref, useId } from 'vue';
import { Button } from '@/components/ui/button';
import { useOrgCamera } from '@/composables/useOrgCamera';
import type { OrgLayout } from '@/lib/org-layout';
import { connection } from '@/lib/org-connections';
import {
  nameOf,
  edgeLabel,
  summaryOf,
  type Exchange,
  type Team,
  type Selection,
} from '@/lib/org-model';
import { agentStatusLabels } from '@/lib/format';
import AnimatedBotAvatar from './AnimatedBotAvatar.vue';
import './canvas.css';

const props = defineProps<{
  layout: OrgLayout;
  team: Team;
  edges: Exchange[];
  selection: Selection | undefined;
  highlighted: ReadonlySet<string>;
  showComm: boolean;
  showWaiting: boolean;
}>();
const emit = defineEmits<{
  select: [selection: Selection | undefined];
  toggleBranch: [id: string];
  expandCluster: [id: string];
}>();
const {
  viewportRef,
  viewportWidth,
  scale,
  detail,
  dragging,
  fitToView,
  zoomBy,
  centerOn,
  reveal,
  transform,
  onWheel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
} = useOrgCamera(props, () => emit('select', undefined));
const hovered = ref('');
const focus = computed(() => hovered.value || props.selection?.id);
const marker = useId();
const stroke = (kind: Exchange['kind']) =>
  kind === 'waiting' ? 'var(--attention)' : 'var(--primary)';

const branches = computed(() =>
  props.layout.structuralEdges.map(({ fromId, toId }) => {
    const a = props.layout.anchorOf.get(fromId)!,
      b = props.layout.anchorOf.get(toId)!;
    return {
      fromId,
      toId,
      path: connection(props.layout, a, b, 'structural').path,
    };
  }),
);
const links = computed(() => {
  const seen = new Set<string>();
  return props.edges.flatMap((edge) => {
    const from = props.layout.anchorOf.get(edge.fromId),
      to = props.layout.anchorOf.get(edge.toId);
    if (!from || !to || from.visibleId === to.visibleId) return [];
    const key = `${edge.kind}:${from.visibleId}:${to.visibleId}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const curve = connection(props.layout, from, to, edge.kind);
    return [{ edge, curve, from, to }];
  });
});
function related(from: string, to: string, id?: string) {
  const target = focus.value;
  return !!target && (target === id || target === from || target === to);
}
const labels = computed(() => {
  const occupied = [
    ...props.layout.nodes,
    ...props.layout.groups,
    ...props.layout.clusters,
    props.layout.admin,
  ];
  const list: Array<{ edge: Exchange; x: number; y: number }> = [];
  for (const { edge, curve, from, to } of links.value) {
    if (edge.kind !== 'waiting' && !related(from.visibleId, to.visibleId, edge.id)) continue;
    const candidates = curve.sites();
    const point = candidates.find(
      ({ x, y }) =>
        x > 32 &&
        x < props.layout.bounds.width - 30 &&
        y > 10 &&
        y < props.layout.bounds.height - 10 &&
        !occupied.some(
          (n) => x > n.x - 35 && x < n.x + n.width + 35 && y > n.y - 12 && y < n.y + n.height + 12,
        ) &&
        !list.some((l) => Math.abs(x - l.x) < 72 && Math.abs(y - l.y) < 26),
    );
    if (point) list.push({ edge, ...point });
  }
  return list;
});
const latest = (edge: Exchange) => edge.posts[0]!;
const edgeTitle = (edge: Exchange) =>
  edgeLabel(props.team, edge) +
  ' · ' +
  (edge.kind === 'waiting' ? latest(edge).sourceMeta?.waitingFor?.reason : summaryOf(latest(edge)));
function leave(event: MouseEvent) {
  if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('.edge-badge')))
    hovered.value = '';
}
function selectEdge(edge: Exchange) {
  emit('select', { kind: 'edge', id: edge.id });
}
function place(box: { x: number; y: number; width: number; height: number }) {
  return {
    transform: `translate3d(${box.x}px, ${box.y}px, 0)`,
    width: box.width + 'px',
    height: box.height + 'px',
  };
}

defineExpose({ fitToView, centerOn, reveal });
</script>
<template>
  <div
    ref="viewportRef"
    data-testid="org-canvas"
    class="org-canvas-grid relative h-full w-full overflow-hidden bg-bg select-none"
    :class="{
      dragging: dragging,
      simple: !detail || layout.vertical,
      vertical: layout.vertical,
      mini: scale < 0.51,
      compactText: scale >= 0.51 && scale < 0.69,

      islands: layout.islands.length,
    }"
    @dblclick.self="fitToView"
    @wheel="onWheel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
  >
    <div
      class="absolute top-0 left-0 origin-top-left"
      :style="{
        width: `${layout.bounds.width}px`,
        height: `${layout.bounds.height}px`,
        transform,
      }"
    >
      <div
        v-for="tile in layout.islands"
        :key="tile.harness.id"
        class="island-zone"
        :style="place(tile)"
      >
        <div class="island-header">
          <Boxes class="size-4 shrink-0" /><strong>{{ tile.harness.name }}</strong
          ><small>{{ tile.running }} / {{ tile.count }} 执行中</small>
        </div>
      </div>
      <svg
        class="pointer-events-none absolute inset-0 overflow-visible"
        :width="layout.bounds.width"
        :height="layout.bounds.height"
        aria-hidden="true"
      >
        <defs>
          <marker
            v-for="kind in ['waiting', 'direct', 'group'] as const"
            :id="marker + kind"
            :key="kind"
            markerWidth="7"
            markerHeight="7"
            refX="6"
            refY="3.5"
            orient="auto"
          >
            <path d="M0 0L7 3.5L0 7Z" :fill="stroke(kind)" />
          </marker>
        </defs>
        <path
          v-for="link in branches"
          :key="link.toId"
          :d="link.path"
          fill="none"
          stroke="var(--map-line)"
          stroke-width="1.4"
          :opacity="
            focus && !related(link.fromId, link.toId) ? 0.26 : layout.islands.length ? 0.4 : 1
          "
          vector-effect="non-scaling-stroke"
        />
        <g v-for="{ edge, curve, from, to } in links" :key="edge.id">
          <path
            :key="latest(edge).seq"
            :d="curve.path"
            fill="none"
            :stroke="stroke(edge.kind)"
            :stroke-width="related(from.visibleId, to.visibleId, edge.id) ? 2.2 : 1.45"
            :opacity="
              related(from.visibleId, to.visibleId, edge.id)
                ? 1
                : focus
                  ? 0.18
                  : edge.kind === 'waiting'
                    ? 0.96
                    : 0.64
            "
            :stroke-dasharray="edge.kind === 'waiting' ? '5 4' : '3 3'"
            :marker-end="'url(#' + marker + edge.kind + ')'"
            vector-effect="non-scaling-stroke"
            :class="related(from.visibleId, to.visibleId, edge.id) ? 'edge-active' : 'edge-recent'"
          />
          <path
            data-org-interactive
            :d="curve.path"
            stroke="transparent"
            stroke-width="14"
            fill="none"
            class="pointer-events-stroke cursor-pointer"
            @mouseenter="hovered = edge.id"
            @mouseleave="leave"
            @click="selectEdge(edge)"
          >
            <title>{{ edgeTitle(edge) }}</title>
          </path>
        </g>
      </svg>
      <button
        v-for="item in labels"
        :key="item.edge.id"
        type="button"
        class="edge-badge"
        :class="item.edge.kind"
        :aria-label="edgeLabel(team, item.edge)"
        :title="edgeTitle(item.edge)"
        :style="{ left: item.x + 'px', top: item.y + 'px' }"
        @mouseenter="hovered = item.edge.id"
        @mouseleave="leave"
        @blur="hovered = ''"
        @click="selectEdge(item.edge)"
      >
        <Clock v-if="item.edge.kind === 'waiting'" /><MessagesSquare v-else />
        {{ item.edge.kind === 'waiting' ? '等待' : item.edge.posts.length + ' 条' }}
      </button>
      <div class="org-node-card owner" :style="place(layout.admin)">
        <span><UserRound /></span>
        <div><b>你</b><small>Admin</small></div>
      </div>
      <div
        v-for="node in layout.nodes"
        :key="node.id"
        class="org-node-card member"
        data-org-interactive
        :style="place(node)"
        :class="{
          selected: selection?.id === node.id,
          decide: node.agent.decisions || (node.collapsed && node.subtree.decisions),
          matched: highlighted.has(node.id),
          muted: highlighted.size && !highlighted.has(node.id) && selection?.id !== node.id,
        }"
        @mouseenter="hovered = node.id"
        @mouseleave="leave"
      >
        <AnimatedBotAvatar :id="node.id" :status="node.agent.onlineStatus" />
        <div class="member-copy">
          <div class="member-title">
            <b>{{ node.agent.name }}</b
            ><small class="level">L{{ node.depth }}</small>
          </div>
          <div class="member-role">{{ node.agent.role || node.agent.model }}</div>
          <div class="member-action">
            <span>{{
              node.collapsed
                ? node.subtree.running + ' / ' + node.subtree.total + ' 执行中'
                : node.agent.activity
            }}</span>
            <em
              v-if="node.agent.decisions || (node.collapsed && node.subtree.decisions)"
              class="human"
              >待决定 {{ node.agent.decisions + (node.collapsed ? node.subtree.decisions : 0) }}</em
            >
            <em
              v-else-if="node.agent.notices || (node.collapsed && node.subtree.notices)"
              class="update"
              >告知 {{ node.agent.notices + (node.collapsed ? node.subtree.notices : 0) }}</em
            >
          </div>
        </div>
        <button
          type="button"
          class="node-hit"
          :data-testid="'org-node-' + node.id"
          :aria-label="'查看成员 ' + node.agent.name"
          :aria-pressed="selection?.id === node.id"
          :title="
            [
              node.agent.name,
              node.agent.role || node.agent.model,
              node.agent.harness,
              agentStatusLabels[node.agent.onlineStatus],
              node.agent.activity,
            ].join(' · ')
          "
          @focus="hovered = node.id"
          @blur="hovered = ''"
          @click="emit('select', { kind: 'agent', id: node.id })"
        />
        <Button
          v-if="node.subtree.total && !layout.islands.length"
          variant="outline"
          size="icon-xs"
          class="collapse-node"
          :class="{ shut: node.collapsed }"
          :aria-expanded="!node.collapsed"
          :title="node.collapsed ? '展开 ' + node.subtree.total + ' 位下属' : '折叠下属'"
          :aria-label="(node.collapsed ? '展开' : '折叠') + node.agent.name + '的下属'"
          @click="emit('toggleBranch', node.id)"
        >
          <template v-if="node.collapsed"
            ><ChevronRight />{{ node.subtree.total }}<i v-if="node.subtree.decisions" /></template
          ><ChevronDown v-else />
        </Button>
      </div>
      <button
        v-for="cluster in layout.clusters"
        :key="cluster.id"
        type="button"
        :style="place(cluster)"
        :data-testid="'org-cluster-' + cluster.id"
        :aria-label="
          '展开' +
          nameOf(team, cluster.members[0]!.createdBy) +
          '的 ' +
          cluster.members.length +
          ' 位并行成员'
        "
        class="org-node-card stack"
        :class="{
          decide: cluster.decisions,
          matched: cluster.members.some((m) => highlighted.has(m.id)),
        }"
        @click="emit('expandCluster', cluster.id)"
        @mouseenter="hovered = cluster.id"
        @mouseleave="leave"
      >
        <span class="stack-body"
          ><span class="stack-icon"><Layers /></span
          ><span class="stack-copy">
            <b>{{ cluster.label }}</b>
            <small
              >{{ cluster.running }} 执行中
              <template v-if="cluster.decisions">· {{ cluster.decisions }} 待决定</template
              ><template v-else-if="cluster.notices">· {{ cluster.notices }} 告知</template></small
            > </span
          ><span class="stack-total">×{{ cluster.members.length }}</span></span
        >
      </button>
      <button
        v-for="g in layout.groups"
        :key="g.id"
        class="org-node-card room"
        :class="{ selected: selection?.id === g.id, matched: highlighted.has(g.id) }"
        type="button"
        :aria-label="'查看群聊 ' + g.group.name"
        :title="g.group.name + ' · ' + g.group.snippet"
        :style="place(g)"
        @click="emit('select', { kind: 'group', id: g.id })"
        @mouseenter="hovered = g.id"
        @mouseleave="leave"
      >
        <span class="room-icon"><Users /></span>
        <span class="room-copy"
          ><b>{{ g.group.name }}</b
          ><small>{{ g.group.snippet }}</small></span
        ><em>{{ g.group.count }} 人</em>
      </button>
    </div>
    <div v-if="viewportWidth > 560" class="map-legend">
      <span><i />创建</span><span v-if="showComm" class="comm"><i />交流</span
      ><span v-if="showWaiting" class="waiting"><i />明确等待</span>
    </div>
    <div class="map-zoom" data-org-interactive>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="缩小画布"
        title="缩小"
        @click="zoomBy(-0.12)"
        ><Minus
      /></Button>
      <Button
        variant="ghost"
        size="xs"
        class="ratio"
        aria-label="原始大小"
        title="原始大小"
        @click="zoomBy(1 - scale)"
        >{{ Math.round(scale * 100) }}%</Button
      >
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="放大画布"
        title="放大"
        @click="zoomBy(0.12)"
        ><Plus
      /></Button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="适配屏幕"
        title="适配屏幕"
        @click="fitToView"
        ><Maximize2
      /></Button>
    </div>
  </div>
</template>
