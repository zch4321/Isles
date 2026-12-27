/**
 * Attention and floor rules for automatic input (docs/multi-platform-design.md, section 5).
 *
 * An Agent wakes for a pending message when its channel is live and unpaused and either the
 * message is a priority message (direct or personal channel, Admin or system sender, mention, or reply to the
 * Agent) or the Agent has not muted the channel. Each channel contributes its latest unread
 * messages plus every priority message; older unread messages fold into a count.
 */
import { MAX_READ_IMAGE_BYTES, messageKey } from '@isles/contracts';
import type { MessageImage, MessageRef } from '@isles/contracts';
import type { SQL } from 'drizzle-orm';
import { and, eq, exists, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Store } from './store.js';
import { ADMIN_ID, attention, channelMembers, channels, messages, SYSTEM_ID } from './schema.js';

export const RECENT_PER_CHANNEL = 10;

type MessageRow = typeof messages.$inferSelect;
type ChannelRow = typeof channels.$inferSelect;

const repliedMessage = alias(messages, 'replied_message');

/** Group deletion is a terminal marker on the channel row. */
export function liveChannel() {
  return isNull(channels.deletedAt);
}

export function recipientMembership(agentId: string) {
  return and(eq(channelMembers.channelId, channels.id), eq(channelMembers.participantId, agentId));
}

export function attentionSetting(agentId: string) {
  return and(eq(attention.channelId, channels.id), eq(attention.agentId, agentId));
}

export function priorityMessage(db: Store['db'], agentId: string) {
  return sql<boolean>`(
      ${channels.kind} in ('direct', 'self')
      or ${messages.senderId} in (${ADMIN_ID}, ${SYSTEM_ID})
      or exists (select 1 from json_each(${messages.mentions}) where value = ${agentId})
      or ${exists(
        db
          .select({ seq: repliedMessage.seq })
          .from(repliedMessage)
          .where(
            and(
              eq(repliedMessage.channelId, messages.channelId),
              eq(repliedMessage.seq, messages.replyTo),
              eq(repliedMessage.senderId, agentId),
            ),
          ),
      )}
    )`;
}

export function automaticEligibility(priority: SQL, at: string) {
  return and(
    eq(channels.paused, false),
    liveChannel(),
    or(
      priority,
      sql`not coalesce(${attention.level} = 'mentions' and ${attention.until} > ${at}, 0)`,
    ),
  );
}

export interface AutomaticCandidate {
  message: MessageRow;
  channel: ChannelRow;
  priority: boolean;
}

/** Choose the messages one input carries: recent and priority unread, within the image budget. */
export function planAutomaticInput(rows: AutomaticCandidate[], images: Map<string, MessageImage>) {
  const byChannel = new Map<string, { channel: ChannelRow; rows: AutomaticCandidate[] }>();
  for (const row of rows) {
    const entry = byChannel.get(row.channel.id) ?? { channel: row.channel, rows: [] };
    entry.rows.push(row);
    byChannel.set(row.channel.id, entry);
  }
  const included: MessageRow[] = [];
  const skipped: MessageRef[] = [];
  const claims: { channel: ChannelRow; refs: MessageRef[]; skipped: number }[] = [];
  let imageBytes = 0;
  let budgetFull = false;
  for (const { channel, rows: unread } of byChannel.values()) {
    const refs: MessageRow[] = [];
    const skippedHere: MessageRef[] = [];
    const cutoff =
      unread.filter(({ message }) => message.senderId !== SYSTEM_ID).length - RECENT_PER_CHANNEL;
    let messageIndex = 0;
    unread.forEach(({ message, priority }) => {
      const recent = messageIndex >= cutoff;
      if (message.senderId !== SYSTEM_ID) messageIndex++;
      // Keep requested messages in the eventual input without overriding muted channels.
      if (priority || recent || message.sourceMeta?.notifyOnIdle) {
        const size = message.imageIds.reduce((total, id) => {
          const image = images.get(id);
          if (!image || image.channelId !== channel.id)
            throw new Error('Invalid image reference ' + id + ' in message ' + messageKey(message));
          return total + image.size;
        }, 0);
        if (!budgetFull && imageBytes + size <= MAX_READ_IMAGE_BYTES) {
          refs.push(message);
          imageBytes += size;
        } else {
          budgetFull = true;
        }
      } else {
        skippedHere.push(message);
      }
    });
    // Fold older unread only when the channel contributes messages to this input.
    if (!refs.length) continue;
    included.push(...refs);
    skipped.push(...skippedHere);
    claims.push({ channel, refs, skipped: skippedHere.length });
  }
  return { included, skipped, claims };
}
