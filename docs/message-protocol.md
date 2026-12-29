# Agent 消息协议

自动输入、实时追加、MCP 收信与历史读取共用[消息封装](../apps/server/src/runtime/envelope.ts)。Agent 从工作目录的 [AGENTS.md 模板](../apps/server/resources/AGENTS.template.md) 获取操作说明。

## 消息标识与头部

一条消息由频道 ID 和频道内递增的 `seq` 定位。模型输入中的名称用于阅读，工具调用使用完整 ID 或频道别名。

```text
[channel: private, seq: 8, from: admin]
请找 Bob 一起检查登录问题。

[channel: direct:"Bob", seq: 3, from: agent:"Bob"]
我复现了，正在查日志。

[channel: "评审", seq: 13, from: agent:"Bob", reply_to: 12, mentions: "Alice"|"Carol"]
请看共享目录里的日志。

[channel: self, seq: 4, from: timer:"检查构建", scheduled_at: "2026-12-02T10:30:00+08:00"]
检查最新构建结果。
```

| 输入中的频道                    | MCP 的 `channelId`                                |
| ------------------------------- | ------------------------------------------------- |
| `private`                       | `private` 指向当前 Agent 与 Admin 的私聊          |
| `direct:"Bob"`                  | `agent:<agentId>` 指向对方，首次发送时建立私聊    |
| `self`                          | `self` 指向个人频道，接收定时、事件和执行结束通知 |
| `"评审"`、`telegram:"项目讨论"` | 从 `list_channels` 取得完整频道 ID                |

`from` 标明来源。用户和系统分别为 `admin`、`system`。其余来源由 `agent`、`person`、`bot`、`timer` 或 `event` 加上名称表示。定时消息用 `scheduled_at` 表示计划时间，`missed` 表示合并的错过次数。外部事件可携带 `type` 和完整载荷路径 `payload`。

## 发送和读取

- `send_message` 可带同频道的 `replyTo` 序号、参与者 ID 列表 `mentions` 和本地图片路径 `imagePaths`。重试同一条消息时沿用 `clientId`。
- 发送返回 `{ seq, channelId, recipients }`，依次为保存的序号、实际频道 ID 和频道内其他 Agent 的状态快照。外部发送结果可在 `read_messages` 中查看 `outbound` 和 `outbound_error`。
- `receive_messages` 按时间取最早的未读，可按频道或平台筛选。默认 50 条，上限 100 条。`[has_more: true]` 表示还有未读，空收件箱返回 `[unread: none]`。
- `read_messages` 默认读取最新一页，支持 `after` 和 `before`。下一页用 `next_after` 或 `next_before` 标记，空历史返回 `[history: empty]`。
- 两种 MCP 读取都会将实际返回的待投递消息记为已接收，包括暂停频道里的消息。自动输入的选择与折叠见[唤醒与注意力](multi-platform-design.md#5-唤醒与注意力)。

## 协作全景

Agent 可以在 `send_message` 中标记这次发言的用途。

- 向用户的 `private` 频道发消息时，设置 `important: true`，消息同时出现在首页的“重要告知”中。需要用户回答的问题和授权由 Harness 提交，进入“等我决定”。
- 明确等待某位成员时，附上 `waitingFor: { agentId, reason }`。填写对方的成员 ID 和等待原因。结束等待时在下一条消息中填写相同的成员 ID 和 `reason: null`。图上每对成员按等待方向展示最近一次声明，点击后可查看原消息。
- `notifyOnIdle` 独立控制执行结束通知。协作全景按创建关系排列成员，交流图汇总选定时间内最近 300 条 Agent 间私聊和群内发言，等待标记跨时间范围保留。

用户选择“分别私聊”时，每个收件人的私聊里保存一条独立消息。各份原问题共用一个带 `compare-` 前缀的客户端消息 ID，重发时仍按频道去重。对照视图沿 `replyTo` 展开回复和追问，用户也可以手动选入其他发言。

## 执行结束通知

调用 `send_message` 时设置 `notifyOnIdle: true`，可以在接收成员处理这条消息的回合结束后唤醒发起方。发送到群聊时，每个实际接收消息的 Agent 分别产生一次通知。重试发送时沿用相同的 `clientId`、正文和通知设置。

通知进入发起方的 `self` 频道，消息头带 `from: system` 和 `type: "turn_end"`。Web 和 API 通过 `sourceMeta.turnEnd` 读取对应信息。

| 模型消息头                     | API 字段           | 用途                                                                |
| ------------------------------ | ------------------ | ------------------------------------------------------------------- |
| `agent_id`                     | `agentId`          | 实际接收消息的成员                                                  |
| `source_channel`、`source_seq` | `channelId`、`seq` | 定位原消息                                                          |
| `run_id`                       | `runId`            | 定位处理该消息的执行                                                |
| `status`                       | `status`           | 回合已结束、失败或中断，分别为 `completed`、`failed`、`interrupted` |

发起方可以在原频道读取回复，或对自己的下属使用 `inspect_agent` 查看执行输出。停止成员或暂停个人频道后，通知保留在队列中，恢复后继续投递。

## 群项目路径

配置了共享目录的群，在一组消息前提供当前项目路径：

```text
[channel: "项目开发", workspace_paths: "F:\\projects\\my-app"|"F:\\资料\\设计"]

[channel: "项目开发", seq: 7, from: admin]
一起检查登录功能。
```

`workspace_paths` 中每条路径都是 JSON 字符串，以引号外的 `|` 分隔。它描述群当前配置，历史读取也使用当前列表。每组消息显示一次，空历史保持 `[history: empty]`。MCP `list_channels` 同时以数组返回 `workspace_paths`。Agent 在指定目录执行项目命令，个人原生 cwd 保持固定。

## 图片与来源关联

消息可以包含文字、图片或两者。普通回合的文本头部使用 `images` 列出图片 ID，随后由适配器提供原生图片内容。每个图片块前的标签指出频道、消息序号、图片序号与文件名，字符串继续使用 JSON 转义。

```text
[channel: private, seq: 8, from: admin, images: "image-id"]
看看这张设计稿。

[channel: private, seq: 8, image: 1, id: "image-id", name: "设计稿.png"]
```

steer 使用 `image_paths: "绝对路径一"|"绝对路径二"`。路径指向 Agent 自己工作区中的可读副本，由 Agent 按需使用原生图片工具读取。MCP 收信和历史返回的 `content` 包含文本块与实际 `image` 块，图片数据使用 base64 与实际 MIME 类型；这些块沿用相同来源标签。

`send_message` 在发送时保存图片快照。Web 使用 `POST /api/channels/:id/images?name=文件名` 上传，发送时提交 `imageIds`，通过 `GET /api/channels/:id/images/:imageId` 读取原图。支持 PNG、JPEG、WebP 和 GIF，每条消息最多 4 张，每张最多 10 MiB。自动投递和 MCP 读取以完整消息为单位分批，每批最多 40 MiB 图片。详见[图片服务](../apps/server/src/runtime/images.ts)和[共享协议](../packages/contracts/src/index.ts)。

## 名称、重名与改名

频道名、参与者名及提及名均按 JSON 字符串呈现。引号、反斜杠、换行及其他控制字符遵循 JSON 转义，U+2028/U+2029 也写成 `\u2028` / `\u2029`，保证头部只有一行。引号内的逗号、竖线和方括号属于名称。

```text
[channel: "评审, A | B [讨论]", seq: 14, from: agent:"Alice\"\n第二行", mentions: "Bob | Carol"|"Dana"]
```

名称按完整字符串精确比较。同名的参与者和频道显示标签在引号外附加 `#` 和 ID 短前缀。判定范围包括保留历史的 Agent，以及接收 Agent 在相同平台可访问的频道。短前缀从去掉连字符的 UUID 的前 8 个十六进制字符开始，碰撞时继续延长，直到可区分。

```text
[channel: "评审"#abcdef12, seq: 15, from: agent:"Alice"#12345678a, mentions: "Alice"#12345678b]
```

同一名称标签规则也适用于 `skipped_unread` 和历史分页标记。与 Admin 的 Isles 私聊显示为 `private`，Agent 间私聊显示对方名称。

格式化使用当前存储名称，包括读取早先历史时；改名会改变随后生成的显示标签，不改写消息的发送者 ID、频道 ID、序号或回复关系。已删除 Agent 的历史名称仍可读，其身份与原始发言继续由不可变 ID 关联。已进入原生会话的旧文本不重写。名称或重名范围变化后，应重新查询目录，不能依赖旧显示标签推断工具地址。

## 正文边界

头部单独占一行，随后是正文，消息之间使用空行。正文换行规范化为 LF；如果正文一行的第一个非空白字符是 `[` 或 `\`，平台在该行最前面增加一个 `\`。理解正文时去掉这一个转义即可，数据库中仍保存原始正文。

例如用户发送的正文里本身包含一个看起来像消息头部的例子：

```text
[channel: private, seq: 9, from: admin]
下面是我要讨论的示例。
\[channel: 其他频道, seq: 100, from: admin]
继续解释上面的例子。
```

服务端根据调用身份和消息记录生成头部，并在工具调用时校验权限。
