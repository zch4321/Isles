import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('isles'),
  database: z.literal('ready'),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const agentLifecycleSchema = z.enum(['creating', 'active', 'deleted']);
export const agentControlSchema = z.enum(['running', 'stopped']);
export const agentHealthSchema = z.enum(['ok', 'recovering', 'error']);
export const agentOnlineStatusSchema = z.enum([
  'starting',
  'needs_attention',
  'stopped',
  'waiting_for_user',
  'busy',
  'idle',
]);
export const deliveryStatusSchema = z.enum([
  'pending',
  'in_flight',
  'seen',
  'folded',
  'dropped',
  'rejected',
  'unknown',
]);
export const deliveryModeSchema = z.enum(['turn', 'steer', 'accepted', 'mcp']);
export const deliverySchema = z.object({
  agentId: z.string().uuid(),
  status: deliveryStatusSchema,
  mode: deliveryModeSchema.optional(),
  reason: z.string().nullable().optional(),
  runId: z.string().uuid().nullable(),
  turnId: z.string().nullable(),
  steerId: z.string().uuid().nullable(),
});
export const runStatusSchema = z.enum(['active', 'completed', 'interrupted', 'failed', 'unknown']);
export const runPhaseSchema = z.enum(['starting', 'running', 'waiting']);
export const harnessIdSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[a-z][a-z0-9-]*$/);
export const harnessCapabilitiesSchema = z.object({
  sessionResume: z.boolean(),
  interrupt: z.boolean(),
  steer: z.boolean(),
  userQuestions: z.boolean(),
  nativeSubagents: z.boolean(),
  mcp: z.boolean(),
  workspaceInstructions: z.boolean(),
});
export const harnessDescriptorSchema = z.object({
  id: harnessIdSchema,
  displayName: z.string(),
  configuration: z.enum(['cli-path']).nullable(),
  capabilities: harnessCapabilitiesSchema,
});
export const platformIdSchema = harnessIdSchema;
export const identityScopeSchema = z.enum(['platform', 'account']);
export const platformCapabilitiesSchema = z.object({
  reply: z.boolean(),
  mentions: z.boolean(),
  images: z.boolean(),
  markdown: z.boolean(),
  typing: z.boolean(),
});
export const platformSummarySchema = z.object({
  id: platformIdSchema,
  displayName: z.string(),
  identityScope: identityScopeSchema,
  capabilities: platformCapabilitiesSchema,
  setupHint: z.string().optional(),
});
export const platformListSchema = z.object({ platforms: z.array(platformSummarySchema) });

export const ADMIN_PARTICIPANT_ID = 'admin';
export const SYSTEM_PARTICIPANT_ID = 'system';
export const participantIdSchema = z.union([
  z.string().uuid(),
  z.literal(ADMIN_PARTICIPANT_ID),
  z.literal(SYSTEM_PARTICIPANT_ID),
]);
export const participantKindSchema = z.enum([
  'admin',
  'agent',
  'person',
  'bot',
  'system',
  'timer',
  'event',
]);
export const participantSchema = z.object({
  id: participantIdSchema,
  kind: participantKindSchema,
  displayName: z.string(),
});
export const accountStatusSchema = z.enum(['connecting', 'connected', 'disconnected', 'disabled']);
export const accountSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid(),
  platform: platformIdSchema,
  externalId: z.string().nullable(),
  displayName: z.string(),
  username: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  status: accountStatusSchema,
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const accountsListSchema = z.object({ accounts: z.array(accountSchema) });
export const accountConflictSchema = z.object({
  error: z.string(),
  accountId: accountSchema.shape.id,
  agentId: accountSchema.shape.agentId,
});
export const createAccountSchema = z.object({
  platform: platformIdSchema,
  credentials: z.json(),
});
export const updateAccountSchema = createAccountSchema.pick({ credentials: true });
export const adminIdentitySchema = z.object({
  id: z.string().uuid(),
  platform: platformIdSchema,
  accountId: z.string().uuid().nullable(),
  externalId: z.string(),
  displayName: z.string(),
  username: z.string().nullable(),
  createdAt: z.string(),
});
export const adminIdentityListSchema = z.object({ identities: z.array(adminIdentitySchema) });
export const createAdminLinkCodeSchema = z.object({ platform: platformIdSchema.optional() });
export const adminLinkCodeSchema = z.object({
  code: z.string(),
  expiresAt: z.string(),
});

export const channelKindSchema = z.enum(['direct', 'group', 'self']);
export const channelMemberSchema = z.object({
  participant: participantSchema,
  accountId: z.string().uuid().nullable(),
});
export const channelRefSchema = z.object({
  id: z.string().uuid(),
  platform: platformIdSchema,
  kind: channelKindSchema,
  name: z.string(),
  /** The second Agent of an Agent-to-Agent direct chat; null for every other channel. */
  peerAgentId: z.string().nullable(),
});
export const attentionLevelSchema = z.enum(['all', 'mentions']);
export const attentionInputSchema = z.object({
  level: attentionLevelSchema,
  until: z.iso.datetime({ offset: true }).nullable().optional(),
});
export const attentionSchema = z.object({
  channelId: z.string().uuid(),
  agentId: z.string().uuid(),
  level: attentionLevelSchema,
  until: z.string().nullable(),
  updatedBy: z.enum(['agent', 'admin']),
});
export const attentionListSchema = z.object({ attention: z.array(attentionSchema) });
export const outboundStatusSchema = z.enum([
  'queued',
  'sending',
  'sent',
  'retrying',
  'failed',
  'unknown',
]);
export const workspacePathsSchema = z.array(
  z
    .string()
    .regex(/^[^\r\n\0]*$/)
    .trim()
    .min(1)
    .max(4096),
);
export const workspaceSettingsUpdateSchema = z
  .object({ workspacePaths: workspacePathsSchema })
  .strict();
export const workspaceSettingsSchema = workspaceSettingsUpdateSchema.extend({
  defaultSharedDir: z.string(),
  configFilePath: z.string(),
});
export const agentRoleSchema = z.string().trim().max(80);
export const agentInstructionsSchema = z.string().max(8000);
export const capabilityIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
export const capabilityIdsSchema = z
  .array(capabilityIdSchema)
  .max(128)
  .refine((ids) => new Set(ids).size === ids.length, '请选择不同的能力');
const capabilityInfoSchema = z.object({
  id: capabilityIdSchema,
  description: z.string(),
  kind: z.enum(['browser', 'mcp', 'skill']),
});
export const capabilityCatalogSchema = z.object({
  tools: z.array(capabilityInfoSchema),
  skills: z.array(capabilityInfoSchema),
});
export type CapabilityCatalog = z.infer<typeof capabilityCatalogSchema>;
export const agentPresenceSchema = z.enum([
  'idle',
  'busy',
  'waiting',
  'starting',
  'stopped',
  'error',
]);
export const agentPermissionsSchema = z
  .object({
    createGroups: z.boolean(),
    createAgents: z.boolean(),
    createEventSources: z.boolean(),
  })
  .strict();
export const agentPermissionsInputSchema = agentPermissionsSchema.partial();
export const createAgentSchema = z
  .object({
    harness: harnessIdSchema,
    name: z.string().trim().min(1).max(80),
    role: agentRoleSchema.optional(),
    instructions: agentInstructionsSchema.optional(),
    model: z.string().min(1).max(120),
    reasoningEffort: z.string().min(1).max(24),
    permissions: agentPermissionsInputSchema.default({}),
    tools: capabilityIdsSchema.default([]),
    skills: capabilityIdsSchema.default([]),
    steerEnabled: z.boolean().default(false),
    dangerFullAccess: z.boolean().default(false),
    workspacePaths: workspacePathsSchema.default([]),
  })
  .strict();
export const createAgentsSchema = createAgentSchema.extend({
  count: z.number().int().min(1).max(50).default(1),
});
export const updateAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    role: agentRoleSchema.optional(),
    instructions: agentInstructionsSchema.optional(),
    model: z.string().trim().min(1).max(120).optional(),
    reasoningEffort: z.string().trim().min(1).max(24).optional(),
    permissions: agentPermissionsInputSchema.optional(),
    tools: capabilityIdsSchema.optional(),
    skills: capabilityIdsSchema.optional(),
    steerEnabled: z.boolean().optional(),
    dangerFullAccess: z.boolean().optional(),
    workspacePaths: workspacePathsSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '请至少修改一个字段' });
export const imageMimeTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type ImageMimeType = z.infer<typeof imageMimeTypeSchema>;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_IMAGES = 4;
export const MAX_READ_IMAGE_BYTES = 40 * 1024 * 1024;
export const imageSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string().uuid(),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (name) =>
        name.trim().length > 0 &&
        name !== '.' &&
        name !== '..' &&
        Array.from(name).every((character) => {
          const code = character.codePointAt(0)!;
          return code >= 0x20 && code !== 0x7f && character !== '/' && character !== '\\';
        }),
    ),
  mimeType: imageMimeTypeSchema,
  size: z.number().int().positive().max(MAX_IMAGE_BYTES),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  createdAt: z.string(),
});
export type MessageImage = z.infer<typeof imageSchema>;

export const sendMessageSchema = z
  .object({
    body: z.string().trim().max(32_000).default(''),
    imageIds: z.array(z.string().uuid()).max(MAX_MESSAGE_IMAGES).default([]),
    clientId: z.string().min(1).max(120),
    replyTo: z.number().int().positive().optional(),
    mentions: z.array(participantIdSchema).max(50).optional(),
  })
  .strict()
  .refine((value) => value.body.length > 0 || value.imageIds.length > 0, {
    message: '请输入消息或添加图片',
  })
  .refine((value) => new Set(value.imageIds).size === value.imageIds.length, {
    message: '请移除重复图片',
  });
export const createGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    memberIds: z.array(z.string().uuid()).max(50),
    workspacePaths: workspacePathsSchema.default([]),
  })
  .strict();
export const updateChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    paused: z.boolean().optional(),
    workspacePaths: workspacePathsSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: '请至少修改一个字段' });
export const addMembersSchema = z
  .object({ agentIds: z.array(z.string().uuid()).min(1).max(50) })
  .strict();

export const agentSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  role: z.string(),
  instructions: z.string(),
  createdBy: participantIdSchema,
  harness: harnessIdSchema,
  model: z.string(),
  reasoningEffort: z.string(),
  /** The Agent's Isles direct chat with Admin. */
  channelId: z.string().uuid(),
  /** The Agent's personal channel for timer and event messages. */
  selfChannelId: z.string().uuid(),
  workspace: z.string(),
  workspacePaths: workspacePathsSchema,
  threadId: z.string().nullable(),
  permissions: agentPermissionsSchema,
  tools: capabilityIdsSchema,
  skills: capabilityIdsSchema,
  steerEnabled: z.boolean(),
  dangerFullAccess: z.boolean(),
  lifecycle: agentLifecycleSchema,
  control: agentControlSchema,
  health: agentHealthSchema,
  error: z.string().nullable(),
  onlineStatus: agentOnlineStatusSchema,
  activeChannels: z.array(channelRefSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const messageRefSchema = z.object({
  channelId: z.string().uuid(),
  seq: z.number().int().positive(),
});
export type MessageRef = z.infer<typeof messageRefSchema>;
/** A derived UI/map key, never a second stored message identifier. */
export const messageKey = (message: MessageRef) => `${message.channelId}:${message.seq}`;

export const outboundMessageSchema = messageRefSchema.extend({
  status: outboundStatusSchema,
  accountId: z.string().uuid(),
  externalMessageIds: z.array(z.string()),
  attempts: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export const readSummarySchema = z.object({
  seen: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  needsAttention: z.number().int().nonnegative(),
});
/** A member's own statement. A null reason closes its previous wait for that peer. */
export const memberWaitSchema = z
  .object({
    agentId: z.uuid(),
    reason: z.string().trim().min(1).max(180).nullable(),
  })
  .strict();

/** Source information written by Isles for triggers, statements and execution notifications. */
export const sourceMetaSchema = z.object({
  important: z.literal(true).optional(),
  waitingFor: memberWaitSchema.optional(),
  notifyOnIdle: z.literal(true).optional(),
  turnEnd: messageRefSchema
    .extend({
      agentId: z.uuid(),
      runId: z.uuid(),
      status: runStatusSchema.exclude(['active', 'unknown']),
    })
    .optional(),
  scheduledAt: z.string().optional(),
  missed: z.number().int().positive().optional(),
  /** Event kind from the sender's headers, such as pull_request. */
  type: z.string().optional(),
  /** Absolute path of the full payload when the body was truncated. */
  payload: z.string().optional(),
});
export const messageSchema = messageRefSchema.extend({
  senderId: participantIdSchema,
  senderKind: participantKindSchema,
  senderName: z.string(),
  body: z.string(),
  images: z.array(imageSchema),
  clientId: z.string(),
  replyTo: z.number().int().positive().nullable(),
  mentions: z.array(participantIdSchema),
  sourceMeta: sourceMetaSchema.nullable(),
  createdAt: z.string(),
  readSummary: readSummarySchema.optional(),
  deliveries: z.array(deliverySchema).optional(),
  outbound: outboundMessageSchema.optional(),
});
export const channelSchema = channelRefSchema.extend({
  accountId: z.string().uuid().nullable(),
  externalId: z.string().nullable(),
  /** The Agent of an Isles direct chat. */
  agentId: z.string().nullable(),
  paused: z.boolean(),
  deletedAt: z.string().nullable(),
  createdBy: participantIdSchema,
  members: z.array(channelMemberSchema),
  workspacePaths: workspacePathsSchema,
  lastMessage: messageSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const runItemSchema = z.object({
  id: z.string(),
  type: z.string(),
  status: z.string(),
  text: z.string(),
});
export const runSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid(),
  threadId: z.string(),
  turnId: z.string().nullable(),
  status: runStatusSchema,
  phase: runPhaseSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Submitted messages grouped as the Agent saw them; empty for autonomous native activity. */
  inputs: z.array(
    z.object({ channelId: z.string(), messageSeqs: z.array(z.number().int().positive()) }),
  ),
  items: z.array(runItemSchema),
});
export const questionDefinitionSchema = z.object({
  id: z.string(),
  header: z.string(),
  question: z.string(),
  isOther: z.boolean(),
  isSecret: z.boolean(),
  multiSelect: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string() })).nullable(),
});
export const questionSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid(),
  runId: z.string().uuid(),
  status: z.enum(['pending', 'answered', 'expired']),
  questions: z.array(questionDefinitionSchema),
  createdAt: z.string(),
});
export const activitySchema = messageRefSchema.extend({
  senderId: participantIdSchema,
  body: z.string(),
  createdAt: z.string(),
  replyTo: z.number().nullable(),
  mentions: z.array(participantIdSchema),
  sourceMeta: sourceMetaSchema.nullable(),
});
export const overviewSchema = z.object({
  questions: z.array(questionSchema),
  important: z.array(activitySchema),
  waits: z.array(activitySchema),
  activity: z.array(activitySchema),
  truncated: z.boolean(),
});
export type CollaborationOverview = z.infer<typeof overviewSchema>;
export type Activity = z.infer<typeof activitySchema>;
export const answerQuestionSchema = z
  .object({
    answers: z.record(
      z.string(),
      z.object({ answers: z.array(z.string().min(1).max(8_000)).min(1).max(10) }).strict(),
    ),
  })
  .strict();
export const contextUsageSchema = z.object({
  sessionId: z.string().min(1),
  usedTokens: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive().nullable(),
  estimated: z.boolean(),
  updatedAt: z.string(),
});
export const agentDetailSchema = z.object({
  agent: agentSchema,
  contextUsage: contextUsageSchema.nullable(),
  pendingMessageCount: z.number().int().nonnegative(),
  runs: z.array(runSchema),
  questions: z.array(questionSchema),
  cursor: z.number().int(),
});
export const channelDetailSchema = z.object({
  channel: channelSchema,
  messages: z.array(messageSchema),
  /** Pending native questions from the channel's member Agents. */
  questions: z.array(questionSchema),
  cursor: z.number().int(),
});
export const messagePageSchema = z.object({
  messages: z.array(messageSchema),
  nextAfter: z.number().int().nullable(),
});
const pendingItemFields = z.object({ agentId: z.string().uuid(), createdAt: z.string() });
export const pendingItemSchema = z.discriminatedUnion('type', [
  pendingItemFields.extend({
    type: z.literal('question'),
    questionId: z.string().uuid(),
    runId: z.string().uuid(),
  }),
  pendingItemFields.extend({
    type: z.literal('delivery'),
    ...messageRefSchema.shape,
    status: z.enum(['rejected', 'unknown']),
    error: z.string().nullable(),
  }),
  pendingItemFields.extend({
    type: z.literal('run'),
    runId: z.string().uuid(),
    error: z.string().nullable(),
  }),
  pendingItemFields.extend({
    type: z.literal('outbound'),
    ...messageRefSchema.shape,
    accountId: z.string().uuid(),
    status: z.enum(['failed', 'unknown']),
    error: z.string().nullable(),
  }),
  pendingItemFields.extend({
    type: z.literal('account'),
    accountId: z.string().uuid(),
    error: z.string().nullable(),
  }),
]);
export const pendingResponseSchema = z.object({ items: z.array(pendingItemSchema) });
export const resolveDeliverySchema = z.strictObject({
  action: z.enum(['redeliver', 'dismiss']),
});
export type ResolveDelivery = z.infer<typeof resolveDeliverySchema>;
export const modelSchema = z.object({
  id: z.string(),
  model: z.string(),
  displayName: z.string(),
  description: z.string(),
  supportedReasoningEfforts: z.array(z.string()),
  defaultReasoningEffort: z.string(),
  isDefault: z.boolean(),
});
export const harnessStatusSchema = z.object({
  available: z.boolean(),
  authenticated: z.boolean(),
  version: z.string().nullable(),
  binaryPath: z.string().nullable(),
  error: z.string().nullable(),
});
export const cliConfigurationUpdateSchema = z
  .object({
    binaryPath: z.string().trim().min(1).max(32_768).nullable(),
  })
  .strict();
export const cliConfigurationSchema = cliConfigurationUpdateSchema.extend({
  environmentBinaryPath: z.string().nullable(),
  configFilePath: z.string(),
});

export const timerScheduleKindSchema = z.enum(['at', 'every', 'cron']);
export const timerStatusSchema = z.enum(['active', 'paused', 'completed']);
export const timerSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** Admin or the Agent that created the timer. */
  createdBy: participantIdSchema,
  createdByName: z.string(),
  channelId: z.string().uuid(),
  body: z.string(),
  mentions: z.array(participantIdSchema),
  scheduleKind: timerScheduleKindSchema,
  /** An ISO time for at, an ISO 8601 duration for every, a cron expression for cron. */
  schedule: z.string(),
  timezone: z.string(),
  until: z.string().nullable(),
  nextFireAt: z.string().nullable(),
  lastFiredAt: z.string().nullable(),
  status: timerStatusSchema,
  completedReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const timerListSchema = z.object({ timers: z.array(timerSchema) });
export const timerNameSchema = z.string().trim().min(1).max(80);
export const timerBodySchema = z.string().trim().min(1).max(32_000);
export const timerRuleSchema = z.object({
  at: z.string().trim().min(1).max(64).optional(),
  after: z.string().trim().min(1).max(64).optional(),
  every: z.string().trim().min(1).max(64).optional(),
  cron: z.string().trim().min(1).max(200).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  until: z.string().trim().min(1).max(64).optional(),
});
export const createTimerSchema = timerRuleSchema
  .extend({
    name: timerNameSchema,
    channelId: z.string().uuid(),
    body: timerBodySchema,
    mentions: z.array(participantIdSchema).max(50).optional(),
  })
  .strict();
export const updateTimerSchema = z.object({ status: z.enum(['active', 'paused']) }).strict();

export const eventSourceStatusSchema = z.enum(['active', 'disabled']);
export const eventSourceSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** Admin or the Agent that created the event source. */
  createdBy: participantIdSchema,
  createdByName: z.string(),
  channelId: z.string().uuid(),
  status: eventSourceStatusSchema,
  disabledReason: z.string().nullable(),
  lastReceivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
/** `url` is only present in the response that creates or rotates the token. */
export const eventSourceWithUrlSchema = eventSourceSchema.extend({ url: z.string() });
export const eventSourceListSchema = z.object({
  enabled: z.boolean(),
  publicUrl: z.string().nullable(),
  sources: z.array(eventSourceSchema),
});
export const eventSourceNameSchema = z.string().trim().min(1).max(80);
export const createEventSourceSchema = z
  .object({ name: eventSourceNameSchema, channelId: z.string().uuid() })
  .strict();
export const updateEventSourceSchema = z.object({ status: eventSourceStatusSchema }).strict();
export const eventSchema = z.object({
  id: z.number().int(),
  type: z.enum([
    'agent',
    'channel',
    'group_deleted',
    'message',
    'delivery',
    'run',
    'question',
    'account',
    'attention',
    'outbound',
    'admin_identity',
    'timer',
    'event_source',
  ]),
  agentId: z.string().uuid().nullable(),
  channelId: z.string().uuid().nullable(),
  data: z.looseObject({
    seq: z.number().int().positive().optional(),
    seqs: z.array(z.number().int().positive()).optional(),
    accountId: z.string().uuid().optional(),
    runId: z.string().uuid().optional(),
    questionId: z.string().uuid().optional(),
    identityId: z.string().uuid().optional(),
    timerId: z.string().uuid().optional(),
    eventSourceId: z.string().uuid().optional(),
  }),
  createdAt: z.string(),
});
export const eventPageSchema = z.object({
  events: z.array(eventSchema),
  cursor: z.number().int().nonnegative(),
  latestCursor: z.number().int().nonnegative(),
});
export type Agent = z.infer<typeof agentSchema>;
export type AgentPresence = z.infer<typeof agentPresenceSchema>;
export type AgentLifecycle = z.infer<typeof agentLifecycleSchema>;
export type AgentControl = z.infer<typeof agentControlSchema>;
export type AgentHealth = z.infer<typeof agentHealthSchema>;
export type AgentOnlineStatus = z.infer<typeof agentOnlineStatusSchema>;
export type PlatformSummary = z.infer<typeof platformSummarySchema>;
export type PlatformCapabilities = z.infer<typeof platformCapabilitiesSchema>;
export type IdentityScope = z.infer<typeof identityScopeSchema>;
export type Participant = z.infer<typeof participantSchema>;
export type ParticipantKind = z.infer<typeof participantKindSchema>;
export type Account = z.infer<typeof accountSchema>;
export type AccountStatus = z.infer<typeof accountStatusSchema>;
export type CreateAccount = z.infer<typeof createAccountSchema>;
export type UpdateAccount = z.infer<typeof updateAccountSchema>;
export type AdminIdentity = z.infer<typeof adminIdentitySchema>;
export type AdminLinkCode = z.infer<typeof adminLinkCodeSchema>;
export type ChannelKind = z.infer<typeof channelKindSchema>;
export type ChannelMember = z.infer<typeof channelMemberSchema>;
export type ChannelRef = z.infer<typeof channelRefSchema>;
export type Channel = z.infer<typeof channelSchema>;
export type Message = z.infer<typeof messageSchema>;
export type SourceMeta = z.infer<typeof sourceMetaSchema>;
export type Timer = z.infer<typeof timerSchema>;
export type TimerStatus = z.infer<typeof timerStatusSchema>;
export type TimerScheduleKind = z.infer<typeof timerScheduleKindSchema>;
export type CreateTimer = z.input<typeof createTimerSchema>;
export type UpdateTimer = z.infer<typeof updateTimerSchema>;
export type EventSource = z.infer<typeof eventSourceSchema>;
export type EventSourceWithUrl = z.infer<typeof eventSourceWithUrlSchema>;
export type EventSourceList = z.infer<typeof eventSourceListSchema>;
export type CreateEventSource = z.input<typeof createEventSourceSchema>;
export type UpdateEventSource = z.infer<typeof updateEventSourceSchema>;
export type ReadSummary = z.infer<typeof readSummarySchema>;
export type Attention = z.infer<typeof attentionSchema>;
export type AttentionInput = z.infer<typeof attentionInputSchema>;
export type OutboundMessage = z.infer<typeof outboundMessageSchema>;
export type OutboundStatus = z.infer<typeof outboundStatusSchema>;
export type PendingItem = z.infer<typeof pendingItemSchema>;
export type PendingResponse = z.infer<typeof pendingResponseSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunItem = z.infer<typeof runItemSchema>;
export type UserQuestion = z.infer<typeof questionSchema>;
export type QuestionDefinition = z.infer<typeof questionDefinitionSchema>;
export type QuestionAnswer = z.infer<typeof answerQuestionSchema>;
export type AgentDetail = z.infer<typeof agentDetailSchema>;
export type ContextUsage = z.infer<typeof contextUsageSchema>;
export type ChannelDetail = z.infer<typeof channelDetailSchema>;
export type AgentPermissions = z.infer<typeof agentPermissionsSchema>;
export type AgentPermissionsInput = z.infer<typeof agentPermissionsInputSchema>;
export type CreateAgent = z.input<typeof createAgentSchema>;
export type CreateAgents = z.input<typeof createAgentsSchema>;
export type UpdateAgent = z.infer<typeof updateAgentSchema>;
export type CreateGroup = z.input<typeof createGroupSchema>;
export type UpdateChannel = z.infer<typeof updateChannelSchema>;
export type WorkspaceSettings = z.infer<typeof workspaceSettingsSchema>;
export type SendMessage = z.input<typeof sendMessageSchema>;
export type Model = z.infer<typeof modelSchema>;
export type HarnessId = z.infer<typeof harnessIdSchema>;
export type HarnessCapabilities = z.infer<typeof harnessCapabilitiesSchema>;
export type HarnessDescriptor = z.infer<typeof harnessDescriptorSchema>;
export type HarnessStatus = z.infer<typeof harnessStatusSchema>;
export type IslesEvent = z.infer<typeof eventSchema>;
export type Delivery = z.infer<typeof deliverySchema>;
export type DeliveryMode = z.infer<typeof deliveryModeSchema>;
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;
export type RunPhase = z.infer<typeof runPhaseSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;
