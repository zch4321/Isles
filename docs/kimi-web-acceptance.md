# Kimi Code 本地 Web 接入

2026-10-10 用户确认将 Kimi 从 ACP 切换为本地 `kimi web` 服务接口，保留原 session、模型和共享登录，增加 steer 与原生子代理进度。2026-12-08 用户确认迁移 Kimi，并采用 Homebrew 全局安装的 Kimi Code；适配器改用 Kimi Agent Protocol（KAP）1.0，本机基线 `2.9.0`，要求 Kimi Code 2.4 或更高版本。

## 接口与运行

- 每个 Agent 运行独立的 `kimi web --port 0 --json`。服务只监听本机，使用进程内临时 token，并在 stdout 首行输出 origin、token 与 KAP 版本；adapter 校验 KAP 主版本为 1。token 只用于本机连接和脱敏，服务日志在 stderr 本地消费。CLI 发现和 home 设置保持原配置。
- REST 校验 `{code, msg, data}` envelope；WebSocket 使用 `kimi-code.bearer.<token>` 子协议，回复服务端 `ping`，订阅以 `request_id` 对应 `response`。连接断开时 Agent 报告错误，停止后可恢复原 session。
- 创建以 `idempotency_key = isles-<Agent ID>` 注册工作区，写入当前附加目录并 trust，再以 `agent_config` 创建 session；原生 ID 先保存再绑定。恢复读取原 session，沿用其工作区并更新附加目录。绑定核对工作目录，撤销自有遗留输入，确认会话空闲，写入 profile（`yolo`、模型、thinking）后订阅主 agent。创建、恢复、目录和绑定不调用模型。
- 工作区 `.kimi-code/mcp.json` 只维护 `isles` 项，保留其他条目；`bearerTokenEnvVar` 读取每个进程自己的 token。工作区 trust 后原生加载该配置，用户全局配置由原生维护。
- `AGENTS.md` 由 Kimi 原生加载，恢复保留既有系统提示快照。

## 输入、steer 与事件

- 自有 prompt 使用 `isles-<Agent UUID>-<run/batch UUID>`。`prompt_ids` 包含该 ID 的 `user_message` 确认消费，并给出实际消费的 turn。原生接收前的明确拒绝可以重试，例如 `40931` 表示 session 正被其他 Kimi 进程占用；请求结果不明时保留待核对，不自动重投。
- steer 调用 `/steer`。模型请求中的 steer 立即结束该请求，工具执行中的 steer 在工具结束后生效；原生随后以 `continuation: turn` 结束当前 turn，并以该 steer 作为续接 turn 的开场消息。steer 结果返回续接 turn，每个原生 turn 独立记录 run。
- 原生帧的投递顺序并不严格：用户消息可早于 turn 开始，条目更新可早于条目开始，最终条目可晚于 turn 结束。adapter 按到达顺序串行处理并容忍乱序；turn 结束时读取 `agents/{agent}/turns`（该接口会先冲刷服务端缓冲的条目），按权威条目结算后再发布完成。
- 回复、思考、工具与 MCP 工具按原生条目展示；带 `agent_refs` 的工具调用显示为子代理。adapter 据此按 agent 订阅子代理，其活动以 `<session>/agents/<agent>` 独立记录；订阅快照回放该工具调用之后开始的子代理 turn。主 agent 的历史 turn 保持原生记录。
- 上下文来自主 agent 的 `context` 帧，窗口采用原生上报值，按估算展示。
- 问题与审批统一为原生 `interaction`。问题按选项 ID 回答，支持单选、多选与自由填写；执行审批转为权限问答；计划确认（`plan_review`）提供原生选项、Reject 与 Revise，自由填写作为 Revise 的反馈。原生结束的交互同步过期；同一 agent 开始新 turn 时，旧交互随之过期。
- 停止先撤销全部未消费的自有输入，再以 `:cancel` 取消当前 turn，最后关闭待答交互；停止 Agent 随后结束原生进程。工具执行期间已发出的 steer 原生无法撤回，此时 `:cancel` 返回未取消（2.9.0 与 2.9.1 相同），进程结束后续接 turn 不再运行。

## 验证

自动化测试使用真实 HTTP/WebSocket 的 KAP fixture：`harness-kimi-web.test.ts` 覆盖 adapter 协议、乱序帧、权威结算、steer、交互、子代理、停止与恢复；`kimi-app.test.ts` 经完整 REST 和 Runtime 覆盖注册、私聊、排队、steer 与上下文。Chrome E2E 的 Kimi 浏览器模拟同步改为 KAP，覆盖默认关闭 steer 的排队、主问答多选、steer 续接 run、子代理进度与子代理多选问答。

真实 Kimi Code `2.9.0` 检查均使用独立 native home、隔离 Isles 数据与本地脚本模型：

- `verify-native-kimi-web-protocol.ts`：零推理。原生模型与 thinking 目录、空 session 创建及同 ID 恢复、ACP 创建的 session 由 Web 恢复、`AGENTS.md` 进入系统提示、Isles MCP 工具可见、23 秒心跳期间连接稳定、原生配置保持不变。
- `verify-native-kimi-web-input.ts`：普通输入与原生图片、steer 续接 turn、中断、`40931` 占用拒绝且输入不进入收件箱和 wire、拒绝后的 prompt ID 可复用、纯文本模型在提交前拒绝图片；共 5 次本地推理。
- `verify-native-kimi-web-interactions.ts`：经完整 Runtime，原生 `AskUserQuestion` 通过 Isles 问答回答并回到模型；`Agent` 工具的子代理产生独立 run，父 run 显示子代理条目；上下文用量写入 Agent；共 5 次本地推理。

同版本 KAP 探查确认：steer 在模型请求中立即生效、在工具执行中等到工具结束；原生帧投递存在毫秒级乱序；工作区注册每次新建 ID，带 `idempotency_key` 时复用。npm `2.9.1` 复核的 steer 与取消行为一致。

## 原生依据

- 运行中服务提供的 `GET /api/v1/kap.md`、`/openapi.json` 与 `/asyncapi.json`（KAP `1.0.0`）。
- 本机 Homebrew `@moonshot-ai/kimi-code` `2.9.0` 及其发布包；不使用 debug 接口。
- 2.3.1 及更早的 Web API 接入记录见 git 历史，ACP 接入见 [Kimi ACP 验收](kimi-acp-acceptance.md)。
