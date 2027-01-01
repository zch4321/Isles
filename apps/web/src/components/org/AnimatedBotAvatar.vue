<script setup lang="ts">
import { agentStatusTone, type AgentDisplayStatus } from '@/lib/format';
import AgentGlyph from '../AgentGlyph.vue';
defineProps<{ id: string; status: AgentDisplayStatus }>();
</script>
<template>
  <span class="agent-icon" aria-hidden="true"
    ><AgentGlyph :id="id" /><i :class="agentStatusTone[status]"
  /></span>
</template>
<style scoped>
.agent-icon {
  position: relative;
  display: inline-flex;
  flex: none;
  align-self: center;
  width: 40px;
  height: 40px;
}
.agent-icon i {
  width: 10px;
  height: 10px;

  position: absolute;
  right: -2px;
  bottom: -1px;
  box-shadow: 0 0 0 2.5px var(--surface);
  border-radius: 50%;
}
.agent-icon .agent-glyph {
  width: 100%;
  height: 100%;
}
</style>
