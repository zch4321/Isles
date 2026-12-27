# 多平台接入

Isles 内置聊天和外部通信平台共用参与者、频道与投递记录。外部平台通过 [PlatformAdapter](../apps/server/src/platforms/types.ts) 接入。Web 提供 Isles 聊天、外部会话查看和账号管理。

## 1. 账号和身份

每个 Agent 可以绑定多个外部账号。不同账号和频道的来信进入该 Agent 的当前原生会话。账号凭据与连接状态由 [AccountService](../apps/server/src/core/account-service.ts) 管理。

- 外部用户和 Bot 以平台身份识别。适配器的 `identityScope` 决定身份在整个平台共享，还是按账号区分。
- 外部 Bot 对应已绑定的 Agent 时，发言归属该 Agent。
- 在控制台生成一次性验证码后，用户用自己的外部账号私聊已连接的 Bot 并发送验证码。绑定成功后，该身份的发言显示为 `admin`。验证码用于关联身份，不进入模型对话。

## 2. 频道与发信账号

| 频道           | 寻址方式                                            |
| -------------- | --------------------------------------------------- |
| Isles 私聊     | 用户与 Agent 或两个 Agent 的对话                    |
| Isles 个人频道 | 当前 Agent 的定时和事件消息                         |
| Isles 群聊     | 用户与多位 Agent 共同参与的频道                     |
| 外部私聊       | 平台、接收账号和外部会话 ID                         |
| 外部群聊       | 平台和外部会话 ID。账号作用域的平台还按接收账号区分 |

同一 Telegram 群里的多个 Bot 对应同一个外部频道。Isles 按成员记录该 Agent 在频道中使用的发信账号。Agent 通过 `list_channels` 查看平台、成员和账号，使用频道 ID 发言。

## 3. 消息与模型输入

适配器将外部更新交给 [MessageService](../apps/server/src/core/message-service.ts)，解析发送者、成员、回复和提及。消息按外部引用去重。多个 Bot 收到同一条群消息时，共用已保存的消息，并为新发现的接收成员补上投递。

模型输入中的外部频道带平台前缀。消息头、图片和分页规则见[消息协议](message-protocol.md)。

```text
[channel: telegram:"项目讨论", seq: 12, from: person:"小王", mentions: "Alice"]
这个报错怎么处理？
```

## 4. 外部发送

Agent 在外部频道调用 `send_message` 后，Isles 保存正式消息，为其他 Isles Agent 建立内部投递，并将外部发送加入对应账号的队列。[OutboundDispatcher](../apps/server/src/core/outbound-dispatcher.ts) 处理发送、重试和回执。Agent 可通过 `read_messages` 查看外部发送状态。

停用账号会断开连接，保留频道历史。停止 Agent 时，已连接的外部账号继续收信，Agent 恢复后处理积压的消息。

## 5. 唤醒与注意力

[投递规则](../apps/server/src/storage/delivery-rules.ts) 根据频道状态、成员身份和群聊注意力选择自动输入。私聊与个人频道保留全部未读，群聊支持两档注意力。

| 设置       | 自动输入                         | 其他未读                                 |
| ---------- | -------------------------------- | ---------------------------------------- |
| `all`      | 最近 10 条普通未读及所有优先消息 | 更早的普通消息折叠为计数，可在历史中读取 |
| `mentions` | 优先消息                         | 保持未读，可主动收取                     |

群聊优先消息包括 Admin 发言、进入投递队列的系统消息、对该 Agent 的提及和回复。Agent 使用 `set_attention` 设置 `mentions` 的到期时间，最长 24 小时，到期恢复 `all`。用户暂停频道后，自动输入暂停，成员仍可主动读取。

## 6. Telegram

在 Agent 的外部账号设置中添加 Bot Token。[Telegram 适配器](../apps/server/src/platforms/telegram/adapter.ts) 用 `getMe` 验证账号，连接时清除该 Bot 原有的 Webhook，再通过 `getUpdates` 长轮询。使用专门接入 Isles 的 Bot 可以避免影响已有的 Webhook 服务。群内需要接收全部消息时，在 @BotFather 关闭 Group Privacy 或将 Bot 设为群管理员。

凭据和轮询游标分别位于数据目录的 `accounts/<accountId>/credentials.json` 和 `accounts/<accountId>/state.json`。可在 Isles 的 `config.toml` 中设置 API 地址和代理。

```toml
[platforms.telegram]
api_base_url = "https://api.telegram.org"
# proxy = "http://127.0.0.1:7890"
```

- 环境变量 `ISLES_TELEGRAM_API_BASE_URL` 和 `ISLES_TELEGRAM_PROXY` 优先于 TOML。未单独设置代理时，使用进程代理配置和 `NO_PROXY`。
- [入站处理](../apps/server/src/platforms/telegram/inbound.ts) 解析私聊、群聊、话题、回复、提及、图片与群成员变化。
- [出站处理](../apps/server/src/platforms/telegram/outbound.ts) 按 4096 字符拆分文本。单张图片使用 `sendPhoto`，多张使用 `sendMediaGroup`，超过 1024 字符的说明另发为文本。
- 限流时按 `retry_after` 退避。已发出部分内容、请求发出后连接中断或 Telegram 返回服务端错误时，发送状态为 `unknown`，可到目标会话核对。
