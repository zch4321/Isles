import type { AdminIdentity, ChannelKind, IdentityScope, OutboundStatus } from '@isles/contracts';
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, notExists, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { randomUUID } from 'node:crypto';
import {
  accounts,
  adminLinkCodes,
  channelAccountMemberships,
  channelMembers,
  channels,
  externalIdentities,
  messageRefs,
  messages,
  outboundMessages,
  participants,
  SYSTEM_ID,
} from './schema.js';
import type { ChannelRecord } from './channels.js';
import { Repository } from './repository.js';

export type AccountRecord = typeof accounts.$inferSelect;
export type OutboundRecord = typeof outboundMessages.$inferSelect;
type IdentityRecord = typeof externalIdentities.$inferSelect;
type ReferenceRecord = typeof messageRefs.$inferSelect;
const now = () => new Date().toISOString();

/** A conversation as its platform names it. */
export interface ExternalConversation {
  externalId: string;
  kind: ChannelKind;
  name?: string;
}

/** A message author or member as its platform names them. */
export interface ExternalSender {
  externalId: string;
  displayName?: string;
  username?: string;
  isBot: boolean;
  isSelf: boolean;
}
const activeOutbound = ['queued', 'retrying', 'sending'] satisfies OutboundStatus[];

export function externalScope(accountId: string, identityScope: IdentityScope): string {
  return identityScope === 'account' ? accountId : '';
}

export class PlatformStore extends Repository {
  account(id: string): AccountRecord | undefined {
    return this.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, id), isNull(accounts.deletedAt)))
      .get();
  }

  accountByExternalId(platform: string, externalId: string): AccountRecord | undefined {
    return this.db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.platform, platform),
          eq(accounts.externalId, externalId),
          isNull(accounts.deletedAt),
        ),
      )
      .get();
  }

  listAccounts(agentId?: string): AccountRecord[] {
    return this.db
      .select()
      .from(accounts)
      .where(
        and(
          isNull(accounts.deletedAt),
          agentId === undefined ? undefined : eq(accounts.agentId, agentId),
        ),
      )
      .orderBy(asc(accounts.createdAt), asc(accounts.id))
      .all();
  }

  insertAccount(record: AccountRecord): void {
    this.db.insert(accounts).values(record).run();
    this.accountEvent(record);
  }

  updateAccount(
    account: AccountRecord,
    update: Partial<
      Pick<
        AccountRecord,
        'displayName' | 'username' | 'avatarUrl' | 'status' | 'error' | 'deletedAt'
      >
    >,
  ): AccountRecord {
    if (
      Object.entries(update).every(([key, value]) => account[key as keyof AccountRecord] === value)
    )
      return account;
    const next = { ...account, ...update, updatedAt: now() };
    this.db
      .update(accounts)
      .set({ ...update, updatedAt: next.updatedAt })
      .where(eq(accounts.id, account.id))
      .run();
    this.accountEvent(next);
    if (next.status !== account.status || next.deletedAt) {
      const memberships = this.db
        .select({ channelId: channelAccountMemberships.channelId })
        .from(channelAccountMemberships)
        .where(eq(channelAccountMemberships.accountId, account.id))
        .all();
      for (const { channelId } of memberships) {
        if (next.deletedAt) this.forgetChannelAccount(channelId, account, '发送账号已删除');
        else this.rebind(this.store.channels.get(channelId), account.agentId);
      }
    }
    return next;
  }

  private accountEvent(account: AccountRecord): void {
    this.store.event(
      'account',
      { agentId: account.agentId },
      {
        accountId: account.id,
        status: account.status,
        deleted: Boolean(account.deletedAt),
      },
    );
  }

  identity(platform: string, scopeId: string, externalId: string): IdentityRecord | undefined {
    return this.db
      .select()
      .from(externalIdentities)
      .where(
        and(
          eq(externalIdentities.platform, platform),
          eq(externalIdentities.scopeId, scopeId),
          eq(externalIdentities.externalId, externalId),
        ),
      )
      .get();
  }

  identities(platform: string, scopeId: string, participantId?: string): IdentityRecord[] {
    return this.db
      .select()
      .from(externalIdentities)
      .where(
        and(
          eq(externalIdentities.platform, platform),
          eq(externalIdentities.scopeId, scopeId),
          participantId === undefined
            ? undefined
            : eq(externalIdentities.participantId, participantId),
        ),
      )
      .all();
  }

  upsertIdentity(platform: string, scopeId: string, sender: ExternalSender): IdentityRecord {
    const previous = this.identity(platform, scopeId, sender.externalId);
    const displayName =
      sender.displayName ?? previous?.displayName ?? sender.externalId.slice(0, 12);
    const username = sender.username ?? previous?.username ?? null;
    const time = now();
    if (previous) {
      if (previous.displayName === displayName && previous.username === username) return previous;
      const update = { displayName, username, updatedAt: time };
      this.db
        .update(externalIdentities)
        .set(update)
        .where(eq(externalIdentities.id, previous.id))
        .run();
      if (previous.displayName !== displayName)
        this.db
          .update(participants)
          .set({ displayName, updatedAt: time })
          .where(eq(participants.id, previous.participantId))
          .run();
      return { ...previous, ...update };
    }
    const participantId = randomUUID();
    this.db
      .insert(participants)
      .values({
        id: participantId,
        kind: sender.isBot ? 'bot' : 'person',
        displayName,
        createdAt: time,
        updatedAt: time,
      })
      .run();
    const identity: IdentityRecord = {
      id: randomUUID(),
      platform,
      scopeId,
      externalId: sender.externalId,
      participantId,
      displayName,
      username,
      createdAt: time,
      updatedAt: time,
      adminLinkedAt: null,
    };
    this.db.insert(externalIdentities).values(identity).run();
    return identity;
  }

  adminIdentities(): AdminIdentity[] {
    return this.db
      .select()
      .from(externalIdentities)
      .where(isNotNull(externalIdentities.adminLinkedAt))
      .orderBy(asc(externalIdentities.adminLinkedAt), asc(externalIdentities.id))
      .all()
      .map((row) => ({
        id: row.id,
        platform: row.platform,
        accountId: row.scopeId || null,
        externalId: row.externalId,
        displayName: row.displayName,
        username: row.username,
        createdAt: row.adminLinkedAt!,
      }));
  }

  unlinkAdminIdentity(id: string): boolean {
    const result = this.db
      .update(externalIdentities)
      .set({ adminLinkedAt: null, updatedAt: now() })
      .where(and(eq(externalIdentities.id, id), isNotNull(externalIdentities.adminLinkedAt)))
      .run();
    if (result.changes) this.store.event('admin_identity', {}, { identityId: id, linked: false });
    return result.changes > 0;
  }

  unlinkAdminIdentitiesForAccount(account: AccountRecord): void {
    for (const identity of this.identities(account.platform, account.id))
      if (identity.adminLinkedAt) this.unlinkAdminIdentity(identity.id);
  }

  insertLinkCode(codeHash: string, platform: string | null, expiresAt: string): void {
    this.db
      .insert(adminLinkCodes)
      .values({ codeHash, platform, createdAt: now(), expiresAt })
      .run();
  }

  consumeLinkCode(
    codeHash: string,
    account: AccountRecord,
    scopeId: string,
    dedupeKey: string,
    sender: ExternalSender,
  ): 'linked' | 'duplicate' | 'unmatched' {
    const code = this.db
      .select()
      .from(adminLinkCodes)
      .where(eq(adminLinkCodes.codeHash, codeHash))
      .get();
    if (!code || (code.platform !== null && code.platform !== account.platform)) return 'unmatched';
    if (code.consumedAt) {
      return code.consumedAccountId === account.id && code.consumedDedupeKey === dedupeKey
        ? 'duplicate'
        : 'unmatched';
    }
    const time = now();
    if (code.expiresAt <= time) return 'unmatched';
    const identity = this.upsertIdentity(account.platform, scopeId, sender);
    this.db
      .update(externalIdentities)
      .set({ adminLinkedAt: identity.adminLinkedAt ?? time, updatedAt: time })
      .where(eq(externalIdentities.id, identity.id))
      .run();
    this.db
      .update(adminLinkCodes)
      .set({
        consumedAt: time,
        consumedAccountId: account.id,
        consumedDedupeKey: dedupeKey,
      })
      .where(eq(adminLinkCodes.codeHash, codeHash))
      .run();
    this.store.event(
      'admin_identity',
      { agentId: account.agentId },
      { identityId: identity.id, linked: true },
    );
    return 'linked';
  }

  private conversationAccountId(
    account: AccountRecord,
    conversation: ExternalConversation,
    scope: IdentityScope,
  ) {
    return conversation.kind === 'direct' || scope === 'account' ? account.id : null;
  }

  findChannel(
    account: AccountRecord,
    conversation: ExternalConversation,
    scope: IdentityScope,
  ): ChannelRecord | undefined {
    const accountId = this.conversationAccountId(account, conversation, scope);
    return this.db
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.platform, account.platform),
          eq(channels.externalId, conversation.externalId),
          accountId === null ? isNull(channels.accountId) : eq(channels.accountId, accountId),
        ),
      )
      .get();
  }

  /** Keeps the existing channel when the target conversation already has one. */
  migrateChannel(
    account: AccountRecord,
    conversation: ExternalConversation,
    scope: IdentityScope,
    newExternalId: string,
  ): 'migrated' | 'missing' | 'conflict' {
    const existing = this.findChannel(account, conversation, scope);
    if (!existing) return 'missing';
    if (this.findChannel(account, { ...conversation, externalId: newExternalId }, scope))
      return 'conflict';
    this.db
      .update(channels)
      .set({ externalId: newExternalId, updatedAt: now() })
      .where(eq(channels.id, existing.id))
      .run();
    this.store.event('channel', { channelId: existing.id }, { migrated: true });
    return 'migrated';
  }

  ensureChannel(
    account: AccountRecord,
    conversation: ExternalConversation,
    scope: IdentityScope,
  ): ChannelRecord {
    const existing = this.findChannel(account, conversation, scope);
    const time = now();
    if (existing) {
      if (existing.kind !== conversation.kind) throw new Error('平台会话类型发生冲突');
      if (!conversation.name || existing.name === conversation.name) return existing;
      const update = { name: conversation.name, updatedAt: time };
      this.db.update(channels).set(update).where(eq(channels.id, existing.id)).run();
      this.store.event('channel', { channelId: existing.id }, { name: update.name });
      return { ...existing, ...update };
    }
    const channel = this.db
      .insert(channels)
      .values({
        id: randomUUID(),
        platform: account.platform,
        kind: conversation.kind,
        name: conversation.name ?? conversation.externalId.slice(0, 12),
        accountId: this.conversationAccountId(account, conversation, scope),
        externalId: conversation.externalId,
        createdBy: SYSTEM_ID,
        createdAt: time,
        updatedAt: time,
      })
      .returning()
      .get();
    this.store.event('channel', { channelId: channel.id }, { created: true });
    return channel;
  }

  private member(channelId: string, participantId: string) {
    return and(
      eq(channelMembers.channelId, channelId),
      eq(channelMembers.participantId, participantId),
    );
  }

  memberBinding(channelId: string, participantId: string): string | null {
    return (
      this.db
        .select({ accountId: channelMembers.accountId })
        .from(channelMembers)
        .where(this.member(channelId, participantId))
        .get()?.accountId ?? null
    );
  }

  addParticipant(channelId: string, participantId: string, accountId: string | null = null): void {
    const inserted = this.db
      .insert(channelMembers)
      .values({
        channelId,
        participantId,
        accountId,
        addedBy: SYSTEM_ID,
        joinedAt: now(),
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes)
      this.store.event('channel', { channelId }, { participantId, joined: true });
  }

  observeChannelAccount(channel: ChannelRecord, account: AccountRecord): void {
    this.db
      .insert(channelAccountMemberships)
      .values({
        channelId: channel.id,
        accountId: account.id,
        joinedAt: now(),
      })
      .onConflictDoNothing()
      .run();
    this.rebind(channel, account.agentId);
  }

  forgetChannelAccount(channelId: string, account: AccountRecord, reason: string): void {
    const removed = this.db
      .delete(channelAccountMemberships)
      .where(
        and(
          eq(channelAccountMemberships.channelId, channelId),
          eq(channelAccountMemberships.accountId, account.id),
        ),
      )
      .run();
    if (removed.changes) this.rebind(this.store.channels.get(channelId), account.agentId, reason);
  }

  channelAccounts(channelId: string, agentId?: string): AccountRecord[] {
    return this.db
      .select({ account: accounts })
      .from(channelAccountMemberships)
      .innerJoin(accounts, eq(channelAccountMemberships.accountId, accounts.id))
      .where(
        and(
          eq(channelAccountMemberships.channelId, channelId),
          isNull(accounts.deletedAt),
          agentId === undefined ? undefined : eq(accounts.agentId, agentId),
        ),
      )
      .orderBy(asc(channelAccountMemberships.joinedAt), asc(accounts.id))
      .all()
      .map(({ account }) => account);
  }

  private rebind(channel: ChannelRecord, agentId: string, reason = '已退出平台频道'): void {
    const member = this.db
      .select()
      .from(channelMembers)
      .where(this.member(channel.id, agentId))
      .get();
    const known = this.channelAccounts(channel.id, agentId);
    if (!known.length) {
      if (!member) return;
      this.db.delete(channelMembers).where(this.member(channel.id, agentId)).run();
      this.store.deliveries.dropForMember(channel.id, agentId, reason);
      this.store.event('channel', { channelId: channel.id, agentId }, { joined: false });
      return;
    }
    const current = known.find((account) => account.id === member?.accountId);
    const active = current && current.status !== 'disabled' ? current : undefined;
    const selected =
      active ??
      known.find((account) => account.status === 'connected') ??
      known.find((account) => account.status !== 'disabled') ??
      current ??
      known[0]!;
    const accountId =
      channel.kind === 'group' || channel.accountId === selected.id ? selected.id : null;
    if (!member) this.addParticipant(channel.id, agentId, accountId);
    else if (member.accountId !== accountId) {
      this.db
        .update(channelMembers)
        .set({ accountId })
        .where(this.member(channel.id, agentId))
        .run();
      this.store.event(
        'channel',
        { channelId: channel.id, agentId },
        accountId ? { accountId } : {},
      );
    }
  }

  referenceForEvent(
    channelId: string,
    dedupeKey: string,
    externalMessageId: string,
  ): ReferenceRecord | undefined {
    const rows = this.db
      .select()
      .from(messageRefs)
      .where(
        and(
          eq(messageRefs.channelId, channelId),
          or(
            eq(messageRefs.dedupeKey, dedupeKey),
            eq(messageRefs.externalMessageId, externalMessageId),
          ),
        ),
      )
      .all();
    if (rows.length > 1 && rows[0]!.seq !== rows[1]!.seq) throw new Error('平台消息引用发生冲突');
    return rows.find((reference) => reference.externalMessageId === externalMessageId) ?? rows[0];
  }

  referenceByExternalId(channelId: string, externalId: string): ReferenceRecord | undefined {
    return this.db
      .select()
      .from(messageRefs)
      .where(
        and(eq(messageRefs.channelId, channelId), eq(messageRefs.externalMessageId, externalId)),
      )
      .get();
  }

  referenceForMessage(channelId: string, seq: number): ReferenceRecord | undefined {
    const first = this.outbound(channelId, seq)?.externalMessageIds[0];
    if (first) return this.referenceByExternalId(channelId, first);
    return this.db
      .select()
      .from(messageRefs)
      .where(and(eq(messageRefs.channelId, channelId), eq(messageRefs.seq, seq)))
      .get();
  }

  insertReference(reference: ReferenceRecord): void {
    const existing = this.referenceByExternalId(reference.channelId, reference.externalMessageId);
    if (existing && existing.seq !== reference.seq) throw new Error('平台消息引用发生冲突');
    const dedupeTaken =
      reference.dedupeKey !== null &&
      this.db
        .select()
        .from(messageRefs)
        .where(
          and(
            eq(messageRefs.channelId, reference.channelId),
            eq(messageRefs.dedupeKey, reference.dedupeKey),
            ne(messageRefs.externalMessageId, reference.externalMessageId),
          ),
        )
        .get();
    if (dedupeTaken && dedupeTaken.seq !== reference.seq) throw new Error('平台去重标识发生冲突');
    const dedupeKey = existing?.dedupeKey ?? (dedupeTaken ? null : reference.dedupeKey);
    if (!existing)
      this.db
        .insert(messageRefs)
        .values({ ...reference, dedupeKey })
        .run();
    else if (
      dedupeKey !== existing.dedupeKey ||
      (existing.platformRef === null && reference.platformRef !== null)
    ) {
      this.db
        .update(messageRefs)
        .set({ dedupeKey, platformRef: existing.platformRef ?? reference.platformRef })
        .where(
          and(
            eq(messageRefs.channelId, reference.channelId),
            eq(messageRefs.externalMessageId, reference.externalMessageId),
          ),
        )
        .run();
    }
  }

  mergeMentions(channelId: string, seq: number, participantIds: string[]): void {
    if (!participantIds.length) return;
    const message = this.store.messages.get(channelId, seq);
    const mentions = [...new Set([...message.mentions, ...participantIds])];
    if (mentions.length === message.mentions.length) return;
    this.db
      .update(messages)
      .set({ mentions })
      .where(and(eq(messages.channelId, channelId), eq(messages.seq, seq)))
      .run();
    this.store.event('message', { channelId }, { seq });
  }

  outbound(channelId: string, seq: number): OutboundRecord | undefined {
    return this.db
      .select()
      .from(outboundMessages)
      .where(and(eq(outboundMessages.channelId, channelId), eq(outboundMessages.seq, seq)))
      .get();
  }

  listOutbound(
    filters: { channelId?: string; accountId?: string; status?: OutboundStatus[] } = {},
  ): OutboundRecord[] {
    return this.db
      .select()
      .from(outboundMessages)
      .where(
        and(
          filters.channelId === undefined
            ? undefined
            : eq(outboundMessages.channelId, filters.channelId),
          filters.accountId === undefined
            ? undefined
            : eq(outboundMessages.accountId, filters.accountId),
          filters.status === undefined
            ? undefined
            : inArray(outboundMessages.status, filters.status),
        ),
      )
      .orderBy(
        asc(outboundMessages.createdAt),
        asc(outboundMessages.channelId),
        asc(outboundMessages.seq),
      )
      .all();
  }

  outboundHeads(): OutboundRecord[] {
    const earlier = alias(outboundMessages, 'earlier');
    return this.db
      .select({ outbound: outboundMessages })
      .from(outboundMessages)
      .innerJoin(accounts, eq(outboundMessages.accountId, accounts.id))
      .where(
        and(
          isNull(accounts.deletedAt),
          eq(accounts.status, 'connected'),
          inArray(outboundMessages.status, ['queued', 'retrying']),
          notExists(
            this.db
              .select({ seq: earlier.seq })
              .from(earlier)
              .where(
                and(
                  eq(earlier.channelId, outboundMessages.channelId),
                  eq(earlier.accountId, outboundMessages.accountId),
                  lt(earlier.seq, outboundMessages.seq),
                  inArray(earlier.status, activeOutbound),
                ),
              ),
          ),
        ),
      )
      .all()
      .map(({ outbound }) => outbound);
  }

  enqueueOutbound(channelId: string, seq: number, account: AccountRecord): void {
    const time = now();
    this.db
      .insert(outboundMessages)
      .values({
        channelId,
        seq,
        accountId: account.id,
        status: 'queued',
        createdAt: time,
        updatedAt: time,
      })
      .run();
    this.store.event(
      'outbound',
      { channelId, agentId: account.agentId },
      { accountId: account.id, seq, status: 'queued' },
    );
  }

  transitionOutbound(
    row: OutboundRecord,
    status: OutboundStatus,
    update: Partial<
      Pick<OutboundRecord, 'attempts' | 'error' | 'externalMessageIds' | 'nextAttemptAt'>
    > = {},
  ): OutboundRecord | undefined {
    const next = this.db
      .update(outboundMessages)
      .set({
        ...update,
        status,
        updatedAt: now(),
      })
      .where(
        and(
          eq(outboundMessages.channelId, row.channelId),
          eq(outboundMessages.seq, row.seq),
          eq(outboundMessages.status, row.status),
          eq(outboundMessages.attempts, row.attempts),
        ),
      )
      .returning()
      .get();
    if (!next) return undefined;
    const account = this.db.select().from(accounts).where(eq(accounts.id, row.accountId)).get()!;
    this.store.event(
      'outbound',
      { channelId: row.channelId, agentId: account.agentId },
      {
        accountId: account.id,
        seq: row.seq,
        status,
      },
    );
    if (status === 'failed' || status === 'unknown') {
      const agent = this.store.agents.get(account.agentId);
      if (agent.lifecycle !== 'deleted') {
        const channelId = this.store.channels.isMember(row.channelId, agent.id)
          ? row.channelId
          : agent.channelId;
        const state = status === 'failed' ? '发送失败' : '发送结果待核对';
        this.store.messages.system(channelId, `消息 #${row.seq} ${state}：${next.error}`, [
          agent.id,
        ]);
      }
    }
    return next;
  }
}
