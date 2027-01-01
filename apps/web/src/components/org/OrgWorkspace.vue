<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  Boxes,
  ChevronUp,
  Clock3,
  GitBranch,
  History,
  ListTree,
  RotateCcw,
  SlidersHorizontal,
  Waypoints,
} from '@lucide/vue';
import { ToggleGroupRoot, ToggleGroupItem } from 'reka-ui';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import {
  ancestors,
  edgeLabel,
  summaryOf,
  type Team,
  type Selection,
  type Exchange,
} from '@/lib/org-model';
import { clusterId, computeOrgLayout, filterTeam, type OrgLayoutMode } from '@/lib/org-layout';
import { formatTime } from '@/lib/format';
import { useWorkspace } from '@/lib/collaboration';
import OrgCanvas from './OrgCanvas.vue';
import OrgOutline from './OrgOutline.vue';
import OrgInspector from './OrgInspector.vue';
import OrgSearch from './OrgSearch.vue';

const props = defineProps<{
  team: Team;
  split: boolean;
  visible: boolean;
  channelId: string;
  truncated: boolean;
  updating: boolean;
}>();
const hours = defineModel<string>('hours', { required: true });
const modes = [
  { id: 'tree', label: '组织层级', icon: GitBranch },
  { id: 'islands', label: '群岛视角', icon: Boxes },
  { id: 'table', label: '大纲表', icon: ListTree },
] as const;
const periods = [
  { value: '1', label: '最近 1 小时' },
  { value: '24', label: '最近 24 小时' },
  { value: '168', label: '最近 7 天' },
];
const view = ref<OrgLayoutMode | 'table'>(window.innerWidth < 680 ? 'table' : 'tree');
const manual = ref(false);
const narrow = ref(false);
const sceneSize = ref({ width: 0, height: 0 });
const scene = ref<HTMLElement>();
const frame = ref<HTMLElement>();
const canvas = ref<InstanceType<typeof OrgCanvas>>();
const selection = ref<Selection>();
const actions = useWorkspace();
function channelOf(target?: Selection) {
  if (!target) return;
  if (target.kind === 'group') return target.id;
  if (target.kind === 'agent') return props.team.byId.get(target.id)?.channelId;
  return props.team.edges.find((e) => e.id === target.id)?.posts[0]?.channelId;
}
const active = computed<Selection | undefined>(() => {
  if (!props.split || selection.value) return selection.value;
  const agent = props.team.members.find((a) => a.channelId === props.channelId);
  if (agent) return { kind: 'agent', id: agent.id };
  if (props.team.groups.some((g) => g.id === props.channelId))
    return { kind: 'group', id: props.channelId };
  return undefined;
});
const inline = computed(() => !narrow.value && !props.split);
const showComm = ref(true),
  showWaiting = ref(true),
  autoCluster = ref(true);
const root = ref('all'),
  harness = ref('all');
const collapsed = ref(new Set<string>()),
  expanded = ref(new Set<string>());
const historyOpen = ref(false),
  filtersOpen = ref(false);
const rootOptions = computed(() => [
  { value: 'all', label: '全部分支' },
  ...props.team.members
    .filter((a) => !props.team.byId.has(a.createdBy))
    .map((a) => ({ value: a.id, label: a.name })),
]);
const harnessOptions = computed(() => [
  { value: 'all', label: '全部 Harness' },
  ...props.team.harnesses.map((h) => ({ value: h.id, label: h.name })),
]);
const filterCount = computed(
  () =>
    Number(root.value !== 'all') +
    Number(harness.value !== 'all') +
    Number(!autoCluster.value) +
    Number(hours.value !== '24'),
);
const members = computed(() =>
  filterTeam(
    props.team,
    root.value === 'all' ? '' : root.value,
    harness.value === 'all' ? '' : harness.value,
  ),
);
const layout = computed(() => {
  const options = {
    mode: view.value === 'islands' ? ('islands' as const) : ('tree' as const),
    dense: false,
    autoCluster: autoCluster.value,
    collapsed: collapsed.value,
    expanded: expanded.value,
  };
  const natural = computeOrgLayout(props.team, members.value, options);
  const { width, height } = sceneSize.value;
  const hScale = (height - 42) / natural.bounds.height;
  const wScale = (width - 18) / natural.bounds.width;
  if (options.mode === 'tree' && width > 0 && width < 690 && height > width) {
    const vertical = computeOrgLayout(props.team, members.value, { ...options, vertical: true });
    const fit = Math.min(
      (height - 42) / vertical.bounds.height,
      (width - 18) / vertical.bounds.width,
    );
    if (fit > Math.min(hScale, wScale) * 1.12) return vertical;
  }
  if (height > 42 && hScale < Math.min(wScale, 0.8))
    return computeOrgLayout(props.team, members.value, { ...options, dense: true });
  return natural;
});
const visibleEdges = computed(() =>
  props.team.edges.filter(
    (e) => layout.value.anchorOf.has(e.fromId) && layout.value.anchorOf.has(e.toId),
  ),
);
const edges = computed(() =>
  visibleEdges.value.filter((e) => (e.kind === 'waiting' ? showWaiting.value : showComm.value)),
);
const latest = computed(() =>
  visibleEdges.value.toSorted((a, b) => b.posts[0]!.createdAt.localeCompare(a.posts[0]!.createdAt)),
);
const focus = computed(() => {
  const id = active.value?.id;
  if (!id) return new Set<string>();
  const room = props.team.groups.find((g) => g.id === id);
  if (room) return new Set([room.id, ...room.memberIds]);
  const edge = props.team.edges.find((e) => e.id === id);
  if (edge) return new Set([edge.fromId, edge.toId]);
  return new Set<string>();
});
let observer: ResizeObserver;
onMounted(() => {
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      if (!width || !height) continue;
      if (entry.target === frame.value) {
        narrow.value = width < 885;
        if (!manual.value) view.value = width < 680 ? 'table' : 'tree';
      } else sceneSize.value = { width, height };
    }
  });
  observer.observe(frame.value!);
  observer.observe(scene.value!);
});
onBeforeUnmount(() => observer.disconnect());

function select(next?: Selection) {
  if (props.split && next && next.kind !== 'edge') {
    const channel = channelOf(next);
    if (channel) actions.chat(channel);
    return;
  }
  selection.value = next;
}
function reset() {
  root.value = 'all';
  harness.value = 'all';
  hours.value = '24';
  autoCluster.value = true;
  showComm.value = true;
  showWaiting.value = true;
  collapsed.value.clear();
  expanded.value.clear();
  select();
  filtersOpen.value = false;
  void nextTick(() => canvas.value?.fitToView());
}
function toggleBranch(id: string) {
  if (collapsed.value.has(id)) collapsed.value.delete(id);
  else collapsed.value.add(id);
  select();
  void nextTick(() => canvas.value?.fitToView());
}
function switchView(value: unknown) {
  if (value !== 'tree' && value !== 'islands' && value !== 'table') return;
  manual.value = true;
  view.value = value;
  select();
  void nextTick(() => canvas.value?.fitToView());
}
function expand(id: string) {
  expanded.value.add(id);
  void nextTick(() => canvas.value?.fitToView());
}
function locate(next: Selection) {
  historyOpen.value = false;
  filtersOpen.value = false;
  const edge = props.team.edges.find((e) => e.id === next.id);
  const group = props.team.groups.find((g) => g.id === next.id);
  const targets = edge ? [edge.fromId, edge.toId] : group ? group.memberIds : [next.id];
  const visible = new Set(members.value.map((a) => a.id));
  if (targets.some((id) => props.team.byId.has(id) && !visible.has(id))) {
    root.value = 'all';
    harness.value = 'all';
  }
  if (edge?.kind === 'waiting') showWaiting.value = true;
  else if (edge) showComm.value = true;
  for (const id of targets)
    for (const a of ancestors(id, props.team.byId)) {
      collapsed.value.delete(a.id);
      expanded.value.add(clusterId(a.createdBy));
    }
  select(next);
  void nextTick(() => {
    if (view.value === 'table') {
      const row = frame.value?.querySelector<HTMLElement>(
        `[data-member-id="${CSS.escape(edge?.fromId ?? next.id)}"]`,
      );
      row?.scrollIntoView({ block: 'nearest' });
    } else requestAnimationFrame(() => canvas.value?.reveal(edge?.fromId ?? next.id));
  });
}
function updateFilters() {
  select();
  void nextTick(() => canvas.value?.fitToView());
}
watch([rootOptions, harnessOptions], ([r, h]) => {
  if (!r.some((o) => o.value === root.value)) root.value = 'all';
  if (!h.some((o) => o.value === harness.value)) harness.value = 'all';
});
watch([selection, edges, layout], () => {
  const target = selection.value;
  if (!target) return;
  if (
    target.kind === 'edge'
      ? !edges.value.some((e) => e.id === target.id)
      : !layout.value.anchorOf.has(target.id)
  )
    select();
});
watch(
  () => props.visible,
  (visible) => {
    if (!visible) {
      historyOpen.value = false;
      filtersOpen.value = false;
    }
  },
);
function excerpt(edge: Exchange) {
  const m = edge.posts[0]!;
  return edge.kind === 'waiting' ? m.sourceMeta?.waitingFor?.reason : summaryOf(m);
}
defineExpose({ locate, close: () => select(), selectedChannel: () => channelOf(selection.value) });
</script>
<template>
  <div
    ref="frame"
    class="org-workspace relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-surface"
  >
    <div class="map-pane flex min-h-0 min-w-0 flex-1 flex-col">
      <header class="map-bar flex flex-wrap items-center gap-2.5 border-b border-line px-5 py-2.5">
        <ToggleGroupRoot
          type="single"
          :model-value="view"
          aria-label="组织视图"
          class="modes inline-flex shrink-0 items-center rounded-xl bg-sidebar p-[3px]"
          @update:model-value="switchView"
        >
          <ToggleGroupItem v-for="item in modes" :key="item.id" :value="item.id" as-child>
            <Button
              variant="ghost"
              size="sm"
              :data-testid="item.id + '-view'"
              class="h-7.5 rounded-lg px-3 text-xs text-ink-3 data-[state=on]:bg-surface data-[state=on]:font-semibold data-[state=on]:text-primary-ink data-[state=on]:shadow-1 dark:data-[state=on]:bg-surface"
            >
              <component :is="item.icon" class="size-3.5" />{{ item.label }}
            </Button>
          </ToggleGroupItem>
        </ToggleGroupRoot>
        <div class="org-search"><OrgSearch :team="team" @select="locate" /></div>
        <Popover v-model:open="filtersOpen">
          <PopoverTrigger as-child>
            <Button
              variant="outline"
              size="sm"
              class="filter h-8.5 text-xs font-medium text-ink-2 shadow-none data-[state=open]:border-primary"
              title="筛选组织"
              aria-label="筛选组织"
            >
              <SlidersHorizontal class="size-3.5" /><span>筛选</span
              ><b v-if="filterCount" class="text-primary-ink">{{ filterCount }}</b>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label="组织筛选" class="grid gap-4">
            <header class="flex items-center justify-between">
              <h3 class="font-semibold">筛选组织</h3>
              <Button variant="ghost" size="xs" class="text-ink-3" @click="reset"
                ><RotateCcw />重置</Button
              >
            </header>
            <div class="grid gap-2">
              <Label for="org-root">组织分支</Label>
              <Select
                id="org-root"
                v-model="root"
                aria-label="按分支筛选"
                :options="rootOptions"
                @update:model-value="updateFilters"
              />
            </div>
            <div class="grid gap-2">
              <Label for="org-runtime">Harness</Label>
              <Select
                id="org-runtime"
                v-model="harness"
                aria-label="按 Harness 筛选"
                :options="harnessOptions"
                @update:model-value="updateFilters"
              />
            </div>
            <div class="grid gap-2">
              <Label for="org-hours">交流时段</Label>
              <Select id="org-hours" v-model="hours" aria-label="交流时段" :options="periods" />
            </div>
            <Label
              v-if="view === 'tree'"
              for="org-cluster"
              class="justify-between border-t border-line pt-3"
              >合并并行成员<Switch
                id="org-cluster"
                v-model="autoCluster"
                @update:model-value="expanded.clear()"
            /></Label>
          </PopoverContent>
        </Popover>
        <div v-if="view !== 'table'" class="toggles ml-auto flex gap-2">
          <Button
            size="sm"
            variant="ghost"
            :aria-pressed="showComm"
            class="h-8 text-xs text-ink-3 aria-pressed:bg-primary-soft aria-pressed:text-primary-ink"
            @click="showComm = !showComm"
          >
            <Waypoints class="size-3.5" />交流</Button
          >
          <Button
            size="sm"
            variant="ghost"
            :aria-pressed="showWaiting"
            class="h-8 text-xs text-ink-3 aria-pressed:bg-attention-soft aria-pressed:text-attention-ink"
            @click="showWaiting = !showWaiting"
          >
            <Clock3 class="size-3.5" />等待</Button
          >
        </div>
      </header>
      <div ref="scene" class="scene relative min-h-0 min-w-0 flex-1">
        <div
          v-if="!members.length"
          class="flex h-full flex-col items-center justify-center gap-3 text-ink-3"
        >
          <p>当前筛选条件下没有成员</p>
          <Button variant="outline" size="sm" @click="reset">查看全部成员</Button>
        </div>
        <OrgCanvas
          v-else-if="view !== 'table'"
          ref="canvas"
          :team="team"
          :layout="layout"
          :edges="edges"
          :selection="active"
          :show-comm="showComm"
          :show-waiting="showWaiting"
          :highlighted="focus"
          @select="select"
          @toggle-branch="toggleBranch"
          @expand-cluster="expand"
        />
        <OrgOutline
          v-else
          :members="members"
          :groups="layout.groups.map((g) => g.group)"
          :collapsed="collapsed"
          :selection="active"
          @select="select"
          @toggle="toggleBranch"
        />
      </div>
      <footer class="flex h-12 shrink-0 items-center gap-2 border-t border-line px-3">
        <Popover v-model:open="historyOpen">
          <PopoverTrigger as-child>
            <Button
              variant="ghost"
              size="sm"
              class="min-w-0 flex-1 justify-start gap-2 text-xs"
              aria-label="查看交流记录"
            >
              <History class="size-3.5 text-primary" /><b class="shrink-0 font-semibold"
                >交流记录</b
              >
              <span class="min-w-0 truncate text-ink-2">{{
                latest[0]
                  ? edgeLabel(team, latest[0]) + ' · ' + excerpt(latest[0])
                  : updating
                    ? '正在更新…'
                    : '所选时段暂无成员交流'
              }}</span
              ><ChevronUp class="ml-auto size-3.5 text-ink-3" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            class="max-h-[min(60dvh,26rem)] w-[30rem] p-2"
            aria-label="近期交流与等待"
          >
            <h3 class="px-3 py-2 font-semibold">
              近期交流与等待
              <span class="ml-1 text-xs font-normal text-ink-3">{{
                truncated ? '最近 300 条消息' : ''
              }}</span>
            </h3>
            <p v-if="!latest.length" class="px-3 py-4 text-xs text-ink-3">
              成员私聊、群内发言和明确的等待关系会出现在这里。
            </p>
            <Button
              v-for="e in latest"
              :key="e.id"
              variant="ghost"
              class="h-auto w-full flex-col items-stretch gap-1.5 py-2.5 text-left text-xs font-normal"
              @click="locate({ kind: 'edge', id: e.id })"
            >
              <span class="flex items-center gap-2"
                ><span
                  class="truncate font-medium"
                  :class="e.kind === 'waiting' ? 'text-attention-ink' : 'text-primary-ink'"
                  >{{ edgeLabel(team, e) }}</span
                ><time class="ml-auto shrink-0 text-ink-3">{{
                  formatTime(e.posts[0]!.createdAt)
                }}</time></span
              >
              <span class="truncate text-ink-2">{{ excerpt(e) }}</span>
            </Button>
          </PopoverContent>
        </Popover>
        <span v-if="truncated" class="limit-label text-xs text-ink-3">最近 300 条</span>
        <Select
          v-model="hours"
          aria-label="选择交流时段"
          class="h-8 w-34 shrink-0 border-line px-2.5 text-xs shadow-none"
          :options="periods"
        />
      </footer>
    </div>
    <OrgInspector
      v-if="inline && selection && visible"
      :selection="selection"
      :team="team"
      class="w-[clamp(315px,25vw,375px)] shrink-0 border-l border-line"
      @locate="locate"
      @close="select()"
    />
    <Dialog
      v-else-if="!inline && selection && visible"
      :open="true"
      @update:open="
        (v) => {
          if (!v) select();
        }
      "
    >
      <DialogContent class="flex max-h-[86dvh] flex-col gap-0 overflow-hidden p-0">
        <DialogTitle class="border-b border-line px-5 py-4 text-sm">{{
          selection.kind === 'agent'
            ? '成员信息'
            : selection.kind === 'group'
              ? '群聊信息'
              : '交流与等待'
        }}</DialogTitle>
        <DialogDescription class="sr-only">查看关系和对话</DialogDescription>
        <OrgInspector
          modal
          :team="team"
          :selection="selection"
          @locate="locate"
          @close="select()"
        />
      </DialogContent>
    </Dialog>
  </div>
</template>
<style scoped>
.map-pane {
  container: map / inline-size;
}
.org-search {
  width: clamp(170px, 20cqw, 250px);
}
@container map (max-width: 865px) {
  .map-bar {
    padding-inline: 12px;
    gap: 7px;
  }
  .org-search {
    flex: 1;
    min-width: 108px;
  }
  .modes button,
  .filter,
  .toggles button {
    padding-inline: 7px;
  }
  .filter span {
    display: none;
  }
}
@container map (max-width: 680px) {
  .map-bar {
    padding: 7px 10px;
    gap: 6px;
  }
  .modes {
    order: 0;
    flex: 1;
  }
  .modes button {
    flex: 1;
  }
  .org-search {
    order: 2;
    flex: 1 1 38%;
    min-width: 90px;
  }
  .modes {
    min-width: calc(100% - 48px);
  }
  .filter {
    order: 1;
  }
  .toggles {
    order: 3;
    gap: 3px;
  }
  .filter {
    width: 35px;
  }
  .limit-label {
    display: none;
  }
  footer {
    height: 42px;
    padding-inline: 6px;
  }
}
@container map (max-width: 376px) {
  .modes svg,
  .toggles svg {
    display: none;
  }
  .modes button {
    padding-inline: 4px;
  }
}
</style>
