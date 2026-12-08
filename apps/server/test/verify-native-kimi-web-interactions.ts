import { ConfigManager } from '@isles/config';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { KimiWebAdapter } from '../src/harness/kimi/web-adapter.js';
import { KimiWebEnvironment } from '../src/harness/kimi/web-environment.js';

// Run with ISLES_KIMI_BIN pointing to the native CLI under test. The installed
// server uses a new native home and a scripted loopback provider; native
// AskUserQuestion and Agent tools run through the full Isles runtime.
const root = await mkdtemp(join(tmpdir(), 'isles-kimi-web-interactions-'));
const nativeHome = join(root, 'native-home');
await mkdir(nativeHome);
const report: Record<string, unknown> = { root, checkedAt: new Date().toISOString() };
interface Message {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string } }[];
}
const requests: { messages: Message[] }[] = [];
const textOf = (message: Message | undefined) =>
  (typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? ''))
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
function stream(response: ServerResponse, delta: Record<string, unknown>, finish: string) {
  const chunk = (value: Record<string, unknown>, reason: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({ id: 'chatcmpl', object: 'chat.completion.chunk', created: 1, model: 'interact-test', choices: [{ index: 0, delta: value, finish_reason: reason }] })}\n\n`,
    );
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  chunk({ role: 'assistant', ...delta });
  chunk({}, finish);
  response.end('data: [DONE]\n\n');
}
const text = (response: ServerResponse, content: string) => stream(response, { content }, 'stop');
const tool = (response: ServerResponse, name: string, args: unknown) =>
  stream(
    response,
    {
      tool_calls: [
        {
          index: 0,
          id: `call_${requests.length}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    'tool_calls',
  );
const provider = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of request) raw += String(chunk);
  const body = JSON.parse(raw) as { stream?: boolean; messages?: Message[] };
  const messages = body.messages ?? [];
  requests.push({ messages });
  if (!body.stream) {
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        id: 'chatcmpl',
        object: 'chat.completion',
        created: 1,
        model: 'interact-test',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'title' }, finish_reason: 'stop' },
        ],
      }),
    );
    return;
  }
  let last: Message | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'tool' || message.role === 'assistant') {
      last = message;
      break;
    }
    if (message.role === 'user' && textOf(message)) {
      last = message;
      break;
    }
  }
  if (last?.role === 'tool') {
    const call = messages
      .flatMap((message) => message.tool_calls ?? [])
      .find((candidate) => candidate.id === last.tool_call_id);
    if (call?.function.name === 'AskUserQuestion')
      return text(response, `KIMI_QUESTION_DONE ${textOf(last)}`);
    if (call?.function.name === 'Agent') return text(response, 'KIMI_SUBAGENT_DONE');
    return text(response, 'after tool');
  }
  const prompt = textOf(last);
  if (prompt.includes('KIMI_CHILD_TASK')) return text(response, 'KIMI_CHILD_DONE');
  if (prompt.includes('KIMI_ASK_FLOW'))
    return tool(response, 'AskUserQuestion', {
      questions: [
        {
          question: 'Pick one?',
          header: 'Pick',
          options: [
            { label: 'Alpha', description: 'first' },
            { label: 'Beta', description: 'second' },
          ],
        },
      ],
    });
  if (prompt.includes('KIMI_SPAWN_FLOW'))
    return tool(response, 'Agent', { description: 'child task', prompt: 'KIMI_CHILD_TASK do it' });
  return text(response, 'ok');
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const address = provider.address();
if (!address || typeof address === 'string') throw new Error('Local provider did not bind');
await writeFile(
  join(nativeHome, 'config.toml'),
  `default_model = "interact/test"
[providers.interact]
type = "openai"
base_url = "http://127.0.0.1:${address.port}/v1"
api_key = "local-interaction-test"
[models."interact/test"]
provider = "interact"
model = "interact-test"
max_context_size = 131072
capabilities = ["thinking"]
display_name = "Interaction test"
support_efforts = ["low", "high"]
default_effort = "high"
`,
  { mode: 0o600 },
);
const config = new ConfigManager({
  configFilePath: join(root, 'config.toml'),
  homeDir: root,
  environment: { ISLES_KIMI_HOME: nativeHome, ISLES_KIMI_BIN: process.env.ISLES_KIMI_BIN },
});
const app = await buildApp({
  config,
  adapterFactory: (workspace, settings) => [
    new KimiWebAdapter(new KimiWebEnvironment(settings, workspace)),
  ],
});
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function until<T>(label: string, inspect: () => T | undefined, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = inspect();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}`);
}
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      harness: 'kimi',
      name: 'Kimi native interaction check',
      model: 'interact/test',
      reasoningEffort: 'high',
    },
  });
  check(created.statusCode === 201, `Agent create failed: ${created.body}`);
  const { id, channelId } = created.json() as { id: string; channelId: string };
  const agent = await until('agent ready', () => {
    const current = app.isles.store.agents.public(id);
    check(current.health !== 'error', current.error ?? 'Agent failed');
    return current.onlineStatus === 'idle' ? current : undefined;
  });
  const sessionId = agent.threadId!;
  const send = async (body: string) => {
    const sent = await app.inject({
      method: 'POST',
      url: `/api/channels/${channelId}/messages`,
      payload: { body, clientId: randomUUID() },
    });
    check(sent.statusCode === 201, `Message failed: ${sent.body}`);
  };
  const failed = () => {
    const current = app.isles.store.agents.public(id);
    check(current.health !== 'error', current.error ?? 'Agent failed');
  };

  await send('KIMI_ASK_FLOW');
  const question = await until('native question', () => {
    failed();
    return app.isles.store.questions.pending([id])[0];
  });
  const definition = question.questions[0]!;
  check(definition.header === 'Pick', `Unexpected header ${definition.header}`);
  check(
    JSON.stringify(definition.options?.map((option) => option.label)) ===
      JSON.stringify(['Alpha', 'Beta']),
    'Native options lost',
  );
  const answered = await app.inject({
    method: 'POST',
    url: `/api/agents/${id}/questions/${question.id}/answer`,
    payload: { answers: { [definition.id]: { answers: ['Beta'] } } },
  });
  check(answered.statusCode === 200, `Answer failed: ${answered.body}`);
  const questionRun = await until('question run completion', () => {
    failed();
    return app.isles.store.views
      .agentDetail(id)
      .runs.find(
        (run) =>
          run.status === 'completed' &&
          run.items.some(
            (item) => item.type === 'agentMessage' && item.text.includes('KIMI_QUESTION_DONE'),
          ),
      );
  });
  check(
    requests.some((request) =>
      request.messages.some(
        (message) => message.role === 'tool' && textOf(message).includes('Beta'),
      ),
    ),
    'Native answer did not reach the model',
  );
  report.questionAnswered = { runId: questionRun.id, header: definition.header };

  await send('KIMI_SPAWN_FLOW');
  const childAddress = `${sessionId}/agents/`;
  const detail = await until('subagent runs', () => {
    failed();
    const runs = app.isles.store.views.agentDetail(id).runs;
    const parent = runs.find(
      (run) =>
        run.threadId === sessionId &&
        run.status === 'completed' &&
        run.items.some((item) => item.type === 'subagent' && item.text.includes('子代理')) &&
        run.items.some(
          (item) => item.type === 'agentMessage' && item.text.includes('KIMI_SUBAGENT_DONE'),
        ),
    );
    const child = runs.find(
      (run) =>
        run.threadId.startsWith(childAddress) &&
        run.status === 'completed' &&
        run.items.some(
          (item) => item.type === 'agentMessage' && item.text.includes('KIMI_CHILD_DONE'),
        ),
    );
    return parent && child ? { parent, child } : undefined;
  });
  report.subagent = {
    parentRunId: detail.parent.id,
    childThreadId: detail.child.threadId,
    childItems: detail.child.items.map((item) => item.type),
  };
  const usage = app.isles.store.agents.contextUsage(id);
  check(usage && usage.usedTokens > 0, 'Native context usage missing');
  report.contextUsage = usage;
  report.inferenceRequests = requests.length;
  report.passed = true;
  await writeFile(
    join(root, 'runs.json'),
    JSON.stringify(app.isles.store.views.agentDetail(id).runs, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
} finally {
  await app.close();
  provider.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    provider.close((error) => (error ? reject(error) : resolve())),
  );
  await writeFile(join(root, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
