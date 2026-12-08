import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface KimiWebFixtureRecord {
  type: string;
  args?: string[];
  cwd?: string;
  home?: string;
  method?: string;
  path?: string;
  body?: Record<string, unknown>;
  frame?: Record<string, unknown>;
  url?: string;
  mcp?: Record<string, unknown>;
  hasToken?: boolean;
}

/** An isolated CLI with real HTTP and WebSocket transport, using KAP 1.0 shapes of Kimi Code 2.9. */
export async function kimiWebFixture(root: string) {
  const home = join(root, 'kimi-web-home');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const binary = join(root, 'kimi-web-fixture.cjs');
  const scenario = join(home, 'fixture.json');
  const log = join(home, 'wire.jsonl');
  await writeFile(scenario, '{}');
  await writeFile(
    binary,
    String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
if (process.argv.includes('--version')) {
  let version = '2.9.0';
  try { version = JSON.parse(fs.readFileSync(path.join(__dirname, 'kimi-web-home', 'fixture.json'), 'utf8')).version ?? version; } catch {}
  console.log(version);
  process.exit(0);
}
const home = process.env.KIMI_CODE_HOME;
const settings = () => JSON.parse(fs.readFileSync(path.join(home, 'fixture.json'), 'utf8'));
const record = entry => fs.appendFileSync(path.join(home, 'wire.jsonl'), JSON.stringify(entry) + '\n');
record({ type: 'launch', args: process.argv.slice(2), cwd: process.cwd(), home, hasToken: Boolean(process.env.ISLES_KIMI_MCP_TOKEN) });
const token = 'fixture-' + crypto.randomUUID();
const sessions = path.join(home, 'sessions');
const workspacesFile = path.join(home, 'workspaces.json');
const now = () => new Date().toISOString();
const peers = new Set();
const read = id => { try { return JSON.parse(fs.readFileSync(path.join(sessions, id + '.json'), 'utf8')); } catch { return null; } };
const save = s => fs.writeFileSync(path.join(sessions, s.id + '.json'), JSON.stringify(s));
const workspaces = () => { try { return JSON.parse(fs.readFileSync(workspacesFile, 'utf8')); } catch { return []; } };
const saveWorkspaces = list => fs.writeFileSync(workspacesFile, JSON.stringify(list));
const models = () => settings().models ?? [
  { provider: 'kimi-code', model: 'kimi-code/k3', display_name: 'K3', max_context_size: 262144, capabilities: ['thinking'], support_efforts: ['low', 'high', 'max'], default_effort: 'max' },
  { provider: 'kimi-code', model: 'kimi-code/fast', display_name: 'Fast', max_context_size: 131072, capabilities: [] },
];
const wireSession = s => ({ id: s.id, workspace_id: s.workspace_id, workspace_root: s.workspace_root, cwd: s.workspace_root, environment_id: 'local', title: s.title, created_at: s.created_at, updated_at: now(), activity: s.active ? 'turn' : 'idle', pending_interaction: s.interactions.some(i => i.status === 'pending') ? 'question' : 'none', archived: false, metadata: s.metadata });
const agentState = (s, agentId = 'main') => ({ type: 'agent', status: agentId === 'main' && s.active ? 'running' : 'idle', compacting: false, model: s.agent_config.model, thinking: s.agent_config.thinking, permission_mode: s.agent_config.permission_mode ?? 'manual', plan_mode: false, swarm_mode: false, tower_mode: false, profile_revision: s.revision ?? 1 });
const send = (peer, obj) => {
  if (peer.socket.destroyed) return;
  const body = Buffer.from(JSON.stringify(obj));
  const prefix = body.length < 126 ? Buffer.from([0x81, body.length]) : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(body.length)); return b; })()]);
  peer.socket.write(Buffer.concat([prefix, body]));
};
const emit = (s, frame, force = false) => {
  const value = { session_id: s.id, agent_id: 'main', event_created_at: now(), ...frame };
  record({ type: 'event', frame: value });
  for (const peer of peers) if (force ? peer.subs.has(s.id) : peer.subs.get(s.id)?.has(value.agent_id)) send(peer, value);
};
const turnsOf = (s, agentId = 'main') => s.turns.filter(t => (t.agent_id ?? 'main') === agentId);
const turnOf = (s, turnId) => s.turns.find(t => t.turn_id === turnId);
const storeItem = (s, turnId, item) => {
  const turn = turnOf(s, turnId);
  if (!turn) return;
  const index = turn.items.findIndex(existing => existing.item_id === item.item_id);
  if (index >= 0) turn.items[index] = item; else turn.items.push(item);
};
const publicTurn = turn => { const { items, agent_id, ...rest } = turn; return rest; };
const begin = (s, p, placement = 'opener') => {
  s.queue = s.queue.filter(pending => pending.prompt_id !== p.prompt_id);
  const turn = { turn_id: 't_' + (++s.counter), agent_id: 'main', ordinal: s.turns.length, kind: 'agent', status: 'running', started_at: now(), steps: [], items: [] };
  s.turns.push(turn);
  s.active = { turn_id: turn.turn_id, prompt_id: p.prompt_id };
  const user = { type: 'user_message', item_id: p.prompt_id ?? 'msg-' + s.counter, status: 'ended', outcome: 'completed', created_at: now(), prompt_ids: p.prompt_id ? [p.prompt_id] : [], placement, origin: { kind: 'user' }, text: (p.content ?? []).map(part => part.text ?? '').join(''), attachments: [], skills: [], metadata: p.metadata };
  storeItem(s, turn.turn_id, user);
  const started = () => emit(s, { type: 'turn.started', turn: publicTurn(turn) });
  const userFrame = () => emit(s, { type: 'item.ended', turn_id: turn.turn_id, item: user });
  if (settings().userBeforeTurn) { userFrame(); started(); } else { started(); userFrame(); }
  emit(s, agentState(s));
  save(s);
  return turn;
};
const scheduleOutput = (s, p) => setTimeout(() => {
  const current = read(s.id);
  if (current?.active?.prompt_id === p.prompt_id) output(current, (p.content ?? []).map(part => part.text ?? '').join(''));
}, 15);
const finish = (s, outcome = 'completed', extra = {}) => {
  if (!s.active) return;
  const turn = turnOf(s, s.active.turn_id);
  s.active = null;
  for (const interaction of s.interactions.filter(i => i.status === 'pending' && i.turn_id === turn.turn_id)) {
    interaction.status = 'ended';
    interaction.outcome = 'cancelled';
    emit(s, { type: 'interaction', ...publicInteraction(interaction) });
  }
  const steer = s.steers.shift();
  const next = steer ?? s.queue[0];
  Object.assign(turn, { status: 'ended', outcome, ended_at: now(), continuation: next ? 'turn' : 'none' }, extra);
  const trailing = settings().trailingItemsAfterEnd ? (s.trailing ?? []) : [];
  s.trailing = [];
  emit(s, { type: 'turn.ended', turn: publicTurn(turn) });
  for (const item of trailing) emit(s, { type: 'item.ended', turn_id: turn.turn_id, item });
  emit(s, agentState(s));
  emit(s, { type: 'context', context_tokens: s.context_tokens ?? 0, max_context_tokens: 262144 });
  save(s);
  if (next) { begin(s, next); scheduleOutput(s, next); }
};
const publicInteraction = i => { const { turn_id, ...rest } = i; return rest; };
const interact = (s, kind, request, fields = {}) => {
  const agentId = fields.agent_id ?? 'main';
  const turnId = fields.turn_id ?? (agentId === 'main' ? s.active?.turn_id : turnsOf(s, agentId).at(-1)?.turn_id);
  const interaction = { agent_id: agentId, interaction_id: kind + '_' + crypto.randomUUID(), status: 'pending', tool_call_id: fields.tool_call_id ?? 'call_ask', kind, request, turn_id: turnId };
  s.interactions.push(interaction);
  emit(s, { type: 'interaction', ...publicInteraction(interaction) });
  save(s);
  return interaction;
};
const options = [{ id: 'opt_0_0', label: 'One', description: 'First' }, { id: 'opt_0_1', label: 'Two', description: 'Second' }];
const question = (s, many, fields = {}) => interact(s, 'question', { questions: [{ id: 'q_0', header: 'Result', question: 'Which result?', options, multi_select: false, allow_other: true }, ...(many ? [{ id: 'q_1', header: 'Extras', question: 'Which extras?', options: options.map(o => ({ ...o, id: o.id.replace('_0_', '_1_') })), multi_select: true, allow_other: true }] : [])] }, fields);
const approval = (s, fields = {}) => interact(s, 'approval', { tool_name: fields.tool_name ?? 'Write', action: fields.action ?? 'write file', tool_input_display: fields.display ?? { kind: 'file_io', operation: 'write', path: 'notes.txt' }, expires_at: new Date(Date.now() + 600000).toISOString() }, fields);
const reply = (s, text) => {
  const turnId = s.active.turn_id;
  const id = crypto.randomUUID() + ':0';
  const ended = { type: 'assistant_message', item_id: id, step_index: 1, status: 'ended', outcome: 'completed', created_at: now(), text: 'Reply: ' + text };
  storeItem(s, turnId, ended);
  emit(s, { type: 'item.started', turn_id: turnId, item: { ...ended, status: 'running', outcome: undefined, text: 'Reply: ' } });
  emit(s, { type: 'item.delta', turn_id: turnId, item_id: id, field: 'text', delta: text });
  if (settings().trailingItemsAfterEnd) s.trailing = [ended];
  else emit(s, { type: 'item.ended', turn_id: turnId, item: ended });
  save(s);
};
const output = (s, text) => {
  if (settings().manualOutput) return;
  if (text === 'ask' || text === 'ask-many') { question(s, text === 'ask-many'); return; }
  if (text === 'approve') { approval(s); return; }
  if (text === 'plan') { approval(s, { tool_name: 'ExitPlanMode', action: 'present plan', display: { kind: 'plan_review', plan: 'Fixture plan', options: [{ label: 'Option A', description: 'a' }, { label: 'Option B', description: 'b' }] } }); return; }
  reply(s, text);
  if (!settings().holdTurn) finish(s);
};
const envelope = (res, data = {}, code = 0, msg = 'OK', status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code, msg, data, request_id: crypto.randomUUID() }));
};
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!body && req.headers['content-type'] === 'application/json') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'FST_ERR_CTP_EMPTY_JSON_BODY', message: 'Body cannot be empty when content-type is set to application/json' }));
    return;
  }
  body = body ? JSON.parse(body) : undefined;
  const url = new URL(req.url, 'http://localhost');
  const route = decodeURIComponent(url.pathname);
  if (route === '/fixture') {
    if (body.op === 'drop') { for (const peer of peers) peer.socket.destroy(); return envelope(res); }
    const s = read(body.sessionId);
    if (!s) return envelope(res, {}, 40401, 'Unknown session');
    let result = {};
    if (body.op === 'begin') { const p = s.queue.find(p => p.prompt_id === body.promptId); if (p) begin(s, p); }
    if (body.op === 'wake') { const turn = begin(s, { prompt_id: body.promptId, content: [{ type: 'text', text: body.text }], metadata: { source: 'native-wake' } }); result = { turnId: turn.turn_id }; }
    if (body.op === 'finish') finish(s, body.outcome, body.extra);
    if (body.op === 'reply') reply(s, body.text);
    if (body.op === 'question') result = question(s, body.many, body.fields);
    if (body.op === 'approval') result = approval(s, body.fields);
    if (body.op === 'emit') for (const frame of body.frames) emit(s, frame, body.force === true);
    if (body.op === 'store') { for (const item of body.items) storeItem(s, body.turnId, item); save(s); }
    if (body.op === 'turn') { s.turns.push({ items: [], ...body.turn }); save(s); }
    if (body.op === 'queue') { s.queue.push(body.prompt); save(s); }
    if (body.op === 'active') result = { active: s.active };
    return envelope(res, result);
  }
  record({ type: 'http', method: req.method, path: route + url.search, body });
  if (req.headers.authorization !== 'Bearer ' + token) return envelope(res, {}, 40111, 'Unauthorized', 401);
  if (route === '/api/v1/auth') return envelope(res, { models_ready: !settings().unauthenticated, providers_count: settings().unauthenticated ? 0 : 1, managed_provider: { name: 'kimi-code', status: settings().unauthenticated ? 'unauthenticated' : 'authenticated' } });
  if (route === '/api/v1/models') return settings().modelsUnavailable ? envelope(res, {}, 50001, 'Models unavailable') : envelope(res, { items: models() });
  if (route === '/api/v1/config') return envelope(res, { default_model: 'kimi-code/k3' });
  if (route === '/api/v1/meta') return envelope(res, { server_version: '2.9.0', capabilities: {} });
  if (req.method === 'POST' && route === '/api/v1/workspaces') {
    const list = workspaces();
    const known = body.idempotency_key && list.find(w => w.idempotency_key === body.idempotency_key);
    if (known) return envelope(res, known);
    const workspace = { id: 'wm_' + crypto.randomUUID(), root: body.root, name: 'Fixture', kind: 'managed', additional_dirs: body.additional_dirs ?? [], created_at: now(), last_opened_at: now(), session_count: 0, idempotency_key: body.idempotency_key };
    saveWorkspaces([...list, workspace]);
    return envelope(res, workspace);
  }
  const workspaceRoute = route.match(/^\/api\/v1\/workspaces\/([^/]+)(\/trust)?$/);
  if (workspaceRoute) {
    const list = workspaces();
    const workspace = list.find(w => w.id === workspaceRoute[1]);
    if (!workspace) return envelope(res, {}, 40410, 'Unknown workspace');
    if (workspaceRoute[2]) { workspace.trusted = true; saveWorkspaces(list); return envelope(res, { trusted: true }); }
    if (req.method === 'PATCH') { workspace.additional_dirs = body.additional_dirs; saveWorkspaces(list); }
    return envelope(res, workspace);
  }
  if (route === '/api/v1/sessions' && req.method === 'POST') {
    const workspace = workspaces().find(w => w.id === body.workspace_id);
    if (!workspace) return envelope(res, {}, 40410, 'Unknown workspace');
    const s = { id: 'session_' + crypto.randomUUID(), workspace_id: workspace.id, workspace_root: workspace.root, title: body.title ?? 'Fixture', metadata: body.metadata ?? {}, agent_config: { model: 'kimi-code/k3', ...body.agent_config }, created_at: now(), counter: 0, turns: [], active: null, queue: [], steers: [], interactions: [] };
    save(s);
    return envelope(res, wireSession(s));
  }
  const match = route.match(/^\/api\/v1\/sessions\/([^/:]+)(.*)$/);
  if (!match) return envelope(res, {}, 40401, 'Unknown route ' + route);
  const s = read(match[1]);
  if (!s) return envelope(res, {}, 40401, 'Unknown session ' + match[1]);
  const tail = match[2];
  if (!tail && req.method === 'GET') {
    const mcpPath = path.join(s.workspace_root, '.kimi-code', 'mcp.json');
    record({ type: 'loaded', cwd: s.workspace_root, mcp: fs.existsSync(mcpPath) ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null });
    return envelope(res, wireSession(s));
  }
  if (tail === '/profile') {
    const model = body.agent_config.model ?? s.agent_config.model;
    const chosen = models().find(m => m.model === model);
    if (!chosen || (body.agent_config.thinking && !(chosen.support_efforts ?? []).includes(body.agent_config.thinking))) return envelope(res, {}, 40001, 'Unsupported model or thinking');
    Object.assign(s.agent_config, body.agent_config);
    s.revision = (s.revision ?? 1) + 1;
    save(s);
    emit(s, agentState(s));
    return envelope(res, { session: wireSession(s), agent: agentState(s) });
  }
  if (tail === ':cancel') {
    if (!s.active || (s.steers.length && settings().steerBlocksCancel)) return envelope(res, { cancelled: false });
    finish(s, 'interrupted', { end_reason: 'user_cancelled' });
    return envelope(res, { cancelled: true });
  }
  if (tail === '/prompts' && req.method === 'GET') return envelope(res, { active: s.blocked ?? null, queued: s.queue });
  if ((tail === '/prompts' || tail === '/steer') && req.method === 'POST') {
    const cfg = settings();
    if (cfg.rejectPrompt) return envelope(res, {}, cfg.rejectPromptCode ?? 40001, 'Prompt refused');
    if (cfg.loseBeforeAcceptance) { req.socket.destroy(); return; }
    if (!body.prompt_id) return envelope(res, {}, 40001, 'prompt_id required');
    const p = { prompt_id: body.prompt_id, user_message_id: body.prompt_id, status: 'queued', content: body.content, created_at: now(), metadata: body.metadata };
    if (s.active?.prompt_id === p.prompt_id || s.queue.some(q => q.prompt_id === p.prompt_id) || s.steers.some(q => q.prompt_id === p.prompt_id)) return envelope(res, {}, 40927, 'prompt_id conflict');
    let status = 'running';
    if (tail === '/steer' && s.active) {
      s.steers.push(p);
      save(s);
      // A steer during a model request ends that request at once; one waiting for a tool holds.
      if (!cfg.holdSteer) setTimeout(() => { const current = read(s.id); if (current?.steers.some(q => q.prompt_id === p.prompt_id)) finish(current); }, 10);
    } else if (!s.active && !cfg.holdAdmission) {
      begin(s, p);
      if (cfg.loseAfterAcceptance) { req.socket.destroy(); for (const peer of peers) peer.socket.destroy(); return; }
      scheduleOutput(s, p);
    } else { s.queue.push(p); save(s); status = 'queued'; }
    const receipt = cfg.invalidReceipt ? { ...p, prompt_id: 'wrong-prompt' } : { ...p, status };
    return envelope(res, receipt);
  }
  const abort = tail.match(/^\/prompts\/([^/:]+):abort$/);
  if (abort) {
    const id = abort[1];
    const pending = s.queue.some(p => p.prompt_id === id) || s.blocked?.prompt_id === id || (settings().steerAbortable && s.steers.some(p => p.prompt_id === id));
    if (!pending) return envelope(res, {}, 40402, 'prompt ' + id + ' not found');
    s.queue = s.queue.filter(p => p.prompt_id !== id);
    s.steers = s.steers.filter(p => p.prompt_id !== id);
    if (s.blocked?.prompt_id === id) s.blocked = null;
    save(s);
    return envelope(res, { aborted: true });
  }
  const turns = tail.match(/^\/agents\/([^/]+)\/turns$/);
  if (turns) {
    const size = Number(url.searchParams.get('page_size') ?? 20);
    return envelope(res, { turns: turnsOf(s, turns[1]).slice(-size).map(t => { const { agent_id, ...rest } = t; return rest; }), has_more: false });
  }
  if (tail === '/interactions' && req.method === 'GET') return envelope(res, { items: s.interactions.filter(i => i.status === 'pending').map(publicInteraction) });
  const answer = tail.match(/^\/interactions\/([^/]+)$/);
  if (answer) {
    const interaction = s.interactions.find(i => i.interaction_id === answer[1]);
    if (!interaction) return envelope(res, {}, 40404, 'Interaction not found');
    if (interaction.status !== 'pending') return envelope(res, {}, 40902, 'Interaction already ended');
    interaction.status = 'ended';
    interaction.outcome = body.kind === 'approval' ? body.decision : body.dismissed ? 'dismissed' : 'answered';
    interaction.response = body;
    emit(s, { type: 'interaction', ...publicInteraction(interaction) });
    save(s);
    if (interaction.outcome === 'answered' && (interaction.agent_id ?? 'main') === 'main' && s.active) {
      reply(s, 'Answer: ' + JSON.stringify(body.answers));
      if (!settings().holdTurn) finish(read(s.id));
    } else if (interaction.agent_id === 'main' && s.active && !settings().holdTurn) finish(s);
    return envelope(res, { outcome: interaction.outcome, ended_at: now() });
  }
  return envelope(res, {}, 40401, 'Unknown route ' + route);
});
server.on('upgrade', (req, socket) => {
  const protocol = req.headers['sec-websocket-protocol'];
  record({ type: 'upgrade', path: req.url });
  if (req.url !== '/api/v1/ws' || protocol !== 'kimi-code.bearer.' + token) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: ' + protocol + '\r\n\r\n');
  const peer = { socket, subs: new Map(), lastInbound: Date.now(), lastPing: Date.now() };
  const heartbeat = setInterval(() => {
    const ms = settings().heartbeatMs;
    if (!ms || socket.destroyed || Date.now() - peer.lastPing < ms) return;
    if (Date.now() - peer.lastInbound >= ms * 2) { socket.destroy(); return; }
    peer.lastPing = Date.now();
    send(peer, { type: 'ping' });
  }, 5);
  heartbeat.unref();
  peers.add(peer);
  socket.on('close', () => { clearInterval(heartbeat); peers.delete(peer); });
  socket.on('error', () => peers.delete(peer));
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const op = buffer[0] & 15;
      let size = buffer[1] & 127;
      let cursor = 2;
      if (size === 126) { if (buffer.length < 4) return; size = buffer.readUInt16BE(2); cursor = 4; }
      else if (size === 127) { if (buffer.length < 10) return; size = Number(buffer.readBigUInt64BE(2)); cursor = 10; }
      const masked = Boolean(buffer[1] & 128);
      if (buffer.length < cursor + (masked ? 4 : 0) + size) return;
      const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
      if (masked) cursor += 4;
      const data = Buffer.from(buffer.subarray(cursor, cursor + size));
      buffer = buffer.subarray(cursor + size);
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      if (op === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (op !== 1) continue;
      const value = JSON.parse(data.toString());
      record({ type: 'ws', frame: value });
      peer.lastInbound = Date.now();
      if (value.type !== 'subscribe') continue;
      if (!value.request_id) { socket.destroy(); return; }
      const s = read(value.session_id);
      if (!s) { send(peer, { type: 'response', request_id: value.request_id, code: 40401, msg: 'session not found' }); continue; }
      const subs = peer.subs.get(s.id) ?? new Set();
      peer.subs.set(s.id, subs);
      const added = (value.agent_ids ?? ['main']).filter(id => !subs.has(id));
      for (const id of added) subs.add(id);
      send(peer, { type: 'response', request_id: value.request_id, code: 0 });
      for (const agentId of added) {
        const base = { session_id: s.id, agent_id: agentId, event_created_at: now() };
        send(peer, { ...base, type: 'task.list', tasks: [] });
        send(peer, { ...base, ...agentState(s, agentId) });
        send(peer, { ...base, type: 'context', context_tokens: s.context_tokens ?? 0, max_context_tokens: 262144 });
        send(peer, { ...base, type: 'turns', turns: turnsOf(s, agentId).map(t => { const { agent_id, ...rest } = t; return rest; }), has_more: false });
        for (const interaction of s.interactions.filter(i => i.status === 'pending' && (i.agent_id ?? 'main') === agentId)) send(peer, { ...base, type: 'interaction', ...publicInteraction(interaction) });
      }
    }
  });
});
server.listen(0, '127.0.0.1', () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  record({ type: 'ready', url: origin });
  const ready = settings().readyLine ?? { origin, ws_url: origin.replace('http:', 'ws:') + '/api/v1/ws', token, kimi_agent_protocol_version: settings().protocolVersion ?? '1.0.0' };
  console.log(typeof ready === 'string' ? ready : JSON.stringify(ready));
  console.error('fixture log line ' + token);
});
setInterval(() => { if (settings().releaseHeld) for (const name of fs.readdirSync(sessions)) { const s = read(name.slice(0, -5)); if (s?.active) finish(s); } }, 10).unref();
process.on('SIGTERM', () => { for (const peer of peers) peer.socket.destroy(); server.close(() => process.exit(0)); });
`,
  );
  const records = async (): Promise<KimiWebFixtureRecord[]> =>
    (await readFile(log, 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as KimiWebFixtureRecord);
  const control = async (body: Record<string, unknown>) => {
    const ready = (await records()).filter((value) => value.type === 'ready').at(-1);
    if (!ready?.url) throw new Error('Kimi Web fixture has not started');
    const response = await fetch(`${ready.url}/fixture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as { code: number; msg: string; data: unknown };
    if (result.code !== 0) throw new Error(result.msg);
    return result.data as Record<string, unknown>;
  };
  return {
    home,
    binary,
    records,
    set: async (settings: Record<string, unknown>) => {
      const temporary = `${scenario}.tmp`;
      await writeFile(temporary, JSON.stringify(settings));
      await rename(temporary, scenario);
    },
    /** Send raw KAP frames; session_id, agent_id main and event_created_at are defaulted. */
    emit: (sessionId: string, ...frames: Record<string, unknown>[]) =>
      control({ op: 'emit', sessionId, frames }),
    /** Like emit, but also delivers frames of agents or sessions the connection never subscribed. */
    emitRaw: (sessionId: string, ...frames: Record<string, unknown>[]) =>
      control({ op: 'emit', sessionId, frames, force: true }),
    /** Store authoritative items returned by the turns read of an existing turn. */
    store: (sessionId: string, turnId: string, ...items: Record<string, unknown>[]) =>
      control({ op: 'store', sessionId, turnId, items }),
    /** Record a native turn, for example a child agent turn, without emitting frames. */
    turn: (sessionId: string, turn: Record<string, unknown>) =>
      control({ op: 'turn', sessionId, turn }),
    begin: (sessionId: string, promptId: string) => control({ op: 'begin', sessionId, promptId }),
    wake: async (sessionId: string, text = 'Native automatic wake', tracked = true) =>
      (await control({
        op: 'wake',
        sessionId,
        ...(tracked ? { promptId: `native-wake-${Date.now()}` } : {}),
        text,
      })) as { turnId: string },
    reply: (sessionId: string, text: string) => control({ op: 'reply', sessionId, text }),
    finish: (sessionId: string, outcome = 'completed', extra: Record<string, unknown> = {}) =>
      control({ op: 'finish', sessionId, outcome, extra }),
    question: async (sessionId: string, many = false, fields: Record<string, unknown> = {}) =>
      (await control({ op: 'question', sessionId, many, fields })) as { interaction_id: string },
    approval: async (sessionId: string, fields: Record<string, unknown> = {}) =>
      (await control({ op: 'approval', sessionId, fields })) as { interaction_id: string },
    active: async (sessionId: string) =>
      ((await control({ op: 'active', sessionId })) as { active: { turn_id: string } | null })
        .active,
    drop: () => control({ op: 'drop' }),
    queue: (sessionId: string, prompt: Record<string, unknown>) =>
      control({ op: 'queue', sessionId, prompt }),
  };
}
