import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { messageKey, type Activity } from '@isles/contracts';
import { useAgents, useChannels, useHarnesses, usePending } from '@/api/queries';
import { fetchOverview } from '@/api/isles';
import { readStorage, writeStorage } from '@/lib/utils';
import { buildTeam, type NoticeMarks, type NoticeMark } from '@/lib/org-model';
import { keepPendingDrafts } from './useQuestionDraft';

const storageKey = 'isles.noticeState';
function loadMarks(): NoticeMarks {
  try {
    const parsed: unknown = JSON.parse(readStorage(storageKey) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, mark]) => mark === 'read' || mark === 'later'),
    );
  } catch {
    return {};
  }
}

export function useTeamOverview() {
  const agents = useAgents();
  const channels = useChannels();
  const hours = ref('24');
  const pending = usePending();
  const otherCount = computed(
    () => pending.data.value?.items.filter((item) => item.type !== 'question').length ?? 0,
  );

  const harnesses = useHarnesses();
  const harnessNames = computed(
    () => new Map(harnesses.data.value?.harnesses.map((h) => [h.id, h.displayName])),
  );
  const summary = useQuery({
    queryKey: computed(() => ['overview', Number(hours.value)] as const),
    queryFn: ({ queryKey }) => fetchOverview(queryKey[1]),
    refetchInterval: 60000,
    placeholderData: (previous) => previous,
  });
  watch(
    () => summary.data.value?.questions,
    (items) => {
      if (items) keepPendingDrafts(items);
    },
  );

  const marks = ref(loadMarks());
  function mark(message: Activity, value: NoticeMark) {
    const key = messageKey(message);
    if (value === 'unread') delete marks.value[key];
    else marks.value[key] = value;
    writeStorage(storageKey, JSON.stringify(marks.value));
  }
  const questionCount = computed(() => summary.data.value?.questions.length ?? 0);
  const noticeCount = computed(
    () =>
      summary.data.value?.important.filter((m) => marks.value[messageKey(m)] !== 'read').length ??
      0,
  );

  function syncMarks(event: StorageEvent) {
    if (event.key === storageKey || event.key === null) marks.value = loadMarks();
  }
  onMounted(() => window.addEventListener('storage', syncMarks));
  onBeforeUnmount(() => window.removeEventListener('storage', syncMarks));
  const team = computed(() =>
    buildTeam(
      agents.data.value?.agents ?? [],
      channels.data.value?.channels ?? [],
      summary.data.value,
      marks.value,
      harnessNames.value,
    ),
  );
  const loading = computed(() => agents.isPending.value || channels.isPending.value);
  const error = computed(() => agents.error.value ?? channels.error.value ?? summary.error.value);
  const empty = computed(() => !loading.value && !team.value.members.length);

  return {
    agents,
    channels,
    team,
    loading,
    error,
    empty,
    hours,
    pending,
    otherCount,
    summary,
    marks,
    mark,
    questionCount,
    noticeCount,
  };
}
