import type { ConfigManager } from '@isles/config';
import { randomUUID } from 'node:crypto';
import { AcpAdapter } from '../../apps/server/src/harness/acp/adapter.js';
import type { AcpConnection, AcpHandlers } from '../../apps/server/src/harness/acp/client.js';
import type { AcpRequestId } from '../../apps/server/src/harness/acp/protocol.js';
import { AntigravityEnvironment } from '../../apps/server/src/harness/antigravity/environment.js';
import type { AgentWorkspace } from '../../apps/server/src/runtime/workspace.js';
import type { Store } from '../../apps/server/src/storage/store.js';
import { parseMessageText } from '../../apps/server/test/helpers.js';

interface McpServer {
  url: string;
  headers: { name: string; value: string }[];
}
interface Prompt {
  sessionId: string;
  text: string;
  resolve(value: unknown): void;
  holding: boolean;
}
const modes = ['default', 'accept-edits', 'auto', 'plan'];
const models = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
];

/** Browser-only agy ACP simulation; REST, SSE, MCP and storage run normally. */
export function antigravityBrowserAdapter(
  workspace: AgentWorkspace,
  config: ConfigManager,
  store: () => Store,
) {
  // Native sessions survive process restarts, as agy keeps them in its data directory.
  const sessions = new Map<string, McpServer>();
  return new AcpAdapter(
    new AntigravityEnvironment(config, workspace),
    undefined,
    (_command, _args, _cwd, handlers) => new BrowserAgy(handlers, sessions, store),
  );
}

class BrowserAgy implements AcpConnection {
  private closed = false;
  private active: Prompt | undefined;
  private nextId = 0;
  private readonly pending = new Map<AcpRequestId, (result: unknown) => void>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly settings = new Map<string, { model: string; mode: string; thinking: string }>();
  constructor(
    private handlers: AcpHandlers,
    private sessions: Map<string, McpServer>,
    private store: () => Store,
  ) {}
  async request(method: string, params: unknown) {
    const body = params as Record<string, unknown>;
    if (method === 'initialize')
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, additionalDirectories: {} },
          mcpCapabilities: { http: true },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
      };
    if (method === 'session/new') {
      const id = randomUUID();
      this.sessions.set(id, (body.mcpServers as McpServer[])[0] ?? { url: '', headers: [] });
      return { sessionId: id, ...this.open(id) };
    }
    if (method === 'session/resume') {
      const id = body.sessionId as string;
      if (!this.sessions.has(id))
        throw new Error(`Failed to read session ${id}; retry, or load it with session/load`);
      this.sessions.set(id, (body.mcpServers as McpServer[])[0]!);
      return this.open(id);
    }
    if (method === 'session/close') return {};
    if (method === 'session/set_config_option') {
      const state = this.settings.get(body.sessionId as string)!;
      const key =
        body.configId === 'thought_level' ? 'thinking' : (body.configId as 'model' | 'mode');
      state[key] = body.value as string;
      return { configOptions: this.options(state) };
    }
    if (method === 'session/prompt') return this.prompt(body);
    throw new Error(`Browser agy does not handle ${method}`);
  }
  notify(method: string, params: unknown) {
    if (method !== 'session/cancel' || !this.active) return;
    const active = this.active;
    this.active = undefined;
    this.update(active.sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'browser-hold',
      status: 'failed',
    });
    active.resolve({ stopReason: 'cancelled' });
    void params;
  }
  respond(id: AcpRequestId, result: unknown) {
    const resolve = this.pending.get(id);
    this.pending.delete(id);
    resolve?.(result);
  }
  reject(id: AcpRequestId) {
    this.pending.delete(id);
  }
  async close() {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
  private open(id: string) {
    const state = { model: 'gemini-4-neon', mode: 'default', thinking: 'high' };
    this.settings.set(id, state);
    return {
      modes: { currentModeId: state.mode, availableModes: modes.map((id) => ({ id, name: id })) },
      configOptions: this.options(state),
    };
  }
  private options(state: { model: string; mode: string; thinking: string }) {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: state.model,
        options: models,
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: state.mode,
        options: modes.map((value) => ({ value, name: value })),
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: state.thinking,
        options: ['low', 'medium', 'high'].map((value) => ({ value, name: value })),
      },
    ];
  }
  private update(sessionId: string, update: Record<string, unknown>) {
    if (!this.closed) this.handlers.notification('session/update', { sessionId, update });
  }
  private later(work: () => void, delay = 200) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) work();
    }, delay);
    this.timers.add(timer);
  }
  /** A prompt during a running turn ends that prompt and continues the work as its own turn. */
  private prompt(body: Record<string, unknown>) {
    const sessionId = body.sessionId as string;
    const text = (body.prompt as { type: string; text?: string }[])
      .map((block) => block.text ?? '')
      .join('\n');
    return new Promise((resolve) => {
      const previous = this.active;
      const prompt: Prompt = { sessionId, text, resolve, holding: false };
      this.active = prompt;
      if (previous) {
        previous.resolve({ stopReason: 'end_turn' });
        this.update(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'browser-hold',
          status: 'completed',
          rawOutput: { output: '', exit_code: 0 },
        });
      }
      this.update(sessionId, { sessionUpdate: 'usage_update', used: 4096, size: 1048576 });
      if (text.includes('保持执行以验证 Antigravity steer')) {
        prompt.holding = true;
        this.update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'browser-hold',
          kind: 'execute',
          title: 'sleep 60',
          status: 'in_progress',
          rawInput: { CommandLine: 'sleep 60' },
        });
        return;
      }
      if (text.includes('Antigravity 提问')) {
        this.later(() => {
          const id = `agy-${++this.nextId}`;
          this.pending.set(id, (result) => {
            const content = (result as { content?: Record<string, string> }).content ?? {};
            const answer =
              content.q1_other || ({ '1': 'Alpha', '2': 'Beta' }[content.q1 ?? ''] ?? '');
            void this.reply(prompt, text, `Antigravity 回答：${answer}`);
          });
          this.handlers.request(id, 'elicitation/create', {
            sessionId,
            toolCallId: 'browser-ask',
            mode: 'form',
            message: 'The agent has a question.',
            requestedSchema: {
              type: 'object',
              properties: {
                q1: {
                  type: 'string',
                  title: '选择发布渠道',
                  oneOf: [
                    { const: '1', title: 'Alpha' },
                    { const: '2', title: 'Beta' },
                  ],
                },
                q1_other: {
                  type: 'string',
                  title: 'Other',
                  description: 'Optional free-form answer to: 选择发布渠道',
                },
              },
            },
          });
        });
        return;
      }
      this.later(() => void this.reply(prompt, text));
    });
  }
  private async reply(prompt: Prompt, text: string, answer?: string) {
    const server = this.sessions.get(prompt.sessionId)!;
    const database = this.store();
    const agentId = new URL(server.url).pathname.split('/').at(-1)!;
    const envelope = parseMessageText(text, database.agents.get(agentId).channelId, agentId, {
      agents: database.agents.list(true),
      channels: database.channels.list(),
    });
    for (const channel of envelope.channels) {
      const message = channel.messages.filter((entry) => entry.sender.type === 'admin').at(-1);
      if (!message || this.closed) continue;
      const response = await fetch(server.url, {
        method: 'POST',
        headers: {
          Authorization: server.headers.find((header) => header.name === 'Authorization')!.value,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'send_message',
            arguments: {
              channelId: channel.channel_id,
              body: answer ?? `Antigravity MCP 回复：${message.body}`,
              replyTo: message.seq,
              clientId: `agy-${randomUUID()}`,
            },
          },
        }),
      });
      const rpc = (await response.json()) as { result?: { isError?: boolean } };
      if (!response.ok || !rpc.result || rpc.result.isError)
        throw new Error('Browser Antigravity MCP failed');
    }
    if (this.closed || this.active !== prompt) return;
    this.update(prompt.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Antigravity 原生执行详情' },
    });
    this.active = undefined;
    prompt.resolve({ stopReason: 'end_turn' });
  }
}
