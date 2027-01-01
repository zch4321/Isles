<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Message } from '@isles/contracts';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { fetchNewerMessages, sendMessage, imageUrl } from '@/api/isles';
import { formatTime, errorMessage } from '@/lib/format';
import { Send } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import MarkdownContent from './MarkdownContent.vue';
const props = defineProps<{ question: Message; name: string; disabled: boolean }>();
const emit = defineEmits<{ quote: [key: string, text: string] }>();
const client = useQueryClient();
const draft = ref('');
const sending = ref(false);
const failed = ref('');
const manual = ref(new Set<number>());
const followups = ref(new Set<number>());
const retry = ref<{ clientId: string; body: string }>();
const responses = useQuery({
  queryKey: computed(() => ['comparison', props.question.channelId, props.question.seq]),
  queryFn: async ({ queryKey, signal }) => {
    const { channelId, seq } = props.question;
    // Append new replies without replaying the whole chat.
    const rows = [...(client.getQueryData<Message[]>(queryKey) ?? [])];
    let after = rows.at(-1)?.seq ?? seq;
    while (true) {
      signal.throwIfAborted();
      const page = await fetchNewerMessages(channelId, after);
      rows.push(...page.messages);
      if (page.messages.length < 100) break;
      after = page.messages.at(-1)!.seq;
    }
    return rows;
  },
});
const related = computed(() => {
  const seqs = new Set([props.question.seq, ...followups.value, ...manual.value]);
  for (const m of responses.data.value ?? [])
    if (m.replyTo !== null && seqs.has(m.replyTo)) seqs.add(m.seq);
  return seqs;
});
const messages = computed(() =>
  (responses.data.value ?? []).filter((m) => related.value.has(m.seq)),
);
const others = computed(() =>
  (responses.data.value ?? []).filter((m) => m.senderKind === 'agent' && !related.value.has(m.seq)),
);
async function follow() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  failed.value = '';
  const input =
    retry.value?.body === text ? retry.value : { clientId: crypto.randomUUID(), body: text };
  try {
    const reply = await sendMessage(props.question.channelId, {
      ...input,
      replyTo: props.question.seq,
    });
    followups.value.add(reply.seq);
    retry.value = undefined;
    draft.value = '';
    void responses.refetch();
    void client.invalidateQueries({ queryKey: ['channel', props.question.channelId] });
  } catch (e) {
    retry.value = input;
    failed.value = errorMessage(e);
  } finally {
    sending.value = false;
  }
}
</script>
<template>
  <div class="min-h-0 grow overflow-y-auto p-4 text-sm wrap-anywhere">
    <p v-if="responses.error.value" role="alert">
      {{ responses.error.value.message }}
      <Button variant="link" size="xs" @click="responses.refetch()">重新加载</Button>
    </p>
    <p v-else-if="!messages.length" class="text-xs text-ink-3">
      {{ responses.isPending.value ? '正在查找回复…' : '暂未收到对原问题的直接回复' }}
    </p>
    <article v-for="msg in messages" :key="msg.seq" class="mb-3 grid gap-2">
      <div class="flex items-center justify-between text-xs text-ink-3">
        {{ msg.senderKind === 'admin' ? '我' : name }} · {{ formatTime(msg.createdAt) }}
        <label
          v-if="msg.senderKind === 'agent' && msg.body"
          class="flex cursor-pointer items-center gap-1"
          ><Checkbox
            aria-label="选择回复带到群聊"
            @update:model-value="
              emit('quote', msg.channelId + ':' + msg.seq, $event ? name + ' · ' + msg.body : '')
            "
          />带到群聊</label
        >
      </div>
      <MarkdownContent :source="msg.body" />
      <img
        v-for="image in msg.images"
        :key="image.id"
        :src="imageUrl(msg.channelId, image.id)"
        :alt="image.name"
        class="max-h-40 max-w-full rounded-lg"
      />
    </article>
    <details v-if="others.length" class="mt-2 text-xs">
      <summary class="cursor-pointer py-2 text-primary-ink">
        从后续消息选入 · {{ others.length }}
      </summary>
      <Button
        v-for="m in others"
        :key="m.seq"
        variant="ghost"
        size="sm"
        class="h-auto w-full justify-start px-2 text-left text-xs whitespace-normal wrap-anywhere"
        @click="manual.add(m.seq)"
      >
        ＋ {{ m.body || '查看图片' }}
      </Button>
    </details>
  </div>
  <p v-if="failed" role="alert" class="p-2 text-xs text-st-error">{{ failed }}</p>
  <form
    v-if="!disabled"
    class="m-2 flex gap-2 rounded-lg border border-line p-1.5"
    @submit.prevent="follow"
  >
    <Input
      v-model="draft"
      class="h-8 min-w-0 grow border-0 bg-transparent px-2 text-sm shadow-none focus-visible:ring-1"
      :aria-label="'追问' + name"
      placeholder="单独追问…"
      :disabled="sending"
      maxlength="32000"
    />
    <Button
      type="submit"
      size="icon-sm"
      :aria-label="'发送追问给' + name"
      :disabled="!draft.trim() || sending"
    >
      <Send />
    </Button>
  </form>
</template>
