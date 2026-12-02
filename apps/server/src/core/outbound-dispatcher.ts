import { outboundMessageSchema, type Channel, type OutboundMessage } from '@isles/contracts';
import MarkdownIt from 'markdown-it';
import { HttpError, type Redactor } from '../errors.js';
import type { Logger } from '../logging.js';
import type {
  OutboundJob,
  OutboundMention,
  PlatformAdapter,
  SendResult,
} from '../platforms/types.js';
import type { MessageImages } from '../runtime/images.js';
import { externalScope, type OutboundRecord } from '../storage/platform-store.js';
import { ADMIN_ID } from '../storage/schema.js';
import type { Store, StoredMessage } from '../storage/store.js';
import type { AccountService } from './account-service.js';

const maxAttempts = 4;
/** In-flight sends get this long to report their platform result during shutdown. */
const closeGraceMs = 5_000;
const maxTimerDelay = 2 ** 31 - 1;
const markdown = new MarkdownIt({ html: false });

function plainText(source: string): string {
  const text: string[] = [];
  for (const token of markdown.parse(source, {})) {
    if (token.type === 'inline') {
      for (const child of token.children ?? []) {
        if (child.type === 'text' || child.type === 'code_inline' || child.type === 'image')
          text.push(child.content);
        else if (child.type === 'softbreak' || child.type === 'hardbreak') text.push('\n');
      }
      text.push('\n');
    } else if (token.type === 'fence' || token.type === 'code_block')
      text.push(token.content, '\n');
    else if (token.type === 'list_item_open') text.push('• ');
  }
  return text.join('').trim();
}

function firstLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 160);
}

export class OutboundDispatcher {
  private readonly log: Logger;
  private readonly lanes = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribe: (() => void) | undefined;
  private wakeTimer: NodeJS.Timeout | undefined;
  private scheduled = false;
  private closing = false;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly accounts: AccountService,
    private readonly images: MessageImages,
    private readonly redactor: Redactor,
    log: Logger,
  ) {
    this.log = log.child({ module: 'outbound-dispatcher' });
  }

  start(): void {
    if (this.unsubscribe || this.closing) return;
    this.recoverUnconfirmed();
    this.unsubscribe = this.store.subscribe((event) => {
      if (event.type === 'account' || event.type === 'outbound') this.schedule();
    });
    this.schedule();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.unsubscribe?.();
    this.clearTimer();
    // AccountService closes connections afterwards, so in-flight sends can still
    // record their result. Sends that outlast the grace period stay for reconciliation.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(this.inFlight),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, closeGraceMs);
      }),
    ]);
    clearTimeout(timer);
    this.closed = true;
    this.recoverUnconfirmed();
  }

  private recoverUnconfirmed(): void {
    this.store.change(() => {
      for (const row of this.store.platform.listOutbound({ status: ['sending'] })) {
        this.store.platform.transitionOutbound(row, 'unknown', {
          error: 'Isles 关闭时平台尚未确认发送结果，请在平台核对',
          nextAttemptAt: null,
        });
      }
    });
  }

  /** Admin confirmation that an unknown send reached the platform. */
  confirmSent(channelId: string, seq: number): OutboundMessage {
    return this.store.change(() => {
      const row = this.store.platform.outbound(channelId, seq);
      if (!row) throw new HttpError(404, '消息发送记录不存在');
      if (row.status !== 'unknown') throw new HttpError(409, '请选择待核对的发送记录');
      const sent = this.store.platform.transitionOutbound(row, 'sent', { error: null });
      return outboundMessageSchema.parse(sent);
    });
  }

  retry(channelId: string, seq: number): OutboundMessage {
    return this.store.change(() => {
      const row = this.store.platform.outbound(channelId, seq);
      if (!row) throw new HttpError(404, '消息发送记录不存在');
      if (row.status !== 'failed' && row.status !== 'unknown')
        throw new HttpError(409, '请选择发送失败或待核对的记录');
      if (!this.store.platform.account(row.accountId)) throw new HttpError(409, '发送账号已删除');
      const queued = this.store.platform.transitionOutbound(row, 'queued', {
        error: null,
        nextAttemptAt: null,
      });
      return outboundMessageSchema.parse(queued);
    });
  }

  private schedule(): void {
    if (this.closing || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.closing) this.drain();
    });
  }

  private clearTimer(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
  }

  private drain(): void {
    this.clearTimer();
    let next = Infinity;
    const now = Date.now();
    for (const row of this.store.platform.outboundHeads()) {
      const lane = `${row.channelId}:${row.accountId}`;
      const endpoint = this.accounts.connection(row.accountId);
      if (this.lanes.has(lane) || !endpoint) continue;
      const readyAt = row.nextAttemptAt ? Date.parse(row.nextAttemptAt) : now;
      if (readyAt > now) {
        next = Math.min(next, readyAt);
        continue;
      }
      this.lanes.add(lane);
      const task = this.dispatch(row, endpoint)
        .catch((error: unknown) => {
          this.log.error(
            { channelId: row.channelId, seq: row.seq, reason: endpoint.redact(error) },
            '保存平台发送结果失败',
          );
        })
        .finally(() => {
          this.lanes.delete(lane);
          this.inFlight.delete(task);
          this.schedule();
        });
      this.inFlight.add(task);
    }
    if (next < Infinity) {
      this.wakeTimer = setTimeout(() => this.schedule(), Math.min(maxTimerDelay, next - now));
      this.wakeTimer.unref();
    }
  }

  private prepareMentions(
    message: StoredMessage,
    channel: Channel,
    adapter: PlatformAdapter,
    accountId: string,
  ): OutboundMention[] {
    const identities = this.store.platform.identities(
      adapter.id,
      externalScope(accountId, adapter.identityScope),
    );
    return message.mentions.flatMap((participantId) => {
      const member = channel.members.find(({ participant }) => participant.id === participantId);
      if (!member) return [];
      const account = member.accountId
        ? this.store.platform.account(member.accountId)
        : this.store.platform.channelAccounts(channel.id, participantId)[0];
      const matches = identities.filter((identity) =>
        participantId === ADMIN_ID
          ? Boolean(identity.adminLinkedAt)
          : identity.participantId === participantId && !identity.adminLinkedAt,
      );
      const profile = account ?? (matches.length === 1 ? matches[0] : undefined);
      const displayName = profile?.displayName ?? member.participant.displayName;
      return [
        {
          displayName,
          ...(profile?.externalId && { externalId: profile.externalId }),
          ...(profile?.username && { username: profile.username }),
        },
      ];
    });
  }

  private async prepare(row: OutboundRecord, adapter: PlatformAdapter): Promise<OutboundJob> {
    const channel = this.store.channels.public(row.channelId);
    if (!channel.externalId) throw new Error('平台频道缺少会话标识');
    const message = this.store.messages.get(row.channelId, row.seq);
    if (message.images.length && !adapter.capabilities.images)
      throw new HttpError(409, '该平台暂不支持发送图片');
    const images = await Promise.all(
      message.images.map(async (image) => ({
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        bytes: await this.images.bytes(image),
      })),
    );
    const mentions = message.mentions.length
      ? this.prepareMentions(message, channel, adapter, row.accountId)
      : [];
    const reply =
      message.replyTo === null
        ? undefined
        : this.store.platform.referenceForMessage(row.channelId, message.replyTo);
    const nativeReply = adapter.capabilities.reply ? reply?.externalMessageId : undefined;
    const prefix: string[] = [];
    if (message.replyTo !== null && !nativeReply) {
      const parent = this.store.messages.get(row.channelId, message.replyTo);
      prefix.push(
        `回复 ${firstLine(parent.senderName)}：${firstLine(plainText(parent.body)) || '[图片]'}`,
      );
    }
    if (mentions.length && !adapter.capabilities.mentions)
      prefix.push(
        mentions.map((mention) => `@${firstLine(mention.displayName).replace(/^@/, '')}`).join(' '),
      );
    const body = adapter.capabilities.markdown
      ? message.body
      : plainText(message.body) || message.body;
    return {
      channelId: row.channelId,
      seq: row.seq,
      accountId: row.accountId,
      externalConversationId: channel.externalId,
      body: [...prefix, body].filter(Boolean).join('\n'),
      format: adapter.capabilities.markdown ? 'markdown' : 'text',
      mentions: adapter.capabilities.mentions ? mentions : [],
      images,
      ...(nativeReply && { replyToExternalId: nativeReply }),
      ...(reply?.platformRef !== null &&
        reply?.platformRef !== undefined && { platformRef: reply.platformRef }),
    };
  }

  private async dispatch(
    row: OutboundRecord,
    endpoint: NonNullable<ReturnType<AccountService['connection']>>,
  ): Promise<void> {
    let job: OutboundJob;
    try {
      job = await this.prepare(row, endpoint.adapter);
    } catch (error) {
      if (this.closing) return;
      this.store.change(() =>
        this.store.platform.transitionOutbound(row, 'failed', {
          error: this.redactor.text(error),
          nextAttemptAt: null,
        }),
      );
      return;
    }
    if (
      this.closing ||
      this.accounts.connection(row.accountId)?.connection !== endpoint.connection ||
      this.store.platform.account(row.accountId)?.status !== 'connected'
    )
      return;
    const sending = this.store.change(() =>
      this.store.platform.transitionOutbound(row, 'sending', {
        attempts: row.attempts + 1,
        error: null,
        nextAttemptAt: null,
      }),
    );
    if (!sending) return;
    let result: SendResult;
    const { signal } = endpoint;
    let removeAbortListener = () => {};
    const interrupted = new Promise<SendResult>((resolve) => {
      const abort = () =>
        resolve({ status: 'unknown', reason: '发送期间平台连接关闭，请在平台核对结果' });
      signal.addEventListener('abort', abort, { once: true });
      removeAbortListener = () => signal.removeEventListener('abort', abort);
    });
    try {
      signal.throwIfAborted();
      if (endpoint.adapter.capabilities.typing && endpoint.connection.indicate) {
        void Promise.resolve()
          .then(() => endpoint.connection.indicate!(job.externalConversationId, 'typing'))
          .catch((error: unknown) =>
            this.log.debug({ reason: endpoint.redact(error) }, '平台输入状态未更新'),
          );
      }
      result = await Promise.race([endpoint.connection.send(job), interrupted]);
    } catch (error) {
      result = { status: 'unknown', reason: endpoint.redact(error) };
    } finally {
      removeAbortListener();
    }
    if (this.closed) return;
    this.finish(sending, job, result, endpoint.redact);
  }

  private finish(
    row: OutboundRecord,
    job: OutboundJob,
    result: SendResult,
    redact: (value: unknown) => string,
  ): void {
    if (result.status === 'sent') {
      const ids = [
        ...new Set(result.externalMessageIds.filter((id) => typeof id === 'string' && id.trim())),
      ];
      if (ids.length) {
        try {
          this.store.change(() => {
            const updated = this.store.platform.transitionOutbound(row, 'sent', {
              externalMessageIds: ids,
            });
            if (!updated) return;
            for (const externalMessageId of ids)
              this.store.platform.insertReference({
                channelId: row.channelId,
                seq: row.seq,
                externalMessageId,
                dedupeKey: null,
                platformRef: job.platformRef ?? null,
              });
          });
          return;
        } catch (error) {
          this.log.warn(
            { channelId: row.channelId, seq: row.seq, reason: redact(error) },
            '平台发送引用保存失败',
          );
        }
      }
      result = { status: 'unknown', reason: '平台未返回可用的消息引用，请在平台核对' };
    }
    const error = redact(result.reason);
    if (result.status === 'failed' && result.retryable && row.attempts < maxAttempts) {
      const delay =
        result.retryAfterMs !== undefined && Number.isFinite(result.retryAfterMs)
          ? Math.min(maxTimerDelay, Math.max(0, result.retryAfterMs))
          : 1000 * 2 ** (row.attempts - 1);
      this.store.change(() =>
        this.store.platform.transitionOutbound(row, 'retrying', {
          error,
          nextAttemptAt: new Date(Date.now() + delay).toISOString(),
        }),
      );
      return;
    }
    this.store.change(() =>
      this.store.platform.transitionOutbound(row, result.status, { error, nextAttemptAt: null }),
    );
  }
}
