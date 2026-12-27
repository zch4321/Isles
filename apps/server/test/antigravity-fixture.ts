import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A real stdio process replaying the Antigravity CLI 1.6.4 ACP shapes captured in native probes. */
export async function antigravityFixture(root: string) {
  const home = join(root, 'gemini-home');
  await mkdir(home, { recursive: true });
  const binary = join(root, 'agy-fixture.cjs');
  const scenario = join(root, 'agy-fixture.json');
  const log = join(root, 'agy-wire.jsonl');
  await writeFile(scenario, '{}');
  await writeFile(
    binary,
    String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log(process.env.AGY_FIXTURE_VERSION ?? '1.6.4'); process.exit(0); }
const dir = path.dirname(__filename);
const settings = () => JSON.parse(fs.readFileSync(path.join(dir, 'agy-fixture.json'), 'utf8'));
const record = (entry) => fs.appendFileSync(path.join(dir, 'agy-wire.jsonl'), JSON.stringify(entry) + '\n');
record({ type: 'launch', args: process.argv.slice(2), cwd: process.cwd() });
const sessions = path.join(dir, 'agy-sessions');
fs.mkdirSync(sessions, { recursive: true });
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
const chunk = (sessionId, text, kind = 'agent_message_chunk') => update(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });
const models = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon', thinking: ['low', 'medium', 'high', 'xhigh'] },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinking: ['low', 'medium', 'high'] },
  { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', thinking: [] },
];
const modes = ['default', 'accept-edits', 'auto', 'plan'];
const state = new Map();
const options = (s) => {
  const model = models.find((entry) => entry.value === s.model);
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: models.map(({ value, name }) => ({ value, name })) },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode, options: modes.map((value) => ({ value, name: value })) },
    ...(model.thinking.length ? [{ id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: s.thinking, options: model.thinking.map((value) => ({ value, name: value })) }] : []),
  ];
};
// Like agy, resume opens the session with the native default mode and thinking level.
const open = (id, cwd) => {
  const s = { id, cwd, model: 'gemini-4-neon', thinking: 'high', mode: 'default' };
  state.set(id, s);
  return { sessionId: id, models: {}, modes: { currentModeId: s.mode, availableModes: modes.map((id) => ({ id, name: id })) }, configOptions: options(s) };
};
const usage = (sessionId, used) => update(sessionId, { sessionUpdate: 'usage_update', used, size: 1048576 });
let active;
const pending = new Map();
let nextId = 0;
const ask = (method, params, onResult) => {
  const id = nextId++;
  pending.set(id, onResult);
  if (active) active.waiting = id;
  send({ id, method, params });
};
const end = (stopReason, current = active) => {
  if (!current) return;
  if (active === current) active = undefined;
  send({ id: current.id, result: { stopReason, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
};
const tool = (sessionId, id, status, extra = {}) =>
  update(sessionId, { sessionUpdate: status === 'in_progress' && !extra.update ? 'tool_call' : 'tool_call_update', toolCallId: id, name: 'run_command', kind: 'execute', title: extra.title ?? 'sleep 5', status, rawInput: { CommandLine: extra.title ?? 'sleep 5' }, ...(extra.output ? { rawOutput: { output: extra.output, exit_code: 0 } } : {}) });
const begin = (frame) => {
  const { sessionId } = frame.params;
  const full = frame.params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  // Isles wraps messages in a header; the scenario keyword is the last line.
  const text = full.trim().split('\n').at(-1);
  const current = { id: frame.id, sessionId, text };
  active = current;
  usage(sessionId, 1000);
  if (text === 'hold') { tool(sessionId, 'call_hold', 'in_progress'); current.holding = 'call_hold'; return; }
  if (text === 'ask' || text === 'ask-many') {
    const properties = { q1: { type: 'string', title: 'Please choose between Alpha and Beta.', oneOf: [{ const: '1', title: 'Alpha' }, { const: '2', title: 'Beta' }] }, q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Please choose between Alpha and Beta.' } };
    if (text === 'ask-many') Object.assign(properties, { q2: { type: 'array', title: 'Choose colors:', items: { anyOf: [{ const: '1', title: 'Red' }, { const: '2', title: 'Green' }, { const: '3', title: 'Blue' }] } }, q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Choose colors:' } });
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_ask', name: 'ask_question', kind: 'other', title: 'Run ask_question', status: 'in_progress', rawInput: { questions: [] } });
    ask('elicitation/create', { sessionId, toolCallId: 'call_ask', mode: 'form', message: text === 'ask' ? 'The agent has a question.' : 'The agent has 2 questions.', requestedSchema: { type: 'object', properties } }, (result) => {
      current.waiting = undefined;
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', status: 'completed' });
      chunk(sessionId, 'Answer: ' + JSON.stringify(result));
      end('end_turn', current);
    });
    return;
  }
  if (text === 'mcp' || text === 'mcp-other') {
    // agy asks before every MCP call, including the client's own servers.
    const rawInput = { Arguments: { body: 'hi', channelId: 'private' }, ServerName: text === 'mcp' ? 'isles' : 'linter', ToolName: 'send_message' };
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_mcp', kind: 'execute', title: 'MCP Tool send_message', status: 'in_progress', rawInput });
    ask('session/request_permission', { sessionId, toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_mcp', kind: 'execute', title: 'MCP Tool send_message', status: 'pending', rawInput }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] }, (result) => {
      current.waiting = undefined;
      if (active !== current) return;
      const allowed = result?.outcome?.optionId === 'allow';
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_mcp', status: allowed ? 'completed' : 'failed' });
      chunk(sessionId, allowed ? 'Sent' : 'Denied');
      end('end_turn', current);
    });
    return;
  }
  if (text === 'command' || text === 'command-hold') {
    tool(sessionId, 'call_cmd', 'in_progress', { title: 'echo hi' });
    tool(sessionId, 'call_cmd', 'pending', { title: 'echo hi', update: true });
    ask('session/request_permission', { sessionId, toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_cmd', name: 'run_command', status: 'pending', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] }, (result) => {
      current.waiting = undefined;
      if (active !== current) return;
      const allowed = result?.outcome?.optionId === 'allow';
      if (allowed && text === 'command-hold') { tool(sessionId, 'call_cmd', 'in_progress', { title: 'echo hi', update: true }); current.holding = 'call_cmd'; return; }
      tool(sessionId, 'call_cmd', allowed ? 'completed' : 'failed', { title: 'echo hi', update: true, ...(allowed ? { output: 'hi' } : {}) });
      chunk(sessionId, allowed ? 'Ran it' : 'Denied');
      end('end_turn', current);
    });
    return;
  }
  chunk(sessionId, 'Reply: ');
  chunk(sessionId, text);
  usage(sessionId, 1200);
  end('end_turn', current);
};
// A prompt during a running turn steers it: the running prompt ends and this prompt continues the work.
const steer = (frame) => {
  const previous = active;
  if (previous.waiting !== undefined || settings().refuseSteer) {
    send({ id: frame.id, error: { code: -32603, message: "Can't add this prompt to session " + previous.sessionId + ': the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again' } });
    return;
  }
  end('end_turn', previous);
  const current = { id: frame.id, sessionId: previous.sessionId, text: frame.params.prompt.map((block) => block.text).join('') };
  active = current;
  if (settings().holdSteer) { current.holding = previous.holding; return; }
  if (previous.holding) tool(current.sessionId, previous.holding, 'completed', { update: true, output: 'done' });
  chunk(current.sessionId, 'Continued: ' + current.text);
  end('end_turn', current);
};
const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true }, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} }, mcpCapabilities: { http: true }, auth: { logout: {} } }, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' }, authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }, { id: 'gemini-api-key', name: 'Gemini API key' }, { id: 'agent-platform', name: 'Agent Platform' }] }),
  'session/new': ({ cwd }) => {
    if (settings().unauthenticated) throw { code: -32000, message: 'Authentication required' };
    const id = crypto.randomUUID();
    fs.writeFileSync(path.join(sessions, id + '.json'), JSON.stringify({ id, cwd }));
    return open(id, cwd);
  },
  'session/resume': ({ sessionId, cwd }) => {
    if (settings().unauthenticated) throw { code: -32000, message: 'Authentication required' };
    if (!fs.existsSync(path.join(sessions, sessionId + '.json'))) throw { code: -32603, message: 'Failed to read session ' + sessionId + '; retry, or load it with session/load' };
    return open(sessionId, cwd);
  },
  'session/close': () => ({}),
  'session/set_config_option': ({ sessionId, configId, value }) => {
    const s = state.get(sessionId);
    if (!s) throw { code: -32602, message: 'Unknown session' };
    if (configId === 'model') {
      if (!models.some((entry) => entry.value === value)) throw { code: -32602, message: 'Unknown model' };
      s.model = value;
      const model = models.find((entry) => entry.value === value);
      if (model.thinking.length && !model.thinking.includes(s.thinking)) s.thinking = 'high';
    } else if (configId === 'thought_level') {
      if (!models.find((entry) => entry.value === s.model).thinking.includes(value)) throw { code: -32602, message: 'Unsupported thinking level' };
      s.thinking = value;
    } else if (configId === 'mode') {
      if (!modes.includes(value)) throw { code: -32602, message: 'Unknown mode' };
      s.mode = value;
      update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: value });
    } else throw { code: -32602, message: 'Unknown config option' };
    update(sessionId, { sessionUpdate: 'config_option_update', configOptions: options(s) });
    return { configOptions: options(s) };
  },
};
setInterval(() => {
  if (active?.holding && settings().releaseHeld) {
    tool(active.sessionId, active.holding, 'completed', { update: true, output: 'done' });
    chunk(active.sessionId, 'Released');
    end('end_turn');
  }
}, 10).unref();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  record(frame);
  if (!frame.method) {
    const onResult = pending.get(frame.id);
    pending.delete(frame.id);
    onResult?.(frame.result);
    return;
  }
  if (frame.method === 'session/cancel') {
    if (active && active.sessionId === frame.params.sessionId) {
      if (active.holding) update(active.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: active.holding, name: 'run_command', status: 'failed', title: 'sleep 5' });
      end('cancelled');
    }
    return;
  }
  if (frame.method === 'session/prompt') {
    if (active) steer(frame);
    else begin(frame);
    return;
  }
  const handler = handlers[frame.method];
  if (!handler) { send({ id: frame.id, error: { code: -32601, message: 'Method not found: ' + frame.method } }); return; }
  try {
    send({ id: frame.id, result: handler(frame.params) });
  } catch (error) {
    send({ id: frame.id, error });
  }
});
`,
    { mode: 0o755 },
  );
  return {
    home,
    binary,
    set: async (settings: Record<string, unknown>) => {
      const temporary = `${scenario}.tmp`;
      await writeFile(temporary, JSON.stringify(settings));
      await rename(temporary, scenario);
    },
    records: async () =>
      (await readFile(log, 'utf8').catch(() => ''))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
