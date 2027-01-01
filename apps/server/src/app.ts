import fastifyStatic from '@fastify/static';
import { ConfigurationError, isCliHarness, type ConfigManager } from '@isles/config';
import {
  ADMIN_PARTICIPANT_ID,
  addMembersSchema,
  answerQuestionSchema,
  attentionInputSchema,
  createAccountSchema,
  createAdminLinkCodeSchema,
  createAgentSchema,
  createAgentsSchema,
  cliConfigurationUpdateSchema,
  createGroupSchema,
  createEventSourceSchema,
  createTimerSchema,
  MAX_IMAGE_BYTES,
  platformIdSchema,
  sendMessageSchema,
  updateAccountSchema,
  updateAgentSchema,
  resolveDeliverySchema,
  updateChannelSchema,
  updateEventSourceSchema,
  updateTimerSchema,
  workspaceSettingsUpdateSchema,
  type HealthResponse,
  type PendingResponse,
} from '@isles/contracts';
import { sql } from 'drizzle-orm';
import Fastify, { LogController, type FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError, Redactor } from './errors.js';
import { chatExportFormatter } from './chat/markdown.js';
import { AccountConflictError } from './core/account-service.js';
import type { TimerClock } from './core/timer-service.js';
import { buildEventServer } from './events/http.js';
import { defaultAdapters } from './harness/defaults.js';
import { HarnessRegistry } from './harness/registry.js';
import type { HarnessAdapter } from './harness/types.js';
import type { LogStream } from './logging.js';
import { registerMcp } from './mcp/server.js';
import { PlatformRegistry } from './platforms/registry.js';
import { TelegramPlatformAdapter } from './platforms/telegram/adapter.js';
import type { PlatformAdapter } from './platforms/types.js';
import { Runtime } from './runtime/runtime.js';
import { AgentWorkspace } from './runtime/workspace.js';
import { openDatabase } from './storage/database.js';
import { acquireDataLock } from './storage/lock.js';
import { Store } from './storage/store.js';

export interface AppOptions {
  config: ConfigManager;
  webRoot?: string;
  /** Receives JSON log lines at the configured level; logging is off without it. */
  logStream?: LogStream;
  adapterFactory?: (workspace: AgentWorkspace, config: ConfigManager) => HarnessAdapter[];
  platformAdapters?: readonly PlatformAdapter[];
  runtimeUrl?: string;
  /** Replaces the system clock that drives timers. */
  timerClock?: TimerClock;
}

export async function buildApp(options: AppOptions) {
  const { dataDir, workspaceDir, sharedDir } = options.config.current;
  await mkdir(sharedDir, { recursive: true });
  const releaseDataLock = acquireDataLock(dataDir);
  const redactor = new Redactor();
  const app = Fastify({
    logger: options.logStream
      ? {
          level: options.config.current.logLevel,
          stream: options.logStream,
          // Errors may carry native credentials; every logged `err` passes the shared redactor.
          serializers: { err: (error: unknown) => redactor.error(error) },
        }
      : false,
    bodyLimit: 100_000,
    logController: new LogController({ disableRequestLogging: true }),
  });
  let database;
  try {
    database = openDatabase(dataDir, releaseDataLock);
  } catch (error) {
    releaseDataLock();
    throw error;
  }
  const workspace = new AgentWorkspace(options.config, app.log, redactor);
  let runtime: Runtime;
  try {
    const harnesses = new HarnessRegistry(
      options.adapterFactory?.(workspace, options.config) ??
        defaultAdapters(options.config, workspace),
    );
    runtime = new Runtime(
      new Store(database, workspaceDir, (error, event) =>
        workspace.log.error(
          { err: error, eventType: event.type, eventId: event.id },
          'Event listener failed',
        ),
      ),
      harnesses,
      workspace,
      new PlatformRegistry(
        options.platformAdapters ?? [
          new TelegramPlatformAdapter(options.config.current.platforms.telegram, {
            log: workspace.log.child({ module: 'telegram' }),
          }),
        ],
      ),
      {
        ...(options.timerClock && { timerClock: options.timerClock }),
        events: options.config.current.events,
      },
    );
  } catch (error) {
    database.sqlite.close();
    releaseDataLock();
    throw error;
  }
  if (options.runtimeUrl) runtime.start(options.runtimeUrl);
  const { store, messages, accounts, outbound, platforms } = runtime;
  app.decorate('isles', { runtime, store, messages, accounts, outbound, platforms });

  app.addHook('onListen', async () => {
    const address = app.server.address();
    if (address && typeof address !== 'string') runtime.start(`http://127.0.0.1:${address.port}`);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ConfigurationError)
      return reply.code(400).send({ error: workspace.redactor.text(error.message) });
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        error: '请求参数无效',
        details: error.issues.map((i) => ({ path: i.path, message: i.message })),
      });
    if (error instanceof AccountConflictError) {
      const { accountId, agentId, message } = error;
      return reply
        .code(error.statusCode)
        .header('Location', `/api/agents/${agentId}/accounts/${accountId}`)
        .send({ error: message, accountId, agentId });
    }
    if (error instanceof HttpError)
      return reply.code(error.statusCode).send({ error: error.message });
    const status =
      error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
        ? error.statusCode
        : 500;
    if (status >= 500)
      request.log.error(
        { err: error, method: request.method, url: request.url.split('?')[0] },
        'Request failed',
      );
    return reply
      .code(status)
      .send({ error: status < 500 ? '请求无效' : '服务处理失败，请检查运行状态' });
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = request.headers.origin;
    if (origin) {
      let hostname: string;
      try {
        hostname = new URL(origin).hostname;
      } catch {
        throw new HttpError(403, '请求来源无效');
      }
      if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]')
        throw new HttpError(403, '仅允许本机 Web 来源');
    }
  });

  // The webhook listener runs on its own port and starts with the app.
  const eventConfig = options.config.current.events;
  const eventServer = eventConfig
    ? buildEventServer(runtime.events, app.log.child({ module: 'events' }))
    : null;
  /** The bound webhook address, for a port assigned by the system. */
  app.decorate('eventsAddress', () => {
    const address = eventServer?.server.address();
    return address && typeof address !== 'string'
      ? { host: address.address, port: address.port }
      : null;
  });
  if (eventServer && eventConfig)
    app.addHook('onReady', async () => {
      await eventServer.listen({ host: eventConfig.host, port: eventConfig.port });
    });

  app.addHook('onClose', async () => {
    try {
      await eventServer?.close();
      database.sqlite.close();
    } finally {
      releaseDataLock();
    }
  });

  app.get<{ Reply: HealthResponse }>('/api/health', async (_request, reply) => {
    database.db.get(sql`select 1`);
    reply.header('Cache-Control', 'no-store');
    return { status: 'ok', service: 'isles', database: 'ready' };
  });

  app.get('/api/harnesses', () => ({ harnesses: runtime.harnesses.list() }));
  app.get('/api/capabilities', () => runtime.tools.list());
  app.get('/api/platforms', () => ({ platforms: platforms.list() }));
  app.get<{ Reply: PendingResponse }>('/api/pending', () => ({ items: store.views.listPending() }));
  app.get('/api/overview', (request) => {
    const { hours } = z
      .object({ hours: z.coerce.number().int().min(1).max(168).default(24) })
      .parse(request.query);
    return store.views.overview(hours);
  });
  app.get('/api/comparisons', () => ({
    items: store.views.recentComparisons().filter(({ id }) => z.uuid().safeParse(id).success),
  }));
  app.get<{ Params: { id: string } }>('/api/comparisons/:id', (request) => ({
    messages: store.views.comparison(z.uuid().parse(request.params.id)),
  }));
  app.get('/api/attention', () => ({ attention: store.attention.list() }));
  app.get('/api/workspaces', () => workspace.workspaceSettings());
  app.put('/api/workspaces', (request) =>
    runtime.agents.configureSharedWorkspaces(
      workspaceSettingsUpdateSchema.parse(request.body).workspacePaths,
    ),
  );
  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>(
    '/api/harnesses/:id/status',
    (request) => {
      const adapter = runtime.harnesses.get(request.params.id);
      if (request.query.refresh === 'true') adapter.invalidate();
      return adapter.catalog.status();
    },
  );
  app.get<{ Params: { id: string } }>('/api/harnesses/:id/models', async (request) => ({
    models: await runtime.harnesses.get(request.params.id).catalog.models(),
  }));
  const cliHarness = (id: string) => {
    const adapter = runtime.harnesses.get(id);
    if (adapter.descriptor.configuration !== 'cli-path' || !isCliHarness(id))
      throw new HttpError(404, `${id} 没有可执行路径设置`);
    return { adapter, id };
  };
  app.get<{ Params: { id: string } }>('/api/harnesses/:id/config', (request) =>
    options.config.cliConfiguration(cliHarness(request.params.id).id),
  );
  app.put<{ Params: { id: string } }>('/api/harnesses/:id/config', async (request) => {
    const { adapter, id } = cliHarness(request.params.id);
    const { binaryPath } = cliConfigurationUpdateSchema.parse(request.body);
    const configuration = await options.config.configureCliBinary(id, binaryPath);
    adapter.invalidate();
    return configuration;
  });
  app.get('/api/agents', (request) => {
    const { includeDeleted } = z
      .object({ includeDeleted: z.enum(['true', 'false']).optional() })
      .strict()
      .parse(request.query);
    return { agents: store.agents.list(includeDeleted === 'true'), cursor: store.cursor() };
  });
  app.post('/api/agents', async (request, reply) =>
    reply.code(201).send(await runtime.agents.createAgent(createAgentSchema.parse(request.body))),
  );
  app.post('/api/agents/batch', async (request, reply) =>
    reply
      .code(201)
      .send({ agents: await runtime.agents.createAgents(createAgentsSchema.parse(request.body)) }),
  );
  app.get<{ Params: { id: string } }>('/api/agents/:id', (request) =>
    store.views.agentDetail(request.params.id),
  );
  app.patch<{ Params: { id: string } }>('/api/agents/:id', (request) =>
    runtime.agents.updateAgent(request.params.id, updateAgentSchema.parse(request.body)),
  );
  app.delete<{ Params: { id: string } }>('/api/agents/:id', (request) =>
    runtime.agents.deleteAgent(request.params.id),
  );
  const controlQuery = z.object({ subtree: z.enum(['true', 'false']).optional() }).strict();
  const control = (value: 'stopped' | 'running') => async (request: FastifyRequest) => {
    const { id } = request.params as { id: string };
    const { subtree } = controlQuery.parse(request.query);
    return subtree === 'true'
      ? { agents: await runtime.setSubtreeControl(id, value) }
      : runtime.setAgentControl(id, value);
  };
  app.post('/api/agents/:id/stop', control('stopped'));
  app.post('/api/agents/:id/resume', control('running'));
  app.post<{ Params: { id: string } }>('/api/agents/:id/interrupt', (request) =>
    runtime.scheduler.interrupt(
      request.params.id,
      z.object({ runId: z.uuid() }).parse(request.body).runId,
    ),
  );
  app.post<{ Params: { id: string } }>('/api/agents/:id/new-session', (request) =>
    runtime.agents.newSession(request.params.id),
  );
  type AccountParams = { id: string; accountId: string };
  const agentAccount = ({ id, accountId }: AccountParams) => {
    const account = accounts.get(accountId);
    if (account.agentId !== id) throw new HttpError(404, '请在该 Agent 的账号列表中选择账号');
    return account;
  };
  app.get('/api/accounts', () => ({ accounts: accounts.list() }));
  app.patch<{ Params: { id: string } }>('/api/accounts/:id', ({ params, body }) =>
    accounts.update(params.id, updateAccountSchema.parse(body)),
  );
  app.post<{ Params: { id: string } }>('/api/accounts/:id/enable', ({ params }) =>
    accounts.enable(params.id),
  );
  app.post<{ Params: { id: string } }>('/api/accounts/:id/disable', ({ params }) =>
    accounts.disable(params.id),
  );
  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async ({ params }, reply) => {
    await accounts.delete(params.id);
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string } }>('/api/agents/:id/accounts', (request) => ({
    accounts: accounts.list(request.params.id),
  }));
  app.post<{ Params: { id: string } }>('/api/agents/:id/accounts', async (request, reply) =>
    reply
      .code(201)
      .send(await accounts.create(request.params.id, createAccountSchema.parse(request.body))),
  );
  app.get<{ Params: AccountParams }>('/api/agents/:id/accounts/:accountId', (request) =>
    agentAccount(request.params),
  );
  app.patch<{ Params: AccountParams }>('/api/agents/:id/accounts/:accountId', (request) =>
    accounts.update(agentAccount(request.params).id, updateAccountSchema.parse(request.body)),
  );
  app.delete<{ Params: AccountParams }>(
    '/api/agents/:id/accounts/:accountId',
    async (request, reply) => {
      await accounts.delete(agentAccount(request.params).id);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: AccountParams }>('/api/agents/:id/accounts/:accountId/enable', (request) =>
    accounts.enable(agentAccount(request.params).id),
  );
  app.post<{ Params: AccountParams }>('/api/agents/:id/accounts/:accountId/disable', (request) =>
    accounts.disable(agentAccount(request.params).id),
  );
  app.post('/api/admin/link-codes', (request, reply) => {
    const { platform } = createAdminLinkCodeSchema.parse(request.body ?? {});
    return reply.code(201).send(accounts.createLinkCode(platform));
  });
  app.get('/api/admin/identities', () => ({ identities: accounts.listAdminIdentities() }));
  app.delete<{ Params: { id: string } }>('/api/admin/identities/:id', (request, reply) => {
    accounts.unlinkAdminIdentity(request.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string; questionId: string } }>(
    '/api/agents/:id/questions/:questionId/answer',
    (request) => {
      runtime.scheduler.answer(
        request.params.id,
        request.params.questionId,
        answerQuestionSchema.parse(request.body),
      );
      return { status: 'answered' };
    },
  );
  app.get('/api/channels', (request) => {
    const { includeDeleted, platform, agentId } = z
      .object({
        includeDeleted: z.enum(['true', 'false']).optional(),
        platform: platformIdSchema.optional(),
        agentId: z.uuid().optional(),
      })
      .parse(request.query);
    const channels = store.channels
      .list(includeDeleted === 'true')
      .filter(
        (channel) =>
          (platform === undefined || channel.platform === platform) &&
          (agentId === undefined ||
            channel.members.some(({ participant }) => participant.id === agentId)),
      );
    return { channels, cursor: store.cursor() };
  });
  app.post('/api/channels', (request, reply) =>
    reply
      .code(201)
      .send(runtime.createGroup(ADMIN_PARTICIPANT_ID, createGroupSchema.parse(request.body))),
  );
  app.get<{ Params: { id: string } }>('/api/channels/:id', (request) =>
    store.views.channelDetail(request.params.id),
  );
  await app.register(async (images) => {
    const parseImage = { parseAs: 'buffer' as const, bodyLimit: MAX_IMAGE_BYTES };
    images.addContentTypeParser(/^image\//, parseImage, (_request, body, done) => done(null, body));
    images.addContentTypeParser('application/octet-stream', parseImage, (_request, body, done) =>
      done(null, body),
    );
    images.post<{ Params: { id: string } }>(
      '/api/channels/:id/images',
      { bodyLimit: MAX_IMAGE_BYTES },
      async (request, reply) => {
        const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
        if (
          !contentType ||
          (!contentType.startsWith('image/') && contentType !== 'application/octet-stream')
        )
          throw new HttpError(415, '请上传图片文件');
        const { name } = z.strictObject({ name: z.string() }).parse(request.query);
        if (!Buffer.isBuffer(request.body)) throw new HttpError(400, '请上传图片文件');
        return reply.code(201).send(await messages.upload(request.params.id, request.body, name));
      },
    );
    images.get<{ Params: { id: string; imageId: string } }>(
      '/api/channels/:id/images/:imageId',
      async (request, reply) => {
        const image = store.images.get(request.params.id, request.params.imageId);
        const stream = await runtime.images.stream(image);
        return reply
          .type(image.mimeType)
          .header('Content-Length', image.size)
          .header('X-Content-Type-Options', 'nosniff')
          .send(stream);
      },
    );
  });
  app.get<{ Params: { id: string } }>('/api/channels/:id/export', (request, reply) => {
    const { timeZone } = z
      .strictObject({ timeZone: z.string().min(1).max(100).default('UTC') })
      .parse(request.query);
    const address = app.server.address();
    const imageOrigin =
      address && typeof address === 'object'
        ? `http://127.0.0.1:${address.port}`
        : (options.runtimeUrl ?? `http://127.0.0.1:${options.config.current.port}`);
    const format = chatExportFormatter(timeZone, imageOrigin);
    const { filename, markdown } = format(store.views.chatExportSnapshot(request.params.id));
    const encoded = encodeURIComponent(filename).replace(
      /[!'()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return reply
      .type('text/markdown; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="chat-history.md"; filename*=UTF-8''${encoded}`,
      )
      .send(markdown);
  });
  app.patch<{ Params: { id: string } }>('/api/channels/:id', (request) =>
    runtime.messages.updateChannel(request.params.id, updateChannelSchema.parse(request.body)),
  );
  app.delete<{ Params: { id: string } }>('/api/channels/:id', (request) =>
    runtime.messages.deleteGroup(request.params.id),
  );
  app.post<{ Params: { id: string } }>('/api/channels/:id/members', (request) =>
    runtime.addMembers(
      request.params.id,
      ADMIN_PARTICIPANT_ID,
      addMembersSchema.parse(request.body).agentIds,
    ),
  );
  app.delete<{ Params: { id: string; agentId: string } }>(
    '/api/channels/:id/members/:agentId',
    (request) => runtime.messages.removeMember(request.params.id, request.params.agentId),
  );
  type AttentionParams = { id: string; agentId: string };
  app.get<{ Params: AttentionParams }>('/api/channels/:id/attention/:agentId', ({ params }) =>
    runtime.messages.getAttention(params.agentId, params.id),
  );
  app.put<{ Params: AttentionParams }>('/api/channels/:id/attention/:agentId', (request) =>
    runtime.setAttention(
      request.params.agentId,
      request.params.id,
      attentionInputSchema.parse(request.body),
      'admin',
    ),
  );
  app.delete<{ Params: AttentionParams }>('/api/channels/:id/attention/:agentId', ({ params }) =>
    runtime.setAttention(params.agentId, params.id, { level: 'all' }, 'admin'),
  );
  app.get('/api/timers', () => ({
    timers: store.timers.list().map((timer) => store.timers.public(timer)),
  }));
  app.post('/api/timers', (request, reply) => {
    const { timer } = runtime.createTimer(
      ADMIN_PARTICIPANT_ID,
      createTimerSchema.parse(request.body),
    );
    return reply.code(201).send(store.timers.public(timer));
  });
  app.patch<{ Params: { id: string } }>('/api/timers/:id', (request) =>
    store.timers.public(
      runtime.timers.setStatus(request.params.id, updateTimerSchema.parse(request.body).status),
    ),
  );
  app.delete<{ Params: { id: string } }>('/api/timers/:id', (request, reply) => {
    runtime.deleteTimer(ADMIN_PARTICIPANT_ID, request.params.id);
    return reply.code(204).send();
  });
  const publicEventSource = (record: ReturnType<Store['eventSources']['get']>) =>
    store.eventSources.public(record);
  app.get('/api/event-sources', () => ({
    enabled: runtime.events.enabled,
    publicUrl: runtime.events.config?.publicUrl ?? null,
    sources: store.eventSources.list().map(publicEventSource),
  }));
  app.post('/api/event-sources', (request, reply) => {
    const { source, url } = runtime.createEventSource(
      ADMIN_PARTICIPANT_ID,
      createEventSourceSchema.parse(request.body),
    );
    return reply.code(201).send({ ...publicEventSource(source), url });
  });
  app.patch<{ Params: { id: string } }>('/api/event-sources/:id', (request) =>
    publicEventSource(
      runtime.events.setStatus(
        request.params.id,
        updateEventSourceSchema.parse(request.body).status,
      ),
    ),
  );
  app.post<{ Params: { id: string } }>('/api/event-sources/:id/rotate', (request) => {
    const { source, url } = runtime.events.rotate(request.params.id);
    return { ...publicEventSource(source), url };
  });
  app.delete<{ Params: { id: string } }>('/api/event-sources/:id', (request, reply) => {
    runtime.deleteEventSource(ADMIN_PARTICIPANT_ID, request.params.id);
    return reply.code(204).send();
  });
  const pageSchema = z
    .object({
      after: z.coerce.number().int().min(0).optional(),
      before: z.coerce.number().int().min(1).optional(),
      seqs: z
        .string()
        .max(1699)
        .transform((value) => value.split(','))
        .pipe(z.array(z.coerce.number<string>().int().positive()).min(1).max(100))
        .optional(),
      limit: z.coerce.number().int().min(1).max(100).default(100),
    })
    .refine(
      ({ after, before, seqs }) =>
        [after, before, seqs].filter((value) => value !== undefined).length <= 1,
      '请选择一种消息定位方式',
    );
  app.get<{ Params: { id: string } }>('/api/channels/:id/messages', (request) => {
    const query = pageSchema.parse(request.query);
    const all = store.messages.list(request.params.id, {
      ...(query.after !== undefined ? { after: query.after } : {}),
      ...(query.before !== undefined ? { before: query.before } : {}),
      ...(query.seqs !== undefined ? { seqs: query.seqs } : {}),
      limit: query.limit + 1,
    });
    const recent = query.after === undefined;
    const messages = recent ? all.slice(-query.limit) : all.slice(0, query.limit);
    return { messages, nextAfter: all.length > query.limit ? messages.at(-1)!.seq : null };
  });
  app.post<{ Params: { id: string } }>('/api/channels/:id/messages', (request, reply) =>
    reply.code(201).send(runtime.send(request.params.id, sendMessageSchema.parse(request.body))),
  );
  const messageSeq = z.coerce.number().int().positive();
  app.post<{ Params: { id: string; seq: string } }>(
    '/api/channels/:id/messages/:seq/retry',
    ({ params }) => outbound.retry(params.id, messageSeq.parse(params.seq)),
  );
  app.post<{ Params: { id: string; seq: string } }>(
    '/api/channels/:id/messages/:seq/confirm-sent',
    ({ params }) => outbound.confirmSent(params.id, messageSeq.parse(params.seq)),
  );
  app.post<{ Params: { id: string; seq: string; agentId: string } }>(
    '/api/channels/:id/messages/:seq/deliveries/:agentId/resolve',
    ({ params, body }, reply) => {
      const { action } = resolveDeliverySchema.parse(body);
      store.deliveries.resolve(params.id, messageSeq.parse(params.seq), params.agentId, action);
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { id: string; runId: string } }>(
    '/api/agents/:id/runs/:runId/resolve',
    ({ params }, reply) => {
      store.runs.resolve(params.id, params.runId);
      return reply.code(204).send();
    },
  );

  const sseConnections = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of sseConnections) close();
  });
  app.get('/api/events', (request, reply) => {
    const query = z
      .object({ after: z.coerce.number().int().min(0).optional() })
      .parse(request.query);
    const last = request.headers['last-event-id'];
    let after =
      typeof last === 'string' ? z.coerce.number().int().min(0).parse(last) : (query.after ?? 0);
    if (!request.headers.accept?.includes('text/event-stream')) {
      const events = store.eventsAfter(after);
      return { events, cursor: events.at(-1)?.id ?? after, latestCursor: store.cursor() };
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write('retry: 1000\n\n');
    let unsubscribe = () => {};
    let heartbeat: NodeJS.Timeout | undefined;
    const close = () => {
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
      sseConnections.delete(close);
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    sseConnections.add(close);
    reply.raw.once('close', close);
    reply.raw.on('error', close);
    const send = (event: ReturnType<Store['eventsAfter']>[number]) => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return;
      if (event.id <= after) return;
      after = event.id;
      // A slow consumer reconnects and catches up from the durable cursor.
      if (!reply.raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)) close();
    };
    unsubscribe = store.subscribe(send);
    let page;
    do {
      page = store.eventsAfter(after);
      for (const event of page) {
        if (reply.raw.writableEnded || reply.raw.destroyed) break;
        send(event);
      }
    } while (page.length === 500 && !reply.raw.writableEnded && !reply.raw.destroyed);
    if (!reply.raw.writableEnded && !reply.raw.destroyed)
      heartbeat = setInterval(() => {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(': heartbeat\n\n');
      }, 15_000);
  });
  const closeMcpConnections = registerMcp(app, runtime);
  // Native MCP clients can hold SSE requests open. Release processes and transports
  // before Fastify waits for the HTTP server's connections to close.
  app.addHook('preClose', async () => {
    await Promise.all([runtime.close(), closeMcpConnections()]);
  });

  if (options.webRoot && existsSync(join(options.webRoot, 'index.html'))) {
    try {
      await app.register(fastifyStatic, { root: options.webRoot });
    } catch (error) {
      await app.close();
      throw error;
    }
    app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split('?')[0] ?? request.url;
      if (
        request.method === 'GET' &&
        pathname !== '/api' &&
        !pathname.startsWith('/api/') &&
        !pathname.startsWith('/mcp/') &&
        request.headers.accept?.includes('text/html')
      ) {
        return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    eventsAddress(): { host: string; port: number } | null;
    isles: Pick<Runtime, 'messages' | 'accounts' | 'outbound' | 'platforms'> & {
      runtime: Runtime;
      store: Store;
    };
  }
}
