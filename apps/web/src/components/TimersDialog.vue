<script setup lang="ts">
import type { CreateTimer, Timer } from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { Clock3, LoaderCircle, Pause, Play, Plus, Trash2 } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { createTimer, deleteTimer, updateTimerStatus } from '@/api/isles';
import { useChannels, useDirectory, useTimers } from '@/api/queries';
import EventSourcesSection from './EventSourcesSection.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { formatDateTime } from '@/lib/format';
import {
  ruleKinds,
  ruleLabel,
  timerChannelName,
  timerStatusBadge,
  timerStatusLabels,
  timerTarget,
  type RuleKind,
} from '@/lib/timers';
import { cn } from '@/lib/utils';

/** Timers and event sources: everything that writes messages into channels by itself. */
const open = defineModel<boolean>('open', { required: true });
const queryClient = useQueryClient();
const timers = useTimers();
const channels = useChannels();
const directory = useDirectory();

const channelNames = computed(
  () =>
    new Map((channels.data.value?.channels ?? []).map((channel) => [channel.id, channel] as const)),
);
const targets = computed(() =>
  (channels.data.value?.channels ?? []).filter(
    (channel) =>
      timerTarget(channel) &&
      (!channel.agentId || directory.value.get(channel.agentId)?.lifecycle !== 'deleted'),
  ),
);
const nameOf = (timer: Timer) => {
  const channel = channelNames.value.get(timer.channelId);
  return channel ? timerChannelName(channel) : '已删除的频道';
};
const timeOf = (value: string | null) => (value ? formatDateTime(value) : '—');

const refresh = () => queryClient.invalidateQueries({ queryKey: ['timers'] });
const control = useMutation({
  mutationFn: ({ id, status }: { id: string; status: 'active' | 'paused' }) =>
    updateTimerStatus(id, status),
  onSettled: refresh,
});
const remove = useMutation({ mutationFn: (id: string) => deleteTimer(id), onSettled: refresh });

const creating = ref(false);
const blank = () => ({
  name: '',
  channelId: '',
  body: '',
  kind: 'after' as RuleKind,
  value: '',
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
const form = ref(blank());
const rule = computed(() => ruleKinds.find(({ id }) => id === form.value.kind)!);
const create = useMutation({
  mutationFn: () => {
    const { name, channelId, body, kind, value, timezone } = form.value;
    const input: CreateTimer = {
      name: name.trim(),
      channelId,
      body: body.trim(),
      [kind]: value.trim(),
      timezone: timezone.trim(),
    };
    return createTimer(input);
  },
  onSuccess: async () => {
    await refresh();
    creating.value = false;
  },
});
watch(open, (value) => {
  if (!value) return;
  create.reset();
  control.reset();
  remove.reset();
  creating.value = false;
});
function startCreating() {
  create.reset();
  form.value = { ...blank(), channelId: targets.value[0]?.id ?? '' };
  creating.value = true;
}
const error = computed(
  () => create.error.value ?? control.error.value ?? remove.error.value ?? timers.error.value,
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>定时与事件</DialogTitle>
        <DialogDescription>
          定时按时间向频道写入消息，事件源把外部系统的请求写入频道。收到消息的 Agent
          按频道规则被唤醒。
        </DialogDescription>
      </DialogHeader>
      <section aria-label="定时" class="grid gap-3">
        <div class="flex items-center gap-2">
          <h3 class="text-[13px] font-semibold">定时</h3>
          <span class="text-xs text-ink-3 tabular-nums">{{
            timers.data.value?.timers.length ?? 0
          }}</span>
          <Button
            v-if="!creating"
            variant="outline"
            size="sm"
            class="ml-auto"
            :disabled="!targets.length"
            @click="startCreating"
          >
            <Plus />新建定时
          </Button>
        </div>
        <form
          v-if="creating"
          aria-label="新建定时"
          class="grid gap-3 rounded-lg border border-line bg-surface-2 p-3"
          @submit.prevent="create.mutate()"
        >
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="grid gap-1.5">
              <Label for="timer-name">名称</Label>
              <Input
                id="timer-name"
                v-model="form.name"
                required
                maxlength="80"
                autocomplete="off"
                placeholder="例如 每日进度"
              />
            </div>
            <div class="grid gap-1.5">
              <Label for="timer-channel">目标频道</Label>
              <NativeSelect id="timer-channel" v-model="form.channelId" required>
                <option v-for="channel in targets" :key="channel.id" :value="channel.id">
                  {{ timerChannelName(channel) }}
                </option>
              </NativeSelect>
            </div>
          </div>
          <div class="grid gap-1.5">
            <Label for="timer-body">正文</Label>
            <textarea
              id="timer-body"
              v-model="form.body"
              required
              maxlength="32000"
              rows="3"
              class="min-h-16 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 md:text-sm dark:bg-input/30"
              placeholder="到点时写入频道的消息"
            />
          </div>
          <div class="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)_12rem]">
            <div class="grid gap-1.5">
              <Label for="timer-kind">规则</Label>
              <NativeSelect id="timer-kind" v-model="form.kind">
                <option v-for="kind in ruleKinds" :key="kind.id" :value="kind.id">
                  {{ kind.label }}
                </option>
              </NativeSelect>
            </div>
            <div class="grid gap-1.5">
              <Label for="timer-value">{{ rule.label }}</Label>
              <Input
                id="timer-value"
                v-model="form.value"
                required
                autocomplete="off"
                :placeholder="rule.placeholder"
              />
            </div>
            <div class="grid gap-1.5">
              <Label for="timer-timezone">时区</Label>
              <Input id="timer-timezone" v-model="form.timezone" required autocomplete="off" />
            </div>
          </div>
          <p class="text-xs text-ink-3">{{ rule.hint }}</p>
          <p v-if="create.error.value" role="alert" class="notice notice-error break-words">
            {{ create.error.value.message }}
          </p>
          <div class="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" @click="creating = false"
              >取消</Button
            >
            <Button
              type="submit"
              size="sm"
              :disabled="create.isPending.value || !form.name.trim() || !form.body.trim()"
            >
              <LoaderCircle v-if="create.isPending.value" class="animate-spin" /><Plus
                v-else
              />创建定时
            </Button>
          </div>
        </form>
        <p v-if="error && !creating" role="alert" class="notice notice-error break-words">
          {{ error.message }}
        </p>
        <div v-if="timers.isPending.value" class="flex justify-center py-6 text-ink-3">
          <LoaderCircle class="size-4 animate-spin" />
        </div>
        <div
          v-else-if="!timers.data.value?.timers.length"
          class="flex flex-col items-center rounded-lg border border-dashed border-line-strong px-4 py-8 text-center"
        >
          <Clock3 class="size-5 text-ink-3" aria-hidden="true" />
          <p class="mt-2 text-[13px] font-medium">还没有定时</p>
          <p class="mt-1 text-xs text-ink-3">新建定时，按时间向频道写入消息。</p>
        </div>
        <ul v-else aria-label="定时列表" class="grid gap-2">
          <li
            v-for="timer in timers.data.value.timers"
            :key="timer.id"
            data-testid="timer-row"
            class="grid gap-2 rounded-lg border border-line bg-surface p-3"
          >
            <div class="flex flex-wrap items-center gap-2">
              <span class="min-w-0 truncate text-[13px] font-semibold">{{ timer.name }}</span>
              <span
                :class="
                  cn(
                    'inline-flex shrink-0 rounded-full px-2 py-px text-[11px] leading-4 font-medium',
                    timerStatusBadge[timer.status],
                  )
                "
                data-testid="timer-status"
                >{{ timerStatusLabels[timer.status] }}</span
              >
              <div class="ml-auto flex shrink-0 items-center gap-1">
                <Button
                  v-if="timer.status === 'active'"
                  variant="ghost"
                  size="xs"
                  :aria-label="`暂停定时 ${timer.name}`"
                  :disabled="control.isPending.value"
                  @click="control.mutate({ id: timer.id, status: 'paused' })"
                >
                  <Pause />暂停
                </Button>
                <Button
                  v-else-if="timer.status === 'paused'"
                  variant="ghost"
                  size="xs"
                  :aria-label="`恢复定时 ${timer.name}`"
                  :disabled="control.isPending.value"
                  @click="control.mutate({ id: timer.id, status: 'active' })"
                >
                  <Play />恢复
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  class="text-st-error hover:text-st-error"
                  :aria-label="`删除定时 ${timer.name}`"
                  :disabled="remove.isPending.value"
                  @click="remove.mutate(timer.id)"
                >
                  <Trash2 />删除
                </Button>
              </div>
            </div>
            <dl
              class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs sm:grid-cols-[4.5rem_minmax(0,1fr)_4.5rem_minmax(0,1fr)]"
            >
              <dt class="text-ink-3">创建者</dt>
              <dd class="min-w-0 break-words">{{ timer.createdByName }}</dd>
              <dt class="text-ink-3">目标频道</dt>
              <dd class="min-w-0 break-words">{{ nameOf(timer) }}</dd>
              <dt class="text-ink-3">规则</dt>
              <dd class="min-w-0 break-all">{{ ruleLabel(timer) }}</dd>
              <dt class="text-ink-3">下次触发</dt>
              <dd class="min-w-0 break-words">{{ timeOf(timer.nextFireAt) }}</dd>
              <dt class="text-ink-3">上次触发</dt>
              <dd class="min-w-0 break-words">{{ timeOf(timer.lastFiredAt) }}</dd>
              <template v-if="timer.completedReason">
                <dt class="text-ink-3">结束原因</dt>
                <dd class="min-w-0 break-words">{{ timer.completedReason }}</dd>
              </template>
            </dl>
            <p class="line-clamp-2 text-xs break-words text-ink-3">{{ timer.body }}</p>
          </li>
        </ul>
      </section>
      <EventSourcesSection />
    </DialogContent>
  </Dialog>
</template>
