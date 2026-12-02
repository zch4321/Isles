import { MAX_MESSAGE_IMAGES } from '@isles/contracts';
import { z } from 'zod';
import type { OutboundJob, SendResult } from '../types.js';
import { formatTelegramText, type TelegramText } from './format.js';
import { TelegramApiError, TelegramTransportError, type TelegramTransport } from './transport.js';

const captionLimit = 1024;
const textLimit = 4096;
const messageId = z.int().positive();
const sentMessage = z.object({ message_id: messageId });
const sentAlbum = z.array(sentMessage);
const topicRef = z.object({ messageThreadId: messageId });
type Destination = {
  chat_id: number;
  message_thread_id?: number;
  reply_parameters?: { message_id: number; allow_sending_without_reply: true };
};
type Method = 'sendMessage' | 'sendPhoto' | 'sendMediaGroup';

export function telegramChatId(externalId: string): number {
  const chatId = Number(externalId);
  if (!/^-?[1-9]\d*$/.test(externalId) || !Number.isSafeInteger(chatId))
    throw new Error('Telegram 会话标识无效，请重新打开会话');
  return chatId;
}

function destinationFor(job: OutboundJob): Destination {
  const destination: Destination = { chat_id: telegramChatId(job.externalConversationId) };
  const topic = topicRef.safeParse(job.platformRef);
  if (topic.success) destination.message_thread_id = topic.data.messageThreadId;
  if (job.replyToExternalId && /^[1-9]\d*$/.test(job.replyToExternalId)) {
    const reply = messageId.safeParse(Number(job.replyToExternalId));
    if (reply.success)
      destination.reply_parameters = { message_id: reply.data, allow_sending_without_reply: true };
  }
  return destination;
}

export type MigrationHandler = (from: string, to: string) => Promise<void>;

async function sendRequest(
  transport: TelegramTransport,
  method: Method,
  count: number,
  destination: Destination,
  text: TelegramText | undefined,
  payload: (formatted: Record<string, string>) => object,
  onMigrated?: MigrationHandler,
): Promise<string[]> {
  let html = text?.html;
  const key = method === 'sendMessage' ? 'text' : 'caption';
  let migrated = false;
  for (;;) {
    const formatted = text
      ? { [key]: html ?? text.plain, ...(html !== undefined && { parse_mode: 'HTML' }) }
      : {};
    try {
      const result = await transport.call(method, payload(formatted));
      const messages = sentAlbum.safeParse(method === 'sendMediaGroup' ? result : [result]);
      if (!messages.success || messages.data.length !== count)
        throw new TelegramTransportError(true, 'Telegram 返回了无效的消息标识');
      delete destination.reply_parameters;
      return messages.data.map((message) => String(message.message_id));
    } catch (error) {
      if (!(error instanceof TelegramApiError)) throw error;
      if (
        error.migrateToChatId !== undefined &&
        error.migrateToChatId !== destination.chat_id &&
        !migrated
      ) {
        migrated = true;
        const previous = String(destination.chat_id);
        destination.chat_id = error.migrateToChatId;
        await onMigrated?.(previous, String(error.migrateToChatId));
      } else if (html !== undefined && error.issue === 'formatting') html = undefined;
      else if (destination.reply_parameters && error.issue === 'reply')
        delete destination.reply_parameters;
      else throw error;
    }
  }
}

function mediaPayload(
  destination: Destination,
  images: OutboundJob['images'],
  caption: Record<string, string>,
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(destination))
    form.set(key, typeof value === 'number' ? String(value) : JSON.stringify(value));
  const attach = (field: string, image: OutboundJob['images'][number]) => {
    const file = new Blob([new Uint8Array(image.bytes)], { type: image.mimeType });
    form.set(field, file, image.name);
  };
  if (images.length === 1) {
    attach('photo', images[0]!);
    for (const [key, value] of Object.entries(caption)) form.set(key, value);
  } else {
    const media = images.map((image, index) => {
      const field = `photo${index}`;
      attach(field, image);
      return { type: 'photo', media: `attach://${field}`, ...(index === 0 && caption) };
    });
    form.set('media', JSON.stringify(media));
  }
  return form;
}

export async function sendTelegram(
  transport: TelegramTransport,
  job: OutboundJob,
  onMigrated?: MigrationHandler,
): Promise<SendResult> {
  const externalMessageIds: string[] = [];
  try {
    const destination = destinationFor(job);
    if (job.images.length > MAX_MESSAGE_IMAGES)
      return { status: 'failed', retryable: false, reason: '每条 Telegram 消息最多发送 4 张图片' };
    const text = formatTelegramText(job);
    const caption =
      job.images.length && text.length <= captionLimit ? text.chunks(captionLimit)[0] : undefined;
    if (job.images.length) {
      externalMessageIds.push(
        ...(await sendRequest(
          transport,
          job.images.length === 1 ? 'sendPhoto' : 'sendMediaGroup',
          job.images.length,
          destination,
          caption,
          (formatted) => mediaPayload(destination, job.images, formatted),
          onMigrated,
        )),
      );
    }
    if (!caption) {
      for (const chunk of text.chunks(textLimit)) {
        externalMessageIds.push(
          ...(await sendRequest(
            transport,
            'sendMessage',
            1,
            destination,
            chunk,
            (formatted) => ({
              ...destination,
              ...formatted,
            }),
            onMigrated,
          )),
        );
      }
    }
    return externalMessageIds.length
      ? { status: 'sent', externalMessageIds }
      : { status: 'failed', retryable: false, reason: '请输入 Telegram 消息或添加图片' };
  } catch (error) {
    if (externalMessageIds.length)
      return { status: 'unknown', reason: 'Telegram 已发送部分内容，请在目标会话核对' };
    if (error instanceof TelegramApiError) {
      if (error.code >= 500)
        return { status: 'unknown', reason: 'Telegram 发送结果待核对，请查看目标会话' };
      return {
        status: 'failed',
        retryable: error.code === 429,
        reason: error.message,
        ...(error.code === 429 &&
          error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
      };
    }
    if (error instanceof TelegramTransportError) {
      return error.dispatched
        ? { status: 'unknown', reason: 'Telegram 发送结果待核对，请查看目标会话' }
        : { status: 'failed', retryable: true, reason: error.message };
    }
    return {
      status: 'failed',
      retryable: false,
      reason: 'Telegram 消息准备失败，请检查会话、正文和图片',
    };
  }
}
