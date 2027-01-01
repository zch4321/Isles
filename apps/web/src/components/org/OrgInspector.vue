<script setup lang="ts">
import { computed } from 'vue';
import {
  ArrowUpRight,
  Bell,
  Clock,
  MessagesSquare,
  MessageCircle,
  Network,
  PanelRightOpen,
  UserRoundCheck,
  Users,
  X,
} from '@lucide/vue';
import type { Activity } from '@isles/contracts';
import { messageKey } from '@isles/contracts';
import { useWorkspace } from '@/lib/collaboration';
import {
  ancestors,
  edgeLabel,
  nameOf,
  summaryOf,
  type Selection,
  type Team,
} from '@/lib/org-model';
import { useAgentDetail } from '@/api/queries';
import { formatDateTime, runStatusLabels, runDisplayStatus } from '@/lib/format';
import AgentGlyph from '../AgentGlyph.vue';
import StatusBadge from '../StatusBadge.vue';
import { Button } from '@/components/ui/button';

const props = defineProps<{ team: Team; selection: Selection; modal?: boolean }>();
const emit = defineEmits<{ close: []; locate: [selection: Selection] }>();
const actions = useWorkspace();
const member = computed(() => props.team.byId.get(props.selection.id));
const group = computed(() => props.team.groups.find((g) => g.id === props.selection.id));
const edge = computed(() => props.team.edges.find((e) => e.id === props.selection.id));
const detail = useAgentDetail(() => member.value?.id ?? null);
const chain = computed(() => ancestors(props.selection.id, props.team.byId).slice(0, -1));
const children = computed(() => props.team.members.filter((a) => a.createdBy === member.value?.id));
const rooms = computed(() =>
  props.team.groups.filter((g) => g.memberIds.includes(props.selection.id)),
);
const related = computed(() =>
  props.team.edges.filter((e) => e.fromId === props.selection.id || e.toId === props.selection.id),
);
const names = (m: Activity) =>
  m.mentions.map((id) => (id === 'admin' ? '你' : nameOf(props.team, id))).join('、');
const kind = computed(() =>
  member.value
    ? '成员信息'
    : group.value
      ? '群聊信息'
      : edge.value?.kind === 'waiting'
        ? '等待关系'
        : '交流记录',
);
const listButton =
  'h-auto w-full min-w-0 justify-start rounded-lg px-2 py-2 text-left text-xs font-normal whitespace-normal';
</script>
<template>
  <section class="flex min-h-0 flex-col bg-surface" data-testid="org-inspector" :aria-label="kind">
    <div
      v-if="!modal"
      class="flex h-14 shrink-0 items-center justify-between border-b border-line px-4"
    >
      <h2 class="font-semibold">{{ kind }}</h2>
      <Button variant="ghost" size="icon-sm" aria-label="关闭成员信息" @click="emit('close')"
        ><X
      /></Button>
    </div>
    <div
      :key="selection.id"
      class="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 pb-8 text-[13px]"
    >
      <template v-if="member">
        <div class="flex flex-wrap items-center gap-1 text-xs text-ink-3 wrap-anywhere">
          <Network class="mr-1 size-3.5" /><span>{{
            chain[0]?.createdBy === 'admin' || member.createdBy === 'admin' ? '你' : '创建者已移除'
          }}</span>
          <template v-for="a in chain" :key="a.id"
            ><span>/</span>
            <Button
              variant="link"
              size="xs"
              class="max-w-full truncate px-1"
              @click="emit('locate', { kind: 'agent', id: a.id })"
              >{{ a.name }}</Button
            >
          </template>
        </div>
        <div class="flex items-start gap-3">
          <AgentGlyph :id="member.id" class="size-11" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-base font-semibold wrap-anywhere">{{ member.name }}</h3>
              <StatusBadge :status="member.onlineStatus" />
            </div>
            <p v-if="member.role" class="mt-1 text-ink-2 wrap-anywhere">{{ member.role }}</p>
            <p class="mt-1 font-mono text-xs text-ink-3 wrap-anywhere">
              {{ member.harness }} · {{ member.model }} · {{ member.reasoningEffort }}
            </p>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" @click="actions.chat(member.channelId)"><MessageCircle />私聊</Button>
          <Button size="sm" variant="outline" @click="actions.details(member.channelId)"
            ><PanelRightOpen />执行与设置</Button
          >
        </div>
        <div v-if="member.decisions || member.notices" class="flex flex-wrap gap-2">
          <Button
            v-if="member.decisions"
            variant="ghost"
            size="sm"
            class="bg-attention-soft text-attention-ink"
            @click="actions.alerts('questions', member.id)"
            ><UserRoundCheck />等我决定 {{ member.decisions }}</Button
          >
          <Button
            v-if="member.notices"
            variant="ghost"
            size="sm"
            class="bg-primary-soft text-primary-ink"
            @click="actions.alerts('important', member.id)"
            ><Bell />重要告知 {{ member.notices }}</Button
          >
        </div>
        <div v-if="member.activeChannels.length">
          <h4 class="mb-1 font-medium">正在处理</h4>
          <Button
            v-for="channel in member.activeChannels"
            :key="channel.id"
            variant="ghost"
            :class="listButton"
            @click="actions.chat(channel.id)"
            ><MessagesSquare />{{ channel.name }}<ArrowUpRight class="ml-auto"
          /></Button>
        </div>
        <div v-if="children.length">
          <h4 class="mb-2 font-medium">直接创建 · {{ children.length }}</h4>
          <Button
            v-for="child in children"
            :key="child.id"
            variant="ghost"
            :class="listButton"
            @click="emit('locate', { kind: 'agent', id: child.id })"
          >
            <AgentGlyph :id="child.id" class="size-6" /><span class="min-w-0 flex-1 truncate">{{
              child.name
            }}</span
            ><StatusBadge :status="child.onlineStatus" />
          </Button>
        </div>
        <div v-if="rooms.length">
          <h4 class="mb-1 font-medium">参与群聊</h4>
          <Button
            v-for="room in rooms"
            :key="room.id"
            variant="ghost"
            :class="listButton"
            @click="emit('locate', { kind: 'group', id: room.id })"
            ><Users />{{ room.name
            }}<span class="ml-auto shrink-0 text-ink-3">{{ room.count }} 人</span></Button
          >
        </div>
      </template>
      <template v-else-if="group">
        <h3 class="flex items-center gap-2 text-base font-semibold wrap-anywhere">
          <Users class="size-5 shrink-0 text-primary" />{{ group.name }}
        </h3>
        <p v-if="group.paused" class="text-ink-3">群聊已暂停</p>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" @click="actions.chat(group.id)">打开群聊</Button>
          <Button
            v-if="group.memberIds.length >= 2"
            size="sm"
            variant="outline"
            @click="actions.ask('', group.memberIds)"
            >分别私聊</Button
          >
        </div>
        <div>
          <h4 class="mb-1 font-medium">群内 Agent · {{ group.memberIds.length }}</h4>
          <Button
            v-for="id in group.memberIds"
            :key="id"
            variant="ghost"
            :class="listButton"
            @click="emit('locate', { kind: 'agent', id })"
          >
            <AgentGlyph :id="id" class="size-6" /><span class="min-w-0 flex-1 truncate">{{
              nameOf(team, id)
            }}</span
            ><StatusBadge :status="team.byId.get(id)!.onlineStatus" />
          </Button>
        </div>
      </template>
      <template v-else-if="edge">
        <div class="flex flex-wrap items-center gap-1">
          <Button
            variant="link"
            size="sm"
            @click="emit('locate', { kind: 'agent', id: edge.fromId })"
            >{{ nameOf(team, edge.fromId) }}</Button
          >→
          <Button
            variant="link"
            size="sm"
            @click="
              emit('locate', { kind: edge.kind === 'group' ? 'group' : 'agent', id: edge.toId })
            "
            >{{ nameOf(team, edge.toId) }}</Button
          >
        </div>
        <div
          v-if="edge.kind === 'waiting'"
          class="rounded-xl bg-attention-soft p-3 text-attention-ink wrap-anywhere"
        >
          <Clock class="mr-1 inline size-4" />等候事项 ·
          {{ edge.posts[0]?.sourceMeta?.waitingFor?.reason }}
        </div>
        <p class="text-xs text-ink-3">共 {{ edge.posts.length }} 条 · 最新消息在前</p>
        <article
          v-for="m in edge.posts"
          :key="messageKey(m)"
          class="space-y-2 rounded-xl border border-line bg-surface-2 p-3"
        >
          <time class="text-xs text-ink-3">{{ formatDateTime(m.createdAt) }}</time>
          <p class="leading-relaxed whitespace-pre-line wrap-anywhere">{{ summaryOf(m) }}</p>
          <p v-if="m.mentions.length || m.replyTo" class="text-xs text-primary-ink">
            <span v-if="m.replyTo">回复 #{{ m.replyTo }} </span
            ><span v-if="m.mentions.length">提及 {{ names(m) }}</span>
          </p>
          <Button size="xs" variant="outline" @click="actions.message(m)"
            >查看原消息 #{{ m.seq }}<ArrowUpRight
          /></Button>
        </article>
      </template>
      <div v-if="related.length">
        <h4 class="mb-1 font-medium">交流与等待</h4>
        <Button
          v-for="link in related"
          :key="link.id"
          variant="ghost"
          :class="[listButton, link.kind === 'waiting' && 'text-attention-ink']"
          @click="emit('locate', { kind: 'edge', id: link.id })"
        >
          <span class="min-w-0 flex-1 wrap-anywhere">{{ edgeLabel(team, link) }}</span
          ><span class="shrink-0 text-ink-3">{{ link.posts.length }} 条</span>
        </Button>
      </div>
      <div v-if="member">
        <h4 class="mb-2 font-medium">最近执行</h4>
        <p v-if="detail.isPending.value" class="text-xs text-ink-3">正在加载…</p>
        <Button v-else-if="detail.error.value" size="xs" variant="outline" @click="detail.refetch()"
          >加载失败，重试</Button
        >
        <p v-else-if="!detail.data.value?.runs.length" class="text-xs text-ink-3">暂无执行记录</p>
        <Button
          v-for="r in detail.data.value?.runs.slice(0, 3)"
          :key="r.id"
          variant="ghost"
          :class="listButton"
          @click="actions.details(member.channelId, r.id)"
        >
          {{ runStatusLabels[runDisplayStatus(r)]
          }}<time class="ml-auto text-ink-3">{{ formatDateTime(r.createdAt) }}</time
          ><ArrowUpRight />
        </Button>
      </div>
    </div>
  </section>
</template>
