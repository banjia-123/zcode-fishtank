# fish-adapter — QQ ⇄ ZCode 桥

当前架构（**秒回巡逻链路**，2026-11-21 起为唯一活跃链路）：

```
QQ群/私聊 ⇄ NapCat(OneBot v11 WS:3001) ⇄ 本适配器 ⇄ ZCode app-server 子进程（零工具唤醒）
```

```
入站  NapCat WS → 白名单(fail-closed) → 去重 → 名字分级(@必回/句中名想接就接)
      → 引用解析 → 图片下载(attachments/ + 图片池) → 攒批(普通 5s / @ 1.5s)
      → inbox 留档（只存档，消息不进信箱）

唤醒  攒批到期 flush → buildPrompt(persona + 规则 + 长期记忆/行话/名册 + 便签 + 表情索引 + 消息段)
      → FIFO 闸门(本地拦截不花钱：静默时段/日限/私聊限额)
      → spawn 常驻 ZCode app-server 子进程, session/send + DENY_ALL 零工具
      → session/event 收回复与 usage → 小时级工具面自检+熔断兜底

出站  [SILENT] → 禁词 → 出站审计(整条丢弃 fail-closed) → 表情硬闸+同图冷却(600s)
      → 限额(检查即预占额度) → 引用概率化(@不挂/多人批必挂/慢回复必挂/闲聊20%) → 拟真打字分段 → NapCat HTTP:3000 发送
```

老链路（信箱轮询 `.inbox/.outbox ⇄ ZCode 会话`）已退役：outbox 轮询代码保留作回滚路径，
inbox 仅做留档与滚动清理。webhook 链路（POST ZCode `/api/bots/webhook` 入站 + `/zcode`
出站回调）已于 2026-11-28 整条切除——**`patrol.enabled: true` 是主开关，`patrol.cliPath`
（ZCode CLI 的 zcode.cjs 路径）为必填键，缺了启动即拒绝**。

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
| `adapter.mjs` | 主入口：HTTP 服务 + patrol 装配 + 健康检查/断流补拉 + 自检 |
| `lib/onebot.mjs` | OneBot v11 WS 客户端（自动重连）+ HTTP action |
| `lib/inbound.mjs` | 入站链路（去重/白名单/管理命令/引用/图片下载） |
| `lib/outbound.mjs` | 出站核心 `processMessage`（审计/限额/拟真打字/表情硬闸） |
| `lib/peer.mjs` / `lib/sticky.mjs` | 攒批窗口（D9 排序/满 30 立即 flush）+ 便签注入 |
| `lib/imgpool.mjs` | 按需复核图片池（图话题轮附带几分钟前的旧图） |
| `wake/app-server.mjs` | ZCode app-server 客户端（DENY_ALL 零工具黑名单，崩溃退避重启） |
| `wake/safe.mjs` | 唤醒闸门（FIFO/静默时段/日限）+ wake.jsonl 留痕 |
| `wake/prompt.mjs` | 唤醒 prompt 组装（persona 占位符现填） |
| `lib/bridge.mjs` | 文件桥（inbox 留档 + 退役的 outbox 轮询回滚路径） |
| `lib/util.mjs` / `lib/rotate.mjs` / `lib/ops-log.mjs` | 日志/审计/轮转/运维流水 |
| `config.json` | 全部配置（**含 token，绝不能放进 fishpond**；example 见 config.example.json） |

## 部署要点

1. **NapCat**：小号登录 → OneBot v11 开 WS `127.0.0.1:3001` + HTTP `127.0.0.1:3000`，设 accessToken
2. **填 config.json**（照 `config.example.json`）：`onebot.accessToken/selfId`、`allow.groups/private`
   （fail-closed，空=全拒）、`ownerQQ`、`botName`、`patrol.enabled: true` + `patrol.cliPath`
   （ZCode 安装目录 `resources/glm/zcode.cjs` 的绝对路径——**必填，缺了拒绝启动**）
3. **启动**：上线脚本 `../napcat/fish-online.ps1`（全家桶：NapCat + watchdog + 适配器 + 控制台），
   或单跑 `node adapter.mjs`；重启用 `node restart-adapter.mjs`
4. **自检**：`curl http://127.0.0.1:3200/health` → `ok`；boot 后首轮工具面自检过检（`adapter.log`）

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
   测试端口专用 3298/3299（避开生产 3200/3201 与 NapCat 3000/3001）。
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
- 唤醒零工具：`DENY_ALL` 钉死全部已知工具（含 MCP 插件全量），名单外工具由小时级自检抓漏
  并熔断（历史上已四抓漏禁——ZCode 升级后瞄一眼自检日志）
- 管理命令（/reset）非 owner 直接丢弃且不回复
