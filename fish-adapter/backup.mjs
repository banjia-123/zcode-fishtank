#!/usr/bin/env node
// 鱼塘数据备份（2026-11-28）：全量快照 —— 硬盘坏 = 记忆清零的最后防线
// 节奏：人工触发（2026-11-28 用户裁决撤掉每日任务计划）——控制台「立即备份」/ 双击 备份.cmd；
//       控制台状态行显示"距上次备份 N 天"（≥3 天警示色）作为忘记防线。想恢复自动随时 --install
// 用法：
//   node backup.mjs --run [--json] [--dest <dir>]  打包当日快照 + 轮转（--json 供控制台 spawn）
//   node backup.mjs --status [--json]              列出目的地快照清单
//   node backup.mjs --install                      注册系统任务计划（每日 04:30，静默时段内）
// 设计：纯 copyFileSync 递归收集（不依赖 robocopy/zip——robocopy 退出码 1=成功是 Windows 脚本坑）；
//       资产 ~9M 每日全量无压力，不需要增量；白名单式收集（列出什么备什么，天然排除缓存与密钥）。
// 密钥纪律：config.json 与 fish-adapter/backups/（config 的密钥副本）**明确不备**（2026-11-28 用户裁决）——
//       盘坏后重配 token 约 5 分钟，密钥不落第二处。排除清单是裁决记录，不是遗漏。
// 恢复：见 fish-adapter/README「备份与恢复」——游标文件必须与 chat.jsonl 成对恢复（错位=学习进度漂移）。
// 测试：FISH_ADAPTER_ROOT / FISH_BACKUP_DEST 两个环境变量均可注入（test-backup.mjs 用 mkdtemp 隔离）。
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, log } from './lib/util.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = dirname(ROOT_DIR); // 部署布局：fish-adapter 直接在工作区下（adapter.mjs PKG_ROOT 同款推导）
const FISHPOND = join(WORKSPACE, 'fishpond');
const DEST = process.env.FISH_BACKUP_DEST ?? resolve(WORKSPACE, 'fishpond-backup');
const KEEP = 14;
const TASK_NAME = 'zcode-fishtank-backup';
const T0 = Date.now();

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const destIdx = args.indexOf('--dest');
const DEST_OVERRIDE = destIdx >= 0 && args[destIdx + 1] ? resolve(args[destIdx + 1]) : null;
const DEST_FINAL = DEST_OVERRIDE ?? DEST;

// ── 收集规则（白名单）：relKey 是快照内相对路径 ──────────────────────────────
// fishpond：记忆/人格/日记/表情/聊天史/便签 —— 鱼的全部资产
// fish-adapter/logs：只收"留痕本体"（rotate.mjs 红线标注），不收可丢失大日志（adapter.log/wake-trace）
const COLLECT = [
  { dir: join(FISHPOND, 'memory'), rel: 'fishpond/memory' },       // core/candidates/vocab/roster/游标/queue/.bak/.prev
  { dir: join(FISHPOND, 'diary'), rel: 'fishpond/diary' },         // 每日日记
  { dir: join(FISHPOND, 'emojis'), rel: 'fishpond/emojis' },       // 表情库 + index.json（体积大头 7.7M）
  { dir: join(FISHPOND, 'logs'), rel: 'fishpond/logs' },           // chat.jsonl 聊天史 / speak.jsonl 冷却+统计源
  { dir: join(FISHPOND, 'state'), rel: 'fishpond/state' },         // 占位（便签真身在适配器 state，见下条；此目录至今不存在，按存在收集）
  { dir: join(WORKSPACE, 'fish-adapter', 'state', 'peers'), rel: 'fish-adapter/state/peers' }, // 便签+退避状态真身（S2.6/S3.1，2026-11-28 审视补收）——只收 peers 子目录：state 根下有 config*.bak 密钥副本，绝不收
  { dir: join(FISHPOND, 'automation'), rel: 'fishpond/automation' },
  // 只收 persona.md。两份 ZCode 版任务书（.learner-prompt.md / .diary-prompt.md）已退役：任务书内嵌在
  // console/learn-direct.mjs、console/diary-direct.mjs，鱼缸里即使还留着旧文件也不收（2026-12-26）
  { files: ['persona.md'], base: FISHPOND, rel: 'fishpond' },
  { files: ['wake.jsonl', 'audit.log', 'sessions.jsonl', 'diary-deleted.jsonl', 'chat-test.jsonl'], base: join(ROOT_DIR, 'logs'), rel: 'fish-adapter/logs' },
];
// 白名单外一律不收：attachments/.inbox/.outbox/.zcode（短缓存）、adapter.log/wake-trace.jsonl（可丢大日志）、
// config.json 与 fish-adapter/backups/（密钥副本——用户裁决不备，见头注释）

function isUnder(p, root) {
  const np = resolve(p), nr = resolve(root);
  return np === nr || np.startsWith(nr + '\\') || np.startsWith(nr + '/');
}

function walkCollect(dir, rel, out) {
  if (isUnder(dir, DEST_FINAL)) return; // P3-⑤ 剪枝：--dest 误指收集范围内部时防快照自嵌套膨胀
  let items;
  try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; } // 目录不存在=未启用，静默跳过
  for (const it of items) {
    const src = join(dir, it.name);
    const relPath = `${rel}/${it.name}`;
    if (it.isDirectory()) walkCollect(src, relPath, out);
    else out.push({ src, rel: relPath });
  }
}

function collectFiles() {
  const out = [];
  for (const c of COLLECT) {
    if (c.dir) walkCollect(c.dir, c.rel, out);
    else for (const f of c.files) {
      const src = join(c.base, f);
      if (existsSync(src)) out.push({ src, rel: `${c.rel}/${f}` });
    }
  }
  return out;
}

// --list：只列收集清单不写盘（运维自检"到底会备哪些"+ 排除面确认）
function doList() {
  const files = collectFiles();
  const total = files.reduce((a, f) => a + statSync(f.src).size, 0);
  if (asJson) console.log(JSON.stringify({ ok: true, files: files.map((f) => f.rel), totalBytes: total }));
  else console.log(files.map((f) => `${f.rel}  (${statSync(f.src).size}B)`).join('\n') + `\n共 ${files.length} 文件 ${total} 字节`);
}

function snapshotDirOf(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return join(DEST_FINAL, `backup-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
}

function pruneOld() {
  let names;
  try { names = readdirSync(DEST_FINAL).filter((n) => /^backup-\d{4}-\d{2}-\d{2}$/.test(n)).sort(); } catch { return []; }
  const pruned = [];
  while (names.length > KEEP) {
    const oldest = names.shift();
    try { rmSync(join(DEST_FINAL, oldest), { recursive: true, force: true }); pruned.push(oldest); } catch { /* 占用则下轮再删 */ }
  }
  return pruned;
}

// P3-⑥ 备份锁：并发 --run 会竞态 rmSync(snapDir)（半状态快照）。'wx' 独占创建原子；
// 残留锁（进程被杀）60s 后视为过期强制清——--run 总时长 <5s，阈值远大于正常持锁
function acquireBackupLock() {
  const LOCK = join(DEST_FINAL, '.backup.lock');
  try {
    if (existsSync(LOCK)) {
      const age = Date.now() - statSync(LOCK).mtimeMs;
      if (age < 60_000) return `另一次备份进行中（锁龄 ${Math.round(age / 1000)}s）——稍后重试`;
      rmSync(LOCK);
    }
    closeSync(openSync(LOCK, 'wx'));
    return null;
  } catch (e) {
    if (e.code === 'EEXIST') return '另一次备份进行中——稍后重试';
    return String(e.message);
  }
}

function doRun() {
  const lockErr = acquireBackupLock();
  if (lockErr) {
    if (asJson) console.log(JSON.stringify({ ok: false, error: lockErr }));
    else console.error('[中止] ' + lockErr);
    process.exit(1);
  }
  try {
    runSnapshot();
  } finally {
    try { rmSync(join(DEST_FINAL, '.backup.lock')); } catch { /* 释放失败随它去（stale 检测兜底） */ }
  }
}

function runSnapshot() {
  const files = collectFiles();
  if (!files.length) {
    const msg = `没有可备份的文件（FISHPOND=${FISHPOND} 不存在？）`;
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error('[中止] ' + msg);
    process.exit(1);
  }
  const snapDir = snapshotDirOf();
  rmSync(snapDir, { recursive: true, force: true }); // 同日幂等：先删当日再重建（chat.jsonl 当天有新增）
  mkdirSync(snapDir, { recursive: true });
  const manifest = [];
  let total = 0;
  for (const { src, rel } of files) {
    const dst = join(snapDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    const bytes = statSync(src).size;
    manifest.push({ rel, bytes });
    total += bytes;
  }
  // P2-1 完整性校验（2026-11-28 审计）：learner（ZCode automation）不持 review.lock，Edit 与
  // copyFileSync 并发时快照可能捕获半写 JSON；游标与 chat.jsonl 也可能瞬间错配。备份里坏文件比
  // 没备份更糟——逐个校验并如实写进 manifest.warnings（不阻断，重跑即自愈）
  const warnings = [];
  for (const { rel } of manifest) {
    if (!/\.json(\.bak)?$/.test(rel)) continue; // .json 与 .json.bak 才是 JSON——.bak 内容类型=源类型（core.md.bak 是 markdown）
    try { JSON.parse(readFileSync(join(snapDir, rel), 'utf8')); } catch (e) {
      warnings.push(`${rel}：JSON 损坏（${String(e.message).slice(0, 60)}）——可能捕获了并发写的半状态，建议重跑备份`);
    }
  }
  // 游标-切片配对校验（2026-11-29 切片版）：游标 {date,line} 的 line 不得超过该日切片在快照里的
  // 实际行数；游标不是切片版 JSON（旧格式残留）也如实报出——恢复时核对配对
  const cursorSnap = join(snapDir, 'fishpond/memory/.learner-cursor');
  if (existsSync(cursorSnap)) {
    try {
      const cur = JSON.parse(readFileSync(cursorSnap, 'utf8').trim());
      if (cur && typeof cur === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(cur.date ?? '')) && Number.isFinite(cur.line) && cur.line >= 0) {
        const sliceSnap = join(snapDir, 'fishpond/logs/chat', `${cur.date}.jsonl`);
        const sliceLines = existsSync(sliceSnap) ? readFileSync(sliceSnap, 'utf8').split('\n').filter(Boolean).length : 0;
        if (cur.line > sliceLines) warnings.push(`.learner-cursor(${cur.date}:${cur.line}) > 快照切片 ${cur.date}.jsonl 行数(${sliceLines})——游标超前于快照（learner 并发推游标），恢复时核对配对`);
      } else warnings.push('.learner-cursor 不是切片版 JSON（{"date","line"}）——旧格式残留，恢复后跑一次学习任务即可自愈回写');
    } catch { warnings.push('.learner-cursor JSON 损坏——恢复时核对'); }
  }
  writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify({
    ts: new Date().toISOString(), files: manifest, totalBytes: total, count: manifest.length,
    ...(warnings.length ? { warnings } : {}),
  }, null, 1), 'utf8');
  const pruned = pruneOld();
  const result = {
    ok: true, snapshot: snapDir, files: manifest.length, totalBytes: total,
    pruned, kept: readdirSync(DEST_FINAL).filter((n) => /^backup-/.test(n)).length,
    ...(warnings.length ? { warnings } : {}),
    ms: Date.now() - T0,
  };
  // --json 模式 stdout 必须是纯 JSON（控制台 spawn 契约）——人读日志仅非 json 模式打
  if (!asJson) log('backup', `快照完成：${manifest.length} 文件 ${total} 字节 → ${snapDir}${pruned.length ? `（清理 ${pruned.length} 份旧快照）` : ''}`);
  if (asJson) console.log(JSON.stringify(result));
  else {
    console.log(`✓ 备份完成 → ${snapDir}`);
    console.log(`  ${manifest.length} 个文件 · ${total} 字节 · 保留 ${result.kept} 份`);
    if (pruned.length) console.log(`  已清理旧快照：${pruned.join(', ')}`);
    for (const w of warnings) console.log(`  [警告] ${w}`);
  }
}

function doStatus() {
  let names;
  try { names = readdirSync(DEST_FINAL).filter((n) => /^backup-\d{4}-\d{2}-\d{2}$/.test(n)).sort(); } catch { names = []; }
  const snaps = names.map((n) => {
    const dir = join(DEST_FINAL, n);
    let bytes = 0, count = 0;
    try {
      const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
      bytes = m.totalBytes; count = m.count;
    } catch { /* 无 manifest 的旧式目录 */ }
    return { snapshot: n, dir, bytes, count, mtime: statSync(dir).mtime.toISOString() };
  });
  if (asJson) console.log(JSON.stringify({ ok: true, dest: DEST_FINAL, keep: KEEP, snapshots: snaps }));
  else console.log(snaps.length ? snaps.map((s) => `${s.snapshot}  ${s.count} 文件 ${s.bytes}B`).join('\n') : '(还没有快照)');
}

function doUninstall() {
  const r = spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`[失败] schtasks 删除失败（status=${r.status}）：${String(r.stderr || r.stdout).slice(0, 200)}`);
    process.exit(1);
  }
  console.log(`✓ 任务计划已删除：${TASK_NAME}——备份改为人工节奏（控制台「立即备份」/ 双击 备份.cmd）`);
}

function doInstall() {
  // 任务计划指向 备份.cmd（%~dp0 自定位中文路径；cmd 内容纯 ASCII——PowerShell 无 BOM 坑同款纪律）
  const cmdFile = join(HERE, '备份.cmd');
  const tr = `"${cmdFile}"`;
  const r = spawnSync('schtasks', ['/Create', '/TN', TASK_NAME, '/SC', 'DAILY', '/ST', '04:30', '/F', '/TR', tr], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`[失败] schtasks 注册失败（status=${r.status}）：${String(r.stderr || r.stdout).slice(0, 200)}`);
    process.exit(1);
  }
  console.log(`✓ 任务计划已注册：${TASK_NAME}（每日 04:30 → ${cmdFile}）`);
  console.log('  验证：schtasks /Query /TN ' + TASK_NAME);
}

if (args.includes('--list')) { doList(); process.exit(0); }
if (args.includes('--run')) { doRun(); process.exit(0); }
if (args.includes('--status')) { doStatus(); process.exit(0); }
if (args.includes('--install')) { doInstall(); process.exit(0); }
if (args.includes('--uninstall')) { doUninstall(); process.exit(0); }
console.error('[用法] backup.mjs --run [--json] [--dest <dir>] | --status [--json] | --install | --uninstall');
process.exit(2);
