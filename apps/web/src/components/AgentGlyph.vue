<script setup lang="ts">
import { computed } from 'vue';
import { hueOf } from '@/lib/utils';
const props = defineProps<{ id: string }>();
const hue = computed(() => hueOf(props.id));
const shape = computed(() => hue.value % 4);
</script>
<template>
  <svg
    class="agent-glyph"
    viewBox="0 0 44 44"
    :style="{ '--agent-hue': hue }"
    aria-hidden="true"
    fill="none"
  >
    <rect width="44" height="44" rx="14" fill="currentColor" opacity=".14" />
    <g stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
      <path v-if="shape === 0" d="M14 17 10 9l10 5m4 0 10-5-4 8" fill="currentColor" />
      <path
        v-else-if="shape === 1"
        d="M22 17v-6m0 0q-7 0-8-5 8 0 8 5Zm0 0q6 0 7-5-7 0-7 5"
        fill="currentColor"
      />
      <path v-else-if="shape === 2" d="M17 18 14 9m13 9 3-9M13 9h2m14 0h2" />
      <g v-else>
        <path d="M22 16V9" />
        <circle cx="22" cy="9" r="2" fill="currentColor" />
      </g>
      <path d="M7 22v5m30-5v5" stroke-width="3" />
    </g>
    <rect x="8.5" y="13.5" width="27" height="21" rx="9" fill="currentColor" />
    <rect x="11.5" y="17" width="21" height="14" rx="6.5" fill="#fff" />
    <g stroke="currentColor" stroke-width="2.8" stroke-linecap="round">
      <path v-if="shape === 2" d="M15 24l2-1.7 2 1.7m6 0 2-1.7 2 1.7" stroke-width="2" />
      <path v-else d="M17.5 22.5v3m9-3v3" />
    </g>
  </svg>
</template>
<style scoped>
.agent-glyph {
  color: oklch(0.55 0.155 var(--agent-hue));
  flex: none;
}
@media (prefers-color-scheme: dark) {
  .agent-glyph {
    color: oklch(0.73 0.14 var(--agent-hue));
  }
}
</style>
