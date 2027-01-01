<script setup lang="ts">
import type { Channel } from '@isles/contracts';
import { CircleAlert, Pause } from '@lucide/vue';
import { computed } from 'vue';
import GroupAvatar from './GroupAvatar.vue';
import ParticipantAvatar from './ParticipantAvatar.vue';
import {
  channelAgents,
  directAgent,
  lastActivity,
  preview,
  workingIn,
  type Directory,
} from '@/lib/channels';
import { agentDisplayStatus, listTime } from '@/lib/format';

const props = defineProps<{
  channel: Channel;
  platformName: string;
  directory: Directory;
  selected: boolean;
  /** Nesting level in the Agents list: created Agents sit under their creator. */
  depth?: number;
}>();

const agent = computed(() => directAgent(props.channel, props.directory));
const members = computed(() => channelAgents(props.channel, props.directory));
const summary = computed(() => {
  if (agent.value && workingIn(agent.value, props.channel.id))
    return { text: '正在处理…', active: true };
  const running = members.value.filter((member) => workingIn(member, props.channel.id)).length;
  if (
    props.channel.kind === 'group' &&
    running &&
    !props.channel.paused &&
    !props.channel.deletedAt
  )
    return { text: `${running} 位成员正在处理…`, active: true };
  return {
    text:
      preview(props.channel) ??
      (agent.value
        ? agent.value.model
        : props.channel.peerAgentId
          ? 'Agent 私聊'
          : `${props.channel.members.length} 位成员`),
    active: false,
  };
});
// Paused groups and stopped Agents both hold new messages until resumed.
const held = computed(() =>
  agent.value
    ? agent.value.control === 'stopped'
    : props.channel.paused && !props.channel.deletedAt,
);
</script>

<template>
  <button
    type="button"
    :aria-current="selected || undefined"
    :data-depth="depth"
    :style="
      depth ? { marginLeft: `${depth * 16}px`, width: `calc(100% - ${depth * 16}px)` } : undefined
    "
    class="group relative flex min-h-14 w-full items-center gap-2.5 rounded-[9px] px-3 py-2.5 text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none aria-[current=true]:bg-primary-soft aria-[current=true]:[--avatar-ring:var(--primary-soft)]"
  >
    <span
      v-if="selected"
      aria-hidden="true"
      class="absolute top-1/2 left-0 h-6 w-[3px] -translate-y-1/2 rounded-full bg-primary-ink"
    />
    <ParticipantAvatar
      v-if="agent"
      :name="agent.name"
      agent
      :identity="agent.id"
      :status="agentDisplayStatus(agent)"
    />
    <GroupAvatar v-else-if="channel.kind === 'group'" :identity="channel.id" />
    <ParticipantAvatar v-else :name="channel.name" :identity="channel.id" />
    <span class="min-w-0 flex-1">
      <span class="flex items-baseline gap-2">
        <span
          class="truncate text-[13px] font-semibold text-ink group-aria-[current=true]:text-primary-ink"
          >{{ channel.name }}</span
        >
        <span
          v-if="agent?.role"
          data-testid="agent-role"
          class="min-w-0 shrink truncate text-[11px] text-ink-3"
          >{{ agent.role }}</span
        >
        <span
          v-if="channel.platform !== 'isles'"
          class="shrink-0 rounded bg-surface-2 px-1.5 text-[10px] leading-4 font-semibold text-ink-2"
          >{{ platformName }}</span
        >
        <time class="ml-auto shrink-0 text-[11px] text-ink-3 tabular-nums">{{
          listTime(lastActivity(channel))
        }}</time>
      </span>
      <span class="mt-1 flex items-center gap-1.5 text-[11px] text-ink-3">
        <span
          :class="[
            'min-w-0 flex-1 truncate',
            summary.active ? 'text-st-running' : 'group-aria-[current=true]:text-primary-ink',
          ]"
          >{{ summary.text }}</span
        >
        <span class="flex min-w-3.5 shrink-0 items-center justify-end gap-1.5">
          <span v-if="agent?.lifecycle === 'deleted' || channel.deletedAt">已删除</span>
          <template v-if="held">
            <Pause class="size-3.5 shrink-0" aria-hidden="true" /><span class="sr-only">{{
              agent ? '已停止' : '已暂停'
            }}</span>
          </template>
          <template v-else-if="agent?.onlineStatus === 'needs_attention'">
            <CircleAlert class="size-3.5 shrink-0 text-st-error" aria-hidden="true" /><span
              class="sr-only"
              >需要处理</span
            >
          </template>
        </span>
      </span>
    </span>
  </button>
</template>
