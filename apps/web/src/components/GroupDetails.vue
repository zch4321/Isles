<script setup lang="ts">
import {
  ADMIN_PARTICIPANT_ID,
  SYSTEM_PARTICIPANT_ID,
  type Channel,
  type ParticipantKind,
} from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { LoaderCircle, Trash2, UserMinus, UserPlus } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { removeMember, updateChannel } from '@/api/isles';
import { invalidateAll, useAccounts, usePlatformName } from '@/api/queries';
import GroupDialog from './GroupDialog.vue';
import DeleteGroupDialog from './DeleteGroupDialog.vue';
import ParticipantAvatar from './ParticipantAvatar.vue';
import AttentionControl from './AttentionControl.vue';
import WorkspacePathEditor from './WorkspacePathEditor.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { canManageGroup, type Directory } from '@/lib/channels';
import { agentDisplayStatus, agentStatusLabels, formatDateTime } from '@/lib/format';

const props = defineProps<{ channel: Channel; directory: Directory }>();
defineEmits<{ inspect: [agentId: string] }>();

const queryClient = useQueryClient();
const accounts = useAccounts();
const platformName = usePlatformName();
const external = computed(() => props.channel.platform !== 'isles');
const byAccount = computed(
  () => new Map(accounts.data.value?.accounts.map((account) => [account.id, account])),
);
const editable = computed(() => canManageGroup(props.channel));
const members = computed(() =>
  props.channel.members.map(({ participant, accountId }) => ({
    participant,
    agent: participant.kind === 'agent' ? props.directory.get(participant.id) : undefined,
    account: accountId ? byAccount.value.get(accountId) : undefined,
  })),
);
const participantLabels: Record<ParticipantKind, string> = {
  admin: '管理员',
  agent: 'Agent',
  person: '用户',
  bot: 'Bot',
  system: '系统',
  timer: '定时',
  event: '事件',
};
const creator = computed(() => {
  const { createdBy, platform } = props.channel;
  if (createdBy === ADMIN_PARTICIPANT_ID) return platform === 'isles' ? '你' : 'Admin';
  if (createdBy === SYSTEM_PARTICIPANT_ID) return 'Isles';
  return (
    members.value.find(({ participant }) => participant.id === createdBy)?.participant
      .displayName ??
    props.directory.get(createdBy)?.name ??
    '频道成员'
  );
});

const name = ref(props.channel.name);
watch(
  () => props.channel.name,
  (value) => (name.value = value),
);
const rename = useMutation({
  mutationFn: () => updateChannel(props.channel.id, { name: name.value.trim() }),
  onSettled: () => invalidateAll(queryClient),
});
const remove = useMutation({
  mutationFn: (agentId: string) => removeMember(props.channel.id, agentId),
  onSettled: () => invalidateAll(queryClient),
});
const workspacePaths = ref([...props.channel.workspacePaths]);
const initialWorkspacePaths = ref([...props.channel.workspacePaths]);
const workspaceChanges = computed(
  () => JSON.stringify(workspacePaths.value) !== JSON.stringify(initialWorkspacePaths.value),
);
const workspaceConflict = computed(
  () =>
    JSON.stringify(props.channel.workspacePaths) !== JSON.stringify(initialWorkspacePaths.value),
);
function reloadWorkspaces() {
  workspacePaths.value = [...props.channel.workspacePaths];
  initialWorkspacePaths.value = [...props.channel.workspacePaths];
}
watch(
  () => JSON.stringify(props.channel.workspacePaths),
  () => {
    if (!workspaceChanges.value) reloadWorkspaces();
  },
);
const saveWorkspaces = useMutation({
  mutationFn: () => updateChannel(props.channel.id, { workspacePaths: workspacePaths.value }),
  onSuccess: async (channel) => {
    await invalidateAll(queryClient);
    workspacePaths.value = [...channel.workspacePaths];
    initialWorkspacePaths.value = [...channel.workspacePaths];
  },
});
function submitWorkspaces() {
  if (!workspaceConflict.value && !saveWorkspaces.isPending.value) saveWorkspaces.mutate();
}
const adding = ref(false);
const deleteOpen = ref(false);
watch(
  () => props.channel.deletedAt,
  (deletedAt) => {
    if (deletedAt) {
      adding.value = false;
      deleteOpen.value = false;
    }
  },
);
const error = computed(() => rename.error.value?.message ?? remove.error.value?.message);
</script>

<template>
  <div>
    <section class="grid gap-4 border-b border-line p-4">
      <p v-if="channel.deletedAt && channel.peerAgentId" class="info-box">
        其中一方 Agent 已删除，私聊以只读方式保留。聊天历史已保留。
      </p>
      <p v-else-if="channel.deletedAt" class="info-box">
        此群聊已删除，对话以只读方式保留。聊天历史和工作文件已保留，成员 Agent 保持各自运行状态。
      </p>
      <div v-if="!editable" class="grid gap-2">
        <span class="text-sm font-medium">{{
          channel.kind === 'group' ? '群名' : channel.peerAgentId ? '私聊双方' : '频道名称'
        }}</span>
        <p class="text-sm break-words">{{ channel.name }}</p>
      </div>
      <form v-else class="grid gap-2" @submit.prevent="rename.mutate()">
        <label for="group-rename" class="text-sm font-medium">群名</label>
        <div class="flex gap-2">
          <Input id="group-rename" v-model="name" required maxlength="80" autocomplete="off" />
          <Button
            v-if="name.trim() && name.trim() !== channel.name"
            type="submit"
            variant="outline"
            :disabled="rename.isPending.value"
          >
            <LoaderCircle v-if="rename.isPending.value" class="animate-spin" />保存
          </Button>
        </div>
      </form>
      <dl class="grid grid-cols-[4.5rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-3 text-sm">
        <template v-if="external">
          <dt class="text-ink-3">平台</dt>
          <dd>{{ platformName(channel.platform) }}</dd>
        </template>
        <dt class="text-ink-3">状态</dt>
        <dd class="min-w-0">
          {{
            channel.deletedAt
              ? '已删除，历史仅供查看'
              : channel.paused
                ? '已暂停自动投递，仍可主动读取'
                : '进行中'
          }}
        </dd>
        <dt class="text-ink-3">创建</dt>
        <dd class="min-w-0">{{ creator }} · {{ formatDateTime(channel.createdAt) }}</dd>
        <template v-if="channel.deletedAt">
          <dt class="text-ink-3">删除</dt>
          <dd class="min-w-0">{{ formatDateTime(channel.deletedAt) }}</dd>
        </template>
      </dl>
      <p v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</p>
    </section>

    <section v-if="editable" class="grid gap-3 border-b border-line p-4">
      <form class="grid gap-3" @submit.prevent="submitWorkspaces">
        <WorkspacePathEditor
          id="group-details-workspaces"
          v-model="workspacePaths"
          label="群聊目录"
          :disabled="saveWorkspaces.isPending.value"
        />
        <p class="text-xs leading-relaxed text-muted-foreground">
          新增目录会追加到当前成员，新成员入群时自动获得群聊目录。移除目录、移出成员和删除群聊后，Agent
          保留各自目录，可在编辑 Agent 中移除。当前原生活动结束后应用修改。
        </p>
        <p v-if="saveWorkspaces.error.value" role="alert" class="text-xs text-destructive">
          {{ saveWorkspaces.error.value.message }}
        </p>
        <div v-if="workspaceConflict && !saveWorkspaces.isPending.value" class="grid gap-2">
          <p role="status" class="text-xs leading-relaxed text-muted-foreground">
            群目录已更新，可重新加载后继续编辑。
          </p>
          <Button type="button" variant="outline" @click="reloadWorkspaces">重新加载群目录</Button>
        </div>
        <Button
          v-if="workspaceChanges"
          type="submit"
          variant="outline"
          :disabled="saveWorkspaces.isPending.value || workspaceConflict"
        >
          <LoaderCircle v-if="saveWorkspaces.isPending.value" class="animate-spin" />保存群聊目录
        </Button>
      </form>
    </section>

    <section v-if="!channel.deletedAt" class="border-b border-line p-4">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        成员
        <span class="font-normal text-ink-3 tabular-nums">{{ members.length }}</span>
        <Button v-if="editable" variant="outline" size="xs" class="ml-auto" @click="adding = true">
          <UserPlus />添加成员
        </Button>
      </h3>
      <p v-if="editable" class="mt-1 text-xs leading-relaxed text-ink-3">
        移出成员时，会取消它在本群的待处理投递。
      </p>
      <ul class="mt-3 grid gap-0.5" :aria-label="channel.kind === 'group' ? '群成员' : '频道成员'">
        <li
          v-for="{ participant, agent, account } in members"
          :key="participant.id"
          class="group rounded-md transition-colors hover:bg-surface-hover focus-within:bg-surface-hover"
        >
          <div class="flex items-center">
            <component
              :is="agent ? 'button' : 'div'"
              :type="agent ? 'button' : undefined"
              class="flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-1.5 text-left"
              :aria-label="agent ? `查看 ${participant.displayName} 的详情` : undefined"
              @click="agent && $emit('inspect', agent.id)"
            >
              <ParticipantAvatar
                :name="participant.displayName"
                :agent="participant.kind === 'agent'"
                :identity="participant.kind === 'admin' ? undefined : participant.id"
                :status="agent && agentDisplayStatus(agent)"
              />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-[13px] font-medium">{{
                  participant.displayName
                }}</span>
                <span class="block truncate text-xs text-ink-3">
                  {{
                    agent
                      ? `${agentStatusLabels[agentDisplayStatus(agent)]} · ${agent.model}`
                      : participantLabels[participant.kind]
                  }}
                </span>
                <span
                  v-if="external && account"
                  class="block truncate text-xs text-ink-3"
                  :title="account.displayName"
                >
                  {{ account.displayName
                  }}<template v-if="account.username"> · @{{ account.username }}</template>
                </span>
              </span>
            </component>
            <Button
              v-if="editable && agent"
              variant="ghost"
              size="icon-sm"
              class="mr-1 text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 hover:text-destructive focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
              :aria-label="`将 ${participant.displayName} 移出群聊`"
              :title="`将 ${participant.displayName} 移出群聊`"
              :disabled="remove.isPending.value"
              @click="remove.mutate(agent.id)"
            >
              <UserMinus />
            </Button>
          </div>
          <AttentionControl
            v-if="external && agent && channel.kind === 'group'"
            :channel="channel"
            :agent-id="agent.id"
            :label="`${agent.name} 的注意力`"
            class="mx-2 mt-0.5 mb-2"
          />
        </li>
      </ul>
      <p
        v-if="editable && !members.some(({ participant }) => participant.kind === 'agent')"
        class="mt-3 rounded-lg border border-dashed border-line px-4 py-6 text-center text-xs text-ink-3"
      >
        添加 Agent，一起开始讨论。
      </p>
    </section>
    <section v-if="editable" class="p-4">
      <Button
        type="button"
        variant="outline"
        class="w-full text-destructive hover:bg-st-error-soft hover:text-destructive"
        @click="deleteOpen = true"
      >
        <Trash2 />删除群聊
      </Button>
    </section>
    <template v-if="editable">
      <GroupDialog v-model:open="adding" :channel="channel" />
      <DeleteGroupDialog v-model:open="deleteOpen" :channel="channel" />
    </template>
  </div>
</template>
