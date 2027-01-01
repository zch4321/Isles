<script setup lang="ts">
import { computed } from 'vue';
import { ChevronDown, ChevronRight, Users } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import {
  descendants,
  subtreeStats,
  type OrgMember,
  type Room,
  type Selection,
} from '@/lib/org-model';
import AgentGlyph from '../AgentGlyph.vue';
import StatusBadge from '../StatusBadge.vue';
const props = defineProps<{
  members: OrgMember[];
  groups: Room[];
  collapsed: ReadonlySet<string>;
  selection: Selection | undefined;
}>();
const emit = defineEmits<{ select: [target: Selection]; toggle: [id: string] }>();
const rows = computed(() => {
  const children = descendants(props.members);
  const stats = subtreeStats(props.members, children);
  const ids = new Set(props.members.map((a) => a.id));
  const result: { agent: OrgMember; depth: number; stats: ReturnType<typeof stats.get> }[] = [];
  function walk(agent: OrgMember, depth: number) {
    result.push({ agent, depth, stats: stats.get(agent.id) });
    if (!props.collapsed.has(agent.id))
      for (const child of children.get(agent.id) ?? []) walk(child, depth + 1);
  }
  for (const agent of props.members) if (!ids.has(agent.createdBy)) walk(agent, 0);
  return result;
});
</script>
<template>
  <div class="org-outline h-full overflow-auto bg-surface" data-testid="org-outline">
    <div
      class="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-line bg-surface-2 px-4 py-2 text-xs font-medium text-ink-3"
    >
      <span>成员与创建层级</span><span class="mr-2">当前状态</span>
    </div>
    <div
      v-for="{ agent, depth, stats } in rows"
      :key="agent.id"
      class="member-line flex items-center gap-1 border-b border-line px-2 hover:bg-surface-hover"
      :class="{ 'bg-primary-soft': selection?.id === agent.id }"
      :style="{ paddingLeft: 'min(' + (8 + depth * 20) + 'px, 24%)' }"
    >
      <Button
        v-if="stats?.total"
        size="icon-xs"
        variant="ghost"
        :aria-label="(collapsed.has(agent.id) ? '展开' : '折叠') + agent.name + '的下属'"
        :aria-expanded="!collapsed.has(agent.id)"
        @click="emit('toggle', agent.id)"
      >
        <ChevronRight v-if="collapsed.has(agent.id)" /><ChevronDown v-else />
      </Button>
      <span v-else class="w-6 shrink-0" />
      <Button
        class="h-auto min-w-0 flex-1 shrink justify-start gap-2 rounded-none px-1 py-2.5 text-left hover:bg-transparent dark:hover:bg-transparent"
        variant="ghost"
        :data-member-id="agent.id"
        :aria-label="'查看成员 ' + agent.name"
        @click="emit('select', { kind: 'agent', id: agent.id })"
      >
        <AgentGlyph :id="agent.id" class="size-8 shrink-0" />
        <span class="flex min-w-0 flex-1 flex-col gap-0.5"
          ><span class="truncate text-[13px] font-semibold">{{ agent.name }}</span>
          <small class="truncate text-[11px] font-normal text-ink-3"
            >{{ agent.role || agent.model
            }}<template v-if="stats?.total"> · {{ stats.total }} 位下属</template></small
          >
          <small
            v-if="collapsed.has(agent.id) && stats?.decisions"
            class="font-medium text-attention-ink"
            >下属待决定 {{ stats.decisions }}</small
          >
        </span>
        <span class="outline-activity min-w-0 flex-1 truncate text-xs text-ink-2"
          >{{ agent.harness }} · {{ agent.activity }}</span
        >
        <span
          v-if="agent.decisions"
          class="rounded bg-attention-soft px-1.5 py-1 text-[11px] text-attention-ink"
          >待决定 {{ agent.decisions }}</span
        >
        <span
          v-else-if="agent.notices"
          class="rounded bg-primary-soft px-1.5 py-1 text-[11px] text-primary-ink"
          >告知 {{ agent.notices }}</span
        >
        <StatusBadge v-else :status="agent.onlineStatus" />
      </Button>
    </div>
    <template v-if="groups.length">
      <h3 class="border-b border-line bg-surface-2 px-4 py-2 text-xs text-ink-3">群聊</h3>
      <Button
        v-for="group in groups"
        :key="group.id"
        variant="ghost"
        class="w-full justify-start rounded-none border-b border-line text-xs"
        :class="{ 'bg-primary-soft': selection?.id === group.id }"
        :data-member-id="group.id"
        @click="emit('select', { kind: 'group', id: group.id })"
      >
        <Users class="text-primary-ink" /><span class="truncate">{{ group.name }}</span
        ><span class="ml-auto text-ink-3">{{ group.count }} 人</span>
      </Button>
    </template>
  </div>
</template>
<style scoped>
@container (max-width: 580px) {
  .outline-activity {
    display: none;
  }
}
</style>
