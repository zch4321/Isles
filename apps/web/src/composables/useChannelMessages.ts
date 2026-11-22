import type { ChannelDetail, Message } from '@isles/contracts';
import {
  computed,
  onBeforeUnmount,
  ref,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';
import { fetchMessagesBySeq, fetchNewerMessages, fetchOlderMessages } from '@/api/isles';
import type { SubscribeToMessages } from './useEventStream';

/** Keep the mounted history contiguous while appending pages and refreshing receipts in place. */
export function useChannelMessages(
  channelId: string,
  snapshot: MaybeRefOrGetter<ChannelDetail | undefined>,
  subscribe: SubscribeToMessages,
) {
  const messages = shallowRef<Message[]>([]);
  const error = ref<unknown>();
  const hasOlder = computed(() => (messages.value[0]?.seq ?? 1) > 1);
  let latest: number | undefined;
  let eventCursor = 0;
  let work = Promise.resolve();
  let append = false;
  let reconcile = false;
  let updates = new Set<number>();
  let draining = false;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function merge(page: Message[]) {
    if (!page.length || disposed) return;
    const bySeq = new Map(messages.value.map((message) => [message.seq, message]));
    for (const message of page) bySeq.set(message.seq, message);
    messages.value = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  function enqueue<T>(task: () => Promise<T>) {
    const result = work.then(task);
    work = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function loadNewer() {
    let after = latest ?? 0;
    while (!disposed) {
      const page = await fetchNewerMessages(channelId, after);
      merge(page.messages);
      latest = page.messages.at(-1)?.seq ?? after;
      if (page.nextAfter === null || page.nextAfter <= after) break;
      after = page.nextAfter;
    }
  }

  async function loadEarlier() {
    const first = messages.value[0];
    if (!first || disposed) return false;
    const page = await fetchOlderMessages(channelId, first.seq);
    merge(page.messages);
    return page.messages.length > 0;
  }

  function drain() {
    if (
      disposed ||
      latest === undefined ||
      draining ||
      retry ||
      (!append && !updates.size && !reconcile)
    )
      return;
    draining = true;
    void enqueue(async () => {
      if (disposed) return;
      const fetchNewer = append || reconcile;
      const refreshAll = reconcile;
      const seqs = updates;
      const through = latest!;
      append = reconcile = false;
      updates = new Set();
      try {
        if (fetchNewer) await loadNewer();
        const loaded = messages.value.filter(
          ({ seq }) => seq <= through && (refreshAll || seqs.has(seq)),
        );
        for (let offset = 0; offset < loaded.length && !disposed; offset += 100) {
          const page = await fetchMessagesBySeq(
            channelId,
            loaded.slice(offset, offset + 100).map(({ seq }) => seq),
          );
          merge(page.messages);
        }
        error.value = undefined;
      } catch (cause) {
        if (disposed) return;
        error.value = cause;
        append ||= fetchNewer;
        reconcile ||= refreshAll;
        for (const seq of seqs) updates.add(seq);
        retry = setTimeout(() => {
          retry = undefined;
          drain();
        }, 1500);
      }
    }).finally(() => {
      draining = false;
      drain();
    });
  }

  const unsubscribe = subscribe(channelId, (change) => {
    if (change === 'reconcile') {
      reconcile = true;
    } else {
      eventCursor = Math.max(eventCursor, change.cursor);
      for (const seq of [...change.appended, ...change.updated]) updates.add(seq);
      append ||= change.appended.some((seq) => latest === undefined || seq > latest);
    }
    drain();
  });

  function applySnapshot(detail: ChannelDetail) {
    const first = detail.messages[0]?.seq ?? 1;
    if (latest !== undefined && first > latest + 1) append = true;
    else if (latest === undefined || detail.cursor >= eventCursor) {
      merge(detail.messages);
      latest = Math.max(latest ?? 0, detail.messages.at(-1)?.seq ?? 0);
    }
    drain();
  }

  watch(
    () => toValue(snapshot),
    (detail) => {
      if (!detail) return;
      if (latest === undefined) applySnapshot(detail);
      else
        void enqueue(async () => {
          if (!disposed && detail === toValue(snapshot)) applySnapshot(detail);
        });
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    disposed = true;
    unsubscribe();
    clearTimeout(retry);
  });

  return {
    messages,
    hasOlder,
    error,
    append: () => {
      append = true;
      drain();
    },
    loadOlder: () => enqueue(loadEarlier),
    locate: (seq: number) =>
      enqueue(async () => {
        if (seq > (latest ?? 0)) await loadNewer();
        while (seq < (messages.value[0]?.seq ?? 1)) {
          if (!(await loadEarlier())) break;
        }
        return messages.value.some((message) => message.seq === seq);
      }),
  };
}
