import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

interface BotCall {
  method: string;
  token: string;
  params: Record<string, unknown>;
  form?: FormData;
  at: number;
  req: IncomingMessage;
  res: ServerResponse;
}

export function apiResult(res: ServerResponse, result: unknown) {
  res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ ok: true, result }));
}

export function apiError(
  res: ServerResponse,
  status: number,
  description: string,
  retryAfter?: number,
) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      ok: false,
      error_code: status,
      description,
      ...(retryAfter !== undefined && { parameters: { retry_after: retryAfter } }),
    }),
  );
}

export async function listen(
  server: ReturnType<typeof createServer> | ReturnType<typeof createTcpServer>,
) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('Missing test address');
  return address.port;
}

export async function startTelegramMock() {
  const calls: BotCall[] = [];
  const updates = new Map<string, { update_id: number }[]>();
  const handlers = new Map<string, (call: BotCall) => unknown>();
  const profiles = new Map<string, unknown>();
  let sentId = 1000;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const route = /^\/bot-api\/(file\/)?bot([^/]+)\/(.+)$/.exec(req.url ?? '');
    if (!route) return apiError(res, 404, 'Unknown route');
    const [, file, token, action] = route;
    const method = file ? 'download' : action!;
    const headers = req.headers['content-type'];
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const form = headers?.startsWith('multipart/form-data')
      ? await new Response(new Uint8Array(body), {
          headers: { 'Content-Type': headers },
        }).formData()
      : undefined;
    const params = form
      ? Object.fromEntries([...form].filter(([, value]) => typeof value === 'string'))
      : ((body.length ? JSON.parse(body.toString('utf8')) : {}) as Record<string, unknown>);
    const call = { method, token: token!, params, ...(form && { form }), at: Date.now(), req, res };
    calls.push(call);
    const handler = handlers.get(method);
    if (handler && (await handler(call)) !== false) return;
    if (method === 'getMe') {
      const profile = profiles.get(token!);
      if (profile) apiResult(res, profile);
      else apiError(res, 401, `Unauthorized ${req.url} ${encodeURIComponent(token!)}`);
    } else if (method === 'getUpdates') {
      await wait(25);
      if (!res.destroyed)
        apiResult(
          res,
          (updates.get(token!) ?? []).filter(
            ({ update_id }) => params.offset === undefined || update_id >= Number(params.offset),
          ),
        );
    } else if (method === 'sendChatAction' || method === 'deleteWebhook') apiResult(res, true);
    else if (method === 'sendMediaGroup') {
      const media = JSON.parse(params.media as string) as unknown[];
      apiResult(
        res,
        media.map(() => ({ message_id: sentId++ })),
      );
    } else if (method === 'sendMessage' || method === 'sendPhoto')
      apiResult(res, { message_id: sentId++ });
    else apiError(res, 404, `Unknown method ${req.url}`);
  };
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}/bot-api`;
  const close = async () => {
    if (!server.listening) return;
    const stopped = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await stopped;
  };
  return {
    baseUrl,
    close,
    port,
    profiles,
    handlers,
    enqueue: (token: string, ...batch: { update_id: number; [key: string]: unknown }[]) => {
      updates.set(token, [...(updates.get(token) ?? []), ...batch]);
    },
    calls: (method: string, token?: string) =>
      calls.filter((call) => call.method === method && (!token || call.token === token)),
  };
}

export type MockTelegram = Awaited<ReturnType<typeof startTelegramMock>>;
