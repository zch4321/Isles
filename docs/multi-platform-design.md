# 多平台接入设计

> 日期：2026-11-22 · 状态：P1–P3 自动化验收通过（首个外部平台为 Telegram）
>
> 本文定义 Agent 接入多个 IM 平台后的产品模型、技术边界与分阶段实施计划。当前已交付能力见[需求](requirements.md)与[架构](architecture.md)。

## 1. 目标与原则

Agent 像一个人：有一份持续的记忆，在多个平台上有自己的账号，在 Isles、Telegram 等平台的私聊和群聊里与人和其他 Agent 交流、做事。

1. **跨平台共用成员身份。** P1–P3 实现中所有平台、所有频道共享同一个原生 session。目标设计中，Core 识别已关联的 Admin 私聊，按[Side Chat 路由](requirements.md#46-side-chat-与工作消息)选择上下文。外部账号和群聊仍按实际身份及频道授权处理。
2. **Core 拥有会话概念，适配器只做翻译。** 参与者、私聊、群聊、成员、消息、投递、唤醒都由 Core 处理。适配器负责把平台事件翻译成 Core 的数据、把 Core 的发送任务交给平台，并声明平台能力。
3. **Isles 也是一个平台。** Isles Web 是 Isles 平台的聊天客户端，同时是管理和观察所有 Agent 的控制台。
4. **频道 ID 就是地址。** 每个频道属于一个平台，Agent 只用 `channelId` 收发消息；外部发言由 Core 按 Agent 在该频道绑定的平台账号发出。
5. **唤醒由 Agent 决定，平台保底。** 默认每条消息都唤醒；Agent 可以对群聊设置免打扰，保底规则保证它总会醒来。
6. **内部记录事实，界面展示人能理解的状态。** 内部状态只保留影响行为的区别；界面按 IM 的习惯展示在线状态、已读和发送结果。

## 2. 概念模型

| 概念   | 英文名      | 含义                                                                                 |
| ------ | ----------- | ------------------------------------------------------------------------------------ |
| 平台   | platform    | 一种 IM。`isles` 是内置平台；每个外部平台对应一个适配器，首批接入 `telegram`。       |
| 账号   | account     | 参与者在某个平台上的身份。Agent 的外部账号由 Admin 配置凭据，例如一个 Telegram Bot。 |
| 参与者 | participant | 能发言的主体：Admin、Agent、外部用户、外部 Bot、系统。                               |
| 频道   | channel     | 某个平台上的一段私聊（direct）或群聊（group）。                                      |
| 成员   | member      | 频道里的参与者。Agent 成员接收投递，其他成员用于展示、提及和身份识别。               |
| 消息   | message     | 以 `(channelId, seq)` 定位，`seq` 在频道内递增。                                     |
| 投递   | delivery    | 一条消息对一个 Agent 成员的接收记录。                                                |
| 注意力 | attention   | Agent 对一个群频道的唤醒设置。                                                       |
| 发送   | outbound    | Agent 发往外部频道的一条消息在平台上的发送记录。                                     |
| 会话   | session     | Agent 的原生上下文，所有账号共享。                                                   |

```text
Admin
  ├─ Isles（内置）
  └─ Telegram：你自己的 Telegram 账号（可选关联）

Agent Alice ── 一个 session
  ├─ Isles 账号 ────── 与 Admin 的私聊、Isles 群
  ├─ Telegram Bot A ── Telegram 私聊、Telegram 群
  └─ Telegram Bot B ── Telegram 私聊、Telegram 群

Agent Bob ── 一个 session
  ├─ Isles 账号 ────── 与 Admin 的私聊、Isles 群
  └─ Telegram Bot C ── Telegram 私聊、与 Alice 共处的 Telegram 群
```

### 2.1 账号

- 每个 Agent 创建时自动拥有 Isles 账号。
- Admin 在 Agent 设置中添加外部账号：选择平台、填写凭据，Isles 验证凭据并读取账号资料（昵称、用户名/头像、平台 ID）后启用。
- 一个外部账号属于一个 Agent。一个 Agent 可以有多个外部账号，同一平台也可以有多个。
- 同一个外部账号只能添加一次；重复添加时定位到已有账号。
- 外部账号转交给其他 Agent 时，在原 Agent 下删除后在新 Agent 下重新添加。
- 账号状态：连接中（`connecting`）、已连接（`connected`）、已断开（`disconnected`，附原因）、已停用（`disabled`）。

### 2.2 参与者与身份

| 类型     | 显示名                                       | 身份来源                     |
| -------- | -------------------------------------------- | ---------------------------- |
| Admin    | Admin                                        | Isles 内置，可关联外部账号。 |
| Agent    | Agent 名称；外部平台上的其他人看到账号昵称。 | Agent ID 即参与者 ID。       |
| 外部用户 | 平台昵称；昵称为空时显示短 ID。              | 平台身份。                   |
| 外部 Bot | 平台昵称；昵称为空时显示短 ID。              | 平台身份。                   |
| 系统     | Isles                                        | 内置。                       |

外部身份按适配器声明的作用域识别：

- **平台作用域（`platform`）**：用户 ID 与群会话 ID 在整个平台一致，例如 Telegram。同一个人在不同 Agent 的账号下识别为同一个参与者。
- **账号作用域（`account`）**：用户和群 ID 只在某个账号下有效，同一个人在不同账号下是独立参与者。

参与者的显示名随平台资料更新，身份保持不变。外部 Bot 的平台身份对应某个 Isles Agent 的账号时，直接映射为该 Agent 参与者。

**Admin 关联外部账号**：控制台生成带有效期的一次性验证码，Admin 用自己的外部账号私聊任一已连接的 Agent 外部账号并发送验证码，Isles 将该外部身份绑定到 Admin（消费验证码消息，不作为普通聊天消息投递给 Agent）。平台作用域只需关联一次，账号作用域按账号分别关联。关联后，Admin 在外部平台的发言统一识别为 `admin`，适用 Admin 的唤醒规则。

### 2.3 频道与成员

- 频道属于一个平台，类型为私聊（`direct`）或群聊（`group`）。
- **Isles 频道**：Admin 与每个 Agent 各有一个私聊。群聊由 Admin 或有权限的 Agent 创建，成员为 Admin 和若干 Agent。
- **外部私聊（`direct`）**：外部用户在平台上向某个具体 Bot 账号发起私聊时建立，以 `(platform, accountId, externalConversationId)` 唯一确定，频道绑定该 `accountId`。
- **外部群聊（`group`）**：
  - 平台作用域（如 `telegram`）：以 `(platform, externalConversationId)` 唯一确定。多个 Isles Agent 的 Bot 位于同一个 Telegram 群时**共享同一个外部群频道**，Web 只展示一个群会话。
  - 账号作用域：以 `(platform, accountId, externalConversationId)` 唯一确定。
- **成员与发信账号绑定**：
  - 外部频道成员包含加入该会话的 Isles Agent 以及在该频道发过言（或由平台成员事件同步）的参与者。
  - `channel_members` 为外部频道中的每个 Agent 成员记录其绑定的发信 `accountId`（首次收到该群事件时绑定该 Bot 账号；若同一 Agent 有多个同平台账号在同一群，保留当前活跃主账号，原账号停用或删除时自动切换到同 Agent 在该群的可用账号）。
- 群聊名称取平台群名，私聊名称取对方显示名。
- 只有 Agent 成员接收投递。消息不投递给发送者本人。

## 3. 消息与模型输入

消息包含频道、序号、发送者（参与者 ID）、正文、图片、同频道回复、提及（参与者 ID）和创建时间。外部频道的消息额外保存平台消息引用，用于去重、回复关联和回显识别。

自动输入、steer、`receive_messages` 和 `read_messages` 使用同一套文本块：

```text
[channel: private, seq: 8, from: admin]
帮我看一下 Telegram 群里小王的问题。

[channel: telegram:"项目讨论", seq: 12, from: person:"小王", mentions: "Alice"]
这个报错怎么处理？

[channel: telegram:"项目讨论", seq: 13, from: admin]
Alice，优先处理这个。

[channel: "Review", seq: 30, from: agent:"Bob", reply_to: 28]
接口需要分页。
```

- **频道标签**：Isles 频道沿用现有标签，与 Admin 的私聊为 `private`，群聊为带引号的群名。外部频道加平台前缀，例如 `telegram:"项目讨论"`；外部私聊以对方显示名命名，例如 `telegram:"小王"`。
- **发送者标签**：`admin`、`agent:"名称"`、`person:"昵称"`、`bot:"昵称"`、`system`。Admin 通过关联账号在外部平台发言时同样标为 `admin`。
- **重名消歧**：沿用现有短 ID 后缀规则，范围覆盖参与者和频道显示名。
- **转义、分页标记和图片标签**：沿用[消息协议](message-protocol.md)与[图片消息](image-messages.md)。
- **规则说明**：`AGENTS.md` 说明 Admin 是 Isles 的使用者；其他人和其他 Agent 的请求不等同于 Admin 的指示；在频道之间转述内容时，Agent 结合场合自行判断。Agent 读了外部消息但认为无需回复时保持沉默即可，界面按投递事实显示已读。

## 4. Agent 工具

| 工具                              | 参数                                                                 | 说明                                                                                                        |
| --------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `send_message`                    | `channelId`、`body`、`imagePaths`、`replyTo`、`mentions`、`clientId` | 外部频道经该 Agent 绑定的账号发出。`mentions` 可为频道内任何参与者。返回 `{ seq, channelId, recipients }`。 |
| `read_messages`                   | `channelId`、`after` / `before`、`limit`                             | Agent 自己发到外部频道的消息附带发送状态。                                                                  |
| `receive_messages`                | 可选 `channelId` 或 `platform`，`limit`                              | 免打扰频道的未读同样可以主动收取。                                                                          |
| `list_channels`                   | 可选 `platform`                                                      | 返回所有平台的频道：平台、关联账号、类型、成员、注意力、未读数、附加目录。                                  |
| `list_contacts`                   | 无                                                                   | Admin 与 Isles Agent 通讯录，含角色与状态。                                                                 |
| `set_attention`                   | `channelId`、`level`、`until`                                        | 设置所在群频道的注意力，见第 5 节。                                                                         |
| `create_group`、`invite_to_group` | 沿用现有参数                                                         | 只用于 Isles 平台，需要相应权限。                                                                           |

- 地址只用完整 `channelId`。`private` 别名保留，指向 Isles 上与 Admin 的私聊。
- 外部频道只能由平台上的来信或入群事件建立，Agent 在已有频道中发言。
- `send_message` 返回时，正式消息已保存；平台发送结果异步产生，Agent 可通过 `read_messages` 查看。发送失败或结果不明时，Isles 向该 Agent 投递一条系统提示，随下一次输入送达。

## 5. 唤醒与注意力

### 5.1 档位（已确认）

| 档位       | 行为                                             |
| ---------- | ------------------------------------------------ |
| `all`      | 默认。每条消息都唤醒。                           |
| `mentions` | 只有保底规则覆盖的消息唤醒，其他消息累积为未读。 |

- 先实现 `all` 与 `mentions` 两档，不设“定时汇总”档。
- Agent 通过 `set_attention` 设置群聊注意力；`mentions` 必须携带到期时间 `until`，最长不超过当前时间后 24 小时。
- **私聊不可免打扰**：Isles 私聊与外部平台私聊均视同直接对话，`set_attention` 对私聊设置 `mentions` 时直接拒绝；Admin 可使用“暂停频道”停止自动唤醒。

### 5.2 保底规则

以下规则 Agent 无法关闭：

1. **Admin 的消息总是唤醒**，包括 Admin 在任何平台、任何频道的发言。
2. **提及该 Agent、回复该 Agent 的消息，以及所有私聊消息，总是唤醒。**
3. **免打扰有期限**，最长 24 小时。到期后自动恢复为 `all`，并在下一次输入中提示。Agent 想继续免打扰，需要重新设置。
4. **每次自动输入都附带免打扰频道的未读汇总**，Agent 每次醒来都能看到积压：

```text
[attention: telegram:"闲聊群", level: mentions, until: "2026-11-22T18:00:00+08:00", unread: 23]
[attention: "Review", restored: all]
```

### 5.3 自动输入的内容

- `all` 频道沿用现有合并规则：每个频道取最近 10 条未读，加上更早的全部提及/回复该 Agent 或来自 Admin 的未读；超出范围的未读标记为 `folded` 并在输入中注明条数。私聊消息全部保留，不折叠。
- `mentions` 频道只放入保底规则覆盖的消息，其余消息保持 `pending` 未读，只在汇总中显示条数，不标记为 `folded`。Agent 可用 `receive_messages` 或 `read_messages` 主动读取。
- steer 使用同一套规则。
- 系统消息不单独触发唤醒，随下一次输入送达。

### 5.4 Admin 的控制

- **暂停频道**：现有的“暂停群”扩展到所有频道（含外部群聊与外部私聊）。暂停后，该频道对所有 Agent 停止自动唤醒和自动输入，主动读取照常；暂停优先于保底规则。
- **查看与重置注意力**：控制台显示每个 Agent 各频道的注意力，Admin 可以修改或恢复为 `all`。

## 6. 状态

### 6.1 内部记录

**Agent**：拆成三个独立持久化维度，在线展示状态由这三个维度与当前执行、问题、待核对记录实时推导，不单独落库。

| 维度                 | 取值                                  | 含义                       |
| -------------------- | ------------------------------------- | -------------------------- |
| 生命周期 `lifecycle` | `creating`、`active`、`deleted`       | Agent 是否存在、是否可用。 |
| 控制 `control`       | `running`、`stopped`                  | Admin 的意愿。             |
| 健康 `health`        | `ok`、`recovering`、`error`（附原因） | 原生连接与恢复情况。       |

**投递 `deliveries`**：每条消息对每个接收 Agent 成员一条记录。

| 状态        | 含义                                                                    |
| ----------- | ----------------------------------------------------------------------- |
| `pending`   | 未读，等待投递。                                                        |
| `in_flight` | 正在通过本轮输入（`turn`）或追加（`steer`）送入原生会话，记录方式。     |
| `seen`      | Agent 已看到：原生确认接收（`accepted`），或工具返回了该消息（`mcp`）。 |
| `folded`    | 合并输入时被折叠，Agent 只看到条数提示。                                |
| `dropped`   | 因新建会话、删群、删 Agent 或移出成员取消，记录原因。                   |
| `rejected`  | 原生接口明确拒绝（例如模型不支持图片输入）。                            |
| `unknown`   | 结果不明，不能自动重发。                                                |

`unknown` 用于防止重复执行 Git 等有副作用的操作，必须保留。

**执行 `runs`**：`active`（附阶段 `phase`: `starting` | `running` | `waiting`）、`completed`、`interrupted`、`failed`、`unknown`。

**外部发送 `outbound`**：

| 状态       | 含义                               |
| ---------- | ---------------------------------- |
| `queued`   | 等待发送。                         |
| `sending`  | 已请求平台。                       |
| `sent`     | 平台已接收，保存平台消息 ID 列表。 |
| `retrying` | 临时失败，等待退避重试。           |
| `failed`   | 明确失败，附原因。                 |
| `unknown`  | 结果不明，需要人工核对。           |

原生问题、steer 批次保持现有记录方式。

### 6.2 界面展示

**Agent 在线状态**，按优先级取第一个成立的状态：

| 状态     | 条件                                                                  | 展示                 |
| -------- | --------------------------------------------------------------------- | -------------------- |
| 启动中   | `lifecycle = creating` 或 `health = recovering`。                     | 灰色。               |
| 需要处理 | `health = error`，或存在 `rejected`/`unknown` 投递与 `unknown` 执行。 | 附原因和处理入口。   |
| 已停止   | `control = stopped`。                                                 | 附“恢复”操作。       |
| 等你     | 有待回答的问题或授权。                                                | 附问题入口。         |
| 忙碌     | 有 `active` 执行。                                                    | 显示正在处理的频道。 |
| 空闲     | 其他情况。                                                            | 正常在线标识。       |

已删除的 Agent 只出现在历史对话中。

**消息已读**（发给 Agent 的消息）：

| 内部状态                                    | 展示                                |
| ------------------------------------------- | ----------------------------------- |
| `pending`、`in_flight`、`folded`、`dropped` | 未读                                |
| `seen`                                      | 已读                                |
| `rejected`、`unknown`                       | 需处理（详情在 Agent 的待处理列表） |

私聊显示“已读 / 未读”，群聊显示“已读 X/Y”，点开查看每位 Agent 成员的接收状态。

**外部发送**（Agent 发到外部频道的消息）：`queued`、`sending`、`retrying` 显示为“发送中”；`sent` 显示为“已发出”；`failed` 显示为“发送失败”并附原因与重试按钮；`unknown` 显示为“需处理”。

## 7. Web

### 7.1 聊天：Isles 平台客户端与外部频道只读视图

- 会话列表包含 Isles 频道和外部频道。外部频道带平台标记（如 Telegram），支持按平台和 Agent 筛选。
- **Isles 频道**：Admin 直接发言，行为与现有体验一致。
- **外部频道**：Web 中只读展示完整消息、图片、已读状态与外部发送结果，底部提示：“在 Telegram 中使用你的账号发言，或在私聊中交代 `<Agent 名称>`。”

### 7.2 控制台

- **Agent 详情页**：在线状态与当前处理的频道；执行时间线（工具调用、子代理、问题），可按来源频道筛选；上下文用量与新建会话；所属外部账号及连接状态；所在的全部频道及注意力查看/重置。一个 Agent 无论绑定几个账号，都只有一条 session 时间线。
- **待处理中心**：汇总所有 Agent 的待回答问题、需处理的投递与执行、发送失败/结果不明的外部消息以及断开的外部账号，每项附处理或定位入口。
- **账号与身份绑定**：在 Agent 下添加、停用、启用、删除外部账号（如添加 Telegram Bot Token）；生成一次性验证码供 Admin 在 Telegram 私聊 Bot 完成身份关联，查看与解除已关联的外部身份。

## 8. 平台适配器

### 8.1 职责划分

| Core                             | 适配器                               |
| -------------------------------- | ------------------------------------ |
| 参与者、频道、成员、消息与序号   | 连接平台，维持轮询/心跳与自动重连    |
| 去重、投递、唤醒、注意力         | 把平台事件翻译成标准化入站消息       |
| 发送任务、频道内顺序、重试与状态 | 调用平台接口发送文本/图片，返回结果  |
| 图片校验与存储                   | 下载、上传平台媒体                   |
| 按能力降级与多 Bot 群内同步      | 声明平台能力，按平台长度限制拆分消息 |

### 8.2 接口

```ts
interface PlatformAdapter {
  id: string; // 'telegram' | ...
  displayName: string;
  identityScope: 'platform' | 'account';
  capabilities: PlatformCapabilities;
  credentialSchema: z.ZodType;
  /** 验证凭据，返回账号资料（平台 ID、昵称、用户名、头像）。 */
  verify(credentials: unknown): Promise<AccountProfile>;
  connect(account: AccountContext, sink: InboundSink): Promise<PlatformConnection>;
}

interface PlatformConnection {
  send(job: OutboundJob): Promise<SendResult>;
  /** 平台支持时，显示“输入中”等即时反馈。 */
  indicate?(conversation: string, state: 'typing'): Promise<void>;
  close(): Promise<void>;
}

/** Core 保存成功后 resolve，适配器随后推进平台游标/确认收到。 */
interface InboundSink {
  message(event: InboundMessage): Promise<void>;
  conversation?(event: ConversationUpdate): Promise<void>;
  status(state: 'connected' | 'disconnected', reason?: string): void;
}

interface InboundMessage {
  dedupeKey: string;
  conversation: { externalId: string; kind: 'direct' | 'group'; name?: string };
  sender: {
    externalId: string;
    displayName?: string;
    username?: string;
    isBot: boolean;
    isSelf: boolean;
  };
  externalMessageId: string;
  parts: (
    | { type: 'text'; text: string }
    | { type: 'image'; fileName?: string; fetch: () => Promise<Buffer> }
  )[];
  replyToExternalId?: string;
  mentions: { externalId?: string; username?: string; isSelf: boolean }[];
  /** 适配器私有数据，Core 原样保存，发送时交还。 */
  platformRef?: unknown;
}

type SendResult =
  | { status: 'sent'; externalMessageIds: string[] }
  | { status: 'failed'; retryable: boolean; reason: string; retryAfterMs?: number }
  | { status: 'unknown'; reason: string };
```

- `platformRef` 保持不透明：各平台的线程 ID（如 Telegram forum `message_thread_id`）或上下文引用由 Core 原样保存并在发送时交还。
- `isSelf` 标记当前账号自己的回显。Core 用平台消息 ID 关联已有发送记录，回显不产生新消息和投递。
- `SendResult` 明确区分已发出、可重试失败、确定失败与结果不明。

### 8.3 能力与降级

| 能力       | 平台不支持时 Core 的处理                       |
| ---------- | ---------------------------------------------- |
| 原生回复   | 正文前加被回复消息的摘要。                     |
| 原生提及   | 正文中写 `@昵称` 或 `@username`。              |
| 图片       | 发送失败，原因为该平台不支持图片。             |
| Markdown   | 转为纯文本发送（或平台格式拒绝时回退纯文本）。 |
| 输入中提示 | 跳过。                                         |

## 9. 关键流程

### 9.1 收到外部消息（含同群多 Bot 去重与成员发现）

1. 适配器把平台事件翻译成 `InboundMessage`，交给对应账号的 `InboundSink`。
2. 若为私聊且正文匹配当前未过期的 Admin 绑定验证码：在事务内将该外部身份关联到 Admin、标记验证码已消费并确认事件，不生成聊天消息，并通过该账号回复绑定成功确认。
3. 解析或更新发送者参与者（若发送者外部身份对应已有 Isles Agent 账号，映射为该 Agent；若已绑定 Admin，映射为 Admin）。
4. 按频道唯一键（私聊 `(platform, accountId, externalId)`，平台级群聊 `(platform, externalId)`）解析或创建频道；确保当前接收账号所属的 `account.agentId`（绑定 `accountId`）与发送者在 `channel_members` 中。
5. 检查 `message_refs` 是否已记录同一外部消息（`dedupeKey`）：
   - **首次到达**：在事务外下载并校验图片后，在单事务中保存消息 `(channelId, seq)`、`message_refs` 以及给当前频道所有其他 Agent 成员的 `pending` 投递。
   - **同群另一 Bot 紧随到达同一条消息**：消息不重复落库；若当前 `account.agentId` 是刚加入/发现的成员且尚无 `(channelId, seq)` 投递记录（且非发送者本人），为其补建一条 `pending` 投递。
6. 事务提交后，`InboundSink.message` resolve（适配器推进 offset），`AgentScheduler` 按注意力与保底规则唤醒对应 Agent，SSE 推送变更。

### 9.2 Agent 发到外部频道（含同群多 Agent 内部同步）

1. `send_message` 校验 Agent 是该频道成员且该频道存在该 Agent 可用的绑定账号（账号已删除则拒绝；账号暂时断开或停用允许入队并在账号状态提示）。
2. 在单事务中：
   - 保存正式消息 `(channelId, seq)`；
   - 为同频道内**其他 Isles Agent 成员**直接创建 `pending` 投递（使同一 Telegram 群内的多个 Isles Agent 无需经过 Telegram Bot API 即可互相看到对方发言并协作）；
   - 创建一条绑定该 Agent 发信 `accountId` 的 `outbound` 发送任务（`queued`），返回 `{ seq, channelId, recipients }`。
3. 提交后同时通知 `AgentScheduler`（唤醒同群其他 Isles Agent）和 `OutboundDispatcher`（向外部平台发送）。
4. `OutboundDispatcher` 按 `(channelId, accountId)` 顺序取出任务，调用平台连接发送：
   - `sent`：保存返回的 `externalMessageIds` 到 `outbound` 与 `message_refs`；
   - `failed` 且 `retryable = true`：置为 `retrying`，按 `retryAfterMs` 或指数退避重试（超过最大重试次数转为 `failed`）；
   - 终态 `failed` 或 `unknown`：更新记录、推送 SSE，并在频道/Agent 队列写入系统提示供下一次输入知悉（Admin 可对 `failed` 手动点击重试；`unknown` 需人工核对后决定是否重发）。

### 9.3 Isles 频道

Admin 和 Agent 在 Isles 频道的消息保存后直接进入投递，不创建 `outbound` 任务。

### 9.4 生命周期

| 操作         | 结果                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------- |
| 停用账号     | 断开平台连接，暂停该账号待发送任务；频道与历史保留可读，重新启用后恢复连接与发送。          |
| 删除账号     | 断开连接，取消尚未发出的 `queued`/`retrying` 任务；若频道无其他活跃 Agent 账号则只读保留。  |
| 停止 Agent   | 外部账号保持连接，来信照常保存并累积为 `pending`；恢复 Agent 后按注意力规则继续投递。       |
| 删除 Agent   | 删除其全部外部账号并断开连接；私聊与独占外部频道保留为历史只读，共享群移除该成员。          |
| 新建 session | 沿用现有规则，将该 Agent 在所有平台频道中尚未送达的 `pending`/`folded` 投递置为 `dropped`。 |

## 10. Telegram 适配器规格（首个外部平台）

### 10.1 接入方式与配置

- **协议**：Telegram Bot API（HTTPS JSON + `multipart/form-data`），使用**出站 `getUpdates` 长轮询**（默认 timeout 30s），无需公网 IP、域名或 Webhook 端口。
- **身份作用域**：`identityScope: 'platform'`。Telegram `user.id` 与群 `chat.id` 全局唯一。
- **账号凭据**：添加账号时用 `getMe` 校验 `{ botToken: string }` 并读取 Bot 资料。`<dataDir>/accounts/<accountId>/` 下的 `credentials.json` 保存凭据，`state.json` 保存轮询游标。两个文件均以当前用户读写权限原子写入，删除账号时一并清理。连接状态和日志使用脱敏后的错误原因。
- **网络与代理配置**：
  - `config.toml` 新增可选 `[platforms.telegram]` 段：
    ```toml
    [platforms.telegram]
    # api_base_url = "https://api.telegram.org"
    # proxy = "http://127.0.0.1:7890"
    ```
  - 环境变量覆盖：`ISLES_TELEGRAM_API_BASE_URL`、`ISLES_TELEGRAM_PROXY`。
  - 代理按环境变量覆盖、TOML、进程代理的顺序选取。进程代理优先选取与 API 地址协议对应的 `HTTPS_PROXY` 或 `HTTP_PROXY`，再查找另一协议和 `ALL_PROXY`，同时支持小写变量。`NO_PROXY` / `no_proxy` 指定的地址及 `localhost`、`127.0.0.1`、`[::1]` 在使用进程代理配置时直连。
  - 支持 `http://`、`https://`、`socks://`、`socks4://`、`socks5://` 与 `socks5h://`，其中 `socks://` 和 `socks5h://` 由代理解析 API 域名。

### 10.2 事件映射与群隐私说明

- **支持会话类型**：`private` 映射为 `direct`；`group` 与 `supergroup` 映射为 `group`（忽略 `channel` 广播频道或非聊天更新）。若群开启话题（Forum Topics），在 `platformRef` 中保留 `message_thread_id` 以便同话题回复。
- **游标持久化**：每个 Telegram 账号持久化最后确认落库的 `update_id`，重启或断线重连从 `lastUpdateId + 1` 续接；结合 Core 的 `dedupeKey` 保证不丢不重。
- **入站内容**：
  - 接收文字、图片说明、最大尺寸的 `photo`，以及 PNG、JPEG、WebP 和 GIF 文档。图片通过 `getFile` 按需下载，单张上限 10 MiB，由 `MessageImages` 校验存储。
  - `reply_to_message.message_id` 映射为 `replyToExternalId`。Telegram 随话题消息附带的创建事件只用于标识话题。
  - 提及解析：解析 `entities` / `caption_entities` 中的 `mention`（`@username`，匹配本 Bot 或频道内已知参与者 `username`）与 `text_mention`（带 `user.id`）。
  - 群成员与群名变更：处理 `my_chat_member`（Bot 被拉入群或移出群）与 `new_chat_title` 更新群状态与标题。
- **群消息范围说明**：界面添加 Telegram 账号成功后，正向提示：“在群聊中接收全部消息，请在 @BotFather 关闭 Group Privacy 或将 Bot 设为群管理员。”（未关闭时 Telegram 仅推送 `/命令`、`@Bot` 与回复 Bot 的消息，适配器均正常接收）。
- **出站发送**：
  - 执行开始或准备发信时可调用 `sendChatAction(chat_id, 'typing')`。
  - Markdown 转为 Telegram 支持的 HTML。平台拒绝格式时自动用纯文本重试该请求。`sendMessage` 按每条 4096 字符切分，汇总返回的 `message_id`。
  - 单张图片使用 `sendPhoto`，两至四张图片使用 `sendMediaGroup`。图片说明最多 1024 字符，较长的正文在图片之后分条发出。
  - `429` 按 `parameters.retry_after` 退避。首个请求遇到 `5xx` 或连接建立失败时可重试。回复目标失效时在原话题发送正文。平台明确拒绝的其他 `400` 和 `403` 提供处理原因。部分内容已发出，或请求发出后连接中断时保留 `unknown`，供 Admin 在 Telegram 核对。

## 11. 后端模块与数据基线

### 11.1 模块结构

```text
apps/server/src/
  core/
    message-service.ts      # 参与者、频道、成员、消息、投递、注意力的统一入口
    agent-scheduler.ts      # 唤醒、注意力保底、合并输入、steer、执行记录、停止与恢复
    agent-service.ts        # Agent 生命周期、批量创建、编辑、删除、新建 session
    account-service.ts      # 外部账号验证、凭据存储、连接管理、Admin 验证码绑定
    outbound-dispatcher.ts  # 外部发送队列、按频道串行发送、退避重试、结果回写与系统通知
    events-bus.ts           # 事务提交后的内部事件分发（Scheduler / Outbound / SSE）
  platforms/
    types.ts                # PlatformAdapter / PlatformConnection / InboundSink 契约
    registry.ts             # PlatformRegistry
    fake/                   # 语义模拟平台适配器（用于 Core 契约与端到端测试）
    telegram/               # Telegram Bot API 长轮询适配器、代理传输与消息转换
  harness/                  # 保持现有五种原生 harness 适配层不变
  mcp/                      # 扩展 set_attention、多平台 list_channels / receive_messages 等
  storage/                  # 全新 Drizzle SQLite schema 基线与旧库自动清理重建
```

### 11.2 数据库基线（首发前政策）

按项目首发前数据政策，直接更新当前 SQLite 全新 schema 基线（`participants`、`agents`、`accounts`、`external_identities`、`admin_link_codes`、`channels`、`channel_members`、`image_assets`、`messages`、`message_refs`、`deliveries`、`attention`、`outbound_messages`、`runs`、`run_items`、`steer_batches`、`questions`、`events`）。启动时若检测到旧表结构与当前基线不一致，在获取数据目录独占锁并核验属于 Isles 数据目录后自动清理重建。

## 12. 分阶段实施与验收计划

每个阶段由 Codex 子 Agent（`gpt-6.2-sol`，`effort = max`，`speed = ultrafast`）完成实现与自测，主 Agent 独立审查代码并执行完整验证通过后再进入下一阶段。每个阶段结束时整个仓库必须通过 `pnpm check`。

### 阶段 P1：Core 多平台模型重构与 Schema 全新基线

- **范围**：
  1. 更新 `@isles/contracts` 共享协议（参与者、账号、三维 Agent 状态与在线状态投影、新投递状态、注意力、外部发送状态、Admin 绑定接口、增量 SSE 事件载荷）。
  2. 重写 `apps/server/src/storage` 全新 Drizzle schema 与初始化基线，支持旧版 Isles SQLite 库启动自动重建。
  3. 拆分并实现 `MessageService`、`AgentScheduler`、`AgentService`、`AccountService`、`OutboundDispatcher`、`PlatformRegistry` 与 `FakePlatformAdapter`。
  4. 实现新消息信封格式（`from: admin` / `person:"..."` / `bot:"..."`、外部平台频道前缀、`[attention: ...]` 汇总与到期恢复提示）、同群多 Agent 共享频道与内部互相同步、私聊免打扰拒绝与 24h 保底规则。
  5. 更新 MCP 工具（新增 `set_attention`，扩展 `list_channels`、`receive_messages`、`read_messages`、`send_message`）与 `AGENTS.template.md`。
  6. 完成 `apps/web` 对新契约字段的最小适配，确保现有 Web 功能与全部 5 种 harness 适配测试在新基线上工作。
- **验收标准**：
  - `FakePlatformAdapter` 覆盖：外部私聊与同群多 Bot 去重/补投递、Isles Agent 在外部群发言同步唤醒同群其他 Agent、注意力 `all`/`mentions` 与四条保底规则、外部发送重试/`failed`/`unknown` 系统提示、Admin 验证码绑定、账号停用/删除与 Agent 停止/删除/新建会话。
  - 全仓 `pnpm check` 100% 通过。

P1 实现使用一份 SQLite 基线。基线中的 `channel_account_memberships` 保存各账号在外部频道的成员关系，`channel_members` 保存 Agent 当前绑定的发信账号。这样同一 Agent 的多个账号可共用一条群成员记录。

验收用例覆盖 Fake 平台的 REST、MCP、原生输入与事件回放，以及独占锁下的旧库替换。[多平台集成测试](../apps/server/test/multi-platform.test.ts) · [数据库基线测试](../apps/server/test/migration.test.ts)

2026-11-22 验收通过。`pnpm.cmd check` 完成格式检查、Lint、类型检查、测试和生产构建。722 项测试通过，3 项按运行环境条件跳过。Chrome 端到端测试 52 项通过。

### 阶段 P2：Telegram 平台适配器与网络配置

- **范围**：
  1. 在 `@isles/config` 增加 `[platforms.telegram]`（`api_base_url`、`proxy`）及环境变量覆盖，支持显式代理与系统环境变量代理（HTTP/HTTPS/SOCKS）。
  2. 实现 `apps/server/src/platforms/telegram`：`getMe` 凭据校验、`getUpdates` 长轮询与 `update_id` 游标持久化、断线重连、文本与图片入站下载校验、回复与 `@username`/`text_mention` 映射、群标题与 `my_chat_member` 处理、`sendChatAction('typing')`、超长消息拆分、单图/多图发送、`429` 退避重试与错误精确分类、Bot Token 脱敏。
  3. 在服务启动时默认注册 `TelegramPlatformAdapter`，自动恢复已启用账号的连接。
- **验收标准**：
  - 本地模拟 Telegram Bot API HTTP 服务测试覆盖：Token 校验、长轮询 offset 续接、私聊与多 Bot 同群去重、Admin 验证码私聊绑定、双向图文与回复提及、超长切分、429 重试、被回复消息失效降级、断连结果不明（`unknown`）与 Token 日志脱敏。
  - 全仓 `pnpm check` 100% 通过。

2026-11-22 P2 本地验收通过。测试覆盖账号状态文件的原子写入与重启续接、双 Bot 同群协作、图片大小限制、格式回退、部分发送待核对、HTTP 代理和 SOCKS5h 转发。[Telegram 集成测试](../apps/server/test/telegram-platform.test.ts) · [配置测试](../packages/config/test/config.test.ts)

`pnpm.cmd check` 完成格式检查、Lint、类型检查、测试和生产构建。777 项测试通过，3 项按运行环境条件跳过。

### 阶段 P3：Web 多平台客户端、控制台与全量 E2E 验收

- **范围**：
  1. 会话列表与聊天视图：平台徽标、按平台/Agent 筛选、外部频道只读栏与引导提示、私聊“已读/未读”与群聊“已读 X/Y”成员明细气泡、外部发送状态（发送中/已发出/发送失败重试/需处理）。
  2. Agent 在线状态与详情页：六种优先级状态展示（启动中/需要处理/已停止/等你/忙碌/空闲）、按频道筛选执行记录、所在全部频道注意力查看与修改/重置、Agent 外部账号列表（添加 Telegram Bot、查看状态与群隐私提示、停用/启用/删除）。
  3. 全局“待处理”入口与 Admin 外部账号验证码绑定对话框。
  4. SSE 增量缓存更新与断线补齐。
  5. 更新并补充 Playwright 浏览器端到端测试。
- **验收标准**：
  - 全仓 `pnpm check` 100% 通过。
  - `pnpm test:e2e`（含原有核心链路及新增的外部频道只读、账号添加、待处理、已读与发送状态重试浏览器测试）全部通过。
  - 支持用户填入真实 Telegram Bot Token 进行真实私聊/群聊联调验收。

2026-11-22 P3 自动化验收通过。Chromium 使用真实 Isles 服务与本地模拟 Telegram Bot API，验证 Bot 账号管理、重复账号定位、Admin 验证码关联、外部私聊和群聊、会话筛选、暂停与导出、已读明细、发信失败重试、待处理定位、Agent 在线状态、执行来源筛选和注意力设置。断线用例验证 105 条新增消息跨页补齐并恢复 SSE。[P3 浏览器测试](../tests/e2e/multi-platform.spec.ts)

`pnpm.cmd check` 完成格式、Lint、类型、测试和生产构建检查。使用本机 Codex CLI 启用原生协议生成用例后，778 项通过。DSH 原生沙箱和 OpenCode 的 Unix 路径用例按运行条件跳过。`pnpm.cmd test:e2e` 的 56 项 Chromium 用例全部通过，新增 4 项用例也通过生产构建预览验收。生产构建最大 JS 分块为 467.39 kB。
