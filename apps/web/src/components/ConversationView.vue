<script setup lang="ts">
import type { Delivery, QuestionAnswer } from '@isles/contracts';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { CircleAlert, Clock3, Link2, LoaderCircle, Pause, RefreshCw, X } from '@lucide/vue';
import { computed, nextTick, ref, watch, provide } from 'vue';
import { citeMessage } from '@/lib/collaboration';
import {
  answerQuestion,
  controlAgent,
  downloadChat,
  sendMessage,
  updateChannel,
} from '@/api/isles';
import {
  invalidateAll,
  useAdminIdentities,
  useAgents,
  useChannelDetail,
  useDirectory,
  usePlatformName,
} from '@/api/queries';
import ConversationHeader from './ConversationHeader.vue';
import MessageComposer from './MessageComposer.vue';
import MessageFeed from './MessageFeed.vue';
import QuestionForm from './QuestionForm.vue';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { MessageCircleQuestionMark } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import {
  addImages,
  clearSubmitted,
  outgoing,
  removeImage,
  retryImage,
  settle,
  useDraft,
} from '@/composables/useDraft';
import { useChannelMessages } from '@/composables/useChannelMessages';
import type { SubscribeToMessages } from '@/composables/useEventStream';
import {
  agentDirectNames,
  channelAgents,
  directAgent,
  isAgentDirect,
  isIslesDirect,
  isSelfChannel,
  workingIn,
} from '@/lib/channels';
import { errorMessage } from '@/lib/format';
import { findMentions } from '@/lib/mentions';
import { focusSection, type AgentFocus, type MessageFocus } from '@/lib/navigation';

const questionOpen = ref(false);
const props = defineProps<{
  split: boolean;
  channelId: string;
  inspectorOpen: boolean;
  subscribeToMessages: SubscribeToMessages;
  agentFocus: AgentFocus | undefined;
  messageFocus: MessageFocus | undefined;
}>();
const emit = defineEmits<{
  ask: [text: string, members: string[]];
  group: [members: string[]];
  back: [];
  toggleInspector: [];
  openInspector: [];
  agent: [id: string, focus?: AgentFocus];
  pending: [id?: string];
  identities: [platform: string];
}>();

const queryClient = useQueryClient();
const detail = useChannelDetail(() => props.channelId);
const agents = useAgents();
const directory = useDirectory();
const platformName = usePlatformName();
const identities = useAdminIdentities();
const channel = computed(() => detail.data.value?.channel);
const agent = computed(() => channel.value && directAgent(channel.value, directory.value));
const members = computed(() =>
  channel.value ? channelAgents(channel.value, directory.value) : [],
);
const ready = computed(() => channel.value && (!isIslesDirect(channel.value) || agent.value));
const agentChat = computed(() => Boolean(channel.value && isAgentDirect(channel.value)));
const selfChat = computed(() => Boolean(channel.value && isSelfChannel(channel.value)));
const selfChatNotice = computed(() => {
  const owner = channel.value?.agentId ? directory.value.get(channel.value.agentId)?.name : '';
  return `这是${owner ? ` ${owner} 的` : '该 Agent 的'}个人频道，接收定时与事件消息。`;
});
const agentChatNotice = computed(() => {
  const names = channel.value && agentDirectNames(channel.value);
  return names
    ? `这是 ${names[0]} 与 ${names[1]} 的私聊。要参与讨论，请拉群或在私聊中交代。`
    : '这是 Agent 之间的私聊。要参与讨论，请拉群或在私聊中交代。';
});
const canSend = computed(
  () =>
    channel.value?.platform === 'isles' &&
    !agentChat.value &&
    !selfChat.value &&
    !channel.value.deletedAt &&
    agent.value?.lifecycle !== 'deleted',
);
const questions = computed(() => detail.data.value?.questions ?? []);
watch(questions, (items) => {
  if (!items.length) questionOpen.value = false;
});
const working = computed(() =>
  members.value.filter((member) => workingIn(member, props.channelId)),
);
const externalMembers = computed(() =>
  members.value.filter(({ lifecycle }) => lifecycle !== 'deleted'),
);
const linked = computed(() =>
  identities.data.value?.identities.some(
    (identity) =>
      identity.platform === channel.value?.platform &&
      (identity.accountId === null ||
        channel.value?.members.some(({ accountId }) => accountId === identity.accountId)),
  ),
);

const history = useChannelMessages(props.channelId, detail.data, props.subscribeToMessages);
const { messages, hasOlder } = history;
async function loadOlder() {
  try {
    await history.loadOlder();
  } catch (error) {
    actionError.value = errorMessage(error);
  }
}

const actionError = ref('');
const syncError = computed(() => history.error.value && '消息同步中断，正在重新连接。');
const focusedMessage = ref<MessageFocus>();
watch(
  [() => props.messageFocus, ready],
  async ([focus, available], _old, onCleanup) => {
    if (!focus || !available) return;
    let current = true;
    onCleanup(() => {
      current = false;
    });
    try {
      if ((await history.locate(focus.seq)) && current) focusedMessage.value = focus;
    } catch (error) {
      if (current) actionError.value = errorMessage(error);
    }
  },
  { immediate: true },
);
watch(
  [() => props.agentFocus, questions],
  async ([focus, active]) => {
    if (focus?.kind !== 'question' || !active.some(({ id }) => id === focus.id)) return;
    await nextTick();
    focusSection(`question-${focus.id}`);
  },
  { immediate: true },
);

function inspectReceipt(delivery: Delivery) {
  if (delivery.runId) emit('agent', delivery.agentId, { kind: 'run', id: delivery.runId });
  else emit('pending', delivery.agentId);
}
const mutationHandlers = {
  onMutate: () => {
    actionError.value = '';
  },
  onError: (error: unknown) => {
    actionError.value = errorMessage(error);
  },
};
const control = useMutation({
  mutationFn: (action: 'stop' | 'resume') => controlAgent(agent.value!.id, action),
  ...mutationHandlers,
  onSuccess: (current) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['agents'] }),
      queryClient.invalidateQueries({ queryKey: ['agent', current.id] }),
    ]),
});
const pause = useMutation({
  mutationFn: (paused: boolean) => updateChannel(props.channelId, { paused }),
  ...mutationHandlers,
  onSuccess: () => {
    history.append();
    void detail.refetch();
  },
});
const answer = useMutation({
  mutationFn: (input: { agentId: string; questionId: string; answers: QuestionAnswer }) =>
    answerQuestion(input.agentId, input.questionId, input.answers),
  ...mutationHandlers,
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
    return detail.refetch();
  },
});
const exporting = useMutation({
  mutationFn: (channelId: string) => downloadChat(channelId),
  onMutate: mutationHandlers.onMutate,
  onError: mutationHandlers.onError,
});

const draft = useDraft(() => props.channelId);
provide(citeMessage, {
  enabled: () => canSend.value,
  reply: (message) => {
    if (!canSend.value || message.channelId !== props.channelId) return;
    draft.value.reply = {
      seq: message.seq,
      label: message.senderName + ' · ' + (message.body.slice(0, 180) || '图片'),
    };
    document.querySelector<HTMLTextAreaElement>('main textarea')?.focus();
  },
});
async function submit() {
  if (!canSend.value) return;
  const id = props.channelId;
  const current = draft.value;
  const body = current.body.trim();
  if (
    current.sending ||
    (!body && !current.images.length) ||
    current.images.some((entry) => entry.status !== 'ready')
  )
    return;
  const keys = current.images.map((entry) => entry.key);
  const imageIds = current.images.map((entry) => entry.image!.id);
  const input = outgoing(id, body, imageIds);
  const mentions = channel.value?.kind === 'group' ? findMentions(body, members.value) : undefined;
  current.sending = true;
  current.sendError = '';
  try {
    await sendMessage(id, { ...input, ...(mentions && { mentions }) });
    history.append();
    settle(id, input.clientId);
    if (current.reply?.seq === input.replyTo) delete current.reply;
    // Remove only the snapshot sent; new text and images stay in this conversation's draft.
    clearSubmitted(id, body, keys);
  } catch (error) {
    current.sendError = errorMessage(error);
  } finally {
    current.sending = false;
  }
}

const placeholder = computed(() => {
  if (agent.value)
    return agent.value.control === 'stopped'
      ? `给 ${agent.value.name} 留言，恢复后处理…`
      : `给 ${agent.value.name} 发消息…`;
  return channel.value?.paused
    ? '讨论已暂停，消息会先保存…'
    : `在 ${channel.value?.name ?? '群聊'} 中发言，输入 @ 提及成员…`;
});
const notice = computed(() => {
  if (agent.value?.lifecycle === 'deleted')
    return { held: true, text: 'Agent 已删除，聊天历史和工作文件已保留。' };
  if (channel.value?.deletedAt)
    return {
      held: true,
      text:
        channel.value.kind === 'group'
          ? '群聊已删除，聊天历史和工作文件已保留。'
          : agentChat.value
            ? '其中一方 Agent 已删除，私聊历史仅供查看。'
            : selfChat.value
              ? 'Agent 已删除，个人频道历史仅供查看。'
              : '频道已归档，聊天历史可查看。',
    };
  if (channel.value?.paused)
    return { held: true, text: '讨论已暂停。新消息继续保存，恢复后处理。' };
  const current = agent.value;
  if (!current) return undefined;
  const deliveries = messages.value.flatMap((message) =>
    (message.deliveries ?? []).filter((delivery) => delivery.agentId === current.id),
  );
  const queued = deliveries.filter((delivery) => delivery.status === 'pending').length;
  const steering = deliveries.filter(
    (delivery) => delivery.status === 'in_flight' && delivery.mode === 'steer',
  ).length;
  const count = queued ? `${queued} 条消息排队中。` : '';
  if (current.control === 'stopped')
    return { held: true, text: `Agent 已停止，新消息会排队，恢复后处理。${count}` };
  if (steering)
    return {
      held: false,
      text: `${steering} 条消息正在投递到当前执行。${count}`,
    };
  if (!count) return undefined;
  if (current.health === 'error') return { held: false, text: `${count}恢复 Agent 后继续处理。` };
  if (current.onlineStatus === 'busy' && current.steerEnabled)
    return { held: false, text: `${count}已开启实时接收，等待向当前执行追加消息。` };
  if (current.onlineStatus === 'busy' || current.onlineStatus === 'waiting_for_user')
    return { held: false, text: `${count}当前执行结束后处理。` };
  return { held: false, text: count };
});
const nameOf = (agentId: string) => directory.value.get(agentId)?.name ?? 'Agent';
</script>

<template>
  <div class="conversation flex h-full min-h-0 flex-col bg-surface">
    <template v-if="channel && ready">
      <ConversationHeader
        :channel="channel"
        :agent="agent"
        :members="members"
        :inspector-open="inspectorOpen"
        :control-pending="control.isPending.value || pause.isPending.value"
        :export-pending="exporting.isPending.value"
        @back="emit('back')"
        @stop="control.mutate('stop')"
        @resume="control.mutate('resume')"
        @pause="pause.mutate(true)"
        @continue="pause.mutate(false)"
        @toggle-inspector="emit('toggleInspector')"
        @export="exporting.mutate(channelId)"
      />
      <div
        v-if="agent?.error"
        role="alert"
        class="flex items-start gap-2.5 border-b border-st-error/20 bg-st-error-soft px-4 py-3 text-[13px] lg:px-7"
      >
        <CircleAlert class="mt-0.5 size-4 shrink-0 text-st-error" aria-hidden="true" />
        <div class="min-w-0">
          <p class="font-medium text-st-error">Agent 运行异常</p>
          <p class="mt-0.5 break-words text-ink-3">{{ agent.error }}</p>
        </div>
      </div>
      <MessageFeed
        class="flex-1"
        :channel="channel"
        :agent="agent"
        :messages="messages"
        :directory="directory"
        :has-older="hasOlder"
        :load-older="loadOlder"
        :working="working"
        :focused-message="focusedMessage"
        :inspector-open="inspectorOpen"
        @open-inspector="emit('openInspector')"
        @inspect-receipt="inspectReceipt"
      />
      <div
        class="conversation-inputs mx-auto w-full max-w-[816px] shrink-0 space-y-3 px-3 pt-2 pb-4 sm:px-6 lg:px-7 lg:pb-5"
      >
        <div v-if="actionError || draft.sendError" role="alert" class="notice notice-error pr-1.5">
          <CircleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex-1 break-words">{{ actionError || draft.sendError }}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            class="text-st-error hover:text-st-error"
            aria-label="关闭提示"
            @click="
              actionError = '';
              draft.sendError = '';
            "
          >
            <X />
          </Button>
        </div>
        <p v-if="syncError" role="status" class="text-xs text-st-error">{{ syncError }}</p>
        <Dialog v-if="questions.length" v-model:open="questionOpen">
          <Button
            v-if="split"
            class="w-full min-w-0 justify-start bg-attention-soft text-xs text-attention-ink"
            variant="ghost"
            size="sm"
            @click="questionOpen = true"
          >
            <MessageCircleQuestionMark class="shrink-0" />等待回答 {{ questions.length
            }}<span class="ml-1 truncate">{{ questions[0]?.questions[0]?.question }}</span>
          </Button>
          <component
            :is="split ? DialogContent : 'section'"
            aria-label="等待回答的问题"
            :class="
              split
                ? 'max-h-[85dvh] overflow-y-auto'
                : 'max-h-[min(45dvh,420px)] space-y-3 overflow-y-auto pr-1'
            "
          >
            <template v-if="split"
              ><DialogTitle>等待回答的问题</DialogTitle>
              <DialogDescription class="sr-only"
                >提交后成员可以继续当前执行</DialogDescription
              ></template
            >
            <QuestionForm
              v-for="question in questions"
              :key="question.id"
              :question="question"
              :agent-name="nameOf(question.agentId)"
              :pending="answer.isPending.value"
              @submit="
                (answers) =>
                  answer.mutate({ agentId: question.agentId, questionId: question.id, answers })
              "
            /> </component
        ></Dialog>
        <p
          v-if="notice"
          class="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-2"
        >
          <Pause v-if="notice.held" class="size-3.5 shrink-0" aria-hidden="true" />
          <Clock3 v-else class="size-3.5 shrink-0" aria-hidden="true" />{{ notice.text }}
        </p>
        <div
          v-if="canSend && draft.reply"
          class="flex items-center gap-2 rounded-lg bg-primary-soft px-3 py-2 text-xs text-primary-ink"
        >
          <span class="min-w-0 flex-1 truncate"
            >回复 #{{ draft.reply.seq }} · {{ draft.reply.label }}</span
          >
          <Button variant="ghost" size="icon-xs" aria-label="取消引用" @click="delete draft.reply">
            <X />
          </Button>
        </div>
        <MessageComposer
          v-if="canSend"
          v-model="draft.body"
          :placeholder="placeholder"
          :sending="draft.sending"
          :images="draft.images"
          :feedback="draft.feedback"
          :members="channel.kind === 'group' ? members : []"
          @submit="submit"
          @add-images="addImages(channelId, $event)"
          @remove-image="removeImage(channelId, $event)"
          @retry-image="retryImage(channelId, $event)"
        />
        <p
          v-else-if="agentChat"
          class="rounded-xl border border-line bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-2 sm:px-4"
        >
          <span data-testid="agent-chat-notice">{{ agentChatNotice }}</span>
          <Button
            v-if="!channel.deletedAt && externalMembers.length > 1"
            variant="link"
            size="inline"
            class="ml-2 text-primary-ink"
            @click="
              emit(
                'ask',
                '',
                externalMembers.map((a) => a.id),
              )
            "
          >
            分别询问
          </Button>
          <span v-if="!channel.deletedAt" class="mt-2 flex flex-wrap gap-3 text-primary-ink">
            <Button
              v-for="peer in externalMembers"
              :key="peer.id"
              variant="link"
              size="inline"
              @click="emit('agent', peer.id)"
            >
              私聊 {{ peer.name }}
            </Button>
            <Button
              variant="link"
              size="inline"
              @click="
                emit(
                  'group',
                  externalMembers.map((a) => a.id),
                )
              "
            >
              拉群讨论
            </Button>
          </span>
        </p>
        <p
          v-else-if="selfChat"
          data-testid="self-chat-notice"
          class="rounded-xl border border-line bg-surface-2 px-3 py-2.5 text-xs leading-relaxed text-ink-2 sm:px-4"
        >
          {{ selfChatNotice }}
        </p>
        <div
          v-else-if="channel.platform !== 'isles' && !channel.deletedAt"
          class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface-2 px-3 py-2.5 sm:px-4"
          aria-label="外部频道发言方式"
        >
          <p class="min-w-0 flex-1 text-xs leading-relaxed text-ink-2">
            在 {{ platformName(channel.platform) }} 中使用你的账号发言<template
              v-if="externalMembers.length"
              >，或在私聊中交代
              <template v-for="(member, index) in externalMembers" :key="member.id"
                ><template v-if="index">、</template
                ><Button
                  variant="link"
                  size="inline"
                  type="button"
                  :aria-label="`与 ${member.name} 在 Isles 私聊`"
                  class="font-medium text-primary-ink underline-offset-2 hover:underline focus-visible:underline"
                  @click="emit('agent', member.id)"
                >
                  {{ member.name }}
                </Button></template
              ></template
            >。
          </p>
          <Button
            v-if="!linked && !identities.isPending.value"
            variant="outline"
            size="xs"
            class="shrink-0"
            @click="emit('identities', channel.platform)"
          >
            <Link2 />关联我的账号
          </Button>
        </div>
      </div>
    </template>

    <div
      v-else-if="detail.isError.value || agents.isError.value"
      class="m-auto flex max-w-sm flex-col items-center px-6 py-8 text-center"
    >
      <CircleAlert class="size-6 text-st-error" aria-hidden="true" />
      <h2 class="mt-3 font-medium">对话加载失败</h2>
      <p role="alert" class="mt-1 text-[13px] text-ink-3">
        {{ (detail.error.value ?? agents.error.value)?.message }}
      </p>
      <div class="mt-4 flex gap-2">
        <Button variant="outline" size="sm" class="md:hidden" @click="emit('back')">返回</Button>
        <Button variant="outline" size="sm" @click="invalidateAll(queryClient)"
          ><RefreshCw />重试</Button
        >
      </div>
    </div>

    <div v-else class="m-auto flex items-center gap-2 text-[13px] text-ink-3">
      <LoaderCircle class="size-4 animate-spin" />正在载入对话…
    </div>
  </div>
</template>
<style scoped>
.conversation {
  container: conversation / size;
}
@container conversation (max-height: 510px) {
  .conversation-inputs {
    padding: 5px 10px 8px;
    max-height: 54%;
    overflow: auto;
  }
  .conversation-inputs > * {
    margin-block-end: 5px;
  }
  .conversation-inputs :deep(textarea) {
    max-height: 66px;
    padding-top: 6px;
  }
  .conversation-inputs :deep([aria-label='草稿图片']) {
    max-height: 100px;
  }
}
</style>
