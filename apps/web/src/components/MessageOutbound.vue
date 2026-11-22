<script setup lang="ts">
import type { OutboundMessage, OutboundStatus } from '@isles/contracts';
import { LoaderCircle, RefreshCw } from '@lucide/vue';
import { useRetryOutbound } from '@/api/queries';
import { Button } from '@/components/ui/button';

defineProps<{ outbound: OutboundMessage }>();
const retry = useRetryOutbound();
const labels: Record<OutboundStatus, string> = {
  queued: '发送中',
  sending: '发送中',
  retrying: '发送中',
  sent: '已发出',
  failed: '发送失败',
  unknown: '需处理',
};
</script>

<template>
  <div
    class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
    :class="
      outbound.status === 'failed'
        ? 'text-st-error'
        : outbound.status === 'unknown'
          ? 'text-attention-ink'
          : 'text-ink-3'
    "
  >
    <span>{{ labels[outbound.status] }}</span>
    <span
      v-if="outbound.error && (outbound.status === 'failed' || outbound.status === 'unknown')"
      class="break-words text-ink-3"
      >{{ outbound.error }}</span
    >
    <Button
      v-if="outbound.status === 'failed'"
      variant="outline"
      size="xs"
      :disabled="retry.isPending.value"
      @click="retry.mutate(outbound)"
    >
      <LoaderCircle v-if="retry.isPending.value" class="animate-spin" /><RefreshCw v-else />重试
    </Button>
    <p
      v-if="retry.error.value && outbound.status === 'failed'"
      role="alert"
      class="w-full text-st-error"
    >
      {{ retry.error.value.message }}
    </p>
  </div>
</template>
