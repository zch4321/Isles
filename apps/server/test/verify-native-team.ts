// Run with ISLES_TEST_CODEX_BIN and ISLES_OPENCODE_BIN pointing to local executables.
// Both native clients use temporary profiles and scripted model responses on loopback.
import { ConfigManager } from '@isles/config';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildApp } from '../src/app.js';
import { localOpenCodeProvider } from './opencode-provider-fixture.js';

const { ISLES_TEST_CODEX_BIN, ISLES_OPENCODE_BIN } = process.env;
assert.ok(ISLES_TEST_CODEX_BIN && ISLES_OPENCODE_BIN, 'Specify both native CLIs.');
const root = await mkdtemp(join(tmpdir(), 'isles-team-'));
const codex = join(root, 'codex');
const opencode = join(root, 'opencode');
await Promise.all([mkdir(codex), mkdir(opencode)]);
console.log('Isolated team check:', root);
const proof = 'RESULT_' + randomUUID();
const requestId = randomUUID();
const calls: string[] = [];
let childPrompt = false;
let parentEnded!: () => void;
const parentTurn = new Promise<void>((resolve) => {
  parentEnded = resolve;
});
let failure: Error | undefined;
const manager = await localOpenCodeProvider((messages) => {
  const last = messages.at(-1);
  const input = JSON.stringify(messages).replaceAll('\\', '');
  const output = JSON.stringify(last?.content ?? '').replaceAll('\\', '');
  const next = (name: string, args: Record<string, unknown>) => {
    console.log('OpenCode tool:', name);
    calls.push(name);
    return 'return await tools.isles.' + name + '(' + JSON.stringify(args) + ');';
  };
  try {
    if (!input.includes(requestId) || failure) return;
    if (input.includes('type: "turn_end"')) {
      if (!calls.includes('inspect_agent')) {
        const agentId = /agent_id: "([\w-]+)"/.exec(input)?.[1];
        const runId = /run_id: "([\w-]+)"/.exec(input)?.[1];
        assert.ok(agentId && runId, 'Notification references missing');
        return next('inspect_agent', { agentId, runId });
      }
      if (!calls.includes('reply')) {
        assert.ok(output.includes(proof), 'Child output unavailable to inspector');
        calls.push('reply');
        return next('send_message', { channelId: 'private', body: proof });
      }
      return;
    }
    if (!calls.length) {
      calls.push('search');
      return "return search({namespace:'isles',limit:50});";
    }
    if (!calls.includes('list_capabilities'))
      return next('list_capabilities', { harness: 'codex' });
    if (!calls.includes('create_agent')) {
      assert.ok(output.includes('supportedReasoningEfforts'), 'Model discovery failed');
      return next('create_agent', { name: 'Worker', role: 'Review', harness: 'codex' });
    }
    if (!calls.includes('send_message')) {
      const channelId = /["']?channelId["']?\s*:\s*["']([\w-]+)["']/.exec(output)?.[1];
      assert.ok(channelId, 'No direct chat in create_agent result');
      return next('send_message', {
        channelId,
        body: 'CHECK_' + requestId,
        notifyOnIdle: true,
        clientId: requestId,
      });
    }
  } catch (error) {
    failure = error as Error;
  }
});
const worker = createServer(async (req, res) => {
  if (!req.url?.endsWith('/responses')) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += String(chunk);
  childPrompt = body.includes('CHECK_' + requestId);
  // The worker answers only after the initiating turn has ended. No polling by the model.
  await parentTurn;
  if (res.destroyed) return;
  const message = {
    type: 'message',
    role: 'assistant',
    id: 'msg_review',
    content: [{ type: 'output_text', text: proof, annotations: [] }],
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type: string, data: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  send('response.created', { response: { id: 'resp_review' } });
  send('response.output_item.added', { output_index: 0, item: { ...message, content: [] } });
  send('response.output_text.delta', {
    output_index: 0,
    content_index: 0,
    item_id: message.id,
    delta: proof,
  });
  send('response.output_item.done', { output_index: 0, item: message });
  send('response.completed', { response: { id: 'resp_review', output: [message] } });
  res.end();
});
await new Promise<void>((resolve) => worker.listen(0, '127.0.0.1', resolve));
const address = worker.address();
assert.ok(address && typeof address !== 'string');
await writeFile(
  join(codex, 'config.toml'),
  `model_provider = "local_fixture"
[model_providers.local_fixture]
name = "Local protocol fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
`,
);
Object.assign(process.env, {
  OPENCODE_CONFIG_CONTENT: JSON.stringify(manager.overlay),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_CACHE_HOME: join(root, 'cache'),
  XDG_STATE_HOME: join(root, 'state'),
  XDG_DATA_HOME: join(root, 'data-xdg'),
});
delete process.env.OPENCODE_CONFIG;
const config = new ConfigManager({
  configFilePath: join(root, 'config.toml'),
  homeDir: root,
  environment: {
    ISLES_CODEX_BIN: ISLES_TEST_CODEX_BIN,
    ISLES_CODEX_HOME: codex,
    ISLES_OPENCODE_BIN,
    ISLES_OPENCODE_HOME: opencode,
    OPENCODE_DB: join(opencode, 'opencode.db'),
  },
});
const app = await buildApp({ config });
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { runtime, store } = app.isles;
  const owner = await runtime.agents.createAgent({
    harness: 'opencode',
    model: manager.model,
    reasoningEffort: 'default',
    name: 'Manager',
    permissions: { createAgents: true },
  });
  runtime.send(owner.channelId, { body: 'TEAM_' + requestId, clientId: randomUUID() });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    const first = store.views.agentDetail(owner.id).runs.at(-1);
    if (first?.status === 'completed') parentEnded();
    for (const agent of store.agents.list()) {
      if (agent.health === 'error') throw new Error(agent.name + ': ' + agent.error);
      if (agent.onlineStatus === 'waiting_for_user')
        throw new Error(agent.name + ' unexpectedly requires a decision');
    }
    if (
      store.agents.public(owner.id).onlineStatus === 'idle' &&
      store.messages.list(owner.channelId).some((m) => m.body === proof)
    )
      break;
    await sleep(150);
  }
  const [child] = store.agents.children(owner.id);
  assert.ok(child && childPrompt, 'Worker did not receive the original brief');
  const notices = store.messages.list(owner.selfChannelId).filter((m) => m.sourceMeta?.turnEnd);
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.equal(notice?.sourceMeta?.turnEnd?.agentId, child.id);
  assert.equal(notice?.sourceMeta?.turnEnd?.status, 'completed');
  assert.ok(
    store.messages.list(owner.channelId).some((m) => m.body === proof && m.senderId === owner.id),
  );
  const parentRuns = store.views.agentDetail(owner.id).runs;
  assert.equal(parentRuns.length, 2);
  assert.ok(parentRuns.every((run) => run.status === 'completed'));
  const childRuns = store.views.agentDetail(child.id).runs;
  assert.equal(childRuns.length, 1);
  assert.equal(childRuns[0]?.id, notice?.sourceMeta?.turnEnd?.runId);
  assert.equal(parentRuns[0]?.inputs[0]?.channelId, owner.selfChannelId);
  assert.deepEqual(parentRuns[0]?.inputs[0]?.messageSeqs, [notice!.seq]);
  console.log(
    JSON.stringify({
      passed: true,
      mode: 'scripted local models',
      calls,
      parentTurns: parentRuns.length,
      workerTurns: childRuns.length,
      notices: notices.length,
    }),
  );
} finally {
  parentEnded();
  await app.close();
  await manager.close();
  worker.closeAllConnections();
  worker.close();
}
