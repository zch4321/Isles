<script setup lang="ts">
import {
  messageKey,
  type DeliveryMode,
  type DeliveryStatus,
  type Message,
  type MessageImage,
  type OutboundStatus,
} from '@isles/contracts';
import {
  AtSign,
  Ban,
  CircleAlert,
  Check,
  Clock3,
  CornerDownRight,
  LoaderCircle,
  SquareTerminal,
} from '@lucide/vue';
import { computed, ref, type Component } from 'vue';
import { imageUrl } from '@/api/isles';
import MarkdownContent from './MarkdownContent.vue';
import ParticipantAvatar from './ParticipantAvatar.vue';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatDateTime, formatTime } from '@/lib/format';
import { mentionSegments } from '@/lib/mentions';
import { cn } from '@/lib/utils';

const props = defineProps<{
  message: Message;
  senderName: string;
  /** Stable participant ID for tinting; omitted for Admin. */
  senderIdentity: string | undefined;
  /** Continues the previous sender's group, so the avatar and name are omitted. */
  continued: boolean;
  /** Set when the message replies to something other than the message right above it. */
  reply: { label: string; targetId: string | undefined } | undefined;
  /** Names of the participants this message addresses. */
  mentions: string[];
  delivery:
    | {
        status: DeliveryStatus;
        label: string;
        mode?: DeliveryMode | undefined;
        detail?: string | undefined;
      }
    | undefined;
  highlighted: boolean;
}>();
defineEmits<{ jump: [id: string]; inspect: [] }>();

const deliveryStyles: Record<
  DeliveryStatus,
  { icon: Component; class: string; spin?: boolean; hint?: string }
> = {
  pending: { icon: Clock3, class: 'text-st-queued' },
  in_flight: { icon: LoaderCircle, class: 'text-st-running', spin: true },
  seen: { icon: Check, class: 'text-ink-3' },
  folded: { icon: Clock3, class: 'text-ink-3' },
  dropped: { icon: Ban, class: 'text-ink-3' },
  rejected: { icon: CircleAlert, class: 'text-st-error' },
  unknown: {
    icon: CircleAlert,
    class: 'text-attention-ink',
    hint: '投递结果待核对，请在执行记录里确认是否已送达。',
  },
};
const style = computed(() => {
  const delivery = props.delivery;
  if (!delivery) return undefined;
  const base = deliveryStyles[delivery.status];
  return delivery.status === 'in_flight' && delivery.mode === 'steer'
    ? { ...base, class: 'text-st-steering', hint: '正在向当前执行追加消息。' }
    : base;
});
const title = computed(
  () => [props.delivery?.detail, style.value?.hint].filter(Boolean).join('\n') || undefined,
);
const outboundLabels: Record<OutboundStatus, string> = {
  queued: '发送中',
  sending: '发送中',
  retrying: '发送中',
  sent: '已发出',
  failed: '发送失败',
  unknown: '需要处理',
};
const segments = computed(() => mentionSegments(props.message.body, props.mentions));
const selectedImage = ref<MessageImage>();
</script>

<template>
  <article
    :id="`message-${messageKey(message)}`"
    :data-sender="message.senderKind"
    :aria-label="`${senderName}的消息`"
    :class="
      cn(
        'group relative -mx-2 flex gap-3 rounded-lg px-2 transition-colors duration-500',
        message.senderKind === 'admin' ? 'hover:bg-transparent' : 'hover:bg-surface-2/70',
        continued ? 'py-0.5' : 'mt-3 pt-1.5 pb-0.5',
        highlighted && 'bg-primary/10 hover:bg-primary/10',
      )
    "
  >
    <div class="w-8 shrink-0">
      <ParticipantAvatar v-if="!continued" :name="senderName" :identity="senderIdentity" />
      <time
        v-else
        :datetime="message.createdAt"
        class="block pt-[3px] text-right text-[10px] leading-5 text-ink-3 tabular-nums opacity-0 group-hover:opacity-100"
        >{{ formatTime(message.createdAt) }}</time
      >
    </div>
    <div
      :class="
        cn(
          'min-w-0 flex-1',
          // The human's words get a quiet panel; Agent replies stay open text.
          message.senderKind === 'admin' && 'rounded-lg bg-surface-2 px-3 py-2',
        )
      "
    >
      <div v-if="!continued" class="flex items-baseline gap-2">
        <span class="font-semibold">{{ senderName }}</span>
        <time
          :datetime="message.createdAt"
          :title="formatDateTime(message.createdAt)"
          class="text-xs text-ink-3 tabular-nums"
          >{{ formatTime(message.createdAt) }}</time
        >
      </div>
      <button
        v-if="reply"
        type="button"
        class="my-0.5 flex max-w-full items-center gap-1.5 border-l-2 border-(--blue-300) pl-2 text-xs text-ink-3 enabled:hover:text-ink"
        :disabled="!reply.targetId"
        @click="reply.targetId && $emit('jump', reply.targetId)"
      >
        <CornerDownRight class="size-3 shrink-0" aria-hidden="true" />
        <span class="truncate">回复 {{ reply.label }}</span>
      </button>
      <template v-if="message.senderKind === 'agent'">
        <p v-if="mentions.length" class="mt-0.5 flex flex-wrap items-center gap-1 text-xs">
          <AtSign class="size-3 text-ink-3" aria-label="提及" />
          <span v-for="name in mentions" :key="name" class="mention">@{{ name }}</span>
        </p>
        <MarkdownContent v-if="message.body" :source="message.body" class="mt-0.5 text-[15px]" />
      </template>
      <p
        v-else-if="message.body"
        class="mt-0.5 text-[15px] leading-[1.7] whitespace-pre-wrap [overflow-wrap:anywhere]"
      >
        <template v-for="(segment, index) in segments" :key="index"
          ><span v-if="segment.mention" class="mention">{{ segment.text }}</span
          ><template v-else>{{ segment.text }}</template></template
        >
      </p>
      <div v-if="message.images.length" class="mt-2 flex flex-wrap gap-2" aria-label="消息图片">
        <button
          v-for="image in message.images"
          :key="image.id"
          type="button"
          :aria-label="`查看图片 ${image.name}`"
          class="overflow-hidden rounded-lg border border-line bg-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          @click="selectedImage = image"
        >
          <img
            :src="imageUrl(image.channelId, image.id)"
            :alt="image.name"
            :width="image.width"
            :height="image.height"
            loading="lazy"
            class="h-36 w-36 max-w-full object-contain"
          />
        </button>
      </div>
      <Dialog
        v-if="selectedImage"
        :open="true"
        @update:open="!$event && (selectedImage = undefined)"
      >
        <DialogContent class="max-h-[calc(100dvh-2rem)] max-w-4xl overflow-y-auto">
          <div class="min-w-0 pr-8">
            <DialogTitle class="break-words">{{ selectedImage.name }}</DialogTitle>
            <DialogDescription>
              {{ selectedImage.width }} × {{ selectedImage.height }}
            </DialogDescription>
          </div>
          <img
            :src="imageUrl(selectedImage.channelId, selectedImage.id)"
            :alt="selectedImage.name"
            class="mx-auto max-h-[70dvh] max-w-full object-contain"
          />
          <a
            :href="imageUrl(selectedImage.channelId, selectedImage.id)"
            target="_blank"
            rel="noopener noreferrer"
            class="justify-self-start text-sm font-medium text-primary-ink hover:underline"
            >打开原图</a
          >
        </DialogContent>
      </Dialog>
      <div
        v-if="delivery && style"
        :class="cn('mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs', style.class)"
        :title="title"
      >
        <component
          :is="style.icon"
          :class="cn('size-3.5', style.spin && 'animate-spin')"
          aria-hidden="true"
        />{{ delivery.label }}
        <button
          v-if="delivery.status === 'unknown' || delivery.status === 'rejected'"
          type="button"
          class="inline-flex items-center gap-1 rounded-sm border border-line-strong bg-surface px-1.5 py-0.5 font-medium text-ink hover:bg-surface-hover"
          @click="$emit('inspect')"
        >
          <SquareTerminal class="size-3" aria-hidden="true" />查看执行记录
        </button>
      </div>
      <p
        v-if="message.outbound"
        :title="message.outbound.error ?? undefined"
        class="mt-1 text-xs"
        :class="message.outbound.status === 'failed' ? 'text-st-error' : 'text-ink-3'"
      >
        {{ outboundLabels[message.outbound.status] }}
      </p>
    </div>
  </article>
</template>
