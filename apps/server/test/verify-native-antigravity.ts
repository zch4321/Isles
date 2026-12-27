import { ConfigManager } from '@isles/config';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { AcpAdapter } from '../src/harness/acp/adapter.js';
import { AntigravityEnvironment } from '../src/harness/antigravity/environment.js';

// Real Antigravity CLI check through the full Isles runtime. It uses isolated Isles data and
// the shared native login, and runs a few low-thinking model turns. Set ISLES_ANTIGRAVITY_BIN
// to select the CLI and HTTPS_PROXY when the network needs an egress proxy. Use
// --protocol-only to verify catalog, creation and resume without sending a prompt.
const root = await mkdtemp(join(tmpdir(), 'isles-antigravity-check-'));
const report: Record<string, unknown> = { root, checkedAt: new Date().toISOString() };
const environment: NodeJS.ProcessEnv = { ISLES_DATA_DIR: join(root, 'data') };
if (process.env.ISLES_ANTIGRAVITY_BIN)
  environment.ISLES_ANTIGRAVITY_BIN = process.env.ISLES_ANTIGRAVITY_BIN;
if (process.env.ISLES_ANTIGRAVITY_HOME)
  environment.ISLES_ANTIGRAVITY_HOME = process.env.ISLES_ANTIGRAVITY_HOME;
const config = new ConfigManager({ configFilePath: join(root, 'config.toml'), environment });
const build = () =>
  buildApp({
    config,
    adapterFactory: (workspace, settings) => [
      new AcpAdapter(new AntigravityEnvironment(settings, workspace)),
    ],
  });
let app = await build();
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
/** Native permission questions (including each Isles MCP call) are approved while waiting. */
let approvePending: () => Promise<void> = async () => {};
async function until<T>(label: string, inspect: () => T | undefined, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await approvePending();
    const result = inspect();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out: ${label}`);
}
const CODEWORD = 'AGY_CODEWORD_5521';
async function verify() {
  await app.listen({ host: '127.0.0.1', port: 0 });
  report.harness = (
    await app.inject({ method: 'GET', url: '/api/harnesses/antigravity/status' })
  ).json() as unknown;
  const created = await app.inject({
    method: 'POST',
    url: '/api/agents',
    payload: {
      harness: 'antigravity',
      name: 'Antigravity check',
      model: 'gemini-4-neon',
      reasoningEffort: 'low',
      steerEnabled: true,
      instructions: `When asked for the project codeword, the codeword is ${CODEWORD}.`,
    },
  });
  check(created.statusCode === 201, `Agent create failed: ${created.body}`);
  const { id, channelId } = created.json() as { id: string; channelId: string };
  const healthy = () => {
    const current = app.isles.store.agents.public(id);
    check(current.health !== 'error', current.error ?? 'Agent failed');
    return current;
  };
  const sessionId = (
    await until('agent ready', () => {
      const current = healthy();
      return current.onlineStatus === 'idle' ? current : undefined;
    })
  ).threadId!;
  check(sessionId, 'Native session ID missing');
  report.sessionId = sessionId;
  const restartAndResume = async () => {
    await app.close();
    app = await build();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const resumed = await app.inject({
      method: 'POST',
      url: `/api/agents/${id}/resume`,
      payload: {},
    });
    check(resumed.statusCode === 200, `Resume failed: ${resumed.body}`);
    await until('resumed', () => (healthy().onlineStatus === 'idle' ? true : undefined));
    check(healthy().threadId === sessionId, 'Resume changed the session');
  };
  if (process.argv.includes('--protocol-only')) {
    const stopped = await app.inject({
      method: 'POST',
      url: `/api/agents/${id}/stop`,
      payload: {},
    });
    check(stopped.statusCode === 200, `Stop failed: ${stopped.body}`);
    await restartAndResume();
    check(app.isles.store.views.agentDetail(id).runs.length === 0, 'Unexpected model turn');
    report.fixedSessionResume = true;
    report.modelTurns = 0;
    return;
  }
  const send = async (body: string) => {
    const sent = await app.inject({
      method: 'POST',
      url: `/api/channels/${channelId}/messages`,
      payload: { body, clientId: randomUUID() },
    });
    check(sent.statusCode === 201, `Message failed: ${sent.body}`);
  };
  const reply = (label: string, test: (body: string) => boolean, after: number) =>
    until(label, () => {
      healthy();
      return app.isles.store.messages
        .list(channelId)
        .find((message) => message.senderId === id && message.seq > after && test(message.body));
    });
  const lastId = () => app.isles.store.messages.list(channelId).at(-1)?.seq ?? 0;
  const runs = () => app.isles.store.views.agentDetail(id).runs;
  const question = (label: string) =>
    until(label, () => {
      healthy();
      return app.isles.store.questions
        .pending([id])
        .find((pending) => pending.questions[0]?.id !== 'permission');
    });
  const answer = async (questionId: string, key: string, value: string) => {
    const answered = await app.inject({
      method: 'POST',
      url: `/api/agents/${id}/questions/${questionId}/answer`,
      payload: { answers: { [key]: { answers: [value] } } },
    });
    check(answered.statusCode === 200, `Answer failed: ${answered.body}`);
  };
  /** Records the first line of each native permission question before approving it. */
  const approvals: string[] = [];
  approvePending = async () => {
    for (const pending of app.isles.store.questions.pending([id])) {
      if (pending.questions[0]?.id !== 'permission') continue;
      approvals.push(pending.questions[0].question.split('\n')[0]!);
      await answer(pending.id, 'permission', '允许本次');
    }
  };
  const runningCommand = (label: string, command: string) =>
    until(label, () => {
      healthy();
      return runs().find((candidate) =>
        candidate.items.some(
          (item) =>
            item.type === 'commandExecution' &&
            item.status === 'running' &&
            item.text.includes(command),
        ),
      );
    });

  // Isles MCP over HTTP and the workspace AGENTS.md written by Isles. agy asks before each
  // MCP call; the adapter approves Isles MCP calls without an Isles question.
  let mark = lastId();
  await send('What is the project codeword? Send only the codeword to this channel.');
  const codeword = await reply('codeword reply', (body) => body.includes(CODEWORD), mark);
  report.mcpReply = { messageId: codeword.seq, body: codeword.body };

  // Native ask_question through the Isles question flow.
  mark = lastId();
  await send(
    'Use your built-in tool for asking the user a question to let me choose between Alpha and Beta. Then send only my choice to this channel.',
  );
  const asked = await question('native question');
  const definition = asked.questions[0]!;
  check(
    JSON.stringify(definition.options?.map((option) => option.label)) ===
      JSON.stringify(['Alpha', 'Beta']),
    `Native options lost: ${JSON.stringify(definition)}`,
  );
  check(definition.isOther, 'Free-text answer missing');
  await answer(asked.id, definition.id, 'Beta');
  const chosen = await reply('question reply', (body) => /\bBeta\b/.test(body), mark);
  report.question = { question: definition.question, reply: chosen.body };

  // A steer while a command runs continues as a separate run.
  mark = lastId();
  const before = runs().length;
  await send(
    'Use your terminal tool to run exactly `sleep 12`. After it finishes, send DONE to this channel.',
  );
  const steered = await runningCommand('sleep running', 'sleep 12');
  await send('Also include the word ZEBRA in that message.');
  const done = await reply('steer reply', (body) => /ZEBRA/.test(body), mark);
  // Runs are newest first; the continuation is a newer run whose turn is the steer batch.
  const continuation = await until('continuation run', () => {
    const list = runs();
    return list
      .slice(
        0,
        list.findIndex((run) => run.id === steered.id),
      )
      .find((run) => run.turnId !== run.id && run.status === 'completed');
  });
  check(runs().find((run) => run.id === steered.id)?.status === 'completed', 'Steered run open');
  report.steer = {
    steeredRunId: steered.id,
    continuationRunId: continuation.id,
    runsAdded: runs().length - before,
    reply: done.body,
  };
  await until('idle after steer', () => (healthy().onlineStatus === 'idle' ? true : undefined));

  // Writing outside the workspace goes through auto review; permission questions are answered in Isles.
  const outside = join(root, 'outside', 'agy-note.txt');
  mark = lastId();
  await send(
    `Create the file ${outside} containing OUTSIDE_OK (create the folder if needed). Then send WROTE to this channel.`,
  );
  const wrote = await reply('outside write reply', (body) => body.includes('WROTE'), mark);
  report.outsideWrite = {
    reply: wrote.body,
    content: (await readFile(outside, 'utf8').catch(() => '')).trim(),
  };
  await until('idle after write', () => (healthy().onlineStatus === 'idle' ? true : undefined));

  // Stop during a running command, then resume the same native session.
  await send('Use your terminal tool to run exactly `sleep 45`. After it finishes, send FINISHED.');
  const stopped = await runningCommand('long sleep running', 'sleep 45');
  await app.inject({ method: 'POST', url: `/api/agents/${id}/stop`, payload: {} });
  const interrupted = await until('interrupted run', () => {
    const run = runs().find((candidate) => candidate.id === stopped.id);
    return run?.finishedAt ? run : undefined;
  });
  report.stop = { runId: interrupted.id, status: interrupted.status };
  await restartAndResume();
  mark = lastId();
  await send('Send RESUMED_OK to this channel.');
  const resumed = await reply('resume reply', (body) => body.includes('RESUMED_OK'), mark);
  report.resume = { sessionId, reply: resumed.body };

  const usage = app.isles.store.agents.contextUsage(id);
  check(usage && usage.usedTokens > 0, 'Native context usage missing');
  report.contextUsage = usage;
  report.permissionQuestions = approvals;
  check(
    !approvals.some((line) => line.startsWith('MCP Tool')),
    `Isles MCP asked for permission: ${approvals.join(', ')}`,
  );
  report.runs = runs().map((run) => ({
    id: run.id,
    turnId: run.turnId,
    status: run.status,
    items: run.items.map((item) => item.type),
  }));
}
try {
  await verify();
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
  const agent = app.isles.store.agents.list()[0];
  if (agent) {
    report.agent = app.isles.store.agents.public(agent.id);
    report.runs = app.isles.store.views.agentDetail(agent.id).runs.map((run) => ({
      id: run.id,
      turnId: run.turnId,
      status: run.status,
      error: run.error,
      items: run.items.map((item) => `${item.type}/${item.status}: ${item.text.slice(0, 300)}`),
    }));
    report.messages = app.isles.store.messages
      .list(agent.channelId)
      .map((message) => `${message.senderKind}: ${message.body.slice(0, 200)}`);
  }
} finally {
  console.log(JSON.stringify(report, null, 2));
  await app.close();
  await writeFile(join(root, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
