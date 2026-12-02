<script setup lang="ts">
import type { EventSource } from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import {
  Check,
  Copy,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
} from '@lucide/vue';
import { computed, onBeforeUnmount, ref } from 'vue';
import {
  createEventSource,
  deleteEventSource,
  rotateEventSource,
  updateEventSourceStatus,
} from '@/api/isles';
import { useChannels, useDirectory, useEventSources } from '@/api/queries';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { eventSourceStatusBadge, eventSourceStatusLabels } from '@/lib/event-sources';
import { formatDateTime } from '@/lib/format';
import { timerChannelName, timerTarget } from '@/lib/timers';
import { cn } from '@/lib/utils';

/** Event sources turn HTTP requests from other systems into channel messages. */
const queryClient = useQueryClient();
const sources = useEventSources();
const channels = useChannels();
const directory = useDirectory();

const enabled = computed(() => sources.data.value?.enabled ?? false);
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
const nameOf = (source: EventSource) => {
  const channel = channelNames.value.get(source.channelId);
  return channel ? timerChannelName(channel) : '已删除的频道';
};

const refresh = () => queryClient.invalidateQueries({ queryKey: ['event_sources'] });
const copied = ref(false);
/** The address is shown once, right after it is created or replaced. */
const revealed = ref<{ id: string; name: string; url: string }>();
const reveal = (source: { id: string; name: string; url: string }) => {
  revealed.value = { id: source.id, name: source.name, url: source.url };
  copied.value = false;
};

const creating = ref(false);
const form = ref({ name: '', channelId: '' });
const create = useMutation({
  mutationFn: () =>
    createEventSource({ name: form.value.name.trim(), channelId: form.value.channelId }),
  onSuccess: async (source) => {
    reveal(source);
    await refresh();
    creating.value = false;
  },
});
const control = useMutation({
  mutationFn: ({ id, status }: { id: string; status: 'active' | 'disabled' }) =>
    updateEventSourceStatus(id, status),
  onSettled: refresh,
});
const rotate = useMutation({
  mutationFn: (id: string) => rotateEventSource(id),
  onSuccess: reveal,
  onSettled: refresh,
});
const remove = useMutation({
  mutationFn: (id: string) => deleteEventSource(id),
  onSuccess: (_result, id) => {
    if (revealed.value?.id === id) revealed.value = undefined;
  },
  onSettled: refresh,
});

function startCreating() {
  create.reset();
  form.value = { name: '', channelId: targets.value[0]?.id ?? '' };
  creating.value = true;
}

const copyError = ref('');
let reset: ReturnType<typeof setTimeout> | undefined;
async function copy() {
  try {
    await navigator.clipboard.writeText(revealed.value!.url);
    copyError.value = '';
    copied.value = true;
    clearTimeout(reset);
    reset = setTimeout(() => (copied.value = false), 1500);
  } catch {
    copyError.value = '复制失败，请手动选择地址。';
  }
}
onBeforeUnmount(() => clearTimeout(reset));

const error = computed(
  () =>
    create.error.value ??
    control.error.value ??
    rotate.error.value ??
    remove.error.value ??
    sources.error.value,
);
const busy = computed(
  () => control.isPending.value || rotate.isPending.value || remove.isPending.value,
);
</script>

<template>
  <section aria-label="事件源" class="grid gap-3 border-t border-line pt-4">
    <div class="flex items-center gap-2">
      <h3 class="text-[13px] font-semibold">事件源</h3>
      <span class="text-xs text-ink-3 tabular-nums">{{
        sources.data.value?.sources.length ?? 0
      }}</span>
      <Button
        v-if="!creating"
        variant="outline"
        size="sm"
        class="ml-auto"
        :disabled="!enabled || !targets.length"
        @click="startCreating"
      >
        <Plus />新建事件源
      </Button>
    </div>
    <p class="text-xs text-ink-3">
      事件源提供一个接收 HTTP 请求的地址，外部系统发来的请求写入目标频道，收到消息的 Agent
      按频道规则被唤醒。
    </p>
    <p
      v-if="sources.data.value && !enabled"
      data-testid="events-disabled"
      class="notice notice-info break-words"
    >
      开启事件接收后可以创建事件源。在 config.toml 的 [events] 中设置 listen 与 public_url，重启
      Isles 后生效。
    </p>
    <form
      v-if="creating"
      aria-label="新建事件源"
      class="grid gap-3 rounded-lg border border-line bg-surface-2 p-3"
      @submit.prevent="create.mutate()"
    >
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="grid gap-1.5">
          <Label for="event-source-name">名称</Label>
          <Input
            id="event-source-name"
            v-model="form.name"
            required
            maxlength="80"
            autocomplete="off"
            placeholder="例如 GitHub"
          />
        </div>
        <div class="grid gap-1.5">
          <Label for="event-source-channel">目标频道</Label>
          <NativeSelect id="event-source-channel" v-model="form.channelId" required>
            <option v-for="channel in targets" :key="channel.id" :value="channel.id">
              {{ timerChannelName(channel) }}
            </option>
          </NativeSelect>
        </div>
      </div>
      <p v-if="create.error.value" role="alert" class="notice notice-error break-words">
        {{ create.error.value.message }}
      </p>
      <div class="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" @click="creating = false">取消</Button>
        <Button type="submit" size="sm" :disabled="create.isPending.value || !form.name.trim()">
          <LoaderCircle v-if="create.isPending.value" class="animate-spin" /><Plus
            v-else
          />创建事件源
        </Button>
      </div>
    </form>
    <div
      v-if="revealed"
      role="status"
      data-testid="event-source-url-panel"
      class="grid gap-2 rounded-lg border border-line bg-surface-2 p-3"
    >
      <p class="text-xs font-medium">{{ revealed.name }} 的接收地址</p>
      <div class="flex items-center gap-1">
        <Input
          readonly
          :model-value="revealed.url"
          aria-label="接收地址"
          data-testid="event-source-url"
          class="font-mono text-xs"
          @focus="($event.target as HTMLInputElement).select()"
        />
        <Button variant="outline" size="sm" aria-label="复制接收地址" @click="copy">
          <Check v-if="copied" /><Copy v-else />{{ copied ? '已复制' : '复制' }}
        </Button>
      </div>
      <p class="text-xs text-ink-3">请现在复制这个地址，之后可以轮换生成新地址。</p>
      <p v-if="copyError" role="alert" class="text-xs text-st-error">{{ copyError }}</p>
      <div class="flex justify-end">
        <Button variant="ghost" size="xs" @click="revealed = undefined">完成</Button>
      </div>
    </div>
    <p v-if="error && !creating" role="alert" class="notice notice-error break-words">
      {{ error.message }}
    </p>
    <div v-if="sources.isPending.value" class="flex justify-center py-6 text-ink-3">
      <LoaderCircle class="size-4 animate-spin" />
    </div>
    <div
      v-else-if="!sources.data.value?.sources.length"
      class="flex flex-col items-center rounded-lg border border-dashed border-line-strong px-4 py-8 text-center"
    >
      <Webhook class="size-5 text-ink-3" aria-hidden="true" />
      <p class="mt-2 text-[13px] font-medium">还没有事件源</p>
      <p class="mt-1 text-xs text-ink-3">新建事件源，把外部系统的请求写入频道。</p>
    </div>
    <ul v-else aria-label="事件源列表" class="grid gap-2">
      <li
        v-for="source in sources.data.value.sources"
        :key="source.id"
        data-testid="event-source-row"
        class="grid gap-2 rounded-lg border border-line bg-surface p-3"
      >
        <div class="flex flex-wrap items-center gap-2">
          <span class="min-w-0 truncate text-[13px] font-semibold">{{ source.name }}</span>
          <span
            :class="
              cn(
                'inline-flex shrink-0 rounded-full px-2 py-px text-[11px] leading-4 font-medium',
                eventSourceStatusBadge[source.status],
              )
            "
            data-testid="event-source-status"
            >{{ eventSourceStatusLabels[source.status] }}</span
          >
          <div class="ml-auto flex shrink-0 items-center gap-1">
            <Button
              v-if="source.status === 'active'"
              variant="ghost"
              size="xs"
              :aria-label="`停用事件源 ${source.name}`"
              :disabled="busy"
              @click="control.mutate({ id: source.id, status: 'disabled' })"
            >
              <Pause />停用
            </Button>
            <Button
              v-else
              variant="ghost"
              size="xs"
              :aria-label="`启用事件源 ${source.name}`"
              :disabled="busy"
              @click="control.mutate({ id: source.id, status: 'active' })"
            >
              <Play />启用
            </Button>
            <Button
              variant="ghost"
              size="xs"
              :aria-label="`轮换事件源 ${source.name} 的地址`"
              :disabled="busy || !enabled"
              @click="rotate.mutate(source.id)"
            >
              <RefreshCw />轮换
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class="text-st-error hover:text-st-error"
              :aria-label="`删除事件源 ${source.name}`"
              :disabled="busy"
              @click="remove.mutate(source.id)"
            >
              <Trash2 />删除
            </Button>
          </div>
        </div>
        <dl
          class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs sm:grid-cols-[4.5rem_minmax(0,1fr)_4.5rem_minmax(0,1fr)]"
        >
          <dt class="text-ink-3">创建者</dt>
          <dd class="min-w-0 break-words">{{ source.createdByName }}</dd>
          <dt class="text-ink-3">目标频道</dt>
          <dd class="min-w-0 break-words">{{ nameOf(source) }}</dd>
          <dt class="text-ink-3">最近接收</dt>
          <dd class="min-w-0 break-words" data-testid="event-source-received">
            {{ source.lastReceivedAt ? formatDateTime(source.lastReceivedAt) : '—' }}
          </dd>
          <template v-if="source.disabledReason">
            <dt class="text-ink-3">停用原因</dt>
            <dd class="min-w-0 break-words">{{ source.disabledReason }}</dd>
          </template>
        </dl>
      </li>
    </ul>
  </section>
</template>
