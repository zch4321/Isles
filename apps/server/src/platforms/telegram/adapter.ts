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

const cursorSchema = z.object({ lastUpdateId: updateIdSchema });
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
    let lastUpdateId = -1;
    if (saved !== undefined) {
      const cursor = cursorSchema.safeParse(saved);
      if (!cursor.success) throw new Error('Telegram 轮询状态无效，请重新添加账号');
      lastUpdateId = cursor.data.lastUpdateId;
    }
    context.signal.throwIfAborted();
    const transport = new TelegramTransport(
      this.config,
      tokenFrom(context.credentials),
      this.requestTimeout,
      context.signal,
    );
    const poll = this.poll(context, sink, transport, lastUpdateId);
    return {
      send: (job) => sendTelegram(transport, job),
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
    lastUpdateId: number,
  ) {
    const { signal } = transport;
    let state: 'connected' | 'disconnected' | undefined;
    let lastReason: string | undefined;
    let backoff = this.retryDelay;
    while (!signal.aborted) {
      try {
        const payload = await transport.call(
          'getUpdates',
          {
            offset: lastUpdateId + 1,
            timeout: this.pollTimeout,
            allowed_updates: ['message', 'my_chat_member'],
          },
          this.pollTimeout * 1000 + this.requestTimeout,
        );
        const updates = updatesSchema.safeParse(payload);
        if (!updates.success)
          throw new TelegramTransportError(true, 'Telegram 返回了无效的更新数据');
        if (signal.aborted) break;
        if (state !== 'connected') {
          sink.status('connected');
          state = 'connected';
        }
        let committedUpdateId = lastUpdateId;
        try {
          for (const update of updates.data.sort((a, b) => a.update_id - b.update_id)) {
            if (signal.aborted) break;
            if (update.update_id <= committedUpdateId) continue;
            await processUpdate(update, context.account, transport, sink, this.log);
            committedUpdateId = update.update_id;
          }
        } finally {
          if (committedUpdateId > lastUpdateId) {
            await context.writeState({ lastUpdateId: committedUpdateId });
            lastUpdateId = committedUpdateId;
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
          sink.status('disconnected', reason);
          state = 'disconnected';
          lastReason = reason;
        }
        const retryAfter = error instanceof TelegramApiError ? (error.retryAfterMs ?? 0) : 0;
        await delay(Math.max(backoff, retryAfter), undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }
}
