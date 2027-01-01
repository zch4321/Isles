<script setup lang="ts">
import { messageKey, type Delivery, type Message, type MessageImage } from '@isles/contracts';
import { AtSign, CornerDownRight } from '@lucide/vue';
import { computed, ref, inject } from 'vue';
import {
  comparisonId,
  openComparison,
  openReference,
  openRun,
  citeMessage,
} from '@/lib/collaboration';
import { Button } from '@/components/ui/button';
import { Reply } from '@lucide/vue';
import { imageUrl } from '@/api/isles';
import MarkdownContent from './MarkdownContent.vue';
import MessageOutbound from './MessageOutbound.vue';
import MessageReceipt from './MessageReceipt.vue';
import ParticipantAvatar from './ParticipantAvatar.vue';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { formatDateTime, formatTime } from '@/lib/format';
import type { Directory } from '@/lib/channels';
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
  directory: Directory;
  highlighted: boolean;
}>();
defineEmits<{ jump: [id: string]; inspect: [delivery: Delivery] }>();
const segments = computed(() => mentionSegments(props.message.body, props.mentions));
const selectedImage = ref<MessageImage>();
const compare = inject(openComparison, undefined);
const locate = inject(openReference, undefined);
const inspect = inject(openRun, undefined);
const cite = inject(citeMessage, undefined);
const comparison = computed(() =>
  props.message.senderKind === 'admin' ? comparisonId(props.message.clientId) : undefined,
);
</script>

<template>
  <article
    :id="`message-${messageKey(message)}`"
    :data-sender="message.senderKind"
    tabindex="-1"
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
      <ParticipantAvatar
        v-if="!continued"
        :name="senderName"
        :agent="message.senderKind === 'agent'"
        :identity="senderIdentity"
      />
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
        <span
          v-if="message.senderKind === 'timer' || message.senderKind === 'event'"
          data-testid="source-badge"
          class="shrink-0 self-center rounded bg-surface-2 px-1.5 text-[10px] leading-4 font-semibold text-ink-2"
          >{{ message.senderKind === 'timer' ? '定时' : '事件' }}</span
        >
        <time
          :datetime="message.createdAt"
          :title="formatDateTime(message.createdAt)"
          class="text-xs text-ink-3 tabular-nums"
          >{{ formatTime(message.createdAt) }}</time
        >
      </div>
      <Button
        v-if="cite?.enabled()"
        variant="outline"
        size="icon-xs"
        class="message-reply absolute top-1 right-2 bg-surface shadow-1 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
        :aria-label="'引用消息 #' + message.seq"
        @click="cite.reply(message)"
      >
        <Reply />
      </Button>
      <div v-if="message.sourceMeta?.turnEnd" class="flex gap-4 text-xs text-primary-ink">
        <Button variant="link" size="inline" @click="locate?.(message.sourceMeta.turnEnd)">
          原消息 #{{ message.sourceMeta.turnEnd.seq }}
        </Button>
        <Button
          variant="link"
          size="inline"
          @click="inspect?.(message.sourceMeta.turnEnd.agentId, message.sourceMeta.turnEnd.runId)"
        >
          查看对应执行
        </Button>
      </div>
      <Button
        v-if="comparison && compare"
        size="xs"
        variant="secondary"
        class="my-1 rounded-md bg-primary-soft px-2 py-1 text-xs text-primary-ink"
        @click="compare(comparison)"
      >
        对照回复 ↗
      </Button>
      <span
        v-if="message.sourceMeta?.important"
        class="my-1 inline-block rounded-md bg-primary-soft px-2 py-1 text-xs text-primary-ink"
        >重要告知</span
      >
      <span
        v-if="message.sourceMeta?.waitingFor"
        class="my-1 inline-block rounded-md bg-attention-soft px-2 py-1 text-xs text-attention-ink"
        >{{
          message.sourceMeta.waitingFor.reason
            ? '等待 ' +
              (directory.get(message.sourceMeta.waitingFor.agentId)?.name ?? '成员') +
              ' · ' +
              message.sourceMeta.waitingFor.reason
            : '等待结束'
        }}</span
      >
      <p
        v-if="message.sourceMeta?.scheduledAt"
        data-testid="source-meta"
        class="mt-0.5 text-xs text-ink-3"
      >
        预定 {{ formatDateTime(message.sourceMeta.scheduledAt)
        }}<template v-if="message.sourceMeta.missed">
          · 合并错过的 {{ message.sourceMeta.missed }} 次</template
        >
      </p>
      <p
        v-if="message.sourceMeta?.type"
        data-testid="source-type"
        class="mt-0.5 text-xs text-ink-3"
      >
        事件类型 {{ message.sourceMeta.type }}
      </p>
      <Button
        v-if="reply"
        variant="link"
        size="inline"
        type="button"
        class="my-0.5 flex max-w-full rounded-none items-center gap-1.5 border-l-2 border-(--blue-300) pl-2 text-xs text-ink-3 enabled:hover:text-ink"
        :disabled="!reply.targetId"
        @click="reply.targetId && $emit('jump', reply.targetId)"
      >
        <CornerDownRight class="size-3 shrink-0" aria-hidden="true" />
        <span class="truncate">回复 {{ reply.label }}</span>
      </Button>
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
      <MessageReceipt
        v-if="message.deliveries?.length"
        :deliveries="message.deliveries"
        :directory="directory"
        @inspect="$emit('inspect', $event)"
      />
      <MessageOutbound
        v-if="message.outbound && message.senderKind === 'agent'"
        :outbound="message.outbound"
      />
    </div>
  </article>
</template>
