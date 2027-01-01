<script setup lang="ts">
import { computed } from 'vue';
import {
  Bell,
  Columns2,
  MessagesSquare,
  Moon,
  Network,
  Sun,
  UserRoundCheck,
  MessageSquarePlus,
  Plus,
  Users,
  Settings2,
  FolderOpen,
  Link2,
  Clock3,
  Inbox,
} from '@lucide/vue';
import { useTheme } from '@/composables/useTheme';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger, PopoverContent, PopoverClose } from '@/components/ui/popover';
import { useWorkspace, type WorkspaceView } from '@/lib/collaboration';
import { isRunning, type Team } from '@/lib/org-model';
import IslesMark from './IslesMark.vue';
import ConnectionStatus from './ConnectionStatus.vue';
const props = defineProps<{
  view: WorkspaceView;
  team: Team;
  questions: number;
  notices: number;
  pending: number;
}>();
const emit = defineEmits<{
  navigate: [view: WorkspaceView];
  create: [];
  pending: [];
  identities: [];
  workspaces: [];
  timers: [];
}>();
const modes = [
  { id: 'org', name: '组织', title: '协作全景', icon: Network },
  { id: 'chat', name: '对话', title: '团队对话', icon: MessagesSquare },
  { id: 'split', name: '分屏', title: '对话与组织', icon: Columns2 },
  { id: 'triage', name: '提醒', title: '站内提醒', icon: Bell },
] as const;
const actions = useWorkspace();
const { dark, toggle } = useTheme();
const title = computed(() => modes.find((m) => m.id === props.view)!.title);
const running = computed(() => props.team.members.filter(isRunning).length);
const total = computed(() => props.questions + props.notices);
</script>
<template>
  <div
    class="flex h-dvh min-h-0 overflow-hidden bg-bg text-sm text-ink max-md:flex-col-reverse"
    :data-view="view"
  >
    <nav
      class="rail z-30 flex w-[72px] shrink-0 flex-col items-center gap-7 border-r border-line bg-sidebar py-4 max-md:h-[calc(56px+env(safe-area-inset-bottom))] max-md:w-full max-md:flex-row max-md:gap-0 max-md:border-t max-md:border-r-0 max-md:py-0 max-md:pb-[env(safe-area-inset-bottom)]"
      aria-label="主导航"
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label="Isles 首页"
        title="回到协作全景"
        class="text-primary max-md:hidden"
        @click="emit('navigate', 'org')"
        ><IslesMark class="size-9"
      /></Button>
      <div class="flex gap-1.5 max-md:flex-1 max-md:justify-around md:flex-col">
        <Button
          v-for="mode in modes"
          :key="mode.id"
          variant="ghost"
          class="relative h-12 min-w-13 flex-col gap-0.5 rounded-xl px-1 text-[11px] text-ink-2 aria-[current=page]:bg-primary-soft aria-[current=page]:font-semibold aria-[current=page]:text-primary-ink md:h-15 md:gap-1.5 dark:aria-[current=page]:bg-primary-soft"
          :aria-current="view === mode.id ? 'page' : undefined"
          :aria-label="mode.id === 'chat' ? '打开聊天列表' : mode.title"
          :title="mode.title"
          :disabled="mode.id === 'split' && !team.members.length"
          :data-testid="'nav-' + mode.id"
          @click="emit('navigate', mode.id)"
        >
          <component :is="mode.icon" class="size-5" />{{ mode.name }}
          <span
            v-if="mode.id === 'triage' && total"
            class="absolute top-0.5 right-0.5 min-w-4 rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground tabular-nums"
            >{{ total }}</span
          >
        </Button>
      </div>
      <div class="flex items-center gap-2 max-md:pr-3 md:mt-auto md:flex-col">
        <Popover>
          <PopoverTrigger as-child>
            <Button
              variant="ghost"
              size="icon"
              aria-label="工作区管理"
              title="工作区管理"
              class="relative rounded-xl text-ink-2"
            >
              <Settings2 class="size-5" /><span
                v-if="pending > questions"
                class="absolute top-1.5 right-1.5 size-2 rounded-full bg-attention"
              />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            side="top"
            class="flex w-60 flex-col gap-1 p-2"
            aria-label="工作区管理"
          >
            <PopoverClose as-child
              ><Button size="sm" variant="ghost" class="justify-start" @click="emit('pending')"
                ><Inbox />待处理<span v-if="pending" class="ml-auto">{{ pending }}</span></Button
              ></PopoverClose
            >
            <PopoverClose as-child
              ><Button size="sm" variant="ghost" class="justify-start" @click="emit('timers')"
                ><Clock3 />定时与事件</Button
              ></PopoverClose
            >
            <PopoverClose as-child
              ><Button size="sm" variant="ghost" class="justify-start" @click="emit('workspaces')"
                ><FolderOpen />共享工作目录</Button
              ></PopoverClose
            >
            <PopoverClose as-child
              ><Button size="sm" variant="ghost" class="justify-start" @click="emit('identities')"
                ><Link2 />关联外部账号</Button
              ></PopoverClose
            >
            <div class="border-t border-line px-3 pt-2"><ConnectionStatus /></div>
          </PopoverContent>
        </Popover>
        <Button
          variant="ghost"
          size="icon"
          :aria-label="dark ? '浅色模式' : '深色模式'"
          :title="dark ? '切换浅色模式' : '切换深色模式'"
          class="text-ink-2 max-md:hidden"
          @click="toggle"
          ><Sun v-if="dark" class="size-5" /><Moon v-else class="size-5"
        /></Button>
        <span
          class="mt-2 grid size-8 place-items-center rounded-full bg-ink text-xs font-semibold text-bg max-md:hidden"
          >你</span
        >
      </div>
    </nav>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        class="work-heading flex h-17 shrink-0 items-center gap-5 border-b border-line bg-surface px-5 max-md:h-13 max-md:gap-2 max-md:px-3 xl:px-6"
      >
        <component
          :is="view === 'org' || view === 'triage' ? 'h1' : 'div'"
          class="shrink-0 text-xl font-semibold tracking-tight max-md:text-base"
          >{{ title }}</component
        >
        <div
          v-if="team.members.length"
          class="flex items-center gap-5 border-l border-line pl-5 text-xs text-ink-3 tabular-nums max-[1140px]:hidden"
        >
          <span>{{ team.members.length }} 位成员</span
          ><span class="flex items-center gap-1.5"
            ><i class="size-1.5 rounded-full bg-st-idle" />{{ running }} 执行中</span
          ><span>{{ team.groups.length }} 个群聊</span>
        </div>
        <div class="work-actions ml-auto flex min-w-0 items-center gap-2 max-md:gap-1.5">
          <template v-if="view === 'org' && team.members.length">
            <Button
              variant="outline"
              size="sm"
              aria-label="新建 Agent"
              title="新建 Agent"
              @click="emit('create')"
              ><Plus /><span class="max-[1290px]:hidden">新建 Agent</span></Button
            >
            <Button
              variant="outline"
              size="sm"
              aria-label="新建群聊"
              title="新建群聊"
              @click="actions.group()"
              ><Users /><span class="max-[1290px]:hidden">建群</span></Button
            >
            <i class="mx-1 h-5 w-px bg-line max-md:hidden" />
          </template>
          <template v-if="view !== 'triage'">
            <Button
              variant="outline"
              size="sm"
              :aria-label="'等我决定 ' + questions"
              title="等我决定"
              @click="actions.alerts('questions')"
              ><UserRoundCheck class="text-attention" /><span class="max-md:hidden">等我决定</span
              ><b v-if="questions" class="bg-attention-soft text-attention-ink">{{
                questions
              }}</b></Button
            >
            <Button
              variant="outline"
              size="sm"
              :aria-label="'重要告知 ' + notices"
              title="重要告知"
              @click="actions.alerts('important')"
              ><Bell class="text-primary" /><span class="max-md:hidden">重要告知</span
              ><b v-if="notices" class="bg-primary-soft text-primary-ink">{{ notices }}</b></Button
            >
          </template>
          <Button size="sm" aria-label="征求意见" title="分别私聊并对照回复" @click="actions.ask()"
            ><MessageSquarePlus /><span class="max-md:hidden">征求意见</span></Button
          >
          <Button
            size="icon-sm"
            variant="ghost"
            class="md:hidden"
            :aria-label="dark ? '浅色模式' : '深色模式'"
            @click="toggle"
            ><Sun v-if="dark" /><Moon v-else
          /></Button>
        </div>
      </header>
      <slot />
    </div>
  </div>
</template>
<style scoped>
.work-actions button {
  height: 35px;
  border-radius: 10px;
  font-size: 13px;
  box-shadow: var(--soft-shadow);
}
.work-actions b {
  min-width: 18px;
  padding: 1px 4px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 767px) {
  .work-actions button {
    height: 32px;
    padding-inline: 7px;
    gap: 4px;
  }
}
@media (max-width: 374px) {
  .work-heading {
    padding-inline: 8px;
    gap: 4px;
  }
  .work-actions {
    gap: 3px;
  }
  .work-actions button {
    padding-inline: 5px;
  }
}
</style>
