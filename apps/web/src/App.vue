<script setup lang="ts">
import { LoaderCircle } from '@lucide/vue';
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch,
  watchEffect,
} from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { fetchOverview } from '@/api/isles';
import { messageKey, type Activity } from '@isles/contracts';
import { openComparison, openReference, openRun } from '@/lib/collaboration';
import TeamOverview from './components/TeamOverview.vue';
import { useDraft } from './composables/useDraft';
import { useAgents, useChannels, useDirectory } from '@/api/queries';
import type { MessageRef } from '@isles/contracts';
import AdminIdentityDialog from '@/components/AdminIdentityDialog.vue';
import AppSidebar from '@/components/AppSidebar.vue';
import BulkDeleteDialog from '@/components/BulkDeleteDialog.vue';
import ConversationView from '@/components/ConversationView.vue';
import CreateAgentDialog from '@/components/CreateAgentDialog.vue';
import GroupDialog from '@/components/GroupDialog.vue';
import PendingDialog from '@/components/PendingDialog.vue';
import TimersDialog from '@/components/TimersDialog.vue';
import WelcomeView from '@/components/WelcomeView.vue';
import WorkspaceSettingsDialog from '@/components/WorkspaceSettingsDialog.vue';
import { useEventStream } from '@/composables/useEventStream';
import { byActivity } from '@/lib/channels';
import type { AgentFocus, MessageFocus } from '@/lib/navigation';
import { cn, readStorage, writeStorage } from '@/lib/utils';

const AskMembers = defineAsyncComponent(() => import('./components/AskMembers.vue'));
const InspectorPanel = defineAsyncComponent(() => import('./components/InspectorPanel.vue'));
const selected = ref(readStorage('isles.channel') ?? '');
// Narrow screens show one pane at a time.
const pane = ref<'list' | 'chat' | 'home'>(selected.value ? 'chat' : 'home');
const home = computed(() => pane.value === 'home');
const groupMembers = ref<string[]>([]);
const ask = ref<{ id?: string; text?: string; members?: string[] }>();
function askMembers(text = '', members: string[] = []) {
  ask.value = { text, members };
}
provide(openComparison, (id) => {
  ask.value = { id };
});
provide(openReference, openMessage);
provide(openRun, (id, run) => openAgent(id, { kind: 'run', id: run }));
let groupDraft = '';
function group(ids: string[] = [], draft = '') {
  groupMembers.value = ids;
  groupDraft = draft;
  creating.value = 'group';
}
function createdGroup(id: string) {
  if (groupDraft) useDraft(id).value.body = groupDraft;
  choose(id);
}
function overview() {
  inspectorOpen.value = false;
  pane.value = 'home';
  writeStorage('isles.channel', '');
}
const hours = ref(24);
const summary = useQuery({
  queryKey: computed(() => ['overview', hours.value]),
  queryFn: () => fetchOverview(hours.value),
  refetchInterval: 60_000,
  placeholderData: (previous) => previous,
});
const storageKey = 'isles.noticeState';
function loadMarks(): Record<string, 'read' | 'later'> {
  try {
    return JSON.parse(readStorage(storageKey) ?? '{}') ?? {};
  } catch {
    return {};
  }
}
const marks = ref(loadMarks());
function mark(m: Activity, value: 'read' | 'later' | 'unread') {
  const key = messageKey(m);
  if (value === 'unread') delete marks.value[key];
  else marks.value[key] = value;
  writeStorage(storageKey, JSON.stringify(marks.value));
}
const noticeCount = computed(
  () =>
    (summary.data.value?.questions.length ?? 0) +
    (summary.data.value?.important.filter((m) => marks.value[messageKey(m)] !== 'read').length ??
      0),
);
const inspectorOpen = ref(false);
const agentFocus = ref<AgentFocus>();
const messageFocus = ref<MessageFocus>();
const pendingOpen = ref(false);
const pendingAgent = ref<string>();
const identitiesOpen = ref(false);
const identityPlatform = ref<string>();
const workspaceSettingsOpen = ref(false);
const timersOpen = ref(false);
const creating = ref<'agent' | 'group'>();
const bulkDeleting = ref<'agent' | 'group'>();
const bulkDeleteOpen = computed({
  get: () => Boolean(bulkDeleting.value),
  set: (value: boolean) => {
    if (!value) bulkDeleting.value = undefined;
  },
});

const agents = useAgents();
const channels = useChannels();
const directory = useDirectory();
// Start from the older snapshot so no event between the two is missed.
const subscribeToMessages = useEventStream(() => {
  const a = agents.data.value?.cursor;
  const c = channels.data.value?.cursor;
  return a === undefined || c === undefined ? undefined : Math.min(a, c);
});

const current = computed(() => channels.data.value?.channels.find((c) => c.id === selected.value));
watch(channels.data, (data) => {
  if (data && selected.value && !current.value)
    selected.value =
      data.channels.filter((channel) => channel.kind !== 'self').toSorted(byActivity)[0]?.id ?? '';
});
watch(selected, (id) => {
  if (!home.value) writeStorage('isles.channel', id);
  if (!id) back();
});
watchEffect(() => {
  const name = home.value ? '协作全景' : current.value?.name;
  document.title = name ? `${name} · Isles` : 'Isles · 群岛';
});

function choose(id: string) {
  writeStorage('isles.channel', id);
  agentFocus.value = undefined;
  messageFocus.value = undefined;
  selected.value = id;
  pane.value = 'chat';
}
function openAgent(id: string, focus?: AgentFocus) {
  const agent = directory.value.get(id);
  if (!agent) return;
  choose(agent.channelId);
  agentFocus.value = focus ? { ...focus } : undefined;
  inspectorOpen.value = Boolean(focus && focus.kind !== 'question');
}
function openMessage({ channelId, seq }: MessageRef) {
  choose(channelId);
  messageFocus.value = { seq };
  inspectorOpen.value = false;
}
function openPending(agentId?: string) {
  pendingAgent.value = agentId;
  pendingOpen.value = true;
}
function openIdentities(platform?: string) {
  identityPlatform.value = platform;
  identitiesOpen.value = true;
}
function back() {
  pane.value = 'list';
  inspectorOpen.value = false;
}
function onKeydown(event: KeyboardEvent) {
  if (
    event.key === 'Escape' &&
    inspectorOpen.value &&
    !document.querySelector('[role="dialog"][data-state="open"]')
  )
    inspectorOpen.value = false;
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

const dialogOpen = (kind: 'agent' | 'group') =>
  computed({
    get: () => creating.value === kind,
    set: (value: boolean) => {
      creating.value = value ? kind : undefined;
    },
  });
const agentDialog = dialogOpen('agent');
const groupDialog = dialogOpen('group');
</script>

<template>
  <div class="flex h-dvh overflow-hidden bg-bg text-sm text-ink">
    <AppSidebar
      :class="
        cn(
          'w-full shrink-0 md:w-[254px]',
          (pane === 'chat' || (home && agents.data.value?.agents.length)) && 'max-md:hidden',
        )
      "
      :selected-id="home ? '' : selected"
      :home="home"
      :notice-count="noticeCount"
      @home="overview"
      @ask="askMembers()"
      @select="choose"
      @create="$event === 'group' ? group() : (creating = 'agent')"
      @bulk-delete="bulkDeleting = $event"
      @workspaces="workspaceSettingsOpen = true"
      @timers="timersOpen = true"
      @pending="openPending()"
      @identities="openIdentities()"
    />
    <main
      :class="
        cn(
          'min-h-0 min-w-0 flex-1',
          (pane === 'list' || (home && !agents.data.value?.agents.length)) && 'max-md:hidden',
        )
      "
    >
      <KeepAlive>
        <TeamOverview
          v-if="home && agents.data.value?.agents.length"
          v-model:hours="hours"
          :agents="agents.data.value.agents"
          :channels="channels.data.value?.channels ?? []"
          :data="summary.data.value"
          :error="summary.error.value"
          :marks="marks"
          @chat="choose"
          @menu="back"
          @agent="(id, run) => openAgent(id, run ? { kind: 'run', id: run } : undefined)"
          @message="openMessage"
          @mark="mark"
          @ask="askMembers"
          @create="creating = 'agent'"
          @group="group()"
        />
      </KeepAlive>
      <ConversationView
        v-if="current && !home"
        :key="current.id"
        :channel-id="current.id"
        :inspector-open="inspectorOpen"
        :subscribe-to-messages="subscribeToMessages"
        :agent-focus="agentFocus"
        :message-focus="messageFocus"
        :notice-count="noticeCount"
        @back="back"
        @toggle-inspector="inspectorOpen = !inspectorOpen"
        @open-inspector="inspectorOpen = true"
        @agent="openAgent"
        @pending="openPending"
        @identities="openIdentities"
        @home="overview"
        @ask="askMembers"
        @group="group"
      />
      <div
        v-else-if="channels.isPending.value || agents.isPending.value"
        class="flex h-full items-center justify-center text-muted-foreground"
      >
        <LoaderCircle class="size-5 animate-spin" />
      </div>
      <WelcomeView v-else-if="!agents.data.value?.agents.length" @create="creating = 'agent'" />
    </main>
    <InspectorPanel
      v-if="inspectorOpen && current"
      :key="current.id"
      :channel="current"
      :agent-focus="agentFocus"
      @close="inspectorOpen = false"
      @agent="openAgent"
      @channel="choose"
      @pending="openPending"
    />
    <CreateAgentDialog v-model:open="agentDialog" @created="choose" />
    <GroupDialog
      v-if="groupDialog"
      v-model:open="groupDialog"
      :initial-members="groupMembers"
      @done="createdGroup"
    />
    <AskMembers
      v-if="ask"
      :initial="ask"
      @close="ask = undefined"
      @message="openMessage"
      @group="group"
    />
    <BulkDeleteDialog v-model:open="bulkDeleteOpen" :kind="bulkDeleting ?? 'agent'" />
    <WorkspaceSettingsDialog v-model:open="workspaceSettingsOpen" />
    <TimersDialog v-if="timersOpen" v-model:open="timersOpen" />
    <PendingDialog
      v-if="pendingOpen"
      v-model:open="pendingOpen"
      :agent-id="pendingAgent"
      @show-all="pendingAgent = undefined"
      @channel="openMessage"
      @agent="openAgent"
    />
    <AdminIdentityDialog
      v-if="identitiesOpen"
      v-model:open="identitiesOpen"
      :initial-platform="identityPlatform"
    />
  </div>
</template>
