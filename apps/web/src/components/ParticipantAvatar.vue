<script setup lang="ts">
import AgentGlyph from './AgentGlyph.vue';
import { computed } from 'vue';
import { agentStatusTone, type AgentDisplayStatus } from '@/lib/format';
import { cn, hueOf } from '@/lib/utils';

const props = withDefaults(
  defineProps<{
    name: string;
    /** Stable ID that picks the tint; omitted for the human user. */
    identity?: string | undefined;
    agent?: boolean;
    status?: AgentDisplayStatus | undefined;
    size?: 'sm' | 'md' | 'lg';
  }>(),
  { identity: undefined, agent: false, status: undefined, size: 'md' },
);

const hue = computed(() => (props.identity ? hueOf(props.identity) : undefined));
// Names usually start with the harness ("codex-astra-1"), which would give every Agent the same letter.
const initial = computed(() => {
  const base = props.name.replace(/^(codex|kimi(code)?|claude(code)?)[-_\s]+/i, '') || props.name;
  return ([...base][0] ?? '?').toUpperCase();
});
const sizes = { sm: 'size-7 text-xs', md: 'size-8 text-[13px]', lg: 'size-12 text-lg' };
</script>

<template>
  <span
    aria-hidden="true"
    :class="
      cn(
        'relative inline-flex shrink-0 items-center justify-center font-semibold tracking-tight select-none',
        sizes[size],
        // Agents are rounded squares with their own tint; the human is a dark circle.
        hue === undefined
          ? 'rounded-full bg-ink text-bg'
          : agent
            ? 'rounded-[30%]'
            : 'avatar-tint rounded-[30%]',
      )
    "
    :style="hue === undefined ? undefined : { '--hue': hue }"
  >
    <AgentGlyph v-if="agent && identity" :id="identity" class="size-full" /><template v-else>{{
      initial
    }}</template>
    <span
      v-if="status"
      :class="
        cn(
          'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-(--avatar-ring)',
          agentStatusTone[status],
          status === 'busy' && 'status-breathe',
        )
      "
    />
  </span>
</template>
