import type { AppConfig } from '@isles/config';
import type { CapabilityCatalog } from '@isles/contracts';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { HttpError, type Redactor } from '../errors.js';
import type { AgentRecord, Store } from '../storage/store.js';
import { McpClients } from '../runtime/mcp-clients.js';
import { AgentBrowser } from '../runtime/agent-browser.js';
import type { AgentScheduler } from './agent-scheduler.js';

type Selection = { tools?: string[] | undefined; skills?: string[] | undefined };

/** The catalog is configured by the local operator. Only IDs and descriptions leave the server. */
export class AgentTools {
  private readonly catalog: CapabilityCatalog;
  private readonly clients = new Map<string, McpClients>();
  private readonly browsers = new Map<string, AgentBrowser>();
  private serverPort = '';
  private readonly retiring = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  constructor(
    private readonly config: Pick<AppConfig, 'mcpServers' | 'skills'>,
    private readonly scheduler: AgentScheduler,
    private readonly redactor: Redactor,
    store: Store,
  ) {
    this.unsubscribe = store.subscribe(({ type, agentId, data }) => {
      if (
        type === 'agent' &&
        agentId &&
        ('tools' in data ||
          data.control === 'stopped' ||
          data.lifecycle === 'deleted' ||
          data.sessionReset === 'started')
      )
        this.release(agentId);
    });
    this.catalog = {
      tools: [
        {
          id: 'browser',
          kind: 'browser',
          description: '独立 Chromium 浏览器，可打开网页、操作元素和截图。',
        },
        ...Object.entries(config.mcpServers).map(([id, server]) => ({
          id,
          kind: 'mcp' as const,
          description: server.description ?? '',
        })),
      ],
      skills: Object.entries(config.skills).map(([id, skill]) => ({
        id,
        kind: 'skill',
        description: skill.description ?? '',
      })),
    };
  }

  list(member?: Pick<AgentRecord, 'tools' | 'skills'>): CapabilityCatalog {
    if (!member) return this.catalog;
    return {
      tools: this.catalog.tools.filter((tool) => member.tools.includes(tool.id)),
      skills: this.catalog.skills.filter((skill) => member.skills.includes(skill.id)),
    };
  }

  validate(input: Selection, creator?: AgentRecord) {
    for (const key of ['tools', 'skills'] as const) {
      for (const id of input[key] ?? []) {
        if (creator && !creator[key].includes(id))
          throw new HttpError(403, `请从自己已启用的能力中选择，缺少 ${id}`);
        if (!this.catalog[key].some((entry) => entry.id === id))
          throw new HttpError(400, `请检查 config.toml 中的能力配置：${id}`);
      }
    }
  }

  private access(agentId: string, key: 'tools' | 'skills', id: string) {
    const active = this.scheduler.controlGuard(agentId, '成员状态已变更，请重新查看可用能力');
    const check = () => {
      active();
      const member = this.scheduler.running(agentId);
      if (!member[key].includes(id) || !this.catalog[key].some((entry) => entry.id === id))
        throw new HttpError(403, '请从当前成员已启用的工具和技能中选择');
      return member;
    };
    check();
    return check;
  }

  start(baseUrl: string) {
    this.serverPort = new URL(baseUrl).port;
  }

  private release(id: string) {
    for (const resources of [this.clients, this.browsers]) {
      const resource = resources.get(id);
      if (!resource) continue;
      resources.delete(id);
      const closing = resource.close().finally(() => this.retiring.delete(closing));
      this.retiring.add(closing);
    }
  }
  async close() {
    this.unsubscribe();
    for (const id of new Set([...this.clients.keys(), ...this.browsers.keys()])) this.release(id);
    await Promise.all(this.retiring);
  }

  browser<T>(agentId: string, signal: AbortSignal, action: (browser: AgentBrowser) => Promise<T>) {
    const check = this.access(agentId, 'tools', 'browser');
    const browser =
      this.browsers.get(agentId) ?? new AgentBrowser(check().workspace, this.serverPort);
    this.browsers.set(agentId, browser);
    return browser.run(check, signal, action);
  }

  external(agentId: string, server: string) {
    const check = this.access(agentId, 'tools', server);
    const spec = this.config.mcpServers[server];
    if (!spec || server === 'browser') throw new HttpError(400, '请选择已启用的外部 MCP 服务');
    const { workspace } = check();
    const clients = this.clients.get(agentId) ?? new McpClients(this.redactor);
    this.clients.set(agentId, clients);
    return {
      list: (cursor?: string) =>
        clients.use(server, spec, workspace, check, (client) => clients.list(client, spec, cursor)),
      call: (tool: string, args: Record<string, unknown>, signal: AbortSignal) =>
        clients.use(server, spec, workspace, check, (client) =>
          clients.call(client, spec, tool, args, signal),
        ),
    };
  }

  async readSkill(agentId: string, skill: string, resource?: string) {
    const check = this.access(agentId, 'skills', skill);
    const spec = this.config.skills[skill]!;
    const directory = basename(spec.path) === 'SKILL.md' ? dirname(spec.path) : spec.path;
    const file = resource ?? 'SKILL.md';
    if (
      isAbsolute(file) ||
      file.includes('\\') ||
      file.includes(':') ||
      file.split('/').some((p) => p === '..' || p === '.' || !p)
    )
      throw new HttpError(400, '请填写技能目录内的相对路径');
    try {
      const root = await realpath(directory);
      const path = await realpath(join(root, file));
      const inside = relative(root, path);
      if (isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep))
        throw new HttpError(403, '请选择技能目录内的文件');
      const info = await stat(path);
      if (!info.isFile() || info.size > 256 * 1024)
        throw new HttpError(400, '请选择 256 KiB 以内的技能文本文件');
      const body = await readFile(path, 'utf8');
      check();
      return { skill, file, baseDirectory: root, body };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(404, `请检查技能 ${skill} 的文件和读取权限`);
    }
  }
}
