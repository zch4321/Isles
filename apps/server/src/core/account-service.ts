import {
  accountSchema,
  type Account,
  type AdminLinkCode,
  type CreateAccount,
  type UpdateAccount,
} from '@isles/contracts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { PlatformRegistry } from '../platforms/registry.js';
import type {
  AccountProfile,
  InboundMessage,
  PlatformAdapter,
  PlatformConnection,
} from '../platforms/types.js';
import type { AgentWorkspace } from '../runtime/workspace.js';
import { workspacePathKey } from '../runtime/workspace-paths.js';
import { externalScope, type AccountRecord } from '../storage/platform-store.js';
import type { Store } from '../storage/store.js';
import { inboundText, type MessageService } from './message-service.js';

const jsonSchema = z.json();
type Credentials = z.infer<typeof jsonSchema>;
const accountFiles = { 'credentials.json': '凭据', 'state.json': '状态' } as const;
type AccountFile = keyof typeof accountFiles;
type CredentialRedactor = (value: unknown) => string;
type ConnectionStatus = { status: 'connected' | 'disconnected'; error: string | null };
interface ActiveConnection {
  adapter: PlatformAdapter;
  controller: AbortController;
  redact: CredentialRedactor;
  connection?: PlatformConnection;
  reported?: ConnectionStatus;
  confirmations: string[];
}

const linkCodeLifetimeMs = 10 * 60_000;
const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const publicAccount = (record: AccountRecord): Account => accountSchema.parse(record);

function sameFile(left: Stats | undefined, right: Stats | undefined): boolean {
  return left && right ? left.dev === right.dev && left.ino === right.ino : left === right;
}

async function accountFileEntry(path: string, name: AccountFile): Promise<Stats | undefined> {
  const entry = await lstat(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (entry && (!entry.isFile() || entry.isSymbolicLink()))
    throw new Error(`平台账号${accountFiles[name]}文件无效`);
  return entry || undefined;
}

export class AccountConflictError extends HttpError {
  constructor(
    readonly accountId: string,
    readonly agentId: string,
  ) {
    super(409, '该平台账号已添加，请打开已有账号');
  }
}

export class AccountService {
  private readonly log: Logger;
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly blockedAgents = new Set<string>();
  private started = false;
  private closing = false;

  constructor(
    private readonly store: Store,
    private readonly messages: MessageService,
    private readonly platforms: PlatformRegistry,
    private readonly workspace: AgentWorkspace,
  ) {
    this.log = workspace.log.child({ module: 'account-service' });
  }

  private assertOpen(): void {
    if (this.closing) throw new HttpError(503, 'Isles 正在关闭，请稍后重试');
  }

  private assertAgentAvailable(agentId: string): void {
    this.assertOpen();
    if (this.store.agents.get(agentId).lifecycle === 'deleted')
      throw new HttpError(410, 'Agent 已删除');
    if (this.blockedAgents.has(agentId)) throw new HttpError(409, 'Agent 正在删除，请等待操作完成');
  }

  private record(id: string): AccountRecord {
    const account = this.store.platform.account(id);
    if (!account) throw new HttpError(404, '平台账号不存在');
    return account;
  }

  private externalAccount(id: string): AccountRecord {
    const account = this.record(id);
    if (account.platform === 'isles') throw new HttpError(409, 'Isles 账号随 Agent 管理');
    return account;
  }

  list(agentId?: string): Account[] {
    if (agentId !== undefined) this.store.agents.get(agentId);
    return this.store.platform.listAccounts(agentId).map(publicAccount);
  }

  get(id: string): Account {
    return publicAccount(this.record(id));
  }

  private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.operations.get(id) ?? Promise.resolve()).then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.operations.set(id, settled);
    void settled.then(() => {
      if (this.operations.get(id) === settled) this.operations.delete(id);
    });
    return result;
  }

  private credentialRedactor(credentials: unknown): CredentialRedactor {
    const short = new Set<string>();
    const register = (value: unknown) => {
      if (typeof value === 'string' && value) {
        if (value.length >= 8) this.workspace.redactor.add(value);
        else short.add(value);
      } else if (value && typeof value === 'object') Object.values(value).forEach(register);
    };
    register(credentials);
    return (value) => {
      const reason =
        typeof value === 'string' || value instanceof Error
          ? this.workspace.redactor.text(value).trim()
          : '';
      if (!reason || [...short].some((secret) => reason.includes(secret)))
        return '平台连接发生错误，请检查账号配置';
      return reason;
    };
  }

  private async accountsDirectory(id: string, create: boolean): Promise<string> {
    const dataDir = await realpath(this.workspace.dataDir);
    const root = join(dataDir, 'accounts');
    const directory = join(root, id);
    for (const path of [root, directory]) {
      if (create)
        await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        });
      const entry = await lstat(path);
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        workspacePathKey(await realpath(path)) !== workspacePathKey(path)
      )
        throw new Error('平台账号目录无效');
    }
    return directory;
  }

  private async writeAccountFile(id: string, name: AccountFile, value: unknown): Promise<void> {
    const json = jsonSchema.safeParse(value);
    if (!json.success) throw new Error(`平台账号${accountFiles[name]}内容无效`);
    const directory = await this.accountsDirectory(id, name === 'credentials.json');
    const file = join(directory, name);
    const entry = await accountFileEntry(file, name);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(json.data), 'utf8');
      await handle.sync();
      await handle.close();
      if (!sameFile(entry, await accountFileEntry(file, name)))
        throw new Error(`平台账号${accountFiles[name]}文件已变更，请重试`);
      await rename(temporary, file);
    } catch (error) {
      await handle.close();
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private async readAccountFile(id: string, name: AccountFile): Promise<Credentials | undefined> {
    const directory = await this.accountsDirectory(id, false);
    const file = join(directory, name);
    const entry = await accountFileEntry(file, name);
    if (!entry) return undefined;
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        !sameFile(opened, entry) ||
        !sameFile(opened, await accountFileEntry(file, name))
      )
        throw new Error(`平台账号${accountFiles[name]}文件无效`);
      const contents = await handle.readFile('utf8');
      try {
        return jsonSchema.parse(JSON.parse(contents));
      } catch {
        throw new Error(
          name === 'credentials.json'
            ? '平台账号凭据内容无效，请更新凭据'
            : '平台账号状态内容无效，请检查账号目录',
        );
      }
    } finally {
      await handle.close();
    }
  }

  private async removeAccountFiles(id: string): Promise<void> {
    try {
      const directory = await this.accountsDirectory(id, false);
      for (const name of Object.keys(accountFiles))
        await rm(join(directory, name), { force: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  private async verify(adapter: PlatformAdapter, input: Credentials) {
    const redactInput = this.credentialRedactor(input);
    const parsed = await adapter.credentialSchema.safeParseAsync(input).catch(() => undefined);
    const json = parsed?.success && jsonSchema.safeParse(parsed.data);
    if (!json || !json.success) throw new HttpError(400, '请检查平台账号凭据格式');
    const credentials = json.data;
    const redact = this.credentialRedactor(credentials);
    try {
      const profile: AccountProfile = await adapter.verify(credentials);
      if (typeof profile.externalId !== 'string' || !profile.externalId.trim())
        throw new Error('平台未返回有效的账号标识');
      const safe = (value: string) => this.workspace.redactor.output(value);
      return {
        credentials,
        profile: {
          externalId: profile.externalId,
          displayName: profile.displayName?.trim()
            ? safe(profile.displayName.trim())
            : profile.externalId.slice(0, 12),
          username: profile.username ? safe(profile.username) : null,
          avatarUrl: profile.avatarUrl ? safe(profile.avatarUrl) : null,
        },
      };
    } catch (error) {
      throw new HttpError(400, `账号验证失败：${redactInput(redact(error))}`);
    }
  }

  async create(agentId: string, input: CreateAccount): Promise<Account> {
    this.assertAgentAvailable(agentId);
    const adapter = this.platforms.get(input.platform);
    const { credentials, profile } = await this.verify(adapter, input.credentials);
    this.assertAgentAvailable(agentId);
    const duplicate = this.store.platform.accountByExternalId(adapter.id, profile.externalId);
    if (duplicate) throw new AccountConflictError(duplicate.id, duplicate.agentId);
    const id = randomUUID();
    await this.writeAccountFile(id, 'credentials.json', credentials);
    const time = new Date().toISOString();
    const record: AccountRecord = {
      id,
      agentId,
      platform: adapter.id,
      ...profile,
      status: 'connecting',
      error: null,
      createdAt: time,
      updatedAt: time,
      deletedAt: null,
    };
    try {
      this.store.change(() => {
        this.assertAgentAvailable(agentId);
        const conflict = this.store.platform.accountByExternalId(adapter.id, profile.externalId);
        if (conflict) throw new AccountConflictError(conflict.id, conflict.agentId);
        this.store.platform.insertAccount(record);
      });
    } catch (error) {
      await this.removeAccountFiles(id);
      throw error;
    }
    return this.serialize(id, () => this.connect(record, credentials));
  }

  update(id: string, input: UpdateAccount): Promise<Account> {
    return this.serialize(id, async () => {
      const account = this.externalAccount(id);
      this.assertAgentAvailable(account.agentId);
      const adapter = this.platforms.get(account.platform);
      const { credentials, profile } = await this.verify(adapter, input.credentials);
      this.assertAgentAvailable(account.agentId);
      if (profile.externalId !== account.externalId)
        throw new HttpError(409, '请使用当前平台账号的凭据');
      await this.writeAccountFile(id, 'credentials.json', credentials);
      this.assertOpen();
      const closed = this.disconnect(id);
      const next = this.store.change(() =>
        this.store.platform.updateAccount(this.record(id), {
          ...profile,
          status: account.status === 'disabled' ? 'disabled' : 'connecting',
          error: null,
        }),
      );
      await closed;
      this.assertOpen();
      return next.status === 'disabled' ? publicAccount(next) : this.connect(next, credentials);
    });
  }

  enable(id: string): Promise<Account> {
    return this.serialize(id, async () => {
      const account = this.externalAccount(id);
      this.assertAgentAvailable(account.agentId);
      if (account.status === 'connected' && this.connection(id)) return publicAccount(account);
      const next = this.store.change(() =>
        this.store.platform.updateAccount(account, { status: 'connecting', error: null }),
      );
      await this.disconnect(id);
      this.assertOpen();
      return this.connect(next);
    });
  }

  disable(id: string): Promise<Account> {
    this.assertOpen();
    this.externalAccount(id);
    const closing = this.disconnect(id);
    return this.serialize(id, async () => {
      this.assertOpen();
      const account = this.externalAccount(id);
      const next = this.store.change(() =>
        this.store.platform.updateAccount(account, { status: 'disabled', error: null }),
      );
      await Promise.all([closing, this.disconnect(id)]);
      return publicAccount(next);
    });
  }

  delete(id: string): Promise<Account> {
    this.assertOpen();
    this.externalAccount(id);
    const closing = this.disconnect(id);
    return this.serialize(id, async () => {
      this.assertOpen();
      const account = this.externalAccount(id);
      this.store.change(() =>
        this.store.platform.updateAccount(account, { status: 'disabled', error: null }),
      );
      await Promise.all([closing, this.disconnect(id)]);
      await this.removeAccountFiles(id);
      this.assertOpen();
      return this.store.change(() => {
        const next = this.store.platform.updateAccount(this.record(id), {
          deletedAt: new Date().toISOString(),
        });
        this.store.platform.unlinkAdminIdentitiesForAccount(account);
        for (const outbound of this.store.platform.listOutbound({
          accountId: id,
          status: ['queued', 'retrying', 'sending'],
        })) {
          const attempted = outbound.status === 'sending';
          this.store.platform.transitionOutbound(outbound, attempted ? 'unknown' : 'failed', {
            error: attempted ? '发送中账号被删除，请在平台核对结果' : '发送账号已删除',
            nextAttemptAt: null,
          });
        }
        return publicAccount(next);
      });
    });
  }

  blockAgent(id: string): void {
    this.blockedAgents.add(id);
  }

  unblockAgent(id: string): void {
    this.blockedAgents.delete(id);
  }

  async deleteForAgent(id: string): Promise<void> {
    const active = this.store.platform
      .listAccounts(id)
      .filter((account) => account.platform !== 'isles');
    await Promise.all(active.map((account) => this.delete(account.id)));
  }

  createLinkCode(platform?: string): AdminLinkCode {
    this.assertOpen();
    if (platform !== undefined) this.platforms.get(platform);
    const code = `isles-${randomBytes(9).toString('base64url')}`;
    const expiresAt = new Date(Date.now() + linkCodeLifetimeMs).toISOString();
    this.store.change(() =>
      this.store.platform.insertLinkCode(hashCode(code), platform ?? null, expiresAt),
    );
    return { code, expiresAt };
  }

  listAdminIdentities() {
    return this.store.platform.adminIdentities();
  }

  unlinkAdminIdentity(id: string): void {
    this.assertOpen();
    if (!this.store.change(() => this.store.platform.unlinkAdminIdentity(id)))
      throw new HttpError(404, 'Admin 关联身份不存在');
  }

  private async confirmLink(
    account: AccountRecord,
    entry: ActiveConnection,
    externalConversationId: string,
  ): Promise<void> {
    if (!entry.connection) {
      entry.confirmations.push(externalConversationId);
      return;
    }
    try {
      const result = await entry.connection.send({
        channelId: null,
        seq: null,
        accountId: account.id,
        externalConversationId,
        body: 'Admin 身份已关联。',
        format: 'text',
        images: [],
        mentions: [],
      });
      if (result.status !== 'sent')
        this.log.warn(
          { accountId: account.id, reason: entry.redact(result.reason) },
          '平台身份关联确认未送达',
        );
    } catch (error) {
      this.log.warn(
        { accountId: account.id, reason: entry.redact(error) },
        '平台身份关联确认未送达',
      );
    }
  }

  private async receive(
    account: AccountRecord,
    entry: ActiveConnection,
    event: InboundMessage,
  ): Promise<void> {
    const current = () => !this.closing && this.connections.get(account.id) === entry;
    if (!current()) throw new HttpError(409, '平台账号连接已更新');
    if (
      event.conversation.kind === 'direct' &&
      !event.sender.isBot &&
      !event.sender.isSelf &&
      event.parts.every((part) => part.type === 'text')
    ) {
      const code = inboundText(event);
      if (/^isles-[\w-]{12}$/.test(code) && event.dedupeKey && event.sender.externalId) {
        const handled = this.store.change(() =>
          this.store.platform.consumeLinkCode(
            hashCode(code),
            account,
            externalScope(account.id, entry.adapter.identityScope),
            event.dedupeKey,
            event.sender,
          ),
        );
        if (handled !== 'unmatched') {
          if (handled === 'linked')
            void this.confirmLink(account, entry, event.conversation.externalId);
          return;
        }
      }
    }
    await this.messages.inbound(
      { accountId: account.id, identityScope: entry.adapter.identityScope, current },
      event,
    );
  }

  private status(id: string, status: Pick<AccountRecord, 'status' | 'error'>): AccountRecord {
    return this.store.change(() => this.store.platform.updateAccount(this.record(id), status));
  }

  private async connect(account: AccountRecord, supplied?: Credentials): Promise<Account> {
    this.assertOpen();
    const current = () => !this.closing && this.connections.get(account.id) === entry;
    let entry: ActiveConnection | undefined;
    try {
      const adapter = this.platforms.get(account.platform);
      const credentials = supplied ?? (await this.readAccountFile(account.id, 'credentials.json'));
      if (credentials === undefined) throw new Error('平台账号缺少凭据，请更新凭据');
      this.assertOpen();
      const connection: ActiveConnection = {
        adapter,
        controller: new AbortController(),
        redact: this.credentialRedactor(credentials),
        confirmations: [],
      };
      entry = connection;
      this.connections.set(account.id, connection);
      const signal = connection.controller.signal;
      const cancelled = new Promise<undefined>((resolve) => {
        signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
      const opening = adapter
        .connect(
          {
            account: publicAccount(account),
            credentials,
            signal,
            readState: () => this.readAccountFile(account.id, 'state.json'),
            writeState: (state) => this.writeAccountFile(account.id, 'state.json', state),
          },
          {
            message: (event) => this.receive(account, connection, event),
            conversation: async (event) =>
              this.messages.conversation(
                { accountId: account.id, identityScope: adapter.identityScope, current },
                event,
              ),
            status: (status, reason) => {
              if (!current()) return;
              const update = {
                status,
                error: status === 'connected' ? null : connection.redact(reason),
              };
              connection.reported = update;
              if (connection.connection) this.status(account.id, update);
            },
          },
        )
        .then((platform) => {
          if (current()) return platform;
          void this.closeConnection(account.id, platform, connection.redact);
          return undefined;
        });
      const platform = await Promise.race([opening, cancelled]);
      if (!platform) return publicAccount(account);
      if (!current()) {
        void this.closeConnection(account.id, platform, connection.redact);
        return publicAccount(account);
      }
      connection.connection = platform;
      const updated = connection.reported ? this.status(account.id, connection.reported) : account;
      for (const conversation of connection.confirmations.splice(0))
        void this.confirmLink(account, connection, conversation);
      return publicAccount(updated);
    } catch (error) {
      if (this.closing || (entry && !current())) return publicAccount(account);
      const reason = (entry?.redact ?? this.credentialRedactor(supplied))(error);
      await this.disconnect(account.id);
      if (this.closing) return publicAccount(account);
      this.log.warn({ accountId: account.id, reason }, '平台账号连接失败');
      return publicAccount(this.status(account.id, { status: 'disconnected', error: reason }));
    }
  }

  connection(id: string):
    | {
        adapter: PlatformAdapter;
        connection: PlatformConnection;
        signal: AbortSignal;
        redact: CredentialRedactor;
      }
    | undefined {
    const entry = this.connections.get(id);
    if (!entry?.connection) return undefined;
    return {
      adapter: entry.adapter,
      connection: entry.connection,
      signal: entry.controller.signal,
      redact: entry.redact,
    };
  }

  private async closeConnection(
    id: string,
    connection: PlatformConnection,
    redact: CredentialRedactor,
  ): Promise<void> {
    try {
      await connection.close();
    } catch (error) {
      this.log.warn({ accountId: id, reason: redact(error) }, '关闭平台连接时发生错误');
    }
  }

  private async disconnect(id: string): Promise<void> {
    const entry = this.connections.get(id);
    if (!entry) return;
    this.connections.delete(id);
    entry.controller.abort();
    if (entry.connection) await this.closeConnection(id, entry.connection, entry.redact);
  }

  async start(): Promise<void> {
    if (this.started || this.closing) return;
    this.started = true;
    const active = this.store.platform
      .listAccounts()
      .filter((account) => account.platform !== 'isles' && account.status !== 'disabled');
    await Promise.all(
      active.map(({ id }) =>
        this.serialize(id, async () => {
          if (this.closing) return;
          const account = this.store.platform.account(id);
          if (!account || account.status === 'disabled' || this.connection(id)) return;
          const next = this.status(id, { status: 'connecting', error: null });
          await this.connect(next);
        }),
      ),
    );
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.connections.keys()].map((id) => this.disconnect(id)));
  }
}
