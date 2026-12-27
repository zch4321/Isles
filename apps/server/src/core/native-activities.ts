import {
  answerQuestionSchema,
  questionDefinitionSchema,
  type QuestionAnswer,
  type QuestionDefinition,
  type Run,
} from '@isles/contracts';
import type { HarnessRegistry } from '../harness/registry.js';
import type {
  HarnessEvent,
  HarnessQuestion,
  HarnessRequestId,
  HarnessSession,
} from '../harness/types.js';
import { HttpError, type Redactor } from '../errors.js';
import { RunOutputBuffer } from '../runtime/output.js';
import type { Store } from '../storage/store.js';

export interface Active {
  submitStarted?: boolean;
  run: Run;
  turnId: string | null;
  output: RunOutputBuffer;
  finished: boolean;
  requests: Map<string, HarnessRequestId>;
  steerTask?: Promise<void>;
  steerBatchId?: string;
  steerRejected?: boolean;
  steerSubmitted?: boolean;
}

export interface AgentHandle {
  startingTask?: boolean;
  workspacePaths?: string[];
  receiving?: boolean;
  interrupting?: boolean;
  session?: HarnessSession;
  rootSessionId?: string;
  nativeSubagents?: boolean;
  // An exited connection still owns its process until asynchronous cleanup finishes.
  retiring?: Promise<void>;
  active?: Active;
  activities: Map<string, Active>;
  submitting?: {
    active: Active;
    buffered: ({ event: HarnessEvent } | { question: HarnessQuestion })[];
  };
  steerTask?: Promise<void>;
  steering?: Active;
  task?: Promise<void>;
  // A newer stop/resume/delete supersedes a control request waiting on native I/O.
  controlRevision?: number;
  // Restart the idle native process so it reloads its MCP tool list.
  refresh?: boolean;
}

/** Bind native turn identities to stored runs. An adapter can also report background turns. */
export class NativeActivities {
  constructor(
    private readonly store: Store,
    private readonly harnesses: HarnessRegistry,
    private readonly redactor: Redactor,
    private readonly isClosing: () => boolean,
    private readonly kick: (id: string) => void,
  ) {}

  activity(run: Run, turnId: string | null = run.turnId): Active {
    return { run, turnId, output: new RunOutputBuffer(), finished: false, requests: new Map() };
  }
  activityKey(sessionId: string, turnId: string) {
    return JSON.stringify([sessionId, turnId]);
  }
  allActivities(handle: AgentHandle) {
    return [
      ...new Set([
        ...handle.activities.values(),
        ...(handle.submitting ? [handle.submitting.active] : []),
        ...(handle.steering?.steerBatchId &&
        this.store.steers.get(handle.steering.steerBatchId).status === 'pending'
          ? [handle.steering]
          : []),
      ]),
    ];
  }
  observe(id: string, handle: AgentHandle, sessionId: string, turnId: string) {
    const key = this.activityKey(sessionId, turnId);
    const existing = handle.activities.get(key);
    if (existing) return existing;
    const run =
      this.store.runs.findNative(id, sessionId, turnId) ??
      this.store.runs.observe(id, sessionId, turnId);
    if (run.finishedAt) return undefined;
    const active = this.activity(run, turnId);
    handle.activities.set(key, active);
    if (sessionId === this.store.agents.get(id).threadId) handle.active = active;
    return active;
  }
  finishActivity(
    handle: AgentHandle,
    active: Active,
    status: 'completed' | 'interrupted' | 'failed' | 'unknown',
    error: string | null = null,
    rejectedImageModel?: string,
  ) {
    if (active.submitStarted === false && rejectedImageModel === undefined)
      this.store.deliveries.requeueRunInput(active.run.id);
    if (active.steerBatchId && active.steerSubmitted === false)
      this.store.steers.reject(active.steerBatchId, '当前执行已结束，追加消息保留在队列');
    if (active.finished) {
      if (status === 'interrupted' || status === 'unknown')
        this.store.runs.finish(active.run.id, status, 'unknown', error);
      return;
    }
    this.flushOutput(active, status === 'unknown' ? 'failed' : status);
    this.store.runs.finish(
      active.run.id,
      status,
      status === 'failed' ? 'rejected' : 'unknown',
      error,
      rejectedImageModel,
    );
    active.finished = true;
    active.requests.clear();
    if (active.turnId)
      handle.activities.delete(this.activityKey(active.run.threadId, active.turnId));
    if (handle.active === active) delete handle.active;
  }
  replay(id: string, handle: AgentHandle, pending: NonNullable<AgentHandle['submitting']>) {
    if (!handle.session || this.isClosing() || this.store.agents.get(id).control !== 'running')
      return;
    for (const entry of pending.buffered)
      if ('event' in entry) this.event(id, handle, entry.event);
      else this.question(id, handle, entry.question);
  }
  flushOutput(active: Active, status: 'completed' | 'interrupted' | 'failed') {
    if (active.finished) return;
    this.store.runs.updateItems(
      active.run.id,
      active.output.flush(status).map((item) => ({
        ...item,
        text: this.redactor.output(item.text),
      })),
    );
  }
  event(id: string, handle: AgentHandle, event: HarnessEvent) {
    if (!handle.session || this.isClosing()) return;
    if (event.type === 'context_usage') {
      if (event.sessionId === this.store.agents.get(id).threadId)
        this.store.agents.recordContextUsage(id, event.sessionId, event.usage);
      return;
    }
    const main = event.sessionId === handle.rootSessionId;
    if (!main && !handle.nativeSubagents) return;
    if (main && handle.submitting) {
      handle.submitting.buffered.push({ event });
      return;
    }
    const turnId = event.turnId ?? (main ? handle.active?.turnId : undefined);
    if (!turnId) return;
    // Finished identities remain in storage, so late fragments cannot reopen an activity.
    const active =
      event.type === 'question_expired'
        ? handle.activities.get(this.activityKey(event.sessionId, turnId))
        : this.observe(id, handle, event.sessionId, turnId);
    if (!active || active.finished) return;
    if (event.type === 'turn_started') {
      if (main) {
        handle.active = active;
        this.kick(id);
      }
      return;
    }
    if (event.type === 'turn_completed') {
      const error = event.error ? this.redactor.text(event.error) : null;
      this.finishActivity(handle, active, event.status, error);
      if (main && event.status === 'failed')
        this.store.agents.update(id, { health: 'error', error: error ?? '原生活动失败' });
      this.kick(id);
      return;
    }
    if (event.type === 'question_expired') {
      for (const [questionId, requestId] of active.requests)
        if (requestId === event.requestId) {
          this.store.questions.expire(questionId);
          active.requests.delete(questionId);
        }
      return;
    }
    const item = active.output.update(event.item, event.append, event.type === 'item_delta');
    if (event.type === 'item_delta') return;
    this.store.runs.updateItems(active.run.id, [
      { ...item, text: this.redactor.output(item.text) },
    ]);
  }
  question(id: string, handle: AgentHandle, request: HarnessQuestion) {
    const session = handle.session;
    if (!session) return;
    const agent = this.store.agents.get(id);
    const main = request.sessionId === agent.threadId;
    const capabilities = this.harnesses.get(agent.harness).descriptor.capabilities;
    if (main && handle.submitting && !this.isClosing() && agent.control === 'running') {
      handle.submitting.buffered.push({ question: request });
      return;
    }
    const active =
      !this.isClosing() &&
      agent.control === 'running' &&
      capabilities.userQuestions &&
      (main || capabilities.nativeSubagents)
        ? this.observe(id, handle, request.sessionId, request.turnId)
        : undefined;
    if (!active || active.finished) {
      session.rejectQuestion(request.requestId, 'Native activity is unavailable');
      return;
    }
    const definitions: QuestionDefinition[] = request.questions.map((definition) => {
      const q = questionDefinitionSchema.parse(definition);
      return {
        ...q,
        header: this.redactor.text(q.header),
        question: this.redactor.text(q.question),
        options:
          q.options?.map((option) => ({
            label: this.redactor.text(option.label),
            description: this.redactor.text(option.description),
          })) ?? null,
      };
    });
    const questionId = this.store.questions.create(
      id,
      active.run.id,
      request.turnId,
      request.requestId,
      definitions,
    );
    active.requests.set(questionId, request.requestId);
  }
  answer(handle: AgentHandle | undefined, id: string, questionId: string, value: QuestionAnswer) {
    const answers = answerQuestionSchema.parse(value);
    const question = this.store.questions.get(questionId);

    const active =
      handle &&
      [...handle.activities.values()].find((activity) => activity.run.id === question.runId);
    const requestId = active?.requests.get(questionId);
    if (question.agentId !== id) throw new HttpError(404, '问题不存在');
    if (
      question.status !== 'pending' ||
      requestId === undefined ||
      !handle?.session ||
      !active ||
      this.store.agents.get(id).control !== 'running' ||
      this.store.runs.get(question.runId).finishedAt
    )
      throw new HttpError(409, '原生问题已失效，不能提交答案');
    if (
      Object.keys(answers.answers).length !== question.questions.length ||
      question.questions.some((q) => !answers.answers[q.id])
    )
      throw new HttpError(400, '请回答该请求中的所有问题');
    for (const q of question.questions) {
      questionDefinitionSchema.parse(q);
      const response = answers.answers[q.id]!;
      if (!q.multiSelect && response.answers.length !== 1)
        throw new HttpError(400, '该问题请选择一个答案');
      if (
        q.options &&
        !q.isOther &&
        response.answers.some((a) => !q.options!.some((o) => o.label === a))
      )
        throw new HttpError(400, '答案必须属于问题给出的选项');
      if (q.isSecret) response.answers.forEach((a) => this.redactor.add(a));
    }
    // The live connection/request identity is checked before responding. If it
    // closes afterwards, crash recovery marks any still pending question expired.
    handle.session.answer(requestId, answers);
    active.requests.delete(questionId);
    this.store.questions.answer(questionId, answers);
  }
}
