# fish-adapter — QQ ⇄ 大模型 桥

当前架构（**秒回巡逻链路**，2026-11-21 起为唯一活跃链路）：

```
QQ群/私聊 ⇄ NapCat(OneBot v11 WS:3001) ⇄ 本适配器 ⇄ 大模型（缺省零工具唤醒），传输层二选一：
        直连   所选供应商的 OpenAI 兼容接口（config.glmDirect.enabled=true，2026-12-12 起）
        缺省   ZCode app-server 子进程（回退链路）
```

```
入站  NapCat WS → 白名单(fail-closed) → 去重 → 名字分级(@必回/句中名想接就接)
      → 引用解析 → 图片下载(attachments/ + 图片池) → 攒批(普通 5s / @ 1.5s)
      → inbox 留档（只存档，消息不进信箱）

唤醒  攒批到期 flush → buildPrompt(persona + 规则 + 长期记忆/行话/名册 + 便签 + 表情索引 + 消息段)
      → FIFO 闸门(本地拦截不花钱：静默时段/日限/私聊限额)
      → 传输层二选一（config.glmDirect.enabled，启动时定死，见下「唤醒链路直连」）：
          直连  wake/direct.mjs → POST 所选供应商的 chat/completions（流式；缺省请求不带 tools——只有
                 整批都是主人发的、且开了联网搜索的轮次带一个 web_search，见下「联网搜索」）
          回退  spawn 常驻 ZCode app-server 子进程, session/send + DENY_ALL 零工具
      → 收回复与 usage → 小时级探针（直连=健康探针，失败只告警；回退=工具面自检+熔断兜底）

出站  [SILENT] → 禁词 → 出站审计(整条丢弃 fail-closed) → 表情硬闸+同图冷却(600s)
      → 限额(检查即预占额度) → 引用概率化(@不挂/多人批必挂/慢回复必挂/闲聊20%) → 拟真打字分段 → NapCat HTTP:3000 发送
```

老链路（信箱轮询 `.inbox/.outbox ⇄ ZCode 会话`）已退役：outbox 轮询代码保留作回滚路径，
inbox 仅做留档与滚动清理。webhook 链路（POST ZCode `/api/bots/webhook` 入站 + `/zcode`
出站回调）已于 2026-11-28 整条切除——**`patrol.enabled: true` 是主开关；`patrol.cliPath`
（ZCode CLI 的 zcode.cjs 路径）在未启用直连时为必填键，缺了启动即拒绝**（启用直连后唤醒不再经过
ZCode；学习与日记 2026-12-13 起也走直连——这个键只剩经 ZCode 回退链路在用）。

> **启用回滚链路前必读（2026-11-29 审计：前置条件从代码注释搬进文档，启用前逐条核对）**
> 1. **启用方式是解注释，不是开关**：`adapter.mjs` 里 `startOutboxPolling(...)` 一行处于注释
>    状态，恢复它并重启适配器才会启用；信箱时代的任务书快照在 `console/tasks-manual.json`
>    （prompt 已是老版，恢复前先核对与现行任务书的差异）。
> 2. **投递目标信任信箱文件内容**：轮询链路对出站 `chatId` 没有白名单校验（patrol 链路靠
>    入站白名单天然约束，信箱链路没有这层）——启用前先想清楚"谁能往 `.outbox` 写文件"。
> 3. **`.index.json` 索引非原子写入**：`writeFileSync` 直接落盘（bridge.mjs），适配器中途崩溃
>    可能留半成品索引——启用后遇索引解析失败，删掉 `.index.json` 让适配器重建即可。
> 4. **信箱文件可能半成品**：ZCode 侧写文件被中断时 outbox 里会有坏 JSON——轮询侧有三级解析
>    兜底（degraded 处理，不静默丢），但兜底行为是"降级处理"不是"原样恢复"，别指望无损。
> 5. **启用后第一件事**：看 `logs/dropped.jsonl` 与 adapter.log，确认没有静默丢消息；再跑一次
>    迁移自检语义的检查（适配器在跑时**不要**动 fishpond 的日志文件）。

## 文件

| 文件 | 作用 |
|---|---|
| `adapter.mjs` | 主入口：HTTP 服务 + patrol 装配（按 `glmDirect.enabled` 选传输层）+ 健康检查/断流补拉 + 探针 |
| `lib/onebot.mjs` | OneBot v11 WS 客户端（自动重连）+ HTTP action |
| `lib/inbound.mjs` | 入站链路（去重/白名单/管理命令/引用/图片下载） |
| `lib/outbound.mjs` | 出站核心 `processMessage`（审计/限额/拟真打字/表情硬闸） |
| `lib/peer.mjs` / `lib/sticky.mjs` | 攒批窗口（D9 排序/满 30 立即 flush）+ 便签注入 |
| `lib/imgpool.mjs` | 按需复核图片池（图话题轮附带几分钟前的旧图） |
| `wake/direct.mjs` | 直连客户端（所选供应商的 OpenAI 兼容接口，流式；缺省不带 tools，只有主人专属搜索授予的轮次带一个 `web_search`；与下一行同契约） |
| `wake/providers.mjs` | 直连供应商档案（地址 / 思考参数 / 档位 / 模型清单）与搜索供应商档案 `SEARCH_PROVIDERS`（三家、两种协议、密钥归属），适配器与控制台共用一份 |
| `wake/search.mjs` | 主人专属联网搜索：授权判定（按发送者号）/ 查询词审计 / 额度 / 调搜索接口 / 结果裁剪（见「联网搜索」节） |
| `lib/rule-echo.mjs` | 设定回声拦截：回复里原样出现人格设定的要求句 → 打回重写（包在出站调用外面，出站模块不动） |
| `wake/app-server.mjs` | ZCode app-server 客户端（DENY_ALL 零工具黑名单，崩溃退避重启；回退链路） |
| `wake/safe.mjs` | 唤醒闸门（FIFO/静默时段/日限）+ wake.jsonl 留痕 |
| `wake/prompt.mjs` | 唤醒 prompt 组装（persona 占位符现填） |
| `lib/bridge.mjs` | 文件桥（inbox 留档 + 退役的 outbox 轮询回滚路径） |
| `lib/util.mjs` / `lib/rotate.mjs` / `lib/ops-log.mjs` | 日志/审计/轮转/运维流水 |
| `config.json` | 全部配置（**含 token，绝不能放进 fishpond**；example 见 config.example.json） |

## 部署要点

1. **NapCat**：小号登录 → OneBot v11 开 WS `127.0.0.1:3001` + HTTP `127.0.0.1:3000`，设 accessToken
2. **填 config.json**（照 `config.example.json`）：`onebot.accessToken/selfId`、`allow.groups/private`
   （fail-closed，空=全拒）、`ownerQQ`、`botName`、`patrol.enabled: true`；再加 `glmDirect` 段并启用直连
   （见下节）。`patrol.cliPath`（ZCode 安装目录 `resources/glm/zcode.cjs` 的绝对路径）在**未启用直连时必填，
   缺了拒绝启动**；启用直连后适配器与控制台的任务都不再需要它——这个键只剩经 ZCode 回退链路在用
3. **启动**：上线脚本 `../napcat/fish-online.ps1`（全家桶：NapCat + watchdog + 适配器 + 控制台），
   或单跑 `node adapter.mjs`；重启用 `node restart-adapter.mjs`
4. **自检**：`curl http://127.0.0.1:3200/health` → `ok`；`/stats` 里 `patrol.transport` 是实际在用的
   传输层（`direct` / `app-server`——判断直连是否生效看它，别看配置文件）；boot 后首轮探针的结论在 `adapter.log`

## 唤醒链路直连（`glmDirect`，2026-12-12）

**为什么**：经 ZCode 时每次唤醒前都被拼一套 agent harness——自检探针实测 1581 token，一个月后 2898
（+83%，不随我们的代码变），占每次输入（约 7500）的四成；唤醒是零工具纯文本，这套头纯属白付。更重的是
可用性：半个月里 ZCode 升级四次让她全群闭嘴或断链（新增工具漏禁→自检熔断、自检把幻觉名当真工具、
升级后子进程启动即崩）。直连后这条链路上没有工具面、没有子进程、没有协议可漂移。

**范围**：唤醒直连之后，学习与日记 2026-12-13 起也改直连（`console/learn-direct.mjs` / `console/diary-direct.mjs`，
与唤醒共用 glmDirect 段的密钥与模型，请求体按同一份供应商档案拼：DeepSeek 带流式用量参数，自定义端点只发
最稳的基本字段、JSON 输出靠解析层兜底）——控制台读好素材、一次请求（不带任何工具）、校验合并后自己落盘，
游标由代码推进；直连没启用时任务仍走 ZCode 会话的旧路径当回退。真实验证范围：智谱全通过；DeepSeek 与
自定义没实测过（无密钥），见 [../docs/学习与日记直连计划.md](../docs/学习与日记直连计划.md)。

**供应商**（2026-12-12 起不止智谱一家）：预置**智谱**、**DeepSeek**，另有一个**自定义（OpenAI 兼容）**入口。
每家长什么样——接口地址、思考参数怎么传、认哪些档位、模型清单、收哪些图片格式——写在
`wake/providers.mjs` 的档案里，适配器按档案拼请求，控制台按档案渲染配置页、落盘前实测，两边读同一份。
范围是 OpenAI 兼容的 `chat/completions`（Bearer 认证、SSE 流式）；协议不同的供应商不在此列，要另写客户端。
要加一家：先读那家的接口文档，往档案里加一项（只写文档上有依据的事实，出处写注释），再补
`test-direct.mjs` 的请求形态用例，最后在控制台填密钥点预览实测一遍。

**启用**：两种方式，都要重启适配器才切换（开关在启动时定死）。

- **控制台**：配置页「脑子（模型）」卡片——「唤醒链路」选「直连」，「直连供应商」选一家，「直连密钥」里填这家的
  APIKey，「聊天模型」选模型和档位 → 预览 → 应用 → 点「现在重启适配器」。选直连时「聊天模型」写的就是直连用的
  模型和档位；选经 ZCode 时写的是回退链路用的。「唤醒链路」右侧标着适配器**当前实际**在跑的链路，与所选不一致时
  （改完没重启）卡片顶部有红字
- **手改**：`config.json` 加一段（示例见 `config.example.json`），重启适配器：

```json
"glmDirect": { "enabled": true, "provider": "zhipu",
               "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
               "apiKey": "<这家的APIKey>", "model": "GLM-5.3-Flash", "reasoningEffort": "low" }
```

- `enabled` 缺省/false = 经 ZCode（原链路原样保留，回退就改回这一档再重启）
- `provider` 缺省 = `zhipu`（老配置不用改）；预置另有 `deepseek`、`kimi`（Kimi 开放平台·按量）、`kimi-code`（Kimi Code 订阅套餐）；写了清单里没有的按自定义处理——不猜是哪一家
- `baseUrl` 配置里写了就用配置的（走中转、换端点），没写才用档案里的默认地址。控制台切供应商时会把地址一起写成
  新档案的默认；手改配置换了 `provider` 记得连地址看一眼——适配器启动时地址与档案默认不一致会记一条告警
- `apiKey` 只存在部署区的 config.json，不进仓库；控制台读到的永远是掩码。启动时空值/占位符一律拒绝启动，报错只报字段名。
  **只有一把**：换供应商必须连密钥一起换（见下面「换一家供应商」）
- `reasoningEffort` 按供应商档案校验：智谱、DeepSeek、Kimi（两条线）只认 `low` / `high` / `max`，别的值拒绝启动；自定义端点
  不传档位（各家写法不同，传错有的直接拒绝），存什么都不影响
- 出站的密钥值闸按字段名自动覆盖 `glmDirect.apiKey`；控制台的配置读取接口对它打码
- 控制台能改 `enabled`、`provider`、`baseUrl`、`apiKey`、`model`、`reasoningEffort`。地址有规则：必须 https
  （只有本机地址可以 http）、不带账号密码与查询参数
- 应用之前控制台过三道关，不过就拒绝、文件不动：
  1. "改完之后适配器还能不能启动"：切到直连要有密钥、地址、模型，切回经 ZCode 要有 `patrol.cliPath`
  2. **换了供应商必须连密钥一起换**：配置里只有一把密钥，是上一家的——不许拿它去请求新供应商。没带新密钥就
     换供应商的，在发出任何请求之前拒绝
  3. **实测**：改了直连的供应商 / 地址 / 密钥 / 模型 / 档位 / 开关，就拿应用后的配置真调一次接口（和唤醒同一种
     请求，一句几个 token 的短话）。应用后走直连的，实测不过就拒绝——填错的密钥、选了不可用的模型当场被拦，不会
     等到重启后她不说话；应用后仍经 ZCode 的（只是先把密钥备好）只警告不拦。不触直连字段的预览不发请求
- 模型下拉：每家档案里有一份维护的清单（带价格档与说明，出处见 `providers.mjs` 注释）；「拉取模型列表」会向接口
  要最新的（`GET /models`——DeepSeek 的文档写了；智谱的文档没写，但实测可用，给的是小写模型名）。清单在前、接口
  新给的名字在后。清单外的模型仍能用，存不存得进去由实测说了算

**换一家供应商**（页面上选完供应商、填完这家的密钥，预览通过再应用）：

- **DeepSeek**：`deepseek-flash` 官方说明支持看图，`deepseek-v4-pro` 仅文本。这家**默认开思考、默认档位 high**，
  所以请求里显式带 `thinking` 与 `reasoning_effort`（取你在页面选的档位）；流式时带 `stream_options.include_usage`
  要用量（否则控制台的 token 统计归零）。价格以官网为准，高于 Flash 档
- **Kimi 有两条线、两套密钥，不通用**（2026-12-24 加入，依据官方文档；还没用真实密钥跑过）：
  - **Kimi Code（订阅套餐）**（`kimi-code`）：地址 `https://api.kimi.com/coding/v1`（OpenAI 兼容）。模型名不带 `kimi-` 前缀：`k3.2-flash`（推荐日常：新套餐 Plus / 老套餐 Andante 及以上可用）、`k3.1-pro`、`k3.1-pro-highspeed`（注意会员门槛，买错会被服务端拒、保存前实测会拦）。`k3` 官方标注即将下线，未列；`k3.2-flash` 在开放平台还没上线，两家模型不能互填。密钥在 [Kimi Code 控制台](https://www.kimi.com/code/console) 领取。
  - **Kimi 开放平台·按量**（`kimi`）：地址 `https://api.moonshot.cn/v1`，模型 `kimi-k3.1-pro` / `kimi-k3`，密钥在 `platform.kimi.com` 领取、按量计费。
  - 两家共同的请求形态：**不传 `thinking`**（K3 系列不支持 / 关思考被拒），思考强度用顶层 `reasoning_effort`（只认 `low` / `high` / `max`，官方默认 `high`/`max`，这里默认显式用 `low` 求快省）；流式带 `stream_options.include_usage: true`；不收 medium / xhigh（虽然 K3.2 Flash 在开放平台的参数参考里列了 medium / xhigh，为与订阅线一致且实测把关，这里先只开放三档）。K3 原生支持看图，也支持 `response_format: json_object`（学习与日记任务要用）。
  - **搜索与订阅不在一起**：Kimi Code 订阅套餐没有对外开放的搜索接口（它的联网搜索只内置于自家 CLI），所以订阅档案不带搜索子档案——对话用订阅时，「搜索走哪家」选「跟随」会如实提示没有搜索接口，需要另选一家（DeepSeek / 智谱，或下面这个 Kimi 开放平台搜索）。
  - 切换这两家时一样受「换供应商必须连密钥一起换」与「保存前直连实测」保护；切换供应商后要点重启适配器才换唤醒链路（日记、学习下次运行即按新配置走，两者在 Kimi 上尚未真机验证，切过去先各点一次确认）。
- **自定义（OpenAI 兼容）**：接口地址和模型名都要自己填（没有默认值）；请求只带 OpenAI 标准里最稳的
  `model` / `stream` / `messages`，思考与档位跟随对方服务端默认。对接"拒绝陌生参数"的严格端点没问题。
  不需要密钥的本地端点暂不支持（适配器要求密钥必填）
- **真机验证到哪一步**：DeepSeek 档的保存前实测已经在页面上对真实接口点过（2026-12-12，通过）——一句短话的请求
  被接受并回了正文，说明地址、鉴权、`thinking` / `reasoning_effort` / `stream_options` 这几个参数对方都认。
- **换供应商是为将来可能换模型准备的备选，现在不用**：生产跑的是智谱档，也没有在 DeepSeek 上跑真实唤醒的
  打算。所以下面这些没试过，而且不是待办：拿 DeepSeek 跑真实群聊唤醒（长 prompt、带图、她的语气会不会变）；
  自定义档的全部真实接口（按 OpenAI 兼容的通用形态实现，只用假端点测过）。哪天真要换到这两档，填好密钥先在
  页面点预览，切过去后头几天盯 `wake.jsonl` 的错误与耗时

**实现取舍**（`wake/direct.mjs`，改动前先读）：

- 第一版**只去头**：prompt 原样作为一条 user 消息（有图时 content 为数组：图片块在前、文字块在后），
  不拆 system/user、不动 `buildPrompt`。拆分与"条件行后置"留到观察期之后
- 请求不带 `tools`；请求体按供应商档案拼——智谱 / DeepSeek 带 `thinking` 与 `reasoning_effort`（取配置值），
  DeepSeek 另带 `stream_options.include_usage`；自定义只发 `model` / `stream` / `messages`。档案里没有的字段不发
- usage 显式映射成 ZCode 口径的五个键（`inputTokens` 等）——`wake.jsonl` 与控制台只认这五个键。DeepSeek 的
  缓存命中字段名不同（`prompt_cache_hit_tokens`），映射里两个名字都认
- **不重试**：与回退链路一致，超时/失败的批次由 `safe` 层丢弃、按群熔断兜底；超时抛 `wake-timeout`
- `finish_reason` 非 `stop`：有正文照发并记 WARN；没有正文按失败处理。没有结束帧就断开也按失败
- 图片读本地文件转 data URL；只内联档案里列出的格式（智谱 jpg/jpeg/png；DeepSeek 另收 gif/webp——但只有
  `deepseek-flash` 看图），不在名单里的与超过 4MB 的先跳过并记 WARN——**这一轮她看不到这些图**（prompt 里的
  `[图片: …]` 标记仍在，带图轮的表现要盯）
- 返回值与回退链路的客户端同形（另带 `model` 与 `provider`），`safe.mjs` / 试聊台 / 打回重写零改动

**探针**（替代工具面自检）：启动后与每小时一次，发一句短 prompt，断言 200、回的模型名与配置的对得上（忽略大小写、
按包含比——各家回的写法不统一）、usage 为正。**失败只告警不闭嘴**（这里没有"漏禁"的安全语义）；连续 2 次不过，
控制台巡逻灯转黄。结果在 `/stats.patrol.direct` 与 `state/task-usage.jsonl`（kind 仍为 `selfcheck`）。

**验证是否真生效**（四者一致才算，自洽 ≠ 生效）：

1. `/stats` 的 `patrol.transport` 是 `direct`
2. `/stats` 的 `patrol.provider` 是所选供应商（`zhipu` / `deepseek` / `kimi` / `kimi-code` / `custom`）
3. 探针的输入 token 是几十（对照回退链路的 2898）
4. `wake.jsonl` 里 `inputTokens` 均值比直连前**下降约 2900**（绝对值会随 prompt 变，看下降量）

**排查**：

| 现象 | 看哪里 |
|---|---|
| 她不说话，控制台巡逻灯黄、写着"直连异常" | `/stats.patrol.direct.lastError`；多半是 key 失效、欠费、限流（日志里 `直连探针失败`） |
| 她不说话，巡逻灯正常 | `wake.jsonl` 的 `result`：`error` 的 `direct-http-4xx/5xx` 是上游拒绝，`direct-truncated`/`direct-empty` 是流异常；`timeout` 是超时 |
| 带图轮她答非所问 | `adapter.log` 搜 `跳过` 与 `finish_reason`；选了不看图的模型（如 `deepseek-v4-pro`）所有图都看不到 |
| 改了开关没变化 | 开关在启动时定死——重启适配器；控制台配置页「唤醒链路」右侧标着适配器当前实际在用的链路，与所选不一致时卡片顶部有红字。换了供应商也是同理（红字会写出两边各是哪家） |
| 配置页预览被拦："换了直连供应商" | 换供应商必须连密钥一起换——配置里只有一把密钥，是上一家的，控制台不会把它发给新供应商。在「直连密钥」里填这家的再预览 |
| 配置页预览被拦："直连实测没通过" | 改了直连的供应商 / 地址 / 密钥 / 模型 / 档位 / 开关后，控制台会真调一次接口。提示里带原因：401 密钥无效、模型不存在、429 限流或欠费、超时是接口地址不通。配置文件没动，改对再预览 |
| 「拉取模型列表」失败 | 这家不提供 `/models`、密钥不对或地址连不上（提示里会说）。不是错误状态——下拉里维护的清单照常能用，自定义端点手填模型名 |
| 主人让她搜，她没搜 | `/stats.patrol.search`：`enabled` 与 `usable` 是不是都为 `true`（`usable=false` 时 `reason` 写了差在哪，多半是改完没重启适配器）。再看 `wake.jsonl` 对应行：没有 `searchGranted` = 这一批里夹着别人的话（严格口径不授予）；有 `searchGranted` 没有 `search` = 工具给了，她自己判断不用搜 |
| 搜了但她说没查到 | `wake-trace.jsonl` 那一行的 `searchMeta`：`reason` 是 `query-…` = 查询词被审计拦下（后缀是规则名），`limit-daily` = 当日额度用完，`error` = 搜索接口出错（`/stats.patrol.search.lastError` 有细节；`category` 是 `account` / `auth` 的会同时进入暂停） |
| 她说搜索"余额不足"，之后不搜了 | 智谱的搜索是单独计费的产品，不在这把密钥现用的资源包里（对话照常）。充值或开通后**重启适配器**立即恢复；不重启的话 30 分钟后自动再试一次。暂停期间 `/stats.patrol.search.paused` 为 `true`，`pauseReason` 写明到几点 |
| 回复末尾冒出一句设定里的要求 | 设定回声拦截应当已经拦下（`audit.log` 搜 `rule-echo`，`adapter.log` 搜「打回（rule-echo）」）。漏网的说明她改写了措辞——原文比对认不出改写过的句子，这是这道闸的边界 |
| 启动日志有一条"地址与档案默认不一致" | `glmDirect.baseUrl` 与所选供应商档案的默认地址不同。走中转是有意为之就没事；不是的话检查是不是换 `provider` 时忘了改地址 |
| 想回退 | 控制台配置页把「唤醒链路」切到「经 ZCode」→ 应用 → 重启适配器；或手改 `glmDirect.enabled` 为 `false` 后重启。`/stats` 的 `transport` 回到 `app-server` |

**观察期基线**（切直连前 7 天，137 次）：说话率 96%，每次输出约 81 token，耗时中位约 5 秒，零超时零错误。

## 联网搜索（`search`，主人专属，2026-12-19）

她可以上网查，但**只有主人触发的轮次可以**，查什么、查几次由代码把关。为什么不靠提示词：模型分不清"谁在让我搜"，
任何交给它判断的权限都可能被诱导（语义级诱导没有可靠的识别办法）。所以权限与能力都由代码按事实裁剪，
模型只在被授予的范围内行动：

- **授权**（`wake/search.mjs` 的 `isSearchTurn`）：一批消息**每一条**的发送者号都是 `ownerQQ` 才授予——只比 OneBot 事件
  带来的结构化字段 `userId`，不看昵称、不看 prompt（改昵称冒充没用）。私聊主人天然满足；群里主人 @ 她的同批夹着
  群友的话就不给（严格口径，群友没有借势的窗口）。`ownerQQ` 没填一律不授予
- **能力面**：只有授予的轮次，请求体里才带 `tools: [web_search]`（`wake/direct.mjs`）。缺省仍是无工具——不带 `tools`
  的请求体与搜索上线前逐字节相同（`test-direct` D3b、`test-search` S6a 锁着）。模型只能"申请搜某个词"，搜不搜、
  搜什么由她判断；真正发请求的是代码。经 ZCode 的回退链路不授予（它是黑名单制，给不了按轮次的工具）；打回重写那次
  调用也不授予（草稿里的信息够改写）
- **查询词审计**（`auditQuery`）：发出前过一遍，命中即不搜，只记规则名与指纹（`audit.log`，不落原文）——5 位以上
  连续号码（QQ 号 / 群号 / 手机号；紧凑日期 `20261219` 同样被拦，它与 8 位 QQ 号分不开，宁可让她换一种写法）、网址、
  内网地址、配置里的密钥值、禁词，以及与出站审计同一套形态规则（盘符路径 / UNC / `file://` / 凭据形态）。
  被拦的不占额度
- **结果裁剪**：只留标题 / 摘要 / 站点 / 日期，**链接与图标丢掉**——她看不到地址，回答里无从贴链接；摘要里的【】换成「」，
  冒充不了边界标记。只要摘要不要正文（智谱 `content_size: medium`、DeepSeek `need_content: false`）；**代码不抓任何
  网页**，搜索结果里的地址永远不会被访问（没有 SSRF 面）
- **额度**：每日（缺省 20 次）+ 每轮（缺省 1 次）。计数在 `state/search-counters.json`，原子写，文件损坏按已满额处理
  （与 `wake-counters.json` 同款 fail-closed）。模型一次申请多次时只执行上限内的，其余各回一条"没执行"（供应商会校验
  工具消息的配对）
- **账户被拒不是抖动**（2026-12-19 第一次真用就撞上：智谱回 429"余额不足或无可用资源包"——对话能跑是因为走的
  资源包，搜索是单独计费的）：余额不足 / 未开通 / 密钥无权限这类失败**不扣额度**，并**暂停搜索 30 分钟**，期间适配器
  按普通轮次处理（不带搜索规则与工具，省掉白走的两段请求）；到期再试一次，仍被拒就再暂停。喂回她的文字只说类别
  （"余额不足，要充值或开通"），不透传供应商的原始消息——她能直接转述给主人，而不是含糊的"网抽风了"。
  充值 / 开通后重启适配器立即恢复。状态在 `/stats.patrol.search` 的 `paused` 与 `pauseReason`
- **代价**：搜了的那轮多一次模型请求（输入 token 约翻倍），慢几秒；不搜的轮次零额外成本。搜索本身按所选的那一家
  计费（见下「搜索走哪家」），密钥可以是独立的一把，也可以沿用对话的
- **留痕**：`wake.jsonl` 行带 `searchGranted`（这一轮的请求带了工具）与 `search`（真的搜了几次）；查了什么只进
  `wake-trace.jsonl`（`searchMeta`），控制台工作日志展开可看。`/stats.patrol.search` =
  `{ enabled, usable, reason, provider, keySource, today, lastError, lastKind, paused, blockedUntil, pauseReason }`

**搜索走哪家**（2026-12-19 晚，搜索与对话分家；`wake/providers.mjs` 的 `SEARCH_PROVIDERS`）：`search.provider` 选一家，
`search.apiKey` 是搜索专用的密钥——两家各自配置，互不牵连（起因：智谱的搜索要账户另有余额，对话走的资源包不覆盖）。
地址都写死官方域名、不跟 `glmDirect.baseUrl` 走（那个可能是中转站，搜索请求与密钥不必发往它）。不用对话里内置的
联网工具（智谱的 `web_search` 工具 / DeepSeek 的 `deepseek_web_search`）：那些由服务端执行，查了什么、搜了几次这边看不到。

| `search.provider` | 协议 | 引擎（`search.engine`，默认第一个） | 密钥 | 价格（以官网为准） |
|---|---|---|---|---|
| 不填 = 跟随对话供应商 | 同下 | 对话智谱 → 智谱普通接口；对话 DeepSeek → DeepSeek 搜索；自定义端点没有搜索接口 | 对话密钥 | — |
| `zhipu` | REST | `search_std`（0.01 元/次）/ `search_pro`（0.03）/ `search_pro_sogou` / `search_pro_quark` | 智谱 | 按次计费，要账户余额或搜索资源包 |
| `zhipu-mcp` | MCP | `webSearchStd` / `webSearchPro` / `webSearchBaidu` / `webSearchSogou` / `webSearchQuark` / `webSearchGlobal` | 智谱 | 编码套餐自带，每次扣 1.2 积分 |
| `deepseek` | REST | 没有引擎选项 | DeepSeek | 每千次成功请求 5 元 |
| `kimi` | REST | 没有引擎选项（Basic `/v1/tools/search`） | Kimi 开放平台（`api.moonshot.cn`） | 按次计费：HTTP 200 且返回非空结果才计一次，失败或无结果不计费（单价以官网为准） |

Kimi 开放平台搜索（2026-12-24 加，依据官方 `tools-search` 接口页）：POST `/v1/tools/search`，请求体 `text_query` / `limit`（1~20）/ `timeout_seconds: 8`；返回 `search_results[]` 只取 `title` / `snippet` / `site_name` / `date`，链接与正文字段丢掉。密钥走 `keyFrom: ['kimi']`：对话是 `kimi`（开放平台）时搜索跟随可回落对话密钥；对话是 `kimi-code`（订阅）时**不回落**（两家密钥不同体系），必须另填 `search.apiKey` 才能启用，没填只会警告不启用。

**密钥规则**（`resolveSearchProvider`，适配器启动段与控制台保存前是同一个判定）：填了 `search.apiKey` 就用它；没填而这家的
搜索与对话是同一家（`zhipu` / `zhipu-mcp` 配智谱对话，`deepseek` 配 DeepSeek 对话），回落到对话密钥；没填又不同家 →
搜索不启用。新密钥不另设机制，走现成的两道闸：控制台回显打码（`SECRET_PATHS`）；`collectSecretValues` 按键名收集，
查询词里出现它 → 审计拦下，她的回复里出现它 → 出站闸整条丢弃（`test-search` S13 锁着）。日志只说"走哪家、密钥是独立
配的还是沿用对话的"，不带值。换家的保护在控制台：换成密钥归属不同的一家（比如智谱 → DeepSeek）却没带新密钥 → 拒绝保存，
不让上一家的密钥发往新供应商。

**编码套餐的 MCP**（`kind: 'mcp'`）：一次搜索 = `initialize` → `notifications/initialized` → `tools/call` 三个 POST，
共用一个 10 秒超时；每次都重新握手、不缓存会话（握手实测约 0.1 秒，搜索频率低，省掉一套会话过期的处理）。密钥只放
`Authorization` 头，不进地址。六个工具 = 六个引擎，参数各不相同，按工具裁剪：搜狗的条数只认 10 的倍数 → 固定要 10 条；
夸克没有条数参数；摘要长度只给认它的工具传。这个网关的报错形态反常，三种都要认：欠费回 **HTTP 500 + 纯文本**、缺鉴权回
**HTTP 200 + 错误体**、以及通常的 JSON-RPC error / 工具结果 `isError`。结果文本解不出结构化内容时**判为失败、不把原文
喂给模型**（不然里面的链接就绕过了"她看不到地址"），原文留 200 字进 trace 的 `searchMeta[].sample` 供事后照着修解析器。

**未实测、只能上线后确认的**（如实）：编码套餐成功返回的结果格式——2026-12-19 接入时该账户欠费，没看到过一次成功
返回，`parseText` 按二手资料写并做了宽容（JSON 数组，或带 `results` 的对象）；该网关的其它错误形态（只见过缺鉴权与欠费
两种）；DeepSeek 搜索没有用真实密钥调过，以官方文档为准。智谱的两条搜索通道互不相通：普通接口要账户余额或搜索资源包，
编码套餐的额度只管 MCP 这一条（官方 Coding Plan 概览页）。

**配置**（`config.search`，改了要重启适配器；控制台配置页第六张卡「联网搜索」可改开关 / 走哪家 / 密钥 / 引擎 / 额度）：

| 字段 | 缺省 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关 |
| `provider` | 不填 = 跟随对话供应商 | `zhipu` / `zhipu-mcp` / `deepseek` / `kimi`，见上表；写了不认识的值 → 拒绝启动 |
| `apiKey` | 不填 | 搜索专用的密钥（密钥字段：控制台回显掩码；空串 = 清空）。规则见上「密钥规则」 |
| `engine` | 各家的默认 | 按所选的一家校验；没有引擎选项的档案（DeepSeek）不校验、不使用，残留的旧值无害 |
| `maxPerDay` | `20` | 每日搜索上限（1~500） |
| `maxPerWake` | `1` | 每轮上限（1~3） |
| `maxResults` | `5` | 每次取几条（1~10） |
| `maxSnippetChars` | `400` | 每条摘要最多多少字（100~1000） |
| `baseUrl` | 不填 | 一般不用填，走中转才改，对两种协议同样适用。必须 https（本机地址可以 http），适配器启动时校验；不在控制台白名单里 |

**启动判定**：`search.enabled=true` 但环境不满足（非直连链路 / 所选的搜索服务商没有搜索档案——跟随对话而对话是自定义
端点 / 没有可用的密钥 / 没填 `ownerQQ`）→ **警告并禁用**，不拒绝启动（搜索是增量能力，禁用即安全，不该让她整个下线）；
原因在 `/stats.patrol.search.reason` 与启动日志里。取值非法（额度越界、服务商不认识、引擎不在有清单那家的清单里、
`baseUrl` 不合规）→ 拒绝启动，与档位校验同款。

**残余风险（如实）**：查询词是她写的，代码拦得住有形态的东西（号码、密钥、路径），拦不住"把群里某人的昵称加事件写进
查询词"——靠 prompt 层约束 + trace 留痕供事后核对，做不到零。另有两点假端点测不出来：**她用的模型要支持函数调用**；
思考模式下回填 `reasoning_content` 是否被供应商接受（DeepSeek 官方要求必须带）——失败表现是那一轮报错、她那轮不回，
不影响其它轮。

**验证**：`/stats.patrol.search.usable` 为 `true`、`provider` 是所选的那家；主人在私聊问一个需要搜的问题 → `wake.jsonl`
对应行带 `searchGranted: true` 与 `search: 1`；群友 @ 她让搜 → 行里没有 `searchGranted`。换了搜索服务商或搜索密钥时，
控制台预览会真搜一次（固定查询词，结果丢弃；不扣额度、不进留痕、不动暂停状态，花一次搜索的钱）：开关开着而实测不过
就拒绝应用，关着只警告。回退：`search.enabled` 改 `false` 重启适配器，请求体回到无工具形态；或把 `search.provider`
选回"跟随对话供应商"。

**设定回声拦截**（`lib/rule-echo.mjs`，同日加）：上线后第一轮搜索就把人格设定里的一条输出风格要求（"按句分行，短即正义"）
原样写进了回复的最后一行。历史留痕里 443 条回复从没出现过，只出现在工具循环的轮次——"申请搜索 → 拿着结果作答"
这种消息结构她没见过，把一条写给她的要求当成了要说的话。出站审计拦不住（形态上就是一句普通的话），所以另加一道
**质量闸**：代码拿回复和 persona.md 里的要求句（列表项 / 编号项，≥8 字）做原文比对，不看语义、不靠模型；命中就走
现成的打回重写（带原因重写一版），重写版还带就机械剥掉那一行，便签只记实际发出去的文本。审计落 `echo / rule-echo`
的规则名与指纹。用真实人格文件回放 443 条历史回复：零误伤（唯一命中的就是出事那一条）。它包在出站调用外面，
`outbound.mjs` 不动；读不到 persona 时这道闸不生效。

**测试**：`test-search.mjs`（授权判定 / 审计 / 裁剪 / 额度 / 两家请求体 / 工具循环 / prompt / 账户被拒 / 设定回声 /
服务商解析与密钥来源 / 独立密钥 / MCP 的三种报错形态与解析）；`test-adapter.mjs` 的 AD8 起真适配器，用 `fake-napcat.mjs`（一个端口同时当 WS 服务端与 HTTP 端点的假 NapCat）把真消息
送进入口 → 攒批 → 唤醒全链路，断言"哪一轮的请求带工具"——群友的轮次即使供应商回了工具调用，搜索也一次都不发；
另测余额不足后的暂停退化、设定回声的打回重写，以及换一份搜索配置（对话智谱 + 搜索 DeepSeek + 独立密钥、编码套餐 MCP）
再走一遍全链路。假 MCP 端点在 `wake/fake-glm-server.mjs`（SSE 流、会话头、HTTP 200 错误体、HTTP 500 纯文本）。

## 出口质量闸（`replyGuard`，2026-12-22）

她的回复在进出站链之前先过一遍规则表（`wake/reply-guard.mjs`）。与上面「设定回声拦截」那道闸不是一个东西：那个只认
persona 里的要求句原文，这个是一张可换的规则表，管的是她**说话的样子**。判定是纯正则，零 token。首稿、打回重写版、
延迟重试、控制台测试发送四条链路都从同一个包装走，判定口径一致。

- **规则表**：内置 10 条，按严重度分两档。**红**（硬规则，每次都判脏）：自报身份、客套提醒、人设雷点（"辛苦啦""注意休息"
  这类）、烂梗、链接；**黄**（软规则）：端水、总结腔、"不是 A 而是 B"、长句上限（达到 35 字的句子 ≥2 句）、群管家腔
  （@所有人、"我来总结"）。软规则在**改稿稿**里降为提醒——不然改一遍仍脏、会转不完。词表是拿 451 条历史回复试跑定的：
  朋友项目（dsh-become-human，MIT）的出厂表在我们的回复上 96% 判脏，换成现在这张是 0.2%。破折号没有入表——试跑里她的
  破折号是中二戏腔和引出转述，不是要拦的东西
- **换整张表**：`fish-adapter/reply-rules.json` 写 `{ "rules": [...] }`，校验通过即**整表覆盖**内置默认，保存后下一轮生效；
  文件不存在或校验不过，用内置默认（校验没过会记一行 WARN）。规则的表达能力（关键词 / 词表 / 通配符、位置、频率、排除词）
  见模块头部注释与 `validateRule`
- **入站占位回声**（同模块，2026-12-22 泄漏事故补丁）：入站把 `[图片: 下载失败]` 这类占位写进 prompt，她顺着吐槽时会模仿
  这个格式，字面漏进群里。出站前机械剥掉 `[图片: …]` / `[语音: …]`（入站专用标记，她的输出里出现就是回声）；`[表情: …]`
  是出站发图的正规通道，不剥

**配置**（`config.replyGuard`，**都是适配器现读的：改完即时生效，不用重启适配器**——与其它字段的"重启后生效"不同；
控制台配置页第七张卡「出口质量闸」可改全部三项）：

| 字段 | 缺省 | 说明 |
|---|---|---|
| `enabled` | 开 | 判定留痕的总开关。关了既不留痕也不改稿 |
| `rewrite.enabled` | **关** | 旁路改稿。启用前先看观察期留痕里的命中与误伤，由主人拍板 |
| `rewrite.maxAttempts` | `2` | 每条回复最多改几遍（1~3） |
| （写死） | `50` | 每日改稿请求上限，防误伤风暴。计数在 `state/reply-guard-day.json` |

**旁路改稿**：回复判脏且开关开着 → 另发一次改稿请求，不占唤醒额度、不进会话历史。请求按 `glmDirect` 那一组发（与唤醒
同一套供应商 / 密钥 / 模型；所以那一组没填时改稿会失败并原样发出），非流式纯文本、60 秒超时；提示词锁定人设（冷淡底色、
吐槽习惯、自称），只许换说法与事实不变，不许加语气词、温情客套、总结收尾，命中的规则逐条告诉它。**行数硬约束**：换行就是
出站的一条消息段，改稿的换行数不许超过首稿行数（也不许超过 `maxSegments`），总字数不超首稿——2026-12-24 首跑教训：提示词
写「按句分行」把 3 行首稿拆成 5 行，第 5 行被出站 `maxSegments` 静默截掉。提示词写明上限之外，`fitLineBudget` 机械兜底：
超出的尾行并回最后一行，内容一字不丢；出站侧对超段数截断也会打 `truncated-segments` 日志并计入 `truncated`。改后重判，改干净就停，
最多 `maxAttempts` 遍，改不动就发**当前稿**（首稿或上一遍）——fail-open，她不会因为改稿而沉默；改稿出错、超时、返回空
同理。改稿用的模型不经过控制台的直连实测，换供应商 / 密钥时那一关测的是唤醒，不是改稿

**留痕**：`logs/reply-guard.jsonl`。每条回复一行判定：`dirty`、`sentences`、`hits[{ id, tag, sev, n, ex }]`（命中的规则、
严重度、次数、例句）。改稿的每一遍另起一行 `phase: "rewrite"`：`attempt`、`before`（只在第一遍记，即首稿）、`after`（这一遍
的改稿版）、`dirty`（改完还脏不脏）、`hits`、`usage`、`ms`；失败是 `rewrite-error`，当日次数已满是 `rewrite-skip`。看改稿
改得对不对、有没有改过头，对着 `before` / `after` 看。`/stats.replyGuard` = `{ enabled, rewrite: { enabled, maxAttempts,
maxPerDay }, todayRewrites }`，控制台卡片顶部显示的就是它——适配器没带这段代码时没有这个字段，卡片会写"还没重启加载这次
更新的代码"

**未实测、只能上线后确认的**（如实）：改稿的**口吻**只用假端点验证过流程（请求形态、循环上限、fail-open），没有用真模型
跑过；真实效果要等开关打开后看留痕里的 `before` / `after`，尤其要看它会不会改过头——把有味道的句子改平了

**测试**：`test-reply-guard.mjs`（切句 / 各规则 / 频率 / 软硬语义 / 占位豁免 / 校验 / 规则文件覆盖 / 留痕 / 开关 / 入站占位
回声 / 改稿全流程 / 运行态）；控制台的保存规则在 `console/test-config-mask.mjs` 阶段 J（白名单、即时生效的提示、不发实测、
只写改的那一项）。引擎的切句 / 编译 / 求值语义改写自 dsh-become-human（MIT），模块头部有来源说明

## 开发与测试纪律（环境坑清单）

> 本包的运行形态是"**仓库副本开发，部署区运行**"——两份目录，纪律如下。这些是实战踩出来的坑，
> 不看直接动手大概率会撞。

1. **双目录纪律**：`zcode-fishtank/`（仓库）只做开发与 git；真实运行的是工作区下的
   `fish-adapter/`、`console/`、`fishpond/`（部署区）。改代码的固定流程：
   **仓库副本改 → `cp` 绝对路径同步部署区 → 重启 → 验证 → commit**。
   ① cp 一律用绝对路径（相对路径在 PowerShell 下会被吃掉一层）；② 严禁直接改部署区
   （下次同步会被仓库副本覆盖丢失）。
2. **全套测试必须在部署区跑**：`test-wake.mjs` / `test-adapter.mjs` 在仓库副本会因
   spawn 环境差异（cliPath/mock 路径解析）失败——不是代码问题，是测试对运行目录的假设。
   验证以 `部署区/fish-adapter` 下 `node test-*.mjs` 全绿为准。
3. **测试隔离**：测试经 `test-setup.mjs` 把 `FISH_ADAPTER_ROOT` 指向一次性临时目录；
   测试端口专用 3296 / 3297 / 3298 / 3299（避开生产 3200/3201 与 NapCat 3000/3001）。假端点与假 NapCat 用随机端口。
4. **Windows/PowerShell 坑**（写 .ps1 或 inline 时）：
   - 无 BOM UTF-8 文件按 ANSI 读——`.ps1` 里的中文注释会炸字符串终止符，**脚本一律纯 ASCII**
   - 复杂脚本写成 `.ps1` 文件执行，不要 inline（bash `$_`/反引号会被两层壳吃掉）
   - 中文路径的 `Start-Process` 乱码——用 `node -e` spawn 代替
5. **Git Bash 坑**：`/tmp` 是 MSYS 路径，node 读到的是 `D:\tmp`——临时文件放工作区或走管道；
   `cmd | tail` 后 `$?` 是 tail 的退出码，要真实退出码就分开跑。
6. **火绒会静默杀 `fs.cpSync`**（2026-11-29 install 探针实锤）：装了火绒（HipsDaemon）的机器上，
   原生批量复制（CopyFileW 链）触发行为拦截——进程被 TerminateProcess，**无弹窗、无杀软日志、
   连 `process.on('exit')` 都不触发**，`node --check` 与读文件一切正常，极难排查。JS 层逐文件
   `readFileSync+writeFileSync` 完全存活——**安装器（install/）一律走 copyTree，禁用 cpSync**。
   同族坑：`spawnSync('tar', ...)` 命中的是 Git 的 GNU tar（不支持 zip，`-f C:\...` 的盘符会被当
   远程主机）——解 zip 用 `System32\tar.exe` 全路径，`-f` 传纯文件名（cwd 切到 zip 目录）。
7. **readline/promises 的 EOF 坑**：输入流关闭（管道喂答案）时 interface 立即 close，
   第二个 `question()` 永远挂起（unsettled top-level await）。install/shared.mjs 的问答层
   对非 TTY 输入一次性读入按行排队，不碰 readline——新写交互脚本照抄这个模式。
8. **热读缓存**：config/persona/名册等热文件全部**按内容**缓存（readCached：原始字符串比对，
   不看时间戳）——改完文件即刻生效无需重启。前两版用 mtime 做键都踩过坑（毫秒版同毫秒撞车；
   "纳秒版"读的 mtimeNs 在不带 bigint 时是 undefined，"修改时间变了吗"实际在比 undefined）——
   现方案与时间戳无关，测试里同文件反复覆写不用考虑时机。

## 备份与恢复（2026-11-28）

**人工节奏快照**（2026-11-28 裁决：无自动任务计划；`backup.mjs --uninstall` 已移除注册，想恢复自动随时 `--install`）到 `工作区/fishpond-backup/backup-YYYY-MM-DD/`，保留 14 份；控制台运维页可手动「立即备份」。

- **备份内容**（白名单式，`--list` 可自查）：`fishpond/memory/**`（记忆/行话/名册/游标/队列/全部 .bak）、`persona.md`、`diary/**`、`emojis/**`、`.learner-prompt.md`/`.diary-prompt.md`、`fishpond/logs/**`（`logs/chat/<日>.jsonl` 按日切片的聊天史——2026-11-29 切片版，主文件 chat.jsonl 已冻结退役 / speak.jsonl 冷却+统计源）、`fishpond/state/**`（便签）、`fish-adapter/logs/` 留痕本体（wake.jsonl/audit.log/sessions.jsonl/diary-deleted.jsonl/chat-test.jsonl）+ 每份快照带 `manifest.json`（文件清单/字节数）
- **明确不备**：`config.json` 与 `fish-adapter/backups/`（含 NapCat token 与各厂商 key——密钥不落第二处，盘坏后重配 token 约 5 分钟）；attachments/.inbox/.outbox（短缓存）；adapter.log/wake-trace.jsonl（可丢大日志）；`fish-adapter/state/archive/`（切片化迁移的保底原件——聊天史由备份内的切片覆盖，原件仅作回滚用）
- **忘记防线**：控制台运维页状态行显示"距上次备份 N 天"（≥3 天警示色）——人工模式的唯一安全网是看到它；`备份.cmd` 双击兜底。
- **恢复（灾难手册）**：
  1. 重装 ZCode/NapCat/适配器（仓库克隆 + config.example.json 重填 token）
  2. 从快照按原相对路径覆盖回：`fishpond/**` → `fishpond/`，`fish-adapter/logs/**` → `fish-adapter/logs/`
  3. ⚠️ **`.learner-cursor` 必须与 `logs/chat/` 日切片成对恢复**（2026-11-29 切片版口径：游标是
     JSON `{"date":"YYYY-MM-DD","line":N}`——date=切片日期，line=该切片内已学行数；`.diary-cursor`
     已退役，日记每天重读当天切片，无需游标）——单恢复一边会漂移：游标指向不存在/过老的日期=积压
     数字虚高（守卫历史闸会拦重读，学习不卡但账对不上）；游标超前=漏学一段。核对方法：游标 date
     对应的切片文件存在、line ≤ 该切片实际行数
- **局限（诚实声明）**：C:/D: 是同一块物理盘——本备份防误删/防分区损坏，**不防整盘死**。`backup.mjs --run --dest <外置盘目录>` 预留了第二目的地参数，插外置盘加一行任务计划即可升级为异地容灾。

## 安全设计（fail-closed 清单）

- `allowAllWhenEmpty` 必须为 `false`，启动强制校验；`allow.groups/private` 形状校验（缺/坏拒绝启动）
- 出站敏感信息**整条丢弃**不脱敏；审计记录在 `logs/audit.log`；配置密钥值另有第二道闸（2026-11-29 审计：config 里 token/key/secret 字段的值 ≥12 字符，原样出现在出站文本即丢——正则拦形态，这道拦值本身）
- `limits` 形状校验（2026-11-29 审计）：核心限额必填正整数、可选字段给值即校验——缺失时限额比较全部恒 false = fail-open，拒绝启动
- 入站正文与引用属性全部转义，防群友伪造 `</group_message>` / `mentioned="true"`
- 唤醒缺省零工具：直连链路的请求不带 tools，物理上没有工具面；回退链路（经 ZCode）靠 `DENY_ALL` 钉死全部
  已知工具（含 MCP 插件全量），名单外工具由小时级自检抓漏并熔断（历史上已四抓漏禁——退回这条链路时，
  ZCode 升级后要瞄一眼自检日志）
- 联网搜索是零工具的唯一例外（2026-12-19，默认关）：工具只随"整批消息都是主人发的"那一轮的请求发出，
  授权按 OneBot 事件的发送者号由代码判定，不经模型、不看昵称；查询词发出前过审计（号码 / 密钥 / 路径 / 网址），
  结果去链接只留摘要，每日与每轮有上限；账户被拒（没余额 / 没开通）自动暂停；经 ZCode 的回退链路不授予。
  细节见「联网搜索」节
- 设定回声（2026-12-19，`lib/rule-echo.mjs`）：回复里原样出现 persona 的某条要求句 → 打回重写，重写版还带就机械
  剥掉那一行。代码做原文比对，不靠模型；读不到 persona 时这道闸不生效
- 直连的 key（`glmDirect.apiKey`）只进请求头（2026-12-12）：出站密钥值闸按字段名自动覆盖；控制台的配置
  读取接口对它打码、且不可通过控制台修改；启动校验见占位符即拒，报错只报字段名不报值
- 管理命令（/reset）非 owner 直接丢弃且不回复
