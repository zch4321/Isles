import type {
  AgentControl,
  AttentionInput,
  CreateAgent,
  CreateAgents,
  CreateGroup,
  QuestionAnswer,
  SendMessage,
  UpdateAgent,
  UpdateChannel,
} from '@isles/contracts';
import { AccountService } from '../core/account-service.js';
import { AgentScheduler } from '../core/agent-scheduler.js';
import { AgentService } from '../core/agent-service.js';
import { MessageService } from '../core/message-service.js';
import { OutboundDispatcher } from '../core/outbound-dispatcher.js';
import { HttpError } from '../errors.js';
import type { HarnessRegistry } from '../harness/registry.js';
import { PlatformRegistry } from '../platforms/registry.js';
import type { Actor, ClaimedChannel, MessageInput, Store } from '../storage/store.js';
import { messageLabelsFor } from './envelope.js';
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
  private readonly scheduler: AgentScheduler;

  constructor(
    readonly store: Store,
    readonly harnesses: HarnessRegistry,
    readonly workspace: AgentWorkspace,
    readonly platforms = new PlatformRegistry(),
  ) {
    store.recoverOnBoot();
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
    this.scheduler = new AgentScheduler(store, harnesses, workspace, this.images);
    this.agents = new AgentService(store, harnesses, workspace, this.scheduler, this.accounts);
  }

  start(baseUrl: string) {
    this.scheduler.start(baseUrl);
    this.outbound.start();
    void this.accounts.start().catch((error: unknown) => {
      this.workspace.log.error({ err: error }, 'Restoring platform accounts failed');
    });
  }

  createAgent(input: CreateAgent) {
    return this.agents.createAgent(input);
  }
  createAgents(input: CreateAgents) {
    return this.agents.createAgents(input);
  }
  updateAgent(id: string, input: UpdateAgent) {
    return this.agents.updateAgent(id, input);
  }
  configureSharedWorkspaces(paths: string[]) {
    return this.agents.configureSharedWorkspaces(paths);
  }
  stop(id: string) {
    return this.scheduler.stop(id);
  }
  resume(id: string) {
    return this.scheduler.resume(id);
  }
  async setAgentControl(id: string, control: AgentControl) {
    if (control === 'running') await this.resume(id);
    else await this.stop(id);
    return this.store.publicAgent(id);
  }
  newSession(id: string) {
    return this.agents.newSession(id);
  }
  deleteAgent(id: string) {
    return this.agents.deleteAgent(id);
  }
  answer(id: string, questionId: string, value: QuestionAnswer) {
    return this.scheduler.answer(id, questionId, value);
  }

  send(channelId: string, input: SendMessage) {
    const channel = this.store.getChannel(channelId);
    if (channel.agentId && this.scheduler.isDeleting(channel.agentId))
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
      this.store.getAgent(agentId),
      channelId,
      imagePaths,
    );
    checkCurrent();
    return this.messages.publish(agentId, channelId, {
      ...input,
      imageIds: images.map((image) => image.id),
    });
  }

  messageLabels(agentId: string) {
    return messageLabelsFor(this.store, agentId);
  }
  getAttention(agentId: string, channelId: string) {
    return this.messages.getAttention(agentId, channelId);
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
    return this.scheduler.withInbox(agentId, async (checkCurrent) => {
      const page = await prepare();
      checkCurrent();
      for (const entry of page.input)
        if (
          !this.store.isMember(entry.channel.id, agentId) ||
          this.store.groupDeletedAt(entry.channel.id)
        )
          throw new HttpError(403, '频道成员关系已更新，请重新查询频道');
      this.store.markMessagesReceived(
        agentId,
        page.input.flatMap((entry) => entry.messages),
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
  removeMember(channelId: string, agentId: string) {
    return this.messages.removeMember(channelId, agentId);
  }
  deleteGroup(channelId: string) {
    return this.messages.deleteGroup(channelId);
  }
  updateChannel(channelId: string, input: UpdateChannel) {
    return this.messages.updateChannel(channelId, input);
  }

  private async closePlatforms() {
    try {
      await this.outbound.close();
    } finally {
      await this.accounts.close();
    }
  }

  async close() {
    const results = await Promise.allSettled([
      this.scheduler.close(),
      this.agents.close(),
      this.closePlatforms(),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
