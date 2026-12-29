<script setup lang="ts">
import { computed, nextTick, onDeactivated, ref } from 'vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import {
  messageKey,
  type Agent,
  type Channel,
  type Activity,
  type CollaborationOverview,
  type MessageRef,
  type QuestionAnswer,
} from '@isles/contracts';
import {
  ArrowUpRight,
  Bell,
  Check,
  ChevronRight,
  Clock3,
  CornerDownRight,
  Inbox,
  Menu,
  MessageSquarePlus,
  Network,
  Plus,
  UsersRound,
} from '@lucide/vue';
import { answerQuestion } from '@/api/isles';
import { invalidateAll } from '@/api/queries';
import { formatTime } from '@/lib/format';
import TeamGraph from './TeamGraph.vue';
import AgentGlyph from './AgentGlyph.vue';
import QuestionForm from './QuestionForm.vue';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
const props = defineProps<{
  agents: Agent[];
  channels: Channel[];
  data: CollaborationOverview | undefined;
  error: Error | null;
  marks: Record<string, 'read' | 'later'>;
}>();
const emit = defineEmits<{
  chat: [id: string];
  message: [ref: MessageRef];
  agent: [id: string, runId?: string];
  ask: [text?: string];
  group: [];
  menu: [];
  create: [];
  mark: [msg: Activity, mark: 'read' | 'later' | 'unread'];
}>();
const hours = defineModel<number>('hours', { required: true });
const graph = ref<InstanceType<typeof TeamGraph>>();
const lookup = computed(() => new Map(props.agents.map((a) => [a.id, a])));
const busy = computed(() => props.agents.filter((a) => a.onlineStatus === 'busy').length);
const questions = computed(() => props.data?.questions ?? []);
const notices = computed(() => props.data?.important ?? []);
const unread = computed(() => notices.value.filter((m) => props.marks[messageKey(m)] !== 'read'));
const tab = ref<'all' | 'later' | 'unread'>('unread');
const visible = computed(() =>
  notices.value.filter((m) => {
    const status = props.marks[messageKey(m)];
    return tab.value === 'all' || (tab.value === 'later' ? status === 'later' : status !== 'read');
  }),
);
const questionId = ref('');
const selected = computed(() => questions.value.find((q) => q.id === questionId.value));
const noteId = ref('');
const note = computed(() => notices.value.find((m) => messageKey(m) === noteId.value));
const isOpen = computed({
  get: () => !!(selected.value || note.value),
  set: (v: boolean) => {
    if (!v) {
      questionId.value = '';
      noteId.value = '';
    }
  },
});
onDeactivated(() => {
  isOpen.value = false;
});
function showNotice(m: Activity) {
  noteId.value = messageKey(m);
}
function noticeFor(id: string) {
  const m = unread.value.find((m) => m.senderId === id);
  if (m) showNotice(m);
}
const client = useQueryClient();
const answer = useMutation({
  mutationFn: ({ agentId, id, value }: { agentId: string; id: string; value: QuestionAnswer }) =>
    answerQuestion(agentId, id, value),
  onSuccess: () => {
    isOpen.value = false;
    void invalidateAll(client);
  },
  onError: () => void client.invalidateQueries({ queryKey: ['overview'] }),
});
function question(id: string) {
  answer.reset();
  questionId.value = id;
}
function locate(id: string) {
  isOpen.value = false;
  graph.value?.selectAgent(id);
  graph.value?.$el.scrollIntoView({ block: 'nearest' });
}
async function openMessage(m: Activity) {
  isOpen.value = false;
  emit('mark', m, 'read');
  await nextTick();
  emit('message', m);
}
const tabs = [
  ['unread', '待看'],
  ['later', '稍后'],
  ['all', '全部'],
] as const;
</script>
<template>
  <div class="overview">
    <header class="overview-head">
      <div class="flex items-center gap-2">
        <button class="icon-action md:hidden!" aria-label="打开聊天列表" @click="emit('menu')">
          <Menu />
        </button>
        <div>
          <h1>协作全景</h1>
          <p>
            {{ agents.length }} 位成员 <span>·</span> {{ busy }} 位执行中 <span>·</span>
            {{
              channels.filter((c) => c.kind === 'group' && !c.deletedAt && c.platform === 'isles')
                .length
            }}
            个群聊
          </p>
        </div>
      </div>
      <div class="action-row">
        <button class="sub-action" @click="emit('create')"><Plus />添加成员</button>
        <button class="sub-action" @click="emit('group')"><UsersRound />拉群讨论</button>
        <button class="primary-action" @click="emit('ask')"><MessageSquarePlus />征求意见</button>
      </div>
    </header>
    <p v-if="error" class="mb-3 text-st-error" role="alert">
      {{ error.message }} <button class="underline" @click="invalidateAll(client)">重新加载</button>
    </p>
    <TeamGraph
      ref="graph"
      v-model:hours="hours"
      :agents="agents"
      :channels="channels"
      :questions="questions"
      :important="unread"
      :activity="data?.activity ?? []"
      :truncated="data?.truncated ?? false"
      :waits="data?.waits ?? []"
      @agent="emit('agent', $event)"
      @chat="emit('chat', $event)"
      @message="emit('message', $event)"
      @question="question"
      @notice="noticeFor"
    />
    <div class="inbox-grid">
      <section aria-label="等我决定">
        <header class="section-title">
          <span class="decision-icon"><CornerDownRight /></span>
          <h2>等我决定</h2>
          <b>{{ questions.length }}</b>
        </header>
        <div class="inbox-list">
          <button v-for="q in questions" :key="q.id" class="alert-row" @click="question(q.id)">
            <AgentGlyph :id="q.agentId" />
            <span class="alert-text"
              ><span
                ><strong>{{ lookup.get(q.agentId)?.name }}</strong
                ><time>{{ formatTime(q.createdAt) }}</time></span
              >
              <span>{{
                q.questions[0]?.isSecret ? '需要填写私密信息' : q.questions[0]?.question
              }}</span></span
            >
            <span class="decision-tag"
              >{{ q.questions[0]?.id === 'permission' ? '授权' : '回答' }}<ChevronRight
            /></span>
          </button>
          <p v-if="!questions.length" class="empty-alert">
            <Check />{{ data ? '当前没有待决定事项' : '正在获取问题…' }}
          </p>
        </div>
      </section>
      <section aria-label="重要告知">
        <header class="section-title">
          <span><Bell /></span>
          <h2>重要告知</h2>
          <b>{{ unread.length }}</b>
          <div class="alert-tabs">
            <button
              v-for="[id, label] in tabs"
              :key="id"
              :aria-pressed="tab === id"
              @click="tab = id"
            >
              {{ label }}
            </button>
          </div>
        </header>
        <div class="inbox-list">
          <button
            v-for="m in visible"
            :key="messageKey(m)"
            class="alert-row"
            @click="showNotice(m)"
          >
            <AgentGlyph :id="m.senderId" /><span class="alert-text"
              ><span
                ><strong>{{ lookup.get(m.senderId)?.name ?? '已删除成员' }}</strong
                ><time>{{ formatTime(m.createdAt) }}</time></span
              ><span>{{ m.body || '图片消息' }}</span></span
            >
            <i v-if="!marks[messageKey(m)]" class="unread-dot" /><Clock3
              v-else-if="marks[messageKey(m)] === 'later'"
            /><Check v-else />
          </button>
          <p v-if="!visible.length" class="empty-alert">
            <Inbox />{{
              !data
                ? '正在获取告知…'
                : tab === 'later'
                  ? '暂时没有留待稍后查看的消息'
                  : '暂无重要告知'
            }}
          </p>
        </div>
      </section>
    </div>
    <Dialog v-model:open="isOpen">
      <DialogContent class="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogTitle>{{ selected ? '等我决定' : '重要告知' }}</DialogTitle>
        <DialogDescription v-if="selected"
          >答复将直接交给 {{ lookup.get(selected.agentId)?.name }}。</DialogDescription
        >
        <DialogDescription v-else-if="note"
          >{{ lookup.get(note.senderId)?.name }} ·
          {{ formatTime(note.createdAt) }}</DialogDescription
        >
        <template v-if="selected">
          <QuestionForm
            :key="selected.id"
            :question="selected"
            :agent-name="lookup.get(selected.agentId)?.name ?? '成员'"
            :pending="answer.isPending.value"
            @submit="answer.mutate({ agentId: selected.agentId, id: selected.id, value: $event })"
          />
          <p v-if="answer.error.value" class="text-st-error">{{ answer.error.value.message }}</p>
          <div class="action-row">
            <button
              v-if="!selected.questions.some((q) => q.isSecret)"
              class="sub-action"
              @click="emit('ask', selected.questions.map((q) => q.question).join('\n'))"
            >
              <MessageSquarePlus />征求意见
            </button>
            <button class="sub-action" @click="locate(selected.agentId)">
              <Network />定位成员
            </button>
            <button
              class="sub-action"
              @click="
                emit('agent', selected.agentId, selected.runId);
                isOpen = false;
              "
            >
              查看执行<ArrowUpRight />
            </button>
          </div>
        </template>
        <template v-if="note">
          <p class="whitespace-pre-wrap wrap-anywhere">{{ note.body || '图片消息' }}</p>
          <div class="action-row">
            <button class="primary-action" @click="openMessage(note)">
              查看原文和追问<ArrowUpRight />
            </button>
            <button
              class="sub-action"
              @click="
                emit('mark', note, marks[noteId] === 'read' ? 'unread' : 'read');
                isOpen = false;
              "
            >
              {{ marks[noteId] === 'read' ? '设为未读' : '标为已读' }}
            </button>
            <button
              class="sub-action"
              @click="
                emit('mark', note, 'later');
                isOpen = false;
              "
            >
              <Clock3 />稍后查看
            </button>
            <button
              v-if="lookup.has(note.senderId)"
              class="icon-action"
              aria-label="定位成员"
              @click="locate(note.senderId)"
            >
              <Network />
            </button>
          </div>
        </template>
      </DialogContent>
    </Dialog>
  </div>
</template>
<style scoped>
.inbox-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: clamp(20px, 2.3vw, 40px);
  margin-top: 24px;
}
.section-title {
  gap: 8px;
  margin-bottom: 13px;
  height: 28px;
}
.section-title h2 {
  font-size: 16px;
  letter-spacing: 0.15px;
  font-weight: 650;
}
.section-title > span {
  background: var(--primary-soft);
  color: var(--primary-ink);
  border-radius: 8px;
  padding: 6px;
}
.section-title > span.decision-icon,
.decision-tag {
  color: var(--attention-ink);
  background: var(--attention-soft);
}
.section-title svg,
.empty-alert svg,
.alert-row > svg:not(.agent-glyph) {
  height: 16px;
  width: 16px;
}
.section-title b {
  font-size: 12px;
  color: var(--ink-3);
  font-weight: 550;
}
.alert-tabs {
  margin-left: auto;
  display: flex;
  gap: 2px;
  font-size: 12px;
  color: var(--ink-3);
}
.alert-tabs button {
  padding: 4px 9px;
  border-radius: 7px;
}
.alert-tabs button[aria-pressed='true'] {
  color: var(--primary-ink);
  background: var(--primary-soft);
}
.inbox-list {
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  overflow: hidden;
  box-shadow: 0 2px 5px #24346005;
}
.alert-row,
.empty-alert {
  display: flex;
  align-items: center;
  text-align: left;
  gap: 12px;
  width: 100%;
  min-height: 72px;
  padding: 12px 16px;
  color: var(--ink-3);
}
.alert-row + .alert-row {
  border-top: 1px solid var(--line);
}
.alert-row:hover {
  background: var(--surface-2);
}
.alert-row .agent-glyph {
  width: 36px;
}
.alert-text {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--ink-2);
}
.alert-text > span {
  display: block;
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
}
.alert-text > span:first-child {
  margin-bottom: 4px;
}
.alert-text strong {
  color: var(--ink);
  font-weight: 600;
}
.alert-text time {
  margin-left: 9px;
  font-size: 11px;
  color: var(--ink-3);
}
.empty-alert {
  justify-content: center;
  font-size: 13px;
}
.unread-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--primary);
}
.decision-tag {
  display: flex;
  align-items: center;
  gap: 2px;
  font-weight: 550;
  font-size: 12px;
  border-radius: 8px;
  padding: 6px 7px 6px 9px;
}
.decision-tag svg {
  height: 14px;
  width: 14px;
}
@media (max-width: 1040px) {
  .inbox-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 480px) {
  .alert-row {
    padding: 10px;
    gap: 8px;
  }
  .alert-tabs button {
    padding: 4px 6px;
  }
  .alert-text > span:last-child {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    white-space: normal;
    overflow-wrap: anywhere;
  }
}
</style>
