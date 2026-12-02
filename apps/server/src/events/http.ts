import Fastify, { LogController } from 'fastify';
import { HttpError } from '../errors.js';
import type { EventService } from '../core/event-service.js';
import type { Logger } from '../logging.js';

const BODY_LIMIT = 1024 * 1024;

/**
 * The listener for external webhooks. It serves POST /hooks/:sourceId/:token and nothing
 * else; logs carry the source ID only, never the token or the request path.
 */
export function buildEventServer(events: EventService, log: Logger) {
  const server = Fastify({
    loggerInstance: log,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: BODY_LIMIT,
  });
  server.removeAllContentTypeParsers();
  server.addContentTypeParser(
    ['application/json', 'text/plain'],
    { parseAs: 'string', bodyLimit: BODY_LIMIT },
    (_request, body, done) => done(null, body),
  );

  server.setErrorHandler((error, request, reply) => {
    const status =
      error instanceof HttpError
        ? error.statusCode
        : error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
          ? error.statusCode
          : 500;
    const sourceId = (request.params as { sourceId?: string } | undefined)?.sourceId;
    if (status >= 500) log.error({ err: error, sourceId }, 'Event request failed');
    const messages: Record<number, string> = {
      400: '请求无效',
      404: 'Not Found',
      413: '请求体不能超过 1 MiB',
      415: '请使用 application/json 或 text/plain 提交',
    };
    const message =
      error instanceof HttpError && status < 500
        ? error.message
        : (messages[status] ?? (status < 500 ? '请求无效' : '服务处理失败'));
    return reply.code(status).send({ error: message });
  });
  server.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Not Found' }));

  server.post<{ Params: { sourceId: string; token: string } }>(
    '/hooks/:sourceId/:token',
    {
      // Unknown, disabled and mismatching addresses answer 404 before the body is read.
      onRequest: async (request) => {
        events.authenticate(request.params.sourceId, request.params.token);
      },
    },
    async (request, reply) => {
      const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (contentType !== 'application/json' && contentType !== 'text/plain')
        throw new HttpError(415, '请使用 application/json 或 text/plain 提交');
      const receipt = await events.receive(request.params.sourceId, request.params.token, {
        kind: contentType === 'application/json' ? 'json' : 'text',
        body: typeof request.body === 'string' ? request.body : '',
        headers: request.headers,
      });
      return reply
        .code(receipt.duplicate ? 200 : 202)
        .header('Cache-Control', 'no-store')
        .send({ channelId: receipt.channelId, seq: receipt.seq });
    },
  );
  return server;
}
