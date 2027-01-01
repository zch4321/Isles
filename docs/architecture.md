# Isles 代码与运行结构

[功能需求](requirements.md)描述产品能力。本文对应当前仓库，路径以 `apps/server/src/` 为起点。

## 入口与模块

| 入口                                                                      | 职责                                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [app.ts](../apps/server/src/app.ts)                                       | 组装 Fastify、数据库、Runtime 和适配器，注册 Web API、SSE 与 MCP                                                |
| [runtime/runtime.ts](../apps/server/src/runtime/runtime.ts)               | 组合 Agent、消息、账号、定时与事件服务，为 Web 和 MCP 提供共用操作                                              |
| [mcp/server.ts](../apps/server/src/mcp/server.ts)                         | 验证成员身份并注册[各类工具](../apps/server/src/mcp/tools)，共用[调用上下文](../apps/server/src/mcp/context.ts) |
| [core/agent-service.ts](../apps/server/src/core/agent-service.ts)         | 创建、修改、删除 Agent，处理创建关系、权限和工作目录                                                            |
| [core/directory.ts](../apps/server/src/core/directory.ts)                 | 汇总成员身份、角色、模型、私聊地址和当前在线状态                                                                |
| [core/message-service.ts](../apps/server/src/core/message-service.ts)     | 管理频道、成员、消息和注意力，处理外部平台输入                                                                  |
| [core/agent-scheduler.ts](../apps/server/src/core/agent-scheduler.ts)     | 管理原生连接、输入队列、停止、中断和恢复                                                                        |
| [core/input-dispatcher.ts](../apps/server/src/core/input-dispatcher.ts)   | 准备文本和图片，提交新回合或实时追加，处理接收回执                                                              |
| [core/native-activities.ts](../apps/server/src/core/native-activities.ts) | 关联原生回合与执行记录，处理子代理活动、输出、问答和终态                                                        |
| [core/agent-tools.ts](../apps/server/src/core/agent-tools.ts)             | 维护工具和技能目录，校验成员授权并管理连接的生命周期                                                            |
| [storage/store.ts](../apps/server/src/storage/store.ts)                   | 组合各领域的数据访问对象，管理 SQLite 事务和提交后的事件发布                                                    |
| [storage/schema.ts](../apps/server/src/storage/schema.ts)                 | 定义 Agent、频道、消息、投递、执行和事件等数据表                                                                |

前端位于 [apps/web/src](../apps/web/src)，通过 HTTP 读取数据和提交操作，通过 SSE 接收变更。前后端共用 [packages/contracts](../packages/contracts) 的类型与校验规则。[packages/config](../packages/config) 解析 TOML、环境变量和各目录路径。

## 协作全景与会话

- [App.vue](../apps/web/src/App.vue) 管理工作区视图、选中的频道和弹窗。[WorkspaceFrame](../apps/web/src/components/WorkspaceFrame.vue) 提供组织、对话、分屏、提醒和管理入口。单独对话与分屏共用 ConversationView 和频道草稿。
- [组织数据](../apps/web/src/lib/org-model.ts) 从成员、频道和 `/api/overview` 生成创建关系、交流、等待与提醒计数。[布局](../apps/web/src/lib/org-layout.ts) 为成员、折叠分支、并行成员和群聊计算位置。组织层级按创建顺序排列，群岛按 Harness 归类。画布与大纲共用筛选条件。
- [ViewRepository](../apps/server/src/storage/views.ts) 从消息和待答问题生成概览。交流时段只影响近期交流，等待关系取每个有向成员对最后一次声明。收到相关事件时，[事件订阅](../apps/web/src/composables/useEventStream.ts) 更新正在查看的数据。
- [分别私聊](../apps/web/src/components/AskMembers.vue) 在各收件人的频道里使用同一个 `compare-<UUID>` 客户端消息标识。按频道去重，失败时单独重发。历史提问和对照列从原消息、投递和回复关系中读取，选取的回复通过草稿带入新群。

## 创建和运行 Agent

Web 创建请求与 MCP 的 `create_agent` 都进入 AgentService。它从 Harness 目录选择模型和推理等级，记录成员配置，交由 AgentScheduler 启动原生会话。Agent 创建的成员还会与创建者建立私聊。

[工作区服务](../apps/server/src/runtime/workspace.ts) 准备个人目录、共享路径和 MCP 身份。[规则模板](../apps/server/resources/AGENTS.template.md) 生成工作目录中的 Agent 操作说明。各 Harness 负责把规则和 Isles MCP 接入原生环境。

同一 Agent 的私聊、群聊和个人频道共用当前原生会话。调度器按 Agent 管理连接和执行，不同 Agent 可以并行运行。重启进程时通过保存的原生会话标识恢复上下文。用户新建会话时，成员身份、聊天历史和工作文件继续保留。

## 工具和技能

`GET /api/capabilities` 向 Web 提供已配置的目录。Agent 通过 `list_capabilities` 查询分配给自己的工具和技能。成员记录保存 ID 列表，外部服务的命令、地址和凭据留在服务端。工具注册与执行分别按当前授权检查。

- [MCP 客户端](../apps/server/src/runtime/mcp-clients.ts) 按成员和服务建立连接，同一成员的连续调用复用连接。桌面控制使用这条路径。
- [成员浏览器](../apps/server/src/runtime/agent-browser.ts) 使用独立的 Chromium 临时环境，按成员串行处理页面操作。撤销一项工具时仅释放对应的资源。
- [AgentService](../apps/server/src/core/agent-service.ts) 通过创建关系检查管理范围。执行查看与控制沿在用成员的创建关系向上检查。直接修改配置、删除和重置会话分别核对直接创建者。

## 从消息到执行

1. Web、Agent 或外部账号发言后，服务端记录频道消息和各接收成员的投递。[定时服务](../apps/server/src/core/timer-service.ts) 与 [事件服务](../apps/server/src/core/event-service.ts) 也会向频道写入消息。
2. `Store.change()` 在同步事务中写入变更和事件，提交后发布事件。调度器收到变更，按[频道和注意力规则](multi-platform-design.md#5-唤醒与注意力)选择输入。
3. [消息封装](../apps/server/src/runtime/envelope.ts) 和 [图片服务](../apps/server/src/runtime/images.ts) 准备原生输入。调度器启动新回合，或在开启实时收信时向进行中的回合追加输入。Agent 也可以通过 MCP 主动读取消息。
4. Harness 回传输入接收情况和执行事件。Agent 通过 `send_message` 发布正式消息，原生输出、工具调用和问题进入执行详情。

| 记录                             | 回答的问题                                  |
| -------------------------------- | ------------------------------------------- |
| `messages`                       | 谁在哪个频道发了什么？                      |
| `deliveries`、`steer_batches`    | 哪个 Agent 收到了消息？通过哪次投递或读取？ |
| `runs`、`run_items`、`questions` | 哪次原生执行产生了哪些活动、提问和结果？    |
| `outbound_messages`              | 外部平台是否确认发送？                      |

服务启动时由 [RunRepository.recoverOnBoot](../apps/server/src/storage/runs.ts) 核对上次退出留下的执行和投递。原生结果不明的记录进入待核对状态。消息字段、图片传递和读取行为见[消息协议](message-protocol.md)。

[结束通知](../apps/server/src/storage/runs.ts) 通过投递记录关联原消息与实际处理回合。实时追加可能由另一个回合消费，MCP 读取也可能在发起读取的回合结束后才完成。接收回执和执行终态均可触发核对。两者都明确后，在同一事务内向发起方的个人频道写入系统消息，按接收成员和原消息去重。

## 两类适配器

[HarnessAdapter 与 HarnessSession](../apps/server/src/harness/types.ts) 连接模型运行环境。适配器提供模型目录、连接和能力信息，会话负责创建与恢复、提交与追加输入、中断、回答原生问题和关闭连接。注册入口为 [harness/defaults.ts](../apps/server/src/harness/defaults.ts)。

| Harness          | 接入方式                   | 实现入口                                                                                                               |
| ---------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Codex            | app-server，stdio          | [codex](../apps/server/src/harness/codex/adapter.ts)                                                                   |
| Claude Code      | CLI，双向 stream-json      | [claude](../apps/server/src/harness/claude/adapter.ts)                                                                 |
| Kimi Code        | 本地 Web 服务，REST 与 KAP | [kimi](../apps/server/src/harness/kimi/web-adapter.ts)                                                                 |
| OpenCode         | 本地 v2 HTTP 与 SSE        | [opencode](../apps/server/src/harness/opencode/adapter.ts)                                                             |
| DeepSeek Harness | SDK 与本机桥接插件         | [dsh](../apps/server/src/harness/dsh/adapter.ts)、[桥接脚本](../apps/server/resources/dsh-bridge.mjs)                  |
| Antigravity      | agy CLI 与通用 ACP 适配器  | [antigravity](../apps/server/src/harness/antigravity/environment.ts)、[acp](../apps/server/src/harness/acp/adapter.ts) |

[PlatformAdapter](../apps/server/src/platforms/types.ts) 连接外部通信平台。[AccountService](../apps/server/src/core/account-service.ts) 管理账号与连接，[OutboundDispatcher](../apps/server/src/core/outbound-dispatcher.ts) 处理发送队列和回执。账号关联、收发流程及 Telegram 配置见[多平台接入](multi-platform-design.md)。
