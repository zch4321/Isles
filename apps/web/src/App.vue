<script setup lang="ts">
import { LoaderCircle } from '@lucide/vue';
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  watch,
  watchEffect,
} from 'vue';
import {
  openComparison,
  openReference,
  openRun,
  workspace,
  type InboxTab,
  type WorkspaceView,
} from '@/lib/collaboration';
import WorkspaceFrame from './components/WorkspaceFrame.vue';
import { Button } from '@/components/ui/button';
import ConnectionStatus from './components/ConnectionStatus.vue';
import { useQueryClient } from '@tanstack/vue-query';
import { useDirectory, invalidateAll } from '@/api/queries';
import { useTeamOverview } from '@/composables/useTeamOverview';
import { useDraft } from './composables/useDraft';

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

const OrgWorkspace = defineAsyncComponent(() => import('./components/org/OrgWorkspace.vue'));
const InboxView = defineAsyncComponent(() => import('./components/org/InboxView.vue'));
const AskMembers = defineAsyncComponent(() => import('./components/AskMembers.vue'));
const InspectorPanel = defineAsyncComponent(() => import('./components/InspectorPanel.vue'));
const selected = ref(readStorage('isles.channel') ?? '');

const requested =
  new URLSearchParams(location.search).get('view') ??
  readStorage('isles.view') ??
  (selected.value ? 'chat' : 'org');
const view = ref<WorkspaceView>(
  requested === 'chat' || requested === 'split' || requested === 'triage' ? requested : 'org',
);
const pane = ref<'list' | 'chat'>(selected.value ? 'chat' : 'list');
const inboxTab = ref<InboxTab>('questions');
const inboxMember = ref('');
const canvas = ref<InstanceType<typeof OrgWorkspace>>();
const client = useQueryClient();
const {
  agents,
  channels,
  team,
  loading,
  error,
  empty,
  hours,
  pending,
  otherCount,
  summary,
  marks,
  mark,
  questionCount,
  noticeCount,
} = useTeamOverview();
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

const directory = useDirectory();
// Start from the older snapshot so no event between the two is missed.
const subscribeToMessages = useEventStream(() => {
  const a = agents.data.value?.cursor;
  const c = channels.data.value?.cursor;
  return a === undefined || c === undefined ? undefined : Math.min(a, c);
});

const current = computed(() => channels.data.value?.channels.find((c) => c.id === selected.value));

watch(empty, (noMembers) => {
  if (noMembers && view.value === 'split') navigate('org');
});
const split = computed(() => view.value === 'split' && !empty.value);
const showChat = computed(() => view.value === 'chat' || split.value);
const showMap = computed(() => (view.value === 'org' || split.value) && !empty.value);
watch(
  channels.data,
  (data) => {
    if (!data || current.value) return;
    selected.value =
      data.channels.filter((c) => c.kind !== 'self').toSorted(byActivity)[0]?.id ?? '';
    if (!selected.value) {
      pane.value = 'list';
      inspectorOpen.value = false;
    }
  },
  { immediate: true },
);
watch(view, (value) => writeStorage('isles.view', value));
watchEffect(() => {
  const name =
    view.value === 'org'
      ? '协作全景'
      : view.value === 'triage'
        ? '站内提醒'
        : (current.value?.name ?? '团队对话');
  document.title = name + ' · Isles';
});
function navigate(value: WorkspaceView) {
  inspectorOpen.value = false;
  if (value === 'split' && view.value === 'org') {
    const channelId = canvas.value?.selectedChannel();
    canvas.value?.close();
    if (channelId) choose(channelId);
  }
  if (value === 'chat') {
    pane.value = 'list';
    if (selected.value) writeStorage('isles.channel', selected.value);
  }
  if (value === 'triage')
    alerts(!questionCount.value && noticeCount.value ? 'important' : 'questions');
  else view.value = value;
}
function alerts(tab: InboxTab, member = '') {
  inboxMember.value = member;
  inboxTab.value = tab;
  inspectorOpen.value = false;
  view.value = 'triage';
}
function locate(id: string, kind: 'agent' | 'group' = 'agent') {
  navigate('org');
  void nextTick(() => canvas.value?.locate({ kind, id }));
}
function choose(id: string) {
  writeStorage('isles.channel', id);
  agentFocus.value = undefined;
  messageFocus.value = undefined;
  selected.value = id;
  pane.value = 'chat';
  if (!split.value) view.value = 'chat';
}
function details(channelId: string, runId?: string) {
  view.value = 'chat';
  choose(channelId);
  if (runId) agentFocus.value = { kind: 'run', id: runId };
  inspectorOpen.value = true;
}
function chat(channelId: string) {
  canvas.value?.close();
  inspectorOpen.value = false;
  choose(channelId);
}
function inspect(open: boolean) {
  if (open && split.value) view.value = 'chat';
  inspectorOpen.value = open;
}
provide(workspace, { chat, locate, details, message: openMessage, ask: askMembers, group, alerts });
function openAgent(id: string, focus?: AgentFocus) {
  const agent = directory.value.get(id);
  if (!agent) return;
  if (focus) view.value = 'chat';
  choose(agent.channelId);
  agentFocus.value = focus ? { ...focus } : undefined;
  inspectorOpen.value = Boolean(focus && focus.kind !== 'question');
}
function openMessage({ channelId, seq }: MessageRef) {
  chat(channelId);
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
  navigate('chat');
}
function onKeydown(event: KeyboardEvent) {
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    document.querySelector(
      '[role="dialog"][data-state="open"],[role="listbox"],[data-slot="popover-content"]',
    )
  )
    return;
  if (inspectorOpen.value) inspectorOpen.value = false;
  else if (showMap.value) canvas.value?.close();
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
  <WorkspaceFrame
    :view="view"
    :team="team"
    :questions="questionCount"
    :notices="noticeCount"
    :pending="pending.data.value?.items.length ?? 0"
    @navigate="navigate"
    @create="creating = 'agent'"
    @pending="openPending()"
    @identities="openIdentities()"
    @timers="timersOpen = true"
    @workspaces="workspaceSettingsOpen = true"
  >
    <div
      v-if="error"
      role="alert"
      class="flex shrink-0 items-center justify-center gap-2 bg-st-error-soft px-3 py-1.5 text-xs text-st-error"
    >
      <span class="truncate">{{ error.message }}</span
      ><Button size="xs" variant="outline" @click="invalidateAll(client)">重新加载</Button>
    </div>
    <div class="stage flex min-h-0 min-w-0 flex-1" :class="{ 'split-view': split }">
      <AppSidebar
        v-if="view === 'chat' || (empty && view === 'org')"
        :class="cn('w-full shrink-0 md:w-[252px]', pane === 'chat' && current && 'max-md:hidden')"
        :selected-id="selected"
        @select="choose"
        @create="$event === 'group' ? group() : (creating = 'agent')"
        @bulk-delete="bulkDeleting = $event"
        @workspaces="workspaceSettingsOpen = true"
        @timers="timersOpen = true"
        @pending="openPending()"
        @identities="openIdentities()"
      />
      <main
        v-if="showChat && current"
        :class="cn('dialogue min-h-0 min-w-0 flex-1', !split && pane === 'list' && 'max-md:hidden')"
      >
        <ConversationView
          :key="current.id"
          :channel-id="current.id"
          :inspector-open="inspectorOpen"
          :split="split"
          :subscribe-to-messages="subscribeToMessages"
          :agent-focus="agentFocus"
          :message-focus="messageFocus"
          @back="back"
          @toggle-inspector="inspect(!inspectorOpen)"
          @open-inspector="inspect(true)"
          @agent="openAgent"
          @pending="openPending"
          @identities="openIdentities"
          @ask="askMembers"
          @group="group"
        />
      </main>
      <div
        v-if="loading && !current && !team.members.length"
        class="flex min-w-0 flex-1 items-center justify-center text-ink-3"
      >
        <LoaderCircle class="size-5 animate-spin" aria-label="正在加载工作区" />
      </div>
      <WelcomeView
        v-else-if="(empty && view === 'org') || (!loading && view === 'chat' && !current)"
        class="min-w-0 flex-1 max-md:hidden"
        @create="creating = 'agent'"
      />
      <OrgWorkspace
        v-if="team.members.length"
        v-show="showMap"
        ref="canvas"
        v-model:hours="hours"
        :team="team"
        :split="split"
        :channel-id="selected"
        :visible="showMap"
        :truncated="!!summary.data.value?.truncated"
        :updating="summary.isFetching.value"
      />
      <InboxView
        v-if="view === 'triage'"
        v-model:tab="inboxTab"
        :data="summary.data.value"
        :marks="marks"
        :member-id="inboxMember"
        :team="team"
        :other-count="otherCount"
        @locate="locate"
        @mark="mark"
        @pending="openPending()"
        @reset="inboxMember = ''"
      />
      <InspectorPanel
        v-if="inspectorOpen && current && view === 'chat'"
        :key="current.id"
        :channel="current"
        :agent-focus="agentFocus"
        @close="inspect(false)"
        @agent="openAgent"
        @channel="choose"
        @pending="openPending"
      />
    </div>
    <ConnectionStatus
      v-if="!empty && view !== 'chat'"
      class="workspace-health bg-surface px-4 py-1"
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
  </WorkspaceFrame>
</template>
<style scoped>
.split-view .dialogue {
  flex: 0 0 clamp(385px, 35vw, 590px);
  border-right: 1px solid var(--line);
}
@media (max-width: 950px) {
  .split-view .dialogue {
    flex-basis: 43%;
  }
}
@media (max-width: 767px) {
  .split-view {
    flex-direction: column;
  }
  .split-view .dialogue {
    flex: 0 0 49%;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
}
</style>
