# Agent 消息文本协议

> 自动 turn 输入、当前 turn 的 steer 追加、MCP `receive_messages` 和 `read_messages` 共用文本信封。图片按投递方式携带内容或路径。
>
> Agent 运行时的说明由 [AGENTS.md 模板](../apps/server/resources/AGENTS.template.md)生成到它的工作目录，交给 harness 原生加载。本文说明接口与数据版本边界，不通过首次聊天注入。

多平台消息和唤醒规则见 [多平台接入设计](multi-platform-design.md#3-消息与模型输入)。

## 消息标识与头部

一条消息在存储与接口中以 `(channel_id, seq)` 唯一定位。`seq` 是频道内递增的正整数，已分配的序号不重用；不同频道可以都有序号 1。没有单独的消息 UUID。发送重试继续使用发送者作用域内的 `clientId`，重试不分配新序号。模型可见头部优先显示名称，实际寻址仍使用完整 UUID。

```text
[channel: private, seq: 8, from: admin]
先帮我分析这个方案。

[channel: "评审", seq: 12, from: agent:"Alice"]
我建议先确认接口。

[channel: "评审", seq: 13, from: agent:"Bob", reply_to: 12, mentions: "Alice"|"Carol"]
同意。

[channel: fake:"项目讨论", seq: 2, from: person:"小王"]
请看看这项改动。
```

| 字段       | 含义                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `channel`  | Admin 与 Agent 的 Isles 私聊为 `private`，Isles 群聊使用 JSON 引号包裹的群名，外部频道使用 `平台:"名称"`。   |
| `seq`      | 当前频道内的消息序号。                                                                                       |
| `from`     | `admin`、`system`、`agent:"Alice"`、`person:"昵称"` 或 `bot:"昵称"`。关联身份的 Admin 发言统一使用 `admin`。 |
| `reply_to` | 可选，回复当前频道内的某个序号。                                                                             |
| `mentions` | 可选，被提及的参与者名称。各 JSON 字符串以引号外的 `\|` 分隔。                                               |

工具以完整的频道 ID 或 `private` 寻址。Isles 从消息记录和连接身份生成头部。发送者标签保留其参与者类型，例如名为 `Admin` 的 Agent 显示为 `agent:"Admin"`。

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

`send_message` 接受可选 `imagePaths`，保存本地图片快照后发布正式消息。图片消息允许空正文，最多 4 张、每张 10 MiB；确认仍返回 `{seq}`。读取按完整消息和图片总量分页，使用原有 `has_more`、`next_after`、`next_before` 继续获取。只有成功准备并返回的消息会确认接收。

## 名称、重名与改名

频道名、参与者名及提及名均按 JSON 字符串呈现。引号、反斜杠、换行及其他控制字符遵循 JSON 转义，U+2028/U+2029 也写成 `\u2028` / `\u2029`，保证头部只有一行。引号内的逗号、竖线和方括号属于名称。

```text
[channel: "评审, A | B [讨论]", seq: 14, from: agent:"Alice\"\n第二行", mentions: "Bob | Carol"|"Dana"]
```

名称按完整字符串精确比较。同名的参与者和频道显示标签在引号外附加 `#` 和 ID 短前缀。判定范围包括保留历史的 Agent，以及接收 Agent 在相同平台可访问的频道。短前缀从去掉连字符的 UUID 的前 8 个十六进制字符开始，碰撞时继续延长，直到可区分。

```text
[channel: "评审"#abcdef12, seq: 15, from: agent:"Alice"#12345678a, mentions: "Alice"#12345678b]
```

同一名称标签规则也适用于 `skipped_unread` 和历史分页标记。私聊始终使用无引号 `private`，不显示私聊 UUID。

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

这保证传输中的平台头部与同形正文行有明确区别；模型仍需按 AGENTS.md 区分消息来源，权限由服务端校验。它不把普通文本当成新的权限凭据。

## 截取与分页标记

- 自动输入保留私聊全部未读。群聊注意力为 `all` 时提供最近 10 条未读，以及更早的 Admin 发言、提及和回复该 Agent 的消息。更早的普通消息标记为 `folded`，输入附带 `[channel: ..., skipped_unread: N]`，历史保留正文。
- 群聊注意力为 `mentions` 时，Admin 发言、提及和回复该 Agent 的消息触发唤醒。普通消息保持 `pending`，自动输入和 steer 附带 `[attention: ..., level: mentions, until: "...", unread: N]`。到期后恢复为 `all`，下次自动输入附带 `[attention: ..., restored: all]`。
- 主动收信默认最多 50 条、上限 100 条，取最早排队消息并按频道返回；分页不跳过消息。仍有排队消息时追加 `[has_more: true]`，没有未读时返回 `[unread: none]`。
- 历史查询默认最新一页，支持 `after` / `before`；还有下一页时追加 `[channel: ..., next_after: N]` 或 `next_before`，空页返回 `[history: empty]`。
- 实际返回的消息按接收 Agent 标记为 `seen`，方式为 `mcp`。暂停频道里的主动读取同样计为接收。

## 工具与 Web 接口

Agent 的 `steerEnabled` 默认关闭。支持且开启时，新输入按同一规则追加到已绑定的当前 turn。关闭时留到下一轮。自动提交将消息标记为 `in_flight`，方式为 `turn` 或 `steer`。原生确认接收后，投递为 `seen`，方式为 `accepted`。不明结果保留为 `unknown`，进入待处理列表。MCP 收件箱取 `pending` 消息。

MCP `send_message`、`read_messages`、`receive_messages` 的 `channelId` 接受完整频道 UUID 或 `private`，不接受群名、Agent 名称或显示用的短后缀。别名始终在服务端绑定到当前调用 Agent 的私聊，不能用于访问其他 Agent 私聊。

`list_channels` 返回频道的完整 ID、平台、账号、成员、注意力、未读数和附加目录，支持按平台筛选。`receive_messages` 可按频道或平台主动收取未读。`set_attention` 设置群聊的注意力，`mentions` 的到期时间最长为 24 小时。向群发言或提及任何成员时，从 `list_channels` 取得完整频道 ID 和参与者 ID。同名时，按平台、配置和成员核对目标。

`send_message` 的 `replyTo` 是同频道序号，例如 `{"channelId":"private","body":"收到","replyTo":8,"clientId":"reply-8"}`；成功结果仅为 `{"seq":9}`，不重复返回已指定的频道。不存在的序号或不属于当前频道的目标不能被引用。`mentions` 仍是完整成员 ID 数组。

REST 消息对象包含 `channelId`、`seq` 和数字或空值的 `replyTo`，不再包含 `id`；执行记录的输入使用 `messageSeqs`。浏览器列表与定位使用由频道和序号派生的键。MCP/HTTP 外层仍使用各自的结构化协议，消息正文展示不再嵌套一整套 JSON 元数据。

## 数据版本边界

当前数据库基线直接使用频道与序号，不转换旧消息 UUID、回复、投递或事件关联。在用户明确宣布首个 release 前，不提供旧版本兼容或旧数据迁移；阻碍启动的旧库可在停止旧服务、核验 Isles 数据范围后直接清理或覆盖并重建，无需保留旧数据或另配数据库。旧 JSON 配置及旧数据库转换不再支持。参见 [首发前数据政策](requirements.md#12-首次发布前的数据政策)。

`send_message` 返回 `{ seq, channelId, recipients }`，外部平台的发送结果另行异步产生。Agent 在 `read_messages` 中查看自己的发送状态。Isles 在发送失败或结果待核对时向发信 Agent 投递系统提示。

2026-10-02 的旧库备份与转换曾经实现并验收，事实保留在 [基础修复历史记录](foundation-repair-plan.md#8-验收记录)。该路径现已撤销，不是当前启动行为或升级保证。
