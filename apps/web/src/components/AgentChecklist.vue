<script setup lang="ts">
import type { Agent } from '@isles/contracts';
import { Checkbox, CheckboxGroup } from '@/components/ui/checkbox';
import ParticipantAvatar from './ParticipantAvatar.vue';
import { useHarnesses } from '@/api/queries';

defineProps<{ agents: Agent[]; tiles?: boolean }>();
const selected = defineModel<string[]>({ required: true });
const harnesses = useHarnesses();
const harnessName = (id: string) =>
  harnesses.data.value?.harnesses.find((harness) => harness.id === id)?.displayName ?? id;
</script>

<template>
  <CheckboxGroup
    v-model="selected"
    aria-label="选择成员"
    as="ul"
    class="grid max-h-[min(330px,36dvh)] min-w-0 overflow-y-auto"
    :class="
      tiles
        ? 'grid-cols-[repeat(auto-fill,minmax(min(190px,100%),1fr))] gap-2'
        : 'gap-0.5 rounded-lg border border-line p-1'
    "
  >
    <li v-for="agent in agents" :key="agent.id" class="min-w-0">
      <label
        class="flex h-full cursor-pointer items-center gap-2.5 border border-transparent transition-colors hover:bg-surface-hover has-[[aria-checked=true]]:bg-primary-soft"
        :class="
          tiles
            ? 'rounded-xl border-line p-2.5 has-[[aria-checked=true]]:border-primary'
            : 'rounded-md px-2 py-[7px]'
        "
      >
        <Checkbox :value="agent.id" :aria-label="agent.name" :class="{ 'order-last': tiles }" />
        <ParticipantAvatar :name="agent.name" agent :identity="agent.id" size="sm" />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-[13px] font-medium">{{ agent.name }}</span>
          <span class="block truncate text-xs text-ink-3">{{
            tiles && agent.role ? agent.role : harnessName(agent.harness) + ' · ' + agent.model
          }}</span>
        </span>
      </label>
    </li>
  </CheckboxGroup>
</template>
