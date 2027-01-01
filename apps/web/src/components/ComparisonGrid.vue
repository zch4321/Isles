<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronLeft, ChevronRight } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';

const props = defineProps<{ people: { id: string; name: string }[] }>();
const strip = ref<HTMLElement>();
const active = ref(0);
const options = computed(() =>
  props.people.map((person, i) => ({
    value: person.id,
    label: `${person.name} · ${i + 1} / ${props.people.length}`,
  })),
);
function go(i: number) {
  const view = strip.value;
  const col = view?.children[i] as HTMLElement | undefined;
  if (!view || !col) return;
  view.scrollLeft = col.offsetLeft;
  active.value = i;
}
function sync() {
  const view = strip.value;
  if (!view) return;
  const second = view.children[1] as HTMLElement | undefined;
  if (second?.offsetLeft)
    active.value = Math.min(
      props.people.length - 1,
      Math.round(view.scrollLeft / second.offsetLeft),
    );
}
</script>
<template>
  <div v-if="people.length > 1" class="flex items-center gap-2 sm:hidden">
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="上一位成员"
      :disabled="!active"
      @click="go(active - 1)"
      ><ChevronLeft
    /></Button>
    <Select
      :model-value="people[active]?.id ?? ''"
      :options="options"
      class="h-8 min-w-0 flex-1 text-xs"
      aria-label="切换对照成员"
      @update:model-value="(id) => go(people.findIndex((p) => p.id === id))"
    />
    <Button
      variant="outline"
      size="icon-sm"
      aria-label="下一位成员"
      :disabled="active >= people.length - 1"
      @click="go(active + 1)"
      ><ChevronRight
    /></Button>
  </div>
  <div
    ref="strip"
    class="comparison"
    role="region"
    aria-label="成员回复对照"
    @scroll.passive="sync"
  >
    <section v-for="person in people" :key="person.id" class="column" :aria-label="person.name">
      <slot :agent-id="person.id" />
    </section>
  </div>
</template>
<style scoped>
.comparison {
  position: relative;
  display: flex;
  gap: 14px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  min-width: 0;
  scroll-snap-type: x proximity;
}
.column {
  flex: 1 0 min(282px, 100%);
  min-width: 0;
  display: flex;
  flex-direction: column;
  scroll-snap-align: start;
  border-radius: 12px;
  border: 1px solid var(--line);
  height: clamp(260px, 44dvh, 480px);
  overflow: hidden;
}
@media (max-width: 639px) {
  .comparison {
    scroll-snap-type: x mandatory;
  }
  .column {
    flex-basis: 100%;
    height: clamp(188px, 37dvh, 360px);
  }
}
</style>
