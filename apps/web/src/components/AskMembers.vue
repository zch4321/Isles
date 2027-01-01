<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import type { Message, MessageRef } from '@isles/contracts';
import { ArrowUpRight, MessagesSquare, Search, Send, UsersRound } from '@lucide/vue';
import { fetchComparisons, fetchComparison, sendMessage } from '@/api/isles';
import { useAgents, useChannels } from '@/api/queries';
import { Select } from '@/components/ui/select';
import { formatDateTime, errorMessage } from '@/lib/format';
import AgentGlyph from './AgentGlyph.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import AgentChecklist from './AgentChecklist.vue';
import ComparisonGrid from './ComparisonGrid.vue';
import ComparisonColumn from './ComparisonColumn.vue';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

const props = defineProps<{ initial: { id?: string; text?: string; members?: string[] } }>();
const emit = defineEmits<{
  close: [];
  message: [ref: MessageRef];
  group: [ids: string[], draft: string];
}>();
const agents = useAgents();
const channels = useChannels();
const client = useQueryClient();
const id = props.initial.id ?? crypto.randomUUID();
const selected = ref(props.initial.members ?? []);
const query = ref('');
const prompt = ref(props.initial.text ?? '');
const submitted = ref(Boolean(props.initial.id));
const historical = ref('');
const currentId = computed(() => historical.value || id);
const reviewing = computed(() => submitted.value || !!historical.value);
const recent = useQuery({
  queryKey: ['comparison', 'recent'],
  queryFn: fetchComparisons,
  enabled: computed(() => !reviewing.value),
});
const historyOptions = computed(
  () =>
    recent.data.value?.items.map((item) => ({
      value: item.id,
      label:
        item.title.replace(/\s+/g, ' ') +
        ' · ' +
        item.count +
        ' 人 · ' +
        formatDateTime(item.createdAt),
    })) ?? [],
);
const sending = ref(new Set<string>());
const failed = ref<Record<string, string>>({});
const sent = ref<Record<string, Message>>({});
const quotes = ref<Record<string, string>>({});
const origins = useQuery({
  queryKey: computed(() => ['comparison', 'origins', currentId.value] as const),
  queryFn: ({ queryKey }) => fetchComparison(queryKey[2]),
  enabled: reviewing,
});
const available = computed(() => agents.data.value?.agents ?? []);
const candidates = computed(() =>
  available.value.filter((a) =>
    [a.name, a.role, a.model].join(' ').toLowerCase().includes(query.value.trim().toLowerCase()),
  ),
);
const byAgent = computed(() => {
  const entries = { ...sent.value };
  for (const msg of origins.data.value?.messages ?? []) {
    const agentId = channels.data.value?.channels.find((c) => c.id === msg.channelId)?.agentId;
    if (agentId) entries[agentId] = msg;
  }
  return entries;
});
const targets = computed(() => [
  ...new Set([...(historical.value ? [] : selected.value), ...Object.keys(byAgent.value)]),
]);
const body = computed(
  () => (!historical.value && prompt.value.trim()) || origins.data.value?.messages[0]?.body || '',
);
const label = (id: string) => available.value.find((a) => a.id === id)?.name ?? '已删除成员';
async function send(agentId: string) {
  const recipient = available.value.find((a) => a.id === agentId);
  if (!recipient) {
    failed.value[agentId] = '成员已移除';
    return;
  }
  if (sending.value.has(agentId) || sent.value[agentId]) return;
  sending.value.add(agentId);
  delete failed.value[agentId];
  try {
    sent.value[agentId] = await sendMessage(recipient.channelId, {
      body: body.value,
      clientId: 'compare-' + id,
    });
    void client.invalidateQueries({ queryKey: ['channel', recipient.channelId] });
  } catch (e) {
    failed.value[agentId] = errorMessage(e);
  } finally {
    sending.value.delete(agentId);
  }
}
async function start() {
  if (!body.value || selected.value.length < 2 || reviewing.value) return;
  submitted.value = true;
  await Promise.all(selected.value.map(send));
  void origins.refetch();
  void client.invalidateQueries({ queryKey: ['channels'] });
}
function close() {
  if (!sending.value.size) emit('close');
}
function quote(key: string, text: string) {
  if (text) quotes.value[key] = text;
  else delete quotes.value[key];
}
const draft = computed(() =>
  [body.value, ...Object.values(quotes.value)].filter(Boolean).join('\n\n'),
);
function group() {
  if (sending.value.size) return;
  emit(
    'group',
    targets.value.filter((id) => available.value.some((a) => a.id === id)),
    draft.value,
  );
  close();
}
</script>
<template>
  <Dialog
    :open="true"
    @update:open="
      (v) => {
        if (!v) close();
      }
    "
  >
    <DialogContent
      :class="[
        'max-h-[92dvh] overflow-y-auto p-4 sm:p-6',
        reviewing ? 'max-w-[1150px]' : 'max-w-xl',
      ]"
    >
      <DialogTitle class="flex items-center gap-2"
        ><MessagesSquare class="size-5 text-primary" />{{
          reviewing ? '对照回复' : '分别私聊'
        }}</DialogTitle
      >
      <DialogDescription>{{
        reviewing
          ? '直接回复原问题的消息会自动列出。也可以从后续对话中选入其他消息。'
          : '每人会在与你的私聊里收到一份问题。你可以并排查看回复，再单独追问。'
      }}</DialogDescription>
      <template v-if="!reviewing">
        <div v-if="historyOptions.length" class="flex min-w-0 items-center gap-3">
          <span class="shrink-0 text-xs font-medium text-ink-2">历史提问</span>
          <Select
            v-model="historical"
            :options="historyOptions"
            aria-label="选择历史提问"
            placeholder="查看之前的对照回复"
            class="min-w-0 flex-1 text-xs"
          />
        </div>
        <Textarea
          v-model="prompt"
          aria-label="向多位成员提问"
          placeholder="想听听大家对什么问题的看法？"
          rows="3"
          maxlength="32000"
        />
        <div class="flex items-center gap-2 text-[13px]">
          <strong>选择成员 · {{ selected.length }}</strong>
          <div class="relative ml-auto min-w-0 max-w-[52%]">
            <Search class="pointer-events-none absolute top-2 left-2.5 size-4 text-ink-3" /><Input
              v-model="query"
              aria-label="查找收件人"
              placeholder="搜索姓名或角色"
              class="h-8 pl-8 text-xs md:text-xs"
            />
          </div>
        </div>
        <AgentChecklist v-if="candidates.length" v-model="selected" :agents="candidates" tiles />
        <p v-else class="p-2 text-sm text-ink-3">
          {{ available.length ? '没有匹配的成员' : '请先创建两位成员' }}
        </p>
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Button variant="outline" :disabled="selected.length < 2" @click="group">
            <UsersRound />改为群聊
          </Button>
          <Button :disabled="selected.length < 2 || !body" @click="start">
            <Send />分别发送{{ selected.length ? '给 ' + selected.length + ' 人' : '' }}
          </Button>
        </div>
      </template>
      <template v-else>
        <p
          class="max-h-28 overflow-y-auto rounded-xl bg-surface-2 px-4 py-3 text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {{ body || (origins.isPending.value ? '正在读取原问题…' : '原问题已移除') }}
        </p>
        <p v-if="origins.error.value" role="alert" class="text-st-error">
          {{ origins.error.value.message }}
          <Button variant="link" size="xs" @click="origins.refetch()">重试</Button>
        </p>
        <ComparisonGrid
          :key="currentId"
          v-slot="{ agentId }"
          :people="targets.map((id) => ({ id, name: label(id) }))"
        >
          <header class="flex items-center gap-2 border-b border-line p-3 font-semibold">
            <AgentGlyph :id="agentId" class="size-8" /><span class="min-w-0 truncate">{{
              label(agentId)
            }}</span>
            <Button
              v-if="byAgent[agentId]"
              size="icon-sm"
              variant="ghost"
              class="ml-auto"
              :aria-label="'打开与' + label(agentId) + '的私聊'"
              @click="
                emit('message', byAgent[agentId]!);
                close();
              "
            >
              <ArrowUpRight />
            </Button>
          </header>
          <div v-if="failed[agentId]" class="grid gap-2 p-4 text-st-error">
            {{ failed[agentId]
            }}<Button variant="outline" @click="send(agentId)"> 重发给{{ label(agentId) }} </Button>
          </div>
          <ComparisonColumn
            v-else-if="byAgent[agentId]"
            :question="byAgent[agentId]!"
            :name="label(agentId)"
            :disabled="!available.some((a) => a.id === agentId)"
            @quote="quote"
          />
          <p v-else class="p-4 text-ink-3">正在发送…</p>
        </ComparisonGrid>
        <div class="flex flex-wrap items-center justify-end gap-2">
          <span class="mr-auto text-xs text-ink-3"
            >已选择 {{ Object.keys(quotes).length }} 条回复，建群后可在草稿中编辑</span
          >
          <Button variant="outline" :disabled="!!sending.size || !targets.length" @click="group">
            <UsersRound />带到群聊
          </Button>
          <Button
            v-if="historical"
            @click="
              historical = '';
              quotes = {};
            "
            >返回提问</Button
          >
          <Button v-else :disabled="!!sending.size" @click="close">返回</Button>
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>
