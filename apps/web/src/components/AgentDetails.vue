<script setup lang="ts">
import type { Agent, AgentDetail, AgentPermissions, Run } from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowUpRight,
  ChartPie,
  Check,
  Copy,
  LoaderCircle,
  Pencil,
  Play,
  Square,
  SquareTerminal,
  Trash2,
} from '@lucide/vue';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { controlAgent, controlAgentTree, interruptAgent, updateAgent } from '@/api/isles';
import {
  invalidateAll,
  useChannels,
  useDirectory,
  useHarnessName,
  useHarnessCapability,
  usePending,
  usePlatformName,
  useEventSources,
  useTimers,
  useWorkspaceSettings,
} from '@/api/queries';
import ParticipantAvatar from './ParticipantAvatar.vue';
import RunCard from './RunCard.vue';
import StatusBadge from './StatusBadge.vue';
import EditAgentDialog from './EditAgentDialog.vue';
import DeleteAgentDialog from './DeleteAgentDialog.vue';
import AgentContextDialog from './AgentContextDialog.vue';
import AgentAccounts from './AgentAccounts.vue';
import AgentPermissionsField from './AgentPermissionsField.vue';
import AttentionControl from './AttentionControl.vue';
import ExecutionAccessSetting from './ExecutionAccessSetting.vue';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { channelLabel } from '@/lib/channels';
import { eventSourceStatusLabels } from '@/lib/event-sources';
import { ruleLabel, timerStatusLabels } from '@/lib/timers';
import { agentDisplayStatus, formatDateTime } from '@/lib/format';
import { focusSection, type AgentFocus } from '@/lib/navigation';

const props = defineProps<{
  agent: Agent;
  detail: AgentDetail | undefined;
  focus: AgentFocus | undefined;
}>();
const emit = defineEmits<{
  deleted: [];
  agent: [id: string, focus: AgentFocus];
  channel: [id: string];
  pending: [id: string];
}>();

const queryClient = useQueryClient();
const channels = useChannels();
const directory = useDirectory();
const pending = usePending();
const timers = useTimers();
const createdTimers = computed(() =>
  (timers.data.value?.timers ?? []).filter((timer) => timer.createdBy === props.agent.id),
);
const eventSources = useEventSources();
const createdSources = computed(() =>
  (eventSources.data.value?.sources ?? []).filter((source) => source.createdBy === props.agent.id),
);
const platformName = usePlatformName();
const workspaceSettings = useWorkspaceSettings();
const harnessName = useHarnessName(() => props.agent.harness);
const supportsSteer = useHarnessCapability(() => props.agent.harness, 'steer');
const supportsInterrupt = useHarnessCapability(() => props.agent.harness, 'interrupt');
const editOpen = ref(false);
const deleteOpen = ref(false);
const contextOpen = ref(false);
const status = computed(() => agentDisplayStatus(props.agent));
const activeChannels = computed(() =>
  props.agent.activeChannels.map((channel) => channelLabel(channel, platformName)).join('、'),
);
const question = computed(() => props.detail?.questions[0]);
const issue = computed(() =>
  pending.data.value?.items.find(
    (item) => item.agentId === props.agent.id && (item.type === 'delivery' || item.type === 'run'),
  ),
);
const reason = computed(
  () => props.agent.error ?? (issue.value && 'error' in issue.value ? issue.value.error : null),
);
const interrupt = useMutation({
  mutationFn: (runId: string) => interruptAgent(props.agent.id, runId),
  onSettled: () => queryClient.invalidateQueries({ queryKey: ['agent', props.agent.id] }),
});
const resume = useMutation({
  mutationFn: () => controlAgent(props.agent.id, 'resume'),
  onSuccess: () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['agents'] }),
      queryClient.invalidateQueries({ queryKey: ['agent', props.agent.id] }),
    ]),
});

const copied = ref('');
const copyError = ref('');
let reset: ReturnType<typeof setTimeout> | undefined;
async function copy(value: string, field: string) {
  try {
    await navigator.clipboard.writeText(value);
    copyError.value = '';
    copied.value = field;
    clearTimeout(reset);
    reset = setTimeout(() => (copied.value = ''), 1500);
  } catch {
    copyError.value = '复制失败，请手动选择文字。';
  }
}
onBeforeUnmount(() => clearTimeout(reset));

const permission = useMutation({
  mutationFn: (permissions: AgentPermissions) => updateAgent(props.agent.id, { permissions }),
  onSettled: () => invalidateAll(queryClient),
});
const permissions = computed({
  get: () => (permission.isPending.value ? permission.variables.value! : props.agent.permissions),
  set: (value: AgentPermissions) => permission.mutate(value),
});
const creator = computed(() =>
  props.agent.createdBy === 'admin' ? undefined : directory.value.get(props.agent.createdBy),
);
const created = computed(() =>
  [...directory.value.values()].filter(
    (other) => other.createdBy === props.agent.id && other.lifecycle !== 'deleted',
  ),
);
const treeControl = useMutation({
  mutationFn: (action: 'stop' | 'resume') => controlAgentTree(props.agent.id, action),
  onSettled: () => invalidateAll(queryClient),
});
const steering = useMutation({
  mutationFn: (steerEnabled: boolean) => updateAgent(props.agent.id, { steerEnabled }),
  onSettled: () => invalidateAll(queryClient),
});
const steerEnabled = computed({
  get: () => (steering.isPending.value ? steering.variables.value! : props.agent.steerEnabled),
  set: (value: boolean) => steering.mutate(value),
});
const executionAccess = useMutation({
  mutationFn: (dangerFullAccess: boolean) => updateAgent(props.agent.id, { dangerFullAccess }),
  onSettled: () => invalidateAll(queryClient),
});
const dangerFullAccess = computed({
  get: () =>
    executionAccess.isPending.value
      ? executionAccess.variables.value!
      : props.agent.dangerFullAccess,
  set: (value: boolean) => executionAccess.mutate(value),
});

const byId = computed(
  () => new Map(channels.data.value?.channels.map((channel) => [channel.id, channel])),
);
const memberships = computed(() =>
  (channels.data.value?.channels ?? []).filter(
    (channel) =>
      !channel.deletedAt &&
      channel.kind !== 'self' &&
      channel.members.some(({ participant }) => participant.id === props.agent.id),
  ),
);
const runs = computed(() => props.detail?.runs);
const channelFilter = ref('');
const filterOptions = computed(() => [
  ...new Set([
    ...memberships.value.map(({ id }) => id),
    ...(runs.value ?? []).flatMap(({ inputs }) => inputs.map(({ channelId }) => channelId)),
  ]),
]);
const visibleRuns = computed(() =>
  runs.value?.filter(
    (run) =>
      !channelFilter.value || run.inputs.some(({ channelId }) => channelId === channelFilter.value),
  ),
);
function channelName(id: string) {
  const channel = byId.value.get(id);
  return channel ? channelLabel(channel, platformName) : `频道 ${id.slice(0, 8)}`;
}
function inputs(run: Run) {
  return run.inputs
    .map((input) => `${channelName(input.channelId)} ${input.messageSeqs.length} 条`)
    .join(' · ');
}
watch(filterOptions, (options) => {
  if (channelFilter.value && !options.includes(channelFilter.value)) channelFilter.value = '';
});
watch(
  [() => props.focus, runs],
  async ([focus, timeline], [previous, previousRuns]) => {
    if (focus?.kind !== 'run' || !timeline || (focus === previous && previousRuns)) return;
    channelFilter.value = '';
    await nextTick();
    focusSection(timeline.some(({ id }) => id === focus.id) ? `run-${focus.id}` : 'agent-runs');
  },
  { immediate: true },
);
</script>

<template>
  <div>
    <section
      class="flex flex-col items-center gap-2 border-b border-line px-4 pt-5 pb-4 text-center"
    >
      <ParticipantAvatar
        :name="agent.name"
        agent
        :identity="agent.id"
        :status="status"
        size="lg"
        class="[--avatar-ring:var(--background)]"
      />
      <p class="mt-1 text-lg font-semibold break-words">{{ agent.name }}</p>
      <p v-if="agent.role" data-testid="agent-role" class="-mt-1 text-sm break-words text-ink-2">
        {{ agent.role }}
      </p>
      <StatusBadge :status="status" />
      <p v-if="status === 'busy' && activeChannels" class="text-xs break-words text-st-running">
        正在处理 {{ activeChannels }}
      </p>
      <p v-if="reason" class="text-xs break-words text-st-error">{{ reason }}</p>
      <div
        v-if="status === 'needs_attention' || status === 'stopped' || status === 'waiting_for_user'"
        class="flex flex-wrap items-center justify-center gap-2"
      >
        <Button
          v-if="status === 'stopped' || (status === 'needs_attention' && agent.health === 'error')"
          variant="outline"
          size="xs"
          :disabled="resume.isPending.value"
          @click="resume.mutate()"
        >
          <LoaderCircle v-if="resume.isPending.value" class="animate-spin" /><Play v-else />恢复
        </Button>
        <Button
          v-if="status === 'needs_attention' && (issue || agent.health !== 'error')"
          variant="ghost"
          size="xs"
          @click="emit('pending', agent.id)"
        >
          <ArrowUpRight />查看待处理
        </Button>
        <Button
          v-if="status === 'waiting_for_user' && question"
          variant="outline"
          size="xs"
          @click="emit('agent', agent.id, { kind: 'question', id: question.id })"
        >
          <ArrowUpRight />查看问题
        </Button>
      </div>
      <p v-if="resume.error.value" role="alert" class="text-xs text-st-error">
        {{ resume.error.value.message }}
      </p>
      <p class="text-xs break-words text-ink-3">
        {{ harnessName }} · {{ agent.model }} · {{ agent.reasoningEffort }}
      </p>
      <div v-if="agent.lifecycle !== 'deleted'" class="mt-1 flex gap-2">
        <Button variant="outline" size="sm" @click="editOpen = true"> <Pencil />编辑 Agent </Button>
        <Button variant="outline" size="sm" class="text-st-error" @click="deleteOpen = true">
          <Trash2 />删除 Agent
        </Button>
      </div>
      <p v-else class="info-box mt-1 text-left text-xs">
        此 Agent 已删除，对话以只读方式保留。聊天历史、工作目录和共享文件已保留。
      </p>
    </section>
    <AgentAccounts
      v-if="agent.lifecycle !== 'deleted'"
      :agent-id="agent.id"
      :focus-id="focus?.kind === 'account' ? focus.id : undefined"
      @locate="(id, accountId) => emit('agent', id, { kind: 'account', id: accountId })"
    />
    <section
      v-if="memberships.length"
      class="grid gap-3 border-b border-line p-4"
      aria-label="所在频道与注意力"
    >
      <h3 class="text-[13px] font-semibold">所在频道</h3>
      <ul class="grid gap-2">
        <li
          v-for="channel in memberships"
          :key="channel.id"
          class="grid gap-1.5 rounded-lg border border-line bg-surface p-2.5"
        >
          <button
            type="button"
            class="flex items-start gap-1.5 text-left text-xs font-medium text-primary-ink underline-offset-2 hover:underline"
            @click="emit('channel', channel.id)"
          >
            <span class="min-w-0 flex-1 break-words">{{ channelName(channel.id) }}</span
            ><ArrowUpRight class="size-3.5 shrink-0" aria-hidden="true" />
          </button>
          <AttentionControl
            :channel="channel"
            :agent-id="agent.id"
            :label="`${channelName(channel.id)} 的注意力`"
          />
        </li>
      </ul>
    </section>
    <section class="grid gap-3 border-b border-line p-4" aria-label="个人频道与定时">
      <h3 class="text-[13px] font-semibold">个人频道</h3>
      <p class="text-xs leading-relaxed text-ink-3">
        个人频道接收定时与事件消息，总是唤醒 {{ agent.name }}。
      </p>
      <button
        type="button"
        data-testid="open-self-channel"
        class="flex w-full items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-left text-xs font-medium text-primary-ink underline-offset-2 hover:underline"
        @click="emit('channel', agent.selfChannelId)"
      >
        <span class="min-w-0 flex-1 truncate">查看个人频道</span>
        <ArrowUpRight class="size-3.5 shrink-0" aria-hidden="true" />
      </button>
      <template v-if="createdTimers.length">
        <h4 class="text-xs font-medium">创建的定时</h4>
        <ul aria-label="创建的定时" class="grid gap-1.5">
          <li
            v-for="timer in createdTimers"
            :key="timer.id"
            data-testid="agent-timer"
            class="grid gap-0.5 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs"
          >
            <span class="flex items-baseline gap-2">
              <span class="min-w-0 flex-1 truncate font-medium">{{ timer.name }}</span>
              <span class="shrink-0 text-ink-3">{{ timerStatusLabels[timer.status] }}</span>
            </span>
            <span class="break-all text-ink-3">{{ ruleLabel(timer) }}</span>
          </li>
        </ul>
      </template>
      <template v-if="createdSources.length">
        <h4 class="text-xs font-medium">创建的事件源</h4>
        <ul aria-label="创建的事件源" class="grid gap-1.5">
          <li
            v-for="source in createdSources"
            :key="source.id"
            data-testid="agent-event-source"
            class="grid gap-0.5 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs"
          >
            <span class="flex items-baseline gap-2">
              <span class="min-w-0 flex-1 truncate font-medium">{{ source.name }}</span>
              <span class="shrink-0 text-ink-3">{{ eventSourceStatusLabels[source.status] }}</span>
            </span>
            <span class="break-all text-ink-3">{{
              source.lastReceivedAt
                ? `最近接收 ${formatDateTime(source.lastReceivedAt)}`
                : '尚未收到请求'
            }}</span>
          </li>
        </ul>
      </template>
    </section>
    <section class="border-b border-line p-4">
      <h3 class="text-[13px] font-semibold">基本信息</h3>
      <dl
        class="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-3 text-[13px]"
      >
        <dt class="text-ink-3">会话</dt>
        <dd class="flex items-start gap-1">
          <code class="min-w-0 flex-1 font-mono text-xs leading-5 break-all text-ink-2">{{
            agent.threadId ?? '尚未建立'
          }}</code>
          <Button
            v-if="agent.threadId"
            variant="ghost"
            size="icon-xs"
            aria-label="复制 thread ID"
            @click="copy(agent.threadId, 'thread')"
          >
            <Check v-if="copied === 'thread'" /><Copy v-else />
          </Button>
        </dd>
        <dt class="text-ink-3">上下文</dt>
        <dd>
          <Button variant="outline" size="sm" @click="contextOpen = true">
            <ChartPie />查看上下文
          </Button>
        </dd>
        <dt class="text-ink-3">工作目录</dt>
        <dd class="flex items-start gap-1">
          <code class="min-w-0 flex-1 font-mono text-xs leading-5 break-all text-ink-2">{{
            agent.workspace
          }}</code>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="复制工作目录"
            @click="copy(agent.workspace, 'workspace')"
          >
            <Check v-if="copied === 'workspace'" /><Copy v-else />
          </Button>
        </dd>
      </dl>
      <p v-if="copyError" role="alert" class="mt-2 text-xs text-st-error">{{ copyError }}</p>
      <p class="mt-3 text-xs leading-relaxed text-ink-3">
        每个 Agent
        在私聊和所有群中共用一个原生会话，拥有独立的上下文和工作目录。原生配置、插件和长期记忆由
        {{ harnessName }} 管理。
      </p>
    </section>
    <section class="grid gap-3 border-b border-line p-4" aria-label="创建关系">
      <h3 class="text-[13px] font-semibold">创建关系</h3>
      <p data-testid="agent-creator" class="text-xs text-ink-2">
        <template v-if="agent.createdBy === 'admin'">由 Admin 创建</template>
        <template v-else-if="creator && creator.lifecycle !== 'deleted'">
          由
          <button
            type="button"
            class="font-medium text-primary-ink underline-offset-2 hover:underline"
            @click="emit('channel', creator.channelId)"
          >
            {{ creator.name }}
          </button>
          创建
        </template>
        <template v-else>由 {{ creator?.name ?? '未知 Agent' }}（已删除）创建</template>
      </p>
      <template v-if="created.length">
        <ul aria-label="创建的 Agent" class="grid gap-1.5">
          <li v-for="child in created" :key="child.id">
            <button
              type="button"
              class="flex w-full items-baseline gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-left text-xs font-medium text-primary-ink underline-offset-2 hover:underline"
              @click="emit('channel', child.channelId)"
            >
              <span class="min-w-0 truncate">{{ child.name }}</span>
              <span v-if="child.role" class="min-w-0 truncate font-normal text-ink-3">{{
                child.role
              }}</span>
              <ArrowUpRight class="ml-auto size-3.5 shrink-0" aria-hidden="true" />
            </button>
          </li>
        </ul>
        <div class="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="xs"
            :disabled="treeControl.isPending.value"
            @click="treeControl.mutate('stop')"
          >
            <Square />停止全部
          </Button>
          <Button
            variant="outline"
            size="xs"
            :disabled="treeControl.isPending.value"
            @click="treeControl.mutate('resume')"
          >
            <Play />恢复全部
          </Button>
          <LoaderCircle v-if="treeControl.isPending.value" class="size-4 animate-spin text-ink-3" />
        </div>
        <p class="text-xs leading-relaxed text-ink-3">
          “全部”包含 {{ agent.name }} 及其创建的所有后代 Agent。
        </p>
        <p v-if="treeControl.error.value" role="alert" class="text-xs text-st-error">
          {{ treeControl.error.value.message }}
        </p>
      </template>
    </section>
    <section class="grid gap-3 border-b border-line p-4">
      <h3 class="text-[13px] font-semibold">共享与额外工作目录</h3>
      <div v-if="workspaceSettings.data.value" class="grid gap-1 text-xs">
        <p class="text-ink-3">内置共享目录 · 所有 Agent 共用</p>
        <code class="leading-5 break-all">{{ workspaceSettings.data.value.defaultSharedDir }}</code>
      </div>
      <ul v-if="agent.workspacePaths.length" aria-label="Agent 额外工作目录" class="grid gap-2">
        <li
          v-for="path in agent.workspacePaths"
          :key="path"
          class="flex min-w-0 items-start gap-1 rounded-md border border-line bg-surface-2 px-3 py-2"
        >
          <code class="min-w-0 flex-1 text-xs leading-5 break-all">{{ path }}</code>
          <Button
            variant="ghost"
            size="icon-xs"
            :aria-label="`复制目录 ${path}`"
            @click="copy(path, path)"
          >
            <Check v-if="copied === path" /><Copy v-else />
          </Button>
        </li>
      </ul>
      <p v-else class="text-xs text-ink-3">额外目录为空。</p>
      <p v-if="agent.lifecycle !== 'deleted'" class="text-xs leading-relaxed text-ink-3">
        编辑 Agent 可增删这些目录。当前原生活动结束后应用修改。
      </p>
    </section>
    <section v-if="agent.lifecycle !== 'deleted'" class="border-b border-line p-4">
      <h3 class="text-[13px] font-semibold">执行与协作</h3>
      <div class="mt-3 grid gap-1 text-xs leading-5 break-words" aria-label="成员工具和技能">
        <p>
          <span class="text-ink-3">工具 · </span
          >{{
            agent.tools.map((id) => (id === 'browser' ? '独立浏览器' : id)).join('、') || '未选择'
          }}
        </p>
        <p><span class="text-ink-3">技能 · </span>{{ agent.skills.join('、') || '未选择' }}</p>
      </div>
      <ExecutionAccessSetting
        :id="`full-access-${agent.id}`"
        v-model="dangerFullAccess"
        class="mt-3"
        :disabled="executionAccess.isPending.value"
      />
      <p v-if="executionAccess.error.value" role="alert" class="mt-2 text-xs text-st-error">
        {{ executionAccess.error.value.message }}
      </p>
      <div class="mt-3 flex items-start gap-3">
        <div class="min-w-0 flex-1">
          <p :id="`steer-${agent.id}`" class="text-[13px] font-medium">忙碌时实时接收（steer）</p>
          <p class="mt-0.5 text-xs leading-relaxed text-ink-3">
            开启时，新消息追加到当前执行；关闭时，新消息排队。修改立即生效。
          </p>
          <p v-if="!supportsSteer" class="mt-0.5 text-xs text-ink-3">
            实时接收需要 harness 的 steer 支持，当前设置可关闭。
          </p>
        </div>
        <LoaderCircle
          v-if="steering.isPending.value"
          class="mt-0.5 size-4 animate-spin text-ink-3"
        />
        <Switch
          v-model="steerEnabled"
          :aria-labelledby="`steer-${agent.id}`"
          :disabled="steering.isPending.value || (!supportsSteer && !steerEnabled)"
        />
      </div>
      <p v-if="steering.error.value" role="alert" class="mt-2 text-xs text-st-error">
        {{ steering.error.value.message }}
      </p>
      <AgentPermissionsField
        :id="`permissions-${agent.id}`"
        v-model="permissions"
        class="mt-4"
        :disabled="permission.isPending.value"
      >
        <p class="text-xs leading-relaxed text-muted-foreground">
          修改立即生效，Agent 空闲时会重启原生进程以刷新工具列表。
        </p>
      </AgentPermissionsField>
      <p v-if="permission.error.value" role="alert" class="mt-2 text-xs text-st-error">
        {{ permission.error.value.message }}
      </p>
    </section>
    <section id="agent-runs" tabindex="-1" class="p-4">
      <div class="flex items-baseline gap-2">
        <h3 class="text-[13px] font-semibold">执行记录</h3>
        <span v-if="visibleRuns" class="text-xs text-ink-3 tabular-nums">{{
          visibleRuns.length
        }}</span>
      </div>
      <p class="mt-0.5 text-xs text-ink-3">查看最近 30 次原生回合、后台子代理和自动唤醒的活动。</p>
      <NativeSelect
        v-if="filterOptions.length"
        v-model="channelFilter"
        aria-label="执行来源频道"
        class="mt-3 [&_select]:h-8 [&_select]:bg-surface [&_select]:text-xs"
      >
        <option value="">全部频道</option>
        <option v-for="id in filterOptions" :key="id" :value="id">{{ channelName(id) }}</option>
      </NativeSelect>
      <div v-if="!visibleRuns" class="mt-4 flex justify-center text-ink-3">
        <LoaderCircle class="size-4 animate-spin" />
      </div>
      <div
        v-else-if="!visibleRuns.length"
        class="mt-4 flex flex-col items-center rounded-lg border border-dashed border-line-strong px-4 py-8 text-center"
      >
        <SquareTerminal class="size-5 text-ink-3" aria-hidden="true" />
        <p class="mt-2 text-[13px] font-medium">
          {{ channelFilter ? '此频道暂无执行' : '等待执行' }}
        </p>
      </div>
      <ol v-else class="mt-3 space-y-2">
        <li v-for="run in visibleRuns" :key="run.id">
          <template
            v-if="
              supportsInterrupt &&
              run.status === 'active' &&
              run.threadId === agent.threadId &&
              run.turnId
            "
          >
            <Button
              variant="outline"
              size="sm"
              class="mb-2"
              :disabled="interrupt.isPending.value"
              @click="interrupt.mutate(run.id)"
            >
              中断本回合
            </Button>
            <p v-if="interrupt.error.value" role="alert" class="text-xs text-st-error">
              {{ interrupt.error.value.message }}
            </p>
          </template>
          <RunCard
            :run="run"
            :inputs="inputs(run)"
            :focused="focus?.kind === 'run' && focus.id === run.id"
          />
        </li>
      </ol>
    </section>
    <EditAgentDialog v-if="agent.lifecycle !== 'deleted'" v-model:open="editOpen" :agent="agent" />
    <DeleteAgentDialog v-model:open="deleteOpen" :agent="agent" @deleted="$emit('deleted')" />
    <AgentContextDialog v-if="contextOpen" v-model:open="contextOpen" :agent="agent" />
  </div>
</template>
