<script setup lang="ts">
import { Check } from '@lucide/vue';
import { CheckboxIndicator, CheckboxRoot } from 'reka-ui';
import { cn } from '@/lib/utils';
import type { HTMLAttributes } from 'vue';
const props = defineProps<{ class?: HTMLAttributes['class'] }>();
</script>
<template>
  <CheckboxRoot
    data-slot="checkbox"
    :class="
      cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] border border-line-strong bg-surface text-primary-foreground shadow-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/35 disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary',
        props.class,
      )
    "
  >
    <CheckboxIndicator><Check class="size-3.5" /></CheckboxIndicator>
  </CheckboxRoot>
</template>
