<script setup lang="ts">
import { SlidersHorizontal, UserRound } from '@lucide/vue';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
defineProps<{ title: string; description: string; busy: boolean }>();
defineEmits<{ submit: [] }>();
</script>
<template>
  <DialogContent
    class="flex max-h-[calc(100dvh-2rem)] max-w-[870px] flex-col gap-0 overflow-hidden p-0"
    :class="busy && '[&>button]:hidden'"
  >
    <DialogHeader class="shrink-0 gap-1.5 border-b border-line py-4 pr-12 pl-5 text-left sm:px-6">
      <DialogTitle>{{ title }}</DialogTitle>
      <DialogDescription class="text-xs leading-relaxed text-ink-3">{{
        description
      }}</DialogDescription>
    </DialogHeader>
    <form class="flex min-h-0 flex-col" @submit.prevent="$emit('submit')">
      <div class="min-h-0 overflow-y-auto overscroll-contain">
        <fieldset :disabled="busy" class="grid min-w-0 gap-6 p-5 md:grid-cols-2 md:gap-7 lg:p-6">
          <section class="grid min-w-0 content-start gap-4">
            <h3 class="flex items-center gap-2 text-[13px] font-semibold text-primary-ink">
              <UserRound class="size-4" />身份与模型
            </h3>
            <slot name="basic" />
          </section>
          <section class="grid min-w-0 content-start gap-4">
            <h3 class="flex items-center gap-2 text-[13px] font-semibold text-primary-ink">
              <SlidersHorizontal class="size-4" />工作目录与权限
            </h3>
            <slot name="access" />
          </section>
        </fieldset>
      </div>
      <DialogFooter
        class="shrink-0 flex-row justify-end border-t border-line bg-surface-2 px-5 py-3 sm:px-6"
        ><slot name="actions"
      /></DialogFooter>
    </form>
  </DialogContent>
</template>
