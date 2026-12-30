一个面向 [Paseo](https://github.com/getpaseo/paseo) 的开源插件：让 Agent 跟踪飞书 / Lark 里的定向回复并在原会话自动唤醒，同时把私聊与群里 @我 的消息汇总到 Paseo 侧边栏收件箱。

插件只调用官方 `lark-cli` 的只读命令，固定使用用户身份，不注册机器人，也不代发任何飞书消息。只有在你显式允许的群里，被唤醒的 Agent 才可能按你的授权通过 `lark-cli` 回复。

# 功能

- 定向跟进：Agent 用工具登记一个群聊、私聊或话题，有新回复时自动唤醒目标会话，支持超时提醒、空闲自动结单与轮次上限。
- 跟进生命周期：同一会话同一时间只有一条活跃跟进，可以关闭、恢复或转交给另一个会话，历史记录不会丢。
- 被动收件箱：按间隔收集私聊与群 @我 消息，可选收集普通群动态，区分三级优先级，可标记已办、忽略、派给已有会话或新建会话。
- 拉群即收：把飞书应用机器人拉进群，该群的 `@我` 与（开启后）普通群消息就以 0 API 额度经机器人事件长连接直接进收件箱，**不需要逐个群绑定**；群绑定只用于额外固定唤醒某个特定 Paseo 会话。
- 派发即跟进：派发收件箱消息时默认勾选「同时持续跟进该对话后续回复」，一次操作完成派发与登记。
- 发消息后自动跟进：Agent 用官方 `lark-cli` 发出飞书消息后，插件自动为该会话挂载跟进，私聊跟进整个会话，话题群只跟进对应话题。
- 静默对话：对噪音群选择 24 小时或永久静默，静默期不影响跟进与历史记录。
- 工作区与会话标识：左侧工作区行显示「飞书」微标，会话输入框上方显示「飞书跟进」胶囊，数量和警告色随实时状态更新。
- 群长期绑定：把一个飞书群绑定到一个 Paseo 会话，`@我` 或群内新消息可自动唤醒该会话，默认只拟草稿，也可以显式允许直接回复。绑定不是收消息的前提：不绑定也会进收件箱，绑定只负责多一个自动唤醒动作。
- 离线回捞：关闭 Paseo 或休眠后重新打开，按设置的时间上限补回错过的消息。
- 可控开销：没有进行中的跟进时不排定时器、不发请求；收件箱可整体关闭。
- 免打扰：支持同一天和跨午夜的时段，可选择同时暂停跟进检查。
- 全中文原生界面：收件箱、跟进列表、设置页都使用 React Native 原语，跟随 Paseo 主题与紧凑布局。
- 监听可视化：左侧工作区列表显示「飞书 N」/「群绑 N」原生微标，会话输入框上方显示「飞书跟进」原生胶囊，点开即可查看并结束跟进或解绑，不用打开插件页面。

# 跟进生命周期与静默

- 唤醒提示词会带上当前跟进目标，并提示 Agent 在目标达成或对话自然收尾后调用 `close_feishu_followup`。
- 空闲自动结单默认关闭。开启后，已收到回复且静默超过设定时长，插件提醒原会话一次并标记 `closed`。
- 轮次上限默认开启。累计唤醒达到上限后提醒一次并标记 `closed`，可在面板点「恢复跟进」继续。
- 同一个 `chatId + threadId` 只保留一条活跃跟进。目标相同时更新名称，目标不同时旧记录标为 `closed` 并保留，新记录指向新会话。
- 「结束本次跟进」不会静默对话；静默是独立能力，支持 24 小时或永久，并按会话生效。

# 群长期绑定

- 绑定入口有两处：群消息卡片上的「绑定会话」，以及设置页的「群长期绑定」分组。
- 每个群只能绑定一个 Paseo 会话，绑定后长期有效，直到停用或解绑。
- 触发开关彼此独立：`@我 时自动唤醒` 默认开启，`未 @我 也进收件箱并唤醒` 默认关闭。后者开启后，即使全局的群动态开关关闭，插件也会单独拉取该群的新消息。
- 回复模式默认「仅拟草稿」，唤醒提示词要求 Agent 先给草稿等用户确认；选择「允许直接回复」后，提示词才会授权 Agent 通过 `lark-cli` 直接回复并汇报。
- 绑定群的消息仍会完整进入收件箱，被唤醒的条目在「已处理」里带有投递会话，可追溯。
- 命中绑定后不会再触发全局自动分诊；静默或解绑会立即停止该群的自动唤醒。

# 安装

```bash
# 1. 安装官方 CLI 并完成用户登录
npm install -g @larksuite/lark-cli
lark-cli auth login --as user

# 2. 安装插件（把路径换成本仓库目录）
paseo plugin add /path/to/paseo-feishu-followup

# 3. 让 Paseo 加载插件
paseo reload
```

安装后在 Paseo 的插件设置中找到「飞书跟进与收件箱」，点击「测试连接」确认 `whoami` 返回的用户名与 open_id。

# 配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `larkCliPath` | `lark-cli` | `lark-cli` 可执行文件路径 |
| `larkProfile` | 空 | 空表示不传 `--profile`，使用本机默认配置 |
| `followupEnabled` | `true` | 是否启用定向跟进 |
| `followupFilterBots` | `false` | 是否过滤机器人或应用账号发出的跟进回复消息 |
| `followupPollIntervalSeconds` | `60` | 跟进检查间隔，15 到 3600 秒 |
| `followupTimeoutEnabled` | `true` | 是否在长时间无回复时提醒一次 |
| `followupTimeoutHours` | `72` | 超时时长，1 到 720 小时 |
| `followupIdleCloseEnabled` | `false` | 收到过回复后长时间静默是否自动结单 |
| `followupIdleCloseHours` | `24` | 空闲结单时长，1 到 720 小时 |
| `followupMaxRepliesEnabled` | `true` | 唤醒轮次达到上限是否自动结单 |
| `followupMaxReplies` | `10` | 唤醒轮次上限，1 到 200 |
| `inboxEnabled` | `true` | 是否启用收件箱 |
| `inboxPollIntervalSeconds` | `180` | 收件箱检查间隔，30 到 3600 秒 |
| `inboxIncludeP2p` | `true` | 是否收集私聊 |
| `inboxIncludeMentions` | `true` | 是否收集群里 @我 |
| `inboxIncludeGroupMessages` | `false` | 是否收集群里未 @我 的消息，记为低优群动态 |
| `inboxGroupAllowlist` | `""` | 群消息白名单，群名关键词或 chat_id，逗号或换行分隔，留空表示不限制 |
| `inboxFilterBots` | `false` | 是否过滤机器人消息 |
| `inboxRetentionDays` | `7` | 收件箱保留天数，1 到 90 天 |
| `catchupOnStartupEnabled` | `true` | 启动时是否回捞离线期间的消息 |
| `catchupMaxHours` | `24` | 回捞时间上限，1 到 168 小时 |
| `catchupIncludeP2p` | `true` | 回捞是否包含私聊 |
| `catchupIncludeMentions` | `true` | 回捞是否包含群里 @我 |
| `catchupIncludeGroupMessages` | `false` | 回捞是否包含群动态 |
| `inboxAutoTriageEnabled` | `false` | 是否对新高优消息自动分诊 |
| `inboxAutoTriageTargetAgentId` | 空 | 自动分诊投递到的已有会话；手动梳理未配置时会弹出选择器 |
| `inboxAutoTriageWorkspaceId` | 空 | 没有指定会话时，在该工作区新建会话 |
| `triageProfileId` | 空 | 待办梳理使用的 Paseo 智能体模板 ID，优先于提供方与模型 |
| `triageProvider` | 空 | 待办梳理使用的提供方，未选模板时生效 |
| `triageModel` | 空 | 待办梳理使用的模型 ID，配合提供方生效 |
| `quietHoursEnabled` | `false` | 是否启用免打扰 |
| `quietHoursStart` | `22:00` | 免打扰开始时间，HH:mm |
| `quietHoursEnd` | `09:00` | 免打扰结束时间，HH:mm |
| `quietHoursPauseFollowup` | `false` | 免打扰期间是否同时暂停跟进 |

待办梳理的模板与模型只影响「把收件箱整理成待办」这一步，和之后把消息派给哪个项目会话没有关系。设置页可以从本机 Paseo 读取智能体模板与可用模型并点选，也可以手动填写 ID；留空表示由 Paseo 自动选择。

所有设置都保存在 Paseo 的插件设置里，可随时在设置页修改。

# 使用

在任意 Agent 会话里直接说：

- 「帮我盯着这个飞书群，有新回复就告诉我」
- 「看看飞书收件箱里有什么需要处理的」
- 「把这条私聊派给负责交付的会话」

Agent 会调用插件注入的四个工具：

| 工具 | 作用 |
| --- | --- |
| `watch_feishu_followup` | 登记一个会话或话题的跟进，可指定目标会话 |
| `close_feishu_followup` | 关闭一条跟进 |
| `list_feishu_followups` | 列出进行中或历史跟进 |
| `list_feishu_inbox` | 查看收件箱条目 |

左侧工作区的「飞书」微标和输入框上方的「飞书跟进」胶囊会实时反映当前监听数量，点击胶囊可以直接结束跟进或解除群绑定，不必先打开插件页面。

也可以打开侧边栏的「飞书跟进」页面手动操作：刷新、筛选、标为已办或忽略、派给已有会话、新建会话、绑定群、跳转原会话、结束跟进。

# 监听标识

- 工作区微标统计该工作区下的活跃跟进与已启用群绑定。只有群绑定时显示「群绑 N」，两者都有时按总数显示「飞书 N」。数量为 0 时完全不渲染。
- 会话胶囊只统计归属当前会话的活跃跟进与群绑定，点击打开轻量弹窗，可查看跟进目标、回复次数、飞书链接与群的触发策略，并直接结束跟进或解除绑定。
- 有超时未处理的跟进或连接异常时，工作区微标显示警告色；其余情况使用成功色。

# 权限与隐私

- 只使用 `lark-cli` 的用户态只读命令：`whoami`、`im +chat-messages-list`、`im +messages-search`、`im +messages-read-status`。
- 插件自身不发送、回复、撤回或删除飞书消息。被唤醒的 Agent 只有在群绑定选择「允许直接回复」时，才会按该授权调用 `lark-cli` 回复。
- 不读取通讯录、日历、文档或云盘。
- 跟进、收件箱条目、游标和已见消息 id 保存在本机 `Paseo 数据目录/plugin-data/paseo-feishu-followup/state.json`，文件权限为 `0600`。
- 插件日志只包含会话 id 和错误原因，不记录完整消息正文。
- 唤醒会话时，回复摘要会进入对应的 Paseo 会话，受该会话的模型与日志策略约束。

# 开发

```bash
npm install
npm run check      # tsc --noEmit + node --test
npm run smoke      # 只读冒烟，可加 -- --profile <name>
```

目录结构：

```
paseo-plugin.json      插件清单
index.server.ts        Server 入口：设置、RPC、订阅、Agent 工具注入
index.client.tsx       Client 入口：屏幕、侧边栏项、设置页
client/                React Native 界面与格式化函数
server/                lark-cli 封装、跟进引擎、收件箱引擎、持久化
shared/                设置 schema、数据契约、类型
test/                  单元测试
scripts/               只读冒烟脚本
docs/                  跨 Harness 移植文档
```

跨 Harness 移植说明见 [`docs/CROSS_HARNESS_GUIDE.md`](docs/CROSS_HARNESS_GUIDE.md)。

# English

`paseo-feishu-followup` is an open source Paseo plugin that watches Feishu / Lark conversations through the official `lark-cli`, wakes the originating Paseo agent when a tracked conversation gets a reply, and keeps a configurable inbox for direct messages and group mentions. It only reads messages with a user identity, keeps the plugin itself from sending anything on your behalf, and stores all state locally under the Paseo plugin data directory. An optional group binding can wake a Paseo agent for a long lived Feishu group, with a draft only default and an explicit opt in before the agent may reply through `lark-cli`.

# License

MIT
