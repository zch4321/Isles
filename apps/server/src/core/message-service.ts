import {
  MAX_MESSAGE_IMAGES,
  imageSchema,
  type AttentionInput,
  type CreateGroup,
  type IdentityScope,
  type SendMessage,
  type UpdateChannel,
} from '@isles/contracts';
import { randomUUID } from 'node:crypto';
import { HttpError, type Redactor } from '../errors.js';
import type { Logger } from '../logging.js';
import type { ConversationUpdate, ExternalSender, InboundMessage } from '../platforms/types.js';
import type { MessageImages } from '../runtime/images.js';
import { normalizeWorkspacePaths } from '../runtime/workspace-paths.js';
import { externalScope, type AccountRecord } from '../storage/platform-store.js';
import { ADMIN_ID } from '../storage/schema.js';
import type { Actor, MessageInput, Store, StoredMessage } from '../storage/store.js';

interface InboundContext {
  accountId: string;
  identityScope: IdentityScope;
  current(): boolean;
}

export function inboundText(event: InboundMessage): string {
  return event.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
    .slice(0, 32_000);
}

function usernameKey(value: string | null | undefined) {
  return value?.trim().replace(/^@/, '').toLowerCase() || undefined;
}

function label(value: string | undefined) {
  return (
    value
      ?.replace(/[\r\n]/g, ' ')
      .trim()
      .slice(0, 240) || undefined
  );
}

function requireExternalId(id: string): void {
  if (typeof id !== 'string' || !id.trim()) throw new Error('平台事件缺少标识');
}

export class MessageService {
  constructor(
    private readonly store: Store,
    private readonly images: MessageImages,
    private readonly redactor: Redactor,
    private readonly log: Logger,
  ) {}

  send(channelId: string, input: SendMessage) {
    return this.store.messages.save(
      channelId,
      { type: 'admin' },
      { ...input, body: input.body ?? '' },
    );
  }

  upload(channelId: string, bytes: Buffer, name: string) {
    this.store.channels.requireIsles(channelId);
    return this.images.upload(channelId, bytes, name);
  }

  publish(agentId: string, channelId: string, input: MessageInput): StoredMessage {
    return this.store.change(() => {
      const channel = this.store.channels.get(channelId);
      const draft = { ...input, body: this.redactor.text(input.body) };
      if (channel.platform === 'isles')
        return this.store.messages.save(channelId, { type: 'agent', id: agentId }, draft);
      this.requireMember(agentId, channelId);
      const binding = this.store.platform.memberBinding(channelId, agentId);
      const account = binding && this.store.platform.account(binding);
      if (!account || account.agentId !== agentId || account.platform !== channel.platform)
        throw new HttpError(409, '请为该频道恢复可用的发信账号');
      const message = this.store.messages.save(channelId, { type: 'agent', id: agentId }, draft);
      if (message.outbound) return message;
      this.store.platform.enqueueOutbound(channelId, message.seq, account);
      return this.store.messages.get(channelId, message.seq);
    });
  }

  private requireMember(agentId: string, channelId: string): void {
    this.store.channels.get(channelId);
    if (!this.store.channels.isMember(channelId, agentId))
      throw new HttpError(403, '请选择已加入的频道');
  }

  private removeOtherOutbound(agentId: string, message: StoredMessage): StoredMessage {
    if (message.senderId !== agentId) delete message.outbound;
    return message;
  }

  listAgentMessages(
    agentId: string,
    channelId: string,
    query: Parameters<Store['messages']['list']>[1] = {},
  ) {
    this.requireMember(agentId, channelId);
    return this.store.messages
      .list(channelId, query)
      .map((message) => this.removeOtherOutbound(agentId, message));
  }

  receiveMessages(
    agentId: string,
    query: Parameters<Store['deliveries']['receive']>[1],
    acknowledge = true,
  ) {
    if (query.channelId !== undefined) this.requireMember(agentId, query.channelId);
    const page = this.store.deliveries.receive(agentId, query, acknowledge);
    for (const entry of page.input)
      for (const message of entry.messages) this.removeOtherOutbound(agentId, message);
    return page;
  }

  getAttention(agentId: string, channelId: string) {
    this.store.agents.get(agentId);
    this.requireMember(agentId, channelId);
    return this.store.attention.get(agentId, channelId);
  }

  setAttention(
    agentId: string,
    channelId: string,
    input: AttentionInput,
    updatedBy: 'agent' | 'admin' = 'agent',
  ) {
    this.store.agents.get(agentId);
    return this.store.attention.set(agentId, channelId, input.level, input.until, updatedBy);
  }

  private mayOrganize(actor: Actor): void {
    if (actor !== ADMIN_ID && !this.store.agents.get(actor).permissions.createGroups)
      throw new HttpError(403, '该 Agent 没有建群权限');
  }

  createGroup(actor: Actor, input: CreateGroup) {
    this.mayOrganize(actor);
    if (actor !== ADMIN_ID && input.workspacePaths?.length)
      throw new HttpError(403, '共享工作区由 Admin 在群设置中配置');
    return this.store.channels.createGroup(
      actor,
      input.name,
      input.memberIds,
      normalizeWorkspacePaths(input.workspacePaths ?? []),
    );
  }

  addMembers(channelId: string, actor: Actor, agentIds: string[]) {
    this.mayOrganize(actor);
    normalizeWorkspacePaths(this.store.channels.get(channelId).workspacePaths);
    this.store.channels.addMembers(channelId, actor, agentIds);
    return this.store.channels.public(channelId);
  }

  /** Agents manage only the groups they created; Admin manages all. */
  private ownedGroup(actor: Actor, channelId: string) {
    this.mayOrganize(actor);
    if (actor !== ADMIN_ID && this.store.channels.get(channelId).createdBy !== actor)
      throw new HttpError(403, '只能管理自己创建的群');
  }

  deleteGroup(channelId: string, actor: Actor = ADMIN_ID) {
    this.ownedGroup(actor, channelId);
    return this.store.channels.deleteGroup(channelId, actor);
  }

  removeMember(channelId: string, agentId: string, actor: Actor = ADMIN_ID) {
    this.ownedGroup(actor, channelId);
    this.store.channels.removeMember(channelId, agentId, actor);
    return this.store.channels.public(channelId);
  }

  updateChannel(channelId: string, input: UpdateChannel) {
    if (input.workspacePaths !== undefined)
      input = { ...input, workspacePaths: normalizeWorkspacePaths(input.workspacePaths) };
    return this.store.channels.update(channelId, input);
  }

  private currentAccount(context: InboundContext): AccountRecord {
    const account = context.current() && this.store.platform.account(context.accountId);
    if (!account || account.status === 'disabled') throw new HttpError(409, '平台账号连接已更新');
    return account;
  }

  private registeredSender(account: AccountRecord, scope: IdentityScope, sender: ExternalSender) {
    if (sender.isSelf || (sender.isBot && account.externalId === sender.externalId)) return account;
    if (sender.isBot && scope === 'platform')
      return this.store.platform.accountByExternalId(account.platform, sender.externalId);
    return undefined;
  }

  private senderIdentity(account: AccountRecord, scope: IdentityScope, sender: ExternalSender) {
    requireExternalId(sender.externalId);
    const registration = this.registeredSender(account, scope, sender);
    if (registration) {
      return {
        id: registration.agentId,
        displayName: label(sender.displayName) ?? registration.displayName,
        account: registration,
      };
    }
    const displayName = label(sender.displayName);
    const username = label(sender.username);
    const identity = this.store.platform.upsertIdentity(
      account.platform,
      externalScope(account.id, scope),
      {
        externalId: sender.externalId,
        isBot: sender.isBot,
        isSelf: false,
        ...(displayName && { displayName }),
        ...(username && { username }),
      },
    );
    return {
      id: identity.adminLinkedAt ? ADMIN_ID : identity.participantId,
      displayName: identity.displayName,
    };
  }

  private mentions(
    account: AccountRecord,
    scope: IdentityScope,
    channelId: string,
    event: InboundMessage,
    senderId: string,
  ): string[] {
    if (!event.mentions.length) return [];
    const memberIds = new Set(
      this.store.channels.public(channelId).members.map(({ participant }) => participant.id),
    );
    const accounts =
      scope === 'platform' ? this.store.platform.channelAccounts(channelId) : [account];
    const identities = this.store.platform.identities(
      account.platform,
      externalScope(account.id, scope),
    );
    const candidates = [
      ...accounts.map((candidate) => ({
        id: candidate.agentId,
        externalId: candidate.externalId,
        username: candidate.username,
      })),
      ...identities.map((identity) => ({
        id: identity.adminLinkedAt ? ADMIN_ID : identity.participantId,
        externalId: identity.externalId,
        username: identity.username,
      })),
    ].filter(({ id }) => memberIds.has(id));
    const resolved = new Set<string>();
    for (const mention of event.mentions) {
      if (mention.isSelf) {
        resolved.add(account.agentId);
        continue;
      }
      const username = usernameKey(mention.username);
      const ids = new Set(
        candidates
          .filter((candidate) =>
            mention.externalId !== undefined
              ? candidate.externalId === mention.externalId
              : Boolean(username && usernameKey(candidate.username) === username),
          )
          .map(({ id }) => id),
      );
      if (ids.size === 1) resolved.add(ids.values().next().value!);
    }
    resolved.delete(senderId);
    return [...resolved];
  }

  private platformReference(event: InboundMessage): unknown {
    if (event.platformRef === undefined) return null;
    try {
      return JSON.parse(JSON.stringify(event.platformRef)) as unknown;
    } catch {
      this.log.warn('平台消息附带了无法保存的引用');
      return null;
    }
  }

  private observeMessage(
    context: InboundContext,
    event: InboundMessage,
    body: string,
    imageCount: number,
    imageIds?: string[],
  ): string | undefined {
    return this.store.change(() => {
      const account = this.currentAccount(context);
      const scope = context.identityScope;
      if (this.registeredSender(account, scope, event.sender)?.id === account.id) {
        // An immediate echo may arrive before send() has returned platform IDs.
        // The authoritative send result will record the reference independently.
        const existing = this.store.platform.findChannel(account, event.conversation, scope);
        const known =
          existing &&
          this.store.platform.referenceForEvent(
            existing.id,
            event.dedupeKey,
            event.externalMessageId,
          );
        if (known)
          this.store.platform.insertReference({
            ...known,
            dedupeKey: event.dedupeKey,
            platformRef: this.platformReference(event),
          });
        return undefined;
      }
      const sender = this.senderIdentity(account, scope, event.sender);
      const name =
        event.conversation.kind === 'direct' ? sender.displayName : label(event.conversation.name);
      const channel = this.store.platform.ensureChannel(
        account,
        {
          externalId: event.conversation.externalId,
          kind: event.conversation.kind,
          ...(name && { name }),
        },
        scope,
      );
      this.store.platform.observeChannelAccount(channel, account);
      if (sender.account) this.store.platform.observeChannelAccount(channel, sender.account);
      else this.store.platform.addParticipant(channel.id, sender.id);
      const known = this.store.platform.referenceForEvent(
        channel.id,
        event.dedupeKey,
        event.externalMessageId,
      );
      const reference = {
        channelId: channel.id,
        dedupeKey: event.dedupeKey,
        externalMessageId: event.externalMessageId,
        platformRef: this.platformReference(event),
      };
      if (known) {
        this.store.platform.insertReference({ ...reference, seq: known.seq });
        // This account's Agent saw the message through its own platform account.
        // Deliver it unless the Agent already holds a delivery or sent it.
        if (channel.kind === 'group' && !this.store.platform.outbound(channel.id, known.seq)) {
          const mentions = this.mentions(account, scope, channel.id, event, sender.id);
          if (mentions.includes(account.agentId))
            this.store.platform.mergeMentions(channel.id, known.seq, [account.agentId]);
          this.store.deliveries.add(channel.id, known.seq, account.agentId);
        }
        return undefined;
      }
      if (imageCount && imageIds === undefined) return channel.id;
      const replyTo =
        event.replyToExternalId &&
        this.store.platform.referenceByExternalId(channel.id, event.replyToExternalId)?.seq;
      if (body || imageIds?.length || imageCount) {
        const message = this.store.messages.insert(
          channel.id,
          sender.id,
          {
            body: body || (!imageIds?.length && imageCount ? '[图片无法读取]' : ''),
            clientId: randomUUID(),
            mentions: this.mentions(account, scope, channel.id, event, sender.id),
            ...(replyTo ? { replyTo } : {}),
            ...(imageIds && { imageIds }),
          },
          this.store.channels.memberIds(channel.id),
        );
        this.store.platform.insertReference({ ...reference, seq: message.seq });
      }
      return undefined;
    });
  }

  async inbound(context: InboundContext, event: InboundMessage): Promise<void> {
    requireExternalId(event.dedupeKey);
    requireExternalId(event.externalMessageId);
    requireExternalId(event.conversation.externalId);
    const images = event.parts.filter((part) => part.type === 'image').slice(0, MAX_MESSAGE_IMAGES);
    const body = inboundText(event);
    const channelId = this.observeMessage(context, event, body, images.length);
    if (!channelId) return;
    const imageIds = new Set<string>();
    for (const [index, image] of images.entries()) {
      this.currentAccount(context);
      try {
        const bytes = await image.fetch();
        this.currentAccount(context);
        const fileName = imageSchema.shape.name.safeParse(image.fileName);
        const saved = await this.images.upload(
          channelId,
          bytes,
          fileName.success ? fileName.data : `image-${index + 1}`,
        );
        imageIds.add(saved.id);
      } catch (error) {
        this.currentAccount(context);
        this.log.warn({ reason: this.redactor.text(error), channelId }, '平台图片读取失败');
      }
    }
    this.observeMessage(context, event, body, images.length, [...imageIds]);
  }

  conversation(context: InboundContext, event: ConversationUpdate): void {
    requireExternalId(event.conversation.externalId);
    this.store.change(() => {
      const account = this.currentAccount(context);
      const scope = context.identityScope;
      if (event.migratedTo !== undefined) {
        requireExternalId(event.migratedTo);
        const outcome = this.store.platform.migrateChannel(
          account,
          event.conversation,
          scope,
          event.migratedTo,
        );
        if (outcome === 'conflict')
          this.log.warn(
            { from: event.conversation.externalId, to: event.migratedTo },
            '平台会话迁移的目标频道已存在，已保留现有频道',
          );
        return;
      }
      if (event.membership === 'left') {
        const existing = this.store.platform.findChannel(account, event.conversation, scope);
        if (existing)
          this.store.platform.forgetChannelAccount(existing.id, account, '已退出平台频道');
        return;
      }
      const name = label(event.conversation.name);
      const channel = this.store.platform.ensureChannel(
        account,
        {
          externalId: event.conversation.externalId,
          kind: event.conversation.kind,
          ...(name && { name }),
        },
        scope,
      );
      this.store.platform.observeChannelAccount(channel, account);
      for (const member of event.members ?? []) {
        const identity = this.senderIdentity(account, scope, member);
        if (identity.account) this.store.platform.observeChannelAccount(channel, identity.account);
        else this.store.platform.addParticipant(channel.id, identity.id);
      }
    });
  }
}
