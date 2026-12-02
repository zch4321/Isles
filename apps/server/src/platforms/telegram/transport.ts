import type { TelegramConfig } from '@isles/config';
import { MAX_IMAGE_BYTES } from '@isles/contracts';
import { lookup } from 'node:dns/promises';
import { addAbortListener, once } from 'node:events';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { createConnection, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import { SocksClient } from 'socks';
import { z } from 'zod';

type Method =
  | 'getMe'
  | 'getUpdates'
  | 'deleteWebhook'
  | 'getFile'
  | 'sendChatAction'
  | 'sendMessage'
  | 'sendPhoto'
  | 'sendMediaGroup';

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.int().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
  parameters: z
    .object({
      retry_after: z.int().nonnegative().optional().catch(undefined),
      migrate_to_chat_id: z.int().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});
const fileSchema = z.object({
  file_path: z.string(),
  file_size: z.int().nonnegative().optional().catch(undefined),
});
const apiResponseBytes = 8 * 1024 * 1024;
/** Each 256 KiB of request body extends the timeout by one second. */
const uploadChunkBytes = 256 * 1024;
const maxTimerDelay = 2 ** 31 - 1;
const hostname = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');
const imageTooLarge = 'Telegram 图片超过 10 MiB，请发送较小的图片';

function lookupHost(host: string, family: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => reject(signal.reason));
    void lookup(host, { family })
      .then(({ address }) => resolve(address), reject)
      .finally(() => abort[Symbol.dispose]());
  });
}

export class TelegramApiError extends Error {
  readonly retryAfterMs: number | undefined;
  readonly issue: 'formatting' | 'reply' | undefined;
  readonly migrateToChatId: number | undefined;

  constructor(
    readonly code: number,
    description = '',
    retryAfter?: number,
    method?: Method,
    migrateToChatId?: number,
  ) {
    // Telegram and proxies can reflect request URLs in responses. Match known errors
    // for guidance and carry only locally defined text across this boundary.
    const issue = code === 400 ? badRequestIssue(description) : undefined;
    super(apiErrorMessage(code, description, issue, method));
    this.issue = issue;
    this.migrateToChatId = code === 400 ? migrateToChatId : undefined;
    this.retryAfterMs =
      retryAfter === undefined ? undefined : Math.min(maxTimerDelay, retryAfter * 1000);
  }
}

export class TelegramTransportError extends Error {
  constructor(
    readonly dispatched: boolean,
    message: string,
  ) {
    super(message);
  }
}

function badRequestIssue(description: string) {
  if (
    /can.t parse (?:message )?entities|can.t find end of (?:the )?entity|unsupported (?:start |end )?tag|entity bounds/i.test(
      description,
    )
  )
    return 'formatting';
  if (
    /message to be replied (?:to )?not found|reply message not found|reply_message_id_invalid/i.test(
      description,
    )
  )
    return 'reply';
}

function apiErrorMessage(
  code: number,
  description: string,
  issue: TelegramApiError['issue'],
  method?: Method,
) {
  if (code === 401 || code === 404) return 'Telegram Bot Token 无效，请更新凭据';
  if (code === 409) return 'Telegram Bot 正被其他程序接收消息，请停止另一处轮询后重试';
  if (code === 407) return 'Telegram 代理认证失败，请检查代理配置';
  if (code === 429) return 'Telegram 请求过于频繁，请稍后重试';
  if (code >= 500) return 'Telegram 服务暂时不可用，请稍后重试';
  if (code === 403 && method === 'getUpdates')
    return 'Telegram 接收消息失败，请检查 Bot 的访问权限';
  if (code === 403 && /blocked by the user/i.test(description))
    return '用户已屏蔽 Bot，请解除屏蔽后重试';
  if (code === 403 && /kicked|not a member/i.test(description))
    return 'Bot 已退出 Telegram 群，请重新添加 Bot 后重试';
  if (code === 403) return 'Telegram 拒绝发信，请检查 Bot 的会话权限';
  if (code === 400 && /chat not found/i.test(description))
    return 'Telegram 会话不存在，请确认 Bot 已加入会话';
  if (issue === 'formatting') return 'Telegram 拒绝消息格式，请检查正文';
  if (issue === 'reply') return 'Telegram 原消息已失效，请重新选择回复目标';
  if (code === 400) return 'Telegram 拒绝这次请求，请检查消息内容和会话';
  return 'Telegram 拒绝这次请求，请检查账号和网络设置';
}

async function readBytes(response: IncomingMessage, limit: number, onLimit: () => Error) {
  try {
    if (Number(response.headers['content-length']) > limit) throw onLimit();
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      const bytes = chunk as Buffer;
      length += bytes.length;
      if (length > limit) throw onLimit();
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, length);
  } catch (error) {
    response.destroy();
    throw error;
  }
}

async function readEnvelope(response: IncomingMessage, success: boolean) {
  const read = readBytes(response, success ? apiResponseBytes : 64 * 1024, () => new Error());
  const bytes = success ? await read : await read.catch(() => undefined);
  if (!bytes) return;
  try {
    const parsed = envelopeSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // An HTTP error still has a usable status when a proxy sends a non-JSON body.
  }
}

export class TelegramTransport {
  private readonly closeController = new AbortController();
  readonly signal: AbortSignal;
  private readonly base: URL;
  private readonly proxy: URL | undefined;
  private readonly socks: boolean;
  private readonly secure: boolean;
  private readonly agent: HttpAgent;

  constructor(
    config: TelegramConfig,
    private readonly botToken: string,
    private readonly timeoutMs: number,
    signal?: AbortSignal,
  ) {
    this.base = new URL(config.apiBaseUrl);
    this.proxy = config.proxy ? new URL(config.proxy) : undefined;
    this.socks = this.proxy?.protocol.startsWith('socks') ?? false;
    this.secure = this.base.protocol === 'https:';
    this.agent = this.secure
      ? new HttpsAgent({ keepAlive: true })
      : new HttpAgent({
          keepAlive: true,
          ...(this.proxy && !this.socks && { proxyEnv: { http_proxy: this.proxy.href } }),
        });
    this.signal = signal
      ? AbortSignal.any([signal, this.closeController.signal])
      : this.closeController.signal;
    this.signal.addEventListener('abort', () => this.agent.destroy(), { once: true });
  }

  close() {
    this.closeController.abort();
  }

  async call(method: Method, params: object = {}, timeoutMs?: number): Promise<unknown> {
    const payload = params instanceof FormData ? new Response(params) : undefined;
    const bytes = payload
      ? Buffer.from(await payload.arrayBuffer())
      : Buffer.from(JSON.stringify(params));
    return this.exchange(
      `/bot${this.botToken}/${method}`,
      timeoutMs ?? this.timeoutMs + Math.floor(bytes.length / uploadChunkBytes) * 1000,
      async (response) => {
        const status = response.statusCode ?? 0;
        const success = status >= 200 && status < 300;
        if (status >= 500) {
          response.destroy();
          throw new TelegramApiError(status);
        }
        const envelope = await readEnvelope(response, success);
        if (!success || envelope?.ok === false)
          throw new TelegramApiError(
            success ? (envelope?.error_code ?? 400) : status,
            envelope?.description,
            envelope?.parameters?.retry_after,
            method,
            envelope?.parameters?.migrate_to_chat_id,
          );
        if (!envelope) throw new TelegramTransportError(true, 'Telegram 返回了无效的响应');
        return envelope.result;
      },
      { bytes, contentType: payload?.headers.get('content-type') ?? 'application/json' },
    );
  }

  async download(fileId: string, fileSize?: number): Promise<Buffer> {
    if (fileSize !== undefined && fileSize > MAX_IMAGE_BYTES) throw new Error(imageTooLarge);
    const file = fileSchema.safeParse(await this.call('getFile', { file_id: fileId }));
    if (!file.success) throw new Error('Telegram 未提供有效的图片地址');
    if (file.data.file_size !== undefined && file.data.file_size > MAX_IMAGE_BYTES)
      throw new Error(imageTooLarge);
    const segments = file.data.file_path.split('/');
    if (
      segments.some(
        (segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'),
      )
    )
      throw new Error('Telegram 未提供有效的图片地址');
    const path = segments.map((segment) => encodeURIComponent(segment)).join('/');
    return this.exchange(`/file/bot${this.botToken}/${path}`, this.timeoutMs, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        throw new TelegramTransportError(true, 'Telegram 图片下载失败');
      }
      return readBytes(
        response,
        MAX_IMAGE_BYTES,
        () => new TelegramTransportError(true, imageTooLarge),
      );
    });
  }

  private async exchange<T>(
    path: string,
    timeoutMs: number,
    decode: (response: IncomingMessage) => Promise<T>,
    body?: { bytes: Buffer; contentType: string },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([this.signal, timeout]);
    let dispatched = false;
    let tunnel: Socket | undefined;
    try {
      signal.throwIfAborted();
      if (this.proxy && (this.socks || this.secure))
        tunnel = await this.openTunnel(this.proxy, signal);
      signal.throwIfAborted();
      const request = this.secure ? httpsRequest : httpRequest;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          this.base,
          {
            ...(tunnel ? { createConnection: () => tunnel } : { agent: this.agent }),
            method: body ? 'POST' : 'GET',
            headers: body
              ? {
                  'Content-Type': body.contentType,
                  'Content-Length': body.bytes.length,
                }
              : {},
            signal,
          },
          resolve,
        );
        req.once('error', reject);
        req.once('socket', (socket: Socket) => {
          const dispatch = () => {
            if (req.destroyed || signal.aborted) return;
            // Attach the credential path after socket setup and proxy URL rewriting.
            req.path = req.path.replace(/\/+$/, '') + path;
            dispatched = true;
            req.end(body?.bytes);
          };
          if (tunnel || req.reusedSocket) dispatch();
          else if (socket instanceof TLSSocket) socket.once('secureConnect', dispatch);
          else if (socket.connecting) socket.once('connect', dispatch);
          else dispatch();
        });
      });
      return await decode(response);
    } catch (error) {
      if (error instanceof TelegramApiError || error instanceof TelegramTransportError) throw error;
      const reason = this.signal.aborted
        ? 'Telegram 连接已关闭'
        : timeout.aborted
          ? 'Telegram 请求超时，请检查网络和代理设置'
          : 'Telegram 连接中断，请检查网络和代理设置';
      throw new TelegramTransportError(dispatched, reason);
    } finally {
      tunnel?.destroy();
    }
  }

  private async openTunnel(proxy: URL, signal: AbortSignal): Promise<Socket> {
    const port = Number(this.base.port || (this.secure ? 443 : 80));
    const socket = this.socks
      ? await this.openSocksTunnel(proxy, port, signal)
      : await openHttpTunnel(proxy, `${this.base.hostname}:${port}`, signal);
    if (!this.secure) return socket;
    const host = hostname(this.base);
    const encrypted = tlsConnect({ socket, host, ...(!isIP(host) && { servername: host }) });
    try {
      await once(encrypted, 'secureConnect', { signal });
      return encrypted;
    } catch (error) {
      encrypted.destroy();
      throw error;
    }
  }

  private async openSocksTunnel(proxy: URL, port: number, signal: AbortSignal) {
    const type = proxy.protocol === 'socks4:' ? 4 : 5;
    const host = hostname(this.base);
    const localDns = (type === 4 || proxy.protocol === 'socks5:') && !isIP(host);
    const destination = localDns ? await lookupHost(host, type === 4 ? 4 : 0, signal) : host;
    signal.throwIfAborted();
    const socket = createConnection({ host: hostname(proxy), port: Number(proxy.port || 1080) });
    const abort = () => socket.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await once(socket, 'connect', { signal });
      await SocksClient.createConnection({
        command: 'connect',
        destination: { host: destination, port },
        proxy: {
          host: hostname(proxy),
          port: Number(proxy.port || 1080),
          type,
          userId: decodeURIComponent(proxy.username),
          password: decodeURIComponent(proxy.password),
        },
        existing_socket: socket,
      });
      return socket;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

function openHttpTunnel(proxy: URL, target: string, signal: AbortSignal): Promise<Socket> {
  const request = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
  const auth =
    proxy.username || proxy.password
      ? Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString('base64')
      : undefined;
  return new Promise((resolve, reject) => {
    const req = request(proxy.origin, {
      method: 'CONNECT',
      path: target,
      headers: { Host: target, ...(auth && { 'Proxy-Authorization': `Basic ${auth}` }) },
      agent: false,
      signal,
    });
    req.once('error', reject);
    req.once('connect', (response, socket: Socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new TelegramTransportError(false, 'Telegram 代理连接失败，请检查代理配置'));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}
