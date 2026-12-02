import type { CreateAgent, CreateAgents, UpdateAgent } from '@isles/contracts';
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
import type { AgentRecord, NewAgent, Store } from '../storage/store.js';
import type { AccountService } from './account-service.js';
import type { AgentScheduler } from './agent-scheduler.js';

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
  ) {
    this.log = workspace.log.child({ module: 'agent-service' });
  }

  async createAgent(input: CreateAgent) {
    const prepared = await this.prepareAgent(input);
    const agent = this.store.agents.create(this.withSharedWorkspaces(prepared));
    this.startCreatedAgent(agent);
    return this.store.agents.public(agent.id);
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
  private async prepareAgent(input: CreateAgent): Promise<NewAgent> {
    this.scheduler.assertReady();
    const adapter = this.harnesses.get(input.harness);
    this.validateSteer(adapter.descriptor.capabilities.steer, input.steerEnabled);
    const status = await adapter.catalog.status();
    if (!status.available || !status.authenticated)
      throw new HttpError(503, status.error ?? `${adapter.descriptor.displayName} 原生认证不可用`);
    const model = (await adapter.catalog.models()).find((m) => m.model === input.model);
    if (!model || !model.supportedReasoningEfforts.includes(input.reasoningEffort))
      throw new HttpError(400, '请选择实际可用的模型和推理等级');
    this.scheduler.assertReady();
    return {
      ...input,
      workspacePaths: normalizeWorkspacePaths(input.workspacePaths ?? []),
      canCreateGroups: input.canCreateGroups ?? false,
      steerEnabled: input.steerEnabled ?? false,
      dangerFullAccess: input.dangerFullAccess ?? false,
      nativeHome: adapter.nativeHome,
    };
  }
  async updateAgent(id: string, update: UpdateAgent) {
    let agent = this.scheduler.managed(id);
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
    if (update.workspacePaths !== undefined)
      update = { ...update, workspacePaths: normalizeWorkspacePaths(update.workspacePaths) };
    const changed = Object.fromEntries(
      Object.entries(update).filter(
        ([key, value]) =>
          value !== undefined &&
          (key === 'workspacePaths'
            ? JSON.stringify(value) !== JSON.stringify(agent.workspacePaths)
            : value !== agent[key as keyof AgentRecord]),
      ),
    ) as Partial<
      Pick<
        AgentRecord,
        | 'name'
        | 'model'
        | 'reasoningEffort'
        | 'canCreateGroups'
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
