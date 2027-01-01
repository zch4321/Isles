<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { inputStyle } from './styles';

const props = defineProps<{ class?: HTMLAttributes['class'] }>();
const model = defineModel<string | undefined>();
</script>

<template>
  <input v-model="model" data-slot="input" :class="inputStyle(props.class)" />
</template>
