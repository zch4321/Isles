import {
  accountConflictSchema,
  accountSchema,
  accountsListSchema,
  adminIdentityListSchema,
  adminLinkCodeSchema,
  agentDetailSchema,
  overviewSchema,
  runStatusSchema,
  agentSchema,
  capabilityCatalogSchema,
  attentionListSchema,
  attentionSchema,
  channelDetailSchema,
  channelSchema,
  harnessStatusSchema,
  harnessDescriptorSchema,
  cliConfigurationSchema,
  eventPageSchema,
  imageSchema,
  messagePageSchema,
  messageSchema,
  modelSchema,
  outboundMessageSchema,
  pendingResponseSchema,
  platformListSchema,
  eventSourceListSchema,
  eventSourceSchema,
  eventSourceWithUrlSchema,
  timerListSchema,
  timerSchema,
  workspaceSettingsSchema,
  type AttentionInput,
  type CreateAccount,
  type CreateAgent,
  type CreateAgents,
  type CreateEventSource,
  type CreateGroup,
  type CreateTimer,
  type QuestionAnswer,
  type ResolveDelivery,
  type SendMessage,
  type UpdateAgent,
  type UpdateAccount,
  type UpdateChannel,
} from '@isles/contracts';
import { z } from 'zod';

const errorSchema = z.object({ error: z.string() });

export class AccountConflict extends Error {
  constructor(
    message: string,
    readonly accountId: string,
    readonly agentId: string,
  ) {
    super(message);
  }
}

async function checkResponse(response: Response) {
  if (!response.ok) {
    // Proxies can answer with non-JSON bodies when the server is down.
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status === 409) {
      const conflict = accountConflictSchema.safeParse(body).data;
      if (conflict) throw new AccountConflict(conflict.error, conflict.accountId, conflict.agentId);
    }
    throw new Error(
      errorSchema.safeParse(body).data?.error ?? `服务请求失败（${response.status}）`,
    );
  }
  return response;
}

async function request(path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') {
  const response = await fetch(`/api${path}`, {
    method,
    ...(data === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  }).catch(() => {
    throw new Error('Isles 服务连接异常，请检查服务状态后重试');
  });
  return checkResponse(response);
}

export async function api<T>(
  path: string,
  schema: z.ZodType<T>,
  data?: unknown,
  method = data === undefined ? 'GET' : 'POST',
): Promise<T> {
  const response = await request(path, data, method);
  const body: unknown = await response.json().catch(() => undefined);
  return schema.parse(body);
}

/** Proxies may drop or rewrite the header; the download still gets a readable name. */
function attachmentName(disposition: string | null) {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;\s]+)/i)?.[1];
  try {
    if (encoded) return decodeURIComponent(encoded);
  } catch {
    // Malformed percent-encoding falls through to the default name.
  }
  return '聊天记录.md';
}

export async function downloadChat(channelId: string) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const response = await request(
    `/channels/${encodeURIComponent(channelId)}/export?timeZone=${encodeURIComponent(timeZone)}`,
  );
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = attachmentName(response.headers.get('Content-Disposition'));
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export const fetchCapabilities = () => api('/capabilities', capabilityCatalogSchema);
export const fetchHarnesses = () =>
  api('/harnesses', z.object({ harnesses: z.array(harnessDescriptorSchema) }));
export const fetchWorkspaceSettings = () => api('/workspaces', workspaceSettingsSchema);
export const saveWorkspaceSettings = (workspacePaths: string[]) =>
  api('/workspaces', workspaceSettingsSchema, { workspacePaths }, 'PUT');
export const fetchHarnessStatus = (id: string, refresh = false) =>
  api(
    `/harnesses/${encodeURIComponent(id)}/status${refresh ? '?refresh=true' : ''}`,
    harnessStatusSchema,
  );
export const fetchHarnessConfiguration = (id: string) =>
  api(`/harnesses/${encodeURIComponent(id)}/config`, cliConfigurationSchema);
export const saveHarnessConfiguration = (id: string, binaryPath: string | null) =>
  api(`/harnesses/${encodeURIComponent(id)}/config`, cliConfigurationSchema, { binaryPath }, 'PUT');
export const fetchModels = (id: string) =>
  api(`/harnesses/${encodeURIComponent(id)}/models`, z.object({ models: z.array(modelSchema) }));

export const fetchAgents = (includeDeleted = false) =>
  api(
    `/agents${includeDeleted ? '?includeDeleted=true' : ''}`,
    z.object({ agents: z.array(agentSchema), cursor: z.number() }),
  );
export const fetchAgentDetail = (id: string) => api(`/agents/${id}`, agentDetailSchema);
export const fetchOverview = (hours: number) => api(`/overview?hours=${hours}`, overviewSchema);
export const fetchComparisons = () =>
  api(
    '/comparisons',
    z.object({
      items: z.array(
        z.object({
          id: z.uuid(),
          title: z.string(),
          createdAt: z.string(),
          count: z.number().int().positive(),
        }),
      ),
    }),
  );
export const fetchComparison = (id: string) =>
  api(`/comparisons/${id}`, z.object({ messages: z.array(messageSchema) }));
export const interruptAgent = (id: string, runId: string) =>
  api(`/agents/${id}/interrupt`, z.object({ status: runStatusSchema }), { runId });
export const createAgent = (input: CreateAgent) => api('/agents', agentSchema, input);
export const createAgents = (input: CreateAgents) =>
  api('/agents/batch', z.object({ agents: z.array(agentSchema).min(1) }), input);
export const updateAgent = (id: string, input: UpdateAgent) =>
  api(`/agents/${id}`, agentSchema, input, 'PATCH');
export const deleteAgent = (id: string) => api(`/agents/${id}`, agentSchema, undefined, 'DELETE');
export const controlAgent = (id: string, action: 'stop' | 'resume') =>
  api(`/agents/${id}/${action}`, agentSchema, {});
/** Applies the control to the Agent and all Agents it created, directly or through others. */
export const controlAgentTree = (id: string, action: 'stop' | 'resume') =>
  api(`/agents/${id}/${action}?subtree=true`, z.object({ agents: z.array(agentSchema) }), {});
export const newAgentSession = (id: string) => api(`/agents/${id}/new-session`, agentSchema, {});
export const answerQuestion = (agentId: string, questionId: string, answer: QuestionAnswer) =>
  api(
    `/agents/${agentId}/questions/${questionId}/answer`,
    z.object({ status: z.literal('answered') }),
    answer,
  );

export const fetchChannels = (includeDeleted = false) =>
  api(
    `/channels${includeDeleted ? '?includeDeleted=true' : ''}`,
    z.object({ channels: z.array(channelSchema), cursor: z.number() }),
  );
export const fetchChannelDetail = (id: string) => api(`/channels/${id}`, channelDetailSchema);
export const createGroup = (input: CreateGroup) => api('/channels', channelSchema, input);
export const deleteGroup = (id: string) =>
  api(`/channels/${id}`, channelSchema, undefined, 'DELETE');
export const updateChannel = (id: string, input: UpdateChannel) =>
  api(`/channels/${id}`, channelSchema, input, 'PATCH');
export const addMembers = (id: string, agentIds: string[]) =>
  api(`/channels/${id}/members`, channelSchema, { agentIds });
export const removeMember = (id: string, agentId: string) =>
  api(`/channels/${id}/members/${agentId}`, channelSchema, undefined, 'DELETE');
export const sendMessage = (channelId: string, input: SendMessage) =>
  api(`/channels/${channelId}/messages`, messageSchema, input);
export const imageUrl = (channelId: string, imageId: string) =>
  `/api/channels/${encodeURIComponent(channelId)}/images/${encodeURIComponent(imageId)}`;
export async function uploadImage(channelId: string, file: File) {
  const response = await fetch(
    `/api/channels/${encodeURIComponent(channelId)}/images?name=${encodeURIComponent(file.name)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    },
  ).catch(() => {
    throw new Error('Isles 服务连接异常，请检查服务状态后重试');
  });
  const body: unknown = await (await checkResponse(response)).json().catch(() => undefined);
  return imageSchema.parse(body);
}
export const fetchOlderMessages = (channelId: string, before: number) =>
  api(`/channels/${channelId}/messages?before=${before}&limit=100`, messagePageSchema);
export const fetchNewerMessages = (channelId: string, after: number) =>
  api(`/channels/${channelId}/messages?after=${after}&limit=100`, messagePageSchema);
export const fetchMessagesBySeq = (channelId: string, seqs: number[]) =>
  api(`/channels/${channelId}/messages?seqs=${seqs.join(',')}`, messagePageSchema);
export const fetchEvents = (after: number) => api(`/events?after=${after}`, eventPageSchema);

export const fetchPlatforms = () => api('/platforms', platformListSchema);
export const fetchAccounts = (agentId?: string) =>
  api(agentId ? `/agents/${agentId}/accounts` : '/accounts', accountsListSchema);
export const createAccount = (agentId: string, input: CreateAccount) =>
  api(`/agents/${agentId}/accounts`, accountSchema, input);
export const updateAccount = (id: string, input: UpdateAccount) =>
  api(`/accounts/${id}`, accountSchema, input, 'PATCH');
export const controlAccount = (id: string, action: 'enable' | 'disable') =>
  api(`/accounts/${id}/${action}`, accountSchema, undefined, 'POST');
export async function deleteAccount(id: string) {
  await request(`/accounts/${id}`, undefined, 'DELETE');
}

export const fetchAdminIdentities = () => api('/admin/identities', adminIdentityListSchema);
export const createAdminLinkCode = (platform: string) =>
  api('/admin/link-codes', adminLinkCodeSchema, { platform });
export async function unlinkAdminIdentity(id: string) {
  await request(`/admin/identities/${id}`, undefined, 'DELETE');
}

export const fetchAttention = () => api('/attention', attentionListSchema);
export const updateAttention = (channelId: string, agentId: string, input: AttentionInput) =>
  api(`/channels/${channelId}/attention/${agentId}`, attentionSchema, input, 'PUT');
export const retryOutbound = (channelId: string, seq: number) =>
  api(`/channels/${channelId}/messages/${seq}/retry`, outboundMessageSchema, undefined, 'POST');
export const confirmOutboundSent = (channelId: string, seq: number) =>
  api(
    `/channels/${channelId}/messages/${seq}/confirm-sent`,
    outboundMessageSchema,
    undefined,
    'POST',
  );
export async function resolveDelivery(
  channelId: string,
  seq: number,
  agentId: string,
  action: ResolveDelivery['action'],
) {
  await request(`/channels/${channelId}/messages/${seq}/deliveries/${agentId}/resolve`, {
    action,
  });
}
export async function resolveRun(agentId: string, runId: string) {
  await request(`/agents/${agentId}/runs/${runId}/resolve`, undefined, 'POST');
}
export const fetchPending = () => api('/pending', pendingResponseSchema);

export const fetchTimers = () => api('/timers', timerListSchema);
export const createTimer = (input: CreateTimer) => api('/timers', timerSchema, input);
export const updateTimerStatus = (id: string, status: 'active' | 'paused') =>
  api(`/timers/${id}`, timerSchema, { status }, 'PATCH');
export async function deleteTimer(id: string) {
  await request(`/timers/${id}`, undefined, 'DELETE');
}

export const fetchEventSources = () => api('/event-sources', eventSourceListSchema);
export const createEventSource = (input: CreateEventSource) =>
  api('/event-sources', eventSourceWithUrlSchema, input);
export const updateEventSourceStatus = (id: string, status: 'active' | 'disabled') =>
  api(`/event-sources/${id}`, eventSourceSchema, { status }, 'PATCH');
export const rotateEventSource = (id: string) =>
  api(`/event-sources/${id}/rotate`, eventSourceWithUrlSchema, undefined, 'POST');
export async function deleteEventSource(id: string) {
  await request(`/event-sources/${id}`, undefined, 'DELETE');
}
