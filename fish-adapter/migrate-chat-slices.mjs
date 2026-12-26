#!/usr/bin/env node
// 一次性迁移（2026-11-29 切片防线 B5）：把冻结的 chat.jsonl 按行内 ts 的本地日拆进
// logs/chat/<日>.jsonl，原文件移到鱼缸外 ../fish-adapter/state/archive/chat.jsonl.migrated-<ts>
// 保底（不删、可回滚）。不放鱼缸内：那是她的家，留在 logs/ 下等于把已学全史放回她伸手可及的
// 地方（2026-11-29 审计高危①；当年的守卫兜底已随经 ZCode 链路移除，现在只靠"原件不放鱼缸内"这一条）。
// 游标写成切片版 {"date":"<今日>","line":0}。
// 跑前必须停适配器（写入方下线，零竞争）；Session A 双写期的今日行跳过（切片里已有，
// 再写入就是重复）。拆的只有 ts < 今日的行——游标此刻 = 旧总行数（全部已学），所以
// 今日切片的行 = 双写期新消息 = 未学积压，{"date":今日,"line":0} 语义精确对齐。
// 用法：node migrate-chat-slices.mjs [--dry-run]   （纯本地文件操作，零依赖）
// 回滚：删掉新切片目录里迁移写入的文件（--dry-run 先看清单）+ 把 archive 里的 .migrated-<ts>
//       移回 fishpond/logs/chat.jsonl + 游标改回数字——迁移前先跑一次备份快照（README 备份与恢复章）。
import { readFileSync, writeFileSync, appendFileSync, renameSync, copyFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// 与 backup.mjs 同款布局推导（FISH_ADAPTER_ROOT 测试注入优先）
const ROOT_DIR = process.env.FISH_ADAPTER_ROOT ? resolve(process.env.FISH_ADAPTER_ROOT) : HERE;
const WORKSPACE = dirname(ROOT_DIR);
const FISHPOND = join(WORKSPACE, 'fishpond');
// 保底原件的归档位：鱼缸外、备份白名单外（backup.mjs 只收 state/peers）、.gitignore 内
const ARCHIVE = join(ROOT_DIR, 'state', 'archive');
const DRY = process.argv.includes('--dry-run');

const pad2 = (n) => String(n).padStart(2, '0');
const localDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const todayStr = localDay(new Date());
const chatPath = join(FISHPOND, 'logs', 'chat.jsonl');
const sliceDir = join(FISHPOND, 'logs', 'chat');
const cursorPath = join(FISHPOND, 'memory', '.learner-cursor');

const fail = (m) => { console.error(`[migrate] FAIL: ${m}`); process.exit(1); };

// 防呆 0（2026-11-29 审计低危⑧）：适配器还在跑（端口监听中）→ 拒跑。说明书写了"跑前必须停
// 适配器"，但双击的人不一定读——写入方在线时拆文件，新消息同时进主文件 = 数据错乱。
// 端口从 config 读（读不到用 3200）；FISH_MIGRATE_SKIP_PORT_CHECK=1 逃生门只给测试注入用
if (!process.env.FISH_MIGRATE_SKIP_PORT_CHECK) {
  const adapterPort = (() => { try { return Number(JSON.parse(readFileSync(join(ROOT_DIR, 'config.json'), 'utf8')).listen?.port) || 3200; } catch { return 3200; } })();
  const portBusy = await new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port: adapterPort, timeout: 1500 });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(false); });
  });
  if (portBusy) fail(`适配器仍在运行（端口 ${adapterPort} 有监听）——先停适配器/下线再跑迁移（写入方在线时拆文件会丢数据）`);
  console.log(`[migrate] 自检：适配器端口 ${adapterPort} 无监听，可以安全迁移`);
}

// 防呆：主文件必须在、迁移残留不能在（重跑会二次拆片/二次 rename）。残留可能躺在两处：
// 旧版脚本留在鱼缸 logs/ 下的，和新版落在鱼缸外 archive/ 的
if (!existsSync(chatPath)) fail(`${chatPath} 不存在——已迁移过？查看 state/archive/ 下的 chat.jsonl.migrated-*`);
const hasResidue = (dir) => { try { return readdirSync(dir).some((f) => f.startsWith('chat.jsonl.migrated-')); } catch { return false; } };
const stale = existsSync(chatPath + '.migrated-') || hasResidue(join(FISHPOND, 'logs')) || hasResidue(ARCHIVE);
if (stale) fail('发现 chat.jsonl.migrated-* 残留（logs/ 或 state/archive/）——上次迁移未收尾，人工核对后处理，拒绝重跑');
if (DRY) console.log('[migrate] --dry-run：只统计，不写不改名');

// 逐行分组：ts → 本地日；坏行归入前一行日期（顺序文件局部连续，坏行夹在中间时归属最近的好行）；
// 今日行跳过（Session A 双写已覆盖）；分组目标切片已存在且非今日 → 拒绝（重复写入风险，人工处理）
const groups = new Map(); // date -> lines[]
let skippedToday = 0, badRows = 0, lastGood = null;
const rows = readFileSync(chatPath, 'utf8').split('\n');
for (const line of rows) {
  if (!line.trim()) continue;
  let day = null;
  try {
    const ts = JSON.parse(line).ts;
    day = localDay(new Date(ts));
  } catch { /* 坏行 → lastGood */ }
  if (day === todayStr) { skippedToday++; continue; }
  if (day && !groups.has(day)) groups.set(day, []);
  if (day) lastGood = day;
  const dest = day ?? lastGood;
  if (!dest) { badRows++; continue; } // 文件头就是坏行且没有任何好行先行——无处归属
  if (!groups.has(dest)) groups.set(dest, []);
  groups.get(dest).push(line);
}
if (badRows) console.log(`[migrate] 完全无归属的坏行 ${badRows} 行（文件头坏行）——留原文件不迁`);

// 今日（双写）切片之外的目标切片若已存在 → fail-closed（正常情况下历史切片只来自本迁移）
if (!DRY) {
  mkdirSync(sliceDir, { recursive: true });
  const existing = new Set(readdirSync(sliceDir).filter((f) => f.endsWith('.jsonl')));
  for (const d of groups.keys()) {
    if (existing.has(`${d}.jsonl`)) fail(`切片 ${d}.jsonl 已存在——正常情况历史切片只由本迁移创建；请人工核对该文件来源后再跑`);
  }
}

const plan = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
let total = 0;
for (const [d, lines] of plan) { total += lines.length; console.log(`[migrate] ${d}.jsonl ← ${lines.length} 行`); }
console.log(`[migrate] 合计拆片 ${total} 行；跳过今日（双写已覆盖）${skippedToday} 行；游标将置 {"date":"${todayStr}","line":0}`);
if (DRY) { console.log('[migrate] dry-run 结束，未做任何改动'); process.exit(0); }

for (const [d, lines] of plan) appendFileSync(join(sliceDir, `${d}.jsonl`), lines.join('\n') + '\n', 'utf8');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
mkdirSync(ARCHIVE, { recursive: true });
const archived = join(ARCHIVE, `chat.jsonl.migrated-${stamp}`);
try {
  renameSync(chatPath, archived);
} catch (e) {
  // 鱼缸与适配器分属不同卷时 rename 会 EXDEV——退化为复制+删除（先确认落盘再删原件）
  if (e.code !== 'EXDEV') throw e;
  copyFileSync(chatPath, archived);
  unlinkSync(chatPath);
}
const tmp = cursorPath + '.tmp';
writeFileSync(tmp, JSON.stringify({ date: todayStr, line: 0 }), 'utf8');
renameSync(tmp, cursorPath);
console.log(`[migrate] 完成：主文件 → ${archived}（鱼缸外归档）；游标 → {"date":"${todayStr}","line":0}`);
console.log(`[migrate] 自查：拆片 ${total} + 今日切片已有行（readdir logs/chat/${todayStr}.jsonl）= 迁移前主文件总行数`);
