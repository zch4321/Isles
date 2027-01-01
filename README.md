# Isles（群岛）

Isles 让不同模型的 Agent 一起工作。成员可以相互联系、创建其他 Agent、组织群聊、共享项目目录，通过执行结束通知、定时或外部事件继续工作。用户在本机 Web 中管理成员、查看执行记录和处理原生授权。

[功能需求](docs/requirements.md) · [代码与运行结构](docs/architecture.md) · [消息协议](docs/message-protocol.md) · [多平台接入](docs/multi-platform-design.md)

## 协作全景

在「组织」查看成员的创建关系。实线表示创建，紫色虚线表示交流，橙色虚线表示成员明确说出的等待。点击成员、群聊或连线查看详情，底部「交流记录」可回到消息原文。群岛视角按实际使用的 Harness 归类。窄屏默认显示可折叠的大纲。

- 「对话」包含聊天列表、原生会话、群聊和管理工具。「分屏」同时显示当前会话和组织图。
- 「提醒」分开展示等你决定的问题和重要告知。可以回答问题、查看执行，或先向几位成员征求意见。已读和稍后查看的标记保存在当前浏览器。
- 「征求意见」把同一个问题发到各自的私聊。可以对照回复、单独追问，或选取回复带进新群的草稿。历史提问可重新打开最近的对照。

安装依赖后，运行 `pnpm preview:team`，打开终端输出的本机地址，即可体验一个 12 人、4 层的示例团队。预览使用临时目录、模拟 Harness 和实际的 Isles 数据与消息接口。按 Ctrl+C 退出。

## 本机启动

本分支更新了数据库基线。启动时 Isles 会自动重建已识别的旧库，原有聊天和成员记录将被清空。开发验证可用 `ISLES_CONFIG_FILE` 指向独立目录中的配置。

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

### Agent 自主协作

给发起方开启“创建 Agent”，就可以让它选择模型和成员。例如，让它找另一种模型检查当前修改，等对方结束后再核对报告。模型自行决定分工、沟通方式和结果处理。

- `list_contacts` 查看成员、角色说明、模型、工具和状态。`list_capabilities` 查看可用能力，传入 `harness` 可查询该环境的模型和推理等级。
- `create_agent` 返回成员 ID 和私聊频道 ID。向该频道发送消息时可选 `notifyOnIdle: true`。发起方可以结束当前回合，等对方处理这条消息的回合结束后，由个人频道的[结束通知](docs/message-protocol.md#执行结束通知)唤醒。
- 发起方可以查看和控制自己创建的整棵成员树。`inspect_agent` 按成员列出执行，传入 `runId` 可读工具活动和输出。`interrupt_agent` 中断当前主回合，后续消息仍可运行。`stop_agent` 和 `resume_agent` 可以用 `subtree: true` 一起控制目标及其下属。
- 修改配置、新建会话和删除成员由直接创建者或用户操作。Agent 给直属成员分配工具、技能、权限和附加目录时，从自己拥有的范围中选择。

### 当前协作工具

| 用途           | MCP 工具                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| 通讯录和频道   | `list_contacts`、`list_channels`、`list_capabilities`                                                    |
| 消息与群聊提醒 | `send_message`、`receive_messages`、`read_messages`、`set_attention`                                     |
| 成员管理       | `create_agent`、`update_agent`、`new_agent_session`、`delete_agent`                                      |
| 执行           | `inspect_agent`、`interrupt_agent`、`stop_agent`、`resume_agent`                                         |
| 技能和外部 MCP | `read_skill`、`list_mcp_tools`、`call_mcp_tool`                                                          |
| 独立浏览器     | `browser_open`、`browser_tabs`、`browser_snapshot`、`browser_act`、`browser_screenshot`、`browser_close` |
| 群聊管理       | `create_group`、`invite_to_group`、`remove_from_group`、`delete_group`                                   |
| 定时           | `create_timer`、`list_timers`、`delete_timer`                                                            |
| 外部事件       | `create_event_source`、`list_event_sources`、`delete_event_source`                                       |

工具按调用成员的权限提供。Agent 可以用 `agent:<agentId>` 发起私聊，或使用 `create_agent` 返回的 `channelId` 直接联系新成员。工具定义见 [MCP 工具目录](apps/server/src/mcp/tools)，Agent 收到的使用说明见[规则模板](apps/server/resources/AGENTS.template.md)。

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

同一 Harness 的成员可以共用本机登录、原生配置和插件。配置目录也关系到会话恢复。Windows 上的 Isles 会检查 Codex、Kimi Code 和 Antigravity 的独立 CLI 默认安装目录。Codex 和 DSH 也支持发现桌面应用自带的 CLI。

Claude Code 首次创建会话会发送一条初始化消息并使用一次模型调用。Kimi Code 使用 `kimi login` 登录。OpenCode 的原生数据库路径受 `OPENCODE_DB` 和 `XDG_DATA_HOME` 影响。Antigravity 的 OAuth 凭据由原生 `agy` 管理，Isles 通过 ACP 获取模型和会话信息。需要代理时可在启动 Isles 前设置 `HTTPS_PROXY`。

### 工作目录与数据

- 默认个人工作目录为 `~/.Isles/workspace/agents/<id>/workspace`，内置共享目录为 `~/.Isles/workspace/shared`。Agent 在频道中通过文件路径交接成果。
- 全局、群聊和个人设置均可添加本机已有的项目目录。通过界面添加的全局目录会分发给现有成员，群目录会分发给群成员。移除共享路径或退群后，可在 Agent 设置中单独移除已分发的目录。
- 原生文件访问范围由各 Harness 的执行权限控制。使用完全访问时，个人工作目录不提供操作系统级隔离。
- 默认数据库为 `~/.Isles/data/isles.sqlite`。同一数据目录由一个服务持有。Agent 的 MCP 凭据保存在数据目录的 `agents/<id>/isles-mcp-token`。

### 成员工具和技能

在“新建 Agent”或“编辑 Agent”的“工具和技能”中勾选。也可在 `create_agent` 或 `update_agent` 中传入 `tools` 和 `skills` 两个 ID 列表。修改时只提交需要替换的列表。成员详情展示已选项。这里管理 Isles 提供的能力，各 Harness 原生加载的插件和技能仍由其自身配置管理。

**独立浏览器**使用内置工具 `browser`。首次使用前运行 `pnpm exec playwright install chromium`。每位成员按需启动独立的无头 Chromium，用 `browser_snapshot` 读取页面元素，按返回的 `ref` 调用 `browser_act`。截图时传 `save: true` 可取得个人目录中的 PNG 路径，用 `send_message.imagePaths` 发给其他成员。关闭最后一个标签页会释放临时浏览器。

**桌面应用操作**由用户配置的外部 MCP 服务提供。以下示例展示标准输入输出和 Streamable HTTP 两种接法。将命令、地址和工具名替换为自己的服务配置。修改配置后重启 Isles。

```toml
[mcp_servers.desktop]
description = "操作桌面测试应用"
command = "node"
args = ["F:/tools/desktop-mcp/server.mjs"]
enabled_tools = ["list_windows", "screenshot"]

[mcp_servers.design]
description = "读取设计资源"
url = "http://127.0.0.1:8765/mcp"
headers = { Authorization = "Bearer ${DESIGN_MCP_TOKEN}" }

[skills.review]
description = "检查页面交互和键盘焦点"
path = "skills/review"
```

- 只接入可信的 MCP 服务。stdio 命令在服务主机上运行，默认工作目录是成员个人目录，可设置 `cwd`。`env` 和 HTTP `headers` 支持从 Isles 进程环境读取 `${变量名}`。配置 `enabled_tools` 时，仅提供列出的工具。
- 例如，为成员选择 `tools: ["browser", "desktop"]` 和 `skills: ["review"]`。成员用 `list_mcp_tools` 查询指定服务的工具及参数，用 `call_mcp_tool` 调用。停止、删除成员或新建会话时，Isles 释放该成员的外部连接和浏览器。
- 技能目录包含 `SKILL.md`。`read_skill` 可读取说明及目录内的文本资源。若只需要提供说明文件，将 `path` 直接指向 `SKILL.md`。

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

Windows 原生协议验证版本为 Codex 0.180.0、Claude Code 2.1.358、Kimi Code 2.11.0、OpenCode 2.6.7、DeepSeek Harness 0.3.0-rc.5 和 Antigravity 1.6.4。DSH 的 npm 版本使用 Node.js 26.15.1 验证，桌面版使用自带运行时。

设置 `ISLES_TEST_OPENCODE_LOCAL=1` 后，`verify-native-opencode.ts` 使用临时配置、独立数据库和本机模拟模型。以下命令通过已登录的 `agy` 验证模型发现、会话创建和重启恢复，模型调用次数为零。

```sh
pnpm --filter @isles/server exec tsx test/verify-native-antigravity.ts --protocol-only
```

[服务端测试目录](apps/server/test) 中的 `verify-native-*.ts` 脚本用于本机原生验证。按脚本选择已安装、已登录的 Harness，部分检查会发起真实模型调用。例如，以下命令检查 Codex 的配置、共享工作区和会话恢复。

```sh
pnpm --filter @isles/server exec tsx test/verify-native-config.ts
```

[跨 Harness 检查](apps/server/test/verify-native-team.ts) 使用真实 OpenCode 和 Codex CLI、临时配置目录和本机模拟模型。设置 `ISLES_OPENCODE_BIN` 和 `ISLES_TEST_CODEX_BIN` 后，运行下面的命令检查模型发现、创建成员、私聊、结束通知、读取输出和回复。

```sh
pnpm --filter @isles/server exec tsx test/verify-native-team.ts
```

数据库定义见 [schema.ts](apps/server/src/storage/schema.ts)，初始化文件见 [migrations](apps/server/migrations)。使用 `pnpm db:generate` 生成、`pnpm db:migrate` 应用当前基线。操作前停止占用该数据目录的服务，首发前数据政策和提交约定见 [AGENTS.md](AGENTS.md)。

[Web API](apps/server/src/app.ts) · [共享类型](packages/contracts/src/index.ts) · [配置解析](packages/config/src/index.ts) · [组件许可](apps/web/src/components/ui/LICENSE.shadcn-vue.txt)
