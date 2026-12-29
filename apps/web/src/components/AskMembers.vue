<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import type { Message, MessageRef } from '@isles/contracts';
import { ArrowUpRight, MessagesSquare, Search, Send, UsersRound } from '@lucide/vue';
import { fetchComparison, sendMessage } from '@/api/isles';
import { useAgents, useChannels } from '@/api/queries';
import { errorMessage } from '@/lib/format';
import AgentGlyph from './AgentGlyph.vue';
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
const reviewing = ref(Boolean(props.initial.id));
const sending = ref(new Set<string>());
const failed = ref<Record<string, string>>({});
const sent = ref<Record<string, Message>>({});
const quotes = ref<Record<string, string>>({});
const origins = useQuery({
  queryKey: ['comparison', 'origins', id],
  queryFn: () => fetchComparison(id),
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
const targets = computed(() => [...new Set([...selected.value, ...Object.keys(byAgent.value)])]);
const body = computed(() => prompt.value.trim() || origins.data.value?.messages[0]?.body || '');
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
  reviewing.value = true;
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
      :class="['max-h-[92dvh] overflow-y-auto', reviewing ? 'max-w-[1150px]' : 'max-w-xl']"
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
        <textarea
          v-model="prompt"
          aria-label="向多位成员提问"
          class="ask-input"
          placeholder="想听听大家对什么问题的看法？"
          rows="3"
          maxlength="32000"
        />
        <div class="flex items-center gap-2 text-[13px]">
          <strong>选择成员 · {{ selected.length }}</strong
          ><Search class="ml-auto size-4 text-ink-3" /><input
            v-model="query"
            aria-label="查找收件人"
            placeholder="搜索姓名或角色"
            class="max-w-36"
          />
        </div>
        <div class="chooser">
          <label v-for="agent in candidates" :key="agent.id">
            <AgentGlyph :id="agent.id" class="size-8" />
            <span class="min-w-0 grow"
              ><strong class="block truncate font-medium">{{ agent.name }}</strong
              ><small class="block truncate text-ink-3">{{
                agent.role || agent.model
              }}</small></span
            >
            <input v-model="selected" type="checkbox" :value="agent.id" :aria-label="agent.name" />
          </label>
          <p v-if="!candidates.length" class="p-2 text-sm text-ink-3">
            {{ available.length ? '没有匹配的成员' : '请先创建两位成员' }}
          </p>
        </div>
        <div class="action-row justify-end">
          <button class="sub-action" :disabled="selected.length < 2" @click="group">
            <UsersRound />改为群聊
          </button>
          <button class="primary-action" :disabled="selected.length < 2 || !body" @click="start">
            <Send />分别发送{{ selected.length ? '给 ' + selected.length + ' 人' : '' }}
          </button>
        </div>
      </template>
      <template v-else>
        <p
          class="max-h-28 overflow-y-auto rounded-xl bg-surface-2 px-4 py-3 text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {{ body || '正在读取原问题…' }}
        </p>
        <p v-if="origins.error.value" role="alert">
          {{ origins.error.value.message }} <button @click="origins.refetch()">重试</button>
        </p>
        <div class="comparison">
          <div v-for="agentId in targets" :key="agentId" class="column">
            <header class="flex items-center gap-2 border-b border-line p-3 font-semibold">
              <AgentGlyph :id="agentId" class="size-8" /><span class="min-w-0 truncate">{{
                label(agentId)
              }}</span>
              <button
                v-if="byAgent[agentId]"
                class="icon-action ml-auto"
                :aria-label="'打开与' + label(agentId) + '的私聊'"
                @click="
                  emit('message', byAgent[agentId]!);
                  close();
                "
              >
                <ArrowUpRight />
              </button>
            </header>
            <div v-if="failed[agentId]" class="grid gap-2 p-4 text-st-error">
              {{ failed[agentId]
              }}<button class="sub-action" @click="send(agentId)">
                重发给{{ label(agentId) }}
              </button>
            </div>
            <ComparisonColumn
              v-else-if="byAgent[agentId]"
              :question="byAgent[agentId]!"
              :name="label(agentId)"
              :disabled="!available.some((a) => a.id === agentId)"
              @quote="quote"
            />
            <p v-else class="p-4 text-ink-3">正在发送…</p>
          </div>
        </div>
        <div class="action-row justify-end">
          <span class="mr-auto text-xs text-ink-3"
            >已选择 {{ Object.keys(quotes).length }} 条回复，建群后可在草稿中编辑</span
          >
          <button class="sub-action" :disabled="!!sending.size || !targets.length" @click="group">
            <UsersRound />带到群聊
          </button>
          <button class="primary-action" :disabled="!!sending.size" @click="close">返回</button>
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>
<style scoped>
.ask-input {
  resize: vertical;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  width: 100%;
  font-size: 14px;
}
.chooser {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(190px, 100%), 1fr));
  gap: 8px;
  max-height: 36dvh;
  overflow: auto;
}
.chooser label {
  display: flex;
  align-items: center;
  gap: 9px;
  cursor: pointer;
  min-width: 0;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--line);
  accent-color: var(--primary);
}
.chooser label:has(:checked) {
  background: var(--primary-soft);
  border-color: var(--primary);
}
.comparison {
  display: flex;
  gap: 14px;
  overflow-x: auto;
  min-width: 0;
  scroll-snap-type: x proximity;
}
.column {
  flex: 1 0 min(300px, 92%);
  min-width: 0;
  display: flex;
  flex-direction: column;
  scroll-snap-align: start;
  border-radius: 12px;
  border: 1px solid var(--line);
  height: clamp(260px, 44dvh, 480px);
  overflow: hidden;
}
</style>
