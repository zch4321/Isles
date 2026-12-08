import type { QuestionAnswer, RunItem } from '@isles/contracts';
import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import type { AgentRecord } from '../../storage/store.js';
import { additionalWorkspacePaths } from '../../runtime/workspace-paths.js';
import { permissionAllowed, permissionQuestions } from '../shared/permissions.js';
import {
  HarnessImageInputUnsupported,
  HarnessSubmissionRejected,
  type HarnessAdapter,
  type HarnessCatalog,
  type HarnessContextUsage,
  type HarnessHandlers,
  type HarnessRequestId,
  type HarnessSession,
  type HarnessSteerInput,
  type HarnessTurnInput,
} from '../types.js';
import { KimiWebCatalog } from './web-catalog.js';
import {
  KimiWebClient,
  KimiWebError,
  type KimiWebClientFactory,
  type KimiWebConnection,
} from './web-client.js';
import type { KimiWebEnvironment } from './web-environment.js';
import {
  kimiAgentRefSchema,
  kimiFrameSchema,
  kimiInteractionSchema,
  kimiItemSchema,
  kimiModelsSchema,
  kimiPlanReviewSchema,
  kimiPromptSchema,
  kimiPromptsSchema,
  kimiSessionSchema,
  kimiText,
  kimiTurnSchema,
  kimiWorkspaceSchema,
  type KimiFrame,
  type KimiInteraction,
  type KimiItem,
  type KimiSession,
  type KimiTurn,
} from './web-protocol.js';

const INPUT_CONFIRMATION_MS = 60_000;
const MAIN = 'main';
/** Native refusals returned before a prompt is admitted. */
const REFUSALS = [
  40001, 40110, 40111, 40112, 40113, 40401, 40407, 40926, 40930, 40931, 40932, 40943,
];
/** The interaction already ended natively or no longer exists. */
const SETTLED = [40404, 40902];

interface PendingInput {
  id: string;
  accepted?: { turnId: string };
  cancelled?: boolean;
  promise: Promise<{ turnId: string }>;
  resolve(value: { turnId: string }): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}
/** Main-agent work from one submission until its native continuations end. */
interface Turn {
  id?: string;
  phases: Set<string>;
  admitting: number;
  cancelling?: boolean;
  inputs: Map<string, PendingInput>;
}
interface ItemState {
  item: KimiItem;
  ended: boolean;
  /** Patches that arrived before item.started; native frames are not strictly ordered. */
  early?: Record<string, unknown>[];
  status?: RunItem['status'];
}
/** One native turn of one agent, published as one platform activity. */
interface Activity {
  agentId: string;
  turnId: string;
  items: Map<string, ItemState>;
  ended?: { status: 'completed' | 'interrupted' | 'failed'; error: string | null };
}
interface AgentState {
  parent?: { agentId: string; turnId: string; toolCallId: string; since: number };
  current?: string;
  /** Child identity learned from the parent tool call; later full items may omit it. */
  name?: string | undefined;
  model?: string | undefined;
}
interface PendingInteraction {
  native: KimiInteraction;
  agentId: string;
  turnId: string;
  labels?: string[];
  permission?: boolean;
}

export class KimiWebAdapter implements HarnessAdapter {
  readonly catalog: HarnessCatalog;
  private readonly factory: KimiWebClientFactory;
  constructor(
    readonly environment: KimiWebEnvironment,
    catalog?: HarnessCatalog,
    factory?: KimiWebClientFactory,
  ) {
    this.factory = factory ?? ((...args) => new KimiWebClient(...args));
    this.catalog = catalog ?? new KimiWebCatalog(environment, this.factory);
  }
  get descriptor() {
    return this.environment.descriptor;
  }
  get nativeHome() {
    return this.environment.home;
  }
  invalidate() {
    this.environment.invalidate();
    this.catalog.invalidate?.();
  }
  async connect(agent: AgentRecord, baseUrl: string, handlers: HarnessHandlers) {
    const session = new KimiWebSession(agent, baseUrl, this.environment, this.factory, handlers);
    handlers.connected(session);
    try {
      await session.prepare();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
}

class KimiWebSession implements HarnessSession {
  private readonly workspacePaths: string[];
  private client?: KimiWebConnection;
  private sessionId?: string;
  private active: Turn | undefined;
  private closing?: Promise<void>;
  private stopped = false;
  private exitReported = false;
  private mainModel?: string;
  private readonly agents = new Map<string, AgentState>();
  private readonly activities = new Map<string, Activity>();
  /** Turns that ended before this connection; later corrections stay native. */
  private readonly history = new Set<string>();
  private readonly interactions = new Map<string, PendingInteraction>();
  private readonly settled = new Set<string>();
  private readonly owned = new Set<string>();
  private readonly admissions = new Set<Promise<unknown>>();
  /** Frames apply in arrival order, including the authoritative read at each turn end. */
  private queue: Promise<void> = Promise.resolve();
  private contextUsage?: HarnessContextUsage;
  constructor(
    private readonly agent: AgentRecord,
    private readonly baseUrl: string,
    private readonly environment: KimiWebEnvironment,
    private readonly factory: KimiWebClientFactory,
    private readonly handlers: HarnessHandlers,
  ) {
    this.workspacePaths = additionalWorkspacePaths(agent, environment.workspace.sharedDir);
  }
  async prepare() {
    const env = await this.environment.prepare(this.agent, this.baseUrl);
    if (this.stopped) throw new Error('Kimi Code 连接已停止');
    await this.environment.learnSecrets();
    if (this.stopped) throw new Error('Kimi Code 连接已停止');
    const executable = await this.environment.executable();
    if (this.stopped) throw new Error('Kimi Code 连接已停止');
    this.environment.requireProtocol(executable);
    this.client = this.factory(
      executable,
      this.agent.workspace,
      env,
      {
        event: (frame) => this.frame(frame),
        exit: (error) => this.fail(error),
      },
      this.environment.redactor,
      this.environment.log.child({ agentId: this.agent.id }),
    );
    if (this.stopped) {
      await this.client.close();
      throw new Error('Kimi Code 连接已停止');
    }
    await this.client.start();
    if (this.stopped) {
      await this.client.close();
      throw new Error('Kimi Code 连接已停止');
    }
  }
  private native() {
    if (!this.client || this.stopped) throw new Error('Kimi Code 连接已关闭');
    return this.client;
  }
  /** Cleanup requests still reach the owned server while the session closes. */
  private cleanup() {
    if (!this.client) throw new Error('Kimi Code 连接已关闭');
    return this.client;
  }
  private path(suffix = '') {
    return `/api/v1/sessions/${encodeURIComponent(this.sessionId!)}/${suffix}`;
  }
  /** Keep the workspace's additional directories current and trust its project configuration. */
  private async prepareWorkspace(id: string) {
    const workspace = kimiWorkspaceSchema.parse(
      await this.native().request('PATCH', `/api/v1/workspaces/${encodeURIComponent(id)}`, {
        additional_dirs: this.workspacePaths,
      }),
    );
    await this.verifyRoot(workspace.root, 'Kimi Code 工作目录与 Agent 不一致');
    await this.native().request('POST', `/api/v1/workspaces/${encodeURIComponent(id)}/trust`);
  }
  private async verifyRoot(root: string | undefined, message: string) {
    if (!root || (await realpath(root)) !== (await realpath(this.agent.workspace)))
      throw new Error(message);
  }
  async createSession(onCreated: (sessionId: string) => void) {
    const workspace = kimiWorkspaceSchema.parse(
      await this.native().request('POST', '/api/v1/workspaces', {
        root: this.agent.workspace,
        additional_dirs: this.workspacePaths,
        idempotency_key: `isles-${this.agent.id}`,
      }),
    );
    await this.prepareWorkspace(workspace.id);
    const session = kimiSessionSchema.parse(
      await this.native().request('POST', '/api/v1/sessions', {
        workspace_id: workspace.id,
        title: this.agent.name,
        metadata: { isles_agent_id: this.agent.id },
        agent_config: this.configuration(),
      }),
    );
    this.sessionId = session.id;
    onCreated(session.id);
    await this.bind(session);
    return session.id;
  }
  async resumeSession(sessionId: string) {
    const session = kimiSessionSchema.parse(
      await this.native().request('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`),
    );
    if (session.id !== sessionId) throw new Error('Kimi Code 恢复返回了不同 session');
    await this.prepareWorkspace(session.workspace_id);
    this.sessionId = sessionId;
    await this.bind(session);
    return sessionId;
  }
  private async bind(session: KimiSession) {
    await this.verifyRoot(
      session.workspace_root ?? session.cwd,
      'Kimi Code session 的工作目录与 Agent 不一致',
    );
    const prompts = kimiPromptsSchema.parse(
      await this.native().request('GET', this.path('prompts')),
    );
    for (const prompt of [
      ...prompts.queued,
      ...(prompts.active?.status === 'blocked' ? [prompts.active] : []),
    ]) {
      if (!this.isOwnedPrompt(prompt))
        throw new Error('Kimi Code 原生会话有待处理输入，请先核对原生收件箱');
      await this.abortPrompt(prompt.prompt_id);
    }
    if (prompts.active && prompts.active.status !== 'blocked')
      throw new Error('Kimi Code 原生会话正在执行，请等待原执行结束');
    const current = kimiSessionSchema.parse(
      await this.native().request('GET', `/api/v1/sessions/${encodeURIComponent(session.id)}`),
    );
    if (current.activity === 'turn')
      throw new Error('Kimi Code 原生会话正在执行，请等待原执行结束');
    await this.native().request('POST', this.path('profile'), {
      agent_config: this.configuration(),
    });
    this.agents.set(MAIN, {});
    await this.native().subscribe(this.sessionId!);
  }
  private isOwnedPrompt(prompt: z.infer<typeof kimiPromptSchema>) {
    const prefix = `isles-${this.agent.id}-`;
    return (
      prompt.prompt_id.startsWith(prefix) &&
      z.uuid().safeParse(prompt.prompt_id.slice(prefix.length)).success
    );
  }
  private promptId(id: string) {
    return `isles-${this.agent.id}-${id}`;
  }
  private configuration() {
    return {
      permission_mode: 'yolo',
      ...(this.agent.model === 'default' ? {} : { model: this.agent.model }),
      ...(this.agent.reasoningEffort === 'default' ? {} : { thinking: this.agent.reasoningEffort }),
    };
  }
  private async supportsImage(model: string): Promise<boolean | undefined> {
    try {
      const selected = model === 'default' ? this.mainModel : model;
      const models = kimiModelsSchema.parse(await this.native().request('GET', '/api/v1/models'));
      const capabilities = models.items.find((entry) => entry.model === selected)?.capabilities;
      return capabilities?.includes('image_in');
    } catch (error) {
      this.environment.log.warn(
        { error: this.environment.redactor.text(error) },
        'Kimi Code image capability lookup failed',
      );
      return undefined;
    }
  }
  async submit(input: HarnessTurnInput) {
    input.submissionState?.('preparing');
    if (
      this.stopped ||
      this.active ||
      input.sessionId !== this.sessionId ||
      input.workspace !== this.agent.workspace ||
      input.model !== this.agent.model ||
      input.reasoningEffort !== this.agent.reasoningEffort
    )
      throw new HarnessSubmissionRejected('Kimi Code 输入与当前会话配置不一致');
    const supported = input.images?.length ? await this.supportsImage(input.model) : undefined;
    if (this.stopped || this.active)
      throw new HarnessSubmissionRejected('Kimi Code 输入与当前会话配置不一致');
    if (supported === false)
      throw new HarnessImageInputUnsupported(
        '当前 Kimi Code 模型不支持图片输入，请选择支持图片输入的模型并恢复 Agent',
      );
    const prompts = kimiPromptsSchema.parse(
      await this.native().request('GET', this.path('prompts')),
    );
    if (this.stopped || this.active || prompts.active || prompts.queued.length)
      throw new HarnessSubmissionRejected('Kimi Code 原生会话有待处理输入，请等待原执行结束');
    const promptId = this.promptId(input.runId);
    if (this.owned.has(promptId)) throw new HarnessSubmissionRejected('Kimi Code 输入批次已投递');
    input.submissionState?.('submitting');
    const active: Turn = { inputs: new Map(), phases: new Set(), admitting: 0 };
    this.active = active;
    return this.send(active, 'prompts', promptId, [
      { type: 'text', text: input.text },
      ...(input.images ?? []).flatMap((image) => [
        { type: 'text', text: image.label },
        { type: 'image', name: image.label, source: { kind: 'path', path: image.path } },
      ]),
    ]);
  }
  async steer(input: HarnessSteerInput) {
    const active = this.active;
    if (
      this.stopped ||
      input.sessionId !== this.sessionId ||
      !active?.id ||
      active.cancelling ||
      active.id !== input.expectedTurnId ||
      this.activities.get(`${MAIN}:${active.id}`)?.ended
    )
      throw new HarnessSubmissionRejected('Kimi Code 当前执行已结束，追加消息进入下一轮');
    // Native steer joins the running turn at its next step boundary, usually as the
    // opener of a continuation turn; an idle session starts that turn directly.
    return this.send(active, 'steer', this.promptId(input.batchId), [
      { type: 'text', text: input.text },
    ]);
  }
  private async send(active: Turn, endpoint: 'prompts' | 'steer', id: string, content: unknown[]) {
    if (this.owned.has(id)) throw new HarnessSubmissionRejected('Kimi Code 输入批次已投递');
    let resolve!: PendingInput['resolve'];
    let reject!: PendingInput['reject'];
    const promise = new Promise<{ turnId: string }>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void promise.catch(() => {});
    const pending: PendingInput = {
      id,
      resolve,
      reject,
      promise,
      timer: setTimeout(
        () => this.fail(new Error('Kimi Code 输入接收确认超时，结果待核对')),
        INPUT_CONFIRMATION_MS,
      ),
    };
    active.inputs.set(id, pending);
    this.owned.add(id);
    active.admitting++;
    let admitted = false;
    const admission = (async () => {
      const result = kimiPromptSchema.parse(
        await this.native().request('POST', this.path(endpoint), {
          prompt_id: id,
          content,
          metadata: { isles_agent_id: this.agent.id },
        }),
      );
      if (result.prompt_id !== id) throw new Error('Kimi Code 输入确认的身份无效，结果待核对');
      admitted = true;
      // The user_message item confirms consumption and names the consuming turn.
    })();
    this.admissions.add(admission);
    try {
      await admission;
      return await pending.promise;
    } catch (error) {
      if (pending.accepted) return pending.accepted;
      if (pending.cancelled) throw error;
      clearTimeout(pending.timer);
      const refused =
        !admitted &&
        (error instanceof HarnessSubmissionRejected ||
          (error instanceof KimiWebError && REFUSALS.includes(error.code)));
      const reason = refused
        ? new HarnessSubmissionRejected(this.environment.redactor.text(error))
        : this.error(error);
      pending.reject(reason);
      if (refused) {
        active.inputs.delete(id);
        this.owned.delete(id);
        this.finish(active);
      } else this.fail(reason);
      throw reason;
    } finally {
      this.admissions.delete(admission);
      active.admitting--;
      this.finish(active);
    }
  }
  private frame(value: unknown) {
    if (this.stopped || !this.sessionId) return;
    // Global session and workspace frames carry no session_id at the top level.
    if ((value as { session_id?: unknown } | null)?.session_id !== this.sessionId) return;
    this.queue = this.queue
      .then(async () => {
        const frame = kimiFrameSchema.parse(value);
        if (!this.stopped && this.agents.has(frame.agent_id)) await this.consume(frame);
      })
      .catch((error: unknown) =>
        this.fail(
          error instanceof z.ZodError ? new Error('Kimi Code 原生事件格式无效') : this.error(error),
        ),
      );
  }
  private async consume(frame: KimiFrame) {
    const agentId = frame.agent_id;
    switch (frame.type) {
      case 'agent':
        if (agentId === MAIN) {
          const agent = z.object({ model: z.string().optional() }).passthrough().parse(frame);
          if (agent.model) this.mainModel = agent.model;
        }
        return;
      case 'context':
        if (agentId === MAIN) {
          const context = z
            .object({
              context_tokens: z.number().int().nonnegative(),
              max_context_tokens: z.number().int().nonnegative().optional(),
            })
            .passthrough()
            .parse(frame);
          this.reportContext(context.context_tokens, context.max_context_tokens);
        }
        return;
      case 'turns':
        for (const turn of z.array(kimiTurnSchema).parse(frame.turns))
          await this.snapshot(agentId, turn);
        return;
      case 'turn.started':
        this.activity(agentId, kimiTurnSchema.parse(frame.turn).turn_id);
        return;
      case 'turn.ended':
        await this.endTurn(agentId, kimiTurnSchema.parse(frame.turn));
        return;
      case 'item.started':
      case 'item.ended':
        this.upsert(
          agentId,
          z.string().min(1).parse(frame.turn_id),
          kimiItemSchema.parse(frame.item),
          frame.type === 'item.ended',
        );
        return;
      case 'item.updated': {
        const update = z
          .object({
            turn_id: z.string().min(1),
            item_id: z.string().min(1),
            set: z.record(z.string(), z.unknown()),
          })
          .passthrough()
          .parse(frame);
        this.patch(agentId, update.turn_id, update.item_id, update.set);
        return;
      }
      case 'item.delta': {
        const delta = z
          .object({
            turn_id: z.string().min(1),
            item_id: z.string().min(1),
            field: z.string(),
            delta: z.string(),
          })
          .passthrough()
          .parse(frame);
        this.delta(agentId, delta.turn_id, delta.item_id, delta.field, delta.delta);
        return;
      }
      case 'item.removed': {
        const removed = z
          .object({ turn_id: z.string().min(1), item_id: z.string().min(1) })
          .passthrough()
          .parse(frame);
        const activity = this.activities.get(`${agentId}:${removed.turn_id}`);
        const state = activity?.items.get(removed.item_id);
        if (!activity || activity.ended || !state || state.ended) return;
        state.ended = true;
        state.status = 'interrupted';
        this.publish(activity, state, 'item');
        return;
      }
      case 'interaction':
        this.interaction(agentId, kimiInteractionSchema.parse(frame));
        return;
    }
  }
  /** Return the live activity, starting it when this connection first observes the turn. */
  private activity(agentId: string, turnId: string): Activity | undefined {
    const key = `${agentId}:${turnId}`;
    const known = this.activities.get(key);
    if (known || this.history.has(key)) return known;
    const activity: Activity = { agentId, turnId, items: new Map() };
    this.activities.set(key, activity);
    this.agents.get(agentId)!.current = turnId;
    this.expireInteractions(
      [...this.interactions]
        .filter(([, owner]) => owner.agentId === agentId && owner.turnId !== turnId)
        .map(([id]) => id),
    );
    if (agentId === MAIN) {
      const active: Turn = (this.active ??= {
        inputs: new Map(),
        phases: new Set(),
        admitting: 0,
      });
      active.phases.add(turnId);
      active.id = turnId;
    }
    this.handlers.event({ type: 'turn_started', sessionId: this.address(agentId), turnId });
    return activity;
  }
  /** Replay turns of a newly received child; earlier turns and main history stay native. */
  private async snapshot(agentId: string, turn: KimiTurn) {
    const key = `${agentId}:${turn.turn_id}`;
    if (this.activities.has(key) || this.history.has(key)) return;
    const since = this.agents.get(agentId)?.parent?.since;
    const started = turn.started_at === undefined ? NaN : Date.parse(turn.started_at);
    const replay =
      turn.status === 'running' ||
      (since !== undefined && (Number.isNaN(since) || Number.isNaN(started) || started >= since));
    if (!replay) {
      this.history.add(key);
      return;
    }
    if (!this.activity(agentId, turn.turn_id)) return;
    this.settleItems(agentId, turn);
    if (turn.status === 'ended') await this.endTurn(agentId, turn, true);
  }
  private settleItems(agentId: string, turn: KimiTurn) {
    for (const item of turn.items ?? []) {
      const parsed = kimiItemSchema.parse(item);
      this.upsert(agentId, turn.turn_id, parsed, parsed.status === 'ended');
    }
  }
  /** Reading turns flushes items the server still buffers; frames may trail turn.ended. */
  private async readTurn(agentId: string, turnId: string) {
    try {
      const page = z
        .object({ turns: z.array(kimiTurnSchema) })
        .passthrough()
        .parse(
          await this.native().request(
            'GET',
            this.path(`agents/${encodeURIComponent(agentId)}/turns?page_size=5`),
          ),
        );
      return page.turns.find((turn) => turn.turn_id === turnId);
    } catch (error) {
      if (!this.stopped)
        this.environment.log.warn(
          { error: this.environment.redactor.text(error), turnId },
          'Kimi Code turn read failed',
        );
      return undefined;
    }
  }
  private async endTurn(agentId: string, turn: KimiTurn, settled = false) {
    const activity = this.activity(agentId, turn.turn_id);
    if (!activity || activity.ended) return;
    if (!settled) {
      const read = await this.readTurn(agentId, turn.turn_id);
      if (this.stopped || activity.ended) return;
      if (read) this.settleItems(agentId, read);
    }
    const status =
      turn.outcome === 'interrupted'
        ? 'interrupted'
        : turn.outcome === 'failed'
          ? 'failed'
          : 'completed';
    activity.ended = {
      status,
      error:
        status === 'failed'
          ? this.error(turn.error?.message ?? `Kimi Code 执行失败（${turn.end_reason ?? 'error'}）`)
              .message
          : null,
    };
    // Native item and turn frames are not strictly ordered; settle unfinished items here.
    for (const state of activity.items.values())
      if (!state.ended) {
        state.ended = true;
        state.status = status;
        this.publish(activity, state, 'item');
      }
    this.expireInteractions(
      [...this.interactions]
        .filter(([, owner]) => owner.agentId === agentId && owner.turnId === turn.turn_id)
        .map(([id]) => id),
    );
    if (agentId === MAIN && this.active) this.finish(this.active);
    this.handlers.event({
      type: 'turn_completed',
      sessionId: this.address(agentId),
      turnId: turn.turn_id,
      ...activity.ended,
    });
  }
  private upsert(agentId: string, turnId: string, item: KimiItem, ended: boolean) {
    const activity = this.activity(agentId, turnId);
    if (!activity || activity.ended) return;
    const known = activity.items.get(item.item_id);
    if (known?.ended && (!ended || JSON.stringify(known.item) === JSON.stringify(item))) return;
    const state: ItemState = { item: { ...item }, ended };
    // item.ended is authoritative; earlier patches only refine a stale item.started.
    if (!ended) for (const patch of known?.early ?? []) Object.assign(state.item, patch);
    activity.items.set(item.item_id, state);
    if (item.type === 'user_message') {
      if (agentId === MAIN) this.acceptPrompts(turnId, item);
      return;
    }
    if (item.type === 'tool_call') this.registerChildren(agentId, turnId, state.item);
    this.publish(activity, state, 'item');
  }
  private patch(agentId: string, turnId: string, itemId: string, set: Record<string, unknown>) {
    const activity = this.activity(agentId, turnId);
    if (!activity || activity.ended) return;
    const state = activity.items.get(itemId);
    if (!state) {
      activity.items.set(itemId, {
        item: { type: 'pending', item_id: itemId },
        ended: false,
        early: [set],
      });
      return;
    }
    if (state.ended) return;
    if (state.item.type === 'pending') {
      state.early!.push(set);
      return;
    }
    Object.assign(state.item, set);
    if (state.item.type === 'tool_call') this.registerChildren(agentId, turnId, state.item);
    this.publish(activity, state, 'item_delta');
  }
  private delta(agentId: string, turnId: string, itemId: string, field: string, delta: string) {
    const activity = this.activities.get(`${agentId}:${turnId}`);
    const state = activity?.items.get(itemId);
    // item.started and item.ended carry the full item; a delta needs its base.
    if (!activity || activity.ended || !state || state.ended || state.item.type === 'pending')
      return;
    const previous = state.item[field];
    state.item[field] = (typeof previous === 'string' ? previous : '') + delta;
    const text = field === 'text' && ['assistant_message', 'reasoning'].includes(state.item.type);
    this.publish(activity, state, 'item_delta', text ? delta : undefined);
  }
  private acceptPrompts(turnId: string, item: KimiItem) {
    const active = this.active;
    if (!active) return;
    const ids = z.array(z.string()).safeParse(item.prompt_ids);
    for (const id of ids.success && ids.data.length ? ids.data : [item.item_id]) {
      const pending = active.inputs.get(id);
      if (!pending || pending.accepted || pending.cancelled) continue;
      pending.accepted = { turnId };
      clearTimeout(pending.timer);
      pending.resolve(pending.accepted);
    }
    this.finish(active);
  }
  private registerChildren(agentId: string, turnId: string, item: KimiItem) {
    const refs = z.array(kimiAgentRefSchema).safeParse(item.agent_refs);
    if (!refs.success) return;
    for (const ref of refs.data) {
      if ((ref.role !== undefined && ref.role !== 'child') || ref.agent_id === MAIN) continue;
      if (this.agents.has(ref.agent_id)) continue;
      this.agents.set(ref.agent_id, {
        parent: {
          agentId,
          turnId,
          toolCallId: item.item_id,
          since: Date.parse(String(item.created_at ?? item.started_at)),
        },
      });
      void this.native()
        .subscribe(this.sessionId!, [ref.agent_id])
        .catch((error: unknown) => {
          if (!this.stopped)
            this.environment.log.warn(
              { error: this.environment.redactor.text(error), childAgentId: ref.agent_id },
              'Kimi Code subagent subscription failed',
            );
        });
    }
  }
  private childLabel(agentId: string) {
    const agent = this.agents.get(agentId);
    const parent = agent?.parent;
    const tool = parent
      ? this.activities.get(`${parent.agentId}:${parent.turnId}`)?.items.get(parent.toolCallId)
          ?.item
      : undefined;
    const task = record(record(tool?.fields)?.task);
    if (agent) {
      agent.name ??= text(task?.subagentType) ?? text(record(tool?.display)?.agent_name);
      agent.model ??= text(task?.model);
    }
    const model = agent?.model;
    return `子代理 ${agent?.name ?? 'Agent'} (${agentId})${model ? ` · ${model}` : ''}`;
  }
  private prefix(agentId: string) {
    return this.agents.get(agentId)?.parent ? `${this.childLabel(agentId)}\n` : '';
  }
  private render(activity: Activity, state: ItemState): RunItem | undefined {
    const item = state.item;
    const outcome = text(item.outcome);
    const status: RunItem['status'] =
      state.status ??
      (!state.ended
        ? 'running'
        : outcome === 'failed' || item.error !== undefined
          ? 'failed'
          : outcome === 'interrupted' || outcome === 'cancelled'
            ? 'interrupted'
            : 'completed');
    const id = `${activity.agentId}:${activity.turnId}:${item.item_id}`;
    const prefix = this.prefix(activity.agentId);
    if (item.type === 'assistant_message' || item.type === 'reasoning')
      return {
        id,
        type: item.type === 'assistant_message' ? 'agentMessage' : 'reasoning',
        status,
        text: prefix + kimiText(item.text),
      };
    if (item.type !== 'tool_call') return;
    const name = text(item.name) ?? 'tool';
    const input = text(item.input_text) ?? kimiText(item.input);
    const output = item.error !== undefined ? kimiText(item.error) : kimiText(item.output);
    const body = `${name}\n${input}${output ? `\n${output}` : ''}`;
    const refs = z.array(kimiAgentRefSchema).safeParse(item.agent_refs);
    const children = refs.success
      ? refs.data.filter(
          (ref) => this.agents.get(ref.agent_id)?.parent?.toolCallId === item.item_id,
        )
      : [];
    if (children.length)
      return {
        id,
        type: 'subagent',
        status,
        text: `${prefix}${children.map((ref) => this.childLabel(ref.agent_id)).join('\n')}\n${body}`,
      };
    return {
      id,
      type: name.startsWith('mcp__') ? 'mcpToolCall' : 'toolCall',
      status,
      text: prefix + body,
    };
  }
  private publish(
    activity: Activity,
    state: ItemState,
    type: 'item' | 'item_delta',
    appended?: string,
  ) {
    const item = this.render(activity, state);
    if (!item) return;
    this.handlers.event({
      type,
      sessionId: this.address(activity.agentId),
      turnId: activity.turnId,
      append: appended !== undefined,
      item: {
        ...item,
        text: this.environment.redactor.output(appended ?? item.text),
      },
    });
  }
  private ownerTurn(agentId: string, toolCallId?: string) {
    for (const activity of this.activities.values())
      if (
        activity.agentId === agentId &&
        !activity.ended &&
        toolCallId &&
        activity.items.has(toolCallId)
      )
        return activity.turnId;
    const current = this.agents.get(agentId)?.current;
    return current && !this.activities.get(`${agentId}:${current}`)?.ended ? current : undefined;
  }
  private interaction(agentId: string, interaction: KimiInteraction) {
    const id = interaction.interaction_id;
    if (interaction.status === 'ended') {
      if (this.interactions.get(id)?.agentId === agentId) this.expireInteractions([id]);
      this.settled.add(id);
      return;
    }
    // Pending interactions are sent again whenever another agent is received.
    if (this.interactions.has(id) || this.settled.has(id)) return;
    const turnId = this.ownerTurn(agentId, interaction.tool_call_id);
    if (!turnId) {
      this.settled.add(id);
      void this.dismiss(interaction).catch((error: unknown) => this.fail(this.error(error)));
      return;
    }
    const base = { sessionId: this.address(agentId), turnId, requestId: id };
    if (interaction.kind === 'question') {
      this.interactions.set(id, { native: interaction, agentId, turnId });
      this.handlers.question({
        ...base,
        questions: interaction.request.questions.map((item) => ({
          id: item.id,
          header: item.header ?? '',
          question: [item.question, item.body].filter(Boolean).join('\n'),
          isOther: item.allow_other !== false,
          isSecret: false,
          multiSelect: item.multi_select === true,
          options: item.options.map((option) => ({
            label: option.label,
            description: option.description ?? '',
          })),
        })),
      });
      return;
    }
    const request = interaction.request;
    const plan = kimiPlanReviewSchema.safeParse(request.tool_input_display);
    if (plan.success || request.tool_name === 'ExitPlanMode') {
      const labels =
        plan.success && plan.data.options && plan.data.options.length >= 2
          ? plan.data.options.map((option) => option.label)
          : ['Approve'];
      this.interactions.set(id, { native: interaction, agentId, turnId, labels });
      this.handlers.question({
        ...base,
        questions: [
          {
            id: 'approval',
            header: '计划确认',
            question: plan.success ? plan.data.plan : request.action,
            isOther: true,
            isSecret: false,
            multiSelect: false,
            options: [...labels, 'Reject', 'Revise'].map((label) => ({ label, description: '' })),
          },
        ],
      });
      return;
    }
    this.interactions.set(id, { native: interaction, agentId, turnId, permission: true });
    this.handlers.question({
      ...base,
      questions: permissionQuestions(
        this.environment.redactor.output(
          [request.tool_name, request.action, kimiText(request.tool_input_display)]
            .filter(Boolean)
            .join('\n'),
        ),
      ),
    });
  }
  private expireInteractions(ids: string[]) {
    for (const id of ids) {
      const owner = this.interactions.get(id);
      if (!owner) continue;
      this.interactions.delete(id);
      if (!this.stopped && !this.exitReported)
        this.handlers.event({
          type: 'question_expired',
          sessionId: this.address(owner.agentId),
          turnId: owner.turnId,
          requestId: id,
        });
    }
  }
  private address(agentId: string) {
    return agentId === MAIN ? this.sessionId! : `${this.sessionId}/agents/${agentId}`;
  }
  private reportContext(usedTokens: number, maxTokens?: number) {
    const usage: HarnessContextUsage = {
      usedTokens,
      maxTokens: maxTokens || null,
      // The public API reports the native count without exposing its measured/estimated split.
      estimated: true,
    };
    if (
      this.contextUsage?.usedTokens === usage.usedTokens &&
      this.contextUsage.maxTokens === usage.maxTokens
    )
      return;
    this.contextUsage = usage;
    this.handlers.event({ type: 'context_usage', sessionId: this.sessionId!, usage });
  }
  private respond(id: string, body: unknown) {
    return this.cleanup()
      .request('POST', this.path(`interactions/${encodeURIComponent(id)}`), body)
      .then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof KimiWebError && SETTLED.includes(error.code))) throw error;
        },
      );
  }
  private dismiss(interaction: KimiInteraction) {
    return this.respond(
      interaction.interaction_id,
      interaction.kind === 'question'
        ? { kind: 'question', dismissed: true }
        : { kind: 'approval', decision: 'cancelled' },
    );
  }
  answer(requestId: HarnessRequestId, answer: QuestionAnswer) {
    const id = String(requestId);
    const pending = this.interactions.get(id);
    if (!pending) throw new Error('Kimi Code 原生问题已失效');
    let body: unknown;
    if (pending.permission)
      body = { kind: 'approval', decision: permissionAllowed(answer) ? 'approved' : 'rejected' };
    else if (pending.labels) {
      const values = answer.answers.approval?.answers;
      if (values?.length !== 1) throw new Error('Kimi Code 计划请选择一个答案');
      const label = values[0]!;
      const approved = pending.labels.includes(label);
      const known = approved || label === 'Reject' || label === 'Revise';
      body = {
        kind: 'approval',
        decision: approved ? 'approved' : 'rejected',
        selected_label: known ? label : 'Revise',
        ...(known ? {} : { feedback: label }),
      };
    } else if (pending.native.kind === 'question') {
      const answers: Record<string, unknown> = {};
      for (const item of pending.native.request.questions) {
        const values = answer.answers[item.id]?.answers;
        if (!values?.length) throw new Error('Kimi Code 问题尚未填写');
        const selected = values.flatMap((value) => {
          const option = item.options.find((candidate) => candidate.label === value);
          return option ? [option.id] : [];
        });
        const other = values.filter(
          (value) => !item.options.some((option) => option.label === value),
        );
        if (other.length && item.allow_other === false)
          throw new Error('Kimi Code 问题请选择提供的选项');
        if (item.multi_select)
          answers[item.id] = other.length
            ? { kind: 'multi_with_other', option_ids: selected, other_text: other.join('\n') }
            : { kind: 'multi', option_ids: selected };
        else {
          if (values.length !== 1) throw new Error('Kimi Code 问题请选择一个答案');
          answers[item.id] = selected.length
            ? { kind: 'single', option_id: selected[0] }
            : { kind: 'other', text: other[0] };
        }
      }
      body = { kind: 'question', answers, method: 'click' };
    }
    this.interactions.delete(id);
    this.settled.add(id);
    void this.respond(id, body).catch((error: unknown) => this.fail(this.error(error)));
  }
  rejectQuestion(requestId: HarnessRequestId) {
    const id = String(requestId);
    const pending = this.interactions.get(id);
    if (!pending || this.stopped) return;
    this.interactions.delete(id);
    this.settled.add(id);
    void this.dismiss(pending.native).catch((error: unknown) => this.fail(this.error(error)));
  }
  async interrupt(sessionId: string, turnId: string) {
    if (sessionId !== this.sessionId || this.active?.id !== turnId) return;
    this.active.cancelling = true;
    const interactions = [...this.interactions.values()].filter(
      (owner) => owner.agentId === MAIN && owner.turnId === turnId,
    );
    await this.clearInputs();
    if (!this.activities.get(`${MAIN}:${turnId}`)?.ended) {
      try {
        await this.native().request(
          'POST',
          `/api/v1/sessions/${encodeURIComponent(this.sessionId)}:cancel`,
          {},
        );
      } catch (error) {
        // The turn may end natively while cancellation is in flight.
        if (!(error instanceof KimiWebError && error.code === 40421)) throw error;
      }
    }
    await this.clearInteractions(interactions);
  }
  private async clearInteractions(interactions = [...this.interactions.values()]) {
    if (!this.client || !this.sessionId) return;
    this.expireInteractions(interactions.map((owner) => owner.native.interaction_id));
    for (const owner of interactions) {
      this.settled.add(owner.native.interaction_id);
      await this.dismiss(owner.native);
    }
  }
  private async abortPrompt(id: string) {
    try {
      await this.cleanup().request('POST', this.path(`prompts/${encodeURIComponent(id)}:abort`));
      return true;
    } catch (error) {
      // Not pending: consumed, already aborted, or never admitted.
      if (error instanceof KimiWebError && error.code === 40402) return false;
      throw error;
    }
  }
  /**
   * Withdraw owned inputs that are not yet consumed. Steers are absent from the prompt
   * list, and one waiting for a running tool cannot be withdrawn; its receipt follows.
   */
  private async clearInputs() {
    if (!this.client || !this.sessionId) return;
    await Promise.allSettled(this.admissions);
    const active = this.active;
    for (const [id, receipt] of active?.inputs ?? []) {
      if (receipt.accepted || receipt.cancelled) continue;
      if (!(await this.abortPrompt(id)) || receipt.accepted) continue;
      clearTimeout(receipt.timer);
      receipt.cancelled = true;
      receipt.reject(new HarnessSubmissionRejected('Kimi Code 已取消待处理输入'));
    }
    if (active) this.finish(active);
  }
  private finish(active: Turn) {
    if (
      this.active !== active ||
      this.stopped ||
      this.exitReported ||
      active.admitting ||
      [...active.inputs.values()].some((input) => !input.accepted && !input.cancelled) ||
      [...active.phases].some((id) => !this.activities.get(`${MAIN}:${id}`)?.ended)
    )
      return;
    this.active = undefined;
    for (const id of active.inputs.keys()) this.owned.delete(id);
  }
  private error(value: unknown) {
    return new Error(this.environment.redactor.text(value));
  }
  private fail(error: Error) {
    if (this.exitReported || this.closing) return;
    this.exitReported = true;
    for (const input of this.active?.inputs.values() ?? []) {
      clearTimeout(input.timer);
      input.reject(error);
    }
    this.handlers.exit(this.error(error));
    void this.close();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    if (this.active) this.active.cancelling = true;
    for (const input of this.active?.inputs.values() ?? []) {
      clearTimeout(input.timer);
      input.reject(new Error('Kimi Code 连接已关闭，输入结果待核对'));
    }
    this.closing = Promise.resolve().then(async () => {
      try {
        await this.clearInputs();
      } catch (error) {
        this.environment.log.warn(
          { error: this.environment.redactor.text(error) },
          'Kimi Code pending input cleanup failed',
        );
      }
      try {
        await this.clearInteractions();
      } catch (error) {
        this.environment.log.warn(
          { error: this.environment.redactor.text(error) },
          'Kimi Code pending question cleanup failed',
        );
      }
      await this.client?.close();
      this.owned.clear();
    });
    return this.closing;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
