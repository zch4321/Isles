<script setup lang="ts">
import { computed, ref } from 'vue';
import { Search, Users, X } from '@lucide/vue';
import {
  ComboboxAnchor,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxPortal,
  ComboboxRoot,
  ComboboxViewport,
} from 'reka-ui';
import { Button } from '@/components/ui/button';
import { inputStyle } from '@/components/ui/input';
import AgentGlyph from '../AgentGlyph.vue';
import type { Selection, Team } from '@/lib/org-model';

const props = defineProps<{ team: Team }>();
const emit = defineEmits<{ select: [value: Selection] }>();
const search = ref('');
const open = ref(false);
const entries = computed(() => [
  ...props.team.members.map((a) => ({
    id: a.id,
    kind: 'agent' as const,
    name: a.name,
    detail: a.role || a.harness,
    info: [a.model, a.harness, a.role].join(' '),
  })),
  ...props.team.groups.map((g) => ({
    id: g.id,
    kind: 'group' as const,
    name: g.name,
    detail: `群聊 · ${g.count} 人`,
    info: '群聊',
  })),
]);
const matches = computed(() => {
  const query = search.value.trim().toLowerCase();
  return entries.value.filter((row) => (row.name + ' ' + row.info).toLowerCase().includes(query));
});
function pick(value: unknown) {
  const row = matches.value.find((m) => m.id === value);
  if (!row) return;
  open.value = false;
  search.value = '';
  emit('select', { kind: row.kind, id: row.id });
}
</script>
<template>
  <ComboboxRoot
    v-model:open="open"
    :model-value="null"
    ignore-filter
    open-on-focus
    class="min-w-0"
    @update:model-value="pick"
  >
    <ComboboxAnchor class="relative flex items-center">
      <ComboboxInput
        v-model="search"
        aria-label="定位成员或群聊"
        autocomplete="off"
        placeholder="成员、角色或群聊"
        :class="inputStyle('h-8.5 cursor-text truncate pr-7 pl-8 text-xs shadow-none md:text-xs')"
      />
      <Search class="pointer-events-none absolute left-2.5 size-3.5 text-ink-3" />
      <Button
        v-if="search"
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="清除搜索"
        class="absolute right-1"
        @click="search = ''"
        ><X
      /></Button>
    </ComboboxAnchor>
    <ComboboxPortal>
      <ComboboxContent
        position="popper"
        align="start"
        :side-offset="6"
        :collision-padding="12"
        class="z-[60] max-h-[min(21rem,var(--reka-combobox-content-available-height))] w-[min(20rem,90vw)] overflow-hidden rounded-xl border border-line bg-popover p-1.5 shadow-3"
      >
        <ComboboxViewport>
          <ComboboxItem
            v-for="entry in matches"
            :key="entry.id"
            :value="entry.id"
            class="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-xs outline-none data-highlighted:bg-primary-soft data-highlighted:text-primary-ink"
          >
            <AgentGlyph v-if="entry.kind === 'agent'" :id="entry.id" class="size-6" /><Users
              v-else
              class="size-5 shrink-0 text-primary-ink"
            />
            <span class="truncate font-medium">{{ entry.name }}</span
            ><span class="ml-auto max-w-[44%] truncate text-ink-3">{{ entry.detail }}</span>
          </ComboboxItem>
          <p v-if="!matches.length" class="p-3 text-xs text-ink-3" role="status">
            没有匹配的成员或群聊
          </p>
        </ComboboxViewport>
      </ComboboxContent>
    </ComboboxPortal>
  </ComboboxRoot>
</template>
