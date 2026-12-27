import type { AgentPermissions, SourceMeta } from '@isles/contracts';
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const ADMIN_ID = 'admin';
export const SYSTEM_ID = 'system';

export const participants = sqliteTable('participants', {
  id: text().primaryKey(),
  kind: text({
    enum: ['admin', 'agent', 'person', 'bot', 'system', 'timer', 'event'],
  }).notNull(),
  displayName: text('display_name').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const agents = sqliteTable(
  'agents',
  {
    id: text()
      .primaryKey()
      .references(() => participants.id),
    name: text().notNull(),
    role: text().notNull().default(''),
    instructions: text().notNull().default(''),
    tools: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    skills: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    createdBy: text('created_by')
      .notNull()
      .default(ADMIN_ID)
      .references(() => participants.id),
    harness: text().notNull(),
    model: text().notNull(),
    reasoningEffort: text('reasoning_effort').notNull(),
    workspace: text().notNull(),
    workspacePaths: text('workspace_paths', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    nativeHome: text('native_home').notNull(),
    threadId: text('thread_id'),
    threadCreationAttempted: integer('thread_creation_attempted', { mode: 'boolean' })
      .notNull()
      .default(false),
    permissions: text({ mode: 'json' })
      .$type<AgentPermissions>()
      .notNull()
      .default({ createGroups: false, createAgents: false, createEventSources: false }),
    steerEnabled: integer('steer_enabled', { mode: 'boolean' }).notNull().default(false),
    dangerFullAccess: integer('danger_full_access', { mode: 'boolean' }).notNull().default(false),
    lifecycle: text({ enum: ['creating', 'active', 'deleted'] }).notNull(),
    control: text({ enum: ['running', 'stopped'] })
      .notNull()
      .default('running'),
    health: text({ enum: ['ok', 'recovering', 'error'] })
      .notNull()
      .default('ok'),
    error: text(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('agents_thread').on(t.harness, t.nativeHome, t.threadId)],
);

export const accounts = sqliteTable(
  'accounts',
  {
    id: text().primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    platform: text().notNull(),
    externalId: text('external_id'),
    displayName: text('display_name').notNull(),
    username: text(),
    avatarUrl: text('avatar_url'),
    status: text({ enum: ['connecting', 'connected', 'disconnected', 'disabled'] }).notNull(),
    error: text(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
  },
  (t) => [
    uniqueIndex('accounts_external')
      .on(t.platform, t.externalId)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex('accounts_isles_agent')
      .on(t.agentId)
      .where(sql`${t.platform} = 'isles'`),
    index('accounts_agent').on(t.agentId),
  ],
);

export const externalIdentities = sqliteTable(
  'external_identities',
  {
    id: text().notNull().unique(),
    platform: text().notNull(),
    scopeId: text('scope_id').notNull(),
    externalId: text('external_id').notNull(),
    participantId: text('participant_id')
      .notNull()
      .references(() => participants.id),
    displayName: text('display_name').notNull(),
    username: text(),
    adminLinkedAt: text('admin_linked_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platform, t.scopeId, t.externalId] }),
    index('external_identities_participant').on(t.participantId),
  ],
);

export const adminLinkCodes = sqliteTable('admin_link_codes', {
  codeHash: text('code_hash').primaryKey(),
  platform: text(),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
  consumedAt: text('consumed_at'),
  consumedAccountId: text('consumed_account_id').references(() => accounts.id),
  consumedDedupeKey: text('consumed_dedupe_key'),
});

export const channels = sqliteTable(
  'channels',
  {
    id: text().primaryKey(),
    platform: text().notNull(),
    kind: text({ enum: ['direct', 'group', 'self'] }).notNull(),
    name: text().notNull(),
    accountId: text('account_id').references(() => accounts.id),
    externalId: text('external_id'),
    // The Agent of an Isles direct chat. Agent-to-Agent chats hold the smaller Agent ID here.
    agentId: text('agent_id').references(() => agents.id),
    // The second Agent of an Agent-to-Agent chat; null for chats with Admin.
    peerAgentId: text('peer_agent_id').references(() => agents.id),
    paused: integer({ mode: 'boolean' }).notNull().default(false),
    workspacePaths: text('workspace_paths', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    nextMessageSeq: integer('next_message_seq').notNull().default(1),
    createdBy: text('created_by')
      .notNull()
      .references(() => participants.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    // Set once when an Isles group is deleted; its history stays readable.
    deletedAt: text('deleted_at'),
  },
  (t) => [
    uniqueIndex('channels_isles_direct')
      .on(t.agentId)
      .where(sql`${t.platform} = 'isles' and ${t.kind} = 'direct' and ${t.peerAgentId} is null`),
    uniqueIndex('channels_self')
      .on(t.agentId)
      .where(sql`${t.kind} = 'self'`),
    uniqueIndex('channels_agent_direct')
      .on(t.agentId, t.peerAgentId)
      .where(sql`${t.peerAgentId} is not null`),
    uniqueIndex('channels_external_platform')
      .on(t.platform, t.externalId)
      .where(sql`${t.accountId} is null`),
    uniqueIndex('channels_external_account').on(t.platform, t.accountId, t.externalId),
    check(
      'channels_kind_shape',
      sql`(${t.platform} = 'isles' and ${t.accountId} is null and ${t.externalId} is null
        and ((${t.kind} = 'direct' and ${t.agentId} is not null
          and (${t.peerAgentId} is null or ${t.agentId} < ${t.peerAgentId}))
          or (${t.kind} = 'group' and ${t.agentId} is null and ${t.peerAgentId} is null)
          or (${t.kind} = 'self' and ${t.agentId} is not null and ${t.peerAgentId} is null)))
        or (${t.platform} <> 'isles' and ${t.externalId} is not null and ${t.agentId} is null
        and ${t.peerAgentId} is null
        and ((${t.kind} = 'direct' and ${t.accountId} is not null) or ${t.kind} = 'group'))`,
    ),
  ],
);

export const channelMembers = sqliteTable(
  'channel_members',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    participantId: text('participant_id')
      .notNull()
      .references(() => participants.id),
    accountId: text('account_id').references(() => accounts.id),
    addedBy: text('added_by')
      .notNull()
      .references(() => participants.id),
    joinedAt: text('joined_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.participantId] }),
    index('channel_members_participant').on(t.participantId),
  ],
);

export const channelAccountMemberships = sqliteTable(
  'channel_account_memberships',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id),
    joinedAt: text('joined_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.accountId] }),
    index('channel_account_memberships_account').on(t.accountId),
  ],
);

export const imageAssets = sqliteTable(
  'image_assets',
  {
    id: text().primaryKey(),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    name: text().notNull(),
    mimeType: text('mime_type', {
      enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    }).notNull(),
    size: integer().notNull(),
    width: integer().notNull(),
    height: integer().notNull(),
    sha256: text().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [uniqueIndex('image_assets_dedupe').on(t.channelId, t.sha256, t.name)],
);

export const messages = sqliteTable(
  'messages',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    seq: integer().notNull(),
    senderId: text('sender_id')
      .notNull()
      .references(() => participants.id),
    body: text().notNull(),
    clientId: text('client_id').notNull(),
    replyTo: integer('reply_to'),
    mentions: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    imageIds: text('image_ids', { mode: 'json' }).$type<string[]>().notNull().default([]),
    // Header fields of timer and event messages.
    sourceMeta: text('source_meta', { mode: 'json' }).$type<SourceMeta>(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.seq] }),
    check('messages_positive_seq', sql`${t.seq} > 0`),
    foreignKey({ columns: [t.channelId, t.replyTo], foreignColumns: [t.channelId, t.seq] }),
    uniqueIndex('messages_dedupe').on(t.channelId, t.senderId, t.clientId),
  ],
);

export const messageRefs = sqliteTable(
  'message_refs',
  {
    channelId: text('channel_id').notNull(),
    seq: integer().notNull(),
    externalMessageId: text('external_message_id').notNull(),
    dedupeKey: text('dedupe_key'),
    platformRef: text('platform_ref', { mode: 'json' }).$type<unknown>(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.externalMessageId] }),
    uniqueIndex('message_refs_dedupe').on(t.channelId, t.dedupeKey),
    index('message_refs_message').on(t.channelId, t.seq),
    foreignKey({
      columns: [t.channelId, t.seq],
      foreignColumns: [messages.channelId, messages.seq],
    }),
  ],
);

export const deliveries = sqliteTable(
  'deliveries',
  {
    seq: integer().notNull(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    status: text({
      enum: ['pending', 'in_flight', 'seen', 'folded', 'dropped', 'rejected', 'unknown'],
    }).notNull(),
    mode: text({ enum: ['turn', 'steer', 'accepted', 'mcp'] }),
    reason: text(),
    runId: text('run_id').references(() => runs.id),
    turnId: text('turn_id'),
    steerId: text('steer_id').references(() => steerBatches.id),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.seq, t.agentId] }),
    foreignKey({
      columns: [t.channelId, t.seq],
      foreignColumns: [messages.channelId, messages.seq],
    }),
    index('deliveries_queue').on(t.agentId, t.status),
    index('deliveries_run').on(t.runId),
    index('deliveries_steer').on(t.steerId),
    check(
      'deliveries_mode_shape',
      sql`(${t.status} <> 'in_flight' or (${t.mode} is not null and ${t.mode} in ('turn', 'steer')))
        and (${t.status} <> 'seen' or (${t.mode} is not null and ${t.mode} in ('accepted', 'mcp')))`,
    ),
  ],
);

export const attention = sqliteTable(
  'attention',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    level: text({ enum: ['all', 'mentions'] }).notNull(),
    until: text(),
    updatedBy: text('updated_by', { enum: ['agent', 'admin'] }).notNull(),
    updatedAt: text('updated_at').notNull(),
    restoredAt: text('restored_at'),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.agentId] }),
    index('attention_agent').on(t.agentId),
    check('attention_until_shape', sql`(${t.level} = 'mentions') = (${t.until} is not null)`),
  ],
);

export const outboundMessages = sqliteTable(
  'outbound_messages',
  {
    channelId: text('channel_id').notNull(),
    seq: integer().notNull(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id),
    status: text({
      enum: ['queued', 'sending', 'sent', 'retrying', 'failed', 'unknown'],
    }).notNull(),
    externalMessageIds: text('external_message_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    attempts: integer().notNull().default(0),
    error: text(),
    nextAttemptAt: text('next_attempt_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.seq] }),
    foreignKey({
      columns: [t.channelId, t.seq],
      foreignColumns: [messages.channelId, messages.seq],
    }),
    index('outbound_messages_queue').on(t.status, t.nextAttemptAt),
    index('outbound_messages_account').on(t.accountId),
  ],
);

export const runs = sqliteTable(
  'runs',
  {
    id: text().primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    threadId: text('thread_id').notNull(),
    turnId: text('turn_id'),
    inputRefs: text('input_refs', { mode: 'json' })
      .$type<{ channelId: string; seq: number }[]>()
      .notNull()
      .default([]),
    status: text({ enum: ['active', 'completed', 'interrupted', 'failed', 'unknown'] }).notNull(),
    phase: text({ enum: ['starting', 'running', 'waiting'] }),
    error: text(),
    rejectedImageModel: text('rejected_image_model'),
    createdAt: text('created_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (t) => [
    index('runs_agent').on(t.agentId, t.createdAt),
    uniqueIndex('runs_native_turn').on(t.agentId, t.threadId, t.turnId),
    check('runs_phase_shape', sql`(${t.status} = 'active') = (${t.phase} is not null)`),
  ],
);

export const runItems = sqliteTable('run_items', {
  key: text().primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
  id: text().notNull(),
  type: text().notNull(),
  status: text().notNull(),
  text: text().notNull(),
});

export const steerBatches = sqliteTable(
  'steer_batches',
  {
    id: text().primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id),
    turnId: text('turn_id').notNull(),
    status: text({ enum: ['pending', 'accepted', 'rejected', 'uncertain'] }).notNull(),
    // Audit references survive a definite rejection and subsequent delivery attempts.
    included: text().notNull(),
    skipped: text().notNull(),
    error: text(),
    createdAt: text('created_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (t) => [
    index('steer_batches_run').on(t.runId),
    index('steer_batches_pending').on(t.status, t.agentId),
  ],
);

export const questions = sqliteTable('questions', {
  id: text().primaryKey(),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
  nativeRequestId: text('native_request_id').notNull(),
  turnId: text('turn_id').notNull(),
  status: text({ enum: ['pending', 'answered', 'expired'] }).notNull(),
  definition: text().notNull(),
  answer: text(),
  createdAt: text('created_at').notNull(),
});

export const timers = sqliteTable(
  'timers',
  {
    id: text().primaryKey(),
    participantId: text('participant_id')
      .notNull()
      .unique()
      .references(() => participants.id),
    name: text().notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => participants.id),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    body: text().notNull(),
    mentions: text({ mode: 'json' }).$type<string[]>().notNull().default([]),
    scheduleKind: text('schedule_kind', { enum: ['at', 'every', 'cron'] }).notNull(),
    schedule: text().notNull(),
    timezone: text().notNull(),
    until: text(),
    nextFireAt: text('next_fire_at'),
    lastFiredAt: text('last_fired_at'),
    status: text({ enum: ['active', 'paused', 'completed'] }).notNull(),
    completedReason: text('completed_reason'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('timers_due').on(t.status, t.nextFireAt),
    index('timers_channel').on(t.channelId),
    index('timers_creator').on(t.createdBy),
    check('timers_next_shape', sql`(${t.status} = 'completed') = (${t.nextFireAt} is null)`),
  ],
);

export const eventSources = sqliteTable(
  'event_sources',
  {
    id: text().primaryKey(),
    participantId: text('participant_id')
      .notNull()
      .unique()
      .references(() => participants.id),
    name: text().notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => participants.id),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    tokenHash: text('token_hash').notNull(),
    lastReceivedAt: text('last_received_at'),
    status: text({ enum: ['active', 'disabled'] }).notNull(),
    disabledReason: text('disabled_reason'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('event_sources_channel').on(t.channelId),
    index('event_sources_creator').on(t.createdBy),
  ],
);

/** Delivery IDs a source has already turned into a message. */
export const eventReceipts = sqliteTable(
  'event_receipts',
  {
    sourceId: text('source_id')
      .notNull()
      .references(() => eventSources.id, { onDelete: 'cascade' }),
    dedupeKey: text('dedupe_key').notNull(),
    channelId: text('channel_id').notNull(),
    seq: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sourceId, t.dedupeKey] }),
    foreignKey({
      columns: [t.channelId, t.seq],
      foreignColumns: [messages.channelId, messages.seq],
    }),
  ],
);

export const events = sqliteTable('events', {
  id: integer().primaryKey({ autoIncrement: true }),
  type: text({
    enum: [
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
    ],
  }).notNull(),
  agentId: text('agent_id').references(() => agents.id),
  channelId: text('channel_id').references(() => channels.id),
  data: text().notNull(),
  createdAt: text('created_at').notNull(),
});

export const schema = {
  participants,
  agents,
  accounts,
  externalIdentities,
  adminLinkCodes,
  channels,
  channelMembers,
  channelAccountMemberships,
  imageAssets,
  messages,
  messageRefs,
  deliveries,
  attention,
  outboundMessages,
  runs,
  steerBatches,
  runItems,
  questions,
  timers,
  eventSources,
  eventReceipts,
  events,
};
