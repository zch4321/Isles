<script setup lang="ts">
import { Checkbox } from '@/components/ui/checkbox';
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { fetchCapabilities } from '@/api/isles';

defineProps<{ id: string; disabled: boolean }>();
const tools = defineModel<string[]>('tools', { required: true });
const skills = defineModel<string[]>('skills', { required: true });
const catalog = useQuery({ queryKey: ['capabilities'], queryFn: fetchCapabilities });
const fields = { tools, skills };
const entries = computed(() =>
  (['tools', 'skills'] as const).flatMap((key) => {
    const available = catalog.data.value?.[key] ?? [];
    const ids = new Set(available.map((entry) => entry.id));
    return [
      ...available.map((entry) => ({
        key,
        id: entry.id,
        label: entry.kind === 'browser' ? '独立浏览器' : entry.id,
        badge: entry.kind === 'browser' ? '内置' : entry.kind === 'skill' ? '技能' : 'MCP',
        description: entry.description,
      })),
      ...fields[key].value
        .filter((id) => !ids.has(id))
        .map((id) => ({
          key,
          id,
          label: id,
          badge: '配置已移除',
          description: '取消勾选可从成员设置中移除。',
        })),
    ];
  }),
);
function toggle(key: keyof typeof fields, id: string, selected: boolean) {
  const field = fields[key];
  field.value = selected ? [...field.value, id] : field.value.filter((value) => value !== id);
}
</script>

<template>
  <fieldset class="grid min-w-0 gap-2.5 rounded-md border px-3 py-2.5" :disabled="disabled">
    <legend class="px-1 text-[13px] font-medium">工具和技能</legend>
    <p v-if="catalog.isPending.value" class="text-xs text-muted-foreground">正在读取可用能力…</p>
    <p v-else-if="catalog.error.value" role="alert" class="text-xs text-st-error">
      {{ catalog.error.value.message }}
      <button type="button" class="underline" @click="catalog.refetch()">重新加载</button>
    </p>
    <template v-else>
      <div
        v-for="entry in entries"
        :key="entry.key + ':' + entry.id"
        class="flex items-start gap-2.5"
      >
        <Checkbox
          :id="id + '-' + entry.key + '-' + entry.id"
          class="mt-0.5 size-4 shrink-0"
          :model-value="fields[entry.key].value.includes(entry.id)"
          :aria-describedby="
            entry.description ? id + '-' + entry.key + '-' + entry.id + '-hint' : undefined
          "
          @update:model-value="toggle(entry.key, entry.id, $event === true)"
        />
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <label
              class="text-[13px] font-medium break-all"
              :for="id + '-' + entry.key + '-' + entry.id"
              >{{ entry.label }}</label
            >
            <span
              class="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
              >{{ entry.badge }}</span
            >
          </div>
          <p
            v-if="entry.description"
            :id="id + '-' + entry.key + '-' + entry.id + '-hint'"
            class="mt-0.5 text-xs leading-relaxed break-words text-muted-foreground"
          >
            {{ entry.description }}
          </p>
        </div>
      </div>
      <p
        v-if="catalog.data.value?.tools.length === 1 && !catalog.data.value.skills.length"
        class="text-xs leading-relaxed text-muted-foreground"
      >
        在 config.toml 中添加 MCP 服务和技能，重启 Isles 后即可选择。
      </p>
    </template>
  </fieldset>
</template>
