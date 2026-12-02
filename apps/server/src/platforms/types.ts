import type { Account, ChannelKind, ImageMimeType, PlatformSummary } from '@isles/contracts';
import type { z } from 'zod';

export interface AccountProfile {
  externalId: string;
  displayName: string;
  username?: string | null;
  avatarUrl?: string | null;
}

export interface AccountContext {
  account: Account;
  credentials: unknown;
  signal: AbortSignal;
  /** Returns undefined before the adapter has written any state. */
  readState(): Promise<unknown>;
  writeState(state: unknown): Promise<void>;
}

export interface PlatformAdapter extends PlatformSummary {
  credentialSchema: z.ZodType;
  verify(credentials: unknown): Promise<AccountProfile>;
  connect(account: AccountContext, sink: InboundSink): Promise<PlatformConnection>;
}

export interface PlatformConnection {
  send(job: OutboundJob): Promise<SendResult>;
  indicate?(conversation: string, state: 'typing'): Promise<void>;
  close(): Promise<void>;
}

export interface InboundSink {
  /** Resolve after committing the update. The adapter can then acknowledge it. */
  message(event: InboundMessage): Promise<void>;
  conversation?(event: ConversationUpdate): Promise<void>;
  status(state: 'connected' | 'disconnected', reason?: string): void;
}

export interface ExternalConversation {
  externalId: string;
  kind: ChannelKind;
  name?: string;
}

export interface ExternalSender {
  externalId: string;
  displayName?: string;
  username?: string;
  isBot: boolean;
  isSelf: boolean;
}

export interface ConversationUpdate {
  conversation: ExternalConversation;
  membership?: 'joined' | 'left';
  members?: ExternalSender[];
  /** The conversation now lives under this external ID. */
  migratedTo?: string;
}

export interface InboundMessage {
  dedupeKey: string;
  conversation: ExternalConversation;
  sender: ExternalSender;
  externalMessageId: string;
  parts: (
    | { type: 'text'; text: string }
    | { type: 'image'; fileName?: string; fetch: () => Promise<Buffer> }
  )[];
  replyToExternalId?: string;
  mentions: { externalId?: string; username?: string; isSelf: boolean }[];
  platformRef?: unknown;
}

export interface OutboundMention {
  displayName: string;
  externalId?: string;
  username?: string;
}

export interface OutboundJob {
  /** Link confirmations have no Isles channel or sequence. */
  channelId: string | null;
  seq: number | null;
  accountId: string;
  externalConversationId: string;
  body: string;
  format: 'markdown' | 'text';
  images: { id: string; name: string; mimeType: ImageMimeType; bytes: Buffer }[];
  mentions: OutboundMention[];
  replyToExternalId?: string;
  platformRef?: unknown;
}

export type SendResult =
  | { status: 'sent'; externalMessageIds: string[] }
  | { status: 'failed'; retryable: boolean; reason: string; retryAfterMs?: number }
  | { status: 'unknown'; reason: string };
