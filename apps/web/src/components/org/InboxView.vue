<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  messageKey,
  type Activity,
  type CollaborationOverview,
  type QuestionAnswer,
  type UserQuestion,
} from '@isles/contracts';
import {
  ArrowUpRight,
  Bell,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  Inbox,
  LocateFixed,
  MessageSquarePlus,
  Users,
  X,
} from '@lucide/vue';
import { answerQuestion, fetchMessagesBySeq, imageUrl } from '@/api/isles';
import { invalidateAll } from '@/api/queries';
import { formatDateTime } from '@/lib/format';
import { useWorkspace, type InboxTab } from '@/lib/collaboration';
import { nameOf, summaryOf, type Team, type NoticeMarks, type NoticeMark } from '@/lib/org-model';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import AgentGlyph from '../AgentGlyph.vue';
import QuestionForm from '../QuestionForm.vue';
import MarkdownContent from '../MarkdownContent.vue';

const props = defineProps<{
  team: Team;
  data: CollaborationOverview | undefined;
  marks: NoticeMarks;
  memberId: string;
  otherCount: number;
}>();
const emit = defineEmits<{
  locate: [id: string];
  pending: [];
  reset: [];
  mark: [message: Activity, value: NoticeMark];
}>();
const tab = defineModel<InboxTab>('tab', { required: true });
const actions = useWorkspace();
const filter = ref('unread');
const tabs = [
  { id: 'questions', name: '等我决定' },
  { id: 'important', name: '重要告知' },
] as const;
const options = [
  { value: 'unread', label: '待看' },
  { value: 'later', label: '稍后查看' },
  { value: 'all', label: '全部告知' },
];
const questions = computed(
  () => props.data?.questions.filter((q) => !props.memberId || q.agentId === props.memberId) ?? [],
);
const notices = computed(
  () => props.data?.important.filter((m) => !props.memberId || m.senderId === props.memberId) ?? [],
);
const unread = computed(() => notices.value.filter((m) => props.marks[messageKey(m)] !== 'read'));
const visible = computed(() =>
  notices.value.filter(
    (m) =>
      filter.value === 'all' ||
      (filter.value === 'later'
        ? props.marks[messageKey(m)] === 'later'
        : props.marks[messageKey(m)] !== 'read'),
  ),
);
const selectedId = ref('');
const question = computed(() => questions.value.find((q) => q.id === selectedId.value));
const issuer = computed(() => question.value && props.team.byId.get(question.value.agentId));
const notice = computed(() => notices.value.find((m) => messageKey(m) === selectedId.value));
const open = computed({
  get: () => !!(question.value || notice.value),
  set: (v) => {
    if (!v) selectedId.value = '';
  },
});
const client = useQueryClient();
const answer = useMutation({
  mutationFn: ({ q, value }: { q: UserQuestion; value: QuestionAnswer }) =>
    answerQuestion(q.agentId, q.id, value),
  onSuccess: (_, { q }) => {
    if (selectedId.value === q.id) open.value = false;
    void invalidateAll(client);
  },
  onError: () => void client.invalidateQueries({ queryKey: ['overview'] }),
});
const full = useQuery({
  queryKey: computed(() => ['notice', selectedId.value]),
  queryFn: () => fetchMessagesBySeq(notice.value!.channelId, [notice.value!.seq]),
  enabled: computed(() => !!notice.value),
  staleTime: Infinity,
});
const original = computed(() => full.data.value?.messages[0]);
function show(id: string) {
  answer.reset();
  selectedId.value = id;
}
function textOf(q: UserQuestion) {
  return q.questions.map((p) => p.question).join('\n');
}
function update(message: Activity, value: NoticeMark) {
  emit('mark', message, value);
  open.value = false;
}
function openMessage(message: Activity) {
  update(message, 'read');
  actions.message(message);
}
watch(
  () => props.memberId,
  () => {
    filter.value = 'unread';
    open.value = false;
  },
);
</script>
<template>
  <section class="min-h-0 min-w-0 flex-1 overflow-auto bg-bg" aria-label="站内提醒">
    <div class="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-5 lg:px-8 lg:py-8">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="inline-flex items-center gap-1 rounded-xl border border-line bg-surface-2 p-1">
          <Button
            v-for="t in tabs"
            :key="t.id"
            size="sm"
            variant="ghost"
            class="rounded-lg text-[13px] text-ink-2 aria-pressed:bg-surface aria-pressed:text-primary-ink aria-pressed:shadow-1"
            :aria-pressed="tab === t.id"
            @click="tab = t.id"
          >
            {{ t.name }}
            <span class="tabular-nums">{{
              t.id === 'questions' ? questions.length : unread.length
            }}</span>
          </Button>
        </div>
        <Select
          v-if="tab === 'important'"
          v-model="filter"
          :options="options"
          aria-label="告知状态"
          class="w-30"
        />
        <Button v-if="otherCount" size="sm" variant="outline" @click="emit('pending')"
          ><Inbox />其他待处理 {{ otherCount }}</Button
        >
      </div>
      <Button
        v-if="memberId"
        variant="secondary"
        size="sm"
        class="max-w-full self-start border border-line"
        @click="emit('reset')"
        ><span class="truncate">{{ nameOf(team, memberId) }}</span
        ><X class="size-3.5" />显示全部成员</Button
      >
      <template v-if="tab === 'questions'">
        <div
          v-for="q in questions"
          :key="q.id"
          class="flex min-w-0 items-center gap-2 rounded-2xl border border-line bg-surface pr-3 shadow-1 hover:border-attention/60"
        >
          <Button
            variant="ghost"
            class="alert-row h-auto min-w-0 flex-1 shrink items-start justify-start gap-3 rounded-2xl p-4 text-left whitespace-normal hover:bg-transparent dark:hover:bg-transparent"
            @click="show(q.id)"
          >
            <AgentGlyph :id="q.agentId" class="size-10" />
            <span class="flex min-w-0 flex-1 flex-col gap-2">
              <span class="flex flex-wrap items-center gap-2 text-xs"
                ><strong class="truncate">{{ nameOf(team, q.agentId) }}</strong>
                <span class="rounded-md bg-attention-soft px-2 py-0.5 text-attention-ink"
                  >待回答</span
                >
                <time class="text-xs font-normal text-ink-3 sm:ml-auto">{{
                  formatDateTime(q.createdAt)
                }}</time>
              </span>
              <span class="line-clamp-3 leading-relaxed wrap-anywhere">{{ textOf(q) }}</span> </span
            ><ChevronRight class="my-auto text-ink-3" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            class="text-ink-3"
            title="在组织图定位"
            :aria-label="'在组织图定位 ' + nameOf(team, q.agentId)"
            @click="emit('locate', q.agentId)"
            ><LocateFixed
          /></Button>
        </div>
      </template>
      <template v-else>
        <div
          v-for="message in visible"
          :key="messageKey(message)"
          class="rounded-2xl border border-line bg-surface p-1 shadow-1 hover:border-primary/50"
        >
          <Button
            variant="ghost"
            class="alert-row flex h-auto w-full items-start gap-3 rounded-xl px-3 py-3.5 text-left font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent"
            @click="show(messageKey(message))"
          >
            <AgentGlyph :id="message.senderId" class="size-10" />
            <span class="flex min-w-0 flex-1 flex-col gap-2">
              <span class="flex flex-wrap items-center gap-2 text-xs"
                ><strong class="truncate">{{ nameOf(team, message.senderId) }}</strong>
                <span class="rounded-md bg-primary-soft px-2 py-0.5 text-primary-ink">{{
                  marks[messageKey(message)] === 'later'
                    ? '稍后查看'
                    : marks[messageKey(message)] === 'read'
                      ? '已读'
                      : '新告知'
                }}</span>
                <time class="text-ink-3 sm:ml-auto">{{ formatDateTime(message.createdAt) }}</time>
              </span>
              <span class="line-clamp-3 leading-relaxed wrap-anywhere">{{
                summaryOf(message)
              }}</span>
            </span>
          </Button>
          <div class="flex flex-wrap items-center gap-2 px-3 pb-2 sm:pl-16">
            <Button
              v-if="marks[messageKey(message)] !== 'read'"
              variant="outline"
              size="xs"
              @click="update(message, 'read')"
              ><Check />标为已读</Button
            >
            <Button v-else size="xs" variant="outline" @click="update(message, 'unread')"
              >标为未读</Button
            >
            <Button
              v-if="!marks[messageKey(message)]"
              variant="ghost"
              size="xs"
              @click="update(message, 'later')"
              ><Clock />稍后查看</Button
            >
            <Button size="xs" variant="ghost" @click="emit('locate', message.senderId)"
              ><LocateFixed />在组织图定位</Button
            >
            <Button size="xs" variant="ghost" @click="openMessage(message)"
              ><ArrowUpRight />查看原话</Button
            >
          </div>
        </div>
      </template>
      <div
        v-if="data && !(tab === 'questions' ? questions.length : visible.length)"
        class="mt-[12dvh] flex flex-col items-center gap-3 text-center"
      >
        <span class="grid size-12 place-items-center rounded-xl bg-primary-soft text-primary-ink">
          <CheckCheck v-if="tab === 'questions'" /><Bell v-else />
        </span>
        <p class="font-semibold">
          {{
            tab === 'questions'
              ? '当前没有等你决定的事项'
              : filter === 'later'
                ? '没有留到稍后的告知'
                : '当前没有待看的告知'
          }}
        </p>
        <Button
          v-if="tab === 'important' && filter !== 'all' && notices.length"
          variant="outline"
          size="sm"
          @click="filter = 'all'"
          >查看全部告知</Button
        >
      </div>
    </div>
    <Dialog v-model:open="open">
      <DialogContent class="max-h-[88dvh] max-w-2xl overflow-auto p-4 sm:p-6">
        <DialogTitle class="pr-8">{{ question ? '等我决定' : '重要告知' }}</DialogTitle>
        <DialogDescription v-if="question || notice"
          >{{ nameOf(team, question?.agentId ?? notice!.senderId) }} ·
          {{ formatDateTime((question ?? notice)!.createdAt) }}</DialogDescription
        >
        <template v-if="question">
          <QuestionForm
            :key="question.id"
            :question="question"
            :agent-name="nameOf(team, question.agentId)"
            :pending="answer.isPending.value"
            @submit="answer.mutate({ q: question!, value: $event })"
          />
          <p v-if="answer.error.value" class="text-xs text-st-error" role="alert">
            {{ answer.error.value.message }}
          </p>
          <div class="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" @click="actions.ask(textOf(question))"
              ><MessageSquarePlus />征求意见</Button
            >
            <Button
              size="sm"
              variant="outline"
              @click="actions.group([question.agentId], textOf(question))"
              ><Users />拉群讨论</Button
            >
            <Button
              v-if="issuer"
              size="sm"
              variant="ghost"
              @click="actions.details(issuer.channelId, question.runId)"
              >查看执行<ArrowUpRight
            /></Button>
            <Button size="sm" variant="ghost" @click="emit('locate', question.agentId)"
              ><LocateFixed />定位成员</Button
            >
          </div>
        </template>
        <template v-else-if="notice">
          <div class="min-w-0 rounded-xl bg-surface-2 p-4 text-sm wrap-anywhere">
            <MarkdownContent :source="original?.body ?? notice.body" />
            <img
              v-for="img in original?.images"
              :key="img.id"
              :src="imageUrl(notice.channelId, img.id)"
              class="mt-2 max-h-64 max-w-full rounded-lg object-contain"
              alt="告知附图"
            />
            <Button v-if="full.error.value" size="xs" variant="outline" @click="full.refetch()"
              >重试加载原文</Button
            >
          </div>
          <div class="flex flex-wrap gap-2">
            <Button size="sm" @click="openMessage(notice)">查看原话并追问<ArrowUpRight /></Button>
            <Button
              size="sm"
              variant="outline"
              @click="update(notice, marks[messageKey(notice)] === 'read' ? 'unread' : 'read')"
              >{{ marks[messageKey(notice)] === 'read' ? '标为未读' : '标为已读' }}</Button
            >
            <Button
              v-if="marks[messageKey(notice)] !== 'later'"
              size="sm"
              variant="ghost"
              @click="update(notice, 'later')"
              ><Clock />稍后查看</Button
            >
            <Button size="sm" variant="ghost" @click="emit('locate', notice.senderId)"
              ><LocateFixed />定位成员</Button
            >
          </div>
        </template>
      </DialogContent>
    </Dialog>
  </section>
</template>
