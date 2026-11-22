<script setup lang="ts">
import type { Account, AccountStatus } from '@isles/contracts';
import { LoaderCircle, Plus } from '@lucide/vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { computed, nextTick, ref, watch } from 'vue';
import { z } from 'zod';
import { AccountConflict, createAccount, deleteAccount, updateAccount } from '@/api/isles';
import {
  refreshAccounts,
  useAccountControl,
  useAccounts,
  usePlatformName,
  usePlatforms,
} from '@/api/queries';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { focusSection } from '@/lib/navigation';

const props = defineProps<{ agentId: string; focusId: string | undefined }>();
const emit = defineEmits<{ locate: [agentId: string, accountId: string] }>();
const client = useQueryClient();
const platforms = usePlatforms();
const platformName = usePlatformName();
const query = useAccounts(() => props.agentId);
const externalPlatforms = computed(
  () => platforms.data.value?.platforms.filter(({ id }) => id !== 'isles') ?? [],
);
const accounts = computed(
  () => query.data.value?.accounts.filter(({ platform }) => platform !== 'isles') ?? [],
);
const setupHint = (id: string) =>
  externalPlatforms.value.find((platform) => platform.id === id)?.setupHint;
const statuses: Record<AccountStatus, { label: string; tone: string }> = {
  connecting: { label: '连接中', tone: 'bg-st-running-soft text-st-running' },
  connected: { label: '已连接', tone: 'bg-st-idle-soft text-st-idle' },
  disconnected: { label: '已断开', tone: 'bg-st-error-soft text-st-error' },
  disabled: { label: '已停用', tone: 'bg-st-paused-soft text-ink-2' },
};

const formOpen = ref(false);
const editing = ref<Account>();
const deleting = ref<Account>();
const platform = ref('');
const credential = ref('');
const credentialError = ref('');
const control = useAccountControl();
const save = useMutation({
  gcTime: 0,
  mutationFn: ({
    accountId,
    platformId,
    credentials,
  }: {
    accountId: string | undefined;
    platformId: string;
    credentials: z.infer<ReturnType<typeof z.json>>;
  }) =>
    accountId
      ? updateAccount(accountId, { credentials })
      : createAccount(props.agentId, { platform: platformId, credentials }),
  onSuccess: async () => {
    await refreshAccounts(client, props.agentId);
    formOpen.value = false;
  },
});
const drop = useMutation({
  mutationFn: deleteAccount,
  onSuccess: async () => {
    await refreshAccounts(client, props.agentId);
    deleting.value = undefined;
  },
});
const duplicate = computed(() =>
  save.error.value instanceof AccountConflict ? save.error.value : undefined,
);

function openForm(account?: Account) {
  editing.value = account;
  platform.value = account?.platform ?? externalPlatforms.value[0]?.id ?? '';
  formOpen.value = true;
}
function clearForm() {
  credential.value = '';
  credentialError.value = '';
  save.reset();
}
watch(formOpen, (visible) => {
  if (!visible) clearForm();
});
watch(platform, clearForm);

function submit() {
  const value = credential.value.trim();
  if (!value || !platform.value || save.isPending.value) return;
  credentialError.value = '';
  try {
    const credentials =
      platform.value === 'telegram' ? { botToken: value } : z.json().parse(JSON.parse(value));
    save.mutate({ accountId: editing.value?.id, platformId: platform.value, credentials });
  } catch {
    credentialError.value = '请填写 JSON 格式的账号凭据。';
  }
}

function locateDuplicate() {
  if (!duplicate.value) return;
  const { agentId, accountId } = duplicate.value;
  formOpen.value = false;
  emit('locate', agentId, accountId);
}

watch(
  [() => props.focusId, accounts],
  async ([id, list]) => {
    if (!id || !list.some((account) => account.id === id)) return;
    await nextTick();
    focusSection(`account-${id}`);
  },
  { immediate: true },
);
</script>

<template>
  <section class="grid gap-3 border-b border-line p-4" aria-label="外部账号">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-[13px] font-semibold">外部账号</h3>
      <Button
        variant="outline"
        size="xs"
        :disabled="!externalPlatforms.length || save.isPending.value"
        @click="openForm()"
        ><Plus />添加账号</Button
      >
    </div>
    <p v-if="query.isPending.value" role="status" class="text-xs text-ink-3">正在载入外部账号…</p>
    <p
      v-else-if="query.error.value || platforms.error.value"
      role="alert"
      class="text-xs text-st-error"
    >
      {{ (query.error.value ?? platforms.error.value)?.message }}
    </p>
    <p v-else-if="!accounts.length" class="text-xs leading-relaxed text-ink-3">
      添加平台账号后，Agent 可以在该平台收发消息。
    </p>
    <ul v-else class="grid gap-2" aria-label="Agent 外部账号">
      <li
        v-for="account in accounts"
        :id="`account-${account.id}`"
        :key="account.id"
        tabindex="-1"
        class="grid gap-2 rounded-lg border border-line bg-surface p-3 focus:outline-2 focus:outline-primary/50"
      >
        <div class="flex flex-wrap items-start justify-between gap-1">
          <span class="font-medium break-all">{{ account.displayName }}</span>
          <span
            class="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium"
            :class="statuses[account.status].tone"
            >{{ statuses[account.status].label }}</span
          >
        </div>
        <p class="text-xs break-words text-ink-3">
          {{ platformName(account.platform)
          }}<template v-if="account.username"> · @{{ account.username }}</template>
        </p>
        <p v-if="account.error" class="text-xs break-words text-st-error">{{ account.error }}</p>
        <p v-if="setupHint(account.platform)" class="text-xs leading-relaxed text-ink-3">
          {{ setupHint(account.platform) }}
        </p>
        <div class="flex flex-wrap gap-1">
          <Button
            v-if="account.status === 'disabled' || account.status === 'disconnected'"
            variant="outline"
            size="xs"
            :disabled="control.isPending.value"
            @click="control.mutate({ id: account.id, action: 'enable' })"
          >
            {{ account.status === 'disabled' ? '启用' : '重新连接' }}
          </Button>
          <Button
            v-if="account.status !== 'disabled'"
            variant="outline"
            size="xs"
            :disabled="control.isPending.value"
            @click="control.mutate({ id: account.id, action: 'disable' })"
            >停用</Button
          >
          <Button
            variant="ghost"
            size="xs"
            :disabled="save.isPending.value"
            @click="openForm(account)"
            >更新凭据</Button
          >
          <Button
            variant="ghost"
            size="xs"
            class="text-st-error"
            :disabled="drop.isPending.value"
            @click="
              drop.reset();
              deleting = account;
            "
            >删除账号</Button
          >
        </div>
        <p
          v-if="control.error.value && control.variables.value?.id === account.id"
          role="alert"
          class="text-xs text-st-error"
        >
          {{ control.error.value.message }}
        </p>
      </li>
    </ul>
  </section>
  <Dialog v-model:open="formOpen">
    <DialogContent>
      <DialogHeader class="pr-8">
        <DialogTitle>{{ editing ? '更新凭据' : '添加外部账号' }}</DialogTitle>
        <DialogDescription>{{
          editing ? `为 ${editing.displayName} 更新平台凭据。` : '选择平台并填写账号凭据。'
        }}</DialogDescription>
      </DialogHeader>
      <form class="grid gap-3" @submit.prevent="submit">
        <div v-if="!editing" class="grid gap-1.5">
          <label for="account-platform" class="text-sm font-medium">平台</label>
          <NativeSelect id="account-platform" v-model="platform" :disabled="save.isPending.value">
            <option v-for="entry in externalPlatforms" :key="entry.id" :value="entry.id">
              {{ entry.displayName }}
            </option>
          </NativeSelect>
        </div>
        <div class="grid gap-1.5">
          <label for="account-credentials" class="text-sm font-medium">{{
            platform === 'telegram' ? 'Bot Token' : '账号凭据（JSON）'
          }}</label>
          <Input
            id="account-credentials"
            v-model="credential"
            type="password"
            autocomplete="off"
            required
            :disabled="save.isPending.value"
          />
          <p v-if="setupHint(platform)" class="text-xs leading-relaxed text-ink-3">
            {{ setupHint(platform) }}
          </p>
        </div>
        <p
          v-if="credentialError || save.error.value"
          role="alert"
          class="text-xs break-words text-st-error"
        >
          {{ credentialError || save.error.value?.message }}
        </p>
        <DialogFooter>
          <Button v-if="duplicate" variant="outline" type="button" @click="locateDuplicate"
            >查看已有账号</Button
          >
          <Button type="submit" :disabled="!platform || !credential.trim() || save.isPending.value">
            <LoaderCircle v-if="save.isPending.value" class="animate-spin" />{{
              editing ? '保存凭据' : '连接账号'
            }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
  <Dialog :open="Boolean(deleting)" @update:open="!$event && (deleting = undefined)">
    <DialogContent v-if="deleting">
      <DialogHeader class="pr-8">
        <DialogTitle>删除外部账号</DialogTitle>
        <DialogDescription
          >删除 {{ deleting.displayName }} 后，Agent
          将停止使用该账号。需要时可重新添加。</DialogDescription
        >
      </DialogHeader>
      <p v-if="drop.error.value" role="alert" class="text-xs text-st-error">
        {{ drop.error.value.message }}
      </p>
      <DialogFooter>
        <Button variant="outline" @click="deleting = undefined">取消</Button>
        <Button
          variant="destructive"
          :disabled="drop.isPending.value"
          @click="drop.mutate(deleting.id)"
          >确认删除账号</Button
        >
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
