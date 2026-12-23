// fish-adapter 主入口：QQ(OneBot v11) ⇄ 秒回巡逻的桥
// 启动：start.cmd（或 node adapter.mjs）
// 链路：NapCat WS 事件 → inbound（过滤/解析/攒批）→ patrol flush → wakeSafe（零工具纯文本；传输层二选一：
//       glmDirect.enabled=true 直连所选供应商的接口 wake/direct.mjs，否则经 ZCode 会话 wake/app-server.mjs）
//       → outbound（审计/限额/表情闸/分段）→ NapCat HTTP
// webhook 老链路已切除（2026-11-28）：POST ZCode /api/bots/webhook 入站 + /zcode 出站回调
// 整条退役——patrol 秒回是唯一链路，file 桥只留 inbox 留档与 outbox 轮询代码（回滚见 README）
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { existsSync, appendFileSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hotJson, loadConfig, log, ROOT_DIR } from './lib/util.mjs';
import { OneBotClient } from './lib/onebot.mjs';
import { createInbound, dedupHas } from './lib/inbound.mjs';
import { createOutbound, shouldQuoteDecision } from './lib/outbound.mjs';
import { guardStats, guardedText } from './wake/reply-guard.mjs';
import { createPeers } from './lib/peer.mjs';
import { deliverWithRecovery, scheduleDeferRetry, recordUndelivered } from './lib/deliver.mjs';
import { writeNapcatAlarm, clearNapcatAlarm, watchdogAlive } from './lib/alarm.mjs';

// 常量时间 token 比较（2026-11-29 审计低危⑩）：timingSafeEqual 要求等长 Buffer，长度先比——
// 长度可被侧信道观察到，值本身不可；两个 /outbound/test、/chat-test 端点共用
const tokensMatch = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};
import { poolExtrasFor, sortByNewest } from './lib/imgpool.mjs';
import { createAppServerClient, DENY_ALL } from './wake/app-server.mjs';
import { createDirectClient } from './wake/direct.mjs';
import { directBaseUrlOf, directProviderOf, resolveSearchProvider } from './wake/providers.mjs';
import { createWakeSafe } from './wake/safe.mjs';
import { SEARCH_TOOL, createSearchClient, isSearchTurn, searchLimits } from './wake/search.mjs';
import { buildPrompt, buildTestPrompt, fishpondDir, loadPersona, TOOL_AUDIT_PROMPT, DIRECT_PROBE_PROMPT } from './wake/prompt.mjs';
import { rulesOfPersona, wrapRuleEcho } from './lib/rule-echo.mjs';
import { noteNameOutcome } from './lib/name-tier.mjs';
import { appendNote } from './lib/sticky.mjs';
import { startOutboxPolling, ensureBridgeDirs, sweepInboxArchive, sweepEmojiTrash } from './lib/bridge.mjs';
import { rotateOversizedLogs } from './lib/rotate.mjs';

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url))); // adapter.mjs → fish-adapter/ → 包根

// —— 自检模型（2026-11-23）：config.tasks.selfCheckModel，缺省 null = 跟随巡逻模型（现状）。
// 现读 + mtime 缓存（util.hotJson——与 outbound 的 emojiGate/typing 共享同文件缓存），
// 控制台改完下一个自检周期即生效，无需重启。模块级（非巡逻闭包内）：/stats 端点与 toolSelfCheck 都要用
function selfCheckModel() {
  try {
    // 注意：adapter.mjs 的 PKG_ROOT 是两层 dirname = 工作区根（部署布局：fish-adapter 直接在工作区下），
    // 配置文件在 fish-adapter/ 里——按本文件位置取一层 dirname 才对
    const p = join(dirname(fileURLToPath(import.meta.url)), 'config.json');
    const c = hotJson(p, (d) => d.tasks?.selfCheckModel);
    return c && c.providerId && c.modelId ? {
      providerId: String(c.providerId), modelId: String(c.modelId),
      ...(c.reasoningLevel ? { reasoningLevel: String(c.reasoningLevel) } : {}),
    } : null;
  } catch (e) { log('selfcheck', `WARN selfCheckModel 读 config 失败，本轮自检按无覆盖模型（用巡逻默认模型）: ${e.message}`); return null; }
}

const cfg = loadConfig();
const PATROL = cfg.patrol?.enabled === true;
// 唤醒链路的传输层（2026-12-12）：glmDirect.enabled=true → 直连所选供应商的接口（wake/direct.mjs，供应商档案 wake/providers.mjs）；缺省/false →
// 经 ZCode app-server（wake/app-server.mjs，原链路原样保留作回退）。启动时定死，改开关要重启适配器
const DIRECT = PATROL && cfg.glmDirect?.enabled === true;

// —— 启动自检：占位符没填完 / 关键安全项为空 → 拒绝启动（fail-closed）——
function requireFilled(v, name) {
  if (v == null || String(v).includes('<') || String(v).includes('>') || String(v) === '') {
    log('boot', `config.${name} 未填写（当前值 ${JSON.stringify(v)}）—— 拒绝启动`);
    process.exit(1);
  }
}
requireFilled(cfg.onebot.selfId, 'onebot.selfId');
// webhook 老链路已切除：zcode.botId/callbackUrl/secret 校验随 /zcode 出站回调一起退役
if (!cfg.ownerQQ || String(cfg.ownerQQ).includes('<')) {
  log('boot', '警告: ownerQQ 未填写 —— 所有管理命令将被拒绝（fail-closed）');
}

// —— 组件装配 ——
const onebot = new OneBotClient(cfg);

// 本地巡逻（S2-B/D）：patrol.enabled=true 时消息进 Peer 缓冲攒批，wake 客户端常驻待命。
// flush 出口接 wakeSafe（合成报文 → 唤醒 → 出站）。
// patrol 未启用时传 null，inbound 退化为纯 inbox 留档（消息只存档不回复——退化跑法，不是正常形态）
let patrolPeers = null;
let wakeClient = null;
let wakeStats = null; // createWakeSafe 的 stats()（/stats 端点用；patrol 未启用时为 null）
let directState = { ok: null, lastOkAt: null, lastError: null, lastInputTokens: null, fails: 0 }; // 直连探针结果（/stats 暴露给控制台；仅直连模式更新）
let toolsOk = true;   // 工具面自检状态（false = 发现名单外工具，patrol 已熔断闭嘴——控制台要能看见原因）；直连下恒 true（无工具面）
// 主人专属联网搜索（2026-12-19，wake/search.mjs）：enabled = 配置里开没开；usable = 这一趟进程里搜索能不能用
// （环境不满足时警告并禁用——搜索是增量能力，禁用即安全，不该让她整个下线）。两者模块级：/stats 要暴露给控制台。
// provider = 搜索走哪家（'chat' = 跟随对话供应商），没生效时也带着——控制台要能显示"选的是这家、因为什么没生效"
let searchClient = null; // 可用时非空：{ limits, run, stats }
const searchState = { enabled: PATROL && cfg.search?.enabled === true, usable: false, reason: null, provider: null };
if (PATROL) {
  // 直连必填项 fail-closed：占位符/空值一律拒绝启动。只报字段名不报值——apiKey 不能进日志
  // （requireFilled 会把当前值打出来，所以这里不复用它）
  if (DIRECT) {
    const P = directProviderOf(cfg); // 供应商档案：地址有没有缺省、档位认哪些值，都看它
    for (const name of ['apiKey', 'model']) {
      const v = cfg.glmDirect?.[name];
      if (v == null || String(v).includes('<') || String(v).includes('>') || v === '') {
        log('boot', `config.glmDirect.${name} 未填写（直连已启用：glmDirect.enabled=true）—— 拒绝启动（fail-closed）`);
        process.exit(1);
      }
    }
    // 接口地址：预置供应商有档案默认地址，文件里可以不写；自定义供应商必须自己填
    const baseUrl = directBaseUrlOf(cfg, P);
    if (!baseUrl || /[<>]/.test(baseUrl) || /\s/.test(baseUrl)) {
      log('boot', `config.glmDirect.baseUrl 未填写或不是地址（供应商「${P.label}」${P.baseUrl ? '有默认地址' : '没有默认地址'}）—— 拒绝启动（fail-closed）`);
      process.exit(1);
    }
    if (P.baseUrl && baseUrl !== P.baseUrl) {
      log('boot', `警告: 直连供应商是「${P.label}」，但 glmDirect.baseUrl 不是它的默认地址——走中转是有意为之就没问题；手改过 provider 忘了改地址的话，请核对`);
    }
    // 档位在启动时挡住：拼错不会报错、只会悄悄改人格输出的风格。合法取值按供应商档案；自定义供应商不传档位，不校验
    const effort = cfg.glmDirect.reasoningEffort ?? P.effortDefault;
    if (P.effortParam && !P.efforts.includes(effort)) {
      log('boot', `config.glmDirect.reasoningEffort 取值非法（${P.label} 只认 ${P.efforts.join(' / ')}）—— 拒绝启动（fail-closed）`);
      process.exit(1);
    }
  } else if (!cfg.patrol?.cliPath) {
    log('boot', 'config.patrol.cliPath 未填写（ZCode CLI 的 zcode.cjs 路径）—— 拒绝启动（fail-closed）');
    process.exit(1);
  }
  // —— 联网搜索的可用性（主人专属，wake/search.mjs）——
  // 能力只随"整批都是主人发的"那一轮的请求发出；授不授予由代码按发送者号判定，不经模型。缺一个就不启用：
  // 直连链路（经 ZCode 是黑名单制，给不了按轮次的工具）/ 所选的搜索服务商有搜索档案（"跟随对话"而对话是自定义端点时
  // 没有）/ 有可用的密钥（填了 search.apiKey，或者搜索与对话同一家、沿用对话密钥）/ 填了主人 QQ。
  // 取值非法才拒绝启动（与档位校验同款：拼错只会悄悄失效，不如当场挡住）
  if (searchState.enabled) {
    const R = resolveSearchProvider(cfg); // 走哪家、密钥来自哪——与控制台保存前用的是同一个判定
    if (R.bad) {
      log('boot', `${R.bad} —— 拒绝启动（fail-closed）`);
      process.exit(1);
    }
    searchState.provider = R.id;
    const { limits, bad } = searchLimits(cfg);
    if (bad) {
      log('boot', `${bad} —— 拒绝启动（fail-closed）`);
      process.exit(1);
    }
    // 引擎只对有清单的档案校验：DeepSeek 没有引擎可选，配置里残留的旧值不使用、无害
    const engine = String(cfg.search?.engine ?? R.SP?.engineDefault ?? '');
    if (R.SP?.engines?.length && engine && !R.SP.engines.includes(engine)) {
      log('boot', `config.search.engine 取值非法（${R.SP.label} 只认 ${R.SP.engines.join(' / ')}）—— 拒绝启动（fail-closed）`);
      process.exit(1);
    }
    // 搜索接口地址一般不用填（档案里有官方地址）；填了密钥就会发往这里，所以规则与对话接口地址相同：https，或本机回环的 http
    if (cfg.search.baseUrl != null && cfg.search.baseUrl !== '') {
      const u = String(cfg.search.baseUrl);
      let parsed = null;
      try { parsed = new URL(u); } catch { /* 下面统一报错 */ }
      const loopback = parsed && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
      if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))) {
        log('boot', 'config.search.baseUrl 不合法（必须是 https，本机地址可以是 http；不带账号密码、查询参数或锚点）—— 拒绝启动（fail-closed）');
        process.exit(1);
      }
    }
    searchState.reason = !DIRECT ? '只在直连链路下可用（经 ZCode 不授予搜索工具）'
      : !R.SP ? `对话供应商「${directProviderOf(cfg).label}」没有搜索接口（要搜索得在 config.search.provider 里另选一家）`
        : R.keySource === 'none' ? `搜索走「${R.SP.label}」，与对话不是同一家——要在 config.search.apiKey 里填这家的密钥`
          : (!cfg.ownerQQ || /[<>]/.test(String(cfg.ownerQQ))) ? 'ownerQQ 未填写' : null;
    if (searchState.reason) {
      log('boot', `警告: config.search.enabled=true 但搜索不可用——${searchState.reason}。这一趟不启用（改好配置后重启）`);
    } else {
      searchClient = createSearchClient(cfg);
      searchState.usable = true;
      // 日志只说"走哪家、密钥是独立配的还是沿用对话的"，不带值
      log('boot', `联网搜索已启用：只有主人触发的轮次可用（搜索走「${R.SP.label}」${R.SP.engines?.length && engine ? `，引擎 ${engine}` : ''}，密钥${R.keySource === 'search' ? '用独立配置的' : '沿用对话的'}；每日 ${limits.maxPerDay} 次、每轮 ${limits.maxPerWake} 次）`);
    }
  }
  const P_DIR = fishpondDir(cfg, PKG_ROOT);
  wakeClient = DIRECT ? createDirectClient(cfg) : createAppServerClient(cfg);
  const { wakeSafe, stats: ws } = createWakeSafe(cfg, wakeClient);
  wakeStats = ws;

  // token 流水（与控制台 learn/diary 同文件，kind:'selfcheck' 区分——两种传输层的探针都落这里）。
  // 路径挂 ROOT_DIR 而不是按本文件位置推（2026-12-12）：生产两者等价，但测试把 ROOT_DIR 指到一次性
  // 临时目录——此前假探针的 usage 会写进真实部署区的 task-usage.jsonl，混进"含任务 Tokens"的统计
  const TASK_USAGE_PATH = join(ROOT_DIR, 'state', 'task-usage.jsonl');
  const UNDELIVERED_PATH = join(ROOT_DIR, 'state', 'undelivered.json'); // 延迟重试耗尽的留痕（控制台按 batchId 标"未送达"）
  const logProbeUsage = (usage) => {
    try {
      if (!usage) return;
      appendFileSync(TASK_USAGE_PATH, JSON.stringify({ ts: new Date().toISOString(), kind: 'selfcheck', usage }) + '\n', 'utf8');
    } catch { /* 留痕失败不阻断自检 */ }
  };
  // —— 工具面自检（残余风险缓解：ZCode 升级新增工具会漏禁）——
  // 启动时 + 每小时一次：问模型可用工具清单，与 DENY_ALL 比对；发现名单外工具 → 立即二次确认，
  // 两轮均在名单外才熔断（fail-closed 但抗幻觉噪声——2026-11-20 六连熔断复盘：模型自述不稳定，
  // FileRead/LS/CompatReadLocalFile 等均为幻觉名，单轮判定把幻觉当漏禁， DENY_ALL 被迫吃进一堆假名）
  // toolsOk 声明在模块级（/stats 端点要把熔断状态暴露给控制台）
  const parseToolList = (content) => String(content ?? '').split(/\r?\n/).map((s) => s.replace(/^[-*\s]+/, '').trim()).filter((s) => /^[A-Za-z][A-Za-z0-9_]*$/.test(s));
  async function toolSelfCheck() {
    try {
      const deny = new Set(DENY_ALL);
      const scm = selfCheckModel();
      const mTag = `（模型 ${scm ? `${scm.modelId}/${scm.reasoningLevel ?? '默认档'}` : '跟随巡逻'}）`;
      const r1 = await wakeClient.wakeOnce(TOOL_AUDIT_PROMPT, { timeoutMs: 30_000, ...(scm ? { modelSelection: scm } : {}) });
      logProbeUsage(r1.usage);
      const listed1 = parseToolList(r1.content);
      const missing1 = listed1.filter((n) => !deny.has(n));
      if (!missing1.length) {
        toolsOk = true;
        log('patrol', `工具面自检通过${mTag}：模型自述 ${listed1.length} 项，全部在黑名单内`);
        return;
      }
      // 名单外出现：可能是幻觉——立即二次确认，两轮都报的才算真工具
      const r2 = await wakeClient.wakeOnce(TOOL_AUDIT_PROMPT, { timeoutMs: 30_000, ...(scm ? { modelSelection: scm } : {}) });
      logProbeUsage(r2.usage);
      const missing2 = parseToolList(r2.content).filter((n) => !deny.has(n));
      const confirmed = missing1.filter((n) => missing2.includes(n));
      if (confirmed.length) {
        toolsOk = false;
        log('patrol', `WARN 工具面自检失败${mTag}：两轮自述均出现名单外工具 [${confirmed.join(', ')}]（一轮 ${missing1.join(', ')} / 二轮 ${missing2.join(', ') || '无'}）—— patrol 已熔断（补 DENY_ALL 后恢复）`);
      } else {
        toolsOk = true;
        log('patrol', `工具面自检${mTag}：一轮名单外 [${missing1.join(', ')}] 未在二轮复现——判定自述噪声，不熔断（真实面无漏禁）`);
      }
    } catch (e) {
      log('patrol', `工具面自检未完成（${e.message}）—— 保持上次状态 toolsOk=${toolsOk}`);
    }
  }
  // —— 探针调度（两种传输层共用）：启动后一次 + 每小时一次；有活跃唤醒时推迟 60s，不与业务并发 ——
  // 错峰的来由（2026-11-22 事故双保险）：probe 与业务唤醒并发曾串线（app-server 已按 sessionId
  // 过滤根治，此为帧缺标识时的兜底）。两轮确认下真漏禁最多存活 1 小时；幻觉噪声不再哑火。
  // 启动延迟可用 FISH_SELFCHECK_DELAY_MS 注入（测试用），生产 3s
  const SELFCHECK_DELAY_MS = Number(process.env.FISH_SELFCHECK_DELAY_MS) || 3_000;
  function scheduleProbe(probe) {
    async function guarded() {
      if (wakeClient.inFlight() > 0) { setTimeout(guarded, 60_000).unref?.(); return; }
      return probe();
    }
    setTimeout(guarded, SELFCHECK_DELAY_MS).unref?.();
    setInterval(guarded, 60 * 60 * 1000).unref?.();
  }
  if (DIRECT) {
    // —— 直连健康探针（替代工具面自检）：直连物理上没有工具面，没有"漏禁"可查。探针只回答
    // 上游此刻通不通、回的是不是配置的模型、usage 形态对不对。**失败只告警不闭嘴**——这里没有
    // 安全语义，业务调用失败由 safe 层的按群熔断接管；探针的价值是让"她不说话了"在控制台看得见原因
    const probeModel = String(cfg.glmDirect.model);
    const probeProvider = directProviderOf(cfg);
    async function directProbe() {
      try {
        const r = await wakeClient.wakeOnce(DIRECT_PROBE_PROMPT, { timeoutMs: 30_000 });
        logProbeUsage(r.usage);
        const inTok = r.usage?.inputTokens ?? 0;
        // 回的模型名要和配置对得上：任一方向包含即可（配置 gpt-5、回 gpt-5-2025-08-07 也算对）。自定义供应商
        // 常见"模型名映射"（请求一个别名、回另一个名字），对它不比模型名
        const a = String(r.model ?? '').toLowerCase();
        const b = probeModel.toLowerCase();
        const modelOk = probeProvider.id === 'custom' || !r.model || a.includes(b) || b.includes(a);
        const ok = String(r.content ?? '').trim().length > 0 && inTok > 0 && modelOk;
        if (ok) {
          directState = { ok: true, lastOkAt: Date.now(), lastError: null, lastInputTokens: inTok, fails: 0 };
          log('patrol', `直连探针通过：输入 ${inTok} tok / 输出 ${r.usage.outputTokens} tok（model=${r.model ?? '未回传'}）`);
        } else {
          throw new Error(`响应不符（正文 ${String(r.content ?? '').length} 字，输入 ${inTok} tok，model=${r.model ?? '未回传'}）`);
        }
      } catch (e) {
        directState = { ...directState, ok: false, lastError: String(e.message ?? e).slice(0, 160), fails: directState.fails + 1 };
        log('patrol', `WARN 直连探针失败（连续第 ${directState.fails} 次）：${directState.lastError}——不闭嘴，业务调用失败由熔断接管`);
      }
    }
    scheduleProbe(directProbe);
  } else {
    scheduleProbe(toolSelfCheck);
  }

  // —— flush 正式出口：合成报文 → wakeSafe → 原出站链路（S2-E 接线）——
  patrolPeers = createPeers(cfg, async (chatKey, batch, info) => {
    if (!toolsOk) {
      log('patrol', `batch=${info.batchId} msgs=${batch.length} 工具面自检未过，跳过唤醒（消息已留档）`);
      return;
    }
    // 搜索授权（2026-12-19）：整批都是主人发的才授予（wake/search.mjs isSearchTurn，只比发送者号）。授予 = prompt 里
    // 带搜索规则 + 请求里带工具；不授予 = 两样都没有，与搜索上线前逐字节相同。打回重写那次调用不授予（草稿里的信息够改写）。
    // 账户被拒后的暂停期（available().ok=false）也不授予——搜不了还带工具只是白走一遍两段请求
    const searchTurn = searchState.usable && searchClient.available().ok && isSearchTurn(cfg, batch);
    const prompt = buildPrompt(cfg, batch, { personaDir: P_DIR, chatKey, ...(searchTurn ? { search: searchClient.limits.maxPerWake } : {}) });
    // 图片随行（2026-11-21：群图此前只进 prompt 字面标记、她看不到——协议 attachments 走本地路径由宿主读取）：
    // inbound 下载的图在 fishpond/attachments/，正则限定该前缀+图片扩展名（"下载失败"占位自动排除）
    const IMG_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
    const mkImgAttach = (rel) => {
      try {
        const abs = join(P_DIR, rel);
        // 附件形状按协议 M4c/N4c 归一化实测（2026-11-21）：kind/localPath/filename/mimeType——
        // {type,path} 键名会被静默丢弃（她看到的 prompt 说"图已附上"实际零附件 → "图是空的"）
        if (!abs.startsWith(join(P_DIR, 'attachments')) || !existsSync(abs)) return null;
        return { kind: 'image', localPath: abs, filename: rel.split('/').pop(), mimeType: IMG_MIME[abs.split('.').pop().toLowerCase()] ?? 'image/jpeg' };
      } catch { return null; }
    };
    let attachments = [];
    for (const m of batch) {
      for (const mm of String(m.text ?? '').matchAll(/\[图片[:：]\s*(attachments\/[^\]\s]+?\.(?:png|jpe?g|gif|webp))\]/gi)) {
        const a = mkImgAttach(mm[1]);
        if (a) attachments.push(a);
        if (attachments.length >= 5) break; // 单批图片上限（2026-11-26：3→5，按需复核需要余量）
      }
      if (attachments.length >= 5) break;
    }
    // 按需复核（2026-11-26）：本批是图话题（消息文本含"图/photo/pic"）时，把池内近 5 分钟的旧图
    // 重新附带——修复"图与话分批"与"首轮消费后无法复核"两类失明；话题离开自动不带（无消费标记，
    // 讨论中每轮可见正是复核需求）。同 peer 隔离 + 与批内新图按文件名去重，合计守 5 上限
    for (const fname of poolExtrasFor(batch, chatKey, new Set(attachments.map((a) => a.filename)))) {
      if (attachments.length >= 5) break;
      const a = mkImgAttach(`attachments/inbox/${fname}`);
      if (a) attachments.push(a);
    }
    // 串台修复（2026-11-26）：统一"从新到旧"排序（文件名 ts 前缀降序）——纯复核轮池图
    // 按入池序是旧前新后、批内图轮是新前旧后，两种"第一张"语义相反，她把新图题答成旧图角色
    attachments = sortByNewest(attachments);
    const last = batch[batch.length - 1];
    const mustMsg = batch.find((m) => m.must) ?? last;
    const hadTier2 = batch.some((m) => m.nameTier === 2);
    const r = await wakeSafe(chatKey, prompt, {
      batchId: info.batchId,
      msgs: batch.length,
      must: Boolean(mustMsg.must), // must 批次豁免最小间隔闸（有人叫她必须回）
      hadTier2,
      attachments,
      onTier2Silent: () => noteNameOutcome(chatKey, true), // tier2 批次沉默 → 退避计数 +1
      ...(searchTurn ? { tools: [SEARCH_TOOL], onToolCall: searchClient.run, maxToolCalls: searchClient.limits.maxPerWake } : {}),
    });
    if (r.skipped) { log('patrol', `batch=${info.batchId} skipped: ${r.reason}`); return; }
    if (r.error) { log('patrol', `batch=${info.batchId} 唤醒失败: ${r.error}`); return; }
    if (r.silent) {
      log('patrol', `batch=${info.batchId} msgs=${batch.length} → [SILENT]（模型选择不说话）`);
      return;
    }
    if (hadTier2) noteNameOutcome(chatKey, false); // tier2 批次有实际回复 → 退避计数归零
    // 原出站链路：审计 / 限额 / 表情 / 分段全走这一条（不绕过任何一道闸）
    // inboxFile 传批次被回复消息的 id：出站的"每消息回复数"按它计数（同批共享、跨批独立）——
    // patrol 不带真文件名，不传会退化成按整群累计（两批后全被 limit-replies-per-message 误拦）
    // 引用概率化（2026-11-28）：must 不挂（@ 通知已指向）/多人批必挂/慢回复必挂/单人闲聊 20% 挂。
    // 信箱回滚路径（outbox 轮询）不走这里，无引用行为差异问题
    const quoteAgeSec = (Date.now() - Number(last.receivedAt ?? Date.now())) / 1000;
    const quote = shouldQuoteDecision({ must: Boolean(mustMsg.must), batchLen: batch.length, ageSec: quoteAgeSec });
    const outMeta = {
      chatType: last.chatType,
      chatId: last.chatId,
      userId: mustMsg.userId,
      inboxFile: mustMsg.messageId,
      replyToMessageId: quote ? mustMsg.messageId : null,
      source: 'patrol',
    };
    // 投递（lib/deliver.mjs）：原出站链路审计/限额/表情/分段一道不绕，外面多两层恢复——
    // ① 打回重写（2026-11-28）：草稿被缀冷却/缀-only/OS 首段拦下 → 带着原因让模型重写一版，
    //    拿不到重写正文才降级到原来的机械处理；开关 config.rewrite.enabled（2026-11-28 拍板：
    //    默认开，不做控制台 UI——这机制正常永远该开着，关它属于诊断动作，手改 config 足够）
    // ② defer 延迟重试：见下方
    // ③ 设定回声（2026-12-19，lib/rule-echo.mjs）：回复里原样出现 persona 的某条要求句 → 同样走打回重写，
    //    重写版还带就机械剥掉那一行。包在出站调用外面，出站模块本身不动
    const { out, finalText } = await deliverWithRecovery({
      process: wrapRuleEcho(
        guardProcess(outMeta),
        () => rulesOfPersona(loadPersona(cfg, P_DIR)), // 每次取最新的 persona：热改即生效
        { chatKey },
      ),
      rewrite: (draft, intercept) => wakeSafe(chatKey, buildPrompt(cfg, batch, { personaDir: P_DIR, chatKey, draft, intercept }), {
        batchId: `${info.batchId}-rw`,
        msgs: batch.length,
        must: Boolean(mustMsg.must),
        attachments,
        rewrite: true, // 豁免最小间隔（紧跟首调必 <20s）。不带 hadTier2：tier2 退避首调已结算，不重复
      }),
      rewriteEnabled: cfg.rewrite?.enabled !== false,
      text: r.content,
      log: (m) => log('patrol', `batch=${info.batchId} ${m}`),
    });
    log('patrol', `batch=${info.batchId} msgs=${batch.length} → 出站 ${out.action}（${r.modelMs}ms）`);
    // S3.1：鱼的回复也记便签（sent 才记——[SILENT]/被审计丢弃的不进，否则它看不到自己说过什么）。
    // 记 finalText：被拦后发的是重写版或机械降级版，便签要贴近实际说出去的话
    const noteKind = last.chatType === 'private' ? 'private' : 'group';
    const noteSent = () => appendNote(chatKey, noteKind, { from: cfg.botName || '鱼', uid: 'bot', text: finalText });
    if (out.action === 'sent') {
      noteSent();
    } else if (out.action === 'defer') {
      // defer 补偿重试（2026-11-28）：限额窗口满的批次此前在这里被直接废弃——"错峰延后，不丢"是
      // outbox 轮询时代的语义，切除 outbox 后没人重发，当天静默丢了 7 条高峰回复。现排入延迟重试
      // （90s / 150s 两档，lib/deliver.mjs），窗口滑走即发出；耗尽才丢弃。fire-and-forget：不阻塞
      // flush handler，timer 已 unref 不挂住进程退出。重试不带 rewriteable：这条链路里没人接 intercepted
      log('patrol', `batch=${info.batchId} 限额窗口满，已排入延迟重试`);
      scheduleDeferRetry({
        process: guardProcess(outMeta),
        text: finalText,
        log: (m) => log('patrol', m),
        tag: ` batch=${info.batchId}`,
        onDone: (res) => {
          if (res.action === 'sent') { noteSent(); return; }
          // 延迟重试耗尽（诚实丢弃）：batchId 记进控制台可读的旁路文件——唤醒记录按 batchId 合并标
          // "未送达"，否则控制台看着像已回、群里其实没有这条（2026-12-13 主人报告的现象）
          if (res.action === 'dropped') {
            try { recordUndelivered(UNDELIVERED_PATH, { batchId: info.batchId, chat: chatKey }); } catch { /* 留痕失败不影响主流程 */ }
            log('patrol', `batch=${info.batchId} 这条回复最终没有送达（已记入控制台「未送达」）`);
          }
        },
      });
    }
  });
  // S2.13 兜底：60 秒扫一次，队首滞留超 bufferStaleMs 的强制 flush（WS 断流不憋死消息）
  setInterval(() => patrolPeers.sweep(), 60_000).unref();
  log('boot', `patrol 已启用：batchWindow=${cfg.patrol?.batchWindowMs ?? 5000}ms mustWindow=${cfg.patrol?.mustWindowMs ?? 1500}ms model=${DIRECT ? cfg.glmDirect.model : (cfg.patrol?.model?.modelId ?? '(未配)')} transport=${DIRECT ? `direct（${cfg.glmDirect.reasoningEffort ?? 'low'}）` : 'app-server'} maxDailyWakes=${cfg.patrol?.maxDailyWakes ?? 100}`);
}

const inbound = createInbound(cfg, onebot, patrolPeers);
const outbound = createOutbound(cfg, onebot, inbound.state);

// 出口质量闸（2026-12-22，wake/reply-guard.mjs）：出站包装——进入出站链的整条回复先剥入站占位回声，
// 再过规则表（判定留痕 logs/reply-guard.jsonl）。首稿、打回重写版、延迟重试、/outbound/test 四条链路
// 都从这一个包装走，判定口径一致。
// 12-22 泄漏事故补丁：入站占位（[图片: 下载失败] 这类）被她模仿着输出、字面漏进群里——剥除后再判再发
// （入站专用标记只属于入站侧，她的输出里出现就是回声；[表情: …] 是出站发图通道，不剥）。
// 12-23 旁路改稿：dirty 且开关开着时另发一次改稿请求（用她自己的内胆），改后重判，最多 2 遍，
// 改不动就发当前稿（fail-open）。开关默认关——启用等观察期数据，主人拍板（config.replyGuard.rewrite.enabled）
const guardProcess = (baseMeta) => async (text, extra) => {
  const meta = extra ? { ...baseMeta, ...extra } : baseMeta;
  const g = await guardedText({ text, meta, cfg });
  return outbound.processMessage({ text: g.text }, meta);
};
log('boot', '出口质量闸已挂：判定留痕 logOnly；旁路改稿开关默认关（config.replyGuard.rewrite.enabled，改配置不用重启）');
onebot.onEvent = (event) => inbound.handle(event);

// —— HTTP 服务：接收 ZCode 出站回调 ——
const server = createServer((req, res) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1_000_000) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', async () => {
    try {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200).end('ok');
        return;
      }
      // —— 控制台只读端点（接口契约 §5.2）：进程/缓冲/额度/模型快照。只读无副作用，不触发任何唤醒 ——
      if (req.method === 'GET' && req.url === '/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          pid: process.pid,
          uptimeMs: Math.round(process.uptime() * 1000),
          mode: 'file-bridge',
          patrol: {
            enabled: PATROL,
            toolsOk,
            napcatConnected: onebot.connected, // WS 已连上 NapCat = 鱼真正在线（控制台"鱼已上线"判定）
            peers: patrolPeers ? patrolPeers.size() : 0,
            buffers: patrolPeers ? patrolPeers.pending() : [],
            // 传输层标识（2026-12-12）：direct=直连 / app-server=经 ZCode。判断直连是否真生效看它，
            // 别只看配置文件（假部署教训：自洽 ≠ 生效）；direct 为探针结果；provider = 直连的是哪家供应商
            transport: DIRECT ? 'direct' : 'app-server',
            provider: DIRECT ? directProviderOf(cfg).id : null,
            direct: DIRECT ? { ...directState } : null,
            appServerAlive: DIRECT ? null : (wakeClient ? wakeClient.isAlive() : null),
            selfCheckModel: DIRECT ? null : selfCheckModel(), // 自检模型只属于工具面自检，直连下无意义
            // 联网搜索（2026-12-19）：{ enabled, usable, reason, today, lastError, lastKind, paused, blockedUntil, pauseReason }。
            // usable=false 时 reason 说明差在哪；paused=true 时 pauseReason 说明为什么暂停、到几点
            search: { ...searchState, ...(searchClient ? { ...searchClient.stats(), pauseReason: searchClient.available().reason } : {}) },
          },
          // 出口质量闸（2026-12-23）：{ enabled, rewrite: { enabled, maxAttempts, maxPerDay }, todayRewrites }——都是现读
          // config 的，控制台配置页的「出口质量闸」卡靠它显示适配器此刻认的开关。挂在顶层：它是出站侧的，不归巡逻
          replyGuard: guardStats(),
          quotas: {
            wakes: wakeStats ? wakeStats() : null, // { active, queued, dailyWakes, maxDailyWakes, privateWakes, privateMaxPerDay }
            says: outbound.stats(),                // { dailyCount, maxDailyTotal, roll }
          },
          health: {
            groups: [...healthLastSeen.keys()],
            stale: [...healthStale.entries()].filter(([, c]) => c > 0),
          },
          model: cfg.patrol?.model ?? null,
        }));
        return;
      }
      // —— 控制台测试发送（接口契约 §5.3 安全四条件缺一不可）：本机回环由 listen 保证；
      // X-Console-Token 必须匹配 config.console.token；chatKey 必须在白名单；走完整出站链。
      // dryRun 默认 true（四道闸全过后原路返回，不发送不扣额度）；显式 dryRun:false 才真发（计数、进聊天记录）
      if (req.method === 'POST' && req.url === '/outbound/test') {
        const token = String(req.headers['x-console-token'] ?? '');
        // 常量时间比较（2026-11-29 审计低危⑩）：普通 === 的耗时差异理论上可被逐位侧信道猜 token，
        // 本机回环实际风险极低，但换成标准写法零成本。长度先比（timingSafeEqual 要求等长）
        if (!cfg.console?.token || !tokensMatch(token, cfg.console.token)) {
          log('http', 'rejected /outbound/test: bad/missing x-console-token');
          res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_TOKEN"}');
          return;
        }
        let tBody;
        try { tBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
        catch { res.writeHead(400).end('bad json'); return; }
        const m = String(tBody.chatKey ?? '').match(/^(g|p):(\d+)$/);
        const isGroup = m?.[1] === 'g';
        const numId = m?.[2] ?? '';
        const allowed = Boolean(m) && (isGroup
          ? (cfg.allow.groups ?? []).includes(numId)
          : (cfg.allow.private ?? []).includes(numId));
        if (!allowed) {
          res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_CHAT_NOT_ALLOWED"}');
          return;
        }
        const text = typeof tBody.text === 'string' ? tBody.text : '';
        if (!text.trim() || text.length > 500) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_BAD_PARAM","field":"text"}');
          return;
        }
        const result = await guardProcess({
          chatType: isGroup ? 'group' : 'private',
          chatId: isGroup ? numId : null,
          userId: isGroup ? null : numId,
          source: 'console-test',
          dryRun: tBody.dryRun !== false,
        })(text);
        // reason 粗分桶（契约 §5.3 stage 枚举），控制台直接映射中文不解析文本
        const r = result.reason ?? '';
        const stage = /^audit/.test(r) ? 'audit'
          : /^banned/.test(r) ? 'banned_words'
          : /^limit-(window|replies|proactive)/.test(r) ? 'interval'
          : /^limit/.test(r) ? 'quota'
          : r ? 'other' : null;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: result.action === 'dry-run' || result.action === 'sent',
          action: result.action,
          reason: r || null,
          stage,
          segments: result.segments ?? null,
          emoji: result.emoji ?? null,
        }));
        return;
      }
      // —— 试聊台（2026-11-27，借鉴 MaiBot internal-chat：控制台网页直聊，人格调试用）——
      // 鉴权同 /outbound/test；直调 wakeClient.wakeOnce（绕过 safe 的 FIFO/限额——toolSelfCheck
      // probe 同款模式）。**完全隔离正式状态**：不进 chat.jsonl/wake.jsonl/便签/speak/限额，
      // 不走出站（无审计/OS 剥除——返回模型原始输出，调试要看真行为）；留痕走独立
      // logs/chat-test.jsonl（与正式 wake.jsonl 分账，成本核算不混）。与生产唤醒并发靠
      // sessionId 事件过滤隔离（app-server 既有机制）
      if (req.method === 'POST' && req.url === '/chat-test') {
        const token = String(req.headers['x-console-token'] ?? '');
        if (!cfg.console?.token || !tokensMatch(token, cfg.console.token)) {
          log('http', 'rejected /chat-test: bad/missing x-console-token');
          res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_TOKEN"}');
          return;
        }
        if (!wakeClient) {
          res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_NO_PATROL","message":"试聊台需要巡逻链路（patrol.enabled）——未启用巡逻时不可用"}');
          return;
        }
        let ctBody;
        try { ctBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
        catch { res.writeHead(400).end('bad json'); return; }
        const message = typeof ctBody.message === 'string' ? ctBody.message : '';
        if (!message.trim() || message.length > 500) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_BAD_PARAM","field":"message"}');
          return;
        }
        const history = Array.isArray(ctBody.history) ? ctBody.history : [];
        if (history.length > 40 || history.some((h) => !h || typeof h.text !== 'string' || h.text.length > 500)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"E_BAD_PARAM","field":"history"}');
          return;
        }
        const prompt = buildTestPrompt(cfg, history, message, { personaDir: fishpondDir(cfg, PKG_ROOT) });
        const t0 = Date.now();
        try {
          const r = await wakeClient.wakeOnce(prompt, { timeoutMs: 90_000 });
          const modelMs = Date.now() - t0;
          try {
            appendFileSync(join(ROOT_DIR, 'logs', 'chat-test.jsonl'), JSON.stringify({
              ts: new Date().toISOString(), message: message.slice(0, 200), reply: String(r.content ?? '').slice(0, 300), usage: r.usage ?? null,
            }) + '\n', 'utf8');
          } catch { /* 留痕失败不阻断试聊 */ }
          log('chat-test', `reply (${modelMs}ms) in=${r.usage?.inputTokens ?? '?'}tok out=${r.usage?.outputTokens ?? '?'}tok msg="${message.slice(0, 30)}"`);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, reply: String(r.content ?? ''), thinking: r.thinking ?? null, usage: r.usage ?? null, modelMs }));
        } catch (e) {
          log('chat-test', `failed: ${e.message}`);
          res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'E_WAKE', message: String(e.message ?? e).slice(0, 160) }));
        }
        return;
      }
      res.writeHead(404).end();
    } catch (e) {
      log('http', `error: ${e.stack ?? e.message}`);
      try { res.writeHead(500).end('internal error'); } catch { /* 已响应 */ }
    }
  });
});

// —— NapCat 事件流健康检查：每 2 分钟拉群最新消息，与去重表比对——
// 群里有新消息但从未经过入站（连续 2 轮）→ 事件流断流，告警（NapCat"假在线"故障，重启 NapCat 恢复）
// S2.5/D10 漏单主动补：断流确认后拉最近 10 条，去重后重放进站（补拉的消息天然 stale，
//   inbound 会打 stale 标记让模型知道不是实时的）。补拉不依赖 patrol——老链路同样受益
async function recoverGroup(gid) {
  try {
    const r = await onebot.action('get_group_msg_history', { group_id: Number(/^\d+$/.test(gid) ? gid : 0), count: 10 });
    const msgs = r?.data?.messages ?? [];
    let n = 0;
    for (const m of msgs) {
      if (!m?.message_id || dedupHas(m.message_id)) continue;
      n++;
      // 不 await：重放走完整入站判断链（白名单/去重/tier/节流），异常各自兜底
      inbound.handle({ ...m, message_type: 'group', post_type: 'message', group_id: Number(gid) }).catch(() => {});
    }
    if (n > 0) log('health', `群 ${gid} 断流补拉 recovered=${n}（已重放进站）`);
  } catch (e) {
    log('health', `群 ${gid} 补拉失败: ${e.message}`);
  }
}
const healthLastSeen = new Map();   // groupId -> 最新消息 id
const healthStale = new Map();      // groupId -> 连续漏单轮数
const healthFail = new Map();       // groupId -> 健康检查连续失败轮数（NapCat 失联告警用）
const healthFailSince = new Map();  // groupId -> 首次失败时间戳（告警里的"持续 X 分钟"）
setInterval(async () => {
  for (const gid of cfg.allow.groups) {
    try {
      const r = await onebot.action('get_group_msg_history', { group_id: Number(/^\d+$/.test(gid) ? gid : 0), count: 1 });
      const m = r?.data?.messages?.at(-1);
      if (!m?.message_id) continue;
      // NapCat 响应正常：清失联计数；若告警文件还在（上一段失联刚恢复）就撤掉并留一条日志
      if (healthFail.get(gid)) {
        healthFail.delete(gid);
        healthFailSince.delete(gid);
        if (clearNapcatAlarm(ROOT_DIR)) log('health', `群 ${gid} NapCat 恢复响应——失联告警文件已撤`);
      }
      const prev = healthLastSeen.get(gid);
      healthLastSeen.set(gid, m.message_id);
      if (prev && prev !== m.message_id && !dedupHas(m.message_id)) {
        const c = (healthStale.get(gid) ?? 0) + 1;
        healthStale.set(gid, c);
        if (c >= 2) {
          log('health', `警告: 群 ${gid} 有新消息未入站（事件流疑似断流，连续 ${c} 轮），建议重启 NapCat`);
          recoverGroup(gid); // D10：告警的同时把漏掉的消息补回来
        }
      } else {
        healthStale.set(gid, 0);
      }
    } catch (e) {
      log('health', `群 ${gid} 健康检查失败: ${e.message}`);
      // 连续 3 轮失败（≥6 分钟，超过 watchdog 的 2 分钟自愈窗口——watchdog 活着轮不到这里告警）
      // → 写/刷新包根的失联告警文件。watchdog 与 NapCat 一起死时，适配器是唯一活口，必须喊出来
      const c = (healthFail.get(gid) ?? 0) + 1;
      healthFail.set(gid, c);
      healthFailSince.set(gid, healthFailSince.get(gid) ?? Date.now());
      if (c >= 3) {
        writeNapcatAlarm(ROOT_DIR, { sinceTs: healthFailSince.get(gid), fails: c, watchdogAlive: watchdogAlive() });
        if (c === 3) log('health', `群 ${gid} 连续 ${c} 轮失联——已写包根告警文件（恢复后自动撤）`);
      }
    }
  }
  // 间隔参数化：FISH_HEALTH_INTERVAL_MS 测试注入（端到端实测告警用 5s），生产默认 2 分钟
}, Number(process.env.FISH_HEALTH_INTERVAL_MS) || 120_000).unref();

server.listen(cfg.listen.port, '127.0.0.1', () => {
  log('boot', `fish-adapter listening on 127.0.0.1:${cfg.listen.port} (mode=file-bridge)`);
  log('boot', `selfId=${cfg.onebot.selfId}`);
  log('boot', `whitelist groups=${JSON.stringify(cfg.allow.groups)} private=${JSON.stringify(cfg.allow.private)}`);
  ensureBridgeDirs(cfg); // inbox 留档目录保证存在（writeInboxFile 自带 ensure，双保险）
  // 老链路关闭（2026-11-20 用户拍板提前关）：outbox 轮询停——信箱任务已删、无生产者，patrol 秒回是唯一出站。
  // 回滚 = 恢复下面一行 startOutboxPolling + 重启（信箱任务书快照在 console/tasks-manual.json）
  // startOutboxPolling(cfg, (text, meta) => outbound.processMessage(text, meta));
  // inbox 留档 + 表情回收站 7 天滚动清理；运行日志 2MB 轮转：启动 10s 清一遍存量，之后每 6 小时一轮
  const housekeep = () => {
    sweepInboxArchive(cfg);
    sweepEmojiTrash(cfg);
    rotateOversizedLogs(cfg);
  };
  setTimeout(housekeep, 10_000).unref?.();
  setInterval(housekeep, 6 * 3600_000).unref?.();
  log('boot', '文件桥：仅 inbox 留档 + 存档滚动清理（inbox/表情回收站 7 天、运行日志 2MB 轮转）');
  onebot.start();
});

// —— 优雅退出 ——
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('boot', `${sig} received, shutting down`);
    wakeClient?.stop();
    onebot.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
