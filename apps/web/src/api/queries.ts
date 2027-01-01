import type { Agent, HarnessCapabilities, MessageRef, ResolveDelivery } from '@isles/contracts';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/vue-query';
import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { platformName } from '@/lib/channels';
import { fetchHealth } from './health';
import {
  controlAccount,
  fetchAccounts,
  fetchAdminIdentities,
  fetchAgentDetail,
  fetchAgents,
  fetchAttention,
  fetchChannelDetail,
  fetchChannels,
  fetchEventSources,
  fetchHarnesses,
  fetchPending,
  fetchPlatforms,
  fetchTimers,
  fetchWorkspaceSettings,
  retryOutbound,
  confirmOutboundSent,
  resolveDelivery,
  resolveRun,
} from './isles';

export const useHarnesses = () => useQuery({ queryKey: ['harnesses'], queryFn: fetchHarnesses });
export const useWorkspaceSettings = () =>
  useQuery({ queryKey: ['workspaces'], queryFn: fetchWorkspaceSettings });

export function useHarnessName(id: MaybeRefOrGetter<string>) {
  const harnesses = useHarnesses();
  return computed(
    () =>
      harnesses.data.value?.harnesses.find((harness) => harness.id === toValue(id))?.displayName ??
      toValue(id),
  );
}

export function useHarnessCapability(
  id: MaybeRefOrGetter<string>,
  capability: keyof HarnessCapabilities,
) {
  const harnesses = useHarnesses();
  return computed(() =>
    Boolean(
      harnesses.data.value?.harnesses.find((harness) => harness.id === toValue(id))?.capabilities[
        capability
      ],
    ),
  );
}

// The health probe runs independently of the event stream.
export const useHealth = () =>
  useQuery({ queryKey: ['health'], queryFn: fetchHealth, refetchInterval: 15_000 });

export const useAgents = () =>
  useQuery({
    queryKey: ['agents'],
    queryFn: () => fetchAgents(),
    refetchInterval: (query) => (query.state.data ? false : 3000),
  });

/** Agents by ID, for sender names, members and mentions. */
export function useDirectory() {
  const agents = useQuery({
    queryKey: ['agents', 'directory'],
    queryFn: () => fetchAgents(true),
    refetchInterval: (query) => (query.state.data ? false : 3000),
  });
  return computed(() => new Map<string, Agent>(agents.data.value?.agents.map((a) => [a.id, a])));
}

export const useChannels = () =>
  useQuery({
    queryKey: ['channels'],
    queryFn: () => fetchChannels(true),
    refetchInterval: (query) => (query.state.data ? false : 3000),
  });

export function useChannelDetail(id: MaybeRefOrGetter<string>) {
  return useQuery({
    queryKey: computed(() => ['channel', toValue(id)]),
    queryFn: () => fetchChannelDetail(toValue(id)),
    enabled: computed(() => Boolean(toValue(id))),
  });
}

export function useAgentDetail(id: MaybeRefOrGetter<string | null>) {
  return useQuery({
    queryKey: computed(() => ['agent', toValue(id)]),
    queryFn: () => fetchAgentDetail(toValue(id)!),
    enabled: computed(() => Boolean(toValue(id))),
  });
}

export const usePlatforms = () =>
  useQuery({ queryKey: ['platforms'], queryFn: fetchPlatforms, staleTime: Infinity });

export function usePlatformName() {
  const { data } = usePlatforms();
  return (id: string) =>
    data.value?.platforms.find((platform) => platform.id === id)?.displayName ?? platformName(id);
}

export function useAccounts(agentId?: MaybeRefOrGetter<string>) {
  return useQuery({
    queryKey: computed(() => accountsKey(toValue(agentId))),
    queryFn: ({ queryKey }) => fetchAccounts(queryKey[1]),
  });
}

export const useAdminIdentities = () =>
  useQuery({ queryKey: ['admin_identities'], queryFn: fetchAdminIdentities });
export const useEventSources = () =>
  useQuery({ queryKey: ['event_sources'], queryFn: fetchEventSources });
export const useTimers = () => useQuery({ queryKey: ['timers'], queryFn: fetchTimers });
export const useAttention = () => useQuery({ queryKey: ['attention'], queryFn: fetchAttention });
export const usePending = () => useQuery({ queryKey: ['pending'], queryFn: fetchPending });

export const accountsKey = (agentId?: string) => (agentId ? ['accounts', agentId] : ['accounts']);

export const refreshAccounts = (client: QueryClient, agentId: string) =>
  Promise.all([
    client.invalidateQueries({ queryKey: accountsKey(), exact: true }),
    client.invalidateQueries({ queryKey: accountsKey(agentId), exact: true }),
    client.invalidateQueries({ queryKey: ['pending'] }),
  ]);

export function useAccountControl() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'enable' | 'disable' }) =>
      controlAccount(id, action),
    onSuccess: (account) => refreshAccounts(client, account.agentId),
  });
}

export function useRetryOutbound() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ channelId, seq }: MessageRef) => retryOutbound(channelId, seq),
    onSuccess: () => client.invalidateQueries({ queryKey: ['pending'] }),
  });
}

/** Admin decisions for deliveries, runs and sends that need checking. */
export function useResolvePending() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (
      decision:
        | { kind: 'delivery'; ref: MessageRef; agentId: string; action: ResolveDelivery['action'] }
        | { kind: 'run'; agentId: string; runId: string }
        | { kind: 'outbound-sent'; ref: MessageRef },
    ) => {
      if (decision.kind === 'delivery')
        return resolveDelivery(
          decision.ref.channelId,
          decision.ref.seq,
          decision.agentId,
          decision.action,
        );
      if (decision.kind === 'run') return resolveRun(decision.agentId, decision.runId);
      return confirmOutboundSent(decision.ref.channelId, decision.ref.seq).then(() => undefined);
    },
    onSuccess: () =>
      Promise.all(
        ['pending', 'agents', 'agent', 'channel'].map((key) =>
          client.invalidateQueries({ queryKey: [key] }),
        ),
      ),
  });
}

export const invalidateAll = (client: QueryClient) =>
  Promise.all(
    [
      'overview',
      'comparison',
      'agents',
      'channels',
      'channel',
      'agent',
      'accounts',
      'attention',
      'pending',
      'admin_identities',
      'platforms',
      'timers',
      'event_sources',
    ].map((key) => client.invalidateQueries({ queryKey: [key] })),
  );
