import type { ConfigManager } from '@isles/config';
import type { HarnessDescriptor } from '@isles/contracts';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Logger } from '../../logging.js';
import { agentRoot, type AgentWorkspace } from '../../runtime/workspace.js';
import type { AgentRecord } from '../../storage/store.js';
import type { AcpHarness } from '../acp/harness.js';
import type { CliExecutable } from '../shared/executable.js';
import { findAntigravityExecutable } from './executable.js';

const mcpCallSchema = z
  .object({ ServerName: z.literal('isles'), ToolName: z.string() })
  .passthrough();

/**
 * Google Antigravity CLI (`agy acp`). Agents share the native login and data directory;
 * each Agent runs its own ACP server with Isles MCP over HTTP.
 */
export class AntigravityEnvironment implements AcpHarness {
  readonly descriptor: HarnessDescriptor = {
    id: 'antigravity',
    displayName: 'Antigravity',
    configuration: 'cli-path',
    capabilities: {
      sessionResume: true,
      interrupt: true,
      steer: true,
      userQuestions: true,
      nativeSubagents: false,
      mcp: true,
      workspaceInstructions: true,
    },
  };
  readonly home: string;
  readonly log: Logger;
  readonly env: Record<string, string> = {};
  // Ordinary Agents use agy's auto review, which asks before every MCP call; Isles MCP calls
  // are approved by the adapter. Full access adds --dangerously-skip-permissions, which
  // approves every native request.
  readonly sessionMode = 'auto';
  readonly defaultSessionMode = 'auto';
  // ask_question forms carry each question in its field title.
  readonly formQuestions = 'title' as const;
  private selected: CliExecutable | undefined;
  private discovery: Promise<CliExecutable> | undefined;
  constructor(
    readonly config: ConfigManager,
    readonly workspace: AgentWorkspace,
    private readonly userHome = homedir(),
  ) {
    this.home = config.current.cli.antigravity.home;
    this.log = workspace.log.child({ harness: 'antigravity' });
  }
  get redactor() {
    return this.workspace.redactor;
  }
  get dataDir() {
    return this.workspace.dataDir;
  }
  get binaryPath() {
    return this.selected?.path ?? null;
  }
  args(agent?: AgentRecord) {
    return [
      'acp',
      // Client-configured HTTP MCP servers require a worker process per session.
      '--process-per-session',
      ...(resolve(this.home) === join(this.userHome, '.gemini') ? [] : ['--gemini-dir', this.home]),
      ...(agent?.dangerFullAccess ? ['--dangerously-skip-permissions'] : []),
    ];
  }
  /** agy describes MCP calls as `{ ServerName, ToolName, Arguments }`. */
  islesToolCall(toolCall: Record<string, unknown>) {
    return mcpCallSchema.safeParse(toolCall.rawInput).success;
  }
  invalidate() {
    this.discovery = undefined;
    this.selected = undefined;
  }
  async executable(refresh = false) {
    if (refresh) this.invalidate();
    this.discovery ??= findAntigravityExecutable({
      binary: this.config.current.cli.antigravity.binaryPath,
    });
    const discovery = this.discovery;
    try {
      const executable = await discovery;
      if (this.discovery === discovery) this.selected = executable;
      return executable;
    } catch (error) {
      if (this.discovery === discovery) this.discovery = undefined;
      throw error;
    }
  }
  /**
   * Native errors and tool output may echo credentials from the shared home. They are
   * read only to scrub them; nothing in the home is copied or written.
   */
  async learnSecrets() {
    this.redactor.add(process.env);
    const files: [string, (text: string) => unknown][] = [
      [join(this.home, 'jetski-standalone-oauth-token'), JSON.parse],
      [join(this.home, 'oauth_creds.json'), JSON.parse],
      [join(this.home, 'settings.json'), JSON.parse],
      [join(this.home, 'config', 'mcp_config.json'), JSON.parse],
      [join(this.home, '.env'), parseDotenv],
    ];
    for (const [path, read] of files) {
      try {
        // agy creates some of these files empty in a new home.
        const text = await readFile(path, 'utf8');
        if (text.trim()) this.redactor.add(read(text));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new Error(`无法读取 Antigravity 配置：${path}`, { cause: error });
      }
    }
  }
  async prepare(agent: AgentRecord) {
    await this.workspace.prepareWorkspace(agent);
    return this.workspace.token(agentRoot(this.dataDir, agent));
  }
}

function parseDotenv(text: string) {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}
