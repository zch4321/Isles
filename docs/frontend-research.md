# 多 Agent 协作界面调研

2026 年 12 月 29 日 · [前端交互需求](frontend-requirements.md)

## 哪些做法值得采用

| 产品               | 使用规模的公开证据                                                                                                                       | 用户实际能做什么                                                                                                                                                 | Isles 的取舍                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Google Antigravity | [Alphabet 2026 年第二季度财报](https://blog.google/company-news/inside-google/message-ceo/alphabet-earnings-q2-2026/)披露周活超过 240 万 | [Swarm](https://antigravity.google/docs/swarm/) 有共享消息板、成员状态、按提及次数加权的关系图和回放。用户可转到指定成员对话，处理等待中的授权。                 | 保留稳定的创建层级。私聊、群内发言、成员声明的等待分别显示，点开连线看原话。 |
| OpenAI Codex       | [官方披露](https://openai.com/index/codex-for-every-role-tool-workflow/)每周有超过 500 万人使用 Codex                                    | [桌面应用](https://openai.com/index/introducing-the-codex-app/)按项目组织并行会话，自动化在后台执行，结果进入待查看列表。                                        | 首页先给人看需要决定的事和重要消息，执行细节按需展开。                       |
| GitHub Copilot     | [微软 2026 财年报告](https://www.microsoft.com/investor/reports/ar26/index.html)披露 5000 万用户，未按周活统计                           | [Agents 面板](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents)跨仓库查看进度、日志，追加指令或停止会话。 | 从一条消息或一个问题直达当次执行，区分中断本次和停止成员。                   |
| Cursor             | [NVIDIA 案例](https://cursor.com/blog/nvidia)披露这家企业每天有超过 3 万名开发者使用 Cursor                                              | [Agents 窗口](https://cursor.com/changelog/3-0)支持并行运行，[分屏](https://cursor.com/changelog/3-1)方便对照不同 Agent 的输出。                                 | 同一个问题分别进入已有私聊，保留每位成员的原始回答和单独追问入口。           |

公开规模反映整个产品或具名客户的使用情况。以上资料没有披露各自关系图、分屏或多 Agent 功能的独立活跃人数，统计口径也各有差异。

## 两个更接近组织协作的参照

- [Claude Code 的 Agent View](https://code.claude.com/docs/en/agent-view) 将需要输入的会话集中展示。[Agent Teams](https://code.claude.com/docs/en/agent-teams) 允许队员直接发消息、共用任务清单，目前文档将其标为实验性。Isles 采用前者的集中提醒，成员通过对话自行决定分工。
- [Paperclip 的组织结构](https://github.com/paperclipai/paperclip-docs/blob/main/docs/guides/org/org-structure.md)表示角色和汇报关系。Isles 允许用户同时创建多个根成员，同一个成员也可以在多个群里工作。图上把创建、实际发言和明确等待分开，才能解释跨团队协作。

这两项作为交互参照。未找到和前述周活数据可直接比较的功能使用人数。

## 试用时值得观察

1. 离开一段时间后，打开首页能否立刻知道谁需要回答、哪条进展值得看。
2. 研发在等另一条分支的设计稿时，能否从图上找到等待的原话，同时看清两人的创建关系。
3. 做决定前分别问两位成员，能否对照原始回复、追问其中一位，再回到原问题作答。
