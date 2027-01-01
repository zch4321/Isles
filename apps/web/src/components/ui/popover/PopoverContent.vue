<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { PopoverContent, PopoverPortal } from 'reka-ui';
import { cn } from '@/lib/utils';
defineOptions({ inheritAttrs: false });
const props = defineProps<{ class?: HTMLAttributes['class'] }>();
</script>
<template>
  <PopoverPortal>
    <PopoverContent
      :side-offset="8"
      :collision-padding="12"
      v-bind="$attrs"
      data-slot="popover-content"
      :class="
        cn(
          'z-50 w-72 max-w-[calc(100vw-1.5rem)] max-h-(--reka-popover-content-available-height) overflow-auto rounded-2xl border border-line bg-popover p-4 text-sm text-popover-foreground shadow-3 outline-none',
          props.class,
        )
      "
    >
      <slot />
    </PopoverContent>
  </PopoverPortal>
</template>
