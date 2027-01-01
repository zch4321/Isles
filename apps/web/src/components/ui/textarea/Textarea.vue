<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';
const props = defineProps<{ class?: HTMLAttributes['class'] }>();
const model = defineModel<string | undefined>();
</script>
<template>
  <textarea
    v-model="model"
    data-slot="textarea"
    :class="
      cn(
        'flex w-full min-w-0 resize-y rounded-lg border border-input bg-surface px-3 py-2 text-sm shadow-1 transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50',
        props.class,
      )
    "
  />
</template>
