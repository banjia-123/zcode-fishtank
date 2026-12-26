# ZCode 旧链路拆除评估与两天执行记录

> **状态（2026-12-25）：已完成（Day 1 与 Day 2 同日执行完毕，本地提交未推送）。**
> 执行结果：
> - 主人四项拍板全部落地：① 拆旧链路；② `glmDirect.enabled` 非 `true` 时启动报错拒绝启动；③ 会话清理卡、ZCode 定时任务死接口与配套清理脚本一并清除；④ 压缩为两天（实际 Day 1 完成全部代码与测试 + 3 个提交 + 冷备份，Day 2 完成部署切换与验收）。
> - Day 1 三个提交：适配器单链路化、控制台前后端、配置样例与安装器；仓库与部署区各 21 套测试全过（原 `test-wake.mjs`、`test-task-guard.mjs` 随旧功能删除）。
> - Day 2：部署切换后启动新控制台与适配器，Kimi Code 直连健康探针真实通过；页面实测配置页只剩直连、切供应商草稿不串、任务按钮可用；**两份隐藏任务书移入冷备份归档后，现场触发学习与日记均真实调用 Kimi 成功落盘**。
> - `_guard` 目录与 `fishpond/.zcode/config.json` 的钩子注册：Day 2 时暂保留，**2026-12-26 按主人指示清除**。核实结论：直连对它零依赖——它是挂在 ZCode 会话上的 PreToolUse 钩子，唤醒与学习/日记两条路都不开 ZCode 会话、请求不带工具，它不会再被触发（最后一次触发 12-12）；留着只会把主人自己开在鱼缸目录里的 ZCode 会话当成“鱼”钉死。执行顺序：钩子配置另存快照 → 只摘除 `hooks` 段、`plugins` 段原样保留并用 node 回读验证 → 核对 `_guard/` 五个文件与冷备份逐字节一致后移除。仓库侧同日删除 `guard/` 目录（连其测试），安装器不再注册钩子、不再生成白名单。冷备份与归档位置见部署区外的 `_cold-backup-link-removal-20261225`（不入仓库、含密钥配置）。
> - 隐藏任务书的模板与安装器改名步骤：Day 2 已把鱼缸里的两份任务书归档进冷备份；**2026-12-26 按主人指示把仓库里的模板（`fishpond-template/*-prompt-template.md`）与安装器给它们改名的步骤一并删除**，备份白名单（`fish-adapter/backup.mjs`）里对应的两项同步移除并加了测试（B12）。至此仓库里不再有任何 ZCode 版任务书：学习/日记的任务书只存在于 `console/learn-direct.mjs` / `console/diary-direct.mjs` 内嵌的模板。
> - 信箱回滚路径（比 ZCode 回退更早的一层）：`fish-adapter/lib/bridge.mjs` 的发件箱轮询、`.index.json` 待处理索引与溢出丢弃留痕，自 2026-11-20 停用后一直留作“回滚路径”；它要靠 ZCode 定时会话读信箱才能工作，**2026-12-26 按主人指示一并移除**。bridge.mjs 只剩 inbox 留档与存档滚动清理；巡逻开关关着时收到的消息同样只留档，不再进待处理索引；专属配置键 `p1.maxPendingPerPoll` 从样例移除（部署区 `config.json` 里的旧值无人读取，该文件未改动）。至此，依赖 ZCode 会话的旧链路在仓库里已全部清除。
> - 下文保留拆除前依据、边界、计划步骤与风险表，作为历史实施记录。
## 一、什么是「ZCode 旧链路」（拆除边界）

仓库里名字带 ZCode 的东西只有一部分属于旧链路。混在一起删会误伤直连：

| 名字 | 是什么 | 是否拆除 |
|---|---|---|
| 经 ZCode 唤醒（`app-server` 链路） | `glmDirect.enabled=false` 时适配器 spawn `patrol.cliPath` 的 `zcode app-server` 子进程走 ZCode 协议唤醒，配 `patrol.model` 与工具面黑名单 `DENY_ALL` | **拆（核心）** |
| 工具面自检 | 每小时用 `tasks.selfCheckModel` 比对工具名与 `DENY_ALL`，漏禁就熔断巡逻（`toolsOk=false`） | **拆**（只有 app-server 需要自检；直连不带 `tools`、无工具面） |
| 学习 / 日记的 ZCode 会话分支 | 控制台 spawn `app-server`、开 `mode: 'edit'` 会话让模型自己读写文件，配 `tasks.learnModel/diaryModel` 与任务后 stray 文件对比 | **拆（核心）** |
| 配置页「唤醒链路」二选一与「经 ZCode」四组模型下拉 | `CHAT_TRIO_ZCODE` / `LEARN_TRIO` / `DIARY_TRIO` / `SELFCHECK_TRIO`，数据源 `/api/models` 读 `~/.zcode/` 本地配置 | **拆** |
| `wake/safe.mjs` / `wake/prompt.mjs` / `lib/deliver.mjs` / `lib/inbound.mjs` | 最小间隔/静默/熔断/额度护栏、拼 prompt、出站恢复与入站 | **保留（共用件）**：`safe.mjs` 只改过时注释（第 2 天或不做），`prompt.mjs` 只删 `TOOL_AUDIT_PROMPT` 一个导出 |
| `.learner-prompt.md` / `.diary-prompt.md` 与 `task-guard.mjs` 的 `prepareTaskRun` | 任务入口前置读取渲染的文件；**直连 prompt 由代码内嵌生成，但前置读文件失败会把直连也卡死** | **Day 1 上午先解耦，解耦后这两份隐藏文件才归档** |
| `_guard/fish-guard.mjs` 与 `fishpond/.zcode` 钩子注册 | 挂在 ZCode 会话上的 PreToolUse 钩子；直连不经过它（最后触发 12-12 19:58） | **已清除（2026-12-26）**：主人确认直连不需要；仓库 `guard/` 同步删除，安装器不再注册 |
| 上线脚本 `fish-online.ps1` / `fish-offline.ps1` / `watchdog.mjs` / `restart-adapter.mjs` | 拉起与守护 NapCat、watchdog、适配器 | **保留**：下线/重启脚本里“连带杀子进程”段在直连下自动空转，无害不改 |
| `maintenance.mjs`（会话清理）、`apiAutomations`、`apiTaskRemove` | ZCode 任务库 `tasks-index.sqlite` 的清理与管理，不参与鱼的运行 | **第 3 项待定**：实测现状见下方第二节 |

## 二、第 3 项的现状（2026-12-25 实测与代码核对）

- **「会话清理」卡（在运维页，不在自动化任务页）**：副标题写着「清掉鱼缸在 ZCode 里的残缺会话条目（删前归档）」，卡片自己也注明「预览平时恒为 0 属正常」。后端执行 `fish-adapter/maintenance.mjs`，做的是两件事：
  1. 把 ZCode 任务数据库 `tasks-index.sqlite` 里超过 40 分钟且 10 分钟无活动的、工作区匹配鱼缸的 `tasks` 行**软删**（删前写 `logs/sessions.jsonl` 归档）；
  2. 删除 `automation_runs` 表里 **7 天前**的历史运行记录。
  - **现在只读预览的真实数字**：会话条目将软删 **0 条**；`automation_runs` 符合“7 天前”条件的记录 **70 条**——全是 11 月中旬信箱轮询时代留下的旧历史，与鱼现在的运行无关。
  - 直连唤醒本来就不创建 ZCode 会话，学习/日记也在 12-13 直连化了。所以这张卡的主要职责（清鱼自己产生的会话）**现在永远扫出 0 条**，剩下的唯一动作只是帮 ZCode 清 11 月份的老运行记录。
- **「自动化任务表」在页面上其实已经撤掉了**：前端代码（`app.js`）早已不调用 `/api/automations` 与 `/api/tasks/remove`（「自动化任务」页现在显示的「学习任务」「日记任务」两张卡是手动按钮与积压，不是这张表）。**但后端两个接口和路由还在**（`GET /api/automations` 读库、`POST /api/tasks/remove` 删库里的任务行并把快照写进 `tasks-manual.json`）。
  - 数据库实测：`automations` 表 **0 行**（没有任何定时任务）；`automation_runs` 最近一次记录停在 **2026-11-18**。
  - 所以这两个后端接口是**纯死接口**：查永远空表、删没有目标。
- **我的推荐**：**一起清掉**（连带到：配置页第 3 张卡里的 `maintenance.pruneAfterMin`「清会话窗口」和 `maintenance.activeGraceMin`「活跃保护」两个只服务它的配置项与白名单字段、运维页「会话清理」卡、服务端 prune 路由与处理函数、`maintenance.mjs` 与 `sanitize-tasks-manual.mjs`/`tasks-manual.json`、页脚/副标题里“会话清理”字样）。删的只是入口和死接口，**不会删你 ZCode 里的人工聊天会话文件，也不碰你的主号 QQ**。
  - 若主人选**保留**：只需跳过所有标注「第 3 项待定」的步骤，主链路的拆除完全不受影响。

## 三、为什么值得拆（背景摘要，详细论证保留备查）

- **实证停用 11 天**：31 次有记录的适配器启动中，`app-server` 模式最后一次在 **2026-12-13 12:25（本地）**；此后 28 次全部 `direct`。学习/日记在 12-13 直连化，12-24 在 Kimi 上实测 3~4 秒完成。
- **假回退**：回退要求改开关 + 对齐 ZCode CLI 路径与 `patrol.model`（11 天未验证），真到应急时，换一把直连密钥或换供应商远比启用它快、可靠。
- **维护税**：每次改配置页模型卡（如本次加 Kimi）都要同时维护 `fieldDefs` 双分支、槽位重画与 ZCode 四组草稿；顶栏上线预检至今还拿 `patrol.cliPath`、`patrol.model` 当检查项误导人。
- **风险（诚实）**：拆本身不省性能和费用；动的是 `adapter.mjs`、`server.mjs`、`app.js` 三个核心文件，必须按下面的顺序先解耦再删，并把测试跑全。

## 四、压缩成两天的正式执行计划

### 节奏设计（为什么这么切）

- **Day 1 只改仓库、跑全套测试、本地分块提交——不往部署区拷任何运行代码。** 这样运行中的鱼一整天完全不被触碰，晚上过夜也安全；而且分 3~4 个本地提交后，Day 2 哪一块出问题可以精确 `git revert` 那一块。
- **Day 2 一次性部署到部署区 → 测试 → 重启控制台与适配器（各一次，不来回折腾）→ 真实验收**。把原来散落在几天的多次重启压成一次切换。
- 全程纪律：
  - 仓库副本改完先全过测试 → 核对部署区与上一提交 HEAD 一致（防覆盖未预期改动）→ 拷部署区 → 部署区测试 → 重启进程 → 实测 → 增量脱敏扫描（严规则必须为 0，提交说明纯 ASCII）→ 本地 git 提交。
  - 不推送远端，除非主人说「上传」。
  - **适配器重启**：本计划 Day 2 的重启由主人点（控制台运维页或「现在重启适配器」按钮），或者主人在场明确说“你帮我重启”再执行；我绝不擅自重启在线的适配器。NapCat 不重启（适配器重启后 WS 自动重连；若 NapCat 窗口被误关掉了，再按已验证过的幂等 `fish-online.ps1` 拉起，它不会动已在跑的适配器与 watchdog）。

### Day 1：仓库完成全部代码与测试（分块提交；运行进程一个不动）

按下面的顺序在仓库副本写，每完成一块跑该块测试，避免把问题混在最后：

**块 1（解耦前置与预检，单独提交）**
1. `console/server.mjs` 的 `runTaskAsync`：把 `prepareTaskRun({ taskBookPath: TASK_PROMPTS[kind], ... })` 从公共前置**挪进 ZCode 分支**（并连同 `before` 快照一起只在那里消费）。直连日记 / 学习分支直接执行（它们的 prompt 由 `buildDiaryPrompt` / `buildLearnPrompt` 生成，已核实不消费 `prep.prompt`）。
   - 注：块 2~4 随后会删掉 ZCode 分支；若分 3~4 个提交太碎，也可以**块 1 不单独提交**，与块 3 合成「控制台后端单链路化」一个提交——前提是一天做完块 1~4。推荐分 3 个提交（适配器一个、控制台前后端与解耦一个、安装器与样例一个），既清晰又不碎。
2. `console/app.js`：顶栏上线预检把 `patrol.cliPath` 与 `patrol.model.modelId` 检查改成看直连配置（`glmDirect.enabled`、`glmDirect.apiKey`、`glmDirect.model`）；任务按钮条件只按直连可用判定。
3. 新测试（放进 `test-task-guard.mjs` 或直连测试）：**在 `TASK_PROMPTS` 文件不存在时**，直连学习/日记路径不报错、能走到模型调用与落盘。（块 3 删完 ZCode 分支后前置本身消失，这条测试继续锁死回归。）

**块 2（适配器单链路化，一个提交）**
1. `fish-adapter/adapter.mjs`：
   - 去掉 `import { createAppServerClient, DENY_ALL } from './wake/app-server.mjs'`。
   - 删除 `selfCheckModel()`、`parseToolList`、`toolSelfCheck`、`scheduleProbe(toolSelfCheck)` 分支、`toolsOk` 与 flush 里的 `if (!toolsOk)` 死分支，以及未再用的 `TOOL_AUDIT_PROMPT` import。
   - `wakeClient` 直接用 `createDirectClient(cfg)`；`glmDirect.enabled !== true`（或 `!PATROL` 外的情形）在启动校验处**明确报错拒绝启动**（fail-closed，替代原 `else if (!patrol.cliPath)` 分支；`patrol.enabled` 仍为巡逻总开关）。
   - `/stats`：去掉 `appServerAlive`、`selfCheckModel`，`toolsOk` **一并去掉但当天同步改掉 `app.js` 顶栏巡逻灯 `toolsOk === false → '熔断'` 的引用**；`transport` 固定 `'direct'`（或在 Day 2 前端同步前保留——因 Day 2 一起重启，直接固定 `'direct'` 最干净，同步检查 `app.js` 里读 `patrol.transport` 的地方无误判）。
2. `fish-adapter/wake/prompt.mjs`：只删 `TOOL_AUDIT_PROMPT`；`buildPrompt` / `DIRECT_PROBE_PROMPT` / `fishpondDir` 不动。
3. 删除文件：`fish-adapter/wake/app-server.mjs`、`fish-adapter/wake/fake-app-server.mjs`、`fish-adapter/test-wake.mjs`。
4. `fish-adapter/test-adapter.mjs`：把原靠 `fake-app-server` 起的主实例与 AD5/AD6 改由假 GLM 端点（`startFakeGlm`）直连跑（复用 AD7/AD8 的基建），试聊台 `/chat-test` 在直连实例上断言；删 AD7j，改成「`glmDirect.enabled=false` → 拒绝启动且报错点名」的新断言。
5. `fish-adapter/README.md` 的文件表在本块同步去掉已删文件（文档正文详细口径放在 Day 2 收尾也可，但文件表先不留死文件名）。

**块 3（控制台后端 + 前端 + 样例 + 安装器，一个提交）**
1. `console/server.mjs`：
   - 删除 `runTaskAsync` 里的 ZCode 会话执行段（读 `patrol.cliPath`、spawn `app-server`、session/create、`TASK_DENY`、`finish()` 与 `checkTaskStray` 收尾）；直连未就绪时明确置 `status: 'error'` 并写清原因。
   - 清理只服务旧分支的常量与函数：`TASK_DENY`、`TASK_MODEL_DEFAULT`、`effectiveTaskModel`、`fillPlaceholders` 的 `<zcode数据目录>`；`apiTaskStatus` 只显示直连生效模型；删除不再用到的 `reapOrphanTask`（或改为空实现/直接删路由处的调用——本函数是内部函数，直接删掉函数与启动时的调用点即可）；若 `TASKS_MANUAL` 不再被引用一并删；`task-guard.mjs` 的 `prepareTaskRun` 不再被调用后，`checkTaskStray` 也失去调用方（连同 `task-guard.mjs` 里仅供 stray 的函数与 `console/test-task-guard.mjs` 对应 stray 测试一起清理或精简——**把 `prepareTaskRun` 的测试与 stray 测试分开处理，删 stray 留代码简洁**）。
   - 删除 `apiModels` 与路由 `GET /api/models`（**保留** `POST /api/config/models` 直连拉模型列表）。
   - `SCHEMA`：移除 `patrol.model.*`、`tasks.learnModel.*`、`tasks.diaryModel.*`、`tasks.selfCheckModel.*`；`apiPatchConfig` 在 `glmDirect.enabled` 被提交为 `false` 时直接 400 拒绝（文案与启动 fail-closed 一致），并移除「切回经 ZCode 要 cliPath」的 400 分支、搜索警告中「经 ZCode 不会启用」的过时分支与对应提示语。
   - **「第 3 项待定」**：若一起清，同时删除 `apiAutomations`、`apiTaskRemove` 及路由 `GET /api/automations`、`POST /api/tasks/remove`、`runPrune` 与 `/api/actions/prune`（GET/POST）路由、`TASK_DB` 常量，以及 `SCHEMA` 里的 `maintenance.pruneAfterMin`、`maintenance.activeGraceMin`。
2. `console/app.js`：
   - 去掉 `TRANSPORT_DEF` 与 `transportHint`；`fieldDefs` 改为只返回直连字段；删掉 `switchTransport`；`renderModelCard` 只画直连部分，去掉 `MODEL_NOTE`、`topNote`、`hasZcode`、ZCode 小节与四个槽位 div。
   - 删 `CHAT_TRIO_ZCODE` / `LEARN_TRIO` / `DIARY_TRIO` / `SELFCHECK_TRIO`、`providerOptions` / `modelOptions`（只服务这四组）；`loadConfig` 不再请求 `/api/models`，去掉 `cfgState.models`。
   - **`modelDraft` 只删 `zcode` / `selfcheck` / `diary` / `learn` 四个键及 `switchProvider` 里相关引用，保留 `direct:<provider>` 草稿键机制**（切供应商草稿互不串靠它）。
   - `transportText` / `transportNote` 去掉「经 ZCode」分支；顶栏巡逻灯不再读 `toolsOk`（若上面删了它）；上线预检与 `taskCapability` 只留直连条件与文案；`sessIdHtml` / `runStatusText` 里「经 ZCode 会话」文案清理（只保留直连展示）。
   - **「第 3 项待定」**：若一起清，删 `index.html` 的「会话清理」卡、`app.js` 里 `#prune-preview` / `#prune-go` 事件与配置页 `BASE_DEFS` 中的「清会话窗口」「活跃保护」两行（`maintenance.pruneAfterMin` / `maintenance.activeGraceMin`），把运维页副标题 `ops-sub` 的「会话清理」去掉；`console/tasks-manual.json` 与 `console/sanitize-tasks-manual.mjs` 一并删除。
3. `fish-adapter/config.example.json`：删除 `patrol.cliPath`、`patrol.model`、`tasks.learnModel`/`diaryModel` 与 `glmDirect._comment` 中“回退”说法；若一起清再删 `maintenance` 段（否则保留并注明只服务会话清理卡——一起清更干净）。
4. 安装器软耦合（同提交）：`install/shared.mjs` 第 6b 问（探测/询问 ZCode CLI）改为不再询问并留空 `patrol.cliPath`（或干脆不写该键）；`install/init.mjs` 冒烟里的 `cliPath` 检查与“经 ZCode”分支改为只按直连配置判断。

**Day 1 收尾**
- 在仓库跑全部测试（除已删的 `test-wake.mjs` 外全套，包括 `test-adapter.mjs`、`test-config-mask.mjs`、`test-outbound-v2.mjs`、`test-task-guard.mjs` 等），必须全绿。
- 做 Day 2 前的**冷备份**（放仓库外安全目录）：部署区 `config.json`、整份 `fishpond/memory/`、两份隐藏任务书 `.learner-prompt.md` / `.diary-prompt.md`、`fishpond/.zcode/config.json`、`_guard` 目录的压缩副本（若拟归档它）。
- 按 3 个本地提交落盘（适配器一个、控制台前后端一个、样例与安装器一个），`git status` 干净，**不推送**；确认部署区文件此时仍未被改动。

### Day 2：部署切换、一次重启验证、收尾清理与提交

1. **部署前核对与拷贝**：
   - 查控制台 `/api/tasks/status` 确认没有学习/日记任务在跑。
   - 核对部署区待覆盖文件与 Day 1 前的仓库 HEAD 一致（防覆盖人工改动）→ 拷入所有改动文件，并删除仓库中已删的对应文件（`wake/app-server.mjs`、`wake/fake-app-server.mjs`、`test-wake.mjs`；若第 3 项一起清，再删部署区的 `fish-adapter/maintenance.mjs` 等对应文件——**删 `maintenance.mjs` 前确认运维页没有残留按钮会调它**，Day 1 已同步前端删除，重启控制台后即无入口）。
2. **停机窗口测试与一次重启**：
   - 停控制台（停机脚本单独一条命令）→ 在 3200 若被当前适配器占用时，**先请主人确认可以重启适配器，按主人指示操作**：最稳顺序是「主人在控制台或用脚本重启适配器加载新代码」+「我拉起控制台」。
   - 具体最简顺序（减少停机时长）：
     a. 先停控制台 → 在 3201 空闲下跑部署区的 `test-config-mask.mjs` 等控制台全套测试；适配器的测试（`test-adapter.mjs` 等）若因 3200 被旧适配器占用而起不了隔离实例，则**请主人先重启一次适配器（新代码启动后即直连）**，此时 3200 占用者是新适配器——若测试需要独占 3200，则在切换这一刻一起停旧适配器跑完全部测试后再由主人用上线/启动方式拉起新适配器。**更干净的做法**：把「停适配器 → 部署区全套测试（含 `test-adapter.mjs` 独占 3200 的隔离实例）→ 拉起新适配器」也放在这一个窗口里做，由主人授权我执行或主人亲自点（总离线约 1~2 分钟，选群里安静时段做）。NapCat 不用停（新适配器起来后自动连上 WS）。
     b. 用 `start-console.mjs` 拉起控制台。
3. **页面只读实测（不碰不需要的配置）**：
   - 配置页：无「唤醒链路」二选一，只有直连字段；在智谱 / DeepSeek / Kimi（订阅）间切换供应商时地址、模型、档位正确联动，草稿不丢；「第 3 项若一起清」确认无「清会话窗口/活跃保护」行；预览改动能拿到正确的白名单校验（可只预览不应用）。
   - 运维页：无「会话清理」卡（若一起清）；顶栏上线模态预检全绿（只打开看，不点执行上线/下线，因为她已在线）；自动化任务页按钮可用、生效模型显示为直连模型。
4. **本机外围残留归档（先清注册再移文件）**：
   - 若主人同意清 `_guard`：先把 `fishpond/.zcode/config.json` 的 `hooks` 段移除或设为 `enabled: false`（保留其它键，改前已备份，改后用 node 解析验 JSON），再把 `_guard/` **移动**到 Day 1 的冷备份目录留观一周（不直接删）。若主人选保留 `_guard` 给人工 ZCode 会话用，则整个 `_guard` 与注册都不动。
   - 把 `.learner-prompt.md` 和 `.diary-prompt.md`（连同 `.bak` 旧副本）**移动**到冷备份目录归档。
   - **关键验证**：归档任务书之后，**现场触发一次「立即学习」**（积压为 0 会短路——那就在测试里已覆盖，或用控制台预览确认短路信息正常；若希望真跑一遍可触发一次「写今日日记」——若今日已写过会短路，属正常），确认不再有任何「任务书读取失败」报错。
   - 模板与遗留脚本（`probe-image-attach.mjs`、`verify-automations.mjs`、`fishpond-template/*-prompt-template.md`）按主人意愿处理：**若删模板**，必须同步改 `test-task-guard.mjs` 的 TG2 模板组检查（该组在模板文件存在时才跑），并在部署区跑一遍 `test-task-guard.mjs` 验证全绿。
5. **文档收尾与提交（仓库与 `fish-adapter/README.md`）**：
   - 根 `README.md`、`fish-adapter/README.md`、`docs/控制台指南.md`：去掉「传输层二选一」「经 ZCode 回退」「cliPath 必填」「模型卡两节」「直连或 ZCode 任一可用」等说法，统一为**只有直连一条链路**；零工具说明只写直连形态；应急说明改为换直连供应商/密钥。删掉 `test-wake` 相关说明。
   - `docs/学习与日记直连计划.md` 状态行补一句回退链路已移除；`docs/ZCode养鱼施工指南-通用版.md` 更新代码地图与旧链路小节；本文档（`docs/ZCode旧链路拆除计划.md`）状态改为「已完成」并记录实际日期。
   - 若 `fish-adapter/backup.mjs` 备份清单仍含已归档的两份隐藏任务书，确认缺失文件不报错（或同步从清单移除）。
   - 部署区与仓库代码文件核对一致 → 增量脱敏扫描（严规则 0、宽规则 0；提交说明纯 ASCII）→ 本地 git 提交（不推送，等主人统一说「上传」）。
6. **压缩版专属盯守建议**：因为省掉了中途观察夜，Day 2 上线后当晚与次日重点看：群聊发言是否正常、有没有新的 `skipped` 异常原因、若出现一次改稿，核对首稿与群里实发（行数保护应保证不丢尾句）。若某一块出问题：回退对应本地提交到部署区文件（或 `git revert` 后拷回），重启对应进程即可回到上一块状态。

## 五、风险登记表（施工逐条对照）

| 风险 | 后果 | 防线（在哪一天防） |
|---|---|---|
| 单独删 `wake/app-server.mjs` 而 `adapter.mjs` 还 import 它和 `DENY_ALL` | 适配器直接语法报错，直连也起不来 | Day 1 块 2 先改完 `adapter.mjs`、`node --check` 与全套测试通过后才删文件；Day 2 部署测试后才重启适配器 |
| 删隐藏任务书或没解耦 `prepareTaskRun` | 前置读文件失败，直连学习/日记报错 | Day 1 块 1 解耦与 Day 2 清理前置都在链路里；Day 2 归档后实测任务入口不再报「任务书读取失败」 |
| 误删 `wake/safe.mjs` 或 `prompt.mjs` 共享函数 | 护栏 / prompt 崩 | 计划明令只删 `TOOL_AUDIT_PROMPT`；`safe.mjs` 不删 |
| `glmDirect.enabled: false` 残留后适配器静默哑掉 | 鱼在线不回话 | 已拍板 fail-closed：启动报错拒绝启动（Day 1 块 2），控制台 PATCH 同步拒绝 `false`（Day 1 块 3） |
| 删 `modelDraft` 误删 `direct:` 草稿键 | 切供应商草稿串台 | Day 1 块 3 点名只删四个 ZCode 键，浏览器实测切供应商草稿保留 |
| 混淆 `GET /api/models` 与 `POST /api/config/models` | 直连「拉取模型列表」失效 | Day 1 块 3 点名只删 GET `/api/models`；测试里保留直连拉列表用例 |
| 删 `_guard` 忘清 `fishpond/.zcode` 钩子注册 | ZCode 触发 PreToolUse 调不存在的脚本 | Day 2 顺序写死：先改注册并验 JSON → 再移动 `_guard` 到备份目录 → 留观一周后再删 |
| 清理时碰 `~/.zcode` 全局配置或主号 QQ | 误伤主人其它项目 | 明确非目标；`~/.zcode/` 全局配置一律不动；进程只按 `adapter.mjs`、鱼 QQ `-q` 精确处理 |
