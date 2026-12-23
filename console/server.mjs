#!/usr/bin/env node
// 鱼缸控制台 · 服务端（项目A G3 骨架，方案 v2 §2/§6/§7/§10）
// 铁律落地：
//   · 只听 127.0.0.1:3201（内网 IP 物理连不上，验收 §11-4）
//   · 零依赖：node:http + 原生 fs，进程内除本机适配器(127.0.0.1:3200)外无任何网络请求（§11-15）
//   · 三态出口：文件不存在 = not_enabled（200，不是 404）；读失败 = degraded；正常 = ready（§6）
//   · Host 头校验（§11-5）+ 读 120/min 写 10/min 令牌桶 + CSP/nosniff
// 数据源：fish-adapter/logs/wake.jsonl（尾读 256KB）+ 适配器 /stats /health 代理；
//   chat 日志改读按日切片 logs/chat/<日>.jsonl（2026-11-29 切片防线，统计逻辑在 chat-slices.mjs：
//   每文件 (mtimeMs,size) 双键缓存——轮询路径不整文件读，只有变化后的单次重算才碰全文；
//   旧 chat.jsonl 迁移后冻结，仅考古）
import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { execFile, execFileSync, spawn as childSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync, openSync, readSync, closeSync, writeFileSync, unlinkSync, renameSync, mkdirSync, readdirSync, appendFileSync, existsSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import { fillPlaceholders } from '../fish-adapter/lib/placeholder.mjs';
import { createDirectClient } from '../fish-adapter/wake/direct.mjs';
import { DIRECT_PROVIDERS, SEARCH_PROVIDERS, SEARCH_PROVIDER_IDS, directBaseUrlOf, directProviderOf, resolveSearchProvider } from '../fish-adapter/wake/providers.mjs';
import { createSearchClient } from '../fish-adapter/wake/search.mjs';
import { prepareTaskRun, checkTaskStray, tasksOverlap } from './task-guard.mjs';
import { runDiaryDirect, extractChatLines } from './diary-direct.mjs';
import { applyLearnResult, collectLearnMaterial, memoryFactsOf, mergeLearnResult, runLearnDirect } from './learn-direct.mjs';
import { sliceDates, sliceLineCount, readLearnerCursor, writeLearnerCursor, backlogOf, clampCursor } from './chat-slices.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = dirname(HERE);
const PORT = 3201;
const ADAPTER_BASE = 'http://127.0.0.1:3200';
const WAKE_LOG = join(PKG_ROOT, 'fish-adapter', 'logs', 'wake.jsonl');
const UNDELIVERED_FILE = join(PKG_ROOT, 'fish-adapter', 'state', 'undelivered.json'); // 延迟重试耗尽的 batchId 留痕（适配器写，这里读——唤醒记录按它标"未送达"）
const WAKE_TRACE = join(PKG_ROOT, 'fish-adapter', 'logs', 'wake-trace.jsonl'); // 思维链 trace（wake/safe.mjs 落盘）
const ADAPTER_CFG = join(PKG_ROOT, 'fish-adapter', 'config.json');
const ADAPTER_DIR = join(PKG_ROOT, 'fish-adapter');
const FISHPOND = join(PKG_ROOT, 'fishpond');
const CORE_MD = join(FISHPOND, 'memory', 'core.md');
const VOCAB_JSON = join(FISHPOND, 'memory', 'vocab.json');
const REMOVE_QUEUE = join(FISHPOND, 'memory', 'remove-queue.json'); // G5b 删除提案队列（小数组，原子重写——批准执行/驳回撤销都要移走条目，追加式 jsonl 做不了）
const CONFIG_PATH = join(ADAPTER_DIR, 'config.json');
const CONFIG_BACKUP_DIR = join(ADAPTER_DIR, 'backups');
const PS_ONLINE = join(PKG_ROOT, 'napcat', 'fish-online.ps1');
const PS_OFFLINE = join(PKG_ROOT, 'napcat', 'fish-offline.ps1');
const EMOJIS_DIR = join(FISHPOND, 'emojis');
const EMOJI_INDEX = join(EMOJIS_DIR, 'index.json');
const SPEAK_LOG = join(FISHPOND, 'logs', 'speak.jsonl'); // recordSpeak 写鱼缸领地（fishpond/logs），不是适配器目录——2026-11-21 修正路径错位
const EMOJI_NAME_RE = /^[\w\u4e00-\u9fa5-]{1,40}\.(png|jpe?g|gif|webp)$/i;
const PERSONA_PATH = join(FISHPOND, 'persona.md'); // 人格卡（主人创作，唤醒时全文内嵌——与 core.md 记忆闸门是两回事）

// 业务错误（带 HTTP 状态码，route 的 catch 会按它回）
function httpErr(httpStatus, code, message) {
  return Object.assign(new Error(message), { httpStatus, errorCode: code });
}

// —— 删除提案队列读写（G5b）——
function readRemoveQueue() {
  try {
    const a = JSON.parse(readFileSync(REMOVE_QUEUE, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch { return []; } // 无文件/损坏按空队（提案可重提，代价低）
}
function writeRemoveQueue(list) {
  try {
    mkdirSync(dirname(REMOVE_QUEUE), { recursive: true });
    const tmp = REMOVE_QUEUE + '.tmp';
    writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
    renameSync(tmp, REMOVE_QUEUE);
  } catch (e) {
    throw httpErr(500, 'E_IO', `提案队列写入失败：${e.message}`);
  }
}

// ── 令牌桶限流（内存，本机单用户不区分来源）──
const buckets = new Map(); // key -> { tokens, last }
function allow(key, capacity, refillPerSec) {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: capacity, last: now };
  b.tokens = Math.min(capacity, b.tokens + ((now - b.last) / 1000) * refillPerSec);
  b.last = now;
  if (b.tokens < 1) { buckets.set(key, b); return false; }
  b.tokens -= 1;
  buckets.set(key, b);
  return true;
}

// ── jsonl 尾读：从文件尾部取最多 maxBytes，丢弃可能截断的首行，坏行跳过 ──
function readJsonlTail(path, maxBytes = 256 * 1024) {
  let fd = null;
  try {
    const st = statSync(path);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, len, st.size - len);
    closeSync(fd); fd = null;
    let text = buf.toString('utf8');
    if (st.size > maxBytes) text = text.replace(/^[^\n]*\n/, '');
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try { rows.push(JSON.parse(t)); } catch { /* 坏行跳过：一行坏不带崩整页 */ }
    }
    return { state: 'ready', rows, partial: st.size > maxBytes };
  } catch (e) {
    if (fd !== null) try { closeSync(fd); } catch { /* double fail */ }
    if (e.code === 'ENOENT') return { state: 'not_enabled', rows: [] };
    return { state: 'degraded', rows: [], error: String(e.message ?? e) };
  }
}

// ── 适配器代理（本机回环，唯一允许的网络出口）──
function fetchAdapter(path, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = httpGet(ADAPTER_BASE + path, { timeout: timeoutMs }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let body = s;
        try { body = JSON.parse(s); } catch { /* /health 是纯文本 ok */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// ── 脱敏（v2 §9 S3）：QQ 号/群号默认尾 4 位，hover 看 full（服务端出口统一做，前端不二次脱敏）──
function maskChat(chatKey) {
  const k = String(chatKey ?? '');
  const m = k.match(/^(g|p):(\d+)$/);
  if (!m) return { kind: 'other', display: k || '—', full: k };
  const digits = m[2];
  return {
    kind: m[1] === 'g' ? 'group' : 'private',
    display: (m[1] === 'g' ? '群…' : '私…') + digits.slice(-4),
    full: k,
  };
}

// ── 今日口径：wake.jsonl 的 ts 是 ISO 字符串，按本地日过滤（控制台给人看，用本地日）──
// 2026-11-27 统一补零：日记文件名约定补零（2027-01-05.md），此前这里不补零生成 2027-1-5.md
// 永不命中 → "今日已写"短路在单数字月日失效（明年 1 月起重复触发）。全文件唯一日期口径。
function localDay(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readAdapterCfgSafe() {
  try { return JSON.parse(readFileSync(ADAPTER_CFG, 'utf8')); } catch { return {}; }
}

// 未送达的 batchId 集合（延迟重试耗尽的留痕；文件不存在/坏 = 没有未送达）。读到的是历史事实——
// batchId 对上号的唤醒行在页面上标"未送达"，统计里从"已回"里拆出来单列
function readUndeliveredIds() {
  try {
    const list = JSON.parse(readFileSync(UNDELIVERED_FILE, 'utf8'));
    return new Set(Array.isArray(list) ? list.map((x) => x.batchId).filter(Boolean) : []);
  } catch { return new Set(); }
}

// ── GET /api/health：自身 + 适配器判活（代理 /stats，失败回落 /health）──
async function apiHealth() {
  const t0 = Date.now();
  const stats = await fetchAdapter('/stats', 2500);
  if (stats && stats.status === 200 && stats.body && stats.body.ok) {
    const d = stats.body;
      return {
        adapter: {
          online: true, ms: Date.now() - t0, pid: d.pid, uptimeMs: d.uptimeMs, mode: d.mode,
          patrol: d.patrol, quotas: d.quotas, health: d.health,
          // 出口质量闸的运行态（适配器现读的开关 + 今日改稿数）。没带这段代码的适配器没有这个字段 → undefined，
          // 序列化时自动消失，页面据此提示"要先重启适配器"
          replyGuard: d.replyGuard,
        },
      };
  }
  const h = await fetchAdapter('/health', 1500);
  return { adapter: { online: Boolean(h && h.status === 200 && String(h.body).trim() === 'ok'), ms: Date.now() - t0 } };
}

// ── GET /api/overview：今日 KPI + 今日小时桶 + 最近 10 条流水（wake.jsonl 尾读）──
async function apiOverview() {
  const cfg = readAdapterCfgSafe();
  const [wake, stats] = [readJsonlTail(WAKE_LOG), await fetchAdapter('/stats', 2500)];
  const out = { day: localDay(new Date()), botName: cfg.botName ?? '鱼' };

  if (wake.state !== 'ready') {
    out.wake = { state: wake.state, error: wake.error ?? null };
  } else {
    const today = localDay(new Date());
    const rows = wake.rows.filter((r) => localDay(r.ts) === today);
    const undel = readUndeliveredIds();
    const by = (res) => rows.filter((r) => r.result === res);
    const sent = by('sent'), silent = by('silent');
    const timeouts = by('timeout'), errors = by('error'), skipped = by('skipped');
    const tok = { input: 0, output: 0, cacheRead: 0 };
    for (const r of rows) {
      const u = r.usage ?? {};
      tok.input += u.inputTokens ?? 0;
      tok.output += u.outputTokens ?? 0;
      tok.cacheRead += u.cacheReadTokens ?? 0;
    }
    // 今日小时桶（0 点起，轴 0-23；柱子只画真唤醒——skipped 没花钱不算工作量）
    const hourly = new Array(24).fill(0);
    for (const r of rows) {
      if (r.result === 'skipped') continue;
      const d = new Date(r.ts);
      if (!Number.isNaN(d.getTime())) hourly[d.getHours()]++;
    }
    out.wake = {
      state: 'ready',
      counts: {
        wakes: rows.length - skipped.length, skipped: skipped.length,
        sent: sent.length, silent: silent.length,
        undelivered: rows.filter((r) => r.result === 'sent' && undel.has(r.batchId)).length,
        timeout: timeouts.length, error: errors.length,
        speakRate: sent.length + silent.length > 0 ? Math.round((sent.length / (sent.length + silent.length)) * 100) : null,
        lines: sent.reduce((a, r) => a + (r.lines ?? 0), 0),
      },
      tokens: tok,
      taskTokens: taskUsageForDay(localDay(new Date())), // 学习/日记任务今日 token（独立流水，合并展示）
      hourly,
      // 最近流水取全量尾部（不限今日）——冷启动日鱼还没说话时，昨天的记录也是有效信息
      recent: wake.rows.slice(-10).reverse().map((r) => ({
        ts: r.ts, chat: maskChat(r.chatKey), msgs: r.msgs ?? 0, result: r.result,
        reason: r.reason ?? null, modelMs: r.modelMs ?? null, lines: r.lines ?? null,
        undelivered: r.result === 'sent' && undel.has(r.batchId),
        searchGranted: r.searchGranted === true, search: Number.isInteger(r.search) ? r.search : 0, // 联网搜索（2026-12-19），口径同 maskWakeRow
      })),
    };
  }

  // 额度/队列：适配器在线才有（离线 = 该块降级显示 —，不是错误）
  if (stats && stats.status === 200 && stats.body && stats.body.ok) {
    const d = stats.body;
    out.adapter = { online: true, quotas: d.quotas, patrol: d.patrol };
  } else {
    out.adapter = { online: false };
  }
  out.silentHours = cfg.patrol?.silentHours ?? { start: '01:00', end: '07:00' };
  return out;
}

// ── GET /api/wakes?date=&chat=&result=：工作日志列表（G4）──
// wake.jsonl 只落元数据（审计红线本体不动）；prompt/thinking/reply 落在独立旁路文件 wake-trace.jsonl
// （2026-11-22 施法事故后加，见 /api/wakes/trace）——展开区按需二次请求该文件，列表本身仍零内容字段
function normDate(s) {
  const m = String(s ?? '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return localDay(new Date());
  return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`; // 与 localDay 同款补零格式（两套策略并存曾让单数字月日比较失配）
}
function maskWakeRow(r, undel) {
  return {
    ts: r.ts, batchId: r.batchId ?? null, chat: maskChat(r.chatKey),
    msgs: r.msgs ?? 0, result: r.result, reason: r.reason ?? null,
    waitMs: r.waitMs ?? null, modelMs: r.modelMs ?? null,
    lines: r.lines ?? null, usage: r.usage ?? null, error: r.error ?? null,
    dropped: r.dropped === true,
    undelivered: r.result === 'sent' && undel != null && undel.has(r.batchId), // 延迟重试耗尽：控制台显示像已回、群里其实没有
    // 联网搜索（2026-12-19）：searchGranted = 这一轮的请求带了搜索工具（适配器只在授予时记）；search = 真的搜了几次。
    // 查询词不进这里，只在 trace
    searchGranted: r.searchGranted === true, search: Number.isInteger(r.search) ? r.search : 0,
  };
}
function apiWakes(q) {
  const wake = readJsonlTail(WAKE_LOG, 512 * 1024);
  if (wake.state !== 'ready') return { wake: { state: wake.state, error: wake.error ?? null } };
  const date = normDate(q.get('date'));
  const chat = q.get('chat') || '';
  const result = q.get('result') || '';
  const dayRows = wake.rows.filter((r) => localDay(r.ts) === date);
  const undel = readUndeliveredIds();
  const chats = [...new Set(dayRows.map((r) => String(r.chatKey)))].sort();
  let rows = dayRows;
  if (chat) rows = rows.filter((r) => String(r.chatKey) === chat);
  if (result) rows = rows.filter((r) => r.result === result);
  rows = [...rows].reverse(); // 最新在上
  return {
    wake: {
      state: 'ready', date, chats: chats.map(maskChat), total: rows.length,
      partial: wake.partial, // 尾读截断标志：数据量大时早期历史可能不全（诚实标注）
      rows: rows.map((r) => maskWakeRow(r, undel)),
    },
  };
}

// ── GET /api/wakes/trace?batchId=：单次唤醒思维链（G-wk，2026-11-22 施法事故后加）──
// wake-trace.jsonl 由适配器 wake/safe.mjs 落盘：{ts, batchId, chatKey, result, prompt, thinking, reply, usage, ...}
// 按需尾读按 batchId 匹配取最后一条（重试场景同名多行）；审计红线本体不变（wake.jsonl/audit.log 仍不落原文）
function apiWakesTrace(q) {
  const batchId = String(q.get('batchId') ?? '').trim();
  if (!batchId) throw httpErr(400, 'E_BAD_PARAM', 'batchId 必填');
  const r = readJsonlTail(WAKE_TRACE, 2 * 1024 * 1024);
  if (r.state !== 'ready') return { state: r.state, trace: null };
  const hit = r.rows.filter((x) => x && x.batchId === batchId).pop();
  if (!hit) return { state: 'not_found', trace: null };
  return { state: 'ready', trace: hit };
}

// reason 前缀 → 桶（拦截分桶，契约 §6.2 语义按实际前缀实现）
// 任务 token 流水聚合（按本地日过滤）：学习/日记每次运行 done 时由 finish() 追加一行到 task-usage.jsonl
function taskUsageForDay(date) {
  const agg = { input: 0, output: 0, cacheRead: 0, runs: 0, detail: { learn: 0, diary: 0, selfcheck: 0 } };
  const r = readJsonlTail(TASK_USAGE, 256 * 1024);
  if (r.state !== 'ready') return agg;
  for (const row of r.rows) {
    if (!row || !row.usage || localDay(row.ts) !== date) continue; // 无 usage 行（error 审计行，2026-11-28 起流水也记 error）不进 token 统计
    const u = row.usage;
    agg.input += u.inputTokens ?? 0;
    agg.output += u.outputTokens ?? 0;
    agg.cacheRead += u.cacheReadTokens ?? 0;
    agg.runs++;
    if (row.kind === 'learn' || row.kind === 'diary' || row.kind === 'selfcheck') agg.detail[row.kind]++;
  }
  return agg;
}

function reasonBucket(reason) {
  const s = String(reason ?? '');
  if (s === 'silent-hours') return 'silent_hours';
  if (s.startsWith('circuit-open')) return 'circuit_open';
  if (s.startsWith('limit-daily-wakes')) return 'quota_wake';
  if (s.startsWith('limit-private-per-day')) return 'quota_private';
  if (s.startsWith('min-interval')) return 'interval';
  return 'other';
}

// ── GET /api/wakes/stats?date=：当日聚合（G4，口径写死防自我欺骗——v2 §5.2）──
// 说话率分母不含 timeout/skipped（那是"没问成"不是"她不说"）；平均响应排除 timeout（否则被 90s 拉爆）；
// 段数均值仅统计 sent
function apiWakeStats(q) {
  const wake = readJsonlTail(WAKE_LOG, 512 * 1024);
  if (wake.state !== 'ready') return { wake: { state: wake.state, error: wake.error ?? null } };
  const date = normDate(q.get('date'));
  const rows = wake.rows.filter((r) => localDay(r.ts) === date);
  const by = (res) => rows.filter((r) => r.result === res);
  const sent = by('sent'), silent = by('silent'), timeouts = by('timeout'), errors = by('error'), skipped = by('skipped');
  const measured = rows.filter((r) => r.result !== 'timeout' && Number.isFinite(r.modelMs)); // 均值排除 timeout
  const tok = { input: 0, output: 0, cacheRead: 0 };
  for (const r of rows) {
    const u = r.usage ?? {};
    tok.input += u.inputTokens ?? 0;
    tok.output += u.outputTokens ?? 0;
    tok.cacheRead += u.cacheReadTokens ?? 0;
  }
  const taskTok = taskUsageForDay(date); // 学习/日记任务的 token（独立流水，合并展示）
  const buckets = {};
  for (const r of skipped) {
    const b = reasonBucket(r.reason);
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  const hourly = new Array(24).fill(0);
  for (const r of rows) {
    if (r.result === 'skipped') continue;
    const d = new Date(r.ts);
    if (!Number.isNaN(d.getTime())) hourly[d.getHours()]++;
  }
  return {
    wake: {
      state: 'ready', date,
      counts: {
        wakes: rows.length - skipped.length, skipped: skipped.length,
        sent: sent.length, silent: silent.length, timeout: timeouts.length, error: errors.length,
        speakRate: sent.length + silent.length > 0 ? Math.round((sent.length / (sent.length + silent.length)) * 100) : null,
        avgModelMs: measured.length ? Math.round(measured.reduce((a, r) => a + r.modelMs, 0) / measured.length) : null,
        avgLines: sent.length ? Math.round((sent.reduce((a, r) => a + (r.lines ?? 0), 0) / sent.length) * 10) / 10 : null,
      },
      tokens: tok, taskTokens: taskTok, buckets, hourly,
      // 联网搜索（2026-12-19）：当日授予了几轮、真的搜了几次。事后核对"群友的轮次没被授予"：授予数不应超过主人的轮数
      search: {
        granted: rows.filter((r) => r.searchGranted === true).length,
        searches: rows.reduce((a, r) => a + (Number.isInteger(r.search) ? r.search : 0), 0),
      },
    },
  };
}

// GET /api/models：可选模型列表（配置页下拉数据源）。
// 两个来源合并：① 用户 provider_config.json 的按量 api-key 条目（含 key，白名单提取，key 类字段根本不进返回对象）
// ② ZCode 内置 zcode-builtin.json 的 account: 订阅型条目（无 key，认证走登录 JWT；模型在 builtinModelIds）
//    ——路径从 patrol.cliPath 推导（resources/config/provider/），读不到则静默回退只出按量
function apiModels() {
  let pc;
  try { pc = JSON.parse(readFileSync(join(homedir(), '.zcode', 'v2', 'provider_config.json'), 'utf8')).config; }
  catch { return { providers: [], source: 'unavailable（读不到 ZCode provider 配置，可手填）' }; }
  const byId = new Map((pc.providerConfigRules?.providerRules ?? []).map((r) => [r.providerId, r]));
  const order = Array.isArray(pc.providerOrder) ? pc.providerOrder : [...byId.keys()];
  const providers = order.filter((id) => byId.has(id)).map((id) => {
    const r = byId.get(id);
    return { providerId: r.providerId, name: r.providerName ?? r.providerId, models: Array.isArray(r.config?.modelOrder) ? r.config.modelOrder : [] };
  });
  // 订阅型（account: 前缀）：登录态是否可用只看凭据文件有没有该字段名，字段值绝不读取
  let credentialOk = false;
  try { credentialOk = Object.prototype.hasOwnProperty.call(JSON.parse(readFileSync(join(homedir(), '.zcode', 'v2', 'credentials.json'), 'utf8')), 'zcodejwttoken'); } catch { /* 未登录 */ }
  let planCount = 0;
  try {
    const cliPath = String(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).patrol?.cliPath ?? '');
    const builtinPath = join(dirname(dirname(cliPath)), 'config', 'provider', 'zcode-builtin.json');
    const builtin = JSON.parse(readFileSync(builtinPath, 'utf8')).config?.providerConfigRules?.providerRules ?? [];
    const seen = new Set(providers.map((p) => p.providerId));
    for (const r of builtin) {
      if (!String(r.providerId ?? '').startsWith('account:')) continue;
      if (r.config?.visibility === 'hidden' || r.visibility === 'hidden' || seen.has(r.providerId)) continue;
      const models = Array.isArray(r.config?.builtinModelIds) ? r.config.builtinModelIds : [];
      if (!models.length) continue;
      providers.push({ providerId: r.providerId, name: r.providerName ?? r.providerId, models, plan: true, mode: r.config?.access?.mode ?? null, credentialOk });
      planCount++;
    }
  } catch { /* builtin 读不到 → 只有按量，现状回退 */ }
  return { providers, source: planCount ? `ZCode provider_config + ${planCount} 个订阅型` : 'ZCode provider_config' };
}

// ── 适配器 POST 代理（G7 测试发送用：控制台持有 console.token，前端绝不直连 3200）──
function fetchAdapterPost(path, body, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    let token = '';
    try { token = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).console?.token ?? ''; } catch { /* 读不到就空 */ }
    const data = JSON.stringify(body ?? {});
    const req = httpRequest(ADAPTER_BASE + path, {
      method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-console-token': token },
    }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(s) }); } catch { resolve({ status: res.statusCode, body: s }); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(data);
    req.end();
  });
}

// POST /api/send/preview（dryRun 干跑）与 /api/send（真发）：代理到适配器 /outbound/test，
// 走完整出站链（禁词→审计→限额→分段）——适配器离线整块降级，绝不退化成控制台直连 NapCat
async function apiSendProxy(body, dryRun) {
  const chatKey = String(body.chatKey ?? '');
  const text = typeof body.text === 'string' ? body.text : '';
  if (!/^(g|p):\d+$/.test(chatKey)) throw httpErr(400, 'E_BAD_PARAM', 'chatKey 必须是 g:<群号> 或 p:<QQ号>');
  if (!text.trim() || text.length > 500) throw httpErr(400, 'E_BAD_PARAM', '内容 1~500 字');
  const st = await fetchAdapter('/stats', 2000);
  if (!(st && st.status === 200 && st.body?.ok)) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器离线——测试发送不可用（控制台绝不直连 NapCat）');
  const r = await fetchAdapterPost('/outbound/test', { chatKey, text, dryRun });
  if (!r) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器 /outbound/test 无响应');
  // 适配器的结构化拒绝（403 白名单外 / 400 参数 / 403 token）原样透传，别包成 502 丢真实原因
  if (typeof r.body === 'object' && r.body !== null && r.body.ok === false) {
    return { dryRun, httpStatus: r.status, ...r.body };
  }
  if (r.status !== 200) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器 /outbound/test 异常响应');
  return { dryRun, ...r.body };
}

// POST /api/chat-test：试聊台代理（2026-11-27，借鉴 MaiBot internal-chat——人格调试用，
// 适配器侧完全隔离正式状态：不进聊天记录/额度/便签，返回模型原始输出含思考过程）。
// 超时 120s（thinking 模型出得慢，前端同款放宽）
async function apiChatTest(body) {
  const message = typeof body.message === 'string' ? body.message : '';
  if (!message.trim() || message.length > 500) throw httpErr(400, 'E_BAD_PARAM', 'message 必填，1~500 字');
  const history = Array.isArray(body.history) ? body.history : [];
  if (history.length > 40 || history.some((h) => !h || typeof h.text !== 'string' || h.text.length > 500)) {
    throw httpErr(400, 'E_BAD_PARAM', 'history 最多 40 条、每条 ≤500 字');
  }
  const st = await fetchAdapter('/stats', 2000);
  if (!(st && st.status === 200 && st.body?.ok)) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器离线——试聊台不可用');
  const r = await fetchAdapterPost('/chat-test', { history, message }, 120_000);
  if (!r) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器 /chat-test 无响应（模型出得慢？等一会再试）');
  // 适配器的结构化拒绝（403 token / 400 参数 / 409 无巡逻 / 502 wake 失败）原样透传
  if (typeof r.body === 'object' && r.body !== null && r.body.ok === false) {
    throw httpErr(r.status === 403 ? 403 : 502, r.body.code ?? 'E_ADAPTER', String(r.body.message ?? '试聊被适配器拒绝'));
  }
  if (r.status !== 200) throw httpErr(502, 'E_ADAPTER_DOWN', '适配器 /chat-test 异常响应');
  return r.body;
}

// GET /api/send/sessions：白名单会话（脱敏展示，值为完整 key）
function apiSendSessions() {
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { /* 空表 */ }
  const mk = (keys, kind) => (keys ?? []).map((k) => ({ key: `${kind}:${k}`, label: (kind === 'g' ? '群…' : '私…') + String(k).slice(-4), kind }));
  return { sessions: [...mk(cfg.allow?.groups, 'g'), ...mk(cfg.allow?.private, 'p')] };
}
// 字段白名单（v2 §8.1）：不在表里的 PATCH 一律 403 E_FORBIDDEN_POLICY——顺带挡住
// "改零工具黑名单/allowAllWhenEmpty/bridge.mode" 等红线字段（它们根本不进表）。
// 除 secret 外全部需重启生效（适配器是启动读一次的快照）——唯一的例外是出口质量闸（replyGuard.*）：
// 适配器现读 config，应用后下一轮回复就按新设置走（见下）。
const SCHEMA = {
  'botName': { type: 'string', max: 20 },
  'ownerQQ': { type: 'string', max: 20 },
  'allow.groups': { type: 'qq-list' },
  'allow.private': { type: 'qq-list' },
  'identity.names': { type: 'str-list', maxItems: 10 },
  'identity.blockPhrases': { type: 'str-list', maxItems: 50 },
  'patrol.maxDailyWakes': { type: 'int', min: 1, max: 1000 },
  'patrol.wakeTimeoutMs': { type: 'int', min: 10000, max: 300000 },
  'patrol.minWakeIntervalMs': { type: 'int', min: 0, max: 600000 },
  'patrol.batchWindowMs': { type: 'int', min: 1000, max: 60000 },
  'patrol.mustWindowMs': { type: 'int', min: 500, max: 10000 },
  'patrol.maxBufferPerPeer': { type: 'int', min: 5, max: 100 },
  'patrol.silentHours.start': { type: 'hhmm' },
  'patrol.silentHours.end': { type: 'hhmm' },
  'patrol.model.providerId': { type: 'string', max: 60 },
  'patrol.model.modelId': { type: 'string', max: 60 },
  'patrol.model.reasoningLevel': { type: 'enum', values: ['low', 'medium', 'high'] },
  'tasks.learnModel.providerId': { type: 'string', max: 60 },
  'tasks.learnModel.modelId': { type: 'string', max: 60 },
  'tasks.learnModel.reasoningLevel': { type: 'enum', values: ['low', 'medium', 'high'] },
  'tasks.diaryModel.providerId': { type: 'string', max: 60 },
  'tasks.diaryModel.modelId': { type: 'string', max: 60 },
  'tasks.diaryModel.reasoningLevel': { type: 'enum', values: ['low', 'medium', 'high'] },
  'tasks.selfCheckModel.providerId': { type: 'string', max: 60 },
  'tasks.selfCheckModel.modelId': { type: 'string', max: 60 },
  'tasks.selfCheckModel.reasoningLevel': { type: 'enum', values: ['low', 'medium', 'high'] },
  // 唤醒链路（2026-12-12 直连）：开关、供应商、直连的密钥 / 地址 / 模型与档位都可在页面上改。密钥走和 NapCat
  // 令牌同一条 secret 路径（回显永远是掩码，掩码值 = 不改），并且落盘前要真调一次接口（见 probeDirect）——填错的
  // 密钥当场被拦，不会等到重启适配器后发现她不说话。
  // provider / 档位的合法取值、地址的规则见 wake/providers.mjs（供应商档案，与适配器共用一份）
  'glmDirect.enabled': { type: 'bool' },
  'glmDirect.provider': { type: 'enum', values: Object.keys(DIRECT_PROVIDERS) },
  'glmDirect.model': { type: 'string', max: 60 },
  'glmDirect.reasoningEffort': { type: 'string', max: 20 }, // 取值按供应商校验（自定义供应商不传档位）
  'glmDirect.apiKey': { type: 'secret' },
  'glmDirect.baseUrl': { type: 'string', max: 300 }, // 规则见 checkDirectBaseUrl：https，或本机回环的 http
  // 联网搜索（2026-12-19 主人专属；当晚搜索与对话分家）：开关、走哪家、引擎、额度都可在页面上改。provider 没填 = 跟随
  // 对话供应商，取值与"哪家的搜索用哪家的密钥"见 wake/providers.mjs 的 SEARCH_PROVIDERS。apiKey 是搜索专用的密钥
  // （回显掩码；空串 = 清空，回落到对话密钥）——没填而搜索与对话不是同一家时，适配器会警告并禁用。引擎的合法取值按
  // 搜索服务商校验（见 apiPatchConfig）。search.baseUrl 不在表里——一般不用填，走中转才手改 config
  'search.enabled': { type: 'bool' },
  'search.provider': { type: 'enum', values: SEARCH_PROVIDER_IDS },
  'search.apiKey': { type: 'secret' },
  'search.engine': { type: 'string', max: 30 },
  'search.maxPerDay': { type: 'int', min: 1, max: 500 },
  'search.maxPerWake': { type: 'int', min: 1, max: 3 },
  'search.maxResults': { type: 'int', min: 1, max: 10 },
  'search.maxSnippetChars': { type: 'int', min: 100, max: 1000 },
  // 出口质量闸（2026-12-22 判定留痕，12-23 旁路改稿）：判定开关 / 改稿开关 / 改稿遍数可在页面上改。这三项是适配器
  // 现读 config 的（wake/reply-guard.mjs），应用后即时生效、不用重启——与其它字段的"重启后生效"不同，提示见 apiPatchConfig。
  // enabled 不写 = 开；rewrite.enabled 不写 = 关（改稿要主人看观察期数据后拍板）；遍数与适配器同一口径 1~3
  'replyGuard.enabled': { type: 'bool' },
  'replyGuard.rewrite.enabled': { type: 'bool' },
  'replyGuard.rewrite.maxAttempts': { type: 'int', min: 1, max: 3 },
  'private.maxPerDay': { type: 'int', min: 1, max: 200 },
  'maintenance.pruneAfterMin': { type: 'int', min: 5, max: 1440 },
  'maintenance.activeGraceMin': { type: 'int', min: 1, max: 120 },
  'limits.maxDailyTotal': { type: 'int', min: 1, max: 2000 },
  'limits.maxRepliesPerMessage': { type: 'int', min: 1, max: 10 },
  'limits.maxProactivePerGroupPerMinute': { type: 'int', min: 1, max: 10 },
  'limits.maxRepliesPerGroupPer5Min': { type: 'int', min: 1, max: 30 },
  'limits.maxSegments': { type: 'int', min: 1, max: 10 },
  'limits.busyMaxSegments': { type: 'int', min: 1, max: 10 },
  'limits.maxTotalChars': { type: 'int', min: 10, max: 1000 },
  'bannedWords': { type: 'str-list', maxItems: 200 },
  'audit.blockPrivateIP': { type: 'bool' },
  'onebot.accessToken': { type: 'secret' },
};

const SECRET_MASK = '****';
// 直连接口地址的规则（2026-12-12 多供应商）：自定义供应商的地址由人填，密钥会发往这里，所以只收 https——
// 本机回环地址放宽到 http（本地模型）。不能带账号密码、查询参数或锚点。返回 null = 合法，否则是给人看的原因
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
function checkDirectBaseUrl(v) {
  let u;
  try { u = new URL(String(v)); } catch { return '不是合法的地址（要带上 https://）'; }
  if (u.username || u.password) return '地址里不能带账号密码';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))) return '必须是 https（只有本机地址可以是 http）';
  if (u.search || u.hash) return '只填基址，不要带查询参数或锚点';
  return null;
}
function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj); }
function setPath(obj, path, v) {
  const ks = path.split('.');
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) o = (o[ks[i]] ??= {});
  o[ks[ks.length - 1]] = v;
}
function sha1(s) { return createHash('sha1').update(s).digest('hex'); }

// 配置当前态：内容 + baseVersion（mtime+sha1，apply 前后各校验一次，外部改过即 409）
function configState() {
  const raw = readFileSync(CONFIG_PATH, 'utf8'); // 调用方兜 ENOENT
  const st = statSync(CONFIG_PATH);
  return { cfg: JSON.parse(raw), raw, baseVersion: `${Math.round(st.mtimeMs)}-${sha1(raw).slice(0, 12)}` };
}

// 校验单字段值；secret 值为掩码时返回 SKIP 标记（不写回）
function validateValue(path, def, v) {
  if (def.type === 'secret') return v === SECRET_MASK ? 'SKIP' : String(v);
  if (def.type === 'bool') return typeof v === 'boolean' ? v : (v === 'true' ? true : (v === 'false' ? false : null));
  if (def.type === 'int') return Number.isInteger(Number(v)) && String(Number(v)) === String(v).trim() ? Number(v) : null;
  if (def.type === 'enum') return def.values.includes(v) ? v : null;
  if (def.type === 'hhmm') return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : null;
  if (def.type === 'string') { const s = String(v); return s.length >= 1 && s.length <= (def.max ?? 100) ? s : null; }
  if (def.type === 'qq-list') {
    const a = Array.isArray(v) ? v : String(v).split(/[\s,，]+/);
    const out = a.map((x) => String(x).trim()).filter(Boolean);
    return out.every((x) => /^\d{5,12}$/.test(x)) && out.length <= (def.maxItems ?? 20) ? out : null;
  }
  if (def.type === 'str-list') {
    const a = Array.isArray(v) ? v : String(v).split('\n');
    const out = a.map((x) => String(x).trim()).filter(Boolean);
    return out.every((x) => x.length <= 100) && out.length <= (def.maxItems ?? 200) ? out : null;
  }
  return null;
}

// 脱敏展示值（diff 与 GET 都用它）
function maskValue(path, v) {
  if (SCHEMA[path]?.type === 'secret') return v == null || v === '' ? '' : SECRET_MASK;
  return v;
}

// GET /api/config：脱敏配置 + 白名单元数据 + baseVersion（表单渲染与预览的基线）
// 打码是按路径硬编码的（不是按字段名扫描）——config 新增任何 token/key/secret 字段都必须同步加进来，
// 否则密钥明文出现在响应体里（2026-11-29 审计中危⑥的同类问题）
const SECRET_PATHS = ['onebot.accessToken', 'console.token', 'glmDirect.apiKey', 'search.apiKey']; // search.apiKey 2026-12-19 晚随搜索分家加入
function apiGetConfig() {
  let st;
  try { st = configState(); } catch (e) {
    throw httpErr(500, 'E_IO', `config.json 读取失败：${e.message}`);
  }
  const masked = JSON.parse(JSON.stringify(st.cfg));
  for (const p of SECRET_PATHS) if (getPath(masked, p)) setPath(masked, p, SECRET_MASK);
  // 前端从不回显密钥，但它们不该出现在任何响应体里（2026-11-29 审计中危⑥；glmDirect.apiKey 2026-12-12 随直连加入）。
  // searchProviders = 搜索供应商档案（函数字段序列化时自动丢掉，只剩数据），搜索卡按它画下拉与引擎行
  return { config: masked, maskedPaths: [...SECRET_PATHS], baseVersion: st.baseVersion, schemaKeys: Object.keys(SCHEMA), directProviders: DIRECT_PROVIDERS, searchProviders: SEARCH_PROVIDERS };
}

// PATCH /api/config {patch, baseVersion} → {diff, warnings, applyToken, expiresAt}（30s 一次性）
const applyTokens = new Map(); // token -> {patchHash, baseVersion, newCfgRaw, expiresAt}

// 直连实测（2026-12-12）：用"应用后"的密钥 / 地址 / 模型 / 档位真调一次接口。走的是适配器唤醒用的同一个客户端、
// 同一种请求——实测通过才说明唤醒链路真能跑。只发一句几个 token 的短 prompt，不落盘、不进操作流水；
// 错误消息在客户端里已脱敏（上游万一回显认证头也会被抹掉），这里再翻译成人话。本函数永不抛：返回 { ok, … }
const DIRECT_PROBE_TEXT = '只回复两个字：在的';
function describeDirectError(e) {
  const m = String(e?.message ?? e);
  if (/wake-timeout/.test(m)) return '连接超时（接口地址不通，或网络有问题）';
  const hit = /^direct-http-(\d+): ?(.*)$/s.exec(m);
  if (!hit) return m.slice(0, 140);
  const [, status, msg] = hit;
  const hint = { 401: '密钥无效或已失效', 403: '密钥没有权限', 404: '接口地址不对，或所选模型不存在', 429: '被限流，或账户欠费' }[status] ?? '';
  return `接口返回 ${status}${hint ? `（${hint}）` : ''}${msg ? `：${msg.slice(0, 100)}` : ''}`;
}
async function probeDirect(cfg, timeoutMs = 15_000) {
  const t0 = Date.now();
  try {
    const r = await createDirectClient(cfg).wakeOnce(DIRECT_PROBE_TEXT, { timeoutMs });
    if (!String(r?.content ?? '').trim()) return { ok: false, error: '接口通了，但模型没有返回内容' };
    return { ok: true, model: r.model ?? String(cfg.glmDirect?.model ?? ''), ms: Date.now() - t0, inputTokens: r.usage?.inputTokens ?? null };
  } catch (e) {
    return { ok: false, error: describeDirectError(e) };
  }
}
// 搜索实测（2026-12-19 晚，搜索与对话分家）：用"应用后"的搜索服务商与密钥真搜一次。走适配器搜索客户端的 rawSearch——
// 同一种请求、同一套脱敏；只发一个固定查询词，结果丢弃。不走适配器的 run：不扣额度、不进留痕、不动暂停状态。
// 真的会花一次搜索的钱（不到一分钱），所以只在动了搜索服务商或密钥时才发。本函数永不抛：返回 { ok, … }
const SEARCH_PROBE_QUERY = '今日新闻';
function describeSearchError(e) {
  const m = String(e?.message ?? e);
  if (/search-timeout/.test(m)) return '连接超时（接口地址不通，或网络有问题）';
  const st = /search-http-(\d+): ?(.*)$/s.exec(m);
  if (st) {
    const hint = { 401: '密钥无效或已失效', 402: '账户余额不足', 403: '密钥没有权限，或账户余额不足', 429: '被限流，或账户欠费', 500: '服务端出错（编码套餐回这个多半是账户欠费）' }[st[1]] ?? '';
    return `搜索接口返回 ${st[1]}${hint ? `（${hint}）` : ''}${st[2] ? `：${st[2].slice(0, 100)}` : ''}`;
  }
  const gate = /search-gate-\S+: ?(.*)$/s.exec(m);
  if (gate) return `搜索网关拒绝：${gate[1].slice(0, 100)}`;
  return m.replace(/^search-(?:fail|unavailable): ?/, '').slice(0, 140);
}
async function probeSearch(cfg, timeoutMs = 12_000) {
  const t0 = Date.now();
  try {
    const items = await createSearchClient(cfg, { searchTimeoutMs: timeoutMs }).rawSearch(SEARCH_PROBE_QUERY);
    return { ok: true, n: items.length, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: describeSearchError(e) };
  }
}
async function apiPatchConfig(body) {
  const patch = body.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw httpErr(400, 'E_BAD_PARAM', 'patch 必须是 {字段: 新值} 对象');
  let st;
  try { st = configState(); } catch (e) { throw httpErr(500, 'E_IO', `config.json 读取失败：${e.message}`); }
  if (body.baseVersion !== st.baseVersion) {
    throw httpErr(409, 'E_CONFLICT', '配置基线已变化（文件被外部改过）——请刷新表单后重试');
  }
  const diff = [];
  const newCfg = JSON.parse(st.raw);
  for (const [path, v] of Object.entries(patch)) {
    const def = SCHEMA[path];
    if (!def) throw httpErr(403, 'E_FORBIDDEN_POLICY', `字段不在白名单：${path}（红线字段不可通过控制台修改）`);
    const validated = validateValue(path, def, v);
    if (validated === null) {
      throw httpErr(400, 'E_BAD_PARAM', `字段 ${path} 的值非法（期望 ${def.type}${def.min != null ? ` ${def.min}~${def.max}` : ''}）`);
    }
    if (validated === 'SKIP') continue; // secret 掩码：跳过不写
    if (path === 'glmDirect.apiKey' || path === 'search.apiKey') {
      // 形态先挡一道（真伪交给下面的实测）。各家密钥长相不同（智谱带点、DeepSeek 是 sk- 加十六进制、中转站有短令牌），
      // 所以只挡空白与尖括号，不猜形态。对话密钥不允许用页面清空：清空后切到直连，适配器会拒绝启动；搜索密钥可以——
      // 空串的意思是"不设独立密钥"，搜索与对话同一家时回落到对话密钥
      const label = path === 'glmDirect.apiKey' ? 'glmDirect.apiKey' : 'search.apiKey';
      const bad = validated === '' && path === 'glmDirect.apiKey' ? '不能通过页面清空（要清空请手改 config.json）'
        : validated !== '' && (/\s/.test(validated) || validated.length > 200 || /[<>]/.test(validated))
          ? '的格式不对：APIKey 是一长串不含空白的字符（不超过 200 位），可能是没复制完整' : null;
      if (bad) throw httpErr(400, 'E_BAD_PARAM', `${label} ${bad}`);
    }
    if (def.min != null && def.max != null && (validated < def.min || validated > def.max)) {
      throw httpErr(400, 'E_BAD_PARAM', `字段 ${path} 超出范围 ${def.min}~${def.max}`);
    }
    const old = getPath(st.cfg, path);
    if (JSON.stringify(old) === JSON.stringify(validated)) continue; // 没变不进 diff
    setPath(newCfg, path, validated);
    diff.push({ path, from: maskValue(path, old), to: maskValue(path, validated) });
  }
  if (!diff.length) throw httpErr(400, 'E_BAD_PARAM', '没有任何实际变更（值与当前配置相同）');
  // —— 直连这一段：供应商档案（wake/providers.mjs）决定地址有没有缺省、档位认哪些值、模型清单 ——
  const applied = (p) => getPath(newCfg, p);
  const filled = (v) => v != null && String(v) !== '' && !/[<>]/.test(String(v));
  const P = directProviderOf(newCfg);
  // 换了预置供应商：地址跟着换成它档案里的默认（这一单同时指定了地址的除外——走中转是有意为之）。不这么做，
  // 地址会残留成上一家的：新密钥被发到旧供应商，实测 401，或者更糟——两家都认这个密钥，请求悄悄发错了地方
  if (diff.some((d) => d.path === 'glmDirect.provider') && P.baseUrl && !diff.some((d) => d.path === 'glmDirect.baseUrl')
      && applied('glmDirect.baseUrl') !== P.baseUrl) {
    const from = applied('glmDirect.baseUrl');
    setPath(newCfg, 'glmDirect.baseUrl', P.baseUrl);
    diff.push({ path: 'glmDirect.baseUrl', from, to: P.baseUrl });
  }
  // 动了直连的任何字段，地址就得合规（密钥要发往这里）；档位按供应商校验——自定义供应商不传档位，存什么都行
  if (diff.some((d) => d.path.startsWith('glmDirect.')) && applied('glmDirect.baseUrl')) {
    const badUrl = checkDirectBaseUrl(applied('glmDirect.baseUrl'));
    if (badUrl) throw httpErr(400, 'E_BAD_PARAM', `直连的接口地址不对（glmDirect.baseUrl）：${badUrl}`);
  }
  const effort = applied('glmDirect.reasoningEffort');
  if (P.effortParam && effort != null && effort !== '' && !P.efforts.includes(effort)) {
    throw httpErr(400, 'E_BAD_PARAM', `glmDirect.reasoningEffort 取值非法（${P.label} 只认 ${P.efforts.join(' / ')}）`);
  }
  // 应用后的配置必须是适配器能启动的（2026-12-12 唤醒链路开关）：切到直连要有 key / 地址 / 模型，切回
  // 经 ZCode 要有 cliPath——否则下一次重启适配器会 fail-closed 拒绝启动，鱼直接下线。这里只把人挡在
  // 落盘之前；真正的拒绝启动仍在适配器里（手改 config 也要过那一关）
  if (applied('glmDirect.enabled') === true) {
    if (!filled(applied('glmDirect.apiKey'))) throw httpErr(400, 'E_BAD_PARAM', '切到直连需要先在页面「直连密钥」里填入所选供应商的 APIKey（glmDirect.apiKey）');
    if (!filled(applied('glmDirect.baseUrl')) && !P.baseUrl) throw httpErr(400, 'E_BAD_PARAM', `切到直连需要先填接口地址（glmDirect.baseUrl）——「${P.label}」没有默认地址`);
    if (!filled(applied('glmDirect.model'))) throw httpErr(400, 'E_BAD_PARAM', '切到直连需要先选 glmDirect.model（群聊唤醒和写日记共用的模型）');
  } else if (!filled(applied('patrol.cliPath'))) {
    throw httpErr(400, 'E_BAD_PARAM', '切回经 ZCode 链路需要 config.patrol.cliPath（ZCode CLI 的 zcode.cjs 路径）');
  }
  // 提示性警告（不阻断）
  const warnings = [];
  const after = applied;
  // 适配器的配置是启动时读一次的；日记任务跑在控制台里、每次运行现读配置（日记直连分支）——不用等重启
  if (diff.some((d) => d.path === 'glmDirect.enabled')) warnings.push('唤醒链路的开关在适配器启动时定死——应用后要点「现在重启适配器」才真正切换；写日记不用等，下次点按钮就按新链路走');
  if (diff.some((d) => d.path === 'glmDirect.provider') && after('glmDirect.enabled') === true) {
    warnings.push(`直连供应商换成「${P.label}」：重启适配器后生效。她的人设是围着原来的模型调的，换一家语气可能变`);
    // 日记直连的请求体已按供应商档案拼（console/diary-direct.mjs），但真实验证过的只有智谱——换别家时把话说明白，
    // 失败不会自动退回 ZCode
    if (P.id !== 'zhipu') warnings.push(`写日记也走这家，但日记直连还没在${P.id === 'custom' ? '自定义端点' : P.label}上验证过——换过来后点一次「写今日日记」确认，失败不会自动退回 ZCode`);
  }
  if (after('glmDirect.reasoningEffort') === 'max') warnings.push('直连档位 max：最聪明但最慢最贵，回复可能明显变慢');
  // —— 联网搜索（2026-12-19 主人专属；当晚搜索与对话分家，走哪家、用哪把密钥各自配置）——
  // 取值非法当场拦（适配器启动也会拒，这里把人挡在落盘前）；环境不满足只警告——适配器对这种情况是
  // "警告并禁用"，不会拒绝启动，所以这里也不该拦。走哪家、密钥来自哪的判定与适配器是同一个函数（resolveSearchProvider）
  const SR = resolveSearchProvider(newCfg); // 应用后走哪家
  const SR0 = resolveSearchProvider(st.cfg); // 现在走哪家
  const searchOn = after('search.enabled') === true;
  if (searchOn && SR.bad) throw httpErr(400, 'E_BAD_PARAM', SR.bad);
  // 引擎：显式提交的非法值 → 拦下（拼错了要告诉人）；不是这一单提交的、却是上一家留下的 → 换成新家的默认值并记进 diff。
  // 后者不限于这一单动没动搜索字段：换了对话供应商或搜索服务商之后，残留的旧引擎名会让适配器拒绝启动、鱼直接下线
  //（2026-12-19 晚修）。没有引擎可选的档案（DeepSeek）不校验也不使用这个值，残留无害
  if (searchOn && SR.SP && applied('search.engine')) {
    const eng = String(applied('search.engine'));
    const explicit = diff.some((d) => d.path === 'search.engine');
    if (explicit && !SR.SP.engines?.length) throw httpErr(400, 'E_BAD_PARAM', `search.engine 取值非法（${SR.SP.label} 没有引擎可选，这一项不用填）`);
    if (SR.SP.engines?.length && !SR.SP.engines.includes(eng)) {
      if (explicit) throw httpErr(400, 'E_BAD_PARAM', `search.engine 取值非法（${SR.SP.label} 只认 ${SR.SP.engines.join(' / ')}）`);
      const from = applied('search.engine'); // 先留旧值再改——顺序反了 diff 里记的就是新值
      setPath(newCfg, 'search.engine', SR.SP.engineDefault);
      diff.push({ path: 'search.engine', from, to: SR.SP.engineDefault });
    }
  }
  if (diff.some((d) => d.path.startsWith('search.'))) {
    if (searchOn) {
      warnings.push('联网搜索在适配器启动时定死——应用后要点「现在重启适配器」才生效');
      if (after('glmDirect.enabled') !== true) warnings.push('唤醒链路选的是经 ZCode：这条链路给不了搜索工具，重启后搜索不会启用（配置保留，切回直连并重启后生效）');
      else if (!SR.SP) warnings.push(`搜索跟随对话供应商，但「${P.label}」没有搜索接口：重启后搜索不会启用（在「搜索走哪家」里另选一家）`);
      else if (SR.keySource === 'none') warnings.push(`搜索走「${SR.SP.label}」，但没填它的密钥：重启后搜索不会启用（在「搜索密钥」里填这家的；搜索与对话是同一家时才可以留空）`);
      else if (!filled(applied('ownerQQ'))) warnings.push('ownerQQ 没填：没有可授权的人，重启后搜索不会启用');
      if (diff.some((d) => d.path === 'search.provider') && SR.SP && SR.id !== SR0.id) warnings.push(`搜索改走「${SR.SP.label}」：重启适配器后生效。${SR.SP.priceNote}`);
    }
  }
  if (diff.some((d) => d.path === 'glmDirect.model') && after('glmDirect.enabled') === true) {
    const picked = P.models.find((m) => m.id === after('glmDirect.model'));
    if (picked && picked.tier !== 'Flash 档' && P.dearNote) warnings.push(`所选模型是${picked.tier}：${P.dearNote}，群聊唤醒和写日记的费用会跟着涨`);
  }
  // 直连实测：改了直连的供应商 / 地址 / 密钥 / 模型 / 档位 / 开关，就拿应用后的配置真调一次——填错的密钥、
  // 选了不可用的模型，在落盘之前就拦住，而不是等重启适配器后才发现她不说话。应用后走直连的，不过就拒绝；
  // 应用后仍经 ZCode 的（只是先把密钥备好）只警告不拦。不触直连字段的预览不发任何请求
  const probe = { attempted: false };
  const newKey = diff.some((d) => d.path === 'glmDirect.apiKey');
  // 换了供应商却没带新密钥：配置里只有一把密钥，是上一家的——实测会把它原样发给新供应商（发了就收不回来，
  // 被 401 拦下也已经晚了）。所以在发出之前就拒绝，要求连密钥一起换。地址跟不跟供应商走由上面收尾，
  // 这里只认"有效供应商变了"这一件事
  if (diff.some((d) => d.path === 'glmDirect.provider') && P.id !== directProviderOf(st.cfg).id && !newKey) {
    throw httpErr(400, 'E_BAD_PARAM', '换了直连供应商：上一家保存的密钥不能发给新供应商——请在「直连密钥」里填这家的密钥，和供应商一起提交（glmDirect.apiKey）');
  }
  if (newKey || (diff.some((d) => d.path.startsWith('glmDirect.')) && after('glmDirect.enabled') === true)) {
    Object.assign(probe, { attempted: true, provider: P.id }, await probeDirect(newCfg));
    if (!probe.ok) {
      if (after('glmDirect.enabled') === true) throw httpErr(400, 'E_PROBE_FAILED', `直连实测没通过，没有应用：${probe.error}`);
      warnings.push(`直连密钥 / 模型实测没通过（${probe.error}）——现在走的是经 ZCode，不影响运行；切到直连之前请先检查`);
    }
  }
  // —— 出口质量闸（2026-12-23 控制台开关）：判定 / 改稿 / 遍数是适配器现读 config 的，应用后下一轮回复就按新设置走——
  // 这一段不套"重启适配器后生效"的口径，说清楚免得白重启。改稿以判定命中为前提：判定关着，改稿开着也不会跑。
  // 改稿请求按直连那一组（glmDirect 的供应商 / 密钥 / 模型）发：没填时改稿会失败并原样发出，所以提醒，不拦
  if (diff.some((d) => d.path.startsWith('replyGuard.'))) {
    warnings.push('出口质量闸的开关是适配器现读的配置：应用后下一轮回复就按新设置走，不用重启适配器');
    if (applied('replyGuard.rewrite.enabled') === true) {
      if (applied('replyGuard.enabled') === false) {
        warnings.push('判定留痕是关的：改稿以判定命中为前提，这样开着也不会改稿——把「判定留痕」一起打开才生效');
      } else {
        const tries = Math.min(3, Math.max(1, Number(applied('replyGuard.rewrite.maxAttempts')) || 2));
        warnings.push(`旁路改稿用她自己的内胆（与唤醒同一组供应商 / 密钥 / 模型），按量计费：每条命中的回复最多改 ${tries} 遍，每日最多 50 次；每一遍的耗时与用量记在 fish-adapter/logs/reply-guard.jsonl`);
        if (!filled(applied('glmDirect.apiKey')) || !filled(applied('glmDirect.model'))) warnings.push('改稿请求按直连那一组的配置发：glmDirect 的密钥或模型没填，改稿会失败并原样发出（等于没开）');
      }
    }
  }
  if (after('patrol.maxDailyWakes') > 300) warnings.push(`思考额度 ${after('patrol.maxDailyWakes')}/天 偏高——按当前单价每天成本可能明显上升`);
  if (after('patrol.model.reasoningLevel') === 'high') warnings.push('reasoningLevel=high 更聪明但更贵更慢（回复可能超过 30 秒）');
  if (after('patrol.silentHours.end') < after('patrol.silentHours.start')) warnings.push('静默时段跨午夜（如 01:00→07:00 反向则不跨，此提示供人工确认）');
  if (after('patrol.mustWindowMs') > 5000) warnings.push('必回短窗 >5 秒：@她的人会明显感觉变慢');
  // 换了搜索服务商、新旧两家的密钥不是同一家的，而这一单没带搜索密钥：配置里留着的是上一家的——不能让它发往新供应商
  //（与上面换直连供应商的同款理由）。想改用对话密钥的，页面会连 search.apiKey: '' 一起提交
  if (diff.some((d) => d.path === 'search.provider') && SR.SP && SR0.SP && !SR.SP.keyFrom.some((k) => SR0.SP.keyFrom.includes(k))
      && !diff.some((d) => d.path === 'search.apiKey') && filled(applied('search.apiKey'))) {
    throw httpErr(400, 'E_BAD_PARAM', `换了搜索服务商：上一家保存的搜索密钥不能发给新供应商——请在「搜索密钥」里填「${SR.SP.label}」的密钥一起提交（search.apiKey）`);
  }
  // 搜索实测：动了搜索服务商或搜索密钥，就拿应用后的配置真搜一次——填错的密钥、没余额的账户，在落盘之前就拦住，
  // 不用等重启适配器后她第一次想搜才发现（见 probeSearch）。开关开着而实测不过 → 拒绝应用；开关关着（只是先把
  // 配置备好）→ 只警告。没密钥可用的不发（适配器那边本来就会禁用）；没动服务商与密钥的不发请求
  const searchProbe = { attempted: false };
  if (SR.SP && SR.keySource !== 'none' && diff.some((d) => d.path === 'search.provider' || d.path === 'search.apiKey')) {
    Object.assign(searchProbe, { attempted: true, provider: SR.id }, await probeSearch(newCfg));
    if (!searchProbe.ok) {
      if (searchOn) throw httpErr(400, 'E_PROBE_FAILED', `搜索实测没通过，没有应用：${searchProbe.error}`);
      warnings.push(`搜索密钥实测没通过（${searchProbe.error}）——现在搜索开关是关的，不影响运行；打开之前请先检查`);
    }
  }
  const patchHash = sha1(JSON.stringify(Object.keys(patch).sort().map((k) => [k, patch[k]])));
  const token = randomUUID().replace(/-/g, '');
  applyTokens.set(token, { patchHash, baseVersion: st.baseVersion, newCfgRaw: JSON.stringify(newCfg, null, 2) + '\n', expiresAt: Date.now() + 30_000 });
  for (const [k, v] of applyTokens) if (v.expiresAt < Date.now()) applyTokens.delete(k);
  return { diff, warnings, applyToken: token, patchHash, expiresAt: Date.now() + 30_000, probe: probe.attempted ? probe : null, provider: P.id, searchProbe: searchProbe.attempted ? searchProbe : null };
}

// POST /api/config/models {provider, baseUrl, apiKey} → {provider, models}：列出"这把密钥在这个地址能用的模型"，
// 给配置页的模型下拉用（2026-12-12 多供应商）。走 OpenAI 兼容端点常见的 GET /models：DeepSeek 的官方文档写了
//（响应还带每个模型支持的档位）；智谱的文档没写这个接口，但 2026-12-12 实测 GET /paas/v4/models 可用（给了小写的
// 模型名）。对方不提供 / 失败就走维护的清单 / 手填，不是错误状态。
// 密钥：请求里是新值就用新值，是掩码或没给就用已保存的那把——但"换了供应商"时不用已保存的（那是上一家的密钥，
// 不能发给新供应商），直接要求先填这家的。地址只认 https 或本机 http（同 checkDirectBaseUrl）——这一步会把
// 密钥发往该地址，和保存前的实测同性质。错误消息里不带密钥，响应里只有模型名
async function apiListDirectModels(body) {
  const P = DIRECT_PROVIDERS[String(body?.provider ?? '')] ?? DIRECT_PROVIDERS.custom;
  let apiKey = String(body?.apiKey ?? '');
  let saved = '';
  let savedProvider = 'zhipu';
  try {
    const cur = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    saved = String(cur?.glmDirect?.apiKey ?? '');
    savedProvider = directProviderOf(cur).id;
  } catch { saved = ''; savedProvider = 'zhipu'; }
  if ((!apiKey || apiKey === SECRET_MASK) && P.id !== savedProvider) {
    throw httpErr(400, 'E_BAD_PARAM', '换了直连供应商：已保存的是上一家的密钥，不能发给新供应商——先在「直连密钥」里填这家的，再拉取');
  }
  let baseUrl = String(body?.baseUrl ?? '').trim() || P.baseUrl;
  if (!baseUrl) throw httpErr(400, 'E_BAD_PARAM', '还没有填接口地址');
  const bad = checkDirectBaseUrl(baseUrl);
  if (bad) throw httpErr(400, 'E_BAD_PARAM', `接口地址不对：${bad}`);
  if (!apiKey || apiKey === SECRET_MASK) apiKey = saved;
  if (!apiKey) throw httpErr(400, 'E_BAD_PARAM', '还没有可用的密钥——先在「直连密钥」里填');
  baseUrl = baseUrl.replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw httpErr(502, 'E_UPSTREAM', `连不上 ${baseUrl}/models（${String(e?.cause?.code ?? e?.name ?? '网络错误').slice(0, 60)}）——手填模型名即可`);
  }
  if (!res.ok) throw httpErr(502, 'E_UPSTREAM', `接口返回 ${res.status}${res.status === 401 ? '（密钥无效或已失效）' : ''}——这家可能不提供模型列表，手填模型名即可`);
  let j = null;
  try { j = await res.json(); } catch { /* 下面按"没有模型"处理 */ }
  const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
  const models = [...new Set(list.map((m) => String(m?.id ?? m?.name ?? '').trim()).filter((x) => x && x.length <= 80))].sort();
  if (!models.length) throw httpErr(502, 'E_UPSTREAM', '接口没有返回任何模型——手填模型名即可');
  return { provider: P.id, models, count: models.length };
}

// POST /api/config/apply {applyToken, patchHash} → 备份轮换（10 份）+ 原子写
function apiApplyConfig(body) {
  const tk = applyTokens.get(String(body.applyToken ?? ''));
  if (!tk || tk.expiresAt < Date.now()) throw httpErr(410, 'E_TOKEN_INVALID', '应用令牌不存在或已过期（30 秒），请重新预览');
  if (body.patchHash !== tk.patchHash) throw httpErr(409, 'E_TOKEN_USED', '补丁与预览时不一致（改过表单？）——请重新预览');
  applyTokens.delete(String(body.applyToken)); // 一次性
  let st;
  try { st = configState(); } catch (e) { throw httpErr(500, 'E_IO', `config.json 读取失败：${e.message}`); }
  if (st.baseVersion !== tk.baseVersion) throw httpErr(409, 'E_CONFLICT', '配置在预览后被外部修改——拒绝落盘，请重新预览');
  // 备份（保留 10 份，时间序轮换）
  let backupId = null;
  try { backupId = backupRotateConfig(st.raw); } catch (e) { throw httpErr(500, 'E_IO', `备份失败（未写入）：${e.message}`); }
  // 原子写：tmp → rename（写失败原文件不动）
  try {
    const tmp = CONFIG_PATH + '.tmp';
    writeFileSync(tmp, tk.newCfgRaw, 'utf8');
    JSON.parse(readFileSync(tmp, 'utf8')); // 回读校验：写出去的必须仍是合法 JSON
    renameSync(tmp, CONFIG_PATH);
  } catch (e) {
    throw httpErr(500, 'E_IO', `写入失败：${e.message}（原文件未动，备份在 backups/${backupId}）`);
  }
  return { backupId, restartPending: true };
}

// POST /api/actions/restart {confirm:'RESTART'} → spawn restart-adapter.mjs（JSON 输出透传）
function apiRestart(body) {
  if (body.confirm !== 'RESTART') throw httpErr(400, 'E_BAD_PARAM', 'confirm 必须是 RESTART（二次确认）');
  return new Promise((resolve) => {
    execFile(process.execPath, [join(ADAPTER_DIR, 'restart-adapter.mjs'), '--json', '--actor-console'],
      { cwd: ADAPTER_DIR, timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) {
          let stage = 'spawn';
          try { const j = JSON.parse(stdout); stage = j.stage ?? 'spawn'; } catch { /* 无 JSON */ }
          resolve({ ok: false, stage, exitCode: err.code ?? null, output: String(stdout || '').trim().split(/\r?\n/).slice(-3) });
          return;
        }
        try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, stage: 'output', error: '脚本输出不是 JSON' }); }
      });
  });
}

// POST /api/actions/mode {target:'online'|'offline', confirm} → 跑 ps1 全家桶，等脚本跑完再回答（各几秒，上限 120s）
// （G2 裁决：上下线走现有脚本）
function apiModeAction(body) {
  const target = body.target === 'offline' ? 'offline' : 'online';
  if (body.confirm !== target.toUpperCase()) throw httpErr(400, 'E_BAD_PARAM', `confirm 必须是 ${target.toUpperCase()}（二次确认防手滑）`);
  const ps1 = target === 'online' ? PS_ONLINE : PS_OFFLINE;
  try { statSync(ps1); } catch { throw httpErr(500, 'E_IO', `找不到脚本：${ps1}`); }
  // 下线曾经是"detach 发起即返回、结果看流水"的：那时脚本最后一步会杀掉本控制台（弑父），回调永远等不到
  //（2026-11-23 20:37 事故：页面报"下线失败"，实际下了一大半、流水没写）。2026-12-05 起下线脚本不再停控制台——
  // "上线"接口就挂在控制台上，停了它，页面立刻失联，下线后想再上线只能先去桌面把控制台拉回来
  //（页面上还只报一句 "Failed to fetch"）。脚本不杀本进程了，下线也就给得出确定结论，两个方向走同一条路
  return new Promise((resolve) => {
    // [Console]::OutputEncoding=UTF8：PowerShell 5 默认按控制台代码页(GBK)输出，中文会变乱码
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `& { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; & '${ps1}' -NoPause -Actor console }`],
      { timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 256 },
      (err, stdout, stderr) => {
        const out = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-8);
        const fail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3);
        if (err) {
          resolve({ target, ok: false, stage: err.killed ? 'timeout' : 'script', exitCode: err.code ?? null, output: [...out, ...fail], error: err.killed ? '脚本超时被终止' : String(err.message).split('\n')[0] });
          return;
        }
        resolve({ target, ok: true, stage: 'ready', exitCode: 0, output: out });
      });
  });
}
// 审阅数据/裁决全部复用 G1 的脚本非交互接口（spawn + 看退出码），控制台不重写审校逻辑。
// 红线：core.md / vocab 只走 --apply 审批，控制台无直接编辑能力。

// ══════════ G5：审阅 + 记忆与行话 ══════════
// 审阅数据/裁决全部复用 G1 的脚本非交互接口（spawn + 看退出码），控制台不重写审校逻辑。
// 红线：core.md / vocab 只走 --apply 审批，控制台无直接编辑能力。

// spawn 审阅脚本（cwd=fish-adapter；stdout 是 JSON；超时 15s）
function runReviewScript(script, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(ADAPTER_DIR, script), ...args], {
      cwd: ADAPTER_DIR, timeout: 15_000, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: `脚本退出码 ${err.code ?? '?'}：${String(stderr || err.message).split('\n')[0].slice(0, 200)}` });
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, error: '脚本输出不是 JSON' }); }
    });
  });
}

// 审阅 kind 注册表（2026-11-28 三值化，roster 对齐 vocab/memory 的闸门模式）：
// script = 审校脚本；actions = 前端可发的裁决动作；itemApprove/removesApprove = 发给脚本的翻译
// （roster 脚本动词是 confirm/remove，前端仍统一 approve/reject，翻译在这层做）；label = UI 文案
const REVIEW_KINDS = {
  memory: { script: 'memory-review.mjs', actions: ['approve', 'reject'], itemApprove: 'approve', removesApprove: 'remove-core', removeEffect: 'removed-from-core', label: '记忆' },
  vocab: { script: 'vocab-review.mjs', actions: ['approve', 'reject'], itemApprove: 'approve', removesApprove: 'retire', removeEffect: 'retired', label: '行话' },
  roster: { script: 'roster-review.mjs', actions: ['approve', 'reject'], itemApprove: 'confirm', removesApprove: 'remove', removeEffect: 'removed-from-roster', label: '名册' },
};
const normalizeKind = (k) => (REVIEW_KINDS[k] ? k : 'memory');

// ── 数据备份（2026-11-28）：spawn fish-adapter/backup.mjs --run / 读快照目录状态 ──
function apiBackupStatus() {
  const dir = join(PKG_ROOT, 'fishpond-backup');
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^backup-\d{4}-\d{2}-\d{2}$/.test(n)).sort(); } catch { /* 首跑无目录 */ }
  const snapshots = names.map((n) => {
    let bytes = 0, count = 0;
    try { const m = JSON.parse(readFileSync(join(dir, n, 'manifest.json'), 'utf8')); bytes = m.totalBytes; count = m.count; } catch { /* 旧式目录 */ }
    return { snapshot: n, bytes, count };
  });
  // 距上次备份天数（从快照名解析——人工节奏的"忘记防线"，前端 ≥3 天警示）
  let daysSinceLast = null;
  const latestName = snapshots.at(-1)?.snapshot;
  if (latestName) {
    const mdate = latestName.match(/backup-(\d{4})-(\d{2})-(\d{2})/);
    if (mdate) daysSinceLast = Math.max(0, Math.floor((Date.now() - new Date(Number(mdate[1]), Number(mdate[2]) - 1, Number(mdate[3])).getTime()) / 86_400_000));
  }
  return { dest: dir, keep: 14, snapshots, latest: snapshots.at(-1) ?? null, daysSinceLast };
}

async function apiBackupRun() {
  const r = await new Promise((resolve) => {
    execFile(process.execPath, [join(ADAPTER_DIR, 'backup.mjs'), '--run', '--json'], {
      cwd: ADAPTER_DIR, timeout: 60_000, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) { resolve({ ok: false, error: `备份脚本退出 ${err.code ?? '?'}：${String(stderr || err.message).split('\n')[0].slice(0, 200)}` }); return; }
      try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, error: '备份脚本输出不是 JSON' }); }
    });
  });
  if (!r.ok) throw httpErr(500, 'E_BACKUP', r.error ?? '备份失败');
  return { ...r, status: apiBackupStatus() };
}

// GET /api/review/memory|vocab|roster：候选列表（脚本 --list 纯读）+ 同 kind 删除提案（G5b 合并进候选区）
async function apiReviewList(kind) {
  const K = REVIEW_KINDS[kind];
  const r = await runReviewScript(K.script, ['--list', '--json']);
  if (!r.ok) throw httpErr(500, 'E_SCRIPT', r.error ?? '审阅脚本失败');
  const removes = readRemoveQueue().filter((q) => q.kind === kind);
  return { kind, removes, ...(kind === 'memory' ? { items: r.items ?? [], core: r.core ?? null } : { candidates: r.candidates ?? [], confirmed: r.confirmed ?? null }) };
}

// 裁决令牌（60s 一次性，内存）：approve/reject 是写操作，取令牌→确认→提交两步防手滑
const reviewTokens = new Map(); // token -> { kind, expiresAt }
function apiReviewToken(q) {
  const kind = normalizeKind(q.get('kind'));
  for (const [k, v] of reviewTokens) if (v.expiresAt < Date.now()) reviewTokens.delete(k); // 顺手清扫
  const token = randomUUID().replace(/-/g, '');
  const expiresAt = Date.now() + 60_000;
  reviewTokens.set(token, { kind, expiresAt });
  return { kind, token, expiresAt };
}

// POST /api/review/decision {kind, token, items:[{id, action}]}
// items 走 --json-file（临时文件）——argv 传 JSON 有 Windows 32K 限制和引号地狱
async function apiReviewDecision(body) {
  const kind = normalizeKind(body.kind);
  const tk = reviewTokens.get(String(body.token ?? ''));
  if (!tk || tk.expiresAt < Date.now()) throw httpErr(410, 'E_TOKEN_INVALID', '令牌不存在或已过期（60 秒），请重新确认');
  if (tk.kind !== kind) throw httpErr(410, 'E_TOKEN_INVALID', '令牌与目标不匹配');
  reviewTokens.delete(String(body.token)); // 一次性
  const K2 = REVIEW_KINDS[kind];
  const OK_ACTIONS = K2.actions;
  const items = Array.isArray(body.items) ? body.items : [];
  // G5b：removes = [{rid, action: approve|reject}]——approve 转 remove-core（记忆）/retire（行话）随批执行，reject 撤销提案
  const removesIn = Array.isArray(body.removes) ? body.removes : [];
  if ((!items.length && !removesIn.length) || items.length > 200 || removesIn.length > 100) {
    throw httpErr(400, 'E_BAD_PARAM', 'items/removes 至少要有一个（纯删除提案提交是合法场景；items ≤200，removes ≤100）');
  }
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || !it.id || !OK_ACTIONS.includes(it.action)) {
      throw httpErr(400, 'E_BAD_PARAM', `条目非法（action 必须是 ${OK_ACTIONS.join('/')}）：${JSON.stringify(it ?? null).slice(0, 80)}`);
    }
  }
  for (const rm of removesIn) {
    if (!rm || typeof rm.rid !== 'string' || !['approve', 'reject'].includes(rm.action)) {
      throw httpErr(400, 'E_BAD_PARAM', `removes 条目非法（action 必须是 approve/reject）：${JSON.stringify(rm ?? null).slice(0, 60)}`);
    }
  }
  const queue = readRemoveQueue();
  const ridSeen = new Set();
  const scriptItems = items.map((it) => ({ ...it, action: it.action === 'approve' ? K2.itemApprove : it.action }));
  const scriptRemoveIds = new Set(); // remove 转成的脚本 id（结果里要拆到 removeResults 汇报）
  const removeMeta = []; // {rid, action, queueIdx} | {rid, ok:false, error}
  for (const rm of removesIn) {
    if (ridSeen.has(rm.rid)) continue;
    ridSeen.add(rm.rid);
    const qi = queue.findIndex((q) => q.rid === rm.rid && q.kind === kind);
    if (qi < 0) { removeMeta.push({ rid: rm.rid, ok: false, error: '提案不在队列（可能刚被处理）' }); continue; }
    if (rm.action === 'approve') {
      scriptRemoveIds.add(queue[qi].id);
      scriptItems.push({ id: queue[qi].id, action: K2.removesApprove });
    }
    removeMeta.push({ rid: rm.rid, action: rm.action, queueIdx: qi });
  }
  const tmp = join(tmpdir(), `fish-console-review-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  try {
    writeFileSync(tmp, JSON.stringify({ items: scriptItems }), 'utf8');
    const r = await runReviewScript(K2.script, ['--apply', '--json-file', tmp]);
    if (!r.ok) throw httpErr(500, 'E_SCRIPT', r.error ?? '裁决脚本失败');
    // 队列结算：approve 成功 / reject 的移出队列；失败的留在队列里可重试
    const allResults = r.results ?? [];
    const okIds = new Set(allResults.filter((x) => x.ok).map((x) => x.id));
    const doneIdx = new Set();
    const removeResults = removeMeta.map((m) => {
      if (m.ok === false) return m;
      if (m.action === 'reject') { doneIdx.add(m.queueIdx); return { rid: m.rid, ok: true, effect: 'withdrawn' }; }
      const q = queue[m.queueIdx];
      if (okIds.has(q.id)) { doneIdx.add(m.queueIdx); return { rid: m.rid, ok: true, effect: K2.removeEffect }; }
      return { rid: m.rid, ok: false, error: allResults.find((x) => x.id === q.id && !x.ok)?.error ?? '脚本未处理该条' };
    });
    if (doneIdx.size) {
      // C3：写回不基于进入函数时的队列快照——await runReviewScript（最长 15s）期间并发的
      // propose-remove 会把新提案写进文件，旧快照整体覆盖=新提案丢失/已决项复活。
      // 改为重读当前队列，按已决 rid 定点删除（只删不覆盖，天然不吞并发新增）。
      const doneRids = new Set(removeMeta.filter((m) => m.action && doneIdx.has(m.queueIdx)).map((m) => m.rid));
      writeRemoveQueue(readRemoveQueue().filter((q) => !(q.kind === kind && doneRids.has(q.rid))));
    }
    return {
      kind,
      results: allResults.filter((x) => !scriptRemoveIds.has(x.id)), // remove 项拆去 removeResults
      removeResults,
      backup: r.backup ?? null,
    };
  } finally {
    try { unlinkSync(tmp); } catch { /* 清理失败随它去（系统 temp） */ }
  }
}

// POST /api/review/propose-remove {kind, id, reason}：生成删除提案进队列（G5b：审阅页批准才真删）
// 原文快照服务端自查（不信前端）；同目标去重
function apiProposeRemove(body) {
  const kind = normalizeKind(body.kind);
  if (typeof body.id !== 'string' || !body.id) throw httpErr(400, 'E_BAD_PARAM', 'id 必填');
  let text = null;
  if (kind === 'memory') {
    const c = parseCoreMd();
    if (c.state !== 'ready') throw httpErr(409, 'E_CONFLICT', 'core.md 不可读，无法提案');
    text = (c.entries ?? []).find((e) => e.id === body.id)?.text ?? null;
  } else if (kind === 'roster') {
    try {
      const rj = JSON.parse(readFileSync(join(FISHPOND, 'memory', 'roster.json'), 'utf8'));
      const e = (rj.entries ?? []).find((x) => x.uid === body.id && x.status === 'confirmed');
      // 快照只含 nick/note/来源——uid 本身不进提案文本（提案卡片是本地 UI，但少一处明文习惯更稳）
      text = e ? `${e.nick ?? '(无名)'}（${e.activity ?? '?'}）：${e.note ?? ''}` : null;
    } catch { /* 名册读不了按不存在 */ }
  } else {
    try {
      const v = JSON.parse(readFileSync(VOCAB_JSON, 'utf8'));
      const e = (v.entries ?? []).find((x) => x.word === body.id && x.status === 'confirmed');
      text = e ? `${e.word} — ${e.meaning ?? ''}` : null;
    } catch { /* 词库读不了按不存在 */ }
  }
  if (text == null) throw httpErr(404, 'E_NOT_FOUND', '目标条目不存在（可能已删除或已下架）');
  const queue = readRemoveQueue();
  if (queue.some((q) => q.kind === kind && q.id === body.id)) {
    return { kind, id: body.id, recorded: false, reason: '已在审阅队列中' };
  }
  const rid = randomUUID().slice(0, 8);
  queue.push({ rid, ts: new Date().toISOString(), kind, id: body.id, reason: String(body.reason ?? '').slice(0, 200), text: String(text).slice(0, 200) });
  writeRemoveQueue(queue);
  return { kind, id: body.id, rid, recorded: true };
}

// core.md 解析：行首 `- [日期] 正文（来源：…）`——溯源内嵌在正文尾部（实测格式，无 front matter）
function parseCoreMd() {
  let lines;
  try { lines = readFileSync(CORE_MD, 'utf8').split(/\r?\n/); } catch (e) { return e.code === 'ENOENT' ? { state: 'not_enabled' } : { state: 'degraded', error: e.message }; }
  const entries = [];
  for (const l of lines) {
    if (typeof l !== 'string' || !l.startsWith('- [')) continue;
    const m = l.match(/^- \[([^\]]+)\]\s*(.*)$/);
    if (!m) continue;
    const src = m[2].match(/（来源：([^）]*)）\s*$/);
    entries.push({
      id: createHash('sha1').update(l).digest('hex').slice(0, 12), // 行内容 hash：与位置解耦
      date: m[1],
      text: (src ? m[2].slice(0, src.index) : m[2]).trim(),
      source: src ? src[1] : null,
    });
  }
  // 疑似重复（保守：只标"包含式"重复，短条目不参与——两句话说同一件事是记忆库最常见坏味道）
  const dup = new Set();
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i].text, b = entries[j].text;
      if (a.length >= 10 && b.length >= 10 && (a.includes(b) || b.includes(a))) { dup.add(entries[i].id); dup.add(entries[j].id); }
    }
  }
  const pending = readRemoveQueue().length; // 待审删除提案数（G5b）——length 本身就是数字，再取 .length 是 undefined
  return { state: 'ready', entries, dupIds: [...dup], maxLines: 60, usedLines: lines.length, pendingProposals: pending };
}

// GET /api/memory：已生效记忆（解析 core.md，带来源/日期/重复标记）
function apiMemory() {
  const r = parseCoreMd();
  if (r.state !== 'ready') return { memory: r };
  return { memory: r };
}

// GET /api/vocab-effective：已上线行话（复用脚本 --list 的 confirmed 段）
async function apiVocabEffective() {
  const r = await runReviewScript('vocab-review.mjs', ['--list', '--json']);
  if (!r.ok) throw httpErr(500, 'E_SCRIPT', r.error ?? '审阅脚本失败');
  return { vocab: { state: 'ready', confirmed: r.confirmed ?? { count: 0, max: 20, items: [] } } };
}

// ══════════ G7：表情包页 ══════════
// index.json 实测结构：{文件名: 描述字符串}（无 tags/usedCount）——使用统计从 speak.jsonl 的
// emoji 字段聚合（G2 起累积，历史无记录，页面明示"自统计起算"）。
function sniffImage(buf) {
  const b = buf;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 4 && b.slice(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (b.length >= 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function readEmojiIndex() {
  try { return JSON.parse(readFileSync(EMOJI_INDEX, 'utf8')); } catch { return {}; }
}
function writeEmojiIndex(idx) {
  const tmp = EMOJI_INDEX + '.tmp';
  writeFileSync(tmp, JSON.stringify(idx, null, 1), 'utf8');
  renameSync(tmp, EMOJI_INDEX);
}
function logConsoleOp(action, detail, ok = true) {
  try {
    appendFileSync(join(ADAPTER_DIR, 'state', 'ops.jsonl'), JSON.stringify({ ts: Date.now(), actor: 'console', action, ok, ms: 0, stage: null, err: null, detail }) + '\n', 'utf8');
  } catch { /* 流水失败不阻断 */ }
}

// GET /api/emoji：目录 + index 描述 + speak.jsonl 使用聚合（尾读）
function apiEmojiList(q) {
  let files;
  try { files = readdirSync(EMOJIS_DIR).filter((f) => EMOJI_NAME_RE.test(f)); } catch (e) {
    if (e.code === 'ENOENT') return { emoji: { state: 'not_enabled' } };
    throw httpErr(500, 'E_IO', `表情目录读取失败：${e.message}`);
  }
  const index = readEmojiIndex();
  const usage = {};
  for (const r of readJsonlTail(SPEAK_LOG, 512 * 1024).rows) {
    if (!r.emoji) continue;
    const e = (usage[r.emoji] ??= { count: 0, last: null });
    e.count += 1;
    if (!e.last || String(r.ts) > String(e.last)) e.last = r.ts;
  }
  const kw = (q.get('q') || '').trim();
  const items = files.map((f) => {
    let size = 0;
    try { size = statSync(join(EMOJIS_DIR, f)).size; } catch { /* 刚被并发删了 */ }
    return { name: f, desc: index[f] ?? null, size, used: usage[f]?.count ?? 0, last: usage[f]?.last ?? null };
  }).filter((i) => !kw || i.name.includes(kw) || (i.desc ?? '').includes(kw));
  const sort = q.get('sort') === 'name' ? 'name' : 'usage';
  items.sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : (b.used - a.used) || a.name.localeCompare(b.name)));
  return {
    emoji: {
      state: 'ready',
      items,
      stats: { total: items.length, neverUsed: items.filter((i) => !i.used).length, trash: existsSync(join(EMOJIS_DIR, '.trash')) ? readdirSync(join(EMOJIS_DIR, '.trash')).length : 0 },
    },
  };
}

// GET /api/emoji/<name>：图片流（扩展名白名单 + nosniff + 防穿越）
function serveEmojiFile(name, res) {
  const base = String(name ?? '').split(/[\\/]/).pop();
  if (!EMOJI_NAME_RE.test(base)) { res.writeHead(400).end(); return; }
  const p = join(EMOJIS_DIR, base);
  if (!p.startsWith(EMOJIS_DIR)) { res.writeHead(400).end(); return; }
  try {
    const ext = base.split('.').pop().toLowerCase();
    const ct = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext];
    res.writeHead(200, { 'Content-Type': ct, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(p));
  } catch { res.writeHead(404).end('not found'); }
}

// POST /api/emoji/gate {enabled}：表情硬闸开关（一键切换，写 config.emojiGate.enabled + 自动备份）
// 闸门本体在适配器出站链（outbound.mjs 现读 config，切换即时生效无需重启）
function apiEmojiGate(body) {
  const hasEnabled = typeof body.enabled === 'boolean';
  const hasWindow = body.window != null;
  const hasMax = body.max != null;
  if (!hasEnabled && !hasWindow && !hasMax) throw httpErr(400, 'E_BAD_PARAM', '需要 enabled / window / max 至少一项');
  if (hasWindow && (!Number.isInteger(Number(body.window)) || Number(body.window) < 2 || Number(body.window) > 50)) throw httpErr(400, 'E_BAD_PARAM', 'window 必须是 2~50 的整数');
  if (hasMax && (!Number.isInteger(Number(body.max)) || Number(body.max) < 1 || Number(body.max) > 30)) throw httpErr(400, 'E_BAD_PARAM', 'max 必须是 1~30 的整数');
  let st;
  try { st = configState(); } catch (e) { throw httpErr(500, 'E_IO', `config.json 读取失败：${e.message}`); }
  // C8：写回不基于进入函数时的快照——与配置页 apply 并发时整体覆盖会吞掉对方变更。
  // 重读当前 config 只替换 emojiGate 键（合并写，互不覆盖）；备份仍基于进入时快照可回滚。
  let cur;
  try { cur = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { cur = JSON.parse(st.raw); }
  cur.emojiGate = {
    ...(cur.emojiGate ?? {}),
    ...(hasEnabled ? { enabled: body.enabled } : {}),
    ...(hasWindow ? { window: Number(body.window) } : {}),
    ...(hasMax ? { max: Number(body.max) } : {}),
  };
  const newRaw = JSON.stringify(cur, null, 2) + '\n';
  // 备份轮换（与两段式同款，10 份）
  let backupId = null;
  try { backupId = backupRotateConfig(st.raw); } catch (e) { throw httpErr(500, 'E_IO', `备份失败（未写入）：${e.message}`); }
  const tmp = CONFIG_PATH + '.tmp';
  writeFileSync(tmp, newRaw, 'utf8');
  try { JSON.parse(readFileSync(tmp, 'utf8')); } catch (e) { unlinkSync(tmp); throw httpErr(500, 'E_IO', `回读校验失败：${e.message}`); }
  renameSync(tmp, CONFIG_PATH);
  logConsoleOp('emoji_gate', { enabled: body.enabled });
  return { ...(cur.emojiGate ?? {}), backupId, note: '即时生效（适配器现读 config，无需重启）' };
}

// POST /api/emoji {name, dataBase64, desc, overwrite}：六道校验全过才写盘 + 同步补 index.json
// （出站只做存在性校验，鱼"知道"这张图靠 index.json 的描述——上传必须双写）
function apiEmojiUpload(body) {
  // ① basename + 文件名正则（①②合一：正则内已限扩展名白名单，svg 天然被拒）
  const base = String(body.name ?? '').split(/[\\/]/).pop();
  if (!EMOJI_NAME_RE.test(base)) throw httpErr(400, 'E_BAD_PARAM', '文件名非法（1~40 字，中文/字母/数字/横线；扩展名限 png/jpg/gif/webp，禁 svg）');
  // ③④⑤ 解码 + magic bytes + 5MB
  let buf;
  try { buf = Buffer.from(String(body.dataBase64 ?? '').replace(/^data:[^;]+;base64,/, ''), 'base64'); } catch { throw httpErr(400, 'E_BAD_PARAM', 'base64 解码失败'); }
  if (!buf.length) throw httpErr(400, 'E_BAD_PARAM', '文件内容为空');
  if (buf.length > 5 * 1024 * 1024) throw httpErr(400, 'E_BAD_PARAM', '超过 5MB 上限');
  const kind = sniffImage(buf);
  if (!kind) throw httpErr(400, 'E_BAD_PARAM', '文件头校验失败——不是真实的 PNG/JPG/GIF/WEBP（改名的 exe 不算）');
  // ⑤ resolve 前缀二次防穿越
  const dest = join(EMOJIS_DIR, base);
  if (!dest.startsWith(EMOJIS_DIR)) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  // ⑥ 防覆盖（openSync wx 语义：显式 overwrite 时旧图先进回收站）
  const trash = join(EMOJIS_DIR, '.trash');
  if (existsSync(dest)) {
    if (!body.overwrite) throw httpErr(409, 'E_EXISTS', `同名文件已存在——要覆盖请勾选"覆盖"（原图会进回收站）`);
    mkdirSync(trash, { recursive: true });
    renameSync(dest, join(trash, `${Date.now()}-${base}`));
  }
  mkdirSync(EMOJIS_DIR, { recursive: true });
  writeFileSync(dest, buf);
  const descFinal = String(body.desc ?? '').trim().slice(0, 200) || '（未写描述——鱼不一定知道何时用它）';
  const idx = readEmojiIndex();
  idx[base] = descFinal;
  writeEmojiIndex(idx);
  logConsoleOp('emoji_upload', { name: base, size: buf.length, overwrite: Boolean(body.overwrite) });
  return { name: base, kind, size: buf.length, desc: descFinal };
}

// POST /api/emoji/rename {from, to}：文件改名 + index.json 键同步搬移
// （鱼写 [表情: 文件名] 靠"从索引原样抄"——键与文件必须同改，只改一边她就会对着死键说话）
function apiEmojiRename(body) {
  const from = String(body.from ?? '').split(/[\\/]/).pop();
  const to = String(body.to ?? '').trim().split(/[\\/]/).pop();
  if (!EMOJI_NAME_RE.test(from)) throw httpErr(400, 'E_BAD_PARAM', '旧文件名非法');
  if (!EMOJI_NAME_RE.test(to)) throw httpErr(400, 'E_BAD_PARAM', '新文件名非法（1~40 字，中文/字母/数字/横线）');
  if (from === to) throw httpErr(400, 'E_BAD_PARAM', '新旧名字相同');
  const extOf = (s) => (s.match(/\.([a-z]+)$/i)?.[1] ?? '').toLowerCase();
  if (extOf(from) !== extOf(to)) throw httpErr(400, 'E_BAD_PARAM', `扩展名必须保持 .${extOf(from)}——改名只改主名，不动图片类型`);
  const src = join(EMOJIS_DIR, from);
  if (!src.startsWith(EMOJIS_DIR)) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  if (!existsSync(src)) throw httpErr(404, 'E_NOT_FOUND', '旧文件不存在');
  const dst = join(EMOJIS_DIR, to);
  if (!dst.startsWith(EMOJIS_DIR)) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  if (existsSync(dst)) throw httpErr(409, 'E_EXISTS', '新名字已被占用');
  const idx = readEmojiIndex();
  const desc = idx[from];
  // 先文件后索引；索引写失败回滚文件名（两边要么同旧要么同新，不留死键）
  renameSync(src, dst);
  try {
    delete idx[from];
    if (desc !== undefined) idx[to] = desc;
    writeEmojiIndex(idx);
  } catch (e) {
    try { renameSync(dst, src); } catch { /* 回滚也失败：只能留痕让主人手工对齐 */ }
    throw httpErr(500, 'E_INDEX_FAIL', '索引写入失败，已回滚文件名：' + e.message);
  }
  logConsoleOp('emoji_rename', { from, to, hadDesc: desc !== undefined });
  return { from, to, desc: (typeof desc === 'string' ? desc : desc?.desc) ?? null };
}

// DELETE /api/emoji/<name>：移入 .trash/<ts>-<name>（不真删），index.json 移除该键
function apiEmojiDelete(name) {
  const base = String(name ?? '').split(/[\\/]/).pop();
  if (!EMOJI_NAME_RE.test(base)) throw httpErr(400, 'E_BAD_PARAM', '文件名非法');
  const dest = join(EMOJIS_DIR, base);
  if (!dest.startsWith(EMOJIS_DIR)) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  if (!existsSync(dest)) throw httpErr(404, 'E_NOT_FOUND', '文件不存在');
  const trash = join(EMOJIS_DIR, '.trash');
  mkdirSync(trash, { recursive: true });
  const trashName = `${Date.now()}-${base}`;
  renameSync(dest, join(trash, trashName));
  const idx = readEmojiIndex();
  const hadDesc = base in idx;
  const oldDesc = idx[base];
  delete idx[base];
  writeEmojiIndex(idx);
  logConsoleOp('emoji_delete', { name: base, trash: trashName, hadDesc, oldDesc: (oldDesc ?? '').slice(0, 100) });
  return { name: base, trash: trashName };
}

// ══════════ G8：运维页 ══════════
// GET /api/ops：操作流水最近 20 条（tail 16KB，绝不整文件读）
function apiOps() {
  const r = readJsonlTail(join(ADAPTER_DIR, 'state', 'ops.jsonl'), 16 * 1024);
  if (r.state !== 'ready') return { ops: { state: r.state, items: [] } };
  return { ops: { state: 'ready', items: r.rows.slice(-20).reverse() } };
}

// 会话清理：spawn maintenance.mjs（预览无参 / 执行 --apply），输出文本透传 + 数字提取。
// --ws 鱼缸路径（2026-11-29 审计中危⑦）：限定只清理鱼缸工作区的条目——不带它会把清理范围
// 放大到整库，人工开着的其他 ZCode 会话条目也可能被扫进去（脚本自身有"最近 10 分钟活跃不动"
// 的保护，但范围约束本来就该由调用方给足）
function runPrune(apply) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(ADAPTER_DIR, 'maintenance.mjs'), '--ws', FISHPOND, ...(apply ? ['--apply'] : [])],
      { cwd: ADAPTER_DIR, timeout: 60_000, windowsHide: true, maxBuffer: 128 * 1024 },
      (err, stdout, stderr) => {
        const out = String(stdout || '').trim();
        if (err) {
          resolve({ ok: false, error: `退出码 ${err.code ?? '?'}：${(String(stderr || err.message).split('\n')[0] || '').slice(0, 160)}` });
          return;
        }
        const m = out.match(/将软删 (\d+) 条/);
        resolve({ ok: true, tasks: m ? Number(m[1]) : null, output: out.split(/\r?\n/).slice(-8) });
      });
  });
}

// POST /api/actions/shutdown {confirm:'SHUTDOWN'}：关闭控制台（联动语义=主动关才下线鱼：
// 适配器在线时先走 offline 全家桶，再退出自己。SIGTERM/强杀/崩溃路径完全不碰鱼——安全铁律）
async function apiShutdown(body) {
  if (body.confirm !== 'SHUTDOWN') throw httpErr(400, 'E_BAD_PARAM', 'confirm 必须是 SHUTDOWN（关闭控制台不可逆，二次确认）');
  let fishOffline = false;
  const st = await fetchAdapter('/stats', 1500);
  if (st && st.status === 200 && st.body?.ok) {
    const off = await apiModeAction({ target: 'offline', confirm: 'OFFLINE' });
    fishOffline = Boolean(off.ok);
  }
  logConsoleOp('shutdown', { fishOffline });
  // 响应发出后延迟退出（给前端留收包时间）；exit 前不再做任何事
  setTimeout(() => process.exit(0), 1200).unref();
  return { shuttingDown: true, fishOffline };
}

// POST /api/actions/open-logs：explorer 打开日志目录（固定路径无参数，本机无害）
function apiOpenLogs() {
  try {
    childSpawn('explorer.exe', [join(ADAPTER_DIR, 'logs')], { detached: true, stdio: 'ignore' }).unref();
    return { opened: true };
  } catch (e) {
    throw httpErr(500, 'E_IO', `打开目录失败：${e.message}`);
  }
}

// ══════════ G8b：人格卡编辑（persona.md——主人创作的人格设定，非记忆，不属审阅闸门）══════════
// 特性：唤醒时每次现读盘 → 保存即生效无需重启（与 config 的快照语义不同，UI 必须标明）
// 保护：baseHash 防并发覆盖（编辑期间文件被外部改过 → 409）+ .bak 备份 + ops 流水 + 长度上限
function apiGetPersona() {
  let txt;
  try { txt = readFileSync(PERSONA_PATH, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { persona: { state: 'not_enabled' } };
    throw httpErr(500, 'E_IO', `persona.md 读取失败：${e.message}`);
  }
  return { persona: { state: 'ready', content: txt, hash: sha1(txt).slice(0, 12), chars: txt.length, lines: txt.split('\n').length } };
}

function apiSavePersona(body) {
  const content = typeof body.content === 'string' ? body.content : '';
  if (!content.trim()) throw httpErr(400, 'E_BAD_PARAM', '人格卡不能为空（空人格 = 鱼失忆失格）');
  if (content.length > 20_000) throw httpErr(400, 'E_BAD_PARAM', `超过 2 万字上限（当前 ${content.length} 字）——人格卡每次唤醒全文内嵌，太长会吃掉 token 预算`);
  let cur = null;
  try { cur = readFileSync(PERSONA_PATH, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw httpErr(500, 'E_IO', `persona.md 读取失败：${e.message}`);
  }
  if (body.baseHash && cur != null && sha1(cur).slice(0, 12) !== body.baseHash) {
    throw httpErr(409, 'E_CONFLICT', '人格卡在编辑期间被外部修改过——请刷新后重试（防止覆盖别人的改动）');
  }
  if (cur === content) throw httpErr(400, 'E_BAD_PARAM', '内容没有任何变化');
  try {
    if (cur != null) writeFileSync(PERSONA_PATH + '.bak', cur, 'utf8'); // 单备份（上一次的版本）
    const tmp = PERSONA_PATH + '.tmp';
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, PERSONA_PATH);
  } catch (e) {
    throw httpErr(500, 'E_IO', `写入失败：${e.message}（原文件未动，备份在 persona.md.bak）`);
  }
  logConsoleOp('persona_edit', { chars: content.length, backup: cur != null });
  return { persona: { state: 'ready', hash: sha1(content).slice(0, 12), chars: content.length, saved: true, effectiveNow: true } };
}

// ══════════ G8c：表情包回收站 ══════════
// 文件名格式 <ms时间戳>-<原名>；删除时的原描述从 ops.jsonl 反查（emoji_delete 的 detail.trash 匹配）
function apiEmojiTrash() {
  const trashDir = join(EMOJIS_DIR, '.trash');
  let files;
  try { files = readdirSync(trashDir).filter((f) => /^\d+-.+/.test(f)); } catch (e) {
    if (e.code === 'ENOENT') return { trash: { state: 'not_enabled', items: [] } };
    throw httpErr(500, 'E_IO', `回收站读取失败：${e.message}`);
  }
  // ops 流水建 trash 文件名 → 原描述 索引（同名多次删除取最新）
  const descBy = {};
  try {
    for (const o of readJsonlTail(join(ADAPTER_DIR, 'state', 'ops.jsonl'), 256 * 1024).rows) {
      if (o && o.action === 'emoji_delete' && o.detail?.trash) {
        descBy[o.detail.trash] = o.detail.oldDesc && o.detail.hadDesc ? o.detail.oldDesc : null;
      }
    }
  } catch { /* 流水读不了 → 描述留空 */ }
  const items = files.map((f) => {
    const m = f.match(/^(\d+)-(.+)$/);
    const size = (() => { try { return statSync(join(trashDir, f)).size; } catch { return 0; } })();
    return {
      trashName: f,
      name: m ? m[2] : f, // 原名（恢复时用）
      deletedAt: m ? new Date(Number(m[1])).toISOString() : null,
      size,
      oldDesc: descBy[f] ?? null,
    };
  }).sort((a, b) => String(b.deletedAt ?? '').localeCompare(String(a.deletedAt ?? '')));
  return { trash: { state: 'ready', items } };
}

// GET /api/emoji-trash-img?name=<trash文件名>：回收站缩略图（query 传名——路径含 / 会撞图片流路由）
function serveTrashImg(name, res) {
  if (!/^\d+-[\w\u4e00-\u9fa5-]{1,40}\.(png|jpe?g|gif|webp)$/i.test(String(name ?? ''))) { res.writeHead(400).end(); return; }
  const p = join(EMOJIS_DIR, '.trash', String(name));
  if (!p.startsWith(join(EMOJIS_DIR, '.trash'))) { res.writeHead(400).end(); return; }
  try {
    const ext = p.split('.').pop().toLowerCase();
    const ct = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext];
    res.writeHead(200, { 'Content-Type': ct, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(p));
  } catch { res.writeHead(404).end(); }
}

// POST /api/emoji/trash/restore {trashName, desc?}——搬回库里 + 索引恢复（描述优先级：请求 > ops 流水 > 空）
function apiEmojiRestore(body) {
  const trashName = String(body.trashName ?? '');
  if (!/^\d+-[\w\u4e00-\u9fa5-]{1,40}\.(png|jpe?g|gif|webp)$/i.test(trashName)) throw httpErr(400, 'E_BAD_PARAM', 'trashName 非法');
  const src = join(EMOJIS_DIR, '.trash', trashName);
  const origName = trashName.replace(/^\d+-/, '');
  const dest = join(EMOJIS_DIR, origName);
  if (!src.startsWith(join(EMOJIS_DIR, '.trash')) || !dest.startsWith(EMOJIS_DIR)) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  if (!existsSync(src)) throw httpErr(404, 'E_NOT_FOUND', '回收站里没有这个文件');
  if (existsSync(dest)) throw httpErr(409, 'E_EXISTS', `库里已有同名「${origName}」——先删掉现有的再来恢复`);
  renameSync(src, dest);
  // 描述恢复
  let desc = typeof body.desc === 'string' && body.desc.trim() ? body.desc.trim().slice(0, 200) : null;
  if (!desc) {
    try {
      const rows = readJsonlTail(join(ADAPTER_DIR, 'state', 'ops.jsonl'), 256 * 1024).rows;
      for (let i = rows.length - 1; i >= 0; i--) {
        const o = rows[i];
        if (o?.action === 'emoji_delete' && o.detail?.trash === trashName) { desc = o.detail.hadDesc ? o.detail.oldDesc : null; break; }
      }
    } catch { /* 流水读不了 */ }
  }
  const idx = readEmojiIndex();
  if (!idx[origName]) idx[origName] = desc || '（从回收站恢复——原描述未找到，建议补写）';
  writeEmojiIndex(idx);
  logConsoleOp('emoji_restore', { name: origName, from: trashName });
  return { name: origName, desc: idx[origName], restored: true };
}

// ══════════ G8d：自动化任务页（学习/信箱/日记/清理）══════════
// ⚠ 五轮协议实测结论：stdio 模式的 app-server 不暴露 automation RPC 方法面（automation/list 等属
//   桌面 UI 连接通道）→ 诚实降级：本页为**只读状态展示**，启停引导去 ZCode 桌面版 Automations 页面。
// 任务库 sqlite 只读（readOnly:true，任务书允许）；例外：apiTaskRemove 归档后直删任务行
// （server.mjs 下方，DatabaseSync + 无 busy 超时——锁竞争时阻塞事件循环，已知债）。
function apiAutomations() {
  const TASK_DB = process.env.USERPROFILE
    ? join(process.env.USERPROFILE, '.zcode', 'v2', 'tasks-index.sqlite')
    : join(homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
  let items = [];
  let dbState = 'ready';
  let dbError = null;
  let db = null;
  try {
    db = new DatabaseSync(TASK_DB, { readOnly: true });
    const rows = db.prepare('SELECT automation_id, title, cron_expr, enabled, lifecycle_status, last_run_at, next_run_at, run_count, updated_at FROM automations ORDER BY title').all();
    // 每任务 run 聚合（次数 + 最近结果）
    const runs = db.prepare('SELECT automation_id, COUNT(*) n, MAX(scheduled_at) last, SUM(CASE WHEN outcome = \'succeeded\' THEN 1 ELSE 0 END) ok FROM automation_runs GROUP BY automation_id').all();
    const byId = new Map(runs.map((r) => [r.automation_id, r]));
    const kindOf = titleKindOf;
    items = rows.map((r) => {
      const agg = byId.get(r.automation_id);
      return {
        id: r.automation_id,
        title: r.title,
        cron: r.cron_expr,
        enabled: Number(r.enabled) === 1,
        lifecycle: r.lifecycle_status ?? null,
        lastRunAt: r.last_run_at ?? null,
        nextRunAt: r.next_run_at ?? null,
        runCount: Number(r.run_count ?? 0),
        runs: agg ? { n: Number(agg.n), last: agg.last ?? null, ok: Number(agg.ok ?? 0) } : { n: 0, last: null, ok: 0 },
        kind: kindOf(r.title),
      };
    });
  } catch (e) {
    dbState = e.code === 'ENOENT' ? 'not_enabled' : 'degraded';
    dbError = String(e.message ?? e);
  } finally {
    try { db?.close(); } catch { /* 已关 */ }
  }

  // 学习积压：游标 {date,line} vs logs/chat/ 切片（切片版 2026-11-29；含 cursorOverflow 显红，见 learnBacklog 注释）
  let backlog = learnBacklog(); // 游标降级时也返回（degraded 已留痕）
  let vocabMtime = null;
  try { vocabMtime = statSync(join(FISHPOND, 'memory', 'vocab.json')).mtime.toISOString(); } catch { /* 无 */ }

  return { automations: { state: dbState, error: dbError, items, backlog, vocabMtime } };
}

// ══════════ G8e：学习/日记手动触发（按钮跑）+ 定时任务移除 ══════════
// 手动触发机制：spawn 短命 app-server → session/create（完整 workspace 参数，协议实测通）→
// subscribe → session/send（任务书 prompt + 原任务 modelSelection，不带 toolDenylist——
// 需要 Read/Write/Edit；fishpond 的 fish-guard hooks 继续兜底）→ 收终止事件 → close。
// 学习/日记的 cron 条目移除后由本机制取代（"不按不进行"）；prompt 真源=任务书文件（可随时编辑）。
// 2026-11-28 更正：上面这句此前名不副实——runTaskAsync 实际优先读 tasks-manual.json 的归档快照、任务书
// 只做回落，两处各改各的悄悄漂移（快照停在旧版，任务书上的修复一条没进生产）。现在只认任务书，
// 见 runTaskAsync；tasks-manual.json 只剩归档用途（apiTaskRemove 把删掉的定时任务快照存进去）。
const TASKS_MANUAL = join(HERE, 'tasks-manual.json');
const TASK_DB = join(process.env.USERPROFILE ?? homedir(), '.zcode', 'v2', 'tasks-index.sqlite');
const TASK_USAGE = join(ADAPTER_DIR, 'state', 'task-usage.jsonl'); // 学习/日记任务 token 流水（每次 done 一行，控制台 token 统计合并用）
const TASK_QUARANTINE = join(ADAPTER_DIR, 'state', 'quarantine'); // 任务写出的"任务书外文件"隔离区（task-guard.mjs）
const TASK_PROMPTS = { learn: join(FISHPOND, '.learner-prompt.md'), diary: join(FISHPOND, '.diary-prompt.md') };
const TASK_MODEL_DEFAULT = {
  learn: { providerId: 'bigmodel-standard-api', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } }, // 库内原任务快照（Flash 而非满推理）
  diary: { providerId: 'bigmodel-standard-api', modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } },
};
const TASK_TIMEOUT_MS = { learn: 20 * 60_000, diary: 10 * 60_000 };
// 任务宽松版 denylist：保 Read/Write/Edit/Glob/Grep/TodoWrite（学习/日记要读写盘 + 枚举目录——Glob 禁了会逼模型 Read 硬读目录），
// 禁危险与外联面（Bash/Agent/Task 族/Web/Skill/MCP 插件族）。巡逻的 DENY_ALL 全禁版在适配器侧，两不相扰。
const TASK_DENY = [
  'Bash', 'Shell', 'Agent', 'Task', 'TaskOutput', 'TaskStop', 'SendMessage', 'ReadSessionContext', 'ReadTopicResource',
  'WebFetch', 'WebSearch', 'Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'MultiEdit', 'LS', 'CompatReadLocalFile', 'PluginTool', 'Workflow',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'CronCreate', 'CronDelete', 'CronList', 'CronUpdate', 'CronRead',
  'OffPeakCreate', 'OffPeakList', 'OffPeakUpdate', 'OffPeakResume',
  // MCP 全族（probe2 实测模型真会试着调 node_repl 列目录——hooks 虽拦，denylist 深度防御也点名）
  'mcp__node_repl__js',
  'mcp__plugin_zcode-fox-widget_whale__whale_balance',
  'mcp__plugin_zcode-fox-widget_whale__whale_config',
  'mcp__plugin_zcode-fox-widget_whale__whale_widget',
  'mcp__plugin_zcode-fox-widget_whale__whale_last_turn',
  'mcp__plugin_prts-boot_prts-boot__prts_boot_config',
  'mcp__plugin_prts-boot_prts-boot__prts_boot_replay',
  'mcp__plugin_prts-boot_prts-boot__prts_boot_status',
  'mcp__tools__report_image',
  'mcp__tools__report_input',
  'mcp__tools__report_image_content',
  'mcp__tools__report',
  'mcp__tools__checkpoint',
  'mcp__tools__checkpoint_rollback',
  'mcp__tools__workflow_init',
  'mcp__tools__workflow_execute',
];

// 生效模型：config.tasks.learnModel/diaryModel（配置页可改）→ 回落默认快照。
// 形状统一为协议 modelSelection {providerId, modelId, options:{reasoningLevel}}；空 provider/modelId 返回 null（走全局默认）
function effectiveTaskModel(kind) {
  let conf = null;
  try { conf = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).tasks?.[`${kind}Model`] ?? null; } catch { /* 读不到回落 */ }
  const src = conf && conf.providerId && conf.modelId ? conf : TASK_MODEL_DEFAULT[kind];
  if (!src?.providerId || !src?.modelId) return null;
  return {
    providerId: String(src.providerId), modelId: String(src.modelId),
    ...(src.reasoningLevel || src.options?.reasoningLevel ? { options: { reasoningLevel: src.reasoningLevel ?? src.options?.reasoningLevel } } : {}),
  };
}

// chat.jsonl 的行数/当日消息热读已迁往 chat-slices.mjs（2026-11-29 切片防线 B1）：
// sliceDates / sliceLineCount / readLearnerCursor / writeLearnerCursor / backlogOf / clampCursor，
// 独立模块可单测（test-chat-slices.mjs）。旧 chatJsonlLines / todayMessageCount 随主文件冻结一并退役

function learnBacklog() {
  const cur = readLearnerCursor(FISHPOND);
  if (cur.degraded) logConsoleOp('learner-cursor-legacy', { note: '游标旧格式/损坏/缺失，降级 {今日,0}——历史切片视为已学，不重读' });
  // 钳制兜底（2026-11-26/28 两犯硬闸的切片版延续）：虚推指纹（line 超过该片行数 / 日期越界）
  // 在轮询路径直接写回——apiTaskRun 之外的所有触发路径都会被这里自愈
  const fix = clampCursor(FISHPOND, cur);
  if (fix) {
    try {
      writeLearnerCursor(FISHPOND, fix);
      logConsoleOp('learner-cursor-clamp', { from: `${cur.date}:${cur.line}`, to: `${fix.date}:${fix.line}`, note: `AI 虚推（${fix.clamped}），代码回拨（切片版）` });
      console.log(`[learner-clamp] 游标越界回拨: ${cur.date}:${cur.line} → ${fix.date}:${fix.line}`);
      cur = { date: fix.date, line: fix.line };
    } catch { /* 写回失败，overflow 照常显红 */ }
  }
  const b = backlogOf(FISHPOND, cur);
  return { cursorDate: cur.date, cursorLine: cur.line, chatLines: b.total, unlearned: b.unlearned, cursorOverflow: b.overflow };
}

// ── D5 共享件：三组原本逐字复制的样板收敛 ──

// 配置备份轮换（10 份，时间序）：apiApplyConfig 与 apiEmojiGate 原先两份
function backupRotateConfig(raw) {
  mkdirSync(CONFIG_BACKUP_DIR, { recursive: true });
  const backupId = `config-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(join(CONFIG_BACKUP_DIR, backupId), raw, 'utf8');
  const olds = readdirSync(CONFIG_BACKUP_DIR).filter((f) => f.startsWith('config-')).sort();
  while (olds.length > 10) unlinkSync(join(CONFIG_BACKUP_DIR, olds.shift()));
  return backupId;
}

// 任务标题 → kind（apiAutomations 与 apiTaskRemove 快照原先两份同构）
function titleKindOf(title) {
  const t = String(title ?? '');
  if (t.includes('学习')) return 'learn';
  if (t.includes('信箱')) return 'inbox';
  if (t.includes('日记')) return 'diary';
  if (t.includes('清理') || t.includes('维护')) return 'clean';
  return 'other';
}

// 学习积压快照：apiAutomations / apiTaskRun / apiTaskStatus 共用（实现见上方切片版 learnBacklog）
// null = 游标或日志读不到（调用方各自决定缺文件时"不显示/放行"）。
// cursorOverflow（2026-11-22 实测）：learner 会话自己 Edit 游标无钳制，一次虚推到 2556（实际仅 2198 行）
// → 积压永远算 0、空跑短路永远触发、学习链路静默断裂。越界标出，卡片显红。
// （切片版历史：+2 容忍带与旧格式钳制随主文件退役——切片版 clampCursor 精确到行，无需容忍带）

const taskRuns = new Map(); // kind -> { status, startedAt, finishedAt, sessionId, error }
const taskEventLog = []; // 诊断：最近一次运行的事件形状（runTaskAsync 写入，status 端点暴露）
const TASK_CHILD_PID = join(ADAPTER_DIR, 'state', 'task-child.json'); // 学习子进程 pid 记录（C2 幽灵任务收割用）

// —— 孤儿任务收割（C2）：控制台重启会丢 taskRuns 内存态，而学习子进程（Windows 不随父退出）
// 继续写 vocab/.learner-cursor——状态端点却显示"未运行过"，再点启动=双进程并发互踩文件。
// 启动时按 pid 记录收割残留子进程（确认命令行含 app-server 才杀，防 pid 复用误伤）。
function reapOrphanTask() {
  let rec = null;
  try { rec = JSON.parse(readFileSync(TASK_CHILD_PID, 'utf8')); } catch { return; }
  const pid = Number(rec?.pid);
  if (!pid) { try { unlinkSync(TASK_CHILD_PID); } catch {} return; }
  try {
    process.kill(pid, 0); // 探活：已死只清记录
  } catch {
    try { unlinkSync(TASK_CHILD_PID); } catch {}
    return;
  }
  try {
    const cmdline = execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ForEach-Object { [string]$_.CommandLine }`],
      { timeout: 8000 }).toString();
    if (/app-server/i.test(cmdline)) {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], { timeout: 8000 });
      logConsoleOp('task-orphan-kill', { pid, kind: rec.kind ?? null, startedTs: rec.ts ?? null, note: '控制台重启期间的孤儿任务子进程' });
      taskRuns.set(rec.kind ?? 'learn', { status: 'error', startedAt: rec.ts ?? Date.now(), finishedAt: Date.now(), error: '控制台重启，孤儿子进程已收割' });
    }
  } catch (e) {
    logConsoleOp('task-orphan-kill', { pid, err: String(e.message ?? e) });
  }
  try { unlinkSync(TASK_CHILD_PID); } catch {}
}

function readTasksManual() {
  try { return JSON.parse(readFileSync(TASKS_MANUAL, 'utf8')); } catch { return { archivedAt: null, tasks: {} }; }
}
function writeTasksManual(data) {
  const tmp = TASKS_MANUAL + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  renameSync(tmp, TASKS_MANUAL);
}

// 学习任务待读切片清单（2026-11-29 切片防线 B2）：游标日之后的切片按序列出——游标日标 offset
// （=游标 line+1），其余从头读；空清单 = 无积压（任务书据此"无新增"短路）。日记任务书不含此
// 占位符，多余键无害（fillPlaceholders 找不到占位符就不替换）。游标降级语义与 learnBacklog 一致
function learnSliceTodo() {
  const cur = readLearnerCursor(FISHPOND);
  const todo = sliceDates(FISHPOND).filter((d) => d >= cur.date);
  if (!todo.length) return '（无未学切片——没有新消息可学，直接结束回复"无新增"）';
  return todo.map((d) => d === cur.date
    ? `- <fishpond目录>\\logs\\chat\\${d}.jsonl —— 游标日切片：Read offset=${cur.line + 1}，limit=400（前 ${cur.line} 行已学，绝不从头读）`
    : `- <fishpond目录>\\logs\\chat\\${d}.jsonl —— 从头读：Read limit=400`).join('\n');
}

// 占位符值表（任务书运行时渲染用）：真实值只从 config.json 与目录常量来——
// 任务书里只写 <fishpond目录>/<鱼QQ号> 等占位符，发模型前现填（fillPlaceholders）。
// 值缺失的键自动跳过（占位符保持原样，不瞎填）
function placeholderValues() {
  let c = {};
  try { c = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { /* 缺 config 占位符不渲染 */ }
  return {
    '<fishpond目录>': FISHPOND,
    '<fish-adapter目录>': ADAPTER_DIR,
    '<zcode数据目录>': join(homedir(), '.zcode'),
    '<鱼QQ号>': c.onebot?.selfId ?? '',
    '<鱼号>': c.onebot?.selfId ?? '',
    '<你的QQ号>': c.ownerQQ ?? '',
    '<鱼名>': c.botName ?? '',
    '<群号>': (c.allow?.groups ?? [])[0] ?? '',
    '<待读切片清单>': learnSliceTodo(),
  };
}

// POST /api/tasks/remove {id, confirm:'REMOVE'}：快照归档 → 删除 automations 行（runs 历史保留）
// 这是全控制台唯一一处直写任务库（用户明确要求的删除；当前四条均已 paused，无调度中风险）
function apiTaskRemove(body) {
  if (body.confirm !== 'REMOVE') throw httpErr(400, 'E_BAD_PARAM', 'confirm 必须是 REMOVE');
  if (typeof body.id !== 'string' || !body.id) throw httpErr(400, 'E_BAD_PARAM', 'id 必填');
  let db = null;
  try {
    db = new DatabaseSync(TASK_DB);
    const row = db.prepare('SELECT automation_id, title, cron_expr, model_selection FROM automations WHERE automation_id = ?').get(body.id);
    if (!row) throw httpErr(404, 'E_NOT_FOUND', '任务库里没有这条 automation（可能已删）');
    const kindOf = titleKindOf;
    const snap = readTasksManual();
    snap.archivedAt = new Date().toISOString();
    snap.tasks[kindOf(row.title) + '_' + row.automation_id.slice(-6)] = {
      id: row.automation_id, title: row.title, cron: row.cron_expr,
      // prompt 不入快照（2026-11-28 轻档清挂账）：任务真源已切到任务书文件（fail-closed），归档快照
      // 里的旧 prompt 只是历史标本——躺着像真源，正是 style.json 事件的温床（注释说真源在 A、
      // 实际读的是 B，修复静默失效）。归档只留元数据（何时删的什么任务、什么cron），
      // 指令考古走 git 历史与任务书本身；任务库里被删行的 prompt 随行删除，不另存
      modelSelection: (() => { try { return JSON.parse(row.model_selection ?? 'null'); } catch { return null; } })(),
      removedAt: new Date().toISOString(),
    };
    writeTasksManual(snap);
    db.prepare('DELETE FROM automations WHERE automation_id = ?').run(body.id);
    logConsoleOp('automation_remove', { id: body.id, title: row.title });
    return { removed: body.id, title: row.title, archived: true };
  } finally {
    try { db?.close(); } catch { /* 已关 */ }
  }
}

// 会话跑一次任务（异步后台；状态进 taskRuns）——G9 协议会话路线（与巡逻 wake 同一协议，生产验证）：
// 短命 spawn app-server → session/create → subscribe → send(prompt + modelSelection + TASK_DENY) → 收终止事件 → close → kill。
// 独立子进程，与适配器常驻的巡逻 app-server 互不干扰。模型来自 config.tasks.learnModel/diaryModel（配置页可改）。
// （G8e 曾改走 CLI -p 是因当时试的会话形态卡 MCP 认证循环；G9 用 wake 同款参数实测 6s 跑通，非协议问题。）
// 任务直连的前提（glmDirect 已启用 + 密钥形态可用）：唤醒与两个任务的直连分支共用同一口径。直连可用时
// 学习/日记不再需要 ZCode；没启用时走下面的 ZCode 会话路径（回退，老链路原样保留）
const glmDirectReady = (g) => g?.enabled === true && typeof g?.apiKey === 'string' && g.apiKey !== '' && !/[<>]/.test(g.apiKey);
async function runTaskAsync(kind) {
  const st = taskRuns.get(kind);
  // 启动准备（读任务书 → 渲染占位符 → 任务前快照）在 task-guard.mjs 的 prepareTaskRun：全是本地读取，
  // 测试能真实执行。这个函数要启动真实模型会话、测试进不去——逻辑放在这里，出错只能等上线后点按钮
  // 才暴露（2026-11-28 实锤：一处"赋值在前、声明在后"的暂时性死区让学习任务一启动就报错）
  // prompt 只认任务书这一处：读不到直接报错让人修，不回落到可能过时的快照（见上方 G8e 注释）
  const prep = prepareTaskRun({
    kind,
    taskBookPath: TASK_PROMPTS[kind],
    taskBookName: kind === 'learn' ? '.learner-prompt.md' : '.diary-prompt.md',
    fishpond: FISHPOND,
    render: (p) => fillPlaceholders(p, placeholderValues()),
  });
  if (!prep.ok) {
    taskRuns.set(kind, { status: 'error', startedAt: st.startedAt, finishedAt: Date.now(), error: prep.error });
    return;
  }
  const { prompt, before } = prep; // 之后只读不写——没有分离的声明与赋值，就没有"先用后声明"

  // —— 日记直连路径（任务直连化阶段 1，2026-12-13）：不需要 ZCode——控制台读素材、按供应商档案调接口（JSON
  // 模式，见 docs/学习与日记直连计划.md 的实测结论）、自己落盘。直连未启用/无密钥时回落到下面的 ZCode 会话
  // 路径（回退）。学习任务不走这条：多候选的 JSON 合并与质量对照未做（阶段 2）。直连分支的落盘是
  // 控制台自己的代码写任务书内路径，没有"AI 拿工具乱写"的风险面，故不做 stray 快照对比
  if (kind === 'diary') {
    const g = readAdapterCfgSafe().glmDirect ?? {};
    const directReady = glmDirectReady(g);
    if (directReady) {
      const date = localDay(new Date());
      const readIf = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
      const chatDir = join(FISHPOND, 'logs', 'chat');
      const todayLines = extractChatLines(readIf(join(chatDir, `${date}.jsonl`)));
      const yestLines = extractChatLines(readIf(join(chatDir, `${localDay(new Date(Date.now() - 86_400_000))}.jsonl`))).slice(0, 800);
      if (!todayLines.length && !yestLines.length) {
        // 与 ZCode 版同一语义："今天没动静，不写"——素材为零时直接短路，不调模型（零成本）
        taskRuns.set(kind, { status: 'done', startedAt: st.startedAt, finishedAt: Date.now(), note: '今天没动静，不写（直连）', engine: 'direct' });
        return;
      }
      const botName = readAdapterCfgSafe().botName ?? '鱼';
      // 请求体按供应商档案拼（wake/providers.mjs，与唤醒同一份档案）：地址取配置写的（走中转保留），缺省用
      // 档案默认；思考 / 档位 / 流式用量"档案里有才带"（DeepSeek 不带用量参数的话 usage 会记 0）；自定义端点
      // 只发最稳的基本字段，JSON 输出靠 diary-direct 的解析层兜底。档位缺省用档案的默认档
      const P = directProviderOf({ glmDirect: g });
      try {
        const out = await runDiaryDirect({
          baseUrl: directBaseUrlOf({ glmDirect: g }),
          apiKey: g.apiKey, model: g.model ?? '', effort: g.reasoningEffort || P.effortDefault || '',
          profile: P,
          botName, persona: readIf(join(FISHPOND, 'persona.md')) ?? '', todayLines, yestLines, date,
        });
        const diaryPath = join(FISHPOND, 'diary', `${date}.md`);
        mkdirSync(dirname(diaryPath), { recursive: true });
        writeFileSync(diaryPath, out.diary + '\n', 'utf8');
        try {
          appendFileSync(TASK_USAGE, JSON.stringify({
            ts: new Date().toISOString(), kind: 'diary', sessionId: null,
            usage: {
              inputTokens: out.usage?.prompt_tokens ?? 0, outputTokens: out.usage?.completion_tokens ?? 0,
              totalTokens: out.usage?.total_tokens ?? 0, cacheReadTokens: out.usage?.prompt_tokens_details?.cached_tokens ?? 0,
              reasoningTokens: out.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
            },
          }) + '\n', 'utf8');
        } catch { /* 流水失败不影响任务结果 */ }
        taskRuns.set(kind, { status: 'done', startedAt: st.startedAt, finishedAt: Date.now(), note: '直连执行', engine: 'direct' });
        return;
      } catch (e) {
        taskRuns.set(kind, { status: 'error', startedAt: st.startedAt, finishedAt: Date.now(), error: `日记直连失败：${String(e?.message ?? e).slice(0, 140)}`, engine: 'direct' });
        return;
      }
    }
    // 直连不可用（未启用/无密钥）→ 继续走下面的 ZCode 会话路径
  }

  // —— 学习直连路径（任务直连化阶段 2，2026-12-13）：控制台读好素材（游标后的待学切片 + 数据文件现状 +
  // 未登记表情图），一次请求、不带任何工具；校验、合并、落盘、游标推进全是控制台代码（铁律由代码执行：
  // 新条目强制 candidate、confirmed 逐字节不动、主人与鱼不进名册、发言门槛 ≥5、candidates.md 只追加）。
  // 直连未启用时回落到下面的 ZCode 会话路径（回退）。落盘全是任务白名单内的文件、由控制台自己的代码写，
  // 没有"AI 拿工具乱写"的风险面，不做 stray 快照对比；解析/合并不过就不落盘、游标不动（重跑安全）
  if (kind === 'learn') {
    const cfgAll = readAdapterCfgSafe();
    const g = cfgAll.glmDirect ?? {};
    if (glmDirectReady(g)) {
      try {
        const P = directProviderOf({ glmDirect: g });
        const mat = collectLearnMaterial(FISHPOND, { imageMimes: P.imageMimes ?? ['image/jpeg', 'image/png'] });
        if (!mat.lastFed && !mat.emojiImages.length) {
          // 与 ZCode 版同一语义："清单为空、无新增"——游标不动、不调模型（零成本）
          taskRuns.set(kind, { status: 'done', startedAt: st.startedAt, finishedAt: Date.now(), note: '无新增（直连）', engine: 'direct' });
          return;
        }
        const out = await runLearnDirect({
          baseUrl: directBaseUrlOf({ glmDirect: g }),
          apiKey: g.apiKey, model: g.model ?? '', effort: g.reasoningEffort || P.effortDefault || '',
          profile: P,
          material: {
            ...mat,
            botName: cfgAll.botName ?? '鱼', botShort: cfgAll.identity?.shortName ?? '',
            fallbackDate: mat.lastFed?.date ?? localDay(new Date()),
          },
        });
        // 合并（只算不写）：现状数组在 collectLearnMaterial 里已读好。已有的记忆（未处理的候选 + 已转正进 core.md 的）
        // 从文件里读——同一个事实不再追加第二条（文件读不到按没有处理）
        const readTextSafe = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
        const merged = mergeLearnResult({
          parsed: out.result,
          vocabEntries: mat.vocabEntries, rosterEntries: mat.rosterEntries,
          nickToUid: mat.nickToUid, fishQQ: cfgAll.ownerQQ ?? '', botQQ: cfgAll.onebot?.selfId ?? '',
          groupId: mat.group, fallbackDate: mat.lastFed?.date ?? localDay(new Date()),
          unregisteredFiles: mat.unregisteredFiles,
          memoryFacts: [...memoryFactsOf(readTextSafe(join(FISHPOND, 'memory', 'candidates.md'))), ...memoryFactsOf(readTextSafe(CORE_MD))],
        });
        // 落盘：vocab → 名册 → 记忆候选 → 表情索引 → 游标，全部原子写；全部成功才推游标（中途失败重跑安全，见 applyLearnResult）
        const wrote = applyLearnResult({ fishpond: FISHPOND, merged, cursor: mat.lastFed });
        // 原始输出留底（直连没有 ZCode 会话记录，这里是"模型当时说了什么"的回查入口）；流水行记喂了哪些片
        try { writeFileSync(join(ADAPTER_DIR, 'state', 'learn-last-reply.json'), JSON.stringify({ ts: new Date().toISOString(), engine: 'direct', reply: out.reply }) + '\n', 'utf8'); } catch { /* 留底失败不影响结果 */ }
        taskRuns.set(kind, {
          status: 'done', startedAt: st.startedAt, finishedAt: Date.now(), engine: 'direct',
          note: `直连执行：行话+${merged.addVocab.length}、记忆+${merged.memoryLines.length}、名册+${merged.addRoster.length}/改名${merged.nickUpdates.length}${Object.keys(merged.emojiAdds).length ? `、表情+${Object.keys(merged.emojiAdds).length}` : ''}${merged.skipped.length ? `（跳过 ${merged.skipped.length}）` : ''}`,
        });
        try {
          appendFileSync(TASK_USAGE, JSON.stringify({
            ts: new Date().toISOString(), kind, sessionId: null,
            usage: {
              inputTokens: out.usage?.prompt_tokens ?? 0, outputTokens: out.usage?.completion_tokens ?? 0,
              totalTokens: out.usage?.total_tokens ?? 0, cacheReadTokens: out.usage?.prompt_tokens_details?.cached_tokens ?? 0,
              reasoningTokens: out.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
            },
            direct: {
              fed: mat.slices.map((s) => ({ date: s.date, from: s.from, to: s.to })),
              wrote, skipped: merged.skipped, replyChars: out.reply.length,
            },
          }) + '\n', 'utf8');
        } catch { /* 流水失败不影响任务结果 */ }
        return;
      } catch (e) {
        taskRuns.set(kind, { status: 'error', startedAt: st.startedAt, finishedAt: Date.now(), error: `学习直连失败：${String(e?.message ?? e).slice(0, 140)}`, engine: 'direct' });
        return;
      }
    }
    // 直连不可用（未启用/无密钥）→ 继续走下面的 ZCode 会话路径
  }
  let cliPath = '';
  try { cliPath = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).patrol.cliPath ?? ''; } catch { /* 读不到后面报 */ }
  if (!cliPath) { taskRuns.set(kind, { status: 'error', startedAt: st.startedAt, finishedAt: Date.now(), error: 'config 里没有 patrol.cliPath' }); return; }
  const modelSel = effectiveTaskModel(kind);

  // —— 精简协议客户端（照 wake 的 wakeOnce 收敛）——
  // 同款 ZCode 0.18.0 兼容：显式指定 builtin provider 配置路径（从 cliPath 推导）
  const builtinCfg = join(dirname(dirname(cliPath)), 'config', 'provider', 'zcode-builtin.json');
  const child = childSpawn(process.execPath, [cliPath, 'app-server'], { cwd: FISHPOND, env: { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinCfg }, stdio: ['pipe', 'pipe', 'pipe'] });
  // C2：pid 落盘——控制台若在任务运行中重启，重启后的 reapOrphanTask() 靠它收割这个子进程
  try { writeFileSync(TASK_CHILD_PID, JSON.stringify({ pid: child.pid, kind, ts: st.startedAt })); } catch { /* 记录失败不阻断任务 */ }
  let seq = 0; let buf = '';
  const pending = new Map();
  const handlers = new Set();
  const frame = (f) => { try { child.stdin.write(JSON.stringify(f) + '\n'); } catch { /* 进程刚退，pending 由 exit 拒 */ } };
  const request = (method, params, timeoutMs = 20_000) => {
    const id = 't' + (++seq);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`request timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      frame({ id, method, params });
    });
  };
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.method != null) {
        if (j.id != null) {
          // 服务端请求三应答：偏好关搜索增强；其余 -32601（服务端 15s 超时兜底，协议演进容忍）
          if (j.method === 'session/requestRuntimePreferences') frame({ id: j.id, result: { nativeSearchEnhancementsEnabled: false } });
          else frame({ id: j.id, error: { code: -32601, message: 'not supported by console task client' } });
        }
        for (const h of handlers) { try { h(j); } catch { /* 订阅者异常不反噬协议层 */ } }
      } else {
        const p = pending.get(String(j.id));
        if (p) { pending.delete(String(j.id)); j.error ? p.reject(new Error(String(j.error.message ?? 'jsonrpc error'))) : p.resolve(j.result); }
      }
    }
  });
  child.stderr.on('data', (d) => {
    taskEventLog.push({ t: new Date().toISOString(), kind, ev: 'stderr', msg: String(d).trim().slice(0, 150) });
    // 限长（2026-11-29 审计低危④）：诊断环形缓冲，只留最近 200 条——stderr 风暴时别把内存吃穿
    if (taskEventLog.length > 200) taskEventLog.splice(0, taskEventLog.length - 200);
  });

  let outTail = '';
  let settled = false;
  const finish = (status, error = null, extra = {}) => {
    if (settled) return;
    settled = true;
    try { unlinkSync(TASK_CHILD_PID); } catch { /* 无记录或已清 */ }
    // 任务书外写入检查（2026-11-28，task-guard.mjs）：对比任务前后快照——凭空出现的任务书外文件挪进
    // 隔离区；已有文件被改动只报告（分不清是任务改的还是人在任务期间走审阅页改的，不自动还原）。
    // 干净的运行不占字段。已知局限：超时路径的 finish 先于子进程完全退出，退出前的最后几笔写入可能漏检
    // 两个任务可以同时跑：另一个在本次运行期间跑过（先跑完了也算），报出的新增文件就可能是它的产物——只报告、不隔离
    // （2026-12-05：学习 19:55:43 起、日记 19:55:47 起，日记先跑完 50 秒，学习收尾时只看"另一任务此刻在不在跑"，
    // 把日记刚写好的当天日记隔离了）。控制台在任务运行中重启过的话，内存里的运行记录丢了、判不出并发——照旧隔离
    let stray = null;
    const concurrent = tasksOverlap(taskRuns.get(kind === 'learn' ? 'diary' : 'learn'), st.startedAt);
    try { stray = checkTaskStray({ fishpond: FISHPOND, kind, before, quarantineRoot: TASK_QUARANTINE, quarantine: !concurrent }); } catch (e) { stray = { checkError: String(e?.message ?? e) }; }
    if (stray) {
      if (concurrent) stray.concurrent = true;
      logConsoleOp('task-stray', { kind, status, ...stray });
      console.log(`[task-stray] ${kind} 任务结束时任务书之外的文件有变化（${concurrent ? '另一任务期间也在跑，新增的没有隔离' : '新增的已隔离'}）: ${JSON.stringify(stray)}`);
    }
    // sessionId 一并保留（2026-11-28 挂账销账）：finish 重设 Map 时此前不带 sessionId，任务一结束
    // 就查不到原会话——事后想翻"模型当时到底干了什么"没有入口（style.json 排查时踩过的盲区）。
    // 运行中在 session/create 后已 set 进 Map，这里从 Map 捞回；create 前就失败时为 undefined，正常
    taskRuns.set(kind, { status, startedAt: st.startedAt, finishedAt: Date.now(), outTail: outTail.slice(-500), error, sessionId: taskRuns.get(kind)?.sessionId, ...extra, ...(stray ? { stray } : {}) });
    // 任务流水：done 行带 usage + sessionId（失败/超时无产出不计费）；error 行也落一条
    // （sessionId + 错误摘要，无 usage）——出错正是最需要回查原会话的场景。
    // 聚合器 taskUsageForDay 只统计带 usage 的行，error 审计行不影响 token 展示
    try {
      const sid = taskRuns.get(kind)?.sessionId ?? null;
      const row = status === 'done' && extra.usage
        ? { ts: new Date().toISOString(), kind, sessionId: sid, usage: extra.usage }
        : status === 'error'
          ? { ts: new Date().toISOString(), kind, sessionId: sid, status: 'error', error: String(error ?? '').slice(0, 120) }
          : null;
      if (row) {
        mkdirSync(dirname(TASK_USAGE), { recursive: true });
        appendFileSync(TASK_USAGE, JSON.stringify(row) + '\n', 'utf8');
      }
    } catch { /* 流水失败不影响任务结果 */ }
    // 学习游标越界钳制（2026-11-26 二犯，2634=2234+400 精确指纹；2026-11-29 切片版）：AI 拿
    // offset+limit 算游标而非实际读到的行数，prompt 红线两犯无效——代码硬闸：任务完成后游标
    // line 超过该片实际行数或日期越界即回拨+留痕（chat-slices.clampCursor）
      if (status === 'done' && kind === 'learn') {
      try {
        const cur = readLearnerCursor(FISHPOND);
        const fix = clampCursor(FISHPOND, cur);
        if (fix) {
          writeLearnerCursor(FISHPOND, fix);
          logConsoleOp('learner-cursor-clamp', { from: `${cur.date}:${cur.line}`, to: `${fix.date}:${fix.line}`, note: `AI 虚推（${fix.clamped}），代码回拨（切片版）` });
          console.log(`[learner-clamp] 游标越界回拨: ${cur.date}:${cur.line} → ${fix.date}:${fix.line}`);
        }
      } catch { /* 校验失败不影响任务结果 */ }
    }
  };
  const timer = setTimeout(() => {
    finish('error', `超过 ${Math.round(TASK_TIMEOUT_MS[kind] / 60000)} 分钟未完成（可能卡住——重试即可）`);
    try { child.kill(); } catch { /* 已退；kill 触发 exit 兜底，settled 守卫挡住误报 */ }
  }, TASK_TIMEOUT_MS[kind]);
  const cleanup = () => {
    clearTimeout(timer);
    try { child.kill(); } catch { /* 已退 */ }
  };
  child.on('exit', () => { // 会话正常路径先 finish 再 kill；这里只兜异常退出（create 阶段挂掉等）
    for (const [, p] of pending) p.reject(new Error('app-server exited'));
    pending.clear();
    finish('error', 'app-server 进程提前退出（create/subscribe 阶段失败）');
    cleanup();
  });

  try {
    await new Promise((r) => setTimeout(r, 1500)); // 等启动通知走完（wake 实测 ~1s 就绪）
    // mode:'edit' = CLI --mode edit 的协议入口（session/create schema 实测有 mode 字段）：自动批 Read/Write/Edit；
    // 危险工具仍走批准（非交互自动拒）+ fishpond fish-guard hooks + TASK_DENY 三层防线
    const created = await request('session/create', { workspace: { workspacePath: FISHPOND, workspaceKey: FISHPOND }, mode: 'edit' });
    const sessionId = created?.session?.sessionId ?? created?.sessionId;
    if (!sessionId) throw new Error('session/create 未返回 sessionId');
    taskRuns.set(kind, { ...taskRuns.get(kind), sessionId });
    await request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' });
    const answer = await new Promise((resolve, reject) => {
      let text = '';
      const onEvent = (f) => {
        if (f.method !== 'session/event') return;
        const p = f.params?.payload ?? {};
        if (p.kind === 'text_delta' && typeof p.delta === 'string') { text += p.delta; outTail = (outTail + p.delta).slice(-2000); }
        if (p.error && p.toolCallId == null) { cleanupEv(); reject(new Error(`turn-failed: ${String(p.error.message ?? p.error.type ?? '').slice(0, 140)}`)); }
        // 带 toolCallId 的 error 是工具执行失败——宿主自动回传给模型继续（probe2/三次实测），客户端不中断
        else if (p.stopReason != null && p.stopReason !== 'tool-calls') {
          // 终态（stop/length/…）。tool-calls 是中间快照：宿主自动执行工具并推进下一轮（probe2 实测），客户端只管等
          cleanupEv(); resolve({ content: String(p.content ?? text), stopReason: p.stopReason, usage: p.usage ?? null });
        }
      };
      function cleanupEv() { handlers.delete(onEvent); }
      handlers.add(onEvent); // 先订阅再 send，防事件竞态
      request('session/send', {
        sessionId,
        content: prompt,
        ...(modelSel ? { modelSelection: modelSel } : {}),
        toolDenylist: TASK_DENY,
      }, TASK_TIMEOUT_MS[kind]).catch((e) => { cleanupEv(); reject(e); });
    });
    finish('done', null, { stopReason: answer.stopReason, usage: answer.usage, model: modelSel });
    try { await request('session/close', { sessionId }, 5000); } catch { /* 关失败随它去，进程马上杀 */ }
  } catch (e) {
    finish('error', String(e.message ?? e));
  } finally {
    cleanup();
  }
}


// POST /api/tasks/run {kind, confirm:'RUN'}
function apiTaskRun(body) {
  const kind = body.kind === 'diary' ? 'diary' : body.kind === 'learn' ? 'learn' : null;
  if (!kind) throw httpErr(400, 'E_BAD_PARAM', "kind 必须是 'learn' 或 'diary'");
  if (body.confirm !== 'RUN') throw httpErr(400, 'E_BAD_PARAM', 'confirm 必须是 RUN（触发真实模型任务，二次确认）');
  const cur = taskRuns.get(kind);
  if (cur?.status === 'running') throw httpErr(409, 'E_RUNNING', `「${kind === 'learn' ? '学习' : '写日记'}」正在运行中（${Math.round((Date.now() - cur.startedAt) / 1000)}s），等它完成`);
  // 空跑短路（每次启动 ~35K tok 的固定开销，积压 0 时纯浪费）：
  if (kind === 'learn') {
    const bl = learnBacklog();
    if (bl) {
      // 游标越界（虚推超过实际行数）时积压恒为 0——不能让"积压 0"把学习永久短路，
      // 提示里点名，让人一眼看到该修游标而不是以为没新消息
      if (bl.cursorOverflow) return { started: false, skipped: 'cursor-overflow', message: `游标越界（${bl.cursorDate}:${bl.cursorLine} > 切片实际 ${bl.chatLines} 行）——游标虚高，学习被拦下；请把 .learner-cursor 改为 JSON {"date":"<切片日>","line":<行数>} 后重试` };
      if (bl.unlearned === 0) return { started: false, skipped: 'no-backlog', message: '积压 0 行——没有新消息可学，本次跳过（不调模型）' };
    } // null = 读不到就放行，让任务自己处理
  }
  if (kind === 'diary' && existsSync(join(FISHPOND, 'diary', `${localDay(new Date())}.md`))) {
    // 今日日记已存在 = 任务书"同名跳过"铁律的前置短路，省一次模型调用
    return { started: false, skipped: 'already-written', message: `今日日记已写过（${localDay(new Date())}.md）——同名跳过，本次不调模型` };
  }
  taskRuns.set(kind, { status: 'running', startedAt: Date.now() });
  // 学习任务前快照 candidates.md → .prev：纯保险。起因是 2026-11-22 排查时看到候选条目变少，
  // 一时分不清是人工审批删除还是任务误写（事后确认是人工审批）——留快照，下次再有疑问可以直接对账
  if (kind === 'learn') {
    try { copyFileSync(join(FISHPOND, 'memory', 'candidates.md'), join(FISHPOND, 'memory', 'candidates.md.prev')); } catch { /* 无旧文件则跳过 */ }
  }
  runTaskAsync(kind).catch((e) => taskRuns.set(kind, { status: 'error', startedAt: Date.now(), finishedAt: Date.now(), error: String(e.message ?? e) }));
  return { started: true, kind };
}

// GET /api/tasks/status：手动任务运行状态 + 学习积压 + 库内剩余 + 日记无关（省轮询请求）
function apiTaskStatus() {
  const runs = {};
  for (const [k, v] of taskRuns) runs[k] = { ...v, elapsedMs: v.status === 'running' ? Date.now() - v.startedAt : (v.finishedAt ?? 0) - (v.startedAt ?? 0) };
  const withDiag = { ...runs };
  if (taskEventLog.length) withDiag.__events = taskEventLog.slice(0, 10);
  // 学习积压（cursorOverflow 同 apiAutomations：虚推越界要显红，学习链路静默断裂不能无感知）
  let backlog = learnBacklog(); // 游标降级时也返回（degraded 已留痕，见 learnBacklog 注释）
  let vocabMtime = null;
  try { vocabMtime = statSync(join(FISHPOND, 'memory', 'vocab.json')).mtime.toISOString(); } catch { /* 无 */ }
  // 日记积压（G9 加菜）：今日是否已写 / 今日素材（今天群消息行数）/ 连续记录 / 最近 7 天缺口。
  // 日期一律本地时区（diary 文件名与群友体感都是本地日）；今天还没写不掐断连击（从昨天起算）
  let diaryBacklog = null;
  try {
    const today = localDay(new Date()); // 顶层 localDay 已统一补零（原此处遮蔽副本即两套口径的根源之一）
    const files = readdirSync(join(FISHPOND, 'diary')).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
    const daySet = new Set(files.map((f) => f.slice(0, 10)));
    const tf = files.find((f) => f === `${today}.md`);
    let todayMsgs = 0;
    try {
      todayMsgs = sliceLineCount(FISHPOND, today); // 当日切片行数（切片名 = 写入时刻本地日，语义同旧逐行过滤）
    } catch { /* 无日志 = 0 条素材 */ }
    const streakFrom = new Date();
    if (!daySet.has(today)) streakFrom.setDate(streakFrom.getDate() - 1);
    let streak = 0;
    for (const cur = streakFrom; daySet.has(localDay(cur)); cur.setDate(cur.getDate() - 1)) streak++;
    const missing = [];
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86_400_000);
      const dd = localDay(dt);
      if (dd !== today && !daySet.has(dd)) missing.push(dd);
    }
    diaryBacklog = {
      todayWritten: Boolean(tf),
      todaySize: tf ? statSync(join(FISHPOND, 'diary', tf)).size : 0,
      todayMsgs, streak, missing,
    };
  } catch { /* 无 diary 目录不显示 */ }
  // 当前生效模型（config ?? 默认快照；selfcheck 无默认，缺配置 = null = 跟随巡逻）。
  // 2026-12-13 两任务直连化：直连可用时学习/日记的生效模型是 glmDirect 段（任务分支按它跑），
  // 不是 tasks.*Model（那组只在经 ZCode 的回退路径上生效）。providerId 带 direct: 前缀给前端标注用
  const gStat = readAdapterCfgSafe().glmDirect ?? {};
  const directModel = glmDirectReady(gStat)
    ? { providerId: `direct:${gStat.provider ?? 'zhipu'}`, modelId: String(gStat.model ?? ''), options: { reasoningLevel: String(gStat.reasoningEffort || '默认') } }
    : null;
  const models = { learn: directModel ?? effectiveTaskModel('learn'), diary: directModel ?? effectiveTaskModel('diary'), selfcheck: effectiveTaskModel('selfcheck') };
  return { tasks: { runs: withDiag, backlog, diaryBacklog, vocabMtime, models } };
}

// GET /api/diary：日记列表（fishpond/diary，日期倒序）
function apiDiaryList() {
  let files;
  try { files = readdirSync(join(FISHPOND, 'diary')).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)); } catch (e) {
    if (e.code === 'ENOENT') return { diary: { state: 'not_enabled', items: [] } };
    throw httpErr(500, 'E_IO', `日记目录读取失败：${e.message}`);
  }
  const items = files.map((f) => {
    const st = statSync(join(FISHPOND, 'diary', f));
    return { name: f, size: st.size, mtime: st.mtime.toISOString() };
  }).sort((a, b) => b.name.localeCompare(a.name));
  return { diary: { state: 'ready', items } };
}

// GET /api/diary/:name：日记内容（白名单正则 + 防穿越）
function serveDiary(name, res) {
  if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(String(name ?? ''))) { res.writeHead(400).end(); return; }
  const p = join(FISHPOND, 'diary', name);
  if (!p.startsWith(join(FISHPOND, 'diary'))) { res.writeHead(400).end(); return; }
  try {
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(readFileSync(p));
  } catch { res.writeHead(404).end(); }
}

// DELETE /api/diary/:name：删除日记（确认在前端；删前全文归档 fish-adapter/logs/diary-deleted.jsonl——
// 鱼的工具面够不到该目录，与 dropped.jsonl 同理；误删可从归档手工写回恢复）
function apiDiaryDelete(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(base)) throw httpErr(400, 'E_BAD_PARAM', '日记文件名非法');
  const p = join(FISHPOND, 'diary', base);
  if (!p.startsWith(join(FISHPOND, 'diary'))) throw httpErr(400, 'E_BAD_PARAM', '路径非法');
  let content = '';
  let size = 0;
  try { content = readFileSync(p, 'utf8'); size = statSync(p).size; } catch { throw httpErr(404, 'E_NOT_FOUND', '日记不存在（可能已删）'); }
  try {
    mkdirSync(join(PKG_ROOT, 'fish-adapter', 'logs'), { recursive: true });
    appendFileSync(join(PKG_ROOT, 'fish-adapter', 'logs', 'diary-deleted.jsonl'), JSON.stringify({ deletedAt: new Date().toISOString(), name: base, size, content }) + '\n', 'utf8');
    unlinkSync(p);
  } catch (e) { throw httpErr(500, 'E_IO', `删除/归档失败：${e.message}`); }
  logConsoleOp('diary_delete', { name: base, size });
  return { name: base, deleted: true, archived: true };
}

// ── 静态文件白名单（只放行这几个，防目录穿越）。新加前端文件必须在这里登记：静态文件按请求现读，
//    但这张表是启动时建好的——登记之后要重启控制台才生效（重启不碰鱼：强杀 / 信号路径不会下线全家桶）──
const STATIC = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/fx.js', { file: 'fx.js', type: 'text/javascript; charset=utf-8' }],
  ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
]);

const COMMON_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // style-src 'unsafe-inline'：前端图表柱高/KPI 进度条靠内联 style 属性（height/width 百分比）——
  // 无 unsafe-inline 时 CSP 会阻止全部内联样式（柱子 0 高不可见、进度条满宽假象，2026-11-21 实测踩坑）
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  // frame-ancestors（2026-11-29 审计低危⑥）：禁止外站把控制台页嵌进 iframe——配合动作类端点的
  // Origin 校验，堵掉"恶意网页嵌入控制台再指使用户浏览器点按钮"的组合拳
};

const server = createServer((req, res) => {
  const t0 = Date.now();
  const finish = (code, obj, headers = {}) =>
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...COMMON_HEADERS, ...headers })
      .end(JSON.stringify(obj));

  // body 收集（上限 8MB：表情包上传是全站唯一二进制入口，5MB 图 base64 后约 6.8MB；GET 不受影响）
  const chunks = [];
  let size = 0;
  let oversized = false;
  let bodyCache = null;
  req.on('data', (c) => {
    size += c.length;
    if (size > 8_000_000) { oversized = true; chunks.length = 0; return; } // 超限丢弃后续（防内存），end 时回 413
    chunks.push(c);
  });
  const readBody = () => {
    if (!bodyCache) {
      bodyCache = Promise.resolve().then(() => {
        if (oversized) throw httpErr(413, 'E_TOO_LARGE', '请求体超过 8MB 上限');
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      }).catch((e) => {
        if (e.httpStatus) throw e;
        throw httpErr(400, 'E_BAD_PARAM', '请求体不是合法 JSON');
      });
    }
    return bodyCache;
  };

  req.on('end', async () => {
    try {
      // ① Host 校验：只接受本机环回域名（§11-5：Host: evil.com → 403）
  const host = String(req.headers.host ?? '');
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):3201$/.test(host)) {
    return finish(403, { ok: false, code: 'E_FORBIDDEN_HOST', message: '只允许 127.0.0.1 / localhost 访问' });
  }

  const url = (req.url ?? '/').split('?')[0];

  // ② 静态页
  const st = STATIC.get(url);
  if (st && req.method === 'GET') {
    try {
      const body = readFileSync(join(HERE, st.file));
      res.writeHead(200, { 'Content-Type': st.type, 'Cache-Control': 'no-cache', ...COMMON_HEADERS });
      return res.end(body);
    } catch {
      return finish(500, { ok: false, code: 'E_IO', message: `静态文件缺失: ${st.file}` });
    }
  }

  // ③ API（G3 只读子集；写请求框架先立住：Origin 必须为本机或空 + X-Fish-Console: 1，G6 的写端点直接继承）。
  // Origin 校验扩展到 GET /api/actions/*（2026-11-29 审计低危③）：它们不是纯读——prune 预览会
  // spawn 维护脚本扫库。别的网页指使你的浏览器发跨站 GET 时浏览器会带 Origin，此处正好拦下；
  // 地址栏直接打开（无 Origin）与页面内 fetch（Origin=本机）都不受影响
  if (url.startsWith('/api/')) {
    const originCheck = req.method !== 'GET' || url.startsWith('/api/actions/');
    if (originCheck) {
      const origin = String(req.headers.origin ?? '');
      if (origin && origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) {
        return finish(403, { ok: false, code: 'E_FORBIDDEN_ORIGIN', message: '跨站请求被拒绝' });
      }
      if (req.method !== 'GET' && req.headers['x-fish-console'] !== '1') {
        return finish(403, { ok: false, code: 'E_MISSING_HEADER', message: '写请求必须带 X-Fish-Console: 1' });
      }
    }
    const isRead = req.method === 'GET';
    if (!allow(isRead ? 'read' : 'write', isRead ? 40 : 10, isRead ? 2 : 10 / 60)) {
      return finish(429, { ok: false, code: 'E_RATELIMIT', message: '请求太频繁，稍候再试' });
    }

    const u = new URL(req.url, 'http://127.0.0.1');
    // Promise.resolve().then(handler)：同步 handler 抛错也走 .catch——直接 handler() 调用时
    // 异常会穿透 route() 炸掉整个进程（G4 排障实锤过一次连环崩溃）
    const route = (handler) => Promise.resolve().then(handler)
      .then((data) => finish(200, { ok: true, state: 'ready', data, meta: { ts: Date.now(), tookMs: Date.now() - t0 } }))
      .catch((e) => finish(e.httpStatus ?? 500, { ok: false, code: e.errorCode ?? 'E_IO', message: String(e.message ?? e) }));

        if (url === '/api/health' && req.method === 'GET') return route(() => apiHealth());
        if (url === '/api/overview' && req.method === 'GET') return route(() => apiOverview());
        if (url === '/api/wakes' && req.method === 'GET') return route(() => apiWakes(u.searchParams));
        if (url === '/api/wakes/stats' && req.method === 'GET') return route(() => apiWakeStats(u.searchParams));
        if (url === '/api/wakes/trace' && req.method === 'GET') return route(() => apiWakesTrace(u.searchParams));
        if (url === '/api/review/memory' && req.method === 'GET') return route(() => apiReviewList('memory'));
        if (url === '/api/review/vocab' && req.method === 'GET') return route(() => apiReviewList('vocab'));
        if (url === '/api/review/roster' && req.method === 'GET') return route(() => apiReviewList('roster'));
        if (url === '/api/review/token' && req.method === 'GET') return route(() => apiReviewToken(u.searchParams));
        if (url === '/api/review/decision' && req.method === 'POST') return route(() => readBody().then(apiReviewDecision));
        if (url === '/api/review/propose-remove' && req.method === 'POST') return route(() => readBody().then(apiProposeRemove));
        if (url === '/api/memory' && req.method === 'GET') return route(() => apiMemory());
        if (url === '/api/vocab-effective' && req.method === 'GET') return route(() => apiVocabEffective());
        if (url === '/api/config' && req.method === 'GET') return route(() => apiGetConfig());
        if (url === '/api/models' && req.method === 'GET') return route(() => apiModels());
        if (url === '/api/config' && req.method === 'PATCH') return route(() => readBody().then(apiPatchConfig));
        if (url === '/api/config/models' && req.method === 'POST') return route(() => readBody().then(apiListDirectModels));
        if (url === '/api/config/apply' && req.method === 'POST') return route(() => readBody().then(apiApplyConfig));
        if (url === '/api/actions/mode' && req.method === 'POST') return route(() => readBody().then(apiModeAction));
        if (url === '/api/actions/restart' && req.method === 'POST') return route(() => readBody().then(apiRestart));
        if (url === '/api/actions/shutdown' && req.method === 'POST') return route(() => readBody().then(apiShutdown));
        if (url === '/api/send/sessions' && req.method === 'GET') return route(() => apiSendSessions());
        if (url === '/api/send/preview' && req.method === 'POST') return route(() => readBody().then((b) => apiSendProxy(b, true)));
        if (url === '/api/send' && req.method === 'POST') return route(() => readBody().then((b) => apiSendProxy(b, false)));
        if (url === '/api/chat-test' && req.method === 'POST') return route(() => readBody().then(apiChatTest));
        if (url === '/api/emoji/gate' && req.method === 'GET') return route(() => { const g = (JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).emojiGate ?? {}); return { emoji: { enabled: g.enabled !== false, window: g.window ?? 5, max: g.max ?? 2 } }; });
        if (url === '/api/emoji/gate' && req.method === 'POST') return route(() => readBody().then(apiEmojiGate));
        if (url === '/api/emoji' && req.method === 'GET') return route(() => apiEmojiList(u.searchParams));
        if (url === '/api/emoji' && req.method === 'POST') return route(() => readBody().then(apiEmojiUpload));
        // 回收站三条路由必须在 /api/emoji/:name 图片流（emMatch）之前——否则 'trash' 被当文件名吃掉
        if (url === '/api/emoji/trash' && req.method === 'GET') return route(() => apiEmojiTrash());
        if (url === '/api/emoji/trash/restore' && req.method === 'POST') return route(() => readBody().then(apiEmojiRestore));
        if (url === '/api/emoji-trash-img' && req.method === 'GET') { serveTrashImg(u.searchParams.get('name') ?? '', res); return; }
        if (url === '/api/emoji/rename' && req.method === 'POST') return route(() => readBody().then(apiEmojiRename));
        const emMatch = url.match(/^\/api\/emoji\/([^/]+)$/);
        if (emMatch && req.method === 'GET') { serveEmojiFile(decodeURIComponent(emMatch[1]), res); return; }
        if (emMatch && req.method === 'DELETE') return route(() => apiEmojiDelete(decodeURIComponent(emMatch[1])));
        if (url === '/api/ops' && req.method === 'GET') return route(() => apiOps());
        if (url === '/api/backup' && req.method === 'GET') return route(() => apiBackupStatus());
        if (url === '/api/backup/run' && req.method === 'POST') return route(() => apiBackupRun());
        if (url === '/api/automations' && req.method === 'GET') return route(() => apiAutomations());
        if (url === '/api/tasks/run' && req.method === 'POST') return route(() => readBody().then(apiTaskRun));
        if (url === '/api/tasks/status' && req.method === 'GET') return route(() => apiTaskStatus());
        if (url === '/api/tasks/remove' && req.method === 'POST') return route(() => readBody().then(apiTaskRemove));
        if (url === '/api/diary' && req.method === 'GET') return route(() => apiDiaryList());
        if (url.startsWith('/api/diary/') && req.method === 'DELETE') return route(() => apiDiaryDelete(decodeURIComponent(url.slice('/api/diary/'.length))));
        const dyMatch = url.match(/^\/api\/diary\/([^/]+)$/);
        if (dyMatch && req.method === 'GET') { serveDiary(decodeURIComponent(dyMatch[1]), res); return; }
        if (url === '/api/actions/prune' && req.method === 'GET') return route(() => runPrune(false));
        if (url === '/api/actions/prune' && req.method === 'POST') return route(() => readBody().then((b) => {
          if (b.confirm !== 'PRUNE') throw httpErr(400, 'E_BAD_PARAM', 'confirm 必须是 PRUNE（清会话删除不可逆，二次确认）');
          return runPrune(true);
        }));
        if (url === '/api/actions/open-logs' && req.method === 'POST') return route(() => apiOpenLogs());
        if (url === '/api/persona' && req.method === 'GET') return route(() => apiGetPersona());
        if (url === '/api/persona' && req.method === 'POST') return route(() => readBody().then(apiSavePersona));
        return finish(404, { ok: false, code: 'E_NOT_FOUND', message: `没有这个接口: ${req.method} ${url}` });
  }

  if (url === '/favicon.ico' && req.method === 'GET') {
    try {
      const ico = readFileSync(join(HERE, 'favicon.ico'));
      res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=604800' });
      res.end(ico);
    } catch { res.writeHead(204).end(); }
    return;
  }
      finish(404, { ok: false, code: 'E_NOT_FOUND', message: 'not found' });
    } catch (e) {
      // 处理器异常兜底：回 500，绝不让单个请求炸掉整个控制台进程
      console.error('[console] handler error:', e.stack ?? e);
      try { finish(500, { ok: false, code: 'E_IO', message: '内部错误: ' + String(e.message ?? e) }); } catch { /* 已响应 */ }
    }
  });
});

// 端口被占直接说明白（别静默崩——start-console 的探活可能探到旧进程造成"假就绪"）
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`[console] ${PORT} 端口已被占用——旧控制台还在跑（start-console.mjs 幂等，探活通即已在跑）`);
  else console.error('[console] server error:', e.message);
  process.exit(1);
});

// 进程级兜底：控制台有内存态（taskRuns/applyTokens）但请求无交叉依赖，单个请求炸了打日志撑住，绝不连累别的请求（更不连累鱼）
process.on('uncaughtException', (e) => console.error('[console] uncaught:', e.stack ?? e));
process.on('unhandledRejection', (e) => console.error('[console] unhandled:', e));

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[console] listening on http://127.0.0.1:${PORT} (G4；数据源: wake.jsonl + 适配器 /stats)`);
});
reapOrphanTask(); // listen 后即收割上次运行残留的孤儿任务子进程（C2）

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[console] ${sig} received, bye`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
