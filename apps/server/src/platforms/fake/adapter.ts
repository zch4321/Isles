import type { IdentityScope, PlatformCapabilities } from '@isles/contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  AccountContext,
  AccountProfile,
  ConversationUpdate,
  InboundMessage,
  InboundSink,
  OutboundJob,
  PlatformAdapter,
  PlatformConnection,
  SendResult,
} from '../types.js';

type SendHandler = (job: OutboundJob) => SendResult | Promise<SendResult>;

export interface FakePlatformOptions {
  id?: string;
  displayName?: string;
  identityScope?: IdentityScope;
  capabilities?: Partial<PlatformCapabilities>;
  profiles?: Record<string, AccountProfile>;
}

/** An in-process adapter for driving platform events and observing real Core sends. */
export class FakePlatformAdapter implements PlatformAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly identityScope: IdentityScope;
  readonly capabilities: PlatformCapabilities;
  readonly credentialSchema = z.object({ token: z.string().trim().min(1) });

  readonly jobs: OutboundJob[] = [];
  readonly sent: OutboundJob[] = [];
  private readonly sinks = new Map<string, InboundSink>();
  private readonly profiles: Map<string, AccountProfile>;
  private readonly nextResults: SendResult[] = [];
  private sendHandler: SendHandler | undefined;
  private nextId = 1;

  constructor(options: FakePlatformOptions = {}) {
    this.id = options.id ?? 'fake';
    this.displayName = options.displayName ?? 'Fake';
    this.identityScope = options.identityScope ?? 'platform';
    this.capabilities = {
      reply: true,
      mentions: true,
      images: true,
      markdown: true,
      typing: false,
      ...options.capabilities,
    };
    this.profiles = new Map(Object.entries(options.profiles ?? {}));
  }

  setProfile(token: string, profile: AccountProfile): void {
    this.profiles.set(token, { ...profile });
  }

  verify(credentials: unknown): Promise<AccountProfile> {
    const { token } = this.credentialSchema.parse(credentials);
    const id = createHash('sha256').update(token).digest('hex').slice(0, 16);
    return Promise.resolve({
      ...(this.profiles.get(token) ?? {
        externalId: `fake-${id}`,
        displayName: `Bot ${id.slice(0, 8)}`,
      }),
    });
  }

  connect({ account, signal }: AccountContext, sink: InboundSink): Promise<PlatformConnection> {
    signal.throwIfAborted();
    this.sinks.set(account.id, sink);
    sink.status('connected');
    return Promise.resolve({
      send: async (job) => {
        if (this.sink(account.id) !== sink) throw new Error('Fake 平台连接已更新');
        this.jobs.push(job);
        const result = await (this.nextResults.shift() ??
          this.sendHandler?.(job) ?? {
            status: 'sent',
            externalMessageIds: [`fake-message-${this.nextId++}`],
          });
        if (result.status === 'sent') this.sent.push(job);
        return result;
      },
      close: () => {
        if (this.sinks.get(account.id) === sink) this.sinks.delete(account.id);
        return Promise.resolve();
      },
    });
  }

  setSendHandler(handler?: SendHandler): void {
    this.sendHandler = handler;
  }

  enqueueResult(result: SendResult): void {
    this.nextResults.push(result);
  }

  connected(accountId: string): boolean {
    return this.sinks.has(accountId);
  }

  private sink(accountId: string): InboundSink {
    const sink = this.sinks.get(accountId);
    if (!sink) throw new Error(`Fake 平台账号未连接：${accountId}`);
    return sink;
  }

  async receive(accountId: string, event: InboundMessage): Promise<void> {
    await this.sink(accountId).message(event);
  }

  async conversation(accountId: string, event: ConversationUpdate): Promise<void> {
    await this.sink(accountId).conversation?.(event);
  }

  setStatus(accountId: string, state: 'connected' | 'disconnected', reason?: string): void {
    this.sink(accountId).status(state, reason);
  }
}
