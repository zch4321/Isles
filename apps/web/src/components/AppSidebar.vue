<script setup lang="ts">
import type { Channel } from '@isles/contracts';
import { useQueryClient } from '@tanstack/vue-query';
import {
  CircleAlert,
  Clock3,
  FolderOpen,
  Inbox,
  Network,
  MessagesSquare,
  Link2,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from '@lucide/vue';
import { computed, ref } from 'vue';
import {
  invalidateAll,
  useAgents,
  useChannels,
  useDirectory,
  usePending,
  usePlatformName,
} from '@/api/queries';
import ChannelListItem from './ChannelListItem.vue';
import ConnectionStatus from './ConnectionStatus.vue';
import IslesMark from './IslesMark.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import {
  byActivity,
  byCreation,
  directAgent,
  isAgentDirect,
  isIslesDirect,
  isIslesGroup,
  isSelfChannel,
} from '@/lib/channels';

defineProps<{ selectedId: string; home: boolean; noticeCount: number }>();
defineEmits<{
  home: [];
  ask: [];
  select: [id: string];
  create: [kind: 'agent' | 'group'];
  bulkDelete: [kind: 'agent' | 'group'];
  workspaces: [];
  pending: [];
  identities: [];
  timers: [];
}>();

const queryClient = useQueryClient();
const agents = useAgents();
const channels = useChannels();
const directory = useDirectory();
const platformName = usePlatformName();
const pending = usePending();
const pendingCount = computed(() => pending.data.value?.items.length ?? 0);

const search = ref('');
const platformFilter = ref('');
const agentFilter = ref('');
const platformIds = computed(() => [
  'isles',
  ...new Set(
    channels.data.value?.channels.flatMap(({ platform }) =>
      platform === 'isles' ? [] : [platform],
    ),
  ),
]);
const filtering = computed(() =>
  Boolean(search.value.trim() || platformFilter.value || agentFilter.value),
);
function matches(channel: Channel, query: string) {
  if (platformFilter.value && channel.platform !== platformFilter.value) return false;
  if (
    agentFilter.value &&
    channel.agentId !== agentFilter.value &&
    !channel.members.some(({ participant }) => participant.id === agentFilter.value)
  )
    return false;
  if (!query) return true;
  const people = channel.members.map(({ participant }) => {
    const model = directory.value.get(participant.id)?.model;
    return model ? `${participant.displayName} ${model}` : participant.displayName;
  });
  return [channel.name, platformName(channel.platform), ...people]
    .join(' ')
    .toLowerCase()
    .includes(query);
}
const tree = computed(() => {
  const all = (channels.data.value?.channels ?? []).toSorted(byActivity);
  return byCreation(
    all.filter(
      (channel) =>
        isIslesDirect(channel) &&
        !channel.deletedAt &&
        directAgent(channel, directory.value)?.lifecycle !== 'deleted',
    ),
    directory.value,
  );
});
const sections = computed(() => {
  const query = search.value.trim().toLowerCase();
  // Personal channels open from Agent details.
  const all = (channels.data.value?.channels ?? [])
    .filter((channel) => !isSelfChannel(channel))
    .toSorted(byActivity);
  const deleted = (channel: Channel) =>
    channel.deletedAt !== null || directAgent(channel, directory.value)?.lifecycle === 'deleted';
  const active = all.filter((channel) => !deleted(channel));
  const groups = active.filter(isIslesGroup);
  const directs = active.filter(isIslesDirect);
  const agentChats = active.filter(isAgentDirect);
  const external = active.filter((channel) => channel.platform !== 'isles');
  const history = all.filter(deleted);
  return [
    {
      id: 'groups',
      title: '群聊',
      total: groups.length,
      items: groups.filter((channel) => matches(channel, query)),
      create: { label: '新建群聊', kind: 'group' as const },
      empty: '把多个 Agent 拉进群，一起讨论。',
    },
    {
      id: 'agents',
      title: 'Agents',
      total: directs.length,
      // Searching and filtering show a flat result list.
      items: (filtering.value ? directs : tree.value.ordered).filter((channel) =>
        matches(channel, query),
      ),
      create: { label: '新建 Agent', kind: 'agent' as const },
      empty: '新建一个 Agent，开始私聊。',
    },
    ...(agentChats.length
      ? [
          {
            id: 'agent-chats',
            title: 'Agent 私聊',
            total: agentChats.length,
            items: agentChats.filter((channel) => matches(channel, query)),
            create: undefined,
            empty: '',
          },
        ]
      : []),
    ...(external.length
      ? [
          {
            id: 'external',
            title: '外部频道',
            total: external.length,
            items: external.filter((channel) => matches(channel, query)),
            create: undefined,
            empty: '',
          },
        ]
      : []),
    ...(history.length
      ? [
          {
            id: 'history',
            title: '历史对话',
            total: history.length,
            items: history.filter((channel) => matches(channel, query)),
            create: undefined,
            empty: '',
          },
        ]
      : []),
  ];
});
const loading = computed(() => agents.isPending.value || channels.isPending.value);
const error = computed(() => agents.error.value ?? channels.error.value);
const nothingFound = computed(
  () => filtering.value && sections.value.every((s) => !s.items.length),
);

function clearFilters() {
  search.value = '';
  platformFilter.value = '';
  agentFilter.value = '';
}

const refreshing = ref(false);
async function refresh() {
  refreshing.value = true;
  try {
    await invalidateAll(queryClient);
  } finally {
    refreshing.value = false;
  }
}
</script>

<template>
  <aside
    class="flex h-full flex-col border-r border-line bg-sidebar text-ink [--avatar-ring:var(--sidebar)]"
  >
    <header class="flex h-16 shrink-0 items-center gap-3 pr-3 pl-5 lg:h-20">
      <IslesMark class="size-8 shrink-0 text-primary" />
      <div class="min-w-0">
        <span class="block text-xl font-semibold tracking-tight">Isles</span>
        <span class="mt-0.5 block text-[11px] text-ink-3">让独立的 AI 一起工作</span>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        class="ml-auto text-ink-3 hover:bg-surface-hover hover:text-ink dark:hover:bg-surface-hover"
        aria-label="刷新聊天列表"
        title="刷新"
        :disabled="refreshing"
        @click="refresh"
      >
        <RefreshCw :class="refreshing && 'animate-spin'" />
      </Button>
    </header>

    <div class="space-y-1 px-3 pb-4">
      <button class="side-action" :aria-current="home ? 'page' : undefined" @click="$emit('home')">
        <Network />协作全景<span v-if="noticeCount" class="side-count">{{ noticeCount }}</span>
      </button>
      <button class="side-action" @click="$emit('ask')"><MessagesSquare />分别私聊</button>
    </div>
    <div class="space-y-2 px-4 pb-4">
      <div class="relative">
        <Search
          class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-ink-3"
          aria-hidden="true"
        />
        <Input
          v-model="search"
          aria-label="搜索聊天"
          placeholder="搜索群聊、Agent 或模型"
          autocomplete="off"
          class="h-9 rounded-lg border-line bg-surface pr-8 pl-8 text-[13px] shadow-none placeholder:text-ink-3 md:text-[13px] dark:bg-surface"
        />
        <button
          v-if="search"
          type="button"
          class="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-sm text-ink-3 hover:bg-surface-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          aria-label="清除搜索"
          @click="search = ''"
        >
          <X class="size-3.5" />
        </button>
      </div>
      <div class="flex gap-2">
        <NativeSelect
          v-if="platformIds.length > 1 || platformFilter"
          v-model="platformFilter"
          aria-label="按平台筛选"
          class="min-w-0 flex-1 [&_select]:h-8 [&_select]:bg-surface [&_select]:text-xs"
        >
          <option value="">全部平台</option>
          <option v-for="id in platformIds" :key="id" :value="id">{{ platformName(id) }}</option>
        </NativeSelect>
        <NativeSelect
          v-if="agents.data.value?.agents.length || agentFilter"
          v-model="agentFilter"
          aria-label="按 Agent 筛选"
          class="min-w-0 flex-1 [&_select]:h-8 [&_select]:bg-surface [&_select]:text-xs"
        >
          <option value="">全部 Agent</option>
          <option v-for="agent in agents.data.value?.agents" :key="agent.id" :value="agent.id">
            {{ agent.name }}
          </option>
        </NativeSelect>
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto px-2.5 pb-5">
      <div
        v-if="error"
        role="alert"
        class="mx-1.5 mb-3 flex gap-2 rounded-lg border border-st-error/20 bg-st-error-soft p-3 text-xs text-st-error"
      >
        <CircleAlert class="size-4 shrink-0" />{{ error.message }}
      </div>
      <div v-if="loading" class="flex items-center justify-center gap-2 py-10 text-xs text-ink-3">
        <LoaderCircle class="size-4 animate-spin" />正在载入…
      </div>
      <div v-else-if="nothingFound" class="px-4 py-10 text-center">
        <h3 class="text-[13px] font-medium">当前筛选结果为空</h3>
        <Button variant="ghost" size="sm" class="mt-1" @click="clearFilters">清除筛选</Button>
      </div>
      <template v-else>
        <section
          v-for="section in sections"
          v-show="!filtering || section.items.length"
          :key="section.id"
          class="mb-5 last:mb-0"
        >
          <div class="mb-1.5 flex h-6 items-center gap-2 pr-1.5 pl-3 text-[11px] text-ink-3">
            <h2 class="font-semibold tracking-wide">{{ section.title }}</h2>
            <span class="tabular-nums">{{ section.total }}</span>
            <Button
              v-if="section.create"
              variant="ghost"
              size="icon-xs"
              class="ml-auto text-ink-3 hover:bg-surface-hover hover:text-destructive dark:hover:bg-surface-hover"
              :aria-label="section.create.kind === 'group' ? '批量删除群聊' : '批量删除 Agents'"
              :title="section.create.kind === 'group' ? '批量删除群聊' : '批量删除 Agents'"
              :disabled="!section.total"
              @click="$emit('bulkDelete', section.create.kind)"
            >
              <Trash2 />
            </Button>
            <Button
              v-if="section.create"
              variant="ghost"
              size="icon-xs"
              class="text-ink-3 hover:bg-surface-hover hover:text-primary-ink dark:hover:bg-surface-hover"
              :aria-label="section.create.label"
              :title="section.create.label"
              @click="$emit('create', section.create.kind)"
            >
              <Plus />
            </Button>
          </div>
          <nav :aria-label="section.title" class="space-y-1">
            <ChannelListItem
              v-for="channel in section.items"
              :key="channel.id"
              :channel="channel"
              :platform-name="platformName(channel.platform)"
              :directory="directory"
              :selected="channel.id === selectedId"
              :depth="filtering ? 0 : (tree.depths.get(channel.id) ?? 0)"
              @click="$emit('select', channel.id)"
            />
          </nav>
          <p v-if="!section.total" class="px-3 py-2 text-xs leading-relaxed text-ink-3">
            {{ section.empty }}
          </p>
        </section>
      </template>
    </div>

    <footer
      class="flex shrink-0 flex-col items-start gap-2 border-t border-line px-4 py-3 text-ink-3"
    >
      <div class="flex w-full items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          class="min-w-0 flex-1 justify-start"
          aria-label="待处理"
          :aria-describedby="pendingCount ? 'pending-count' : undefined"
          @click="$emit('pending')"
        >
          <Inbox />待处理
          <span
            v-if="pendingCount"
            id="pending-count"
            class="ml-auto rounded-full bg-attention-soft px-2 text-xs font-semibold text-attention-ink tabular-nums"
            >{{ pendingCount }}</span
          >
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="关联外部账号"
          title="关联外部账号"
          @click="$emit('identities')"
        >
          <Link2 />
        </Button>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="w-full justify-start"
        @click="$emit('timers')"
      >
        <Clock3 />定时与事件
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="w-full justify-start"
        @click="$emit('workspaces')"
      >
        <FolderOpen />共享工作目录
      </Button>
      <ConnectionStatus />
    </footer>
  </aside>
</template>
