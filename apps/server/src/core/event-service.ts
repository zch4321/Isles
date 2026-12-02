import type { EventsConfig } from '@isles/config';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { HttpError, type Redactor } from '../errors.js';
import type { Logger } from '../logging.js';
import { isAdminDirect } from '../storage/channels.js';
import { ADMIN_ID } from '../storage/schema.js';
import type { Actor, EventSourceRecord, Store } from '../storage/store.js';
import { requireSourceTarget } from './source-target.js';

/** Bodies longer than this keep their head in the message and the full text on disk. */
export const MAX_INLINE_BYTES = 16 * 1024;
const TYPE_HEADERS = ['x-github-event', 'x-gitlab-event', 'x-isles-event-type'];
const DEDUPE_HEADERS = ['x-github-delivery', 'x-gitlab-event-uuid', 'idempotency-key'];

export const eventsDisabledMessage =
  '开启事件接收后可以创建事件源，请 Admin 在 config.toml 的 [events] 中设置 listen 与 public_url。';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function headerValue(headers: IncomingHttpHeaders, names: string[]): string | undefined {
  for (const name of names) {
    const raw = headers[name];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Cuts at a character boundary: continuation bytes are never the first byte dropped. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

export interface EventRequest {
  kind: 'json' | 'text';
  body: string;
  headers: IncomingHttpHeaders;
}

export interface EventReceipt {
  channelId: string;
  seq: number;
  duplicate: boolean;
}

/** Event sources turn external HTTP requests into messages from an `event` participant. */
export class EventService {
  constructor(
    private readonly store: Store,
    private readonly redactor: Redactor,
    private readonly log: Logger,
    readonly config: EventsConfig | null,
    private readonly sharedDir: string,
  ) {}

  get enabled() {
    return this.config !== null;
  }

  private requireEnabled(): EventsConfig {
    if (!this.config) throw new HttpError(409, eventsDisabledMessage);
    return this.config;
  }

  private issueToken() {
    const token = randomBytes(32).toString('base64url');
    this.redactor.add(token);
    return token;
  }

  url(sourceId: string, token: string) {
    return `${this.requireEnabled().publicUrl}/hooks/${sourceId}/${token}`;
  }

  create(actor: Actor, input: { name: string; channelId: string }) {
    this.requireEnabled();
    const token = this.issueToken();
    const source = this.store.change(() => {
      if (actor !== ADMIN_ID && !this.store.agents.get(actor).permissions.createEventSources)
        throw new HttpError(403, '该 Agent 没有创建事件源权限');
      requireSourceTarget(this.store, actor, this.store.channels.get(input.channelId), {
        external: '事件源可以发往 Isles 频道',
        member: '只能为自己所在的频道创建事件源',
      });
      return this.store.eventSources.create({
        name: input.name,
        createdBy: actor,
        channelId: input.channelId,
        tokenHash: hash(token),
      });
    });
    return { source, url: this.url(source.id, token) };
  }

  /** Replaces the token; the previous address stops working at once. */
  rotate(id: string) {
    this.requireEnabled();
    const token = this.issueToken();
    this.store.eventSources.get(id);
    this.store.eventSources.rotate(id, hash(token));
    return { source: this.store.eventSources.get(id), url: this.url(id, token) };
  }

  setStatus(id: string, status: 'active' | 'disabled') {
    this.store.change(() => {
      const source = this.store.eventSources.get(id);
      if (status === 'disabled') {
        this.store.eventSources.setStatus(id, 'disabled', 'Admin 已停用');
        return;
      }
      const reason = this.blocked(source);
      if (reason) throw new HttpError(409, `${reason}，请删除后重新创建事件源`);
      this.store.eventSources.setStatus(id, 'active');
    });
    return this.store.eventSources.get(id);
  }

  delete(id: string, actor: Actor = ADMIN_ID) {
    const source = this.store.eventSources.get(id);
    if (actor !== ADMIN_ID && source.createdBy !== actor)
      throw new HttpError(403, '只能删除自己创建的事件源');
    this.store.eventSources.remove(id);
  }

  /** Why requests cannot be delivered anymore, if so. */
  private blocked(source: EventSourceRecord): string | undefined {
    const channel = this.store.channels.get(source.channelId);
    if (channel.deletedAt) return '目标频道已删除';
    if (isAdminDirect(channel) && this.store.agents.get(channel.agentId!).lifecycle === 'deleted')
      return '目标 Agent 已删除';
    if (
      source.createdBy !== ADMIN_ID &&
      !this.store.channels.isMember(channel.id, source.createdBy)
    )
      return '创建者已离开该频道';
    return undefined;
  }

  /** The active source for this token; unknown, disabled and mismatching all look the same. */
  authenticate(sourceId: string, token: string): EventSourceRecord {
    const source = this.store.eventSources.find(sourceId);
    const expected = Buffer.from(source?.tokenHash ?? hash(''), 'hex');
    const actual = Buffer.from(hash(token), 'hex');
    if (!source || !timingSafeEqual(actual, expected) || source.status !== 'active')
      throw new HttpError(404, 'Not Found');
    return source;
  }

  async receive(sourceId: string, token: string, request: EventRequest): Promise<EventReceipt> {
    const source = this.authenticate(sourceId, token);
    const key = this.dedupeKey(request.headers);
    if (key !== undefined) {
      const seen = this.store.eventSources.receipt(source.id, key);
      if (seen) return { ...seen, duplicate: true };
    }
    if (!request.body.trim()) throw new HttpError(400, '请求体为空');
    let text = request.body;
    if (request.kind === 'json') {
      try {
        text = JSON.stringify(JSON.parse(request.body));
      } catch {
        throw new HttpError(400, '请求体不是有效的 JSON');
      }
    }
    const type = headerValue(request.headers, TYPE_HEADERS)?.slice(0, 200);
    const large = Buffer.byteLength(text) > MAX_INLINE_BYTES;
    const payload = large ? await this.savePayload(source.id, request) : undefined;
    try {
      const receipt = this.store.change(() =>
        this.accept(sourceId, text, large, type, payload, key),
      );
      if (receipt === 'gone') throw new HttpError(404, 'Not Found');
      if (receipt.duplicate && payload) await rm(payload, { force: true });
      return receipt;
    } catch (error) {
      if (payload) await rm(payload, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private dedupeKey(headers: IncomingHttpHeaders): string | undefined {
    const value = headerValue(headers, DEDUPE_HEADERS);
    return value && (value.length > 200 ? `sha256:${hash(value)}` : value);
  }

  private accept(
    sourceId: string,
    text: string,
    large: boolean,
    type: string | undefined,
    payload: string | undefined,
    key: string | undefined,
  ): EventReceipt | 'gone' {
    const source = this.store.eventSources.find(sourceId);
    if (!source || source.status !== 'active') return 'gone';
    if (key !== undefined) {
      const seen = this.store.eventSources.receipt(source.id, key);
      if (seen) return { ...seen, duplicate: true };
    }
    const reason = this.blocked(source);
    if (reason) {
      this.store.eventSources.setStatus(source.id, 'disabled', reason);
      return 'gone';
    }
    const message = this.store.messages.insert(
      source.channelId,
      source.participantId,
      {
        body: large ? `${truncateUtf8(text, MAX_INLINE_BYTES)}\n[truncated]` : text,
        clientId: randomUUID(),
        ...((type || payload) && {
          sourceMeta: { ...(type && { type }), ...(payload && { payload }) },
        }),
      },
      this.store.channels.memberIds(source.channelId),
    );
    const address = { channelId: message.channelId, seq: message.seq };
    this.store.eventSources.received(source.id, message.createdAt, address, key);
    return { ...address, duplicate: false };
  }

  private async savePayload(sourceId: string, request: EventRequest): Promise<string> {
    const directory = join(this.sharedDir, '.isles', 'events', sourceId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    const file = join(
      directory,
      `${stamp}-${randomUUID()}.${request.kind === 'json' ? 'json' : 'txt'}`,
    );
    const temporary = `${file}.tmp`;
    try {
      await writeFile(temporary, request.body, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      this.log.error({ err: error, eventSourceId: sourceId }, 'Event payload could not be saved');
      throw new HttpError(500, '事件载荷保存失败');
    }
    return file;
  }
}
