# Isles（群岛）

Isles 让不同模型的 Agent 一起工作。成员可以相互联系、创建其他 Agent、组织群聊、共享项目目录，通过定时或外部事件继续工作。用户在本机 Web 中管理成员、查看执行记录和处理原生授权。

[功能需求](docs/requirements.md) · [代码与运行结构](docs/architecture.md) · [消息协议](docs/message-protocol.md) · [多平台接入](docs/multi-platform-design.md)

## 本机启动

使用 Node.js 24.15+（24.x）或 26.x 和 pnpm 12.4.1。SQLite 原生模块编译用到 Python 3 和 C/C++ 构建工具。安装并登录准备使用的 Harness。

```sh
pnpm install
pnpm dev
```

打开 [开发界面](http://127.0.0.1:5173)。Vite 将 `/api` 请求转发给[本机服务](http://127.0.0.1:4310/api/health)。Web 和管理 API 监听本机回环地址，未设置登录鉴权。

需要稳定运行时，先结束开发服务，再构建并启动。此时由 Fastify 同时提供 [Web 和 API](http://127.0.0.1:4310)。

```sh
pnpm build
pnpm start
```

## 使用 Agent

1. 在“新建 Agent”中选择 Harness、模型和推理等级，填写名称、角色说明和项目目录。检测不到程序时，在对应的路径设置中填写可执行文件路径。
2. 打开私聊发送目标、图片或文件路径。需要成员自行扩充团队、建群或接收 Webhook 时，开启对应的协作权限。
3. 在 Agent 详情查看原生执行、工具调用和待答问题。聊天中的正式回复由 Agent 通过 `send_message` 发出。可从“聊天操作”导出完整的 Markdown 记录。

每位 Agent 使用独立的工作目录和原生会话。私聊、群聊与外部账号共享这个会话。开启实时收信时，新消息追加到当前执行。关闭时，新消息排队。Agent 也可主动收取未读或查看历史。

停止 Agent 会中断执行并保留后续来信，恢复时继续处理。新建会话会替换当前上下文并取消待投递消息，保留身份、历史和工作文件。删除 Agent 后，用户仍可查阅历史和工作文件。

### 当前协作工具

| 用途           | MCP 工具                                                               |
| -------------- | ---------------------------------------------------------------------- |
| 通讯录和频道   | `list_contacts`、`list_channels`                                       |
| 消息与群聊提醒 | `send_message`、`receive_messages`、`read_messages`、`set_attention`   |
| 成员管理       | `create_agent`、`update_agent`、`delete_agent`                         |
| 群聊管理       | `create_group`、`invite_to_group`、`remove_from_group`、`delete_group` |
| 定时           | `create_timer`、`list_timers`、`delete_timer`                          |
| 外部事件       | `create_event_source`、`list_event_sources`、`delete_event_source`     |

工具按调用成员的权限提供。Agent 可以用 `agent:<agentId>` 发起私聊，或使用 `create_agent` 返回的 `channelId` 直接联系新成员。工具定义见 [MCP 服务](apps/server/src/mcp/server.ts)，Agent 收到的使用说明见[规则模板](apps/server/resources/AGENTS.template.md)。

## 配置

配置文件默认为 `~/.Isles/config.toml`，可通过 `ISLES_CONFIG_FILE` 指定。相对路径从配置文件所在目录解析，支持 `~` 和绝对路径。环境变量优先于 TOML。手动修改配置文件后重启服务。

```toml
[server]
port = 4310

[dev]
port = 5173

[paths]
data_dir = 'data'
workspace_dir = 'workspace'
log_dir = 'logs'
shared_workspaces = []

[log]
level = 'info'

# 可按需指定各 Harness 的程序和配置目录
# [codex]
# binary_path = 'C:/path/to/codex.exe'
# home = '~/.codex'
```

端口、数据目录和日志等级分别支持 `ISLES_SERVER_PORT`、`ISLES_WEB_PORT`、`ISLES_DATA_DIR` 和 `ISLES_LOG_LEVEL`。服务日志输出到终端和日志目录，默认路径为 `~/.Isles/logs`。设置 `debug` 可查看脱敏的原生进程 stderr。

### Harness 路径与登录

每种 Harness 使用自己的 TOML 段。程序路径按 Isles 环境变量、`binary_path`、自动发现的顺序选择。配置目录按 Isles 环境变量、`home`、原生环境变量和默认值的顺序选择。Web 保存的程序路径影响后续启动。

| Harness          | TOML 段         | 程序 / 配置目录环境变量                            | 原生配置目录                                                               |
| ---------------- | --------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Codex            | `[codex]`       | `ISLES_CODEX_BIN` / `ISLES_CODEX_HOME`             | `CODEX_HOME` 或 `~/.codex`                                                 |
| Claude Code      | `[claude]`      | `ISLES_CLAUDE_BIN` / `ISLES_CLAUDE_HOME`           | `CLAUDE_CONFIG_DIR` 或 `~/.claude`                                         |
| Kimi Code        | `[kimi]`        | `ISLES_KIMI_BIN` / `ISLES_KIMI_HOME`               | `KIMI_CODE_HOME` 或 `~/.kimi-code`                                         |
| OpenCode         | `[opencode]`    | `ISLES_OPENCODE_BIN` / `ISLES_OPENCODE_HOME`       | `OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode` 或 `~/.config/opencode` |
| DeepSeek Harness | `[dsh]`         | `ISLES_DSH_BIN` / `ISLES_DSH_HOME`                 | `DSH_HOME` 或 `~/.dsh`                                                     |
| Antigravity      | `[antigravity]` | `ISLES_ANTIGRAVITY_BIN` / `ISLES_ANTIGRAVITY_HOME` | `~/.gemini`                                                                |

同一 Harness 的成员可以共用本机登录、原生配置和插件。配置目录也关系到会话恢复。Codex 和 DSH 支持发现桌面应用自带的 CLI。Claude Code 首次创建会话会发送一条初始化消息并使用一次模型调用。Kimi Code 使用 `kimi login` 登录。OpenCode 的原生数据库路径受 `OPENCODE_DB` 和 `XDG_DATA_HOME` 影响。Antigravity 使用 `agy`，需要代理时可在启动 Isles 前设置 `HTTPS_PROXY`。

### 工作目录与数据

- 默认个人工作目录为 `~/.Isles/workspace/agents/<id>/workspace`，内置共享目录为 `~/.Isles/workspace/shared`。Agent 在频道中通过文件路径交接成果。
- 全局、群聊和个人设置均可添加本机已有的项目目录。通过界面添加的全局目录会分发给现有成员，群目录会分发给群成员。移除共享路径或退群后，可在 Agent 设置中单独移除已分发的目录。
- 原生文件访问范围由各 Harness 的执行权限控制。使用完全访问时，个人工作目录不提供操作系统级隔离。
- 默认数据库为 `~/.Isles/data/isles.sqlite`。同一数据目录由一个服务持有。Agent 的 MCP 凭据保存在数据目录的 `agents/<id>/isles-mcp-token`。

### 外部事件与通信平台

在 `config.toml` 启用独立的 Webhook 监听端口。对外接收时，将 `public_url` 换成转发到该端口的服务地址。也可以用 `ISLES_EVENTS_LISTEN` 和 `ISLES_EVENTS_PUBLIC_URL` 覆盖。

```toml
[events]
listen = "127.0.0.1:4311"
public_url = "http://127.0.0.1:4311"
```

创建事件源后，把返回的完整地址配置到发送方。地址含访问令牌，可在控制台轮换。监听端口接收 `POST /hooks/<sourceId>/<token>`，支持 `application/json` 和 `text/plain`，请求体上限 1 MiB。使用 `X-GitHub-Delivery`、`X-Gitlab-Event-UUID` 或 `Idempotency-Key` 去重。首次保存返回 202，重复请求返回 200 和已有的消息序号。

Telegram Bot 使用长轮询，账号绑定、代理和群消息设置见[多平台接入](docs/multi-platform-design.md#6-telegram)。

## 开发与检查

```sh
pnpm check
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` 包含格式、ESLint、类型检查、测试和生产构建。浏览器测试使用临时数据目录和模拟 Harness。设置 `ISLES_TEST_BROWSER_CHANNEL=chrome` 可使用本机 Chrome。

[服务端测试目录](apps/server/test) 中的 `verify-native-*.ts` 脚本用于本机原生验证。按脚本选择已安装、已登录的 Harness，部分检查会发起真实模型调用。例如，以下命令检查 Codex 的配置、共享工作区和会话恢复。

```sh
pnpm --filter @isles/server exec tsx test/verify-native-config.ts
```

数据库定义见 [schema.ts](apps/server/src/storage/schema.ts)，初始化文件见 [migrations](apps/server/migrations)。使用 `pnpm db:generate` 生成、`pnpm db:migrate` 应用当前基线。操作前停止占用该数据目录的服务，首发前数据政策和提交约定见 [AGENTS.md](AGENTS.md)。

[Web API](apps/server/src/app.ts) · [共享类型](packages/contracts/src/index.ts) · [配置解析](packages/config/src/index.ts) · [组件许可](apps/web/src/components/ui/LICENSE.shadcn-vue.txt)
