<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { ChevronDown } from '@lucide/vue';
import { cn } from '@/lib/utils';

// Attributes such as id, required and disabled belong on the <select>, not the wrapper.
defineOptions({ inheritAttrs: false });

const props = defineProps<{ class?: HTMLAttributes['class'] }>();
const model = defineModel<string | undefined>();
</script>

<template>
  <div data-slot="native-select-wrapper" :class="cn('relative', props.class)">
    <select
      v-model="model"
      data-slot="native-select"
      v-bind="$attrs"
      class="h-9 w-full min-w-0 appearance-none cursor-pointer truncate rounded-lg border border-input bg-surface py-1 pr-8 pl-3 text-sm shadow-1 hover:border-ring/50 transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <slot />
    </select>
    <ChevronDown
      class="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground"
      aria-hidden="true"
    />
  </div>
</template>

<style>
/* Desktop pickers use the same palette as the Reka listbox. Touch devices keep their system sheet. */
@media (pointer: fine) {
  select[data-slot='native-select'],
  select[data-slot='native-select']::picker(select) {
    appearance: base-select;
  }
  select[data-slot='native-select']::picker-icon {
    display: none;
  }
  select[data-slot='native-select']::picker(select) {
    padding: 4px;
    margin-block: 5px;
    border: 1px solid var(--line);
    border-radius: 12px;
    box-shadow: var(--elev-3);
    color: var(--ink);
    background: var(--surface);
    max-height: min(40dvh, 320px);
    max-width: min(90vw, 42rem);
    overscroll-behavior: contain;
  }
  select[data-slot='native-select'] option {
    padding: 8px 11px;
    gap: 10px;
    border-radius: 8px;
    font-size: 13px;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  select[data-slot='native-select'] option::checkmark {
    order: 1;
    margin-left: auto;
  }
  select[data-slot='native-select'] option:is(:hover, :focus-visible) {
    background: var(--surface-hover);
  }
  select[data-slot='native-select'] option:checked {
    background: var(--primary-soft);
    color: var(--primary-ink);
  }
}
</style>
