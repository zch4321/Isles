<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import type { Activity, Agent, Channel, MessageRef, UserQuestion } from '@isles/contracts';
import {
  ChevronDown,
  ChevronUp,
  Clock3,
  Crosshair,
  Expand,
  ListTree,
  MessageCircle,
  MessagesSquare,
  Minus,
  Network,
  Plus,
  Search,
  UsersRound,
  X,
} from '@lucide/vue';
import {
  layoutTeam,
  conversations,
  cardHeight,
  cardWidth,
  stepX,
  stepY,
  type Exchange,
  type Point,
} from '@/lib/collaboration';
import { agentStatusLabels, agentStatusTone, formatTime } from '@/lib/format';
import { isIslesGroup } from '@/lib/channels';
import AgentGlyph from './AgentGlyph.vue';

const props = defineProps<{
  agents: Agent[];
  channels: Channel[];
  activity: Activity[];
  waits: Activity[];
  questions: UserQuestion[];
  important: Activity[];
  truncated: boolean;
}>();
const emit = defineEmits<{
  chat: [id: string];
  message: [ref: MessageRef];
  agent: [id: string];
  question: [id: string];
  notice: [id: string];
}>();
const hours = defineModel<number>('hours', { required: true });
const folded = ref(new Set<string>());
const focus = ref('');
const search = ref('');
const showActivity = ref(false);
const showWaits = ref(true);
const enlarged = ref(false);
const openLink = ref('');
const room = ref('');
const zoom = ref(1);
const viewport = ref<HTMLDivElement>();
const size = ref({ x: 0, y: 0 });
const pan = ref<Point>({ x: 0, y: 0 });
const agents = computed(() => new Map(props.agents.map((a) => [a.id, a])));
const channels = computed(() => new Map(props.channels.map((c) => [c.id, c])));
const current = computed(() => agents.value.get(focus.value));
const groups = computed(() => props.channels.filter((c) => isIslesGroup(c) && !c.deletedAt));
const team = computed(() => layoutTeam(props.agents, folded.value));
const nodes = computed(() => new Map(team.value.nodes.map((n) => [n.agent.id, n])));
const links = computed(() => conversations(props.activity, props.waits, props.channels));
const selectedLink = computed(() => links.value.find((link) => link.id === openLink.value));
const highlight = computed(
  () => new Set(channels.value.get(room.value)?.members.map((m) => m.participant.id)),
);
const visibleLinks = computed(() =>
  links.value.filter((l) => {
    if (!nodes.value.has(l.from)) return false;
    if (l.kind === 'wait')
      return (
        showWaits.value &&
        nodes.value.has(l.to) &&
        (!room.value || highlight.value.has(l.from) || highlight.value.has(l.to))
      );
    if (!showActivity.value) return false;
    if (room.value) return l.to === room.value;
    if (focus.value && l.from !== focus.value && l.to !== focus.value) return false;
    return l.kind === 'group' || nodes.value.has(l.to);
  }),
);
const rooms = computed(() => {
  const ids = new Set(visibleLinks.value.filter((l) => l.kind === 'group').map((l) => l.to));
  if (room.value) ids.add(room.value);
  return groups.value
    .filter((g) => ids.has(g.id))
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
});
const width = computed(() => Math.max(team.value.width, rooms.value.length * stepX));
const height = computed(() => team.value.height + (rooms.value.length ? 126 : 0));
const groupPoints = computed(
  () =>
    new Map(
      rooms.value.map((g, i) => [
        g.id,
        {
          x: (team.value.width - rooms.value.length * stepX) / 2 + stepX * (i + 0.5),
          y: height.value - 22,
        },
      ]),
    ),
);
const fit = computed(() =>
  Math.min(
    1,
    Math.max(
      0.33,
      Math.min(
        (size.value.x - 40) / Math.max(1, width.value),
        (size.value.y - 64) / Math.max(1, height.value),
      ),
    ),
  ),
);
const asList = ref<boolean>();
const outline = computed(() => asList.value ?? (size.value.x < 600 || fit.value < 0.53));
const scale = computed(() => fit.value * zoom.value);
const translate = computed(() => ({
  x: (size.value.x - team.value.width * scale.value) / 2 + pan.value.x,
  y: (size.value.y - height.value * scale.value) / 2 + pan.value.y - 4,
}));
const transform = computed(
  () => `translate(${translate.value.x}px,${translate.value.y}px) scale(${scale.value})`,
);
const shapeStyle = (point: Point) => ({ left: point.x + 'px', top: point.y + 'px' });
const names = (id: string) =>
  agents.value.get(id)?.name ?? channels.value.get(id)?.name ?? '已删除成员';
const connection = (child: Point, parent: Point) => {
  const y1 = parent.y + cardHeight / 2,
    y2 = child.y - cardHeight / 2,
    mid = (y1 + y2) / 2;
  const d = Math.sign(child.x - parent.x);
  if (!d) return `M${parent.x},${y1}V${y2}`;
  const r = Math.min(14, Math.abs(parent.x - child.x) / 2);
  return `M${parent.x},${y1}V${mid - r}q0,${r} ${d * r},${r}H${child.x - d * r}q${d * r},0 ${d * r},${r}V${y2}`;
};
const branches = computed(() =>
  team.value.nodes.flatMap((child) => {
    const parent = nodes.value.get(child.agent.createdBy);
    return parent ? [connection(child, parent)] : [];
  }),
);
// Route lateral conversations in the gap between levels, keeping the cards fixed.
const edges = computed(() =>
  visibleLinks.value.flatMap((link) => {
    const a = nodes.value.get(link.from),
      b = nodes.value.get(link.to) ?? groupPoints.value.get(link.to);
    if (!a || !b) return [];
    const direction = b.x >= a.x ? 1 : -1;
    const offset = link.kind === 'wait' ? 22 : -18;
    const x1 = a.x + offset,
      x2 = b.x - offset;
    const down = a.y <= b.y ? 1 : -1;
    const y1 = a.y + down * (cardHeight / 2);
    const y2 = b.y - (link.kind === 'group' ? 24 : cardHeight / 2 + 2) * down;
    let d: string;
    let x = (x1 + x2) / 2,
      y = (y1 + y2) / 2;
    if (a.y === b.y) {
      const sign = direction;
      const start = a.y + (sign * cardHeight) / 2;
      y = start + sign * (link.kind === 'wait' ? 43 : 23);
      d = `M${x1},${start}V${y - sign * 13}q0,${sign * 13} ${direction * 13},${sign * 13}H${x2 - direction * 13}q${direction * 13},0 ${direction * 13},${-sign * 13}V${start + sign * 3}`;
    } else if (Math.abs(y2 - y1) > 150) {
      const middle = team.value.nodes.filter(
        (n) => n.y > Math.min(a.y, b.y) && n.y < Math.max(a.y, b.y),
      );
      const gap = cardWidth / 2 + 14;
      const free = (at: number) => middle.every((n) => Math.abs(n.x - at) >= gap);
      const options = [x, ...middle.flatMap((n) => [n.x - gap, n.x + gap])].filter(free);
      const lane = options.sort((l, r) => Math.abs(x - l) - Math.abs(x - r))[0] ?? x;
      y = y1 + down * 22;
      const end = y2 - down * 24;
      x = (x1 + lane) / 2;
      d = `M${x1},${y1} Q${x1},${y} ${x},${y} T${lane},${y + down * 22} V${end - down * 20} Q${lane},${end} ${(lane + x2) / 2},${end} T${x2},${y2}`;
    } else {
      const gap = (y2 - y1) / 2;
      d = `M${x1},${y1} C${x1},${y1 + gap * 1.55} ${x2},${y2 - gap * 1.55} ${x2},${y2}`;
    }
    return [{ link, d, x, y }];
  }),
);
const results = computed(() => {
  const q = search.value.trim().toLowerCase();
  return q
    ? props.agents
        .filter((a) => [a.name, a.role, a.model].join(' ').toLowerCase().includes(q))
        .slice(0, 8)
    : [];
});
function reset() {
  zoom.value = 1;
  pan.value = { x: 0, y: 0 };
}
function clear() {
  focus.value = '';
  openLink.value = '';
  search.value = '';
}
function home() {
  clear();
  room.value = '';
  reset();
}
function selectAgent(id: string) {
  clear();
  room.value = '';
  let a = agents.value.get(id);
  while (a && agents.value.has(a.createdBy)) {
    folded.value.delete(a.createdBy);
    a = agents.value.get(a.createdBy);
  }
  focus.value = id;
  const n = nodes.value.get(id);
  if (n) {
    const x = n.x * scale.value + translate.value.x,
      y = n.y * scale.value + translate.value.y;
    if (x < 104 || x > size.value.x - 344 || y < 50 || y > size.value.y - 70)
      pan.value = {
        x: (team.value.width / 2 - n.x) * scale.value - (size.value.x > 640 ? 125 : 0),
        y: (height.value / 2 - n.y) * scale.value - (size.value.x <= 640 ? 64 : 0),
      };
  }
}
defineExpose({ selectAgent });
function selectGroup() {
  clear();
  reset();
  if (room.value) {
    folded.value.clear();
    showActivity.value = true;
  }
}
function fold(id: string) {
  if (folded.value.has(id)) folded.value.delete(id);
  else folded.value.add(id);
  clear();
  reset();
}
function changeZoom(factor: number) {
  const previous = zoom.value;
  zoom.value = Math.max(0.42, Math.min(2.5, previous * factor));
  pan.value = {
    x: (pan.value.x * zoom.value) / previous,
    y: (pan.value.y * zoom.value) / previous,
  };
}
let drag: { x: number; y: number; pointer: number } | undefined;
function down(e: PointerEvent) {
  if (outline.value || e.button !== 0 || (e.target as Element).closest('button,input,select,aside'))
    return;
  drag = { x: e.clientX - pan.value.x, y: e.clientY - pan.value.y, pointer: e.pointerId };
  viewport.value?.setPointerCapture(e.pointerId);
}
function move(e: PointerEvent) {
  if (drag?.pointer === e.pointerId) pan.value = { x: e.clientX - drag.x, y: e.clientY - drag.y };
}
function key(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    if (openLink.value || focus.value || search.value) clear();
    else enlarged.value = false;
  }
}
const relevant = computed(() =>
  links.value.filter((l) => l.from === focus.value || l.to === focus.value),
);
function inspect(link: Exchange) {
  openLink.value = link.id;
}
function count(ids: string[], kind: 'question' | 'important') {
  return kind === 'question'
    ? props.questions.filter((q) => ids.includes(q.agentId)).length
    : props.important.filter((m) => ids.includes(m.senderId)).length;
}
const cards = computed(() =>
  team.value.nodes.map((n) => {
    const ids = [n.agent.id, ...n.descendants.map((a) => a.id)];
    return {
      ...n,
      decisions: count(ids, 'question'),
      notes: count(ids, 'important'),
      busy: n.descendants.filter((d) => d.onlineStatus === 'busy').length,
    };
  }),
);
const rows = computed(() => {
  const tree = new Map<string, typeof cards.value>();
  for (const card of cards.value) {
    const parent = nodes.value.has(card.agent.createdBy) ? card.agent.createdBy : '';
    const children = tree.get(parent) ?? [];
    children.push(card);
    tree.set(parent, children);
  }
  const list: typeof cards.value = [];
  function visit(parent: string) {
    for (const child of tree.get(parent) ?? []) {
      list.push(child);
      visit(child.agent.id);
    }
  }
  visit('');
  return list;
});
watch(
  () => props.agents.map((a) => a.id),
  () => {
    if (!current.value) focus.value = '';
  },
);
let observer: ResizeObserver;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width)
      size.value = { x: entry.contentRect.width, y: entry.contentRect.height };
  });
  observer.observe(viewport.value!);
  window.addEventListener('keydown', key);
});
onBeforeUnmount(() => {
  observer.disconnect();
  window.removeEventListener('keydown', key);
});
</script>
<template>
  <section class="graph-panel" :class="{ enlarged }" aria-label="组织图">
    <header class="graph-bar">
      <div class="graph-layers">
        <button
          :aria-pressed="showActivity"
          @click="
            showActivity = !showActivity;
            room = '';
            openLink = '';
            reset();
          "
        >
          <MessagesSquare />交流
        </button>
        <button
          :aria-pressed="showWaits"
          class="wait-toggle"
          @click="
            showWaits = !showWaits;
            openLink = '';
          "
        >
          <Clock3 />等待 <span v-if="waits.length">{{ waits.length }}</span>
        </button>
      </div>
      <select v-if="showActivity" v-model.number="hours" aria-label="交流时段">
        <option :value="1">近 1 小时</option>
        <option :value="24">近 24 小时</option>
        <option :value="168">近 7 天</option>
      </select>
      <select v-if="groups.length" v-model="room" aria-label="聚焦群聊" @change="selectGroup">
        <option value="">全部群聊</option>
        <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
      </select>
      <label class="graph-search"
        ><Search /><input
          v-model="search"
          placeholder="定位成员"
          aria-label="定位成员"
          @keydown.enter="results[0] && selectAgent(results[0].id)"
      /></label>
      <button
        class="icon-action"
        :aria-label="outline ? '切换为组织图' : '切换为层级列表'"
        @click="
          asList = !outline;
          home();
        "
      >
        <Network v-if="outline" /><ListTree v-else />
      </button>
      <button
        class="icon-action"
        :aria-label="enlarged ? '退出全屏' : '全屏查看'"
        @click="
          enlarged = !enlarged;
          reset();
        "
      >
        <X v-if="enlarged" /><Expand v-else />
      </button>
    </header>
    <div v-if="search.trim()" class="map-results">
      <button v-for="a in results" :key="a.id" @click="selectAgent(a.id)">
        {{ a.name }} · {{ a.role || a.model }}
      </button>
      <span v-if="!results.length">没有匹配的成员</span>
    </div>
    <div
      ref="viewport"
      class="graph-canvas"
      :class="{ outlineMode: outline }"
      @pointerdown="down"
      @pointermove="move"
      @lostpointercapture="drag = undefined"
      @dblclick.self="home"
      @wheel.ctrl.prevent="changeZoom($event.deltaY > 0 ? 0.9 : 1.1)"
    >
      <div v-if="outline" class="tree-list">
        <div
          v-for="n in rows"
          :key="n.agent.id"
          :style="{
            marginLeft: Math.min(4, Math.round((n.y - cardHeight / 2) / stepY)) * 16 + 'px',
          }"
          :class="{
            nested: nodes.has(n.agent.createdBy),
            'opacity-60': room && !highlight.has(n.agent.id),
          }"
        >
          <button
            class="tree-person"
            :aria-label="'查看成员 ' + n.agent.name"
            @click="selectAgent(n.agent.id)"
          >
            <AgentGlyph :id="n.agent.id" /><strong>{{ n.agent.name }}</strong
            ><span>{{ n.agent.role || n.agent.model }}</span
            ><small>{{ agentStatusLabels[n.agent.onlineStatus] }}</small>
            <b v-if="n.decisions || n.notes">{{ n.decisions + n.notes }}</b>
          </button>
          <button
            v-if="n.childCount"
            class="icon-action"
            :aria-label="(folded.has(n.agent.id) ? '展开' : '折叠') + n.agent.name + '的下属'"
            @click="fold(n.agent.id)"
          >
            <ChevronDown v-if="folded.has(n.agent.id)" /><ChevronUp v-else />
          </button>
          <button
            v-for="link in visibleLinks.filter((l) => l.from === n.agent.id)"
            :key="link.id"
            class="list-link"
            :class="link.kind"
            @click="inspect(link)"
          >
            {{ link.kind === 'wait' ? '等待' : '发给' }} {{ names(link.to) }} ·
            {{
              link.kind === 'wait'
                ? link.posts[0]?.sourceMeta?.waitingFor?.reason
                : link.posts.length + ' 条'
            }}
          </button>
        </div>
      </div>
      <template v-else>
        <div class="graph-world" :style="{ transform }">
          <svg width="1" height="1" class="map-routes" aria-hidden="true">
            <defs>
              <marker
                v-for="kind in ['wait', 'chat', 'group']"
                :id="'arrow-' + kind"
                :key="kind"
                markerWidth="8"
                markerHeight="8"
                refX="6"
                refY="4"
                orient="auto"
              >
                <path
                  d="M0 0L7 4L0 8Z"
                  :fill="kind === 'wait' ? 'var(--attention)' : 'var(--primary)'"
                />
              </marker>
            </defs>
            <path v-for="(path, i) in branches" :key="i" :d="path" class="branch" />
            <path
              v-for="e in edges"
              :key="e.link.id"
              :d="e.d"
              class="route"
              :class="e.link.kind"
              :marker-end="'url(#arrow-' + e.link.kind + ')'"
            />
          </svg>
          <div
            v-for="n in cards"
            :key="n.agent.id"
            class="agent-node"
            :style="shapeStyle(n)"
            :class="{
              chosen: focus === n.agent.id || highlight.has(n.agent.id),
              muted: room && !highlight.has(n.agent.id),
            }"
          >
            <button
              class="node-body"
              :aria-label="'查看成员 ' + n.agent.name"
              @click="selectAgent(n.agent.id)"
            >
              <AgentGlyph :id="n.agent.id" />
              <span class="node-info"
                ><b>{{ n.agent.name }}</b
                ><small>{{ n.agent.role || n.agent.model }}</small></span
              >
              <span class="node-state"
                ><i :class="agentStatusTone[n.agent.onlineStatus]" />{{
                  agentStatusLabels[n.agent.onlineStatus]
                }}<span v-if="n.descendants.length">
                  · {{ n.descendants.length }} 位下属 · {{ n.busy }} 忙碌</span
                ><span v-else>{{ n.agent.harness }}</span></span
              >
            </button>
            <button
              v-if="n.decisions || n.notes"
              class="node-ping"
              :class="{ note: !n.decisions }"
              :aria-label="n.agent.name + ' 的提醒'"
              @click="
                n.descendants.length
                  ? fold(n.agent.id)
                  : n.decisions
                    ? emit('question', questions.find((q) => q.agentId === n.agent.id)!.id)
                    : emit('notice', n.agent.id)
              "
            >
              {{ n.decisions + n.notes }}
            </button>
            <button
              v-if="n.childCount"
              class="node-fold"
              :aria-label="(folded.has(n.agent.id) ? '展开' : '折叠') + n.agent.name + '的下属'"
              @click="fold(n.agent.id)"
            >
              <ChevronDown v-if="folded.has(n.agent.id)" /><ChevronUp v-else />
            </button>
          </div>
          <button
            v-for="g in rooms"
            :key="g.id"
            class="room-node"
            :style="shapeStyle(groupPoints.get(g.id)!)"
            @click="emit('chat', g.id)"
          >
            <UsersRound />{{ g.name }}
          </button>
          <button
            v-for="e in edges"
            :key="e.link.id"
            class="route-label"
            :class="e.link.kind"
            :style="shapeStyle(e)"
            :aria-label="
              names(e.link.from) +
              ' → ' +
              names(e.link.to) +
              ' ' +
              (e.link.kind === 'wait' ? '等待' : '交流')
            "
            @click="inspect(e.link)"
          >
            <template v-if="e.link.kind === 'wait'"
              ><Clock3 /><span>{{
                e.link.posts[0]?.sourceMeta?.waitingFor?.reason
              }}</span></template
            >
            <template v-else><MessageCircle />{{ e.link.posts.length }}</template>
          </button>
        </div>
        <span class="map-key"
          ><i />创建关系<span v-if="showActivity" class="on"
            >交流{{ truncated ? ' · 最近 300 条' : '' }}</span
          ></span
        >
        <div class="map-controls">
          <button aria-label="缩小" @click="changeZoom(0.8)"><Minus /></button>
          <button aria-label="重置缩放" @click="reset">{{ Math.round(scale * 100) }}%</button>
          <button aria-label="放大" @click="changeZoom(1.25)"><Plus /></button>
          <button aria-label="回到全景" @click="home"><Crosshair /></button>
        </div>
      </template>
    </div>
    <aside v-if="current || selectedLink" class="graph-inspect">
      <button class="icon-action close-card" aria-label="关闭成员信息" @click="clear"><X /></button>
      <template v-if="selectedLink">
        <h3>{{ names(selectedLink.from) }} → {{ names(selectedLink.to) }}</h3>
        <p>
          {{
            selectedLink.kind === 'wait'
              ? '明确等待'
              : selectedLink.posts.length + ' 条消息 · 最新在前'
          }}
        </p>
        <button
          v-for="m in selectedLink.posts"
          :key="m.channelId + m.seq"
          class="post-link"
          @click="emit('message', m)"
        >
          <small>{{ names(m.channelId) }} · {{ formatTime(m.createdAt) }} · #{{ m.seq }}</small
          >{{ m.body || '查看图片' }}
        </button>
        <button v-if="current" class="sub-action" @click="openLink = ''">返回成员</button>
      </template>
      <template v-else-if="current">
        <h3>{{ current.name }}</h3>
        <p>{{ current.role || current.harness }} · {{ current.model }}</p>
        <p>
          {{ agents.get(current.createdBy)?.name ?? '用户' }} 创建 ·
          {{ agentStatusLabels[current.onlineStatus] }}
        </p>
        <div class="action-row">
          <button class="primary-action" @click="emit('chat', current.channelId)">私聊</button>
          <button class="sub-action" @click="emit('agent', current.id)">执行详情</button>
        </div>
        <button
          v-for="q in questions.filter((q) => q.agentId === focus)"
          :key="q.id"
          class="post-link"
          @click="emit('question', q.id)"
        >
          待决定 · {{ q.questions[0]?.question }}
        </button>
        <div class="map-tags">
          <button
            v-for="g in groups.filter((g) => g.members.some((m) => m.participant.id === focus))"
            :key="g.id"
            @click="emit('chat', g.id)"
          >
            # {{ g.name }}
          </button>
        </div>
        <p>最近 {{ hours }} 小时的交流与当前等待</p>
        <button v-for="link in relevant" :key="link.id" class="post-link" @click="inspect(link)">
          <small
            >{{ names(link.from) }} → {{ names(link.to) }} ·
            {{ link.kind === 'wait' ? '等待' : link.posts.length + ' 条' }}</small
          >
          <span class="line-clamp-2">{{
            link.posts[0]?.sourceMeta?.waitingFor?.reason || link.posts[0]?.body || '查看图片'
          }}</span>
        </button>
        <p v-if="!relevant.length">暂无相关记录</p>
      </template>
    </aside>
  </section>
</template>
