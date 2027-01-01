<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { Check, ChevronDown, ChevronUp } from '@lucide/vue';
import {
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui';
import { cn } from '@/lib/utils';
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  class?: HTMLAttributes['class'];
  options: readonly { value: string; label: string; disabled?: boolean }[];
  placeholder?: string;
  disabled?: boolean;
}>();
const model = defineModel<string>({ required: true });
</script>
<template>
  <SelectRoot v-model="model" :disabled="disabled">
    <SelectTrigger
      v-bind="$attrs"
      data-slot="select-trigger"
      :class="
        cn(
          'inline-flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-surface px-3 text-[13px] text-ink shadow-1 outline-none transition-colors hover:border-ring/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 data-[state=open]:border-ring [&>span]:truncate',
          props.class,
        )
      "
    >
      <SelectValue :placeholder="placeholder ?? '请选择'" />
      <SelectIcon as-child
        ><ChevronDown class="size-4 shrink-0 text-muted-foreground"
      /></SelectIcon>
    </SelectTrigger>
    <SelectPortal>
      <SelectContent
        data-slot="select-content"
        position="popper"
        :side-offset="5"
        :collision-padding="10"
        class="z-[70] max-h-[min(var(--reka-select-content-available-height),20rem)] min-w-(--reka-select-trigger-width) overflow-hidden rounded-xl border border-line bg-popover p-1 text-[13px] text-popover-foreground shadow-3"
      >
        <SelectScrollUpButton class="grid h-5 place-items-center"
          ><ChevronUp class="size-4"
        /></SelectScrollUpButton>
        <SelectViewport>
          <SelectItem
            v-for="item in options"
            :key="item.value"
            :value="item.value"
            :text-value="item.label"
            :disabled="item.disabled ?? false"
            :title="item.label"
            class="relative flex max-w-[min(24rem,85vw)] cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 pr-8 outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-surface-hover data-[state=checked]:bg-primary-soft data-[state=checked]:text-primary-ink"
          >
            <SelectItemText class="truncate">{{ item.label }}</SelectItemText>
            <SelectItemIndicator class="absolute right-2.5"
              ><Check class="size-3.5"
            /></SelectItemIndicator>
          </SelectItem>
        </SelectViewport>
        <SelectScrollDownButton class="grid h-5 place-items-center"
          ><ChevronDown class="size-4"
        /></SelectScrollDownButton>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
