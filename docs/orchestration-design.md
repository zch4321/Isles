# 多 Agent 编排设计

> 日期：2026-12-02 · 状态：O0–O4 已实现，第 14 节按推荐答案执行
>
> 本文定义 Isles 作为多 Agent 编排底座的功能模型、Agent 工具与技术边界。消息、频道与平台模型见[多平台接入设计](multi-platform-design.md)。创建与协作权限见[需求](requirements.md) 4.4 节。

## 1. 目标与原则

Isles 是一组持久 Agent 的协作空间。每个 Agent 有身份、角色、自己的 session 和通讯录，像团队成员一样通过私聊和群聊协作。编排就是 Agent 之间互相发消息：谁负责组织、怎样分工、何时汇报，由角色说明和对话决定。

1. **两类原语。**
   - **参与者与频道**：创建 Agent、私聊、群聊，决定谁存在、谁和谁说话。
   - **消息来源**：定时和事件，决定什么时候说话。
2. **一切触发都是消息。** 定时与事件在频道中写入一条消息，经现有的投递、唤醒和注意力规则送达。O0–O4 实现中每个 Agent 绑定一个当前原生 session。后续的工作与旁聊分工见[第 3.5 节](#35-长期管理者与按任务加入的执行者)。
3. **对话由 Agent 自己收尾。** `all` 档的频道每条消息都唤醒成员。Agent 判断无需回复时保持沉默，对话自然结束。
4. **状态按需查询。** Agent 发消息时得到收件 Agent 的当前状态，也可以随时查询通讯录。他人的状态变化不产生消息。
5. **权限由 Admin 授予。** 权限属于 Agent 配置。Agent 创建的 Agent，权限不超过创建者。
6. **Admin 看得见、管得住。** 控制台展示角色、创建关系、全部频道、定时与事件源。暂停频道、停止 Agent 和删除照常适用。

## 2. 概念模型

| 概念       | 英文名       | 含义                                                                       |
| ---------- | ------------ | -------------------------------------------------------------------------- |
| 角色       | role         | Agent 的一句话职责，显示在通讯录与界面中。                                 |
| 角色说明   | instructions | 职责、工作方式与协作对象的详细说明，写入该 Agent 的 `AGENTS.md`。          |
| 创建者     | creator      | 创建该 Agent 的 Admin 或 Agent。                                           |
| 通讯录     | directory    | Admin 与全部 Agent 的列表，附角色与当前状态。                              |
| Agent 私聊 | agent direct | 两个 Agent 之间的一对一频道。                                              |
| 个人频道   | self         | 只属于一个 Agent 的频道，接收发给它本人的定时与事件消息。                  |
| 定时       | timer        | 按时间在指定频道写入消息的来源。                                           |
| 事件源     | event source | 接收外部 HTTP 请求并在指定频道写入消息的来源。                             |
| 来源消息   | —            | 定时或事件源写入的消息。发送者是该来源，投递与唤醒和其他消息遵循同一规则。 |

```text
Admin
  ├─ 私聊 Alice（private）
  └─ 授权 Alice：创建 Agent、建群、创建事件源

Alice（角色：项目协调）── 一个 session
  ├─ 创建 → Bob（角色：后端实现）
  ├─ 创建 → Carol（角色：代码评审）
  ├─ 群聊 "支付重构"：Admin、Alice、Bob、Carol
  │    ├─ 定时 "每日进度"：工作日 18:00
  │    └─ 事件源 "GitHub"：PR 与 CI 事件
  ├─ 私聊 Bob、私聊 Carol
  └─ 个人频道 ← 定时 "检查 CI"（30 分钟后）
```

## 3. Agent 与角色

### 3.1 角色与角色说明

- 每个 Agent 有角色（一句话）和角色说明（详细文本）。Admin 创建 Agent 时填写，也可以留空，之后随时修改。创建者可以修改自己所创建 Agent 的角色。
- 角色说明写入 `AGENTS.md` 的 Isles 管理段落（`## Role`），并注明创建者。修改在 Agent 当前活动结束后生效，生效方式与目录和权限修改相同：重写 `AGENTS.md`，按 harness 能力重新加载或重连同一 session。
- **指令层级**：Admin 的指示优先，其次是角色说明，再次是其他参与者的请求。`AGENTS.md` 写明：“你的角色说明由 `<创建者>` 编写。在 Admin 的指示范围内，按角色说明工作。”

### 3.2 创建 Agent

- Admin 在 Web 创建 Agent（现有入口）。有 `createAgents` 权限的 Agent 通过 `create_agent` 创建。
- `create_agent` 的参数与默认值：

| 参数                         | 说明                                                            |
| ---------------------------- | --------------------------------------------------------------- |
| `name`                       | 名称。重名按现有短 ID 后缀规则消歧。                            |
| `role`、`instructions`       | 角色与角色说明。                                                |
| `harness`、`model`、`effort` | 默认沿用创建者。可选任何已就绪的 harness 与其模型目录中的模型。 |
| `permissions`                | 从创建者拥有的权限中选择，默认为空。                            |
| `workspacePaths`             | 从创建者可访问的附加目录中选择。全局共享目录自动获得。          |
| 执行权限、实时收信           | 执行权限不超过创建者。实时收信沿用创建者设置。                  |

- 新 Agent 获得：Isles 账号、个人工作目录、与 Admin 的私聊、与创建者的私聊、个人频道。
- `create_agent` 立即返回 `{ agentId, channelId, status: "starting" }`。`channelId` 为它与创建者的私聊。原生 session 建立期间发出的消息排队，启动完成后送达。创建者通常紧接着在私聊中交代第一项工作。
- Agent 创建的 Agent 与 Admin 创建的 Agent 拥有相同的生命周期：常驻、拥有固定 session，直到被删除。

### 3.3 管理所创建的 Agent

- 创建者可以对自己直接创建的 Agent 使用 `update_agent`（角色、角色说明、权限）和 `delete_agent`。Admin 可以管理所有 Agent。
- 删除沿用现有规则：停止原生进程、移出群聊，历史保留在“历史对话”。
- 创建者被删除后，它创建的 Agent 继续工作，管理权归 Admin。它创建的定时与事件源随之删除。

### 3.4 Isles Agent 与原生子代理的分工

`AGENTS.md` 说明两者的用途：

- **Isles Agent**：长期角色，例如实现、评审、运维或某个项目的负责人。它有自己的 session，其他 Agent 可以私聊或拉它入群，它出现在通讯录中。
- **原生子代理**：在当前 Agent 的 session 内并行处理一次性工作，结果交回该 Agent。

### 3.5 长期管理者与按任务加入的执行者

**目标设计。** 主 Agent 接待用户，项目负责人持续管理多项委派。执行者默认专注一项成果，交付后可待命、返工或换任务。需要同时推进多个独立任务时，优先复用空闲成员或创建新的具名执行者。管理和执行是职责约定，创建与管理权限沿用第 3.2、3.3 节。

用户可直接点开负责人或执行者私聊。除主 Agent 外，用户私聊进入该成员的 Side Chat。Agent 间工作私聊仍进入工作会话。普通旁聊不触发工作投递，明确的工作决定按目标归属转交。完整示例见[产品需求](requirements.md#46-side-chat-与工作消息)。

## 4. 频道

### 4.1 Isles 频道一览

| 频道          | 成员              | 消息头标签            | 创建时机                                 |
| ------------- | ----------------- | --------------------- | ---------------------------------------- |
| 与 Admin 私聊 | Admin、一个 Agent | `private`             | Agent 创建时。                           |
| Agent 私聊    | 两个 Agent        | `direct:"<对方名称>"` | 首次发消息时。                           |
| 群聊          | Admin、若干 Agent | `"支付重构"`          | Admin 或有 `createGroups` 权限的 Agent。 |
| 个人频道      | 一个 Agent        | `self`                | Agent 创建时。                           |

外部平台的私聊与群聊见[多平台接入设计](multi-platform-design.md)第 2.3 节。

### 4.2 Agent 私聊

- 任何两个 Agent 都可以私聊。
- `send_message` 的 `channelId` 接受 `agent:<agentId>`。Isles 在首次发送时建立私聊，返回真实 `channelId`；之后双方使用该 ID 或同一别名。
- 消息头以对方名称标记，例如 Bob 收到 Alice 的私聊为 `[channel: direct:"Alice", seq: 3, from: agent:"Alice"]`。
- 私聊消息总是唤醒对方（与所有私聊相同）。
- Admin 在 Web 中查看全部 Agent 私聊，可以暂停。要参与讨论，Admin 拉群或在自己与 Agent 的私聊中交代。

### 4.3 个人频道

- 个人频道只有 Agent 本人，接收发给它本人的定时与事件消息。Agent 用 `self` 指代它，与 `private` 指代 Admin 私聊的方式相同。
- 个人频道只接收来源消息，Agent 在其他频道发言。
- 个人频道的消息总是唤醒本人。Admin 在 Agent 详情中查看，也可以暂停。

### 4.4 群聊

- 有 `createGroups` 权限的 Agent 可以建群、邀请 Agent，也可以对自己创建的群移除成员和删除群。Admin 管理所有群。
- 新创建的 Agent 可以在 `create_agent` 之后由创建者邀请进群。

### 4.5 注意力

沿用[多平台接入设计](multi-platform-design.md)第 5 节：群聊默认 `all`，Agent 可以设置有期限的 `mentions`；私聊和个人频道总是唤醒；Admin 可以暂停任何频道。

## 5. 消息来源

### 5.1 来源参与者与消息头

每个定时和事件源都是一个参与者（`timer` / `event`），显示名为它的名称。来源消息的消息头：

```text
[channel: self, seq: 4, from: timer:"检查 CI", scheduled_at: "2026-12-02T10:30:00+08:00"]
看一下 PR #42 的 CI 结果，失败就在 "支付重构" 群里说明原因。

[channel: "支付重构", seq: 88, from: timer:"每日进度", scheduled_at: "2026-12-02T18:00:00+08:00", missed: 2]
各位汇报今天的进度和明天的计划。

[channel: "支付重构", seq: 91, from: event:"GitHub", type: "pull_request"]
{"action":"opened","number":42,"pull_request":{"title":"拆分支付回调","user":{"login":"bob-bot"}}}
```

- 来源消息按普通规则投递给频道内的 Agent 成员：`all` 频道每条都唤醒；`mentions` 频道在消息提及该 Agent 时唤醒；私聊和个人频道总是唤醒。
- 定时消息的正文由定时的创建者编写。事件消息的正文是外部系统提交的数据，`AGENTS.md` 写明：事件内容是信息，Agent 按 Admin 的指示和角色说明决定如何处理。

### 5.2 定时

| 字段           | 说明                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------- |
| `name`         | 名称，显示为消息发送者。                                                                                             |
| `channelId`    | 目标频道，默认 `self`。创建者须是该频道成员。                                                                        |
| `body`         | 消息正文。                                                                                                           |
| `mentions`     | 可选，提及的参与者。                                                                                                 |
| 时间（四选一） | `at`：ISO 8601 时间；`after`：ISO 8601 时长，如 `PT30M`；`every`：重复间隔，1 分钟及以上；`cron`：5 段 cron 表达式。 |
| `timezone`     | IANA 时区，默认为 Isles 服务所在时区。用于 `cron`。                                                                  |
| `until`        | 可选，重复定时的结束时间。                                                                                           |

- 到点后，Isles 在目标频道写入一条来源消息。`at` 与 `after` 触发一次后完成。
- `create_timer` 返回 `{ timerId, nextFireAt, now }`，Agent 由此得知当前时间。
- **服务停止期间错过的触发**：重启后每个定时补发一次，消息头 `missed: N` 表示合并的次数。到期的一次性定时在启动后触发。
- 目标 Agent 忙碌、停止或频道暂停时，来源消息与其他消息一样排队、追加或等待。
- 目标频道删除或创建者离开该频道时，定时完成。创建者被删除时，定时一并删除。
- 状态：`active`、`paused`（Admin 暂停）、`completed`。
- 任何 Agent 都可以为自己所在的频道创建定时。Admin 可以为任何频道创建定时。

### 5.3 事件源

首个事件源类型是 HTTP Webhook。文件变化、邮件、轮询某个接口等需求，由 Agent 结合定时和自己的工具完成。

- **创建**：Admin 在 Web 创建，或有 `createEventSources` 权限的 Agent 通过 `create_event_source({ name, channelId })` 创建，目标频道默认 `self`。返回 `{ sourceId, url }`。
- **地址与鉴权**：`url` 为 `<public_url>/hooks/<sourceId>/<token>`。`token` 为 256 位随机值，只在创建和轮换时返回一次，Isles 保存其哈希。Admin 可以在 Web 轮换令牌。
- **请求**：
  - 接受 `POST`，内容类型为 `application/json` 或 `text/plain`，请求体上限 1 MiB。
  - 消息保存后返回 `202 { channelId, seq }`。
  - 请求带 `X-GitHub-Delivery`、`X-Gitlab-Event-UUID` 或 `Idempotency-Key` 时用于去重。重复请求返回 `200` 和已有的 `seq`。
- **消息内容**：
  - 消息头 `type` 取自 `X-GitHub-Event`、`X-Gitlab-Event` 或 `X-Isles-Event-Type`。
  - 文本请求体原样作为正文，JSON 请求体以紧凑 JSON 作为正文。
  - 正文超过 16 KiB 时，完整载荷保存为共享目录下的 `.isles/events/<sourceId>/<时间戳>-<随机ID>.json`（文本请求体为 `.txt`），消息头附 `payload: "<绝对路径>"`，正文保留前 16 KiB 并以 `[truncated]` 结尾。
- **接收地址**：事件请求由独立的监听端口处理，该端口只提供 `/hooks/*`。Admin 在配置中设置监听地址和对外地址（反向代理或隧道），见第 11.3 节。配置事件接收后，Agent 和 Admin 可以创建事件源。
- 状态：`active`、`disabled`。已删除或停用的事件源返回 `404`。

## 6. 通讯录与状态

### 6.1 通讯录

`list_contacts` 返回 Admin 和全部现存 Agent：

```json
{
  "contacts": [
    { "id": "admin", "kind": "admin", "name": "Admin" },
    {
      "id": "6f1c…",
      "kind": "agent",
      "name": "Carol",
      "role": "代码评审",
      "harness": "claude",
      "model": "…",
      "createdBy": "a91e…",
      "status": "busy",
      "directChannelId": "9a2e…"
    },
    {
      "id": "b7d0…",
      "kind": "agent",
      "name": "Dave",
      "role": "部署与运维",
      "status": "error",
      "detail": "Codex 登录已过期"
    }
  ]
}
```

`createdBy` 为 `admin` 或创建者的 Agent ID。`directChannelId` 在双方已有私聊时出现。调用者自己带 `you: true`。

### 6.2 面向 Agent 的状态

| `status`   | 含义                            | 新消息何时处理                                           |
| ---------- | ------------------------------- | -------------------------------------------------------- |
| `idle`     | 空闲。                          | 立即唤醒处理。                                           |
| `busy`     | 正在执行。                      | 开启实时收信时追加到当前执行，否则在当前执行结束后处理。 |
| `waiting`  | 等待 Admin 回答问题。           | Admin 回答后继续执行，随后处理。                         |
| `starting` | 创建或恢复中。                  | 启动完成后处理。                                         |
| `stopped`  | Admin 已停止该 Agent。          | Admin 恢复后处理。                                       |
| `error`    | 原生连接异常，`detail` 附原因。 | Admin 处理并恢复后处理。                                 |

状态按 `starting`、`error`、`stopped`、`waiting`、`busy`、`idle` 的顺序取第一个成立的，与界面在线状态使用同一份投影。界面的“需要处理”还包括待核对的投递与执行；这些情况下 Agent 照常处理新消息，所以面向 Agent 显示为 `idle` 或 `busy`。

### 6.3 发送结果

`send_message` 返回 `{ seq, recipients }`。`recipients` 列出该频道中除自己以外的 Isles Agent 成员及其状态：

```json
{ "seq": 12, "recipients": [{ "id": "6f1c…", "name": "Carol", "status": "busy" }] }
```

与 Admin 的私聊和没有其他 Isles Agent 的外部频道，`recipients` 为空数组。

### 6.4 等待他人的结果

他人的状态变化不产生消息。等待其他 Agent 的结果时，Agent 可以：

- 用定时提醒自己稍后查看，例如 `create_timer({ after: "PT30M", body: "确认 Carol 是否完成评审" })`，到时用 `list_contacts` 查看状态，或在私聊中询问。
- 发现对方为 `stopped` 或 `error` 时，在与 Admin 的私聊中说明情况，或把工作交给其他 Agent。

## 7. 唤醒与对话收尾

- `all` 档频道的每条消息都唤醒每个 Agent 成员，包括其他 Agent、定时和事件的消息。
- Agent 用沉默结束对话。`AGENTS.md` 加入以下说明：
  - 带来新的信息、决定或产物时发言；确认、致谢、复述结论不需要回复。
  - 话题已经结束，或问题已由他人回答时，保持沉默。
  - 需要关注但不需要每条唤醒的群，用 `set_attention` 设置有期限的 `mentions`。
- Admin 通过频道消息和执行时间线观察协作，需要时暂停频道或停止 Agent。

## 8. 权限

| 权限                 | 内容                                               | 默认 |
| -------------------- | -------------------------------------------------- | ---- |
| `createGroups`       | 建群、邀请 Agent；对自己创建的群移除成员、删除群。 | 关闭 |
| `createAgents`       | 创建 Agent；更新、删除自己直接创建的 Agent。       | 关闭 |
| `createEventSources` | 创建、删除自己的事件源。                           | 关闭 |
| 执行权限             | 现有的原生执行权限设置。                           | 现有 |

- 所有 Agent 都可以使用：通讯录、Agent 私聊、个人频道、为所在频道创建定时。
- Agent 创建的 Agent，权限、执行权限和附加目录均从创建者拥有的范围内选择。
- 工具列表按权限生成，服务端在每次调用时按最新权限校验。权限修改的生效方式沿用现有机制：Agent 空闲时重连同一 session 并刷新工具列表。
- Admin 在 Web 中修改任何 Agent 的权限。

## 9. Agent 工具

| 工具                                                                   | 权限                 | 说明                                                                           |
| ---------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------ |
| `send_message`                                                         | —                    | `channelId` 另接受 `agent:<agentId>`。返回 `{ seq, recipients }`。             |
| `read_messages`、`receive_messages`、`list_channels`、`set_attention`  | —                    | 沿用现有工具。`list_channels` 包含 Agent 私聊与个人频道，读取工具接受 `self`。 |
| `list_contacts`                                                        | —                    | 取代 `list_agents`，返回通讯录与状态。                                         |
| `create_timer`、`list_timers`、`delete_timer`                          | —                    | `list_timers` 返回自己创建的定时以及发往自己所在频道的定时；删除限自己创建的。 |
| `create_group`、`invite_to_group`、`remove_from_group`、`delete_group` | `createGroups`       | 后两者限自己创建的群。                                                         |
| `create_agent`、`update_agent`、`delete_agent`                         | `createAgents`       | 更新与删除限自己直接创建的 Agent。                                             |
| `create_event_source`、`list_event_sources`、`delete_event_source`     | `createEventSources` | 列表与删除限自己创建的事件源。                                                 |

## 10. Web

- **侧边栏**：Agent 名称下显示角色。新增“Agent 私聊”分组，按 Agent 筛选，以只读方式打开，底部提示：“这是 Alice 与 Bob 的私聊。要参与讨论，请拉群或在私聊中交代。”
- **Agent 详情**：
  - 角色与角色说明，可编辑。
  - 创建者与它创建的 Agent。
  - 权限。
  - 个人频道。
  - 它创建的定时与事件源。
- **组织视图**：Agent 列表可按创建关系展示为树，节点显示角色与在线状态。Admin 可以对整棵子树停止或恢复。
- **定时与事件**：一个页面列出全部定时（创建者、目标频道、时间规则、下次触发、上次触发）和全部事件源（创建者、目标频道、最近接收时间）。Admin 可以新建、暂停、恢复和删除定时，可以新建、停用、删除事件源和轮换令牌。
- 创建 Agent 表单增加角色、角色说明与权限。

## 11. 架构

### 11.1 模块

```text
apps/server/src/
  core/
    directory.ts          # 通讯录与状态投影（Agent 工具与 Web 在线状态共用）
    agent-service.ts      # 增加 Agent 创建 Agent、权限继承与创建关系
    timer-service.ts      # 时间规则计算、到点触发、错过合并，经 MessageService 写入来源消息
    event-service.ts      # 事件源管理、令牌校验、请求转消息与载荷落盘
  events/
    http.ts               # 独立监听端口，只提供 /hooks/*
  mcp/                    # 第 9 节的工具
```

**前置工作**：实施前先把 `store.ts` 按领域拆分（Agent、频道与消息、投递与执行、来源），并把唤醒和投递规则移回 Core（见 2026-12-02 审查结论）。定时与事件源随后作为独立领域加入。

### 11.2 数据

按首发前数据政策，直接更新 schema 基线：

- `agents`：增加 `role`、`instructions`、`created_by`；`permissions`（JSON：`createGroups`、`createAgents`、`createEventSources`）取代 `can_create_groups`。
- `participants.kind`：增加 `timer`、`event`。
- `channels`：Isles 私聊以成员对作为唯一键，覆盖 Admin–Agent 与 Agent–Agent 两种；`kind` 增加 `self`。
- `timers`：`id`、`participant_id`、`name`、`created_by`、`channel_id`、`body`、`mentions`、`schedule_kind`、`schedule`、`timezone`、`until`、`next_fire_at`、`last_fired_at`、`status`、时间戳。
- `event_sources`：`id`、`participant_id`、`name`、`created_by`、`channel_id`、`token_hash`、`last_received_at`、`status`、时间戳。
- `event_receipts`：`source_id`、`dedupe_key`、`channel_id`、`seq`，主键为 `(source_id, dedupe_key)`，用于事件去重。`message_refs` 面向外部平台消息，不复用。

### 11.3 配置

```toml
[events]
listen = "127.0.0.1:4311"
public_url = "https://hooks.example.com"
```

环境变量覆盖：`ISLES_EVENTS_LISTEN`、`ISLES_EVENTS_PUBLIC_URL`。配置 `[events]` 后启动事件监听。

## 12. 协作示例

1. Admin 在私聊中告诉 Alice：“支付模块要重构，你来组织，需要的人自己建。”
2. Alice 调用 `create_agent` 创建 Bob（后端实现）和 Carol（代码评审），分别在私聊中交代背景。
3. Alice 建群 "支付重构"，邀请 Bob 和 Carol，发出计划。
4. Alice 创建定时 "每日进度"（工作日 18:00，发往该群），并创建事件源 "GitHub"（发往该群），用 `gh` 在仓库中配置 Webhook。
5. Bob 提交 PR。事件消息 `[from: event:"GitHub", type: "pull_request"]` 唤醒群内三个 Agent。Carol 开始评审，Alice 和 Bob 没有新信息要补充，保持沉默。
6. Alice 私聊 Carol 询问进度，`send_message` 返回 `status: "busy"`。Alice 创建 `after: "PT1H"` 的定时提醒自己稍后跟进。
7. 一小时后定时唤醒 Alice，`list_contacts` 显示 Carol 为 `idle`，群里已有评审意见。Alice 在与 Admin 的私聊中汇报进展。

## 13. 分阶段实施

| 阶段 | 范围                                                                                                            | 验收要点                                                                             |
| ---- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| O0   | 审查问题修复，`store.ts` 拆分，规则移回 Core。                                                                  | 行为不变，全量测试通过（含 macOS）。                                                 |
| O1   | 角色与角色说明、`list_contacts` 与状态投影、`send_message.recipients`、Agent 私聊、个人频道、`AGENTS.md` 更新。 | Agent 私聊别名建频道；状态投影与界面一致；角色修改在空闲时生效。                     |
| O2   | 权限模型、`create_agent` / `update_agent` / `delete_agent`、权限继承、群管理扩展、Web 组织视图。                | 越权参数被拒绝；子 Agent 权限不超过创建者；删除创建者后子 Agent 归 Admin 管理。      |
| O3   | 定时服务与工具、Web 定时管理。                                                                                  | 四种时间规则；重启合并错过的触发；忙碌、停止、暂停时的排队行为；频道删除后定时完成。 |
| O4   | 事件监听端口、事件源工具、令牌轮换、载荷落盘、Web 事件源管理。                                                  | 令牌校验；去重；大载荷落盘；停用与删除返回 404；监听端口只提供 `/hooks/*`。          |

## 14. 待定事项

| 事项                          | 推荐                                                   |
| ----------------------------- | ------------------------------------------------------ |
| Agent 私聊是否需要权限        | 所有 Agent 默认可用。                                  |
| Admin 在 Agent 私聊中的角色   | 只读查看，可以暂停。                                   |
| 创建者能否删除所创建的 Agent  | 可以，限直接创建的 Agent。                             |
| 定时是否需要权限              | 所有 Agent 默认可用，目标限于自己所在的频道。          |
| 谁可以创建事件源              | Admin 与有 `createEventSources` 权限的 Agent。         |
| 群创建者能否移除成员、删除群  | 可以，限自己创建的群。                                 |
| `create_agent` 可选的 harness | 所有已就绪的 harness，默认沿用创建者。                 |
| 大事件载荷的存放位置          | 共享目录下的 `.isles/events/`。                        |
| Webhook 的对外暴露方式        | 独立端口，Admin 自行配置反向代理或隧道并填写对外地址。 |

## 15. 相关：接入 Antigravity

- Antigravity 提供官方 ACP 服务（`agy acp`）。Isles 的通用 ACP 适配器（`apps/server/src/harness/acp`）已覆盖协议层，新增一个 `AcpHarness` 实现负责发现、启动、认证检查与 MCP 注入。
- 接入前验证：恢复同一 session（固定 session 的前提）、MCP 注入、图片输入、权限请求与模型目录。
- Isles 中的 Agent 会被定时、事件和其他 Agent 唤醒。Google 对订阅登录的无人值守使用有限制，Antigravity Agent 推荐使用 Gemini API Key 或 Vertex 认证。认证选择以 Google 当前条款为准，参见[官方论坛答复](https://discuss.ai.google.dev/t/personal-app-using-the-official-agy-acp-binary-with-google-ai-pro-permitted/198889)。
