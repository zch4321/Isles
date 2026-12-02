import type { Attention } from '@isles/contracts';
import { and, asc, eq, lte, ne, sql } from 'drizzle-orm';
import { HttpError } from '../errors.js';
import { liveChannel } from './delivery-rules.js';
import { Repository, now } from './repository.js';
import { agents, attention, channelMembers, channels } from './schema.js';

export type AttentionNotice =
  | { channelId: string; level: 'mentions'; until: string; unread: number }
  | { channelId: string; level: 'all'; restored: true; expiredAt: string };

const MAX_MUTE_MS = 24 * 60 * 60 * 1000;

function effectiveAttention(
  agentId: string,
  channelId: string,
  row: { until: string | null; updatedBy: Attention['updatedBy'] } | null | undefined,
  at: string,
): Attention {
  const until = row?.until && row.until > at ? row.until : null;
  return {
    agentId,
    channelId,
    level: until ? 'mentions' : 'all',
    until,
    updatedBy: row?.updatedBy ?? 'admin',
  };
}

export class AttentionRepository extends Repository {
  get(agentId: string, channelId: string): Attention {
    const row = this.db
      .select()
      .from(attention)
      .where(and(eq(attention.agentId, agentId), eq(attention.channelId, channelId)))
      .get();
    return effectiveAttention(agentId, channelId, row, now());
  }

  list(): Attention[] {
    const at = now();
    return this.db
      .select({ agentId: agents.id, channelId: channels.id, setting: attention })
      .from(channelMembers)
      .innerJoin(channels, eq(channelMembers.channelId, channels.id))
      .innerJoin(agents, eq(channelMembers.participantId, agents.id))
      .leftJoin(
        attention,
        and(eq(attention.agentId, agents.id), eq(attention.channelId, channels.id)),
      )
      .where(and(ne(agents.lifecycle, 'deleted'), liveChannel()))
      .all()
      .map(({ agentId, channelId, setting }) =>
        effectiveAttention(agentId, channelId, setting, at),
      );
  }

  set(
    agentId: string,
    channelId: string,
    level: Attention['level'],
    until?: string | null,
    updatedBy: Attention['updatedBy'] = 'admin',
  ): Attention {
    return this.store.change(() => {
      const channel = this.store.channels.get(channelId);
      this.store.agents.get(agentId);
      if (
        !this.store.channels.isMember(channelId, agentId) ||
        this.store.channels.deletedAt(channelId)
      )
        throw new HttpError(403, '请选择该 Agent 所在的频道');
      const time = Date.now();
      const expiry = until ? Date.parse(until) : NaN;
      if (level === 'mentions') {
        if (channel.kind !== 'group')
          throw new HttpError(
            400,
            channel.kind === 'self' ? '个人频道始终接收全部消息' : '私聊始终接收全部消息',
          );
        if (!Number.isFinite(expiry) || expiry <= time || expiry - time > MAX_MUTE_MS)
          throw new HttpError(400, '请设置未来 24 小时内的免打扰到期时间');
      }
      const updatedAt = new Date(time).toISOString();
      this.restoreExpired(updatedAt);
      const setting = {
        level,
        until: level === 'mentions' ? new Date(expiry).toISOString() : null,
        updatedBy,
      };
      this.db
        .insert(attention)
        .values({ ...setting, channelId, agentId, updatedAt })
        .onConflictDoUpdate({
          target: [attention.channelId, attention.agentId],
          set: { ...setting, updatedAt },
        })
        .run();
      this.store.event('attention', { agentId, channelId }, setting);
      return { channelId, agentId, ...setting };
    });
  }

  nextExpiry(): string | null {
    return (
      this.db
        .select({ until: attention.until })
        .from(attention)
        .where(eq(attention.level, 'mentions'))
        .orderBy(asc(attention.until))
        .limit(1)
        .get()?.until ?? null
    );
  }

  restoreExpired(at = now()): void {
    if (
      !this.db
        .select({ agentId: attention.agentId })
        .from(attention)
        .where(and(eq(attention.level, 'mentions'), lte(attention.until, at)))
        .get()
    )
      return;
    this.store.change(() => {
      const expired = this.db
        .update(attention)
        .set({ level: 'all', until: null, restoredAt: sql`${attention.until}`, updatedAt: at })
        .where(and(eq(attention.level, 'mentions'), lte(attention.until, at)))
        .returning({ agentId: attention.agentId, channelId: attention.channelId })
        .all();
      for (const scope of expired)
        this.store.event('attention', scope, { level: 'all', until: null, restored: true });
    });
  }

  notices(agentId: string): AttentionNotice[] {
    const at = now();
    const rows = this.db
      .select()
      .from(attention)
      .innerJoin(channels, eq(attention.channelId, channels.id))
      .innerJoin(
        channelMembers,
        and(eq(channelMembers.channelId, channels.id), eq(channelMembers.participantId, agentId)),
      )
      .where(and(eq(attention.agentId, agentId), liveChannel()))
      .orderBy(asc(channels.createdAt), asc(channels.id))
      .all();
    const notices: AttentionNotice[] = [];
    for (const { attention: row } of rows) {
      const { channelId, until } = row;
      const expiredAt = until && until <= at ? until : row.restoredAt;
      if (expiredAt) notices.push({ channelId, level: 'all', restored: true, expiredAt });
      if (until && until > at)
        notices.push({
          channelId,
          level: 'mentions',
          until,
          unread: this.store.deliveries.unreadCount(agentId, channelId),
        });
    }
    return notices;
  }

  acknowledge(agentId: string, notices: AttentionNotice[]): void {
    this.store.change(() => {
      this.restoreExpired();
      for (const notice of notices) {
        if (notice.level === 'mentions') continue;
        this.db
          .update(attention)
          .set({ restoredAt: null })
          .where(
            and(
              eq(attention.agentId, agentId),
              eq(attention.channelId, notice.channelId),
              eq(attention.restoredAt, notice.expiredAt),
            ),
          )
          .run();
      }
    });
  }
}
