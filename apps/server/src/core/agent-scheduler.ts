import type { IslesEvent, QuestionAnswer } from '@isles/contracts';
import type { HarnessRegistry } from '../harness/registry.js';
import type { HarnessSession } from '../harness/types.js';
import { HttpError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { MessageImages } from '../runtime/images.js';
import type { AgentWorkspace } from '../runtime/workspace.js';
import type { Store } from '../storage/store.js';
import { NativeActivities, type AgentHandle } from './native-activities.js';
import { InputDispatcher } from './input-dispatcher.js';

const NATIVE_CONFIGURATION = [
  'name',
  'role',
  'instructions',
  'model',
  'reasoningEffort',
  'permissions',
  'tools',
  'skills',
  'creatorName',
  'dangerFullAccess',
  'workspacePaths',
];

/** Owns the one native connection per Agent and coordinates all input admissions. */
export class AgentScheduler {
  private readonly handles = new Map<string, AgentHandle>();
  private readonly deleting = new Set<string>();
  private readonly resetting = new Set<string>();
  private readonly inboxTasks = new Map<string, Promise<void>>();
  private readonly log: Logger;
  private baseUrl: string | undefined;
  private closing = false;
  private unsubscribe: (() => void) | undefined;
  private attentionTimer: NodeJS.Timeout | undefined;

  private readonly activities: NativeActivities;
  private readonly delivery: InputDispatcher;
  constructor(
    private readonly store: Store,
    private readonly harnesses: HarnessRegistry,
    private readonly workspace: AgentWorkspace,
    images: MessageImages,
  ) {
    this.log = workspace.log.child({ module: 'agent-scheduler' });
    const kick = (id: string) => this.kick(id);
    const isClosing = () => this.closing;
    this.activities = new NativeActivities(store, harnesses, workspace.redactor, isClosing, kick);
    this.delivery = new InputDispatcher(
      store,
      harnesses,
      images,
      this.activities,
      workspace.redactor,
      this.log,
      isClosing,
      (id) => this.runnable(id),
      kick,
    );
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
      const current = this.running(agentId);
      if ((handle.controlRevision ?? 0) !== revision) throw new HttpError(409, conflict);
      return current;
    };
  }

  withInbox<T>(
    agentId: string,
    read: (checkCurrent: () => void, runId?: string) => Promise<T>,
  ): Promise<T> {
    const checkCurrent = this.controlGuard(agentId, 'Agent 的运行状态已更新，请重新读取消息');
    const handle = this.handle(agentId);
    // Capture at admission. Image loading can outlast the turn that requested the page.
    const reader = handle.active ?? handle.submitting?.active;
    // Reserve admission for the whole queued MCP read sequence, including between pages.
    handle.receiving = true;
    const previous = this.inboxTasks.get(agentId) ?? Promise.resolve();
    const operation = previous.then(() => {
      checkCurrent();
      return read(checkCurrent, reader?.run.id);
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
    if (handle.receiving || handle.interrupting) return;
    if (handle.active) {
      this.delivery.kickSteer(id, handle, handle.active);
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
  private async connect(id: string, handle: AgentHandle, previousSessionId?: string | null) {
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
          this.activities.event(id, handle, event);
      },
      question: (question) => {
        if (bound && connection && handle.session === connection)
          this.activities.question(id, handle, question);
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
  private async pump(id: string, handle: AgentHandle) {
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
        await this.delivery.turn(id, handle, handle.session, agent, claimed.run, claimed.input);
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
  private connectionExited(id: string, handle: AgentHandle, error: Error) {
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
    for (const active of this.activities.allActivities(handle))
      this.activities.finishActivity(
        handle,
        active,
        'unknown',
        this.workspace.redactor.text(error),
      );
    if (!this.closing && this.store.agents.get(id).control === 'running')
      this.store.agents.update(id, { health: 'error', error: this.workspace.redactor.text(error) });
  }
  answer(id: string, questionId: string, value: QuestionAnswer) {
    this.activities.answer(this.handles.get(id), id, questionId, value);
  }
  /** Request cancellation of the current main turn. Only a native event settles it. */
  async interrupt(id: string, expectedRunId?: string) {
    const agent = this.running(id);
    const handle = this.handle(id);
    const active = handle.active;
    const session = handle.session;
    if (!session || !active?.turnId || active.finished || active.run.threadId !== agent.threadId)
      throw new HttpError(409, '当前没有可中断的主回合，请查看执行记录');
    if (expectedRunId && expectedRunId !== active.run.id)
      throw new HttpError(409, '执行已切换，请核对当前回合');
    if (handle.interrupting) throw new HttpError(409, '正在中断当前回合');
    if (!this.harnesses.get(agent.harness).descriptor.capabilities.interrupt)
      throw new HttpError(409, '当前 Harness 仅支持停止整个 Agent');
    handle.interrupting = true;
    active.steerRejected = true;
    // Some adapters retire their input queue on interrupt. Rebind the same session at idle.
    handle.refresh = true;
    try {
      await session.interrupt(active.run.threadId, active.turnId);
      return {
        agentId: id,
        runId: active.run.id,
        status: this.store.runs.get(active.run.id).status,
      };
    } catch (error) {
      throw new HttpError(502, this.workspace.redactor.text(error));
    } finally {
      delete handle.interrupting;
      this.kick(id);
    }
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
    const activities = this.activities.allActivities(handle);
    const interruptions = activities.filter((active) => !active.finished && active.turnId);
    for (const active of activities)
      this.activities.finishActivity(handle, active, 'interrupted', 'Agent 已停止');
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
      handle.interrupting ||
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
  private async connectReplacement(
    id: string,
    handle: AgentHandle,
    previousSessionId: string | null,
  ) {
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
      const activities = this.activities.allActivities(handle);
      for (const active of activities) this.activities.flushOutput(active, 'interrupted');
      for (const active of activities)
        this.activities.finishActivity(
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
