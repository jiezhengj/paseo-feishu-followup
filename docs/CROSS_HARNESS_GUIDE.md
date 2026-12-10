# 这份文档解决什么问题

`paseo-feishu-followup` 的骨架并不依赖 Paseo 专有能力：一个只读的 `lark-cli` 封装、两个按需轮询的引擎、一份本地 JSON 状态、一个唤醒目标会话的出口。换到 Claude Code、Codex、Pi、OpenClaw 时，需要替换的只有入口、工具注入方式和会话唤醒方式。

本文按「先理解数据流，再替换适配层」的顺序，给出可直接照着复刻的规格。所有文件名、函数名、字段名都以当前实现为准，方便对照源码。

# 总体架构

```
Agent 会话
  │  工具调用 watch/close/list/inbox
  ▼
Paseo 插件进程
  ├─ service.ts          编排：设置、lark 客户端、两个引擎、RPC
  ├─ followup-engine.ts  定向跟进轮询、唤醒、超时
  ├─ inbox-engine.ts     私聊与 @我 收集、去重、可选自动分诊
  ├─ lark-client.ts      execFile 调用 lark-cli，只读
  ├─ store.ts            原子持久化 JSON
  └─ agent-waker.ts      HTTP/SDK 优先，CLI 兜底
        │
        ▼
   目标 Paseo 会话
```

关键设计约束：

1. 轮询只在「功能开启且确实有活」时存在。跟进为 0 或者收件箱关闭时不排定时器，避免空转。
2. 读写分离。引擎只读飞书，写只发生在本机状态文件和目标会话提示词。
3. 幂等。用消息 id 集合去重，重复扫描不会重复唤醒或重复入箱。
4. 唤醒失败不吞消息。唤醒抛错时不标记已见，下一轮会重试。

# 数据模型

`shared/types.ts` 里的 `StoredState` 是唯一持久化结构：

```ts
interface StoredState {
  version: 1;
  followups: FeishuFollowup[];
  inboxItems: InboxItem[];
  seenMessageIds: string[];
  cursors: Record<string, number>;
  mutedChats: MutedChat[];
  groupBindings: GroupBinding[];
  meta: { myOpenId: string; myName: string; updatedAt: number };
}
```

`FeishuFollowup` 里真正承载逻辑的字段：

| 字段 | 用途 |
| --- | --- |
| `chatId` / `threadId` | 定位检查范围，话题跟进只匹配同一 `threadId` |
| `baselineMessageIds` | 创建跟进时已存在的消息，永不当作新回复 |
| `seenMessageIds` | 已经唤醒并报告过的回复 |
| `targetAgentId` | 唤醒目标 |
| `lastReplyAt` | 最后一次回复时间，超时判断的基准 |
| `status` | `active` / `timed_out` / `closed` |
| `timeoutNotifiedAt` | 非空表示已经提醒过，不再重复 |

`InboxItem` 用 `messageId` 作为主键，`priority` 分三级：`high`（私聊）、`medium`（群里 @我）、`low`（群里未 @我）。`status` 为 `new` / `done` / `ignored`。`isMention` 只在群里命中 @ 时为真，普通群消息称为群动态。`triagedAt` 与 `dispatchedAgentId` 记录自动或手动派发的结果。

`MutedChat` 记录 `chatId`、`chatName`、`mutedAt` 与 `expiresAt`，`null` 表示永久静默。

`GroupBinding` 把飞书群和 Paseo 会话长期绑定：

| 字段 | 用途 |
| --- | --- |
| `chatId` / `chatName` | 绑定的群，`chatId` 是唯一键 |
| `targetAgentId` | 触发器唤醒的 Paseo 会话 |
| `enabled` | 停用后完全不再触发，但保留配置 |
| `triggerOnMention` | 群里 @我 时是否唤醒，默认 `true` |
| `triggerOnAllMessages` | 群里未 @我 的消息是否也落收件箱并唤醒，默认 `false` |
| `replyMode` | `draft_only`（默认，只拟草稿）或 `agent_can_reply`（授权 Agent 直接回复） |
| `lastTriggeredAt` / `triggerCount` | 最近一次触发时间与累计触发次数，用于界面展示 |

# lark-cli 契约

所有调用都走参数数组，不经过 shell。基础参数顺序固定：

```
[--profile <name>]  --as user  <命令> [参数...]  --format json
```

`--profile` 只在配置值非空时出现。空字符串是默认值，表示交给 `lark-cli` 使用本机默认 profile。这一点在移植时必须保留，否则会把开发者的个人配置写死进插件。

用到的四类命令：

| 命令 | 输入 | 输出要点 |
| --- | --- | --- |
| `whoami --json` | 无 | `onBehalfOf.userName`、`onBehalfOf.openId`、`tokenStatus` |
| `im +chat-messages-list` | `--chat-id` 或 `--user-id`，`--start`/`--end`，`--order`，`--page-size` 不超过 50 | `data.messages[]`，话题根消息带 `thread_replies[]` |
| `im +messages-search` | 可选 `--query`，`--chat-type p2p/group`，`--is-at-me`，`--start`/`--end`，`--exclude-sender-type bot` | `data.messages[]`，含 `chat_type`、`chat_name`、`chat_partner` |
| `im +messages-read-status` | `--message-ids` 逗号分隔，单次最多 50 | `data.items[].is_read` |

解析规则：

- 响应外层是 `{ ok, identity, data }`。`ok === false` 时读 `error.message` 抛错，否则取 `data`。
- 输出可能混有非 JSON 行。先整体 `JSON.parse`，失败再截取第一个 `{` 到最后一个 `}` 重试。
- `thread_replies` 要递归展开成一维消息列表。跟进只关心同一会话的新消息，展开后才能命中话题内的回复。
- 时间参数是带时区偏移的 ISO 8601，例如 `2026-01-01T09:00:00+08:00`。不要传裸时间戳。
- 已读状态接口可能因为权限缺失而失败。实现必须捕获并返回 `null`，调用方跳过即可。

# 轮询与去重

## 定向跟进

`pollOnce()` 的顺序：

1. 读设置和状态。`followupEnabled === false` 或活跃跟进为 0 时直接返回。
2. 若启用免打扰且勾选了暂停跟进，处于时段内直接返回。
3. 确保拿到自己的 open_id。缓存为空时调用一次 `whoami` 并写回状态。
4. 先处理超时：`now - (lastReplyAt ?? createdAt) >= timeoutHours` 且未提醒过且仍 active 时，唤醒一次并把状态改为 `timed_out`。
5. 按 `chatId` 分组，每组拉一次最近 50 条消息，每个跟进用 `selectNewReplies` 过滤。
6. 有新回复：先唤醒，成功后才把消息 id 追加到 `seenMessageIds` 并更新 `replyCount` 与 `lastReplyAt`。
7. 每轮最多检查 10 个会话，避免一次扫太多。
8. 写入新回复之后再看两类生命周期熔断，二者都只对 `active` 生效，并且只提醒一次：`isFollowupIdle` 判断 `lastReplyAt` 距今是否超过 `followupIdleCloseHours`，`isFollowupOverReplyLimit` 判断 `replyCount` 是否达到 `followupMaxReplies`。触发时先唤醒一次收尾提醒，成功后再把状态改为 `closed` 并写入 `closedAt`。
9. 唤醒成功才增加 `replyCount`。轮次上限统计的是唤醒次数，不是消息条数，同一条消息不会被重复计数。
10. 关闭只改状态：`reopenFollowup` 把 `closed` 或 `timed_out` 改回 `active`，清空 `timeoutNotifiedAt`、`closedAt`，把 `replyCount` 归零，并把 `seenMessageIds` 并入 `baselineMessageIds`，避免恢复后立刻被旧回复再次唤醒。

`selectNewReplies` 的过滤条件必须同时满足：未删除、id 非空、不在 `baselineMessageIds ∪ seenMessageIds`、发送者不是自己、话题跟进的 `threadId` 一致。

## 收件箱

`pollOnce()` 的顺序：

1. 收件箱关闭或在免打扰时段内直接返回。
2. 先算轮询计划 `resolveInboxPollPlan({ now, lastPollAt, settings, isStartup })`，得到模式、三类消息的开关注、起点与需要推进的游标。启动时缺口超过 `max(间隔 × 2, 300 秒)` 才算离线回捞；回捞关闭则返回 `skip`，只把游标推到 `now`，不发任何请求；回捞开启则起点取 `max(lastPollAt - 60 秒, now - catchupMaxHours × 3600 秒)`，三类开关改用 `catchup*` 字段。
3. 正常在线轮询的窗口：游标存在则从 `cursor - 10 分钟` 开始，否则从 `now - 2 小时` 开始，且不早于 `now - 7 天`。
4. 按开关分别搜索 `chatType: "p2p"`、`chatType: "group", isAtMe: true`，以及需要时的 `chatType: "group"`（不带 `isAtMe`）取普通群动态，单次 50 条。@我 的结果标记 `mentionedMe: true`，普通群结果标记 `mentionedMe: false`。
5. 过滤：自己的消息、已在本地的消息 id、被活跃跟进消费过的 id（`baselineMessageIds ∪ seenMessageIds`）、机器人消息（可关闭）。普通群消息还要过白名单：`inboxGroupAllowlist` 解析成 token 列表后，只保留 `chatId` 完全匹配或 `chatName`（忽略大小写）包含任一 token 的条目，列表为空表示不限制。
6. 同一轮内按 id 去重，并且优先保留更高优先级：同一条消息既出现在 @我 又出现在普通群结果里时，保留 `medium` 的那份，绝不降级成 `low`，也不产生两条。
7. 自动分诊开启且配置了目标时，只把本轮新增的高优条目拼成一段提示词，唤醒指定会话；没有会话则按待办梳理设置新建。`low` 条目永远不触发自动分诊。成功后给这些条目打 `triagedAt`。
8. 收件箱页的分组计数与侧边栏红点分开：`counts.newInbox` 是全部待处理数，`counts.newBadgeInbox` 只统计 `high` 与 `medium`，侧边栏使用后者，避免普通群动态把红点变成噪音。
9. 手动梳理接口接受可选的 `agentId`、`workspaceId`、`profileId`、`provider`、`model`，逐项覆盖设置里的目标，UI 在未配置时用它完成当场选择；测试连接接口同样接受可选的 `larkCliPath` 与 `larkProfile`，便于保存前验证。
10. 静默：`mutedChats` 里每项包含 `chatId`、`chatName`、`mutedAt` 与 `expiresAt`，`null` 表示永久。每轮先调用 `pruneMutedChats` 清掉已过期项并写回，再把剩余 `chatId` 传给候选过滤，命中的会话整轮跳过。静默与「关闭跟进」是两件事，关闭跟进绝不写入 `mutedChats`。
11. 派发后继续跟进：`dispatch-inbox-to-agent` 与 `dispatch-inbox-to-new-agent` 接受可选 `alsoFollowup`，默认 `false` 保持兼容，界面弹窗默认勾选后传 `true`。为涉及的去重 `chatId`（群消息附带 `threadId`）建立指向目标会话的跟进，基线就是本次派发的消息 id。同一 `chatId + threadId` 已存在活跃跟进时，相同目标只更新名称，不同目标先把旧记录标为 `closed` 并保留，再新建。
12. 待办梳理与消息派发是两条独立路径：`run-ai-triage` 只决定由谁整理这批消息，`dispatch-inbox-to-agent` 与 `dispatch-inbox-to-new-agent` 仍然只使用调用方传入的会话或工作区。移植时不要复用同一个可变的「当前目标」变量。

13. 群长期绑定：每轮先算出 `bindingPullChatIds(bindings, mutedChatIds)`，只包含 `enabled && triggerOnAllMessages` 且未静默的群。对这些群逐个调用 `listChatMessages({ chatId, pageSize: 20, order: "desc", startTime, endTime })` 直接补拉，不受全局群动态开关与白名单限制。拿到的新条目和普通候选一起落盘，然后对每条新条目用 `bindingShouldTrigger` 判断：群消息按 `isMention` 选择 `triggerOnMention` 或 `triggerOnAllMessages`，只有命中的绑定才唤醒 `targetAgentId`。唤醒成功后写 `dispatchedAt` 与 `dispatchedAgentId`，更新绑定的 `lastTriggeredAt` 与 `triggerCount`，并把该消息 id 从本轮自动分诊的候选里剔除，避免一次消息被两条路径处理。解绑、停用或静默都只影响后续触发，已落盘条目保留。

两个引擎都允许 `pollOnce()` 被手动调用，界面上的「刷新」和测试都依赖这一点。定时器用 `setTimeout` 递归调度，并调用 `.unref()`，避免阻塞进程退出。

# 生命周期与静默的边界

- 超时、空闲结单、轮次上限互不替代：超时针对从未回复的跟进，空闲结单针对回复后长期安静，轮次上限针对仍在持续回复但已处理很多轮的对话。三者都只提醒一次。
- 结单提醒本身也走唤醒出口，失败时保持 `active`，下一轮再试，避免状态和实际通知不一致。
- 恢复跟进不重建记录，保留原 `id` 与历史，只重置计数与结束标记。
- 静默是收件箱侧的过滤器，不阻止已存在的跟进继续唤醒；两者不要共用一个状态字段。
- 所有时间比较使用注入的 `now()`，测试里可以自由推进时钟。

# 群绑定的边界

- 绑定是群级别的，不区分话题。同一个群只允许一个绑定，`upsert` 以 `chatId` 去重。
- 绑定触发不产生跟进记录：它是一次性的唤醒，收件箱条目本身就是留痕。需要持续等待回复时仍由 Agent 自己登记定向跟进。
- 允许直接回复只改变提示词里的授权措辞，发送动作由被唤醒的 Agent 通过 `lark-cli` 完成，插件本身没有发送路径。
- 绑定群的消息仍经过同一套过滤：自己发的、已见、已被活跃跟进消费、机器人、静默都会拦下。
- 自动分诊与绑定触发互斥：绑定已经处理的消息不再进入分诊提示词。

# 唤醒适配层

`agent-waker.ts` 暴露三个能力：

```ts
createAgentWaker({ getPaseo, log })          // (agentId, text) => Promise<unknown>
createAgentInWorkspace(api, {
  workspaceId, provider?, model?, modeId?, thinkingOptionId?, systemPrompt?, prompt, title?,
})
createAgentInDirectory(api, {
  cwd, provider?, model?, modeId?, thinkingOptionId?, systemPrompt?, prompt, title?,
})
```

可选的 `model`、`modeId`、`thinkingOptionId`、`systemPrompt` 会按需透传给 `agents.create` 的 `config`，字段分别对应 `AgentSessionConfig` 同名键。没有传的字段不会写进 `config`，避免覆盖 provider 的默认值。

优先走 SDK：`api.agents.ref(agentId).send(text, { activeTurnBehavior: "queue" })`。目标会话正忙时排队而不是打断。失败再退回 CLI：

```
paseo send <agentId> --prompt <text> --behavior queue --no-wait --json
```

新建会话时先询问可用 provider，取第一个 `available === true` 的，避免把 provider 写死。

父级路由在 `target-routing.ts`，优先级从高到低：

1. 工具入参 `targetAgentId`。
2. `wakeParent === false` 时用调用方自己。
3. Agent 标签 `paseo.parent-agent-id`。
4. 上下文里的 `parentAgentId`。
5. 最后退回调用方，并附一句说明。

待办梳理另外读取本机配置：`api.config.get().config.agentProfiles` 提供模板的 `provider`、`model`、`modeId`、`thinkingOptionId`、`systemPrompt`，`api.providers.snapshot().entries` 提供可选提供方与模型列表。`list-triage-options` 把两者归一化后返回给界面，任一接口缺失或结构不认识时只返回空数组与一条警告，不抛出错误。解析模板时按 `profileId` 精确匹配，再回落到显式 `provider` 与 `model`，最后才用设置里的值。

子 Agent 调工具时通常没有显式指定目标，走第 3 或第 4 条，提醒会回到父级主控会话，而不是留在子 Agent 里。

# 持久化

`store.ts` 的 `FeishuStore` 有三个要点：

- 路径：`PASEO_HOME` 或 `~/.paseo`，再拼 `plugin-data/paseo-feishu-followup/state.json`。
- 原子写：先写 `<file>.<pid>.<timestamp>.tmp`，`rename` 替换，权限 `0600`。
- 串行化：所有 `update()` 排进同一条 Promise 链，读改写不会互相覆盖。跟进轮询和收件箱轮询并发时这一点是必需的。

加载时用 `coerceState` 做一次宽松校验：未知字段丢弃、类型错误回退默认值、坏 JSON 当作空状态。这样升级或手改文件不会让插件起不来。

# 移植到其他 Harness

Paseo 提供四类入口：屏幕、侧边栏、Agent 工具注入、RPC 与订阅。其他 Harness 没有同名概念，按下表替换。

| Paseo 能力 | Claude Code | Codex | Pi | OpenClaw |
| --- | --- | --- | --- | --- |
| Agent 工具注入 | MCP server 暴露 4 个工具 | MCP server 或工具配置 | 扩展注册工具 | 技能 + 工具注册 |
| 会话唤醒 | `claude -p --resume <session>` 或 Agent SDK | `codex exec` 续接会话 | 扩展 API 发消息 | 目标通道消息或 webhook |
| 屏幕与收件箱 | 终端命令、TUI 或本地网页 | 命令输出 | TUI 组件 | 消息卡片或网页 |
| 设置存储 | 项目或用户配置文件 | `config.toml` | 扩展配置 | 技能配置 |
| 定时轮询 | 常驻进程或系统定时器 | 常驻进程 | 扩展定时器 | 常驻进程或定时任务 |

## 第一步：搬运纯逻辑

以下文件不含 Paseo 依赖，可直接复制：

- `server/lark-client.ts`
- `server/quiet-hours.ts`
- `server/store.ts`
- `server/target-routing.ts`
- `shared/types.ts`
- `shared/settings.ts` 的 schema 与 `clampInteger`
- 两个引擎里的纯函数：`selectNewReplies`、`isFollowupTimedOut`、`selectInboxCandidates`、`toInboxItem`、`buildReplyWakeText`、`buildTimeoutWakeText`、`buildTriagePrompt`

`shared/contracts.ts` 和 `shared/settings.ts` 里的 `defineSettings` 是 Paseo 专用，移植时换成目标 Harness 的配置定义，字段与默认值保持不变。

## 第二步：替换设置来源

`FollowupEngineDeps.getSettings` 与 `InboxEngineDeps.getSettings` 都是异步函数。只要在目标 Harness 里实现「读配置并补默认值」，引擎不需要改。

注意三个默认值不要改：

- `larkProfile` 为空字符串，表示不传 `--profile`。
- `larkCliPath` 为 `lark-cli`，依赖 PATH。
- `inboxAutoTriageEnabled` 为 `false`，默认不消耗模型额度。

## 第三步：替换唤醒出口

实现一个函数即可：

```ts
type Wake = (agentId: string, text: string) => Promise<unknown>;
```

Claude Code 可以用 Agent SDK 恢复会话；Codex 可以用 `codex exec` 加会话参数；Pi 用扩展 API；OpenClaw 发到绑定通道。要求只有两点：失败要抛错，让引擎保留消息等待重试；成功要能接受纯文本。

## 第四步：暴露工具

四个工具的参数与返回要一致，否则提示词和界面文案会对不上：

| 工具 | 入参 |
| --- | --- |
| `watch_feishu_followup` | `chatId` 必填，`label`、`threadId`、`targetAgentId`、`wakeParent` 可选 |
| `close_feishu_followup` | `id` 或 `chatId` 二选一 |
| `list_feishu_followups` | `includeClosed`、`targetAgentId` 可选 |
| `list_feishu_inbox` | `status` 默认 `new`，`limit` 默认 20 |

返回统一是 `{ text, structuredContent, isError? }`。`structuredContent` 与 `text` 内容一致，方便界面和模型各取所需。

在 Claude Code 与 Codex 里，最省事的做法是写一个 MCP server，把 service 的四个方法直接映射成工具；系统提示词追加同样三句话即可：可以创建跟进、不要替用户在飞书里回复、处理完记得关闭跟进。

## 第五步：替换界面

Paseo 的界面用 React Native 原语。移植到终端 Harness 时可以退化成命令：

- `feishu inbox` 列出 `new` 条目。
- `feishu followups` 列出活跃跟进。
- `feishu close <id>` 关闭跟进。
- `feishu dispatch <messageId> --agent <id>` 派发。

如果目标 Harness 支持本地网页，直接复用 `shared/contracts.ts` 的状态形状，把 `PublicState` 渲染成列表即可，不需要复制 React Native 代码。

## 第六步：定时与生命周期

两个引擎都是「`start()` 后排一次定时器，回调里 `pollOnce()` 再 `sync()` 重新排」。移植时保留这个结构，只替换定时器实现。必须满足：

- 关闭功能或没有活跃跟进时不排定时器。
- 定时器 `unref`，不阻止进程退出。
- `stop()` 清理定时器，并把 `stopped` 置真，防止回调重排。

# 常见坑

## Node 直接运行 TypeScript

测试用 `node --test 'test/*.test.ts'`，Node 的类型剥离模式不支持构造器参数属性：

```ts
// 会报 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX
constructor(private readonly deps: Deps) {}
```

改成显式字段赋值。`enum`、`namespace` 同理，用常量对象和联合类型代替。当前实现已经按这个约束写好，复制时不要改回去。

## 不要把 profile 写死

空 profile 必须完全不产生 `--profile` 参数，而不是传空字符串。测试里有一条断言专门检查参数数组，移植后建议保留。

## 不要用 shell 拼命令

聊天名、搜索词、profile 都可能包含空格和引号。始终用 `execFile` 加参数数组。任何 `exec` 加字符串拼接都会带来注入风险。

## 时间窗口的重叠与去重

收件箱每次从 `cursor - 10 分钟` 开始，会有重复消息。去重靠消息 id，不靠时间。不要把重叠去掉，否则慢消息会漏。

## 超时提醒只发一次

空闲结单与轮次上限遵循同一条规则：先唤醒，成功后再写结束状态。不要先写状态再唤醒，否则一次失败就会让跟进永久静默。

判定超时前先看 `timeoutNotifiedAt`。提醒成功后同时改状态为 `timed_out`，这样下一轮不会再进入跟进列表。

## 唤醒成功才标记

不要在唤醒前写入 `seenMessageIds`。唤醒失败如果已经标记，消息就永久丢了。

## 免打扰的边界

`isQuietHours` 对同日时段用 `>= start && < end`，跨午夜用 `>= start || < end`，起止相同视为不启用。测试覆盖了这两种情况与非法输入，移植后请保留。

# 验证清单

移植完成后按顺序跑：

1. `tsc --noEmit` 无错误。
2. 单元测试全部通过，至少覆盖 `quiet-hours`、`target-routing`、`lark-client` 参数构造、`store` 并发写、两个引擎的唤醒与去重。
3. `node scripts/smoke-lark.ts --profile <name>` 能读到身份和最近消息，且不产生任何写操作。
4. 关闭跟进功能后确认没有定时器、没有 `lark-cli` 调用。
5. 断网或 token 失效时，引擎只记录错误并继续排队，不崩溃、不丢状态。
6. 手动改坏 `state.json` 后重启，插件能回到空状态而不是启动失败。
