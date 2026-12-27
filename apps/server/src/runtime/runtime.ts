import type { EventsConfig } from '@isles/config';
import type { AgentControl, AttentionInput, CreateGroup, SendMessage } from '@isles/contracts';
import { AccountService } from '../core/account-service.js';
import { AgentScheduler } from '../core/agent-scheduler.js';
import { EventService } from '../core/event-service.js';
import { Directory } from '../core/directory.js';
import { AgentService } from '../core/agent-service.js';
import { AgentTools } from '../core/agent-tools.js';
import { MessageService } from '../core/message-service.js';
import { OutboundDispatcher } from '../core/outbound-dispatcher.js';
import { TimerService, type TimerClock } from '../core/timer-service.js';
import { HttpError } from '../errors.js';
import type { HarnessRegistry } from '../harness/registry.js';
import { PlatformRegistry } from '../platforms/registry.js';
import { isAdminDirect } from '../storage/channels.js';
import type { Actor, ClaimedChannel, MessageInput, Store } from '../storage/store.js';
import { MessageImages } from './images.js';
import type { AgentWorkspace } from './workspace.js';

interface InboxQuery {
  channelId?: string | undefined;
  platform?: string | undefined;
  limit: number;
}

/** Composes the services used by the Web and MCP endpoints. */
export class Runtime {
  readonly images: MessageImages;
  readonly messages: MessageService;
  readonly accounts: AccountService;
  readonly outbound: OutboundDispatcher;
  readonly agents: AgentService;
  readonly tools: AgentTools;
  readonly scheduler: AgentScheduler;
  readonly directory: Directory;
  readonly timers: TimerService;
  readonly events: EventService;

  constructor(
    readonly store: Store,
    readonly harnesses: HarnessRegistry,
    readonly workspace: AgentWorkspace,
    readonly platforms = new PlatformRegistry(),
    options: { timerClock?: TimerClock; events?: EventsConfig | null } = {},
  ) {
    store.runs.recoverOnBoot();
    this.images = new MessageImages(store, workspace);
    this.messages = new MessageService(store, this.images, workspace.redactor, workspace.log);
    this.accounts = new AccountService(store, this.messages, platforms, workspace);
    this.outbound = new OutboundDispatcher(
      store,
      this.accounts,
      this.images,
      workspace.redactor,
      workspace.log,
    );
    this.directory = new Directory(store);
    this.timers = new TimerService(store, workspace.redactor, workspace.log, options.timerClock);
    this.events = new EventService(
      store,
      workspace.redactor,
      workspace.log,
      options.events ?? null,
      workspace.sharedDir,
    );
    this.scheduler = new AgentScheduler(store, harnesses, workspace, this.images);
    this.tools = new AgentTools(workspace.toolConfig, this.scheduler, workspace.redactor, store);
    this.agents = new AgentService(
      store,
      harnesses,
      workspace,
      this.scheduler,
      this.accounts,
      this.tools,
    );
  }

  start(baseUrl: string) {
    this.tools.start(baseUrl);
    this.scheduler.start(baseUrl);
    this.outbound.start();
    this.timers.start();
    void this.accounts.start().catch((error: unknown) => {
      this.workspace.log.error({ err: error }, 'Restoring platform accounts failed');
    });
  }

  async setAgentControl(id: string, control: AgentControl) {
    if (control === 'running') await this.scheduler.resume(id);
    else await this.scheduler.stop(id);
    return this.store.agents.public(id);
  }

  /** Applies the control to the Agent and every existing descendant; all are attempted before the first failure is reported. */
  async setSubtreeControl(id: string, control: AgentControl) {
    const members = this.store.agents.subtree(id);
    const results = await Promise.allSettled(
      members.map((agent) => this.setAgentControl(agent.id, control)),
    );
    const failure = results.findIndex((entry) => entry.status === 'rejected');
    if (failure >= 0) {
      const reason = (results[failure] as PromiseRejectedResult).reason as unknown;
      if (reason instanceof HttpError)
        throw new HttpError(reason.statusCode, `${members[failure]!.name}：${reason.message}`);
      throw reason;
    }
    return members.map((agent) => this.store.agents.public(agent.id));
  }

  send(channelId: string, input: SendMessage) {
    const channel = this.store.channels.get(channelId);
    if (isAdminDirect(channel) && this.scheduler.isDeleting(channel.agentId!))
      throw new HttpError(409, 'Agent 正在删除，私聊即将转为只读');
    return this.messages.send(channelId, input);
  }

  /** Publish an Agent's official message. */
  publish(agentId: string, channelId: string, input: MessageInput) {
    this.scheduler.running(agentId);
    return this.messages.publish(agentId, channelId, input);
  }

  async publishImages(
    agentId: string,
    channelId: string,
    input: MessageInput,
    imagePaths: readonly string[],
  ) {
    const checkCurrent = this.scheduler.controlGuard(
      agentId,
      'Agent 的运行状态已更新，请重新发送图片',
    );
    const images = await this.images.importFiles(
      this.store.agents.get(agentId),
      channelId,
      imagePaths,
    );
    checkCurrent();
    return this.messages.publish(agentId, channelId, {
      ...input,
      imageIds: images.map((image) => image.id),
    });
  }

  setAttention(
    agentId: string,
    channelId: string,
    input: AttentionInput,
    updatedBy: 'agent' | 'admin' = 'agent',
  ) {
    if (updatedBy === 'agent') this.scheduler.running(agentId);
    return this.messages.setAttention(agentId, channelId, input, updatedBy);
  }

  // MCP history and inbox reads share the same native input admission lock.
  listAgentMessages(
    agentId: string,
    channelId: string,
    query: { after?: number; before?: number; limit?: number },
  ) {
    this.scheduler.running(agentId);
    return this.messages.listAgentMessages(agentId, channelId, query);
  }

  receiveMessages(agentId: string, query: InboxQuery) {
    this.scheduler.running(agentId);
    return this.messages.receiveMessages(agentId, query);
  }

  receiveWithContent<T>(
    agentId: string,
    query: InboxQuery,
    prepare: (page: { input: ClaimedChannel[]; hasMore: boolean }) => Promise<T>,
  ): Promise<T> {
    return this.readWithContent(agentId, async () => {
      const page = this.messages.receiveMessages(agentId, query, false);
      return { input: page.input, value: await prepare(page) };
    });
  }

  readWithContent<T>(
    agentId: string,
    prepare: () => Promise<{ input: ClaimedChannel[]; value: T }>,
  ): Promise<T> {
    return this.scheduler.withInbox(agentId, async (checkCurrent, runId) => {
      const page = await prepare();
      checkCurrent();
      for (const entry of page.input)
        if (
          !this.store.channels.isMember(entry.channel.id, agentId) ||
          this.store.channels.deletedAt(entry.channel.id)
        )
          throw new HttpError(403, '频道成员关系已更新，请重新查询频道');
      this.store.deliveries.markReceived(
        agentId,
        page.input.flatMap((entry) => entry.messages),
        runId,
      );
      return page.value;
    });
  }

  createGroup(actor: Actor, input: CreateGroup) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.messages.createGroup(actor, input);
  }
  addMembers(channelId: string, actor: Actor, agentIds: string[]) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.messages.addMembers(channelId, actor, agentIds);
  }

  removeFromGroup(channelId: string, actor: Actor, agentId: string) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.messages.removeMember(channelId, agentId, actor);
  }
  deleteGroup(channelId: string, actor: Actor) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.messages.deleteGroup(channelId, actor);
  }

  createTimer(actor: Actor, input: Parameters<TimerService['create']>[1]) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.timers.create(actor, input);
  }

  deleteTimer(actor: Actor, timerId: string) {
    if (actor !== 'admin') this.scheduler.running(actor);
    this.timers.delete(timerId, actor);
  }

  createEventSource(actor: Actor, input: { name: string; channelId: string }) {
    if (actor !== 'admin') this.scheduler.running(actor);
    return this.events.create(actor, input);
  }

  deleteEventSource(actor: Actor, id: string) {
    if (actor !== 'admin') this.scheduler.running(actor);
    this.events.delete(id, actor);
  }

  private async closePlatforms() {
    try {
      await this.outbound.close();
    } finally {
      await this.accounts.close();
    }
  }

  async close() {
    this.timers.close();
    const results = await Promise.allSettled([
      this.scheduler.close(),
      this.tools.close(),
      this.agents.close(),
      this.closePlatforms(),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
