import { imageMimeTypeSchema, type Account } from '@isles/contracts';
import { z } from 'zod';
import type { Logger } from '../../logging.js';
import type { ExternalConversation, InboundMessage, InboundSink } from '../types.js';
import type { TelegramTransport } from './transport.js';

const nonempty = z.string().trim().min(1);
export const telegramUser = z.object({
  id: z.int().positive(),
  is_bot: z.boolean().optional().catch(undefined),
  first_name: nonempty.optional().catch(undefined),
  last_name: nonempty.optional().catch(undefined),
  username: nonempty.optional().catch(undefined),
});
type TelegramUser = z.infer<typeof telegramUser>;

const chatSchema = z.object({
  id: z.int(),
  type: z.string(),
  title: nonempty.optional().catch(undefined),
  first_name: nonempty.optional().catch(undefined),
  last_name: nonempty.optional().catch(undefined),
});
type TelegramChat = z.infer<typeof chatSchema>;

const fileSchema = z.object({
  file_id: nonempty,
  file_size: z.int().nonnegative().optional().catch(undefined),
});
const photoSchema = fileSchema.extend({ width: z.int().positive(), height: z.int().positive() });
const documentSchema = fileSchema.extend({
  mime_type: imageMimeTypeSchema,
  file_name: nonempty.optional().catch(undefined),
});
const entitySchema = z.object({
  type: z.enum(['mention', 'text_mention']),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
  user: telegramUser.pick({ id: true }).optional().catch(undefined),
});
const messageSchema = z.object({
  chat: chatSchema,
  message_id: z.int().positive(),
  from: telegramUser.optional().catch(undefined),
  caption: z.string().optional().catch(undefined),
  text: z.string().optional().catch(undefined),
  entities: z.array(z.unknown()).optional().catch(undefined),
  caption_entities: z.array(z.unknown()).optional().catch(undefined),
  photo: z.array(z.unknown()).optional().catch(undefined),
  document: documentSchema.optional().catch(undefined),
  new_chat_title: nonempty.optional().catch(undefined),
  message_thread_id: z.int().positive().optional().catch(undefined),
  is_topic_message: z.boolean().optional().catch(undefined),
  migrate_to_chat_id: z.int().optional().catch(undefined),
  migrate_from_chat_id: z.int().optional().catch(undefined),
  reply_to_message: z
    .object({
      message_id: z.int().positive(),
      forum_topic_created: z.unknown().optional(),
    })
    .optional()
    .catch(undefined),
});
const membershipSchema = z.object({
  chat: chatSchema,
  new_chat_member: z.object({ status: z.string(), is_member: z.boolean().optional() }),
});
export const updateIdSchema = z
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
export const updatesSchema = z.array(
  z.object({
    update_id: updateIdSchema,
    message: z.unknown().optional(),
    my_chat_member: z.unknown().optional(),
  }),
);
type Update = z.infer<typeof updatesSchema>[number];

export function telegramName(user: Pick<TelegramUser, 'first_name' | 'last_name'>) {
  return [user.first_name, user.last_name].filter(Boolean).join(' ');
}

function externalConversation(chat: TelegramChat): ExternalConversation | undefined {
  if (chat.type === 'private') {
    const name = telegramName(chat);
    return { externalId: String(chat.id), kind: 'direct', ...(name && { name }) };
  }
  if (chat.type === 'group' || chat.type === 'supergroup')
    return { externalId: String(chat.id), kind: 'group', ...(chat.title && { name: chat.title }) };
}

function mentions(text: string, entities: unknown[], account: Account): InboundMessage['mentions'] {
  const result: InboundMessage['mentions'] = [];
  for (const value of entities) {
    const entity = entitySchema.safeParse(value);
    if (!entity.success) continue;
    const { type, offset, length, user } = entity.data;
    if (offset + length > text.length) continue;
    if (type === 'text_mention' && user) {
      const externalId = String(user.id);
      result.push({ externalId, isSelf: externalId === account.externalId });
    } else if (type === 'mention') {
      // Bot API offsets and JavaScript string indices both use UTF-16 code units.
      const name = text.slice(offset, offset + length);
      if (!/^@[a-z\d_]+$/i.test(name)) continue;
      const username = name.slice(1);
      result.push({ username, isSelf: username.toLowerCase() === account.username?.toLowerCase() });
    }
  }
  return result;
}

function largestPhoto(values: unknown[]) {
  let largest: z.infer<typeof photoSchema> | undefined;
  for (const value of values) {
    const photo = photoSchema.safeParse(value);
    if (!photo.success) continue;
    const size = photo.data.width * photo.data.height;
    const previousSize = largest ? largest.width * largest.height : 0;
    if (
      size > previousSize ||
      (size === previousSize && (photo.data.file_size ?? 0) > (largest?.file_size ?? 0))
    )
      largest = photo.data;
  }
  return largest;
}

export async function processUpdate(
  update: Update,
  account: Account,
  transport: TelegramTransport,
  sink: InboundSink,
  log: Logger,
): Promise<void> {
  if (update.my_chat_member !== undefined) {
    const member = membershipSchema.safeParse(update.my_chat_member);
    if (!member.success) {
      log.warn({ updateId: update.update_id }, '已跳过格式无效的 Telegram 成员更新');
      return;
    }
    const conversation = externalConversation(member.data.chat);
    if (!conversation) return;
    const { status, is_member: isMember } = member.data.new_chat_member;
    if (
      ['member', 'administrator', 'creator'].includes(status) ||
      (status === 'restricted' && isMember !== false)
    )
      await sink.conversation?.({ conversation, membership: 'joined' });
    else if (status === 'left' || status === 'kicked' || status === 'restricted')
      await sink.conversation?.({ conversation, membership: 'left' });
    return;
  }

  if (update.message === undefined) return;
  const decoded = messageSchema.safeParse(update.message);
  if (!decoded.success) {
    log.warn({ updateId: update.update_id }, '已跳过格式无效的 Telegram 消息');
    return;
  }
  const message = decoded.data;
  const conversation = externalConversation(message.chat);
  if (!conversation) return;
  const migration =
    message.migrate_to_chat_id !== undefined
      ? { from: message.chat.id, to: message.migrate_to_chat_id }
      : message.migrate_from_chat_id !== undefined
        ? { from: message.migrate_from_chat_id, to: message.chat.id }
        : undefined;
  if (migration) {
    await sink.conversation?.({
      conversation: { externalId: String(migration.from), kind: 'group' },
      migratedTo: String(migration.to),
    });
    return;
  }
  if (message.new_chat_title && conversation.kind === 'group') {
    await sink.conversation?.({ conversation: { ...conversation, name: message.new_chat_title } });
    return;
  }
  if (!message.from) return;

  const parts: InboundMessage['parts'] = [];
  const tagged: InboundMessage['mentions'] = [];
  for (const [text, entities] of [
    [message.text, message.entities],
    [message.caption, message.caption_entities],
  ] as const) {
    if (!text) continue;
    parts.push({ type: 'text', text });
    tagged.push(...mentions(text, entities ?? [], account));
  }
  const photo = largestPhoto(message.photo ?? []);
  const image = photo ?? message.document;
  if (image) {
    parts.push({
      type: 'image',
      fileName: photo ? 'photo.jpg' : (message.document?.file_name ?? 'image'),
      fetch: () => transport.download(image.file_id, image.file_size),
    });
  }
  if (!parts.length) return;

  const messageThreadId = message.message_thread_id;
  const reply = message.reply_to_message;
  const topicRoot =
    reply?.forum_topic_created !== undefined && reply.message_id === messageThreadId;
  const externalId = String(message.from.id);
  const displayName = telegramName(message.from);
  const externalMessageId = String(message.message_id);
  await sink.message({
    dedupeKey: `${conversation.externalId}:${externalMessageId}`,
    conversation,
    sender: {
      externalId,
      ...(displayName && { displayName }),
      ...(message.from.username && { username: message.from.username }),
      isBot: message.from.is_bot === true,
      isSelf: externalId === account.externalId,
    },
    externalMessageId,
    parts,
    mentions: tagged,
    ...(reply && !topicRoot && { replyToExternalId: String(reply.message_id) }),
    ...(messageThreadId !== undefined &&
      message.is_topic_message === true && { platformRef: { messageThreadId } }),
  });
}
