<script setup lang="ts">
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { Check, Copy, Link2, LoaderCircle } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { createAdminLinkCode, unlinkAdminIdentity } from '@/api/isles';
import { useAdminIdentities, usePlatformName, usePlatforms } from '@/api/queries';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { NativeSelect } from '@/components/ui/native-select';
import { formatDateTime } from '@/lib/format';

const props = defineProps<{ initialPlatform: string | undefined }>();
const open = defineModel<boolean>('open', { required: true });
const client = useQueryClient();
const platforms = usePlatforms();
const platformName = usePlatformName();
const external = computed(
  () => platforms.data.value?.platforms.filter(({ id }) => id !== 'isles') ?? [],
);
const identities = useAdminIdentities();
const platform = ref('');
const copied = ref(false);
const copyError = ref('');
const generate = useMutation({ mutationFn: createAdminLinkCode });
const unlink = useMutation({
  mutationFn: unlinkAdminIdentity,
  onSuccess: () => client.invalidateQueries({ queryKey: ['admin_identities'] }),
});
const code = computed(() => generate.data.value);
watch(
  [open, external],
  ([visible, available], previous) => {
    if (!visible) return;
    if (previous[0] && available.some(({ id }) => id === platform.value)) return;
    platform.value =
      available.find(({ id }) => id === props.initialPlatform)?.id ?? available[0]?.id ?? '';
  },
  { immediate: true },
);
watch(platform, () => generate.reset());
watch(code, () => {
  copied.value = false;
  copyError.value = '';
});

async function copy() {
  if (!code.value) return;
  try {
    await navigator.clipboard.writeText(code.value.code);
    copied.value = true;
    copyError.value = '';
  } catch {
    copyError.value = '请选中验证码并手动复制。';
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader class="pr-8">
        <DialogTitle>关联外部账号</DialogTitle>
        <DialogDescription>关联后，你在对应平台的消息会显示为 Admin。</DialogDescription>
      </DialogHeader>
      <section
        class="grid gap-3 rounded-lg border border-line bg-surface-2 p-3"
        aria-label="一次性验证码"
      >
        <label for="link-platform" class="text-xs font-medium text-ink-2">平台</label>
        <div class="flex flex-wrap gap-2">
          <NativeSelect
            id="link-platform"
            v-model="platform"
            class="min-w-0 flex-1"
            :disabled="generate.isPending.value"
          >
            <option v-if="!external.length" value="">正在载入平台</option>
            <option v-for="entry in external" :key="entry.id" :value="entry.id">
              {{ entry.displayName }}
            </option>
          </NativeSelect>
          <Button
            type="button"
            :disabled="!platform || generate.isPending.value"
            @click="generate.mutate(platform)"
          >
            <LoaderCircle v-if="generate.isPending.value" class="animate-spin" /><Link2
              v-else
            />生成验证码
          </Button>
        </div>
        <p
          v-if="platforms.error.value || generate.error.value"
          role="alert"
          class="text-xs text-st-error"
        >
          {{ (platforms.error.value ?? generate.error.value)?.message }}
        </p>
        <div v-if="code" class="grid gap-2">
          <div
            class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface p-2"
          >
            <code aria-label="验证码" class="select-all text-sm break-all">{{ code.code }}</code>
            <Button variant="outline" size="xs" @click="copy"
              ><Check v-if="copied" /><Copy v-else />{{ copied ? '已复制' : '复制验证码' }}</Button
            >
          </div>
          <p v-if="copyError" role="alert" class="text-xs text-st-error">{{ copyError }}</p>
          <p class="text-xs leading-relaxed text-ink-2">
            复制验证码，在对应平台私聊已连接的 Agent 账号并发送，即可关联为 Admin。
          </p>
          <p class="text-xs text-ink-3">
            有效至 <time :datetime="code.expiresAt">{{ formatDateTime(code.expiresAt) }}</time>
          </p>
        </div>
      </section>
      <section class="grid gap-2">
        <h3 class="text-[13px] font-semibold">已关联账号</h3>
        <p v-if="identities.isPending.value" role="status" class="text-xs text-ink-3">
          正在载入账号…
        </p>
        <p v-else-if="identities.error.value" role="alert" class="text-xs text-st-error">
          {{ identities.error.value.message }}
        </p>
        <ul
          v-else-if="identities.data.value?.identities.length"
          aria-label="已关联账号"
          class="grid gap-2"
        >
          <li
            v-for="identity in identities.data.value.identities"
            :key="identity.id"
            class="flex items-center gap-3 rounded-lg border border-line p-2.5"
          >
            <div class="min-w-0 flex-1">
              <p class="text-[13px] font-medium break-words">{{ identity.displayName }}</p>
              <p class="text-xs break-words text-ink-3">
                {{ platformName(identity.platform)
                }}<template v-if="identity.username"> · @{{ identity.username }}</template>
              </p>
            </div>
            <Button
              variant="outline"
              size="xs"
              :disabled="unlink.isPending.value"
              @click="unlink.mutate(identity.id)"
              >解除关联</Button
            >
          </li>
        </ul>
        <p v-else class="text-xs text-ink-3">生成验证码后，在平台私聊中完成首次关联。</p>
        <p v-if="unlink.error.value" role="alert" class="text-xs text-st-error">
          {{ unlink.error.value.message }}
        </p>
      </section>
    </DialogContent>
  </Dialog>
</template>
