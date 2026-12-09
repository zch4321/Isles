# Antigravity 接入

2026-12-09 用户确认通过 ACP 接入 Google Antigravity CLI（`agy`）。Agent 共享本机 agy 登录与 `~/.gemini` 数据，路径可在 `[antigravity]` 中配置；探查与真实检查使用已登录账户，含少量推理。本机直连时 Google 返回 `User location is not supported`，检查进程经用户的 SOCKS 隧道访问；Isles 运行时由启动环境提供 `HTTPS_PROXY`。普通 Agent 使用 agy 原生 `auto` 审查，用户确认 Isles MCP 调用自动通过。本机基线为 Antigravity CLI `1.5.27`。

## 接口与运行

- 每个 Agent 运行独立的 `agy acp --process-per-session`（ACP v1，stdio）。客户端配置的 HTTP MCP 需要每个 session 独立 worker；home 不是 `~/.gemini` 时追加 `--gemini-dir <home>`；完整访问追加 `--dangerously-skip-permissions`，原生权限请求全部自动通过。进程继承 Isles 的启动环境。
- CLI 发现 `ISLES_ANTIGRAVITY_BIN`、界面保存的路径、PATH 与 `~/.local/bin` 中的 `agy`，`agy --version` 输出纯版本号。
- 创建调用 `session/new`，传入工作目录、附加目录与 Isles HTTP MCP（`Authorization: Bearer`），保存 ID 后依次设置 `auto` 模式、模型与 thinking。恢复使用 `session/resume`，原生不回放历史；agy 恢复时模式回到 `default`、thinking 回到 `high`，adapter 每次连接后重新应用。原 session 不可读时 agy 返回 -32603，Agent 报告错误，不创建替代 session。
- agy 把 MCP 工具 schema 写入 `<home>/antigravity-cli/mcp/<server>/`，模型调用前读取；共享 home 时各 Agent 共用 `isles` 目录，工具调用仍由各自的 Isles MCP 端点按 Agent 权限执行。
- 工作区 `AGENTS.md` 由 agy 原生加载。凭据脱敏读取 home 中的 `jetski-standalone-oauth-token`、`oauth_creds.json`、`settings.json`、`config/mcp_config.json` 与 `.env`，只读不写。
- 模型目录来自会话的 `model` 与 `thought_level` 选项，逐个模型读取 thinking 等级；Orchestrator 模型没有 thinking 选项，记为 `default`。agy 不支持删除会话，空会话也会保存在历史中，因此目录会话 ID 保存在 `<data_dir>/acp-catalog/antigravity.session`，之后以 `session/resume` 复用，读取失败时新建。未登录时会话请求返回 -32000，状态显示为未登录。

## 输入、steer 与事件

- 普通输入以 run ID 作为 turn，首个更新、权限请求或表单请求确认原生接收。`stopReason` 映射为完成、中断或失败；取消在 0.1 秒内返回 `cancelled`，运行中的工具标为失败。
- steer 在执行中再发送一次 `session/prompt`。原生立即以 `end_turn` 结束当前 prompt，后续工具、权限请求与回复都归入新 prompt。adapter 以 steer 批次 ID 作为续接 turn：被 steer 的 run 完成后，续接 run 开始并确认 steer。当前回合等待权限或表单回答时，agy 以 -32603 拒绝新 prompt，adapter 在发送前判断并让追加消息进入下一轮。
- ACP 客户端逐帧串行分发，每帧之间让出一次事件循环，prompt 响应先于随后到达的更新完成结算，续接 turn 的更新不会记到被 steer 的 run。
- 消息与思考块合并为条目；`run_command` 为命令，`write_file` 等编辑为文件变更，其余工具为工具调用；上下文用量来自 `usage_update`（窗口 1048576）。
- 原生 `ask_question` 以表单提问：字段标题为问题，选项值为序号、标题为选项文字，`q<n>_other` 为自由回答。Isles 显示选项文字并提供“其他回答”，回答映射回序号，自由文本写入伴随字段；多选以数组回答。
- agy 对每次 MCP 调用都请求授权，请求的 `rawInput` 为 `{ ServerName, ToolName, Arguments }`。`ServerName` 为 `isles` 的请求由 adapter 选择 `allow` 单次通过，不进入 Isles 问答；Isles MCP 按 Agent 身份与权限执行。其他原生权限请求进入 Isles 授权问答，“允许本次”选择 `allow`，“拒绝”选择 `deny`。完全访问 Agent 由 `--dangerously-skip-permissions` 自动通过。`auto` 模式与用户级规则 `mcp(isles/*)`（隔离 home 实测）都会继续请求 MCP 授权。
- 原生错误（例如地区限制）以 `⚠` 开头的回复文本和 `end_turn` 返回，Isles 按回复显示。

## 验证

自动化测试使用模拟 agy `1.5.27` ACP 形状的 stdio fixture：`harness-antigravity.test.ts` 覆盖启动参数、创建与恢复后的设置、steer 续接与拒绝、等待回答时的 steer、Isles MCP 自动通过与其他 MCP 服务的授权问答、取消、表单选项与自由回答、多题多选、模型目录复用与未登录，以及经完整 Runtime 的 steer 续接 run。通用 ACP 一致性测试 `harness-kimi.test.ts` 保持通过。Chrome E2E 的 Antigravity 浏览器模拟覆盖创建、MCP 回复、自由回答、steer 续接 run 与停止后恢复同一 session。

真实检查 `verify-native-antigravity.ts` 使用隔离 Isles 数据、共享原生登录与 `gemini-4-neon`（thinking `low`），经完整 Runtime：

- 目录与创建：状态为可用、已登录、`1.5.27`，创建 Agent 并保存原生 session。
- MCP 与工作区说明：Agent 按 `AGENTS.md` 中的 Agent 说明回答代号，经 Isles MCP `send_message` 发到私聊；MCP 调用由 adapter 自动通过。
- 原生问答：`ask_question` 在 Isles 显示问题、Alpha/Beta 与“其他回答”，回答 Beta 回到模型并发回私聊。
- steer：`sleep 12` 执行中追加消息，被 steer 的 run 完成，续接 run 完成命令并回复 `DONE ZEBRA`。忙碌期间到达的其他消息同样以续接 run 处理。
- 工作区外写文件：`auto` 审查直接通过，文件内容为 `OUTSIDE_OK`。
- 停止与恢复：`sleep 45` 执行中停止 Agent，run 记为中断；重启 Isles 后恢复同一 session 并回复 `RESUMED_OK`。
- 上下文用量 20014 / 1048576；全程没有 Isles 授权问答。

协议探查（同版本、已登录账户）确认：steer 立即结束当前 prompt 并由新 prompt 继续；权限等待中的 prompt 被拒绝；`accept-edits` 下写入工作区自动通过、命令与 Isles MCP 调用需要授权；`--dangerously-skip-permissions` 下命令不再请求授权；`session/load` 回放历史，`session/resume` 不回放；`session/list` 忽略 cwd 且不列出空会话。

## 原生依据

- [Antigravity ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)与 [CLI 权限文档](https://antigravity.google/docs/cli/permissions/)。
- 本机 `agy acp --help` 与 `1.5.27` 的 ACP 初始化、会话与更新帧。
