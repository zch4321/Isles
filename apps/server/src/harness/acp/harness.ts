import type { HarnessDescriptor } from '@isles/contracts';
import type { Redactor } from '../../errors.js';
import type { CliExecutable } from '../shared/executable.js';
import type { Logger } from '../../logging.js';
import type { AgentRecord } from '../../storage/store.js';
import type { AcpConnection } from './client.js';
import type { AgentWorkspace } from '../../runtime/workspace.js';

/** What one ACP agent adds to the generic adapter: discovery, launch and native checks. */
export interface AcpHarness {
  readonly descriptor: HarnessDescriptor;
  /** The native home shared by every Agent of this harness. */
  readonly home: string;
  readonly redactor: Redactor;
  readonly log: Logger;
  /** Platform data directory; the catalog probe runs in a fixed folder beneath it. */
  readonly dataDir: string;
  readonly workspace: Pick<AgentWorkspace, 'sharedDir'>;
  /** Arguments that start the agent's ACP server on stdio; the catalog passes no Agent. */
  args(agent?: AgentRecord): string[];
  /** Environment layered over the service environment for every native process. */
  readonly env: Record<string, string>;
  /** Native full-access mode; a harness granting full access through `args` may reuse the ordinary mode. */
  readonly sessionMode: string;
  /** Native ordinary mode; omitted uses the mode returned when opening the session. */
  readonly defaultSessionMode?: string;
  readonly binaryPath: string | null;
  executable(refresh?: boolean): Promise<CliExecutable>;
  invalidate(): void;
  learnSecrets(): Promise<void>;
  /** Prepares the Agent workspace and returns the bearer token of its Isles MCP endpoint. */
  prepare(agent: AgentRecord): Promise<string>;
  /**
   * Reports native login without starting a model turn. When omitted, the catalog reads
   * login from its session request: ACP `auth_required` (-32000) means not logged in.
   */
  authenticated?(client: AcpConnection): Promise<boolean>;
  /**
   * Whether a native permission request calls this Agent's Isles MCP server (named `isles`).
   * Isles MCP checks the Agent's own identity and permissions, so these requests are approved
   * once each without asking the user.
   */
  islesToolCall?(toolCall: Record<string, unknown>): boolean;
  /** Where form elicitations carry each question: the form message (default) or field titles. */
  readonly formQuestions?: 'message' | 'title';
}
