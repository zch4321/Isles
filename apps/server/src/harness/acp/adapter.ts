import type { QuestionAnswer, QuestionDefinition, RunItem } from '@isles/contracts';
import { z } from 'zod';
import {
  HarnessImageInputUnsupported,
  HarnessSubmissionRejected,
  type HarnessAdapter,
  type HarnessCatalog,
  type HarnessHandlers,
  type HarnessRequestId,
  type HarnessSession,
  type HarnessSteerInput,
  type HarnessTurnInput,
} from '../types.js';
import type { AgentRecord } from '../../storage/store.js';
import { additionalWorkspacePaths } from '../../runtime/workspace-paths.js';
import { permissionAllowed, permissionQuestions } from '../shared/permissions.js';
import { AcpCatalog } from './catalog.js';
import {
  AcpClient,
  AcpRpcError,
  initializeAcp,
  type AcpClientFactory,
  type AcpConnection,
} from './client.js';
import type { AcpHarness } from './harness.js';
import {
  chunkSchema,
  elicitationRequestSchema,
  newSessionResultSchema,
  permissionRequestSchema,
  planSchema,
  promptResultSchema,
  selectValues,
  sessionStateSchema,
  sessionUpdateSchema,
  toolCallSchema,
  usageUpdateSchema,
  type AcpConfigOption,
  type AcpFormField,
  type AcpRequestId,
  type AcpSessionState,
} from './protocol.js';

const BUSY_RETRY_MS = 60_000;

/** The busy refusal Kimi and other ACP agents return while another turn runs. */
function busy(error: unknown) {
  return (
    error instanceof AcpRpcError &&
    error.code === -32600 &&
    z.object({ code: z.literal('turn.agent_busy') }).safeParse(error.data).success
  );
}

export class AcpAdapter implements HarnessAdapter {
  readonly catalog: HarnessCatalog;
  private readonly factory: AcpClientFactory;
  constructor(
    readonly harness: AcpHarness,
    catalog?: HarnessCatalog,
    factory?: AcpClientFactory,
  ) {
    this.factory =
      factory ??
      ((command, args, workspace, handlers, log) =>
        new AcpClient(
          harness.descriptor.displayName,
          command,
          args,
          workspace,
          harness.env,
          handlers,
          harness.redactor,
          log,
        ));
    this.catalog = catalog ?? new AcpCatalog(harness, this.factory);
  }
  get descriptor() {
    return this.harness.descriptor;
  }
  get nativeHome() {
    return this.harness.home;
  }
  invalidate() {
    this.harness.invalidate();
    this.catalog.invalidate?.();
  }
  async connect(
    agent: AgentRecord,
    baseUrl: string,
    handlers: HarnessHandlers,
  ): Promise<HarnessSession> {
    const session = new AcpSession(agent, this.harness, baseUrl, handlers, this.factory);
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

interface ToolState {
  title: string;
  kind: string;
  status: string;
  input: string;
  output: string;
}
interface ActiveTurn {
  id: string;
  accepted: boolean;
  interrupted: boolean;
  /** The message or reasoning item that consecutive chunks extend. */
  segment: { id: string; type: 'agentMessage' | 'reasoning' } | undefined;
  segments: number;
  tools: Map<string, ToolState>;
  /** A steer turn's result that arrived before the steered turn ended. */
  settled?: { status: 'completed' | 'interrupted' | 'failed'; error: string | null };
  accept(): void;
  /** Settles submission before acceptance; afterwards the turn ends through completion events. */
  fail(error: Error): void;
}
interface PendingQuestion {
  id: AcpRequestId;
  turnId: string;
  fields: FormQuestion[];
}
/** One question of a form; `other` names the free-text companion field, if any. */
interface FormQuestion {
  key: string;
  multiple: boolean;
  choices: { label: string; value: string }[];
  other?: string;
}

class AcpSession implements HarnessSession {
  private readonly workspacePaths: string[];
  private readonly requiresAdditionalDirectories: boolean;
  private client: AcpConnection | undefined;
  private token: string | undefined;
  private sessionId: string | undefined;
  private resumeMethod: 'session/resume' | 'session/load' = 'session/resume';
  private options: AcpConfigOption[] = [];
  private mode: string | undefined;
  private availableModes: string[] = [];
  private additionalDirectories = false;
  private imageInput = false;
  private closed = false;
  private closing: Promise<void> | undefined;
  private exitReported = false;
  private active: ActiveTurn | undefined;
  /** A prompt sent into the running turn; it consumes the rest of that turn once it ends. */
  private steering: ActiveTurn | undefined;
  private questions = new Map<string, PendingQuestion>();
  private permissions = new Map<
    string,
    {
      id: AcpRequestId;
      turnId: string;
      toolCallId: string;
      options: z.infer<typeof permissionRequestSchema>['options'];
    }
  >();
  constructor(
    private agent: AgentRecord,
    private harness: AcpHarness,
    private baseUrl: string,
    private output: HarnessHandlers,
    private factory: AcpClientFactory,
  ) {
    this.workspacePaths = additionalWorkspacePaths(agent, harness.workspace.sharedDir);
    this.requiresAdditionalDirectories = agent.workspacePaths.length > 0;
  }
  private get name() {
    return this.harness.descriptor.displayName;
  }
  async prepare() {
    this.token = await this.harness.prepare(this.agent);
    await this.harness.learnSecrets();
    if (this.closed) throw new Error(`${this.name} 连接已停止`);
    await this.harness.executable();
  }
  private native() {
    if (!this.client || this.closed) throw new Error(`${this.name} 连接已关闭`);
    return this.client;
  }
  private error(value: unknown) {
    return new Error(this.harness.redactor.text(value));
  }
  private mcpServers() {
    return [
      {
        type: 'http',
        name: 'isles',
        url: `${this.baseUrl}/mcp/${this.agent.id}`,
        headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
      },
    ];
  }
  private async open() {
    if (this.closed || this.client || !this.token) throw new Error(`${this.name} 连接状态无效`);
    const command = await this.harness.executable();
    if (this.closed) throw new Error(`${this.name} 连接已停止`);
    this.client = this.factory(
      command,
      this.harness.args(this.agent),
      this.agent.workspace,
      {
        notification: (method, params) => this.notification(method, params),
        request: (id, method, params) => this.request(id, method, params),
        exit: (error) => this.exit(this.error(error)),
      },
      this.harness.log.child({ agentId: this.agent.id }),
    );
    const capabilities = (await initializeAcp(this.native(), this.name)).agentCapabilities;
    this.imageInput = capabilities?.promptCapabilities?.image === true;
    this.additionalDirectories = capabilities?.sessionCapabilities?.additionalDirectories != null;
    if (this.requiresAdditionalDirectories && !this.additionalDirectories)
      throw new Error(
        `${this.name} 未声明 additionalDirectories 支持，请使用支持附加工作区的原生适配器`,
      );
    if (!capabilities?.mcpCapabilities?.http)
      throw new Error(`${this.name} 未声明 HTTP MCP 支持，无法连接 Isles`);
    if (capabilities.sessionCapabilities?.resume) this.resumeMethod = 'session/resume';
    else if (capabilities.loadSession) this.resumeMethod = 'session/load';
    else throw new Error(`${this.name} 未声明 session 恢复能力`);
  }
  async createSession(onCreated: (id: string) => void) {
    try {
      await this.open();
      const result = newSessionResultSchema.parse(
        await this.native().request('session/new', {
          cwd: this.agent.workspace,
          ...(this.additionalDirectories
            ? {
                additionalDirectories: this.workspacePaths,
              }
            : {}),
          mcpServers: this.mcpServers(),
        }),
      );
      this.sessionId = result.sessionId;
      onCreated(result.sessionId);
      await this.configure(result);
      return result.sessionId;
    } catch (error) {
      await this.close();
      this.exit(this.error(error));
      throw error;
    }
  }
  async resumeSession(sessionId: string) {
    try {
      await this.open();
      // Load replays history as updates; without an active turn they are not recorded.
      this.sessionId = sessionId;
      const state = sessionStateSchema.parse(
        await this.native()
          .request(this.resumeMethod, {
            sessionId,
            cwd: this.agent.workspace,
            ...(this.additionalDirectories
              ? {
                  additionalDirectories: this.workspacePaths,
                }
              : {}),
            mcpServers: this.mcpServers(),
          })
          .catch((error: unknown) => {
            throw error instanceof AcpRpcError
              ? new Error(`${this.name} 无法恢复原 session：${error.message}`)
              : error;
          }),
      );
      await this.configure(state);
      return sessionId;
    } catch (error) {
      await this.close();
      this.exit(this.error(error));
      throw error;
    }
  }
  /** Mode first, then model; thinking levels depend on the selected model. */
  private async configure(state: AcpSessionState) {
    this.observe(state);
    await this.applyMode();
    if (this.agent.model !== 'default') await this.select('model', this.agent.model, '模型');
    if (this.agent.reasoningEffort !== 'default')
      await this.select('thought_level', this.agent.reasoningEffort, '推理等级');
  }
  private observe(state: AcpSessionState) {
    if (state.configOptions) this.options = state.configOptions;
    const mode = this.options.find((option) => option.category === 'mode')?.currentValue;
    if (typeof mode === 'string') this.mode = mode;
    else if (state.modes) this.mode = state.modes.currentModeId;
    if (state.modes) this.availableModes = state.modes.availableModes.map((mode) => mode.id);
  }
  private async applyMode() {
    const mode = this.agent.dangerFullAccess
      ? this.harness.sessionMode
      : this.harness.defaultSessionMode;
    if (mode === undefined) return;
    if (this.mode === mode) return;
    if (this.options.some((option) => option.category === 'mode'))
      await this.select('mode', mode, '运行模式');
    else {
      if (!this.availableModes.includes(mode))
        throw new Error(`${this.name} 当前不支持运行模式 ${mode}，请修改 Agent 设置`);
      await this.native().request('session/set_mode', { sessionId: this.sessionId, modeId: mode });
      this.mode = mode;
    }
  }
  private async select(category: string, value: string, label: string) {
    const option = this.options.find((candidate) => candidate.category === category);
    if (!option || !selectValues(option).some((entry) => entry.value === value))
      throw new Error(`${this.name} 当前不支持${label} ${value}，请修改 Agent 设置`);
    // Kimi can retain an unsupported thinking value after switching models.
    if (option.currentValue === value && category !== 'thought_level') return;
    this.observe(
      sessionStateSchema.parse(
        await this.native().request('session/set_config_option', {
          sessionId: this.sessionId,
          configId: option.id,
          value,
        }),
      ),
    );
  }
  async submit(input: HarnessTurnInput) {
    input.submissionState?.('preparing');
    if (
      this.closed ||
      input.sessionId !== this.sessionId ||
      input.workspace !== this.agent.workspace ||
      input.model !== this.agent.model ||
      input.reasoningEffort !== this.agent.reasoningEffort ||
      this.active ||
      this.steering
    )
      throw new HarnessSubmissionRejected(`${this.name} 输入与当前会话配置不一致`);
    if (input.images?.length && !this.imageInput)
      throw new HarnessImageInputUnsupported(
        `${this.name} 未声明图片输入支持，请选择支持图片输入的 Agent 并恢复`,
      );
    const deadline = Date.now() + BUSY_RETRY_MS;
    for (let attempt = 0; ; attempt++) {
      // Nothing was prompted yet, so a failure here is a definite refusal.
      try {
        if (this.closed) throw new Error(`${this.name} 连接已关闭`);
        await this.applyMode();
      } catch (error) {
        throw new HarnessSubmissionRejected(this.harness.redactor.text(error));
      }
      if (this.closed || this.active || this.steering)
        throw new HarnessSubmissionRejected(`${this.name} 输入与当前会话配置不一致`);
      input.submissionState?.('submitting');
      if ((await this.prompt(input)) === 'accepted') return { turnId: input.runId };
      // A background turn of the native session holds it; the input waits for that turn.
      if (Date.now() >= deadline)
        throw new HarnessSubmissionRejected(`${this.name} 正在执行其他任务，请稍后重试`);
      input.submissionState?.('preparing');
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 5_000)));
    }
  }
  /**
   * A prompt sent during a running turn steers it: the native agent ends the running
   * prompt and continues the work as this prompt's turn, which Isles records separately.
   */
  async steer(input: HarnessSteerInput) {
    const active = this.active;
    if (
      this.closed ||
      !this.harness.descriptor.capabilities.steer ||
      input.sessionId !== this.sessionId ||
      !active?.accepted ||
      active.interrupted ||
      active.id !== input.expectedTurnId ||
      this.steering
    )
      throw new HarnessSubmissionRejected(`${this.name} 当前执行已结束，追加消息进入下一轮`);
    // A turn waiting for an answer refuses new prompts until the answer arrives.
    if (
      [...this.permissions.values(), ...this.questions.values()].some(
        (pending) => pending.turnId === active.id,
      )
    )
      throw new HarnessSubmissionRejected(`${this.name} 正在等待回答，追加消息进入下一轮`);
    const result = await this.prompt(
      { runId: input.batchId, sessionId: input.sessionId, text: input.text },
      true,
    );
    if (result === 'busy')
      throw new HarnessSubmissionRejected(`${this.name} 当前执行已结束，追加消息进入下一轮`);
    return { turnId: input.batchId };
  }
  private prompt(
    input: Pick<HarnessTurnInput, 'runId' | 'sessionId' | 'text' | 'images'>,
    steer = false,
  ) {
    return new Promise<'accepted' | 'busy'>((resolve, reject) => {
      const active: ActiveTurn = {
        id: input.runId,
        accepted: false,
        interrupted: false,
        segment: undefined,
        segments: 0,
        tools: new Map(),
        accept: () => {
          if (active.accepted) return;
          active.accepted = true;
          this.output.event({
            type: 'turn_started',
            sessionId: this.sessionId!,
            turnId: active.id,
          });
          resolve('accepted');
        },
        fail: reject,
      };
      if (steer) this.steering = active;
      else this.active = active;
      this.native()
        .request(
          'session/prompt',
          {
            sessionId: input.sessionId,
            prompt: [
              { type: 'text', text: input.text },
              ...(input.images ?? []).flatMap((image) => [
                { type: 'text', text: image.label },
                { type: 'image', mimeType: image.mimeType, data: image.data },
              ]),
            ],
          },
          { timeout: null },
        )
        .then((value) => {
          const { stopReason } = promptResultSchema.parse(value);
          const interrupted = active.interrupted || stopReason === 'cancelled';
          const settled = {
            status: interrupted
              ? ('interrupted' as const)
              : stopReason === 'refusal'
                ? ('failed' as const)
                : ('completed' as const),
            error:
              stopReason === 'refusal'
                ? `${this.name} 拒绝继续执行`
                : ['max_tokens', 'max_turn_requests'].includes(stopReason)
                  ? `${this.name} 已达到单轮上限（${stopReason}）`
                  : null,
          };
          // The steered turn has not ended yet; finish once this turn takes over.
          if (this.steering === active) {
            active.settled = settled;
            return;
          }
          active.accept();
          this.complete(active, settled.status, settled.error);
        })
        .catch((error: unknown) => {
          if (this.closed) return;
          if (error instanceof AcpRpcError) {
            if (active.accepted) this.complete(active, 'failed', error.message);
            else {
              if (this.active === active) this.active = undefined;
              if (this.steering === active) this.steering = undefined;
              if (busy(error)) resolve('busy');
              else reject(new HarnessSubmissionRejected(error.message));
            }
            return;
          }
          // Invalid results and transport failures leave the input uncertain.
          // Report through exit both before and after the first update.
          this.exit(this.error(error));
          return this.close().catch((closeError: unknown) =>
            this.harness.log.warn({ err: closeError }, 'Closing an invalid ACP session failed'),
          );
        });
    });
  }
  private complete(
    active: ActiveTurn,
    status: 'completed' | 'interrupted' | 'failed',
    error: string | null,
  ) {
    if (this.active !== active) return;
    this.expirePermissions();
    this.endSegment(active, false, status);
    this.active = undefined;
    for (const [key, pending] of this.questions)
      if (pending.turnId === active.id) this.questions.delete(key);
    this.output.event({
      type: 'turn_completed',
      sessionId: this.sessionId!,
      turnId: active.id,
      status,
      error: error === null ? null : this.harness.redactor.text(error),
    });
    const next = this.steering;
    if (!next) return;
    this.steering = undefined;
    this.active = next;
    next.accept();
    if (next.settled) this.complete(next, next.settled.status, next.settled.error);
  }
  async interrupt(sessionId: string, turnId: string) {
    const active = this.active;
    if (sessionId !== this.sessionId || active?.id !== turnId) return;
    active.interrupted = true;
    if (this.steering) this.steering.interrupted = true;
    this.expirePermissions(undefined, true);
    for (const pending of this.questions.values())
      this.native().respond(pending.id, { action: 'cancel' });
    this.questions.clear();
    this.native().notify('session/cancel', { sessionId });
  }
  answer(requestId: HarnessRequestId, answer: QuestionAnswer) {
    const key = String(requestId);
    const permission = this.permissions.get(key);
    if (permission) {
      if (permission.turnId !== this.active?.id) throw new Error(`${this.name} 原生权限请求已失效`);
      const allowed = permissionAllowed(answer);
      this.permissions.delete(key);
      this.native().respond(permission.id, this.permissionResponse(permission.options, allowed));
      return;
    }
    const pending = this.questions.get(key);
    if (!pending || pending.turnId !== this.active?.id)
      throw new Error(`${this.name} 原生问题已失效`);
    const content: Record<string, string | string[]> = {};
    for (const field of pending.fields) {
      const values = answer.answers[field.key]?.answers ?? [];
      // Selected labels return as option values; other text goes to the companion field.
      const selected: string[] = [];
      const typed: string[] = [];
      for (const value of values) {
        const choice = field.choices.find(
          (entry) => entry.label === value || entry.value === value,
        );
        if (choice) selected.push(choice.value);
        else typed.push(value);
      }
      const chosen = field.other === undefined ? [...selected, ...typed] : selected;
      content[field.key] = field.multiple ? chosen : (chosen[0] ?? '');
      if (field.other !== undefined && typed.length) content[field.other] = typed.join('\n');
    }
    this.native().respond(pending.id, { action: 'accept', content });
    this.questions.delete(key);
  }
  /** ACP form declines carry no reason. */
  rejectQuestion(requestId: HarnessRequestId) {
    const key = String(requestId);
    const permission = this.permissions.get(key);
    if (permission) {
      this.permissions.delete(key);
      if (!this.closed)
        this.native().respond(permission.id, this.permissionResponse(permission.options, false));
      return;
    }
    const pending = this.questions.get(key);
    this.questions.delete(key);
    if (pending && !this.closed) this.native().respond(pending.id, { action: 'decline' });
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.expirePermissions(undefined, true);
    this.closed = true;
    this.active?.fail(new Error(`${this.name} 连接已关闭，输入结果待核对`));
    this.steering?.fail(new Error(`${this.name} 连接已关闭，追加消息结果待核对`));
    this.questions.clear();
    const closing = this.client?.close() ?? Promise.resolve();
    this.closing = closing;
    return closing;
  }
  private exit(error: Error) {
    if (this.exitReported) return;
    this.exitReported = true;
    this.expirePermissions();
    this.active?.fail(error);
    this.steering?.fail(error);
    this.output.exit(error);
  }
  private request(id: AcpRequestId, method: string, params: unknown) {
    const active = this.active;
    if (method === 'session/request_permission') {
      const request = permissionRequestSchema.safeParse(params);
      if (
        !request.success ||
        request.data.sessionId !== this.sessionId ||
        !active ||
        request.data.toolCall.title === 'AskUserQuestion' ||
        !request.data.options.some((option) => option.kind === 'allow_once')
      ) {
        this.native().respond(id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      active.accept();
      if (this.harness.islesToolCall?.(request.data.toolCall)) {
        this.native().respond(id, this.permissionResponse(request.data.options, true));
        return;
      }
      const key = String(id);
      this.permissions.set(key, {
        id,
        turnId: active.id,
        toolCallId: request.data.toolCall.toolCallId,
        options: request.data.options,
      });
      this.output.question({
        sessionId: this.sessionId!,
        turnId: active.id,
        requestId: key,
        questions: permissionQuestions(
          this.harness.redactor.output(
            [
              request.data.toolCall.title ?? request.data.toolCall.toolCallId,
              request.data.toolCall.rawInput === undefined
                ? ''
                : JSON.stringify(request.data.toolCall.rawInput),
            ]
              .filter(Boolean)
              .join('\n'),
          ),
        ),
      });
      return;
    }
    if (method === 'elicitation/create') {
      const request = elicitationRequestSchema.safeParse(params);
      const fields = request.success ? Object.entries(request.data.requestedSchema.properties) : [];
      if (
        !request.success ||
        !active ||
        (request.data.sessionId !== undefined && request.data.sessionId !== this.sessionId) ||
        fields.length === 0 ||
        fields.some(([, field]) => !['string', 'array'].includes(field.type))
      ) {
        this.native().respond(id, { action: 'decline' });
        return;
      }
      active.accept();
      const key = String(id);
      // A choice field may have a free-text companion `<field>_other` for answers outside its options.
      const companion = (name: string) => {
        const field = request.data.requestedSchema.properties[`${name}_other`];
        return field &&
          field.type === 'string' &&
          !choicesOf(field) &&
          choicesOf(request.data.requestedSchema.properties[name]!)
          ? `${name}_other`
          : undefined;
      };
      const companions = new Set(fields.map(([name]) => companion(name)).filter(Boolean));
      const asked = fields.filter(([name]) => !companions.has(name));
      const form: FormQuestion[] = asked.map(([name, field]) => {
        const other = companion(name);
        return {
          key: name,
          multiple: field.type === 'array',
          choices: (choicesOf(field) ?? []).map((choice) => ({
            label: choice.title || choice.const,
            value: choice.const,
          })),
          ...(other ? { other } : {}),
        };
      });
      this.questions.set(key, { id, turnId: active.id, fields: form });
      // The form message joins one line per question when each field carries only a header.
      const lines = request.data.message.split('\n');
      this.output.question({
        sessionId: this.sessionId!,
        turnId: active.id,
        requestId: key,
        questions: asked.map(([name, field], index) =>
          this.question(
            name,
            field,
            lines.length === asked.length ? lines[index]! : request.data.message,
            form[index]!,
          ),
        ),
      });
      return;
    }
    this.native().reject(id, -32601, `Isles does not provide ${method}`);
  }
  private question(
    id: string,
    field: AcpFormField,
    message: string,
    form: FormQuestion,
  ): QuestionDefinition {
    const titled = this.harness.formQuestions === 'title' && Boolean(field.title);
    return {
      id,
      header: titled ? '' : field.title && field.title !== message ? field.title : '',
      question: (titled ? [field.title, field.description] : [message, field.description])
        .filter(Boolean)
        .join('\n'),
      isOther: form.other !== undefined,
      isSecret: false,
      multiSelect: field.type === 'array',
      options: choicesOf(field)
        ? choicesOf(field)!.map((choice, index) => ({
            label: form.choices[index]!.label,
            description:
              'description' in choice && typeof choice.description === 'string'
                ? choice.description
                : '',
          }))
        : null,
    };
  }
  private notification(method: string, params: unknown) {
    if (method !== 'session/update') return;
    const parsed = sessionUpdateSchema.safeParse(params);
    if (!parsed.success || parsed.data.sessionId !== this.sessionId) return;
    const update = parsed.data.update;
    if (
      update.sessionUpdate === 'tool_call_update' &&
      ['completed', 'failed'].includes(String(update.status))
    ) {
      for (const [id, permission] of this.permissions)
        if (permission.toolCallId === update.toolCallId) this.expirePermissions(id);
    }
    if (update.sessionUpdate === 'usage_update') {
      const usage = usageUpdateSchema.safeParse(update);
      if (usage.success)
        this.output.event({
          type: 'context_usage',
          sessionId: parsed.data.sessionId,
          usage: { usedTokens: usage.data.used, maxTokens: usage.data.size, estimated: false },
        });
      return;
    }
    if (update.sessionUpdate === 'current_mode_update') {
      if (typeof update.currentModeId === 'string') this.mode = update.currentModeId;
      return;
    }
    if (update.sessionUpdate === 'config_option_update') {
      const state = sessionStateSchema.safeParse(update);
      if (state.success) this.observe(state.data);
      return;
    }
    // Updates outside an Isles turn (history replay, late output after cancel) are not recorded.
    const active = this.active;
    if (!active) return;
    if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk'
    ) {
      const chunk = chunkSchema.safeParse(update);
      const text =
        chunk.success && typeof chunk.data.content.text === 'string' ? chunk.data.content.text : '';
      if (!text) return;
      active.accept();
      const type = update.sessionUpdate === 'agent_message_chunk' ? 'agentMessage' : 'reasoning';
      if (active.segment?.type !== type) {
        this.endSegment(active, true);
        active.segment = { id: `${active.id}:${++active.segments}`, type };
      }
      this.item({ id: active.segment.id, type, status: 'running', text }, true, true);
    } else if (
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update'
    ) {
      const call = toolCallSchema.safeParse(update);
      if (!call.success) return;
      active.accept();
      this.tool(active, call.data);
    } else if (update.sessionUpdate === 'plan') {
      const plan = planSchema.safeParse(update);
      if (!plan.success) return;
      active.accept();
      this.endSegment(active);
      this.item({
        id: `${active.id}:plan`,
        type: 'plan',
        status: plan.data.entries.every((entry) => entry.status === 'completed')
          ? 'completed'
          : 'running',
        text: plan.data.entries
          .map((entry) => `${entry.status === 'completed' ? '[x]' : '[ ]'} ${entry.content}`)
          .join('\n'),
      });
    }
  }
  private permissionResponse(
    options: z.infer<typeof permissionRequestSchema>['options'],
    allowed: boolean,
  ) {
    const option = options.find(
      (option) => option.kind === (allowed ? 'allow_once' : 'reject_once'),
    );
    return {
      outcome: option
        ? { outcome: 'selected', optionId: option.optionId }
        : { outcome: 'cancelled' },
    };
  }
  private expirePermissions(id?: string, deny = false) {
    for (const [key, permission] of this.permissions) {
      if (id !== undefined && key !== id) continue;
      this.permissions.delete(key);
      if (deny && this.client && !this.closed)
        this.client.respond(permission.id, this.permissionResponse(permission.options, false));
      this.output.event({
        type: 'question_expired',
        sessionId: this.sessionId!,
        turnId: permission.turnId,
        requestId: key,
      });
    }
  }
  /** Updates carry only changed fields; content replaces the previous content. */
  private tool(active: ActiveTurn, call: z.infer<typeof toolCallSchema>) {
    const previous = active.tools.get(call.toolCallId);
    const progress =
      previous !== undefined &&
      call.sessionUpdate === 'tool_call_update' &&
      !['completed', 'failed'].includes(previous.status) &&
      (call.status == null || call.status === previous.status);
    this.endSegment(active, progress);
    const state = previous ?? {
      title: '',
      kind: 'other',
      status: 'pending',
      input: '',
      output: '',
    };
    active.tools.set(call.toolCallId, state);
    state.title = call.title ?? state.title;
    state.kind = call.kind ?? state.kind;
    state.status = call.status ?? state.status;
    if (call.rawInput !== undefined) state.input = format(call.rawInput);
    if (call.content) {
      const text = call.content
        .map((entry) =>
          entry.type === 'diff' && entry.path
            ? entry.path
            : typeof entry.content?.text === 'string'
              ? entry.content.text
              : '',
        )
        .filter(Boolean)
        .join('\n');
      if (['completed', 'failed'].includes(state.status)) state.output = text;
      else if (call.rawInput === undefined && !state.input) state.input = text;
    }
    if (call.rawOutput !== undefined && !state.output) state.output = format(call.rawOutput);
    this.item(
      {
        id: call.toolCallId,
        type:
          state.kind === 'execute'
            ? 'commandExecution'
            : ['edit', 'delete', 'move'].includes(state.kind)
              ? 'fileChange'
              : state.kind === 'fetch'
                ? 'webSearch'
                : 'toolCall',
        status: ['completed', 'failed'].includes(state.status) ? state.status : 'running',
        text: [state.title, state.input, state.output].filter(Boolean).join('\n\n'),
      },
      false,
      progress,
    );
  }
  private endSegment(
    active: ActiveTurn,
    delta = false,
    status: 'completed' | 'interrupted' | 'failed' = 'completed',
  ) {
    const segment = active.segment;
    if (!segment) return;
    active.segment = undefined;
    this.item({ id: segment.id, type: segment.type, status, text: '' }, true, delta);
  }
  private item(item: RunItem, append = false, delta = false) {
    const active = this.active;
    if (!active) return;
    this.output.event({
      type: delta ? 'item_delta' : 'item',
      sessionId: this.sessionId!,
      turnId: active.id,
      append,
      item: { ...item, text: this.harness.redactor.output(item.text) },
    });
  }
}

function format(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function choicesOf(field: AcpFormField) {
  return (
    field.oneOf ??
    field.anyOf ??
    field.items?.anyOf ??
    field.items?.oneOf ??
    (field.enum ?? field.items?.enum)?.map(
      (value) => ({ const: value }) as { const: string; title?: string },
    )
  );
}
