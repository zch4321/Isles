import type { IslesEvent } from '@isles/contracts';
import { asc, gt, sql } from 'drizzle-orm';
import { AgentRepository } from './agents.js';
import { AttentionRepository } from './attention.js';
import { ChannelRepository } from './channels.js';
import type { IslesDatabase } from './database.js';
import { DeliveryRepository } from './deliveries.js';
import { EventsBus } from './events.js';
import { EventSourceRepository } from './event-sources.js';
import { ImageRepository } from './images.js';
import { InputRepository } from './inputs.js';
import { MessageRepository } from './messages.js';
import { PlatformStore } from './platform-store.js';
import { QuestionRepository } from './questions.js';
import { RunRepository } from './runs.js';
import { events } from './schema.js';
import { SteerRepository } from './steers.js';
import { TimerRepository } from './timers.js';
import { ViewRepository } from './views.js';

export { ADMIN_ID, SYSTEM_ID } from './schema.js';
export { mergePermissions, NO_PERMISSIONS } from './agents.js';
export type { AgentRecord, NewAgent } from './agents.js';
export type { AttentionNotice } from './attention.js';
export type { ChannelRecord } from './channels.js';
export type { EventSourceRecord } from './event-sources.js';
export type { NewTimer, TimerRecord } from './timers.js';
export type { ImageRecord } from './images.js';
export type { ClaimedChannel } from './inputs.js';
export type { Actor, MessageInput, Sender, StoredMessage } from './messages.js';
export type { ChatExportSnapshot } from './views.js';

export type EventErrorReporter = (error: unknown, event: IslesEvent) => void;

const reportEventError: EventErrorReporter = (error, event) =>
  process.emitWarning(
    `Isles event listener failed for ${event.type} #${event.id}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );

/** The unit of work: one SQLite connection, its transactions and the event log. */
export class Store {
  readonly events: EventsBus;
  readonly agents = new AgentRepository(this);
  readonly channels = new ChannelRepository(this);
  readonly messages = new MessageRepository(this);
  readonly images = new ImageRepository(this);
  readonly deliveries = new DeliveryRepository(this);
  readonly attention = new AttentionRepository(this);
  readonly inputs = new InputRepository(this);
  readonly runs = new RunRepository(this);
  readonly steers = new SteerRepository(this);
  readonly questions = new QuestionRepository(this);
  readonly timers = new TimerRepository(this);
  readonly eventSources = new EventSourceRepository(this);
  readonly views = new ViewRepository(this);
  readonly platform = new PlatformStore(this);
  private eventQueue: IslesEvent[] = [];
  private publishing = false;
  constructor(
    readonly database: IslesDatabase,
    readonly workspaceDir: string,
    reportError: EventErrorReporter = reportEventError,
  ) {
    this.events = new EventsBus(reportError);
  }
  get db() {
    return this.database.db;
  }

  // Transactions are strictly synchronous; no RPC or model wait belongs here.
  change<T>(fn: () => T): T {
    if (this.database.sqlite.inTransaction) return this.database.sqlite.transaction(fn)();
    const cursor = this.cursor();
    const result = this.database.sqlite.transaction(fn)();
    for (const event of this.eventsAfter(cursor, -1)) this.eventQueue.push(event);
    if (!this.publishing) {
      this.publishing = true;
      try {
        for (const event of this.eventQueue) this.events.publish(event);
      } finally {
        this.eventQueue.length = 0;
        this.publishing = false;
      }
    }
    return result;
  }
  event(
    type: IslesEvent['type'],
    scope: { agentId?: string | null; channelId?: string | null },
    data: IslesEvent['data'],
  ) {
    this.db
      .insert(events)
      .values({
        type,
        agentId: scope.agentId ?? null,
        channelId: scope.channelId ?? null,
        data: JSON.stringify(data),
        createdAt: new Date().toISOString(),
      })
      .run();
  }
  cursor(): number {
    return this.db
      .select({ id: sql<number>`coalesce(max(${events.id}), 0)` })
      .from(events)
      .get()!.id;
  }
  eventsAfter(cursor: number, limit = 500): IslesEvent[] {
    return this.db
      .select()
      .from(events)
      .where(gt(events.id, cursor))
      .orderBy(asc(events.id))
      .limit(limit)
      .all()
      .map((r) => ({ ...r, data: JSON.parse(r.data) as IslesEvent['data'] }));
  }
  subscribe(listener: (event: IslesEvent) => void): () => void {
    return this.events.subscribe(listener);
  }
}
