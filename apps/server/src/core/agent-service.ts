import type {
  AgentPermissions,
  AgentPermissionsInput,
  CreateAgent,
  CreateAgents,
  UpdateAgent,
} from '@isles/contracts';
import { HttpError } from '../errors.js';
import type { HarnessRegistry } from '../harness/registry.js';
import type { Logger } from '../logging.js';
import type { AgentWorkspace } from '../runtime/workspace.js';
import {
  mergeWorkspacePaths,
  normalizeWorkspacePaths,
  workspacePathIdentity,
  workspacePathKey,
} from '../runtime/workspace-paths.js';
import {
  mergePermissions,
  NO_PERMISSIONS,
  type AgentRecord,
  type NewAgent,
  type Store,
} from '../storage/store.js';
import type { AccountService } from './account-service.js';
import type { AgentScheduler } from './agent-scheduler.js';
import type { AgentTools } from './agent-tools.js';

/** What an Agent may choose for a new Agent; everything else is inherited or defaulted. */
export interface AgentCreation {
  name: string;
  role?: string | undefined;
  instructions?: string | undefined;
  harness?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
  permissions?: AgentPermissionsInput | undefined;
  tools?: string[] | undefined;
  skills?: string[] | undefined;
  workspacePaths?: string[] | undefined;
  dangerFullAccess?: boolean | undefined;
  steerEnabled?: boolean | undefined;
}

const PERMISSION_KEYS = Object.keys(NO_PERMISSIONS) as (keyof AgentPermissions)[];

/** Application use cases for native Agent configuration and lifecycle. */
export class AgentService {
  private readonly log: Logger;
  private workspaceSettingsTask: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly harnesses: HarnessRegistry,
    private readonly workspace: AgentWorkspace,
    private readonly scheduler: AgentScheduler,
    private readonly accounts: AccountService,
    private readonly tools: AgentTools,
  ) {
    this.log = workspace.log.child({ module: 'agent-service' });
  }

  async createAgent(input: CreateAgent) {
    const prepared = await this.prepareAgent(input);
    const agent = this.store.agents.create(this.withSharedWorkspaces(prepared));
    this.startCreatedAgent(agent);
    return this.store.agents.public(agent.id);
  }

  /** The creator may grant only what it holds itself, and its Admin-granted scope bounds the rest. */
  private authorizeCreation(creatorId: string, input: AgentCreation) {
    const creator = this.scheduler.running(creatorId);
    this.requireCreateAgents(creator);
    this.checkGrantedAccess(creator, input);
    return creator;
  }
  private requireCreateAgents(creator: AgentRecord) {
    if (!creator.permissions.createAgents) throw new HttpError(403, '该 Agent 没有创建 Agent 权限');
  }
  private checkGrantedAccess(creator: AgentRecord, input: AgentCreation | UpdateAgent) {
    this.tools.validate(input, creator);
    if (input.dangerFullAccess && !creator.dangerFullAccess)
      throw new HttpError(403, '创建者没有完全访问权限，不能授予新 Agent');
    const exceeded = PERMISSION_KEYS.filter(
      (key) => input.permissions?.[key] === true && !creator.permissions[key],
    );
    if (exceeded.length)
      throw new HttpError(403, `创建者没有 ${exceeded.join('、')} 权限，不能授予新 Agent`);
    if (input.workspacePaths) {
      const allowed = new Set(
        mergeWorkspacePaths(this.workspace.sharedWorkspacePaths, creator.workspacePaths).map(
          workspacePathIdentity,
        ),
      );
      const workspacePaths = normalizeWorkspacePaths(input.workspacePaths ?? []);
      const outside = workspacePaths.find((path) => !allowed.has(workspacePathIdentity(path)));
      if (outside !== undefined) throw new HttpError(403, `创建者的附加目录不包含：${outside}`);
    }
  }

  /** Returns once the Agent is recorded; its native session starts in the background. */
  async createAgentFor(creatorId: string, input: AgentCreation) {
    const creator = this.authorizeCreation(creatorId, input);
    const harness = input.harness ?? creator.harness;
    const adapter = this.harnesses.get(harness);
    const sameHarness = harness === creator.harness;
    let model = input.model ?? (sameHarness ? creator.model : undefined);
    let reasoningEffort =
      input.reasoningEffort ??
      (sameHarness && model === creator.model ? creator.reasoningEffort : undefined);
    if (model === undefined || reasoningEffort === undefined) {
      await this.assertHarnessReady(adapter);
      const models = await adapter.catalog.models();
      const entry =
        model === undefined
          ? (models.find((candidate) => candidate.isDefault) ?? models[0])
          : models.find((candidate) => candidate.model === model);
      if (!entry) throw new HttpError(400, '请选择实际可用的模型和推理等级');
      model = entry.model;
      reasoningEffort ??= entry.defaultReasoningEffort;
    }
    const prepared = await this.prepareAgent(
      {
        harness,
        name: input.name,
        role: input.role,
        instructions: input.instructions,
        model,
        reasoningEffort,
        permissions: input.permissions ?? {},
        tools: input.tools ?? [],
        skills: input.skills ?? [],
        steerEnabled:
          input.steerEnabled ?? (creator.steerEnabled && adapter.descriptor.capabilities.steer),
        dangerFullAccess: input.dangerFullAccess ?? false,
        workspacePaths: input.workspacePaths ?? [],
      },
      creatorId,
    );
    // Catalog lookups yield; the creator's permissions may have changed meanwhile.
    this.authorizeCreation(creatorId, input);
    const agent = this.store.agents.create(this.withSharedWorkspaces(prepared));
    this.startCreatedAgent(agent);
    return {
      agentId: agent.id,
      channelId: this.store.channels.requireAgentDirect(creatorId, agent.id).id,
    };
  }

  /** Execution access follows live creation links. A deleted parent breaks the chain. */
  executionTarget(creatorId: string, agentId: string) {
    this.requireCreateAgents(this.scheduler.running(creatorId));
    const target = this.scheduler.managed(agentId);
    let current = target;
    while (current.lifecycle !== 'deleted' && current.createdBy !== 'admin') {
      if (current.createdBy === creatorId) return target;
      current = this.store.agents.get(current.createdBy);
    }
    throw new HttpError(403, '请选择自己创建的成员或其下属');
  }

  /** Configuration and lifetime changes are reserved for the direct creator. */
  private managedChild(creatorId: string, agentId: string) {
    const creator = this.scheduler.running(creatorId);
    this.requireCreateAgents(creator);
    const child = this.store.agents.get(agentId);
    if (child.createdBy !== creatorId || child.lifecycle === 'deleted')
      throw new HttpError(403, '只能管理自己直接创建的 Agent');
    return creator;
  }
  async updateAgentFor(creatorId: string, agentId: string, update: UpdateAgent) {
    const check = () => this.checkGrantedAccess(this.managedChild(creatorId, agentId), update);
    check();
    return this.updateAgent(agentId, update, check);
  }
  async newSessionFor(creatorId: string, agentId: string) {
    this.managedChild(creatorId, agentId);
    return this.newSession(agentId);
  }
  async deleteAgentFor(creatorId: string, agentId: string) {
    this.managedChild(creatorId, agentId);
    return this.deleteAgent(agentId);
  }
  async createAgents(input: CreateAgents) {
    const { count = 1, ...configuration } = input;
    const prepared = await this.prepareAgent(configuration);
    const agents = this.store.agents.createMany(this.withSharedWorkspaces(prepared), count);
    for (const agent of agents) this.startCreatedAgent(agent);
    return agents.map((agent) => this.store.agents.public(agent.id));
  }
  private startCreatedAgent(agent: AgentRecord) {
    this.log.info({ agentId: agent.id, harness: agent.harness }, 'Agent created');
    this.scheduler.kick(agent.id);
  }
  private withSharedWorkspaces(agent: NewAgent): NewAgent {
    return {
      ...agent,
      workspacePaths: normalizeWorkspacePaths(
        mergeWorkspacePaths(this.workspace.sharedWorkspacePaths, agent.workspacePaths ?? []),
      ),
    };
  }
  configureSharedWorkspaces(paths: string[]) {
    this.scheduler.assertOpen();
    // Keep the saved defaults and their one-way additions ordered across concurrent UI saves.
    const operation = this.workspaceSettingsTask.then(async () => {
      const selected = normalizeWorkspacePaths(paths);
      const previous = new Set(this.workspace.sharedWorkspacePaths.map(workspacePathIdentity));
      const additions = selected.filter((path) => !previous.has(workspacePathKey(path)));
      await this.workspace.configureSharedWorkspaces(selected);
      this.store.agents.appendWorkspacePaths(
        this.store.agents.list().map((agent) => agent.id),
        additions,
      );
      return this.workspace.workspaceSettings();
    });
    this.workspaceSettingsTask = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
  private async assertHarnessReady(adapter: ReturnType<HarnessRegistry['get']>) {
    const status = await adapter.catalog.status();
    if (!status.available || !status.authenticated)
      throw new HttpError(503, status.error ?? `${adapter.descriptor.displayName} 原生认证不可用`);
  }
  private async prepareAgent(input: CreateAgent, createdBy?: string): Promise<NewAgent> {
    this.scheduler.assertReady();
    this.tools.validate(input);
    const adapter = this.harnesses.get(input.harness);
    this.validateSteer(adapter.descriptor.capabilities.steer, input.steerEnabled);
    await this.assertHarnessReady(adapter);
    const model = (await adapter.catalog.models()).find((m) => m.model === input.model);
    if (!model || !model.supportedReasoningEfforts.includes(input.reasoningEffort))
      throw new HttpError(400, '请选择实际可用的模型和推理等级');
    this.scheduler.assertReady();
    return {
      ...input,
      workspacePaths: normalizeWorkspacePaths(input.workspacePaths ?? []),
      permissions: input.permissions ?? {},
      ...(createdBy !== undefined && { createdBy }),
      steerEnabled: input.steerEnabled ?? false,
      dangerFullAccess: input.dangerFullAccess ?? false,
      nativeHome: adapter.nativeHome,
    };
  }
  async updateAgent(id: string, update: UpdateAgent, authorize?: () => void) {
    let agent = this.scheduler.managed(id);
    this.tools.validate(update);
    const adapter = this.harnesses.get(agent.harness);
    this.validateSteer(adapter.descriptor.capabilities.steer, update.steerEnabled);
    const changesModel = () =>
      (update.model !== undefined && update.model !== agent.model) ||
      (update.reasoningEffort !== undefined && update.reasoningEffort !== agent.reasoningEffort);
    if (changesModel()) {
      const status = await adapter.catalog.status();
      agent = this.scheduler.managed(id);
      if (changesModel()) {
        if (!status.available || !status.authenticated)
          throw new HttpError(
            503,
            status.error ?? `${adapter.descriptor.displayName} 原生认证不可用`,
          );
        const models = await adapter.catalog.models();
        // Another partial edit may have completed while the catalog was loading.
        agent = this.scheduler.managed(id);
        if (changesModel()) {
          const model = models.find((m) => m.model === (update.model ?? agent.model));
          if (
            !model ||
            !model.supportedReasoningEfforts.includes(
              update.reasoningEffort ?? agent.reasoningEffort,
            )
          )
            throw new HttpError(400, '请选择实际可用的模型和推理等级');
        }
      }
    }
    authorize?.();
    if (update.workspacePaths !== undefined)
      update = { ...update, workspacePaths: normalizeWorkspacePaths(update.workspacePaths) };
    if (update.permissions !== undefined)
      update = {
        ...update,
        permissions: mergePermissions(agent.permissions, update.permissions),
      };
    const changed = Object.fromEntries(
      Object.entries(update).filter(
        ([key, value]) =>
          value !== undefined &&
          (key === 'workspacePaths' || key === 'permissions' || key === 'tools' || key === 'skills'
            ? JSON.stringify(value) !== JSON.stringify(agent[key])
            : value !== agent[key as keyof AgentRecord]),
      ),
    ) as Partial<
      Pick<
        AgentRecord,
        | 'name'
        | 'model'
        | 'reasoningEffort'
        | 'permissions'
        | 'tools'
        | 'skills'
        | 'steerEnabled'
        | 'dangerFullAccess'
        | 'workspacePaths'
      >
    >;
    if (Object.keys(changed).length) this.store.agents.update(id, changed);
    return this.store.agents.public(id);
  }

  private validateSteer(supported: boolean, enabled: boolean | undefined) {
    if (enabled && !supported) throw new HttpError(400, '该 Harness 不支持 steer 投递');
  }

  async newSession(id: string) {
    await this.scheduler.replaceSession(id);
    return this.store.agents.public(id);
  }

  async deleteAgent(id: string) {
    if (this.store.agents.get(id).lifecycle === 'deleted') return this.store.agents.public(id);
    let blocked = false;
    try {
      return await this.scheduler.remove(
        id,
        () => {
          this.accounts.blockAgent(id);
          blocked = true;
        },
        async () => {
          await this.accounts.deleteForAgent(id);
          const deleted = this.store.agents.delete(id);
          this.log.info({ agentId: id }, 'Agent deleted');
          return deleted;
        },
      );
    } finally {
      if (blocked) this.accounts.unblockAgent(id);
    }
  }

  close() {
    return this.workspaceSettingsTask;
  }
}
