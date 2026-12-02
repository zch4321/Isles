import type { TelegramConfig } from '@isles/config';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { silentLogger, type Logger } from '../../logging.js';
import type {
  AccountContext,
  AccountProfile,
  InboundSink,
  PlatformAdapter,
  PlatformConnection,
} from '../types.js';
import {
  processUpdate,
  telegramName,
  telegramUser,
  updateIdSchema,
  updatesSchema,
} from './inbound.js';
import { sendTelegram, telegramChatId } from './outbound.js';
import { TelegramApiError, TelegramTransport, TelegramTransportError } from './transport.js';

const staleCursorMs = 6 * 24 * 60 * 60 * 1000;
const maxUpdateFailures = 5;
const cursorSchema = z.object({
  lastUpdateId: updateIdSchema,
  receivedAt: z.int().nonnegative(),
});
type Cursor = z.infer<typeof cursorSchema>;
const credentialsSchema = z.object({
  botToken: z
    .string()
    .trim()
    .regex(/^\d+:[\w-]+$/, '请输入 BotFather 提供的 Bot Token'),
});

interface TelegramAdapterOptions {
  pollTimeoutSeconds?: number;
  retryDelayMs?: number;
  requestTimeoutMs?: number;
  log?: Logger;
}

function tokenFrom(credentials: unknown): string {
  const parsed = credentialsSchema.safeParse(credentials);
  if (!parsed.success) throw new Error('请输入 BotFather 提供的 Bot Token');
  return parsed.data.botToken;
}

export class TelegramPlatformAdapter implements PlatformAdapter {
  readonly id = 'telegram';
  readonly displayName = 'Telegram';
  readonly identityScope = 'platform';
  readonly capabilities = {
    reply: true,
    mentions: true,
    images: true,
    markdown: true,
    typing: true,
  };
  readonly setupHint =
    '在群聊中接收全部消息，请在 @BotFather 关闭 Group Privacy 或将 Bot 设为群管理员。';
  readonly credentialSchema = credentialsSchema;
  private readonly pollTimeout: number;
  private readonly retryDelay: number;
  private readonly requestTimeout: number;
  private readonly log: Logger;

  constructor(
    private readonly config: TelegramConfig,
    options: TelegramAdapterOptions = {},
  ) {
    this.pollTimeout = options.pollTimeoutSeconds ?? 30;
    this.retryDelay = options.retryDelayMs ?? 1000;
    this.requestTimeout = options.requestTimeoutMs ?? 15_000;
    this.log = options.log ?? silentLogger;
  }

  async verify(credentials: unknown): Promise<AccountProfile> {
    const transport = new TelegramTransport(
      this.config,
      tokenFrom(credentials),
      this.requestTimeout,
    );
    try {
      const response = telegramUser.safeParse(await transport.call('getMe'));
      if (!response.success || response.data.is_bot !== true)
        throw new Error('请使用 Telegram Bot 的凭据');
      const user = response.data;
      return {
        externalId: String(user.id),
        displayName: telegramName(user) || user.username || String(user.id),
        username: user.username ?? null,
      };
    } finally {
      transport.close();
    }
  }

  async connect(context: AccountContext, sink: InboundSink): Promise<PlatformConnection> {
    const saved = await context.readState();
    let cursor: Cursor | undefined;
    if (saved !== undefined) {
      const parsed = cursorSchema.safeParse(saved);
      if (!parsed.success) throw new Error('Telegram 轮询状态无效，请重新添加账号');
      cursor = parsed.data;
    }
    context.signal.throwIfAborted();
    const transport = new TelegramTransport(
      this.config,
      tokenFrom(context.credentials),
      this.requestTimeout,
      context.signal,
    );
    const poll = this.poll(context, sink, transport, cursor);
    return {
      send: (job) =>
        sendTelegram(transport, job, async (from, to) => {
          try {
            await sink.conversation?.({
              conversation: { externalId: from, kind: 'group' },
              migratedTo: to,
            });
          } catch {
            this.log.warn('Telegram 群升级后的频道更新失败，将在下次收到该群消息时同步');
          }
        }),
      indicate: async (conversation, state) => {
        await transport.call('sendChatAction', {
          chat_id: telegramChatId(conversation),
          action: state,
        });
      },
      close: async () => {
        transport.close();
        await poll;
      },
    };
  }

  private async poll(
    context: AccountContext,
    sink: InboundSink,
    transport: TelegramTransport,
    initial: Cursor | undefined,
  ) {
    const { signal } = transport;
    let cursor = initial;
    let state: 'connected' | 'disconnected' | undefined;
    let lastReason: string | undefined;
    let backoff = this.retryDelay;
    let webhookCleared = false;
    let conflictRetried = false;
    const failures = new Map<number, number>();
    const report = (status: 'connected' | 'disconnected', reason?: string) => {
      try {
        sink.status(status, reason);
      } catch {
        this.log.warn('Telegram 连接状态更新失败');
      }
    };
    while (!signal.aborted) {
      try {
        if (!webhookCleared) {
          await transport.call('deleteWebhook');
          webhookCleared = true;
        }
        // Telegram restarts update IDs at random after a week without updates.
        const stale = cursor !== undefined && Date.now() - cursor.receivedAt > staleCursorMs;
        const payload = await transport.call(
          'getUpdates',
          {
            ...(cursor && !stale && { offset: cursor.lastUpdateId + 1 }),
            ...(!cursor && { offset: 0 }),
            timeout: this.pollTimeout,
            allowed_updates: ['message', 'my_chat_member'],
          },
          this.pollTimeout * 1000 + this.requestTimeout,
        );
        const updates = updatesSchema.safeParse(payload);
        if (!updates.success)
          throw new TelegramTransportError(true, 'Telegram 返回了无效的更新数据');
        if (signal.aborted) break;
        conflictRetried = false;
        if (state !== 'connected') {
          report('connected');
          state = 'connected';
        }
        let committed: number | undefined;
        try {
          for (const update of updates.data.sort((a, b) => a.update_id - b.update_id)) {
            if (signal.aborted) break;
            if (!stale && cursor && update.update_id <= cursor.lastUpdateId) continue;
            try {
              await processUpdate(update, context.account, transport, sink, this.log);
              failures.delete(update.update_id);
            } catch (error) {
              const count = (failures.get(update.update_id) ?? 0) + 1;
              if (signal.aborted || count < maxUpdateFailures) {
                failures.set(update.update_id, count);
                throw error;
              }
              failures.delete(update.update_id);
              this.log.error(
                { updateId: update.update_id, attempts: count },
                'Telegram 更新连续处理失败，已跳过',
              );
            }
            committed = update.update_id;
          }
        } finally {
          if (committed !== undefined) {
            const next = { lastUpdateId: committed, receivedAt: Date.now() };
            await context.writeState(next);
            cursor = next;
          }
        }
        backoff = this.retryDelay;
      } catch (error) {
        if (signal.aborted) break;
        const reason =
          error instanceof TelegramApiError || error instanceof TelegramTransportError
            ? error.message
            : 'Telegram 更新保存失败，正在重试';
        if (state !== 'disconnected' || reason !== lastReason) {
          report('disconnected', reason);
          state = 'disconnected';
          lastReason = reason;
        }
        if (error instanceof TelegramApiError && error.code === 409 && !conflictRetried) {
          conflictRetried = true;
          webhookCleared = false;
        }
        const retryAfter = error instanceof TelegramApiError ? (error.retryAfterMs ?? 0) : 0;
        await delay(Math.max(backoff, retryAfter), undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }
}
