<script setup lang="ts">
import { messageKey, type MessageRef, type PendingItem } from '@isles/contracts';
import { ArrowUpRight, Check, Inbox, LoaderCircle, RefreshCw, X } from '@lucide/vue';
import { computed } from 'vue';
import {
  useAccountControl,
  useAccounts,
  useChannels,
  useDirectory,
  usePending,
  useResolvePending,
  useRetryOutbound,
} from '@/api/queries';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatDateTime } from '@/lib/format';
import type { AgentFocus } from '@/lib/navigation';

const props = defineProps<{ agentId: string | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{
  channel: [reference: MessageRef];
  agent: [agentId: string, focus: AgentFocus];
  showAll: [];
}>();

const pending = usePending();
const directory = useDirectory();
const accounts = useAccounts();
const channels = useChannels();
const retry = useRetryOutbound();
const reconnect = useAccountControl();
const resolve = useResolvePending();
const busy = computed(
  () => retry.isPending.value || reconnect.isPending.value || resolve.isPending.value,
);
const actionError = computed(
  () => retry.error.value ?? reconnect.error.value ?? resolve.error.value,
);
const accountNames = computed(
  () => new Map(accounts.data.value?.accounts.map(({ id, displayName }) => [id, displayName])),
);
const channelNames = computed(
  () => new Map(channels.data.value?.channels.map(({ id, name }) => [id, name])),
);
const items = computed(() =>
  (pending.data.value?.items ?? [])
    .toReversed()
    .filter((item) => !props.agentId || item.agentId === props.agentId),
);

function title(item: PendingItem) {
  switch (item.type) {
    case 'question':
      return '等待回答';
    case 'delivery':
      return item.status === 'rejected' ? '投递失败' : '投递待核对';
    case 'run':
      return '执行待核对';
    case 'outbound':
      return item.status === 'failed' ? '发送失败' : '发送待核对';
    case 'account':
      return '账号已断开';
  }
}
function key(item: PendingItem) {
  if (item.type === 'question') return item.questionId;
  if (item.type === 'run') return item.runId;
  if (item.type === 'account') return item.accountId;
  return `${item.type}:${item.agentId}:${messageKey(item)}`;
}
function jump(item: PendingItem) {
  open.value = false;
  if (item.type === 'question')
    emit('agent', item.agentId, { kind: 'question', id: item.questionId });
  else if (item.type === 'run') emit('agent', item.agentId, { kind: 'run', id: item.runId });
  else if (item.type === 'account')
    emit('agent', item.agentId, { kind: 'account', id: item.accountId });
  else emit('channel', item);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[calc(100dvh-2rem)] max-w-xl grid-rows-[auto_minmax(0,1fr)]">
      <DialogHeader class="pr-8">
        <DialogTitle>待处理</DialogTitle>
        <DialogDescription>回答问题、核对消息和执行结果，或恢复平台连接。</DialogDescription>
      </DialogHeader>
      <div class="min-h-0 space-y-3 overflow-y-auto pr-1">
        <div v-if="agentId" class="flex items-center justify-between gap-2 text-xs text-ink-3">
          <span>{{ directory.get(agentId)?.name ?? 'Agent' }}</span>
          <Button variant="ghost" size="xs" @click="emit('showAll')">查看全部</Button>
        </div>
        <p
          v-if="pending.isPending.value"
          role="status"
          class="flex items-center gap-2 py-4 text-sm text-ink-3"
        >
          <LoaderCircle class="size-4 animate-spin" />正在载入待处理事项…
        </p>
        <div
          v-else-if="pending.error.value"
          role="alert"
          class="grid justify-items-start gap-2 text-sm text-st-error"
        >
          <p>{{ pending.error.value.message }}</p>
          <Button variant="outline" size="sm" @click="pending.refetch()">重新加载</Button>
        </div>
        <div
          v-else-if="!items.length"
          class="grid justify-items-center gap-2 rounded-xl border border-dashed border-line p-8 text-sm text-ink-3"
        >
          <Inbox class="size-5" aria-hidden="true" />当前事项均已处理。
        </div>
        <ul v-else aria-label="待处理事项" class="space-y-2">
          <li
            v-for="item in items"
            :key="key(item)"
            class="grid gap-2 rounded-lg border border-line bg-surface-2 p-3"
          >
            <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h3 class="font-medium text-ink">{{ title(item) }}</h3>
              <time :datetime="item.createdAt" class="text-[11px] text-ink-3">{{
                formatDateTime(item.createdAt)
              }}</time>
            </div>
            <p class="text-xs break-words text-ink-2">
              {{ directory.get(item.agentId)?.name ?? 'Agent' }}
              <template v-if="'channelId' in item">
                · {{ channelNames.get(item.channelId) ?? '频道' }} · #{{ item.seq }}</template
              >
              <template v-if="item.type === 'account'">
                · {{ accountNames.get(item.accountId) ?? '外部账号' }}</template
              >
            </p>
            <p v-if="'error' in item && item.error" class="text-xs break-words text-ink-3">
              {{ item.error }}
            </p>
            <div class="flex flex-wrap gap-2">
              <Button
                v-if="item.type === 'outbound'"
                variant="outline"
                size="xs"
                :disabled="busy"
                @click="retry.mutate(item)"
                ><RefreshCw />{{ item.status === 'failed' ? '重试' : '重新发送' }}</Button
              >
              <Button
                v-if="item.type === 'outbound' && item.status === 'unknown'"
                variant="outline"
                size="xs"
                :disabled="busy"
                @click="resolve.mutate({ kind: 'outbound-sent', ref: item })"
                ><Check />确认已发出</Button
              >
              <template v-if="item.type === 'delivery'">
                <Button
                  variant="outline"
                  size="xs"
                  :disabled="busy"
                  @click="
                    resolve.mutate({
                      kind: 'delivery',
                      ref: item,
                      agentId: item.agentId,
                      action: 'redeliver',
                    })
                  "
                  ><RefreshCw />重新投递</Button
                >
                <Button
                  variant="outline"
                  size="xs"
                  :disabled="busy"
                  @click="
                    resolve.mutate({
                      kind: 'delivery',
                      ref: item,
                      agentId: item.agentId,
                      action: 'dismiss',
                    })
                  "
                  ><X />忽略</Button
                >
              </template>
              <Button
                v-if="item.type === 'run'"
                variant="outline"
                size="xs"
                :disabled="busy"
                @click="resolve.mutate({ kind: 'run', agentId: item.agentId, runId: item.runId })"
                ><Check />标记已结束</Button
              >
              <Button
                v-if="item.type === 'account'"
                variant="outline"
                size="xs"
                :disabled="busy"
                @click="reconnect.mutate({ id: item.accountId, action: 'enable' })"
                ><RefreshCw />重新连接</Button
              >
              <Button variant="ghost" size="xs" @click="jump(item)">
                <ArrowUpRight />{{
                  item.type === 'question'
                    ? '查看问题'
                    : item.type === 'run'
                      ? '查看执行'
                      : item.type === 'account'
                        ? '查看账号'
                        : '查看消息'
                }}
              </Button>
            </div>
          </li>
        </ul>
        <p v-if="actionError" role="alert" class="text-xs text-st-error">
          {{ actionError.message }}
        </p>
      </div>
    </DialogContent>
  </Dialog>
</template>
