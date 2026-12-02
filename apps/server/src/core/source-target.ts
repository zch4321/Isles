import { HttpError } from '../errors.js';
import { isAdminDirect } from '../storage/channels.js';
import { ADMIN_ID } from '../storage/schema.js';
import type { Actor, ChannelRecord, Store } from '../storage/store.js';

/** Timers and event sources write into Isles channels the creator belongs to; Admin may pick any. */
export function requireSourceTarget(
  store: Store,
  actor: Actor,
  channel: ChannelRecord,
  messages: { external: string; member: string },
) {
  if (channel.platform !== 'isles') throw new HttpError(400, messages.external);
  if (channel.deletedAt) throw new HttpError(409, '该频道已删除，请选择其他频道');
  if (isAdminDirect(channel) && store.agents.get(channel.agentId!).lifecycle === 'deleted')
    throw new HttpError(409, '该 Agent 已删除，请选择其他频道');
  if (actor !== ADMIN_ID && !store.channels.isMember(channel.id, actor))
    throw new HttpError(403, messages.member);
}
