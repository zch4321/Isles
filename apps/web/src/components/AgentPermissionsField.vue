<script setup lang="ts">
import type { AgentPermissions } from '@isles/contracts';

defineProps<{ id: string; disabled?: boolean }>();
const permissions = defineModel<AgentPermissions>({ required: true });

const options = [
  {
    key: 'createGroups',
    label: '建群与管理自己建的群',
    description: '创建群聊、邀请 Agent，并移出成员、删除自己创建的群。',
  },
  {
    key: 'createAgents',
    label: '创建 Agent',
    description: '创建 Agent，并更新、删除自己直接创建的 Agent。',
  },
  {
    key: 'createEventSources',
    label: '创建事件源',
    description: '创建接收外部事件的事件源。',
  },
] as const;

function toggle(key: keyof AgentPermissions, checked: boolean) {
  permissions.value = { ...permissions.value, [key]: checked };
}
</script>

<template>
  <fieldset class="grid gap-2.5 rounded-md border px-3 py-2.5">
    <legend class="px-1 text-[13px] font-medium">权限</legend>
    <div v-for="option in options" :key="option.key" class="flex items-start gap-2.5">
      <input
        :id="`${id}-${option.key}`"
        type="checkbox"
        class="mt-0.5 size-4 shrink-0 accent-primary"
        :checked="permissions[option.key]"
        :disabled="disabled"
        :aria-describedby="`${id}-${option.key}-hint`"
        @change="toggle(option.key, ($event.target as HTMLInputElement).checked)"
      />
      <div class="min-w-0 flex-1">
        <label :for="`${id}-${option.key}`" class="text-[13px] font-medium">{{
          option.label
        }}</label>
        <p
          :id="`${id}-${option.key}-hint`"
          class="mt-0.5 text-xs leading-relaxed text-muted-foreground"
        >
          {{ option.description }}
        </p>
      </div>
    </div>
    <slot />
  </fieldset>
</template>
