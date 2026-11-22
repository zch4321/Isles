<script setup lang="ts">
import type { AttentionInput, ChannelRef } from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { computed } from 'vue';
import { updateAttention } from '@/api/isles';
import { useAttention } from '@/api/queries';
import { NativeSelect } from '@/components/ui/native-select';
import { formatDateTime } from '@/lib/format';

const props = defineProps<{ channel: ChannelRef; agentId: string; label: string }>();
const client = useQueryClient();
const attention = useAttention();
const current = computed(() =>
  attention.data.value?.attention.find(
    (setting) => setting.channelId === props.channel.id && setting.agentId === props.agentId,
  ),
);
const durations = [1, 4, 24];
const save = useMutation({
  mutationFn: ({ input }: { selection: string; input: AttentionInput }) =>
    updateAttention(props.channel.id, props.agentId, input),
  onSuccess: () => client.invalidateQueries({ queryKey: ['attention'] }),
});
const choice = computed(() =>
  save.isPending.value
    ? save.variables.value?.selection
    : current.value?.level === 'mentions'
      ? 'current'
      : 'all',
);

function apply(value: string | undefined) {
  if (save.isPending.value || value === undefined || value === 'current') return;
  const input: AttentionInput =
    value === 'all'
      ? { level: 'all' }
      : {
          level: 'mentions',
          until: new Date(Date.now() + Number(value) * 3_600_000).toISOString(),
        };
  save.mutate({ selection: value, input });
}
</script>

<template>
  <p v-if="channel.kind === 'direct'" class="text-xs text-ink-3">全部唤醒</p>
  <div v-else class="grid gap-1.5">
    <NativeSelect
      :model-value="choice"
      :aria-label="label"
      :disabled="attention.isPending.value || save.isPending.value"
      class="[&_select]:h-8 [&_select]:bg-surface [&_select]:text-xs"
      @update:model-value="apply"
    >
      <option v-if="current?.until" value="current" disabled>
        仅提及 · 至 {{ formatDateTime(current.until) }}
      </option>
      <option value="all">全部唤醒</option>
      <option v-for="hours in durations" :key="hours" :value="String(hours)">
        仅提及 · {{ hours }} 小时
      </option>
    </NativeSelect>
    <p v-if="save.isPending.value" role="status" class="text-xs text-ink-3">正在保存…</p>
    <p
      v-if="save.error.value || attention.error.value"
      role="alert"
      class="text-xs break-words text-st-error"
    >
      {{ (save.error.value ?? attention.error.value)?.message }}
    </p>
  </div>
</template>
