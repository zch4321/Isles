import {
  answerQuestionSchema,
  questionDefinitionSchema,
  type IslesEvent,
  type MessageImage,
  type QuestionAnswer,
  type QuestionDefinition,
  type Run,
} from '@isles/contracts';
import type { HarnessRegistry } from '../harness/registry.js';
import {
  HarnessSubmissionRejected,
  HarnessImageInputUnsupported,
  type HarnessEvent,
  type HarnessQuestion,
  type HarnessRequestId,
  type HarnessSession,
  type HarnessInputImage,
  type HarnessTurnInput,
} from '../harness/types.js';
import { HttpError } from '../errors.js';
import type { Logger } from '../logging.js';
import { formatImageLabel, formatMessages, messageLabelsFor } from '../runtime/envelope.js';
import type { MessageImages } from '../runtime/images.js';
import { RunOutputBuffer } from '../runtime/output.js';
import type { AgentWorkspace } from '../runtime/workspace.js';
import type { AgentRecord, AttentionNotice, ClaimedChannel, Store } from '../storage/store.js';

interface Active {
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
class InputPreparationChanged extends Error {
  constructor() {
    super('消息投递状态已更新，仍待处理的消息保留在队列');
  }
}
interface Handle {
  startingTask?: boolean;
  workspacePaths?: string[];
  receiving?: boolean;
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

interface PreparedImage {
  channel: ClaimedChannel['channel'];
  seq: number;
  image: MessageImage;
  index: number;
  native: Omit<HarnessInputImage, 'label'>;
}

const NATIVE_CONFIGURATION = [
  'name',
  'role',
  'instructions',
  'model',
  'reasoningEffort',
  'permissions',
  'creatorName',
  'dangerFullAccess',
  'workspacePaths',
];

/** Owns the one native connection per Agent and coordinates all input admissions. */
export class AgentScheduler {
  private readonly handles = new Map<string, Handle>();
  private readonly deleting = new Set<string>();
  private readonly resetting = new Set<string>();
  private readonly inboxTasks = new Map<string, Promise<void>>();
  private readonly log: Logger;
  private baseUrl: string | undefined;
  private closing = false;
  private unsubscribe: (() => void) | undefined;
  private attentionTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Store,
    private readonly harnesses: HarnessRegistry,
    private readonly workspace: AgentWorkspace,
    private readonly images: MessageImages,
  ) {
    this.log = workspace.log.child({ module: 'agent-scheduler' });
  }

  private handle(id: string) {
    let handle = this.handles.get(id);
    if (!handle) {
      handle = { activities: new Map() };
      this.handles.set(id, handle);
    }
    return handle;
  }
  start(baseUrl: string) {
    this.assertOpen();
    this.baseUrl = baseUrl;
    this.unsubscribe ??= this.store.subscribe((event) => this.committed(event));
    this.store.attention.restoreExpired();
    this.scheduleAttentionExpiry();
    for (const agent of this.store.agents.list()) this.kick(agent.id);
  }

  private committed(event: IslesEvent) {
    if (this.closing) return;
    if (event.type === 'agent' && event.agentId) {
      const handle = this.handles.get(event.agentId);
      if (!handle) return;
      const needsRefresh = NATIVE_CONFIGURATION.some((key) => key in event.data);
      if (needsRefresh) handle.refresh = true;
      if (needsRefresh || 'steerEnabled' in event.data) this.kick(event.agentId);
    } else if (event.type === 'attention') {
      this.scheduleAttentionExpiry();
      if (event.agentId) this.kickPending(event.agentId);
    } else if (event.type === 'delivery' && event.data.status === 'pending' && event.agentId) {
      this.kickPending(event.agentId);
    } else if (
      event.channelId &&
      (event.type === 'message' || (event.type === 'channel' && event.data.paused === false))
    ) {
      for (const id of this.store.channels.memberIds(event.channelId)) this.kickPending(id);
    }
  }

  private kickPending(id: string) {
    if (this.runnable(id) && this.store.inputs.hasPendingMessages(id)) this.kick(id);
  }

  private scheduleAttentionExpiry() {
    clearTimeout(this.attentionTimer);
    if (this.closing) return;
    const next = this.store.attention.nextExpiry();
    if (next === null) return;
    this.attentionTimer = setTimeout(
      () => {
        this.store.attention.restoreExpired();
        this.scheduleAttentionExpiry();
      },
      Math.max(0, Date.parse(next) - Date.now()),
    );
    this.attentionTimer.unref();
  }

  assertOpen() {
    if (this.closing) throw new HttpError(503, 'Isles 正在关闭，请稍后重试');
  }

  assertReady() {
    this.assertOpen();
    if (!this.baseUrl) throw new HttpError(503, 'Isles 尚未监听本机端口');
  }

  isDeleting(id: string) {
    return this.deleting.has(id);
  }

  private async inputImagePaths(agent: AgentRecord, input: ClaimedChannel[]) {
    return this.images.materialize(
      agent,
      input.flatMap((entry) => entry.messages.flatMap((message) => message.images)),
    );
  }
  private async nativeImages(
    agent: AgentRecord,
    input: ClaimedChannel[],
  ): Promise<PreparedImage[]> {
    const paths = await this.inputImagePaths(agent, input);
    const images: PreparedImage[] = [];
    for (const entry of input)
      for (const message of entry.messages)
        for (const [index, image] of message.images.entries()) {
          const loaded = await this.images.load(image);
          images.push({
            channel: entry.channel,
            seq: message.seq,
            image,
            index,
            native: { id: image.id, path: paths.get(image.id)!, ...loaded },
          });
        }
    return images;
  }
  managed(id: string) {
    this.assertOpen();
    const agent = this.store.agents.get(id);
    if (agent.lifecycle === 'deleted') throw new HttpError(410, 'Agent 已删除，历史仅供查看');
    if (this.deleting.has(id)) throw new HttpError(409, 'Agent 正在删除，请等待操作完成');
    if (this.resetting.has(id)) throw new HttpError(409, 'Agent 正在新建会话，请等待操作完成');
    return agent;
  }
  running(agentId: string) {
    const agent = this.managed(agentId);
    if (agent.control !== 'running') throw new HttpError(409, '请先恢复 Agent');
    return agent;
  }

  controlGuard(agentId: string, conflict: string) {
    this.running(agentId);
    const handle = this.handle(agentId);
    const revision = handle.controlRevision ?? 0;
    return () => {
      this.running(agentId);
      if ((handle.controlRevision ?? 0) !== revision) throw new HttpError(409, conflict);
    };
  }

  withInbox<T>(agentId: string, read: (checkCurrent: () => void) => Promise<T>): Promise<T> {
    const checkCurrent = this.controlGuard(agentId, 'Agent 的运行状态已更新，请重新读取消息');
    const handle = this.handle(agentId);
    // Reserve admission for the whole queued MCP read sequence, including between pages.
    handle.receiving = true;
    const previous = this.inboxTasks.get(agentId) ?? Promise.resolve();
    const operation = previous.then(() => {
      checkCurrent();
      return read(checkCurrent);
    });
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    this.inboxTasks.set(agentId, settled);
    void settled.then(() => {
      if (this.inboxTasks.get(agentId) !== settled) return;
      this.inboxTasks.delete(agentId);
      delete handle.receiving;
      this.kick(agentId);
    });
    return operation;
  }
  private runnable(id: string) {
    const agent = this.store.agents.get(id);
    return (
      agent.lifecycle !== 'deleted' &&
      agent.control === 'running' &&
      agent.health !== 'error' &&
      !this.resetting.has(id) &&
      !this.deleting.has(id)
    );
  }
  kick(id: string) {
    if (this.closing || !this.baseUrl || !this.runnable(id)) return;
    const handle = this.handle(id);
    if (handle.receiving) return;
    if (handle.active) {
      this.kickSteer(id, handle, handle.active);
      return;
    }
    if (handle.task || handle.startingTask) return;
    // Claims made before the pump first yields can publish other committed events.
    handle.startingTask = true;
    handle.task = this.pump(id, handle).finally(() => {
      delete handle.task;
      // Also covers input that arrived after the pump decided to stop.
      if (
        this.closing ||
        !handle.session ||
        handle.steerTask ||
        handle.receiving ||
        (handle.refresh && handle.activities.size) ||
        !this.runnable(id)
      )
        return;
      if ((!handle.activities.size && handle.refresh) || this.store.inputs.hasPendingMessages(id))
        this.kick(id);
    });
    delete handle.startingTask;
  }
  private canSteer(id: string, handle: Handle, active: Active) {
    const agent = this.store.agents.get(id);
    return (
      !this.closing &&
      !this.deleting.has(id) &&
      handle.active === active &&
      !!handle.session &&
      !!active.turnId &&
      !active.steerRejected &&
      !handle.receiving &&
      JSON.stringify(agent.workspacePaths) === JSON.stringify(handle.workspacePaths) &&
      agent.steerEnabled &&
      this.runnable(id) &&
      this.harnesses.get(agent.harness).descriptor.capabilities.steer &&
      !this.store.runs.get(active.run.id).finishedAt
    );
  }
  private kickSteer(id: string, handle: Handle, active: Active) {
    if (handle.steerTask || active.steerTask || !this.canSteer(id, handle, active)) return;
    // Let native callbacks finish binding the initial turn before claiming more input.
    active.steerTask = Promise.resolve()
      .then(async () => {
        if (!this.canSteer(id, handle, active)) return;
        const client = handle.session!;
        const turnId = active.turnId!;
        const batch = this.store.steers.claim(id, active.run.id, turnId);
        if (!batch) return;
        const refs = batch.input.flatMap((entry) => entry.messages);
        active.steerBatchId = batch.id;
        active.steerSubmitted = false;
        try {
          let paths: Map<string, string>;
          try {
            paths = batch.input.some((entry) =>
              entry.messages.some((message) => message.images.length),
            )
              ? await this.inputImagePaths(this.store.agents.get(id), batch.input)
              : new Map();
          } catch (error) {
            if (!this.store.inputs.isRunInputPending(active.run.id, refs, batch.id))
              throw new InputPreparationChanged();
            throw new HarnessSubmissionRejected(this.workspace.redactor.text(error));
          }
          if (
            !this.canSteer(id, handle, active) ||
            handle.session !== client ||
            !this.store.inputs.isRunInputPending(active.run.id, refs, batch.id)
          )
            throw new InputPreparationChanged();
          const attention = this.store.attention.notices(id);
          const text = formatMessages(messageLabelsFor(this.store, id), batch.input, {
            imagePaths: paths,
            attention,
          });
          active.steerSubmitted = true;
          const response = await client.steer!({
            sessionId: active.run.threadId,
            expectedTurnId: turnId,
            batchId: batch.id,
            text,
          });
          const actual =
            this.store.runs.findNative(id, active.run.threadId, response.turnId) ??
            this.store.runs.observe(id, active.run.threadId, response.turnId);
          if (!actual.finishedAt) {
            if (
              handle.session === client &&
              !this.closing &&
              this.store.agents.get(id).control === 'running'
            )
              this.observe(id, handle, actual.threadId, response.turnId);
            else {
              const stopped = this.store.agents.get(id).control === 'stopped';
              this.store.runs.finish(
                actual.id,
                stopped ? 'interrupted' : 'unknown',
                'unknown',
                '原生连接已关闭，投递已确认',
              );
            }
          }
          this.store.steers.accept(batch.id, response.turnId, actual.id);
          this.store.attention.acknowledge(id, attention);
          this.log.debug(
            { agentId: id, runId: active.run.id, batchId: batch.id },
            'Steer accepted',
          );
        } catch (error) {
          const reason = this.workspace.redactor.text(error);
          if (error instanceof InputPreparationChanged) {
            this.store.steers.reject(batch.id, reason);
            return;
          }
          const context = { err: error, agentId: id, runId: active.run.id, batchId: batch.id };
          if (error instanceof HarnessSubmissionRejected) {
            this.log.warn(context, 'Steer rejected; messages return to the queue');
            this.store.steers.reject(batch.id, reason);
            // A turn may have ended before its completion notification arrived. Retry only
            // through the next normal turn, not repeatedly against this native turn.
            active.steerRejected = true;
          } else {
            this.log.error(context, 'Steer result is uncertain');
            this.store.steers.uncertain(batch.id, reason);
            if (
              !this.closing &&
              !this.deleting.has(id) &&
              handle.active === active &&
              handle.session === client &&
              this.store.agents.get(id).control === 'running'
            )
              this.store.agents.update(id, {
                health: 'error',
                error: `Steer 投递结果待核对：${reason}`,
              });
          }
        }
      })
      .finally(() => {
        delete active.steerBatchId;
        delete active.steerSubmitted;
        delete active.steerTask;
        delete handle.steerTask;
        delete handle.steering;
        if (this.store.inputs.hasPendingMessages(id) || (!handle.activities.size && handle.refresh))
          this.kick(id);
      });
    handle.steerTask = active.steerTask;
    handle.steering = active;
  }
  private async connect(id: string, handle: Handle, previousSessionId?: string | null) {
    const agent = this.store.agents.get(id);
    if ((agent.control !== 'running' && !this.resetting.has(id)) || this.closing) return;
    if (agent.threadCreationAttempted && !agent.threadId)
      throw new Error('原生 thread 创建结果不明，不能创建替代 thread；请核对原生记录。');
    const adapter = this.harnesses.get(agent.harness);
    if (agent.nativeHome !== adapter.nativeHome)
      throw new Error(
        `该 Agent 的原生会话位于 ${agent.nativeHome}，当前 ${adapter.descriptor.displayName} 目录是 ${adapter.nativeHome}，无法恢复原会话，也不会创建替代会话。`,
      );
    this.store.agents.update(id, {
      health: 'recovering',
      error: null,
    });
    handle.workspacePaths = [...agent.workspacePaths];
    await this.workspace.prepareWorkspace(agent);
    let connection: HarnessSession | undefined;
    let bound = false;
    const session = await adapter.connect(agent, this.baseUrl!, {
      connected: (value) => {
        connection = value;
        handle.session = value;
        if (
          this.closing ||
          (this.store.agents.get(id).control !== 'running' && !this.resetting.has(id))
        )
          void value
            .close()
            .catch((error: unknown) =>
              this.log.warn({ err: error, agentId: id }, 'Closing a stopped native session failed'),
            );
      },
      event: (event) => {
        if (
          (bound || event.type === 'context_usage') &&
          connection &&
          handle.session === connection
        )
          this.event(id, handle, event);
      },
      question: (question) => {
        if (bound && connection && handle.session === connection)
          this.question(id, handle, question);
      },
      exit: (error) => {
        if (connection && handle.session === connection) this.connectionExited(id, handle, error);
      },
    });
    if (connection !== session) throw new Error('Harness 未发布正确的原生连接');
    if (adapter.descriptor.capabilities.steer && !session.steer)
      throw new Error('Harness 声明支持 steer，但未提供投递方法');
    if (
      (this.store.agents.get(id).control !== 'running' && !this.resetting.has(id)) ||
      this.closing
    ) {
      await session.close();
      if (handle.session === session) delete handle.session;
      return;
    }
    if (handle.session !== session)
      throw new Error('原生连接已在启动期间退出，请恢复 Agent 后重试。');
    let sessionId: string;
    if (agent.threadId) {
      sessionId = await session.resumeSession(agent.threadId);
      if (sessionId !== agent.threadId) throw new Error('恢复返回了不同 thread，已拒绝继续执行。');
    } else {
      this.store.agents.update(id, { threadCreationAttempted: true });
      sessionId = await session.createSession((createdId) => {
        if (!createdId) throw new Error('Harness 返回了空的原生 session ID');
        if (createdId === previousSessionId)
          throw new Error('Harness 返回了原会话 ID，请检查原生会话创建接口。');
        const saved = this.store.agents.get(id).threadId;
        if (saved && saved !== createdId)
          throw new Error('Harness 试图替换已保存的原生 session 绑定');
        this.store.agents.update(id, { threadId: createdId });
      });
      if (sessionId !== this.store.agents.get(id).threadId)
        throw new Error('Harness 新建的 session 与已保存绑定不一致');
    }
    if (handle.session !== session)
      throw new Error('原生连接已在会话初始化期间退出，请恢复 Agent 后重试。');
    this.store.agents.update(id, {
      threadId: sessionId,
      lifecycle: 'active',
      health: 'ok',
      error: null,
    });
    bound = true;
    handle.rootSessionId = sessionId;
    handle.nativeSubagents = adapter.descriptor.capabilities.nativeSubagents;
    this.log.info(
      { agentId: id, harness: agent.harness, sessionId },
      agent.threadId ? 'Native session resumed' : 'Native session created',
    );
  }
  private async pump(id: string, handle: Handle) {
    try {
      while (!this.closing && this.runnable(id)) {
        if (handle.active || handle.submitting || handle.steerTask || handle.receiving) break;
        if (handle.retiring) {
          await handle.retiring;
          if (this.closing || !this.runnable(id)) break;
        }
        if (handle.refresh && handle.activities.size) break;
        if (handle.refresh && handle.session && !handle.activities.size) {
          // Reconnect through the adapter to reload settings and tools in the same session.
          const client = handle.session;
          delete handle.session;
          await client.close();
        }
        if (!handle.activities.size) delete handle.refresh;
        if (!handle.session) await this.connect(id, handle);
        // An edit during workspace preparation or initialization must reload guidance
        // before any queued input starts its first turn.
        if (handle.refresh && !handle.activities.size) continue;
        const agent = this.store.agents.get(id);
        if (
          handle.receiving ||
          !handle.session ||
          !agent.threadId ||
          !this.runnable(id) ||
          !this.store.inputs.hasPendingMessages(id)
        )
          break;
        const claimed = this.store.runs.start(id, agent.threadId);
        if (!claimed) break;
        await this.turn(id, handle, handle.session, agent, claimed.run, claimed.input);
      }
    } catch (error) {
      if (!this.closing && this.store.agents.get(id).control === 'running') {
        this.log.error({ err: error, agentId: id }, 'Agent stopped with an error');
        this.store.agents.update(id, {
          lifecycle: 'active',
          health: 'error',
          error: this.workspace.redactor.text(error),
        });
      } else this.log.debug({ err: error, agentId: id }, 'Native session ended while stopping');
      await handle.session?.close();
      delete handle.session;
      await handle.retiring;
    }
  }
  private activity(run: Run, turnId: string | null = run.turnId): Active {
    return { run, turnId, output: new RunOutputBuffer(), finished: false, requests: new Map() };
  }
  private activityKey(sessionId: string, turnId: string) {
    return JSON.stringify([sessionId, turnId]);
  }
  private allActivities(handle: Handle) {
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
  private observe(id: string, handle: Handle, sessionId: string, turnId: string) {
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
  private finishActivity(
    handle: Handle,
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
  private replay(id: string, handle: Handle, pending: NonNullable<Handle['submitting']>) {
    if (!handle.session || this.closing || this.store.agents.get(id).control !== 'running') return;
    for (const entry of pending.buffered)
      if ('event' in entry) this.event(id, handle, entry.event);
      else this.question(id, handle, entry.question);
  }

  private formatTurnInput(
    id: string,
    input: ClaimedChannel[],
    preparedImages: PreparedImage[],
    attention: AttentionNotice[],
  ) {
    const labels = messageLabelsFor(this.store, id);
    const images = preparedImages.map(({ channel, seq, image, index, native }) => ({
      ...native,
      label: formatImageLabel(labels, channel, { seq }, image, index),
    }));
    return {
      text: formatMessages(labels, input, { attention }),
      ...(images.length ? { images } : {}),
    };
  }

  private async turn(
    id: string,
    handle: Handle,
    client: HarnessSession,
    agent: AgentRecord,
    run: Run,
    input: ClaimedChannel[],
  ) {
    const active = this.activity(run, null);
    const refs = input.flatMap((entry) => entry.messages);
    active.submitStarted = false;
    const pending: NonNullable<Handle['submitting']> = { active, buffered: [] };
    handle.submitting = pending;
    try {
      let preparedImages: PreparedImage[] = [];
      try {
        if (input.some((entry) => entry.messages.some((message) => message.images.length)))
          preparedImages = await this.nativeImages(agent, input);
      } catch (error) {
        if (!this.store.inputs.isRunInputPending(run.id, refs)) throw new InputPreparationChanged();
        throw new HarnessSubmissionRejected(this.workspace.redactor.text(error));
      }
      if (active.finished || handle.session !== client || this.closing || !this.runnable(id))
        throw new HarnessSubmissionRejected('Agent 已停止，消息保留当前投递状态');
      if (!this.store.inputs.isRunInputPending(run.id, refs)) throw new InputPreparationChanged();
      let attention = this.store.attention.notices(id);
      const submission: HarnessTurnInput = {
        ...this.formatTurnInput(id, input, preparedImages, attention),
        sessionId: run.threadId,
        runId: run.id,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        workspace: agent.workspace,
        submissionState: (state) => {
          if (state === 'preparing') {
            active.submitStarted = false;
            return;
          }
          if (
            active.finished ||
            handle.session !== client ||
            this.closing ||
            !this.runnable(id) ||
            !this.store.inputs.isRunInputPending(run.id, refs)
          )
            throw new InputPreparationChanged();
          // Native adapters consume the envelope after this handoff notification.
          const currentAttention = this.store.attention.notices(id);
          if (JSON.stringify(currentAttention) !== JSON.stringify(attention)) {
            attention = currentAttention;
            Object.assign(submission, this.formatTurnInput(id, input, preparedImages, attention));
          }
          active.submitStarted = true;
        },
      };
      active.submitStarted = true;
      const response = await client.submit(submission);
      const existing = this.store.runs.findNative(id, run.threadId, response.turnId);
      if (existing && existing.id !== run.id)
        throw new Error('原生提交返回已记录的活动，请核对投递结果');
      this.store.runs.accept(run.id, response.turnId);
      this.store.attention.acknowledge(id, attention);
      active.turnId = response.turnId;
      active.run = this.store.runs.get(run.id);
      delete handle.submitting;
      if (
        !active.finished &&
        handle.session === client &&
        this.store.agents.get(id).control === 'running'
      ) {
        handle.activities.set(this.activityKey(run.threadId, response.turnId), active);
        handle.active = active;
        this.replay(id, handle, pending);
        this.kickSteer(id, handle, active);
      }
      this.log.info({ agentId: id, runId: run.id, turnId: response.turnId }, 'Input accepted');
    } catch (error) {
      delete handle.submitting;
      if (
        error instanceof InputPreparationChanged ||
        (active.submitStarted === false && !this.store.inputs.isRunInputPending(run.id, refs))
      ) {
        this.finishActivity(handle, active, 'interrupted', new InputPreparationChanged().message);
        return;
      }
      const rejected = error instanceof HarnessSubmissionRejected || active.submitStarted === false;
      this.log.error(
        { err: error, agentId: id, runId: run.id },
        rejected ? 'Input rejected' : 'Input result is uncertain',
      );
      this.finishActivity(
        handle,
        active,
        rejected ? 'failed' : 'unknown',
        this.workspace.redactor.text(error),
        error instanceof HarnessImageInputUnsupported ? agent.model : undefined,
      );
      this.replay(id, handle, pending);
      if (this.store.agents.get(id).control === 'running')
        this.store.agents.update(id, {
          health: 'error',
          error: this.workspace.redactor.text(error),
        });
    } finally {
      if (handle.submitting === pending) delete handle.submitting;
    }
  }
  private connectionExited(id: string, handle: Handle, error: Error) {
    this.log.error({ err: error, agentId: id }, 'Native process exited unexpectedly');
    const exited = handle.session;
    delete handle.session;
    if (exited) {
      const retiring = Promise.resolve()
        .then(() => exited.close())
        .catch((error: unknown) =>
          this.log.warn({ err: error, agentId: id }, 'Exited native session cleanup failed'),
        );
      handle.retiring = retiring;
      void retiring.then(() => {
        if (handle.retiring === retiring) delete handle.retiring;
      });
    }
    for (const active of this.allActivities(handle))
      this.finishActivity(handle, active, 'unknown', this.workspace.redactor.text(error));
    if (!this.closing && this.store.agents.get(id).control === 'running')
      this.store.agents.update(id, { health: 'error', error: this.workspace.redactor.text(error) });
  }
  private flushOutput(active: Active, status: 'completed' | 'interrupted' | 'failed') {
    if (active.finished) return;
    this.store.runs.updateItems(
      active.run.id,
      active.output.flush(status).map((item) => ({
        ...item,
        text: this.workspace.redactor.output(item.text),
      })),
    );
  }
  private event(id: string, handle: Handle, event: HarnessEvent) {
    if (!handle.session || this.closing) return;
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
        this.kickSteer(id, handle, active);
      }
      return;
    }
    if (event.type === 'turn_completed') {
      const error = event.error ? this.workspace.redactor.text(event.error) : null;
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
      { ...item, text: this.workspace.redactor.output(item.text) },
    ]);
  }
  private question(id: string, handle: Handle, request: HarnessQuestion) {
    const session = handle.session;
    if (!session) return;
    const agent = this.store.agents.get(id);
    const main = request.sessionId === agent.threadId;
    const capabilities = this.harnesses.get(agent.harness).descriptor.capabilities;
    if (main && handle.submitting && !this.closing && agent.control === 'running') {
      handle.submitting.buffered.push({ question: request });
      return;
    }
    const active =
      !this.closing &&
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
        header: this.workspace.redactor.text(q.header),
        question: this.workspace.redactor.text(q.question),
        options:
          q.options?.map((option) => ({
            label: this.workspace.redactor.text(option.label),
            description: this.workspace.redactor.text(option.description),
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
  answer(id: string, questionId: string, value: QuestionAnswer) {
    const answers = answerQuestionSchema.parse(value);
    const question = this.store.questions.get(questionId);
    const handle = this.handles.get(id);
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
      if (q.isSecret) response.answers.forEach((a) => this.workspace.redactor.add(a));
    }
    // The live connection/request identity is checked before responding. If it
    // closes afterwards, crash recovery marks any still pending question expired.
    handle.session.answer(requestId, answers);
    active.requests.delete(questionId);
    this.store.questions.answer(questionId, answers);
  }
  async stop(id: string) {
    this.managed(id);
    const handle = this.handle(id);
    handle.controlRevision = (handle.controlRevision ?? 0) + 1;
    await this.halt(id);
    this.log.info({ agentId: id }, 'Agent stopped');
  }
  /** Deletion uses the same interruption path while it blocks other management actions. */
  private async halt(id: string) {
    const agent = this.store.agents.get(id);
    this.store.agents.update(id, {
      lifecycle: 'active',
      control: 'stopped',
      ...(agent.health === 'recovering' ? { health: 'ok', error: null } : {}),
    });
    const handle = this.handles.get(id);
    if (!handle) return;
    const client = handle.session;
    // Fence native callbacks while every recorded activity is stopped together.
    delete handle.session;
    const activities = this.allActivities(handle);
    const interruptions = activities.filter((active) => !active.finished && active.turnId);
    for (const active of activities)
      this.finishActivity(handle, active, 'interrupted', '用户停止了 Agent');
    if (
      client &&
      this.harnesses.get(this.store.agents.get(id).harness).descriptor.capabilities.interrupt
    )
      await Promise.all(
        interruptions.map((active) =>
          Promise.race([
            client
              .interrupt(active.run.threadId, active.turnId!)
              .catch((error: unknown) =>
                this.log.warn(
                  { err: error, agentId: id, runId: active.run.id },
                  'Native interrupt failed',
                ),
              ),
            new Promise((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              timer.unref();
            }),
          ]),
        ),
      );
    await client?.close();
    await handle.retiring;
  }
  async resume(id: string) {
    let agent = this.managed(id);
    const handle = this.handle(id);
    if (agent.control === 'running' && (handle.activities.size || handle.submitting))
      throw new HttpError(409, 'Agent 正在执行，请先停止');
    const revision = (handle.controlRevision ?? 0) + 1;
    handle.controlRevision = revision;
    const current = () => {
      const agent = this.managed(id);
      if (handle.controlRevision !== revision)
        throw new HttpError(409, 'Agent 的运行状态已被其他操作更改，请重试');
      return agent;
    };
    await handle.task;
    await handle.steerTask;
    await handle.retiring;
    agent = current();
    if (agent.threadCreationAttempted && !agent.threadId)
      throw new HttpError(409, '原生 thread 创建结果不明，无法用新 thread 替代；请核对原生记录。');
    const client = handle.session;
    await client?.close();
    current();
    if (handle.session === client) delete handle.session;
    this.store.change(() => {
      this.store.deliveries.requeueUnsupportedImageDeliveries(id);
      this.store.agents.update(id, { control: 'running', health: 'recovering', error: null });
    });
    this.log.info({ agentId: id }, 'Agent resumed');
    this.kick(id);
  }
  /** User-requested replacement is serialized against every admission and management action. */
  async replaceSession(id: string) {
    this.assertReady();
    const agent = this.managed(id);
    const handle = this.handle(id);
    // Native initialization and outstanding turn cleanup must finish before their
    // connection can be replaced; the displayed status alone does not imply work.
    if (
      handle.task ||
      handle.startingTask ||
      handle.steerTask ||
      handle.submitting ||
      handle.receiving ||
      handle.activities.size ||
      this.store.runs.hasActive(id)
    )
      throw new HttpError(409, 'Agent 正在执行或初始化，请等待空闲后新建会话。');
    this.resetting.add(id);
    handle.controlRevision = (handle.controlRevision ?? 0) + 1;
    let task: Promise<void> | undefined;
    try {
      // Establish the boundary synchronously. Incoming messages now wait for the new session.
      this.store.agents.beginNewSession(id);
      task = this.connectReplacement(id, handle, agent.threadId);
      handle.task = task;
      await task;
    } finally {
      if (handle.task === task) delete handle.task;
      this.resetting.delete(id);
      if (
        !this.closing &&
        this.runnable(id) &&
        (handle.refresh || this.store.inputs.hasPendingMessages(id))
      )
        this.kick(id);
    }
  }
  private async connectReplacement(id: string, handle: Handle, previousSessionId: string | null) {
    try {
      await handle.retiring;
      const previous = handle.session;
      // Fence late events and exits from the old process before shutdown awaits native I/O.
      if (handle.session === previous) delete handle.session;
      await previous?.close();
      delete handle.refresh;
      if (this.closing) throw new Error('服务正在关闭，请启动后继续新建会话。');
      await this.connect(id, handle, previousSessionId);
      if (this.closing || !this.store.agents.get(id).threadId)
        throw new Error('新会话初始化尚未完成，请查看 Agent 状态。');
      this.store.agents.completeNewSession(id, previousSessionId);
      this.log.info(
        { agentId: id, previousSessionId, sessionId: this.store.agents.get(id).threadId },
        'Agent started a new native session',
      );
    } catch (error) {
      const reason = this.workspace.redactor.text(error);
      this.store.agents.update(id, {
        lifecycle: 'active',
        control: 'stopped',
        health: 'error',
        error: reason,
      });
      await handle.session?.close();
      delete handle.session;
      this.log.warn({ agentId: id, reason }, 'New native session initialization failed');
      throw new HttpError(503, reason);
    }
  }

  async remove<T>(id: string, suspendAccounts: () => void, finalize: () => Promise<T>) {
    this.managed(id);
    this.deleting.add(id);
    const handle = this.handle(id);
    handle.controlRevision = (handle.controlRevision ?? 0) + 1;
    try {
      suspendAccounts();
      await this.halt(id);
      await handle.task;
      await handle.steerTask;
      const deleted = await finalize();
      this.handles.delete(id);
      return deleted;
    } finally {
      this.deleting.delete(id);
    }
  }

  async close() {
    this.closing = true;
    this.unsubscribe?.();
    clearTimeout(this.attentionTimer);
    await Promise.all(this.inboxTasks.values());
    for (const [id, handle] of this.handles) {
      const activities = this.allActivities(handle);
      for (const active of activities) this.flushOutput(active, 'interrupted');
      for (const active of activities)
        this.finishActivity(
          handle,
          active,
          'unknown',
          '服务关闭时原生活动仍在执行，请恢复后查看原生状态',
        );
      if (activities.length && this.store.agents.get(id).control === 'running')
        this.store.agents.update(id, {
          health: 'error',
          error: '原生活动状态待核对，请恢复 Agent',
        });
    }
    await Promise.all(
      [...this.handles.values()].map(async (handle) => {
        const session = handle.session;
        delete handle.session;
        await session?.close();
        await handle.task?.catch((error: unknown) =>
          this.log.warn({ err: error }, 'Agent initialization ended during shutdown'),
        );
        await handle.steerTask;
        await handle.retiring;
      }),
    );
  }
}
