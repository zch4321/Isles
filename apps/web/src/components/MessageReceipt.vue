<script setup lang="ts">
import type { Delivery } from '@isles/contracts';
import { ChevronDown, CircleAlert } from '@lucide/vue';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { computed, ref } from 'vue';
import type { Directory } from '@/lib/channels';
import { receiptLabel } from '@/lib/format';

const props = defineProps<{ deliveries: Delivery[]; directory: Directory }>();
const emit = defineEmits<{ inspect: [delivery: Delivery] }>();
const open = ref(false);
function deliveryMode(d: Delivery) {
  if (d.status === 'folded') return '已折叠';
  if (d.status === 'dropped') return '已取消';
  if (d.status === 'pending') return '排队中';
  if (d.status === 'in_flight') return '投递中';
  if (d.mode === 'mcp') return '主动读取';
  if (d.steerId) return '已追加';
  return d.status === 'seen' ? '已接收' : '';
}
const rows = computed(() =>
  props.deliveries.map((delivery) => ({
    delivery,
    name: props.directory.get(delivery.agentId)?.name ?? 'Agent',
    label: receiptLabel(delivery.status),
  })),
);
const seen = computed(() => rows.value.filter(({ label }) => label === '已读').length);
const attention = computed(() => rows.value.some(({ label }) => label === '需处理'));
const one = computed(() => (rows.value.length === 1 ? rows.value[0] : undefined));

function inspect(delivery: Delivery) {
  open.value = false;
  emit('inspect', delivery);
}
</script>

<template>
  <div
    class="mt-1 flex items-center gap-2 text-xs"
    :class="attention ? 'text-attention-ink' : 'text-ink-3'"
  >
    <template v-if="one">
      <button
        v-if="attention"
        type="button"
        class="inline-flex items-center gap-1 font-medium hover:underline"
        :title="one.delivery.reason ?? undefined"
        @click="inspect(one.delivery)"
      >
        <CircleAlert class="size-3.5" aria-hidden="true" />需处理
      </button>
      <button
        v-else-if="one.delivery.runId && one.delivery.status !== 'folded'"
        class="text-ink-3 hover:underline"
        @click="inspect(one.delivery)"
      >
        {{ one.label }} · {{ deliveryMode(one.delivery) }} · 查看执行
      </button>
      <span v-else>{{ one.label }} · {{ deliveryMode(one.delivery) }}</span>
    </template>
    <PopoverRoot v-else v-model:open="open">
      <PopoverTrigger
        class="inline-flex items-center gap-1 rounded-sm font-medium underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <CircleAlert v-if="attention" class="size-3.5" aria-hidden="true" />
        已读 {{ seen }}/{{ rows.length
        }}<span v-if="attention" class="sr-only">，含需处理投递</span>
        <ChevronDown class="size-3" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          :side-offset="6"
          class="z-50 max-h-[45dvh] w-[min(17rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-line bg-surface p-3 text-xs shadow-3"
        >
          <p class="mb-2 font-semibold text-ink">成员已读状态</p>
          <ul class="space-y-2" aria-label="成员已读状态">
            <li v-for="row in rows" :key="row.delivery.agentId" class="border-t border-line pt-2">
              <div class="flex items-start justify-between gap-3">
                <span class="font-medium break-words text-ink">{{ row.name }}</span>
                <button
                  v-if="row.label === '需处理'"
                  type="button"
                  class="shrink-0 font-medium text-attention-ink hover:underline"
                  :aria-label="`处理 ${row.name} 的投递`"
                  @click="inspect(row.delivery)"
                >
                  需处理
                </button>
                <span v-else class="shrink-0 text-ink-3"
                  >{{ row.label }} · {{ deliveryMode(row.delivery) }}</span
                >
              </div>
              <button
                v-if="row.delivery.runId && row.delivery.status !== 'folded'"
                class="mt-1 text-primary-ink hover:underline"
                @click="inspect(row.delivery)"
              >
                查看对应执行
              </button>
              <p
                v-if="row.label === '需处理' && row.delivery.reason"
                class="mt-1 break-words text-ink-3"
              >
                {{ row.delivery.reason }}
              </p>
            </li>
          </ul>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
  </div>
</template>
