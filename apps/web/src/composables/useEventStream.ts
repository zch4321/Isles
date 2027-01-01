import { eventSchema, type Channel, type ChannelDetail, type IslesEvent } from '@isles/contracts';
import { useQueryClient, type QueryKey } from '@tanstack/vue-query';
import { onBeforeUnmount, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { fetchEvents } from '@/api/isles';
import { accountsKey, invalidateAll } from '@/api/queries';

export type MessageChanges = { cursor: number; appended: number[]; updated: number[] };
export type SubscribeToMessages = (
  channelId: string,
  receive: (changes: MessageChanges | 'reconcile') => void,
) => () => void;

const POLL_INTERVAL = 1500;

/** Follow the durable log from the older of the initial directory snapshots. */
export function useEventStream(cursor: MaybeRefOrGetter<number | undefined>) {
  const client = useQueryClient();
  const listeners = new Map<string, (changes: MessageChanges | 'reconcile') => void>();
  const subscribe: SubscribeToMessages = (channelId, receive) => {
    listeners.set(channelId, receive);
    return () => listeners.delete(channelId);
  };

  let last: number | undefined;
  let source: EventSource | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let reconnectAfter = 0;
  let connected = false;
  let recovering = false;
  let disposed = false;
  const batch: IslesEvent[] = [];
  const awaitingInitialFetch = new WeakSet<object>();

  function refresh(queryKey: QueryKey) {
    const filter = { queryKey, exact: true };
    const query = client.getQueryCache().find(filter);
    const initial =
      query?.state.data === undefined && query?.state.fetchStatus === 'fetching'
        ? query.promise
        : undefined;
    if (!query || !initial) {
      void client.invalidateQueries(filter);
      return;
    }
    // Vue Query reuses an in-flight first read, so invalidate once it has settled.
    if (awaitingInitialFetch.has(query)) return;
    awaitingInitialFetch.add(query);
    void initial
      .catch(() => undefined)
      .then(() => {
        awaitingInitialFetch.delete(query);
        if (!disposed) void client.invalidateQueries(filter);
      });
  }

  function flush() {
    batchTimer = undefined;
    const keys = new Map<string, QueryKey>();
    const changes = new Map<string, MessageChanges>();
    const invalidate = (...key: string[]) => keys.set(key.join(':'), key);

    for (const { id, type, agentId, channelId, data } of batch.splice(0)) {
      const status = data.status;
      if (
        type === 'question' ||
        type === 'message' ||
        type === 'group_deleted' ||
        (type === 'agent' && data.lifecycle === 'deleted')
      )
        invalidate('overview');
      if (type === 'message' && channelId) invalidate('comparison', channelId);
      switch (type) {
        case 'agent':
          if (!('contextUsage' in data)) invalidate('agents');
          if (agentId) invalidate('agent', agentId);
          if (data.lifecycle === 'deleted') {
            invalidate('pending');
            invalidate('accounts');
            if (agentId) invalidate(...accountsKey(agentId));
          }
          break;
        case 'channel':
        case 'group_deleted':
          invalidate('channels');
          if (channelId) invalidate('channel', channelId);
          if (type === 'group_deleted' || data.created || data.members || 'joined' in data)
            invalidate('attention');
          if (data.name) invalidate('agents');
          break;
        case 'message':
          invalidate('channels');
          break;
        case 'delivery':
          if (agentId) invalidate('agent', agentId);
          if (status === 'seen' || status === 'unknown' || status === 'rejected') {
            invalidate('agents');
            invalidate('pending');
          }
          if (data.steerId || data.mode === 'steer') invalidate('agents');
          break;
        case 'run':
          if (agentId) invalidate('agent', agentId);
          if (status) invalidate('agents');
          if (status === 'unknown') invalidate('pending');
          break;
        case 'question': {
          invalidate('pending');
          invalidate('agents');
          if (!agentId) break;
          invalidate('agent', agentId);
          const channels = client.getQueryData<{ channels: Channel[] }>(['channels']);
          for (const query of client.getQueryCache().findAll({ queryKey: ['channel'] })) {
            const detail = query.state.data as ChannelDetail | undefined;
            const channel =
              detail?.channel ?? channels?.channels.find(({ id }) => id === query.queryKey[1]);
            if (channel?.members.some(({ participant }) => participant.id === agentId))
              invalidate('channel', channel.id);
          }
          break;
        }
        case 'account':
          invalidate(...accountsKey());
          if (agentId) invalidate(...accountsKey(agentId));
          invalidate('pending');
          break;
        case 'attention':
          invalidate('attention');
          break;
        case 'outbound':
          if (status === 'failed' || status === 'unknown' || status === 'queued')
            invalidate('pending');
          break;
        case 'admin_identity':
          invalidate('admin_identities');
          break;
        case 'timer':
          invalidate('timers');
          break;
        case 'event_source':
          invalidate('event_sources');
          break;
      }

      if (channelId && (type === 'message' || type === 'delivery' || type === 'outbound')) {
        const change = changes.get(channelId) ?? { cursor: id, appended: [], updated: [] };
        change.cursor = id;
        if (type === 'message' && data.seq) change.appended.push(data.seq);
        else change.updated.push(...(data.seqs ?? (data.seq ? [data.seq] : [])));
        changes.set(channelId, change);
      }
    }

    if (keys.has('agents')) invalidate('agents', 'directory');
    for (const queryKey of keys.values()) {
      if (queryKey[0] === 'overview' || queryKey[0] === 'comparison') {
        for (const entry of client.getQueryCache().findAll({ queryKey, type: 'active' }))
          refresh(entry.queryKey);
      } else refresh(queryKey);
    }
    for (const [id, change] of changes) listeners.get(id)?.(change);
  }

  function reconcile() {
    void invalidateAll(client);
    for (const receive of listeners.values()) receive('reconcile');
  }

  function receive(event: IslesEvent) {
    if (last === undefined || event.id <= last) return;
    if (event.id > last + 1) reconcile();
    last = event.id;
    batch.push(event);
    batchTimer ??= setTimeout(flush, 120);
  }

  async function poll() {
    if (polling || last === undefined || disposed) return;
    polling = true;
    try {
      let caughtUp = false;
      while (!disposed && !caughtUp) {
        const after: number = last;
        const page = await fetchEvents(after);
        if (disposed) return;
        if (
          last === after &&
          (page.latestCursor < after || (!page.events.length && page.latestCursor > after))
        ) {
          // The event log was replaced or has a gap. Restart at the new snapshot boundary.
          last = page.latestCursor;
          source?.close();
          open();
          reconcile();
          break;
        }
        for (const event of page.events) receive(event);
        caughtUp = last >= page.latestCursor;
      }
      if (!connected && typeof EventSource === 'undefined' && recovering) {
        reconcile();
        recovering = false;
      }
    } catch {
      recovering = true;
    } finally {
      polling = false;
      if (
        !disposed &&
        source &&
        source.readyState === EventSource.CLOSED &&
        Date.now() >= reconnectAfter
      )
        open();
    }
  }

  function open() {
    connected = false;
    pollTimer ??= setInterval(() => void poll(), POLL_INTERVAL);
    if (typeof EventSource === 'undefined') return;
    const stream = new EventSource(`/api/events?after=${last}`);
    reconnectAfter = Date.now() + 5000;
    source = stream;
    stream.onmessage = (message) => {
      if (source !== stream) return;
      try {
        const event = eventSchema.safeParse(JSON.parse(message.data));
        if (event.success) receive(event.data);
        else void poll();
      } catch {
        void poll();
      }
    };
    stream.onopen = () => {
      if (source !== stream) return;
      connected = true;
      clearInterval(pollTimer);
      pollTimer = undefined;
      if (recovering) {
        recovering = false;
        reconcile();
        void poll();
        void client.invalidateQueries({ queryKey: ['health'] });
      }
    };
    stream.onerror = () => {
      if (source !== stream) return;
      connected = false;
      recovering = true;
      pollTimer ??= setInterval(() => void poll(), POLL_INTERVAL);
      void poll();
    };
  }

  watch(
    () => toValue(cursor),
    (after) => {
      if (after === undefined || last !== undefined) return;
      last = after;
      open();
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    disposed = true;
    source?.close();
    clearInterval(pollTimer);
    clearTimeout(batchTimer);
  });

  return subscribe;
}
