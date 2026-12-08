import type { ConfigManager } from '@isles/config';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KimiWebAdapter } from '../../apps/server/src/harness/kimi/web-adapter.js';
import {
  KimiWebError,
  type KimiWebClientFactory,
} from '../../apps/server/src/harness/kimi/web-client.js';
import { KimiWebEnvironment } from '../../apps/server/src/harness/kimi/web-environment.js';
import type { AgentWorkspace } from '../../apps/server/src/runtime/workspace.js';
import type { Store } from '../../apps/server/src/storage/store.js';
import { parseMessageText, testCatalog } from '../../apps/server/test/helpers.js';

interface BrowserPrompt {
  prompt_id: string;
  status: 'running' | 'queued';
  content: { type: 'text'; text: string }[];
  steer?: boolean;
}
interface BrowserTurn {
  turn_id: string;
  agent_id: string;
  status: 'running' | 'ended';
  outcome?: string;
  continuation?: string;
  started_at: string;
  items: Record<string, unknown>[];
}
interface BrowserSession {
  id: string;
  workspace_id: string;
  workspace_root: string;
  counter: number;
  active: (BrowserPrompt & { turn_id: string }) | null;
  queued: BrowserPrompt[];
  turns: BrowserTurn[];
  interactions: Record<string, unknown>[];
}

const CHILD = 'agent-browser';
const omit = (value: object, ...keys: string[]) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const OPTIONS = ['代码', '文档', '测试'];

/** Browser-only KAP simulation of Kimi Code. REST, SSE, database and Isles MCP remain real. */
export function kimiBrowserAdapter(
  workspace: AgentWorkspace,
  config: ConfigManager,
  store: () => Store,
) {
  const persisted = new Map<string, BrowserSession>();
  const factory: KimiWebClientFactory = (_command, cwd, env, handlers) => {
    let closed = false;
    let session: BrowserSession | undefined;
    let mcp: { url: string };
    const agents = new Set<string>();
    const timers = new Set<NodeJS.Timeout>();
    const now = () => new Date().toISOString();
    const emit = (frame: Record<string, unknown>) => {
      const current = session!;
      const value = { session_id: current.id, agent_id: 'main', event_created_at: now(), ...frame };
      if (!closed && agents.has(value.agent_id)) handlers.event(value);
    };
    const schedule = (work: () => Promise<void> | void, delay: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!closed)
          void Promise.resolve(work()).catch((error: unknown) => handlers.exit(error as Error));
      }, delay);
      timers.add(timer);
    };
    const turn = (agentId: string) => {
      const value: BrowserTurn = {
        turn_id: `t_${++session!.counter}`,
        agent_id: agentId,
        status: 'running',
        started_at: now(),
        items: [],
      };
      session!.turns.push(value);
      return value;
    };
    const item = (target: BrowserTurn, value: Record<string, unknown>, ended = true) => {
      const index = target.items.findIndex((entry) => entry.item_id === value.item_id);
      if (index >= 0) target.items[index] = value;
      else target.items.push(value);
      emit({
        type: ended ? 'item.ended' : 'item.started',
        agent_id: target.agent_id,
        turn_id: target.turn_id,
        item: value,
      });
    };
    const publicTurn = (target: BrowserTurn) => omit(target, 'items', 'agent_id');
    const end = (target: BrowserTurn, outcome: string, continuation = 'none') => {
      Object.assign(target, { status: 'ended', outcome, continuation });
      emit({ type: 'turn.ended', agent_id: target.agent_id, turn: publicTurn(target) });
    };
    const begin = (prompt: BrowserPrompt) => {
      const current = turn('main');
      session!.active = { ...prompt, status: 'running', turn_id: current.turn_id };
      emit({ type: 'turn.started', turn: publicTurn(current) });
      item(current, {
        type: 'user_message',
        item_id: prompt.prompt_id,
        status: 'ended',
        prompt_ids: [prompt.prompt_id],
        placement: 'opener',
        text: prompt.content.map((part) => part.text).join(''),
      });
      return current;
    };
    const active = () => session!.turns.find((entry) => entry.turn_id === session!.active?.turn_id);
    const finish = (outcome = 'completed') => {
      const current = active();
      if (!current) return;
      session!.active = null;
      const next = session!.queued.shift();
      end(current, outcome, next ? 'turn' : 'none');
      emit({ type: 'context', context_tokens: 1000, max_context_tokens: 262144 });
      if (next) {
        begin(next);
        const text = next.content.map((part) => part.text).join('');
        schedule(() => (next.steer ? complete(text) : output(text)), 250);
      }
    };
    const reply = async (text: string, answer?: string) => {
      const database = store();
      const agentId = new URL(mcp.url).pathname.split('/').at(-1)!;
      const envelope = parseMessageText(text, database.agents.get(agentId).channelId, agentId, {
        agents: database.agents.list(true),
        channels: database.channels.list(),
      });
      for (const channel of envelope.channels) {
        const latest = channel.messages.filter((message) => message.sender.type === 'admin').at(-1);
        if (!latest || closed) continue;
        const response = await fetch(mcp.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.ISLES_KIMI_MCP_TOKEN}`,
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
                body: answer ?? `Kimi MCP 回复：${latest.body}`,
                replyTo: latest.seq,
                clientId: `kimi-${randomUUID()}`,
              },
            },
          }),
        });
        const rpc = (await response.json()) as { result?: { isError?: boolean } };
        if (!response.ok || !rpc.result || rpc.result.isError)
          throw new Error('Browser Kimi MCP failed');
      }
    };
    const complete = async (text: string, answer?: string) => {
      await reply(text, answer);
      const current = active();
      if (closed || !current) return;
      item(current, {
        type: 'assistant_message',
        item_id: `${randomUUID()}:0`,
        status: 'ended',
        outcome: 'completed',
        text: 'Kimi 原生执行详情',
      });
      finish();
    };
    const ask = (text: string, child: boolean) => {
      const interaction = {
        agent_id: child ? CHILD : 'main',
        interaction_id: `question_${randomUUID()}`,
        status: 'pending',
        tool_call_id: child ? 'child-ask' : 'main-ask',
        kind: 'question',
        text,
        request: {
          questions: [
            {
              id: 'scope',
              header: '执行范围',
              question: '选择需要处理的内容',
              multi_select: true,
              allow_other: false,
              options: OPTIONS.map((label, index) => ({ id: String(index), label })),
            },
          ],
        },
      };
      session!.interactions.push(interaction);
      emit({ type: 'interaction', ...omit(interaction, 'text') });
    };
    const spawn = (text: string) => {
      const parent = active()!;
      const tool = {
        type: 'tool_call',
        item_id: 'call_agent',
        status: 'running',
        created_at: now(),
        name: 'Agent',
        stage: 'executing',
        input: { description: '检查页面并询问执行范围', prompt: text },
        agent_refs: [{ agent_id: CHILD, role: 'child' }],
        fields: { task: { kind: 'agent', subagentType: '页面助手', model: 'test-kimi-model' } },
      };
      item(parent, tool, false);
      const child = turn(CHILD);
      child.items.push(
        {
          type: 'reasoning',
          item_id: 'child-think',
          status: 'ended',
          outcome: 'completed',
          text: '正在检查页面结构',
        },
        {
          type: 'tool_call',
          item_id: 'child-read',
          status: 'running',
          name: 'Read',
          input: { path: 'index.html' },
        },
      );
      ask(text, true);
    };
    const output = async (text: string) => {
      if (text.includes('保持执行以验证 Kimi steer')) return;
      if (text.includes('Kimi 子代理提问')) spawn(text);
      else if (text.includes('Kimi 多选提问')) ask(text, false);
      else await complete(text);
    };
    const snapshot = (agentId: string) => {
      const base = { agent_id: agentId };
      emit({ ...base, type: 'agent', status: 'idle', model: 'test-kimi-model' });
      emit({ ...base, type: 'context', context_tokens: 1000, max_context_tokens: 262144 });
      emit({
        ...base,
        type: 'turns',
        turns: session!.turns
          .filter((entry) => entry.agent_id === agentId)
          .map((entry) => omit(entry, 'agent_id')),
        has_more: false,
      });
      for (const interaction of session!.interactions)
        if (interaction.agent_id === agentId && interaction.status === 'pending') {
          emit({ type: 'interaction', ...omit(interaction, 'text') });
        }
    };
    return {
      start: async () => {
        const content = JSON.parse(await readFile(join(cwd, '.kimi-code', 'mcp.json'), 'utf8')) as {
          mcpServers: { isles: { url: string } };
        };
        mcp = content.mcpServers.isles;
      },
      subscribe: async (id, agentIds = ['main']) => {
        session = persisted.get(id);
        if (!session) throw new KimiWebError(40401, 'Unknown session', null, 200);
        const added = agentIds.filter((agentId) => !agents.has(agentId));
        for (const agentId of added) agents.add(agentId);
        queueMicrotask(() => {
          for (const agentId of added) snapshot(agentId);
        });
      },
      request: async (method, path, body) => {
        const value = body as Record<string, unknown> | undefined;
        const root = path.split('?')[0]!;
        const directories = () => {
          const dirs = value?.additional_dirs as string[] | undefined;
          if (!dirs?.includes(workspace.sharedDir))
            throw new Error('Browser Kimi shared directory configuration is invalid');
          return dirs;
        };
        if (root === '/api/v1/workspaces' && method === 'POST')
          return { id: `wm-${cwd}`, root: cwd, additional_dirs: directories() };
        if (root.startsWith('/api/v1/workspaces/') && root.endsWith('/trust'))
          return { trusted: true };
        if (root.startsWith('/api/v1/workspaces/') && method === 'PATCH')
          return { id: `wm-${cwd}`, root: cwd, additional_dirs: directories() };
        if (root === '/api/v1/models')
          return { items: [{ model: 'test-kimi-model', max_context_size: 262144 }] };
        if (root === '/api/v1/sessions' && method === 'POST') {
          session = {
            id: `session_${randomUUID()}`,
            workspace_id: `wm-${cwd}`,
            workspace_root: cwd,
            counter: 0,
            active: null,
            queued: [],
            turns: [],
            interactions: [],
          };
          persisted.set(session.id, session);
          return { id: session.id, workspace_id: session.workspace_id, workspace_root: cwd };
        }
        const match = root.match(/^\/api\/v1\/sessions\/([^/:]+)(.*)$/);
        if (!match) throw new KimiWebError(40401, 'Unknown route', null, 200);
        session = persisted.get(decodeURIComponent(match[1]!));
        if (!session) throw new KimiWebError(40401, 'Unknown session', null, 200);
        const tail = match[2]!;
        if (!tail)
          return {
            id: session.id,
            workspace_id: session.workspace_id,
            workspace_root: session.workspace_root,
            activity: session.active ? 'turn' : 'idle',
          };
        if (tail === '/profile') return {};
        if (tail === ':cancel') {
          const running = Boolean(session.active);
          finish('interrupted');
          return { cancelled: running };
        }
        if (tail === '/prompts' && method === 'GET')
          return { active: null, queued: session.queued };
        if ((tail === '/prompts' || tail === '/steer') && method === 'POST') {
          const prompt: BrowserPrompt = {
            prompt_id: value!.prompt_id as string,
            status: 'queued',
            content: value!.content as BrowserPrompt['content'],
          };
          const text = prompt.content.map((part) => part.text).join('');
          if (tail === '/steer' && session.active) {
            // A steer during a model request ends it and opens a continuation turn.
            session.queued.unshift({ ...prompt, steer: true });
            schedule(() => finish(), 100);
            return { ...prompt, status: 'running' };
          }
          if (session.active) {
            session.queued.push(prompt);
            return prompt;
          }
          begin(prompt);
          schedule(() => output(text), text.includes('保持执行以验证 Kimi 排队') ? 1500 : 250);
          return { ...prompt, status: 'running' };
        }
        const abort = tail.match(/^\/prompts\/([^/]+):abort$/);
        if (abort) {
          const id = decodeURIComponent(abort[1]!);
          if (!session.queued.some((entry) => entry.prompt_id === id))
            throw new KimiWebError(40402, 'Prompt not found', null, 200);
          session.queued = session.queued.filter((entry) => entry.prompt_id !== id);
          return { aborted: true };
        }
        const turns = tail.match(/^\/agents\/([^/]+)\/turns$/);
        if (turns)
          return {
            turns: session.turns
              .filter((entry) => entry.agent_id === turns[1])
              .map((entry) => omit(entry, 'agent_id')),
            has_more: false,
          };
        const answer = tail.match(/^\/interactions\/([^/]+)$/);
        if (answer) {
          const interaction = session.interactions.find(
            (entry) => entry.interaction_id === answer[1] && entry.status === 'pending',
          );
          if (!interaction) throw new KimiWebError(40902, 'Interaction already ended', null, 200);
          interaction.status = 'ended';
          const child = interaction.agent_id === CHILD;
          const { text, ...frame } = interaction as typeof interaction & { text: string };
          if (value!.dismissed) {
            emit({ type: 'interaction', ...frame, outcome: 'dismissed' });
            finish('interrupted');
            return { outcome: 'dismissed' };
          }
          emit({ type: 'interaction', ...frame, outcome: 'answered' });
          const selected = (value!.answers as { scope: { option_ids: string[] } }).scope.option_ids;
          const labels = selected.map((id) => OPTIONS[Number(id)]).join('、');
          if (child) {
            const childTurn = session.turns.find((entry) => entry.agent_id === CHILD)!;
            item(childTurn, {
              type: 'tool_call',
              item_id: 'child-read',
              status: 'ended',
              outcome: 'completed',
              name: 'Read',
              input: { path: 'index.html' },
              output: '页面检查完成',
            });
            end(childTurn, 'completed');
            const parent = active()!;
            item(parent, {
              type: 'tool_call',
              item_id: 'call_agent',
              status: 'ended',
              outcome: 'completed',
              name: 'Agent',
              input: { description: '检查页面并询问执行范围' },
              agent_refs: [{ agent_id: CHILD, role: 'child' }],
              output: '页面检查完成',
            });
          }
          schedule(() => complete(text, `Kimi ${child ? '子代理' : '多选'}回答：${labels}`), 100);
          return { outcome: 'answered' };
        }
        throw new KimiWebError(40401, 'Unknown route', null, 200);
      },
      close: async () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        if (session) {
          session.active = null;
          session.queued = [];
        }
      },
    };
  };
  return new KimiWebAdapter(
    new KimiWebEnvironment(config, workspace),
    {
      ...testCatalog,
      status: async () => ({
        available: true,
        authenticated: true,
        version: '2.9.0',
        binaryPath: config.current.cli.kimi.binaryPath,
        error: null,
      }),
      models: async () => [
        {
          id: 'test-kimi-model',
          model: 'test-kimi-model',
          displayName: '测试 Kimi 模型',
          description: 'Browser Kimi web simulation',
          supportedReasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
          isDefault: true,
        },
      ],
    },
    factory,
  );
}
