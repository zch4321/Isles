import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { Redactor } from '../../errors.js';
import type { Logger } from '../../logging.js';
import type { CliCommand } from '../shared/executable.js';
import { stopProcessTree } from '../shared/process.js';
import { MAX_NATIVE_FRAME_LENGTH } from '../shared/native-limits.js';
import { KIMI_PROTOCOL_MAJOR, kimiReadySchema } from './web-protocol.js';

export type KimiWebMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface KimiWebHandlers {
  event(frame: unknown): void;
  exit(error: Error): void;
}
export interface KimiWebConnection {
  start(): Promise<void>;
  request(method: KimiWebMethod, path: string, body?: unknown): Promise<unknown>;
  /** Start receiving the session's main agent, or the listed agents of that session. */
  subscribe(sessionId: string, agentIds?: string[]): Promise<void>;
  close(): Promise<void>;
}
export type KimiWebClientFactory = (
  command: CliCommand,
  cwd: string,
  env: Record<string, string>,
  handlers: KimiWebHandlers,
  redactor: Redactor,
  log: Logger,
) => KimiWebConnection;

/** A definite native envelope refusal, including refusals carried by HTTP 200. */
export class KimiWebError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data: unknown,
    readonly status: number,
  ) {
    super(message);
  }
}

const envelopeSchema = z.object({ code: z.number().int(), msg: z.string(), data: z.unknown() });
const frameSchema = z.object({ type: z.string().min(1) }).passthrough();
const responseSchema = z.object({
  type: z.literal('response'),
  request_id: z.string(),
  code: z.number().int(),
  msg: z.string().optional(),
});

/** One owned local KAP server. Its access origin and ephemeral token never leave the client. */
export class KimiWebClient implements KimiWebConnection {
  private child?: ChildProcessWithoutNullStreams;
  private terminated?: Promise<void>;
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  private origin?: string;
  private token?: string;
  private socket?: WebSocket;
  private readonly abort = new AbortController();
  private failed = false;
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  constructor(
    private command: CliCommand,
    private cwd: string,
    private env: Record<string, string>,
    private handlers: KimiWebHandlers,
    private redactor: Redactor,
    private log: Logger,
  ) {}

  start(): Promise<void> {
    return (this.starting ??= this.launch().catch((error: unknown) => {
      const reason = new Error(this.redactor.text(error));
      this.fail(reason);
      throw reason;
    }));
  }

  private async launch() {
    if (this.abort.signal.aborted) throw new Error('Kimi Code 连接已关闭');
    // --json binds loopback with an in-memory token and prints one ready line on stdout.
    const child = spawn(this.command.file, [...this.command.args, 'web', '--port', '0', '--json'], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    this.child = child;
    this.log.debug({ pid: child.pid }, 'Kimi Code web started');
    const stdout = createInterface({ input: child.stdout });
    // Server logs go to stderr; consume them locally without forwarding.
    child.stderr.resume();
    let rejectStart: (error: Error) => void = () => {};
    this.terminated = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        stdout.close();
        const error = new Error(`Kimi Code 已退出（${code ?? signal ?? 'unknown'}）`);
        rejectStart(error);
        this.fail(error);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error('Kimi Code 连接已关闭'));
      const timer = setTimeout(
        () => finish(new Error('Kimi Code web 启动超时，请检查原生 CLI')),
        30_000,
      );
      rejectStart = finish;
      this.abort.signal.addEventListener('abort', onAbort, { once: true });
      child.once('error', () => finish(new Error('无法启动 Kimi Code，请检查 CLI 路径')));
      stdout.on('line', (line) => {
        if (this.origin || this.abort.signal.aborted) return;
        let ready: z.infer<typeof kimiReadySchema>;
        let url: URL;
        try {
          ready = kimiReadySchema.parse(JSON.parse(line));
          url = new URL(ready.origin);
        } catch {
          finish(new Error('Kimi Code web 启动信息无效，请升级到 2.4 或更高版本'));
          return;
        }
        this.redactor.add(ready.token);
        if (ready.kimi_agent_protocol_version.split('.')[0] !== KIMI_PROTOCOL_MAJOR) {
          finish(
            new Error(
              `Kimi Code 协议版本 ${ready.kimi_agent_protocol_version} 不受支持，请使用 KAP ${KIMI_PROTOCOL_MAJOR}.x`,
            ),
          );
          return;
        }
        if (
          url.protocol !== 'http:' ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        ) {
          finish(new Error('Kimi Code web 返回了无效本机地址'));
          return;
        }
        this.origin = url.origin;
        this.token = ready.token;
        finish();
      });
    });
    if (this.abort.signal.aborted) throw new Error('Kimi Code 连接已关闭');
    await this.connectSocket();
  }

  private connectSocket(): Promise<void> {
    const socket = new WebSocket(`${this.origin!.replace(/^http:/, 'ws:')}/api/v1/ws`, [
      `kimi-code.bearer.${this.token}`,
    ]);
    this.socket = socket;
    return new Promise((resolve, reject) => {
      let ready = false;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error('Kimi Code 连接已关闭'));
      const timer = setTimeout(() => finish(new Error('Kimi Code WebSocket 连接超时')), 30_000);
      this.abort.signal.addEventListener('abort', onAbort, { once: true });
      socket.addEventListener('open', () => {
        ready = true;
        finish();
      });
      socket.addEventListener('message', (event) => {
        if (this.abort.signal.aborted || !ready) return;
        try {
          if (typeof event.data !== 'string' || event.data.length > MAX_NATIVE_FRAME_LENGTH)
            throw new Error('Kimi Code WebSocket 消息无效');
          const frame = frameSchema.parse(JSON.parse(event.data));
          if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
          else if (frame.type === 'response') {
            const response = responseSchema.parse(frame);
            const pending = this.pending.get(response.request_id);
            if (!pending) return;
            this.pending.delete(response.request_id);
            clearTimeout(pending.timer);
            if (response.code !== 0)
              pending.reject(
                new KimiWebError(
                  response.code,
                  this.redactor.text(response.msg ?? 'Kimi Code 请求被拒绝'),
                  undefined,
                  200,
                ),
              );
            else pending.resolve();
          } else this.handlers.event(frame);
        } catch {
          this.fail(new Error('Kimi Code WebSocket 消息无效，连接已关闭'));
        }
      });
      socket.addEventListener('error', () => {
        const error = new Error('Kimi Code WebSocket 连接失败');
        finish(error);
        this.fail(error);
      });
      socket.addEventListener('close', () => {
        const error = new Error('Kimi Code WebSocket 已关闭');
        finish(error);
        if (!this.abort.signal.aborted) this.fail(error);
      });
    });
  }

  async request(method: KimiWebMethod, path: string, body?: unknown): Promise<unknown> {
    await this.start();
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Kimi Code 请求路径无效');
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]),
      redirect: 'error',
    });
    const parsed = envelopeSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error('Kimi Code HTTP 响应格式无效，结果待核对');
    const envelope = parsed.data;
    if (!response.ok || envelope.code !== 0)
      throw new KimiWebError(
        envelope.code || response.status,
        this.redactor.text(envelope.msg),
        envelope.data,
        response.status,
      );
    return envelope.data;
  }

  async subscribe(sessionId: string, agentIds?: string[]): Promise<void> {
    await this.start();
    if (this.abort.signal.aborted || this.socket?.readyState !== WebSocket.OPEN)
      throw new Error('Kimi Code WebSocket 已关闭');
    const id = `isles-${++this.nextId}`;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Kimi Code 事件订阅超时'));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.send(
          JSON.stringify({
            type: 'subscribe',
            request_id: id,
            session_id: sessionId,
            ...(agentIds ? { agent_ids: agentIds } : {}),
          }),
        );
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Kimi Code 事件订阅失败'));
      }
    });
  }

  private fail(error: Error) {
    if (this.failed) return;
    this.failed = true;
    this.abort.abort();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closing) this.handlers.exit(error);
    void this.close();
  }

  close(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(async () => {
      this.abort.abort();
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Kimi Code 连接已关闭'));
      }
      this.pending.clear();
      this.socket?.close();
      if (this.child && this.terminated) await stopProcessTree(this.child, this.terminated);
    }));
  }
}
