// 重启 fish-adapter：杀旧进程（命令行含 adapter.mjs）→ 重新拉起 → 等 /health 就绪 + NapCat WS 真连上
// 用法：node restart-adapter.mjs [--json]
//   --json：结果走 stdout JSON（控制台 spawn 用），stage 枚举 stop_old / spawn / health_check / napcat / ready
// 注意：匹配条件是 adapter.mjs——cwd 不在命令行里，别用 'fish-adapter' 匹配（踩过的坑）
import { execFileSync, spawn } from 'node:child_process';
import { get } from 'node:http';
import { readFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { logOp } from './lib/ops-log.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const JSON_MODE = process.argv.includes('--json');
const ACTOR = process.argv.includes('--actor-console') ? 'console' : 'cli';
const T0 = Date.now();

let PORT = 3200;
try {
  const p = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8')).listen?.port;
  if (p) PORT = Number(p);
} catch { /* config 读不了用默认端口 */ }

const emit = (payload, msg) => {
  if (JSON_MODE) process.stdout.write(JSON.stringify({ ...payload, ...(msg ? { msg } : {}) }) + '\n');
  else console.log(msg ?? JSON.stringify(payload));
};
const die = (stage, error) => {
  logOp('restart', false, { actor: ACTOR, stage, err: error, ms: Date.now() - T0 });
  if (JSON_MODE) {
    // writeSync 直写 stdout fd 后同步 exit（回调式 exit 有窗口，die 后控制流会继续跑）
    try { writeSync(1, JSON.stringify({ ok: false, stage, error, ms: Date.now() - T0 }) + '\n'); } catch { }
  } else {
    console.log(`[重启失败] 停在 ${stage}：${error}`);
  }
  process.exit(1);
};

// ① 杀旧（失败即停：杀不死旧的就拉新，会双实例抢 3200 端口）
// 先枚举旧适配器 pid 再连同其 node 子进程一起杀：回退链路（经 ZCode）下适配器的常驻 app-server 是
// spawn 出来的独立进程（Windows 不随父退出），只杀父 = 每次重启泄漏一个持会话的孤儿进程；
// 直连（glmDirect.enabled=true，2026-12-12）下适配器没有子进程，这段自然空转，无需分支。
// 子进程按 ParentProcessId 匹配，控制台的学习任务子进程（父=控制台进程）不受影响
// 排除 test-adapter（2026-12-30 顾问 B3）：测试 runner 命令行是 "node test-adapter.mjs"，同样含子串 adapter.mjs，
// 不排除会在"一边跑测试、一边点控制台重启"时把测试进程连带杀掉
const psScript = [
  "$adapters = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { ([string]$_.CommandLine) -match 'adapter\\.mjs' -and ([string]$_.CommandLine) -notmatch 'restart' -and ([string]$_.CommandLine) -notmatch 'test-adapter' }",
  "$ids = @($adapters | ForEach-Object { $_.ProcessId })",
  "$adapters | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('stopped old adapter PID ' + $_.ProcessId) }",
  "if ($ids.Count -gt 0) { Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $ids -contains $_.ParentProcessId } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('stopped adapter child PID ' + $_.ProcessId) } }",
].join('; ');
try {
  const out = execFileSync('powershell', ['-NoProfile', '-Command', psScript], { encoding: 'utf8' }).trim();
  if (!JSON_MODE) console.log(out || '(没有在跑的旧适配器)');
} catch (e) {
  die('stop_old', e.message.split('\n')[0]);
}

await new Promise((r) => setTimeout(r, 1000));

// ② 拉新（detached + ignore + unref：父进程退出不连带杀掉适配器）
// process.execPath 而非硬编码 node 路径（换机/node 装非默认位置时硬编码必失败）；
// spawn 失败走异步 error 事件——裸 try/catch 只接同步抛，不挂监听会变 uncaughtException
let child;
try {
  child = spawn(process.execPath, ['adapter.mjs'], {
    cwd: HERE,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', (e) => die('spawn', e.message)); // die 落 ops 流水后再退，别裸抛
  child.unref();
} catch (e) {
  die('spawn', e.message);
}

// ③ 等 /health（最多 10s；spawn 成功不等于 boot 成功——config 错/Fail-closed 拦截都会起不来）
const waitHealth = (port, timeoutMs) => new Promise((resolve) => {
  const t0 = Date.now();
  const retry = () => (Date.now() - t0 > timeoutMs ? resolve(false) : setTimeout(tryOnce, 300));
  const tryOnce = () => {
    const req = get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => (res.statusCode === 200 && s.trim() === 'ok' ? resolve(true) : retry()));
    });
    req.on('error', retry);
    req.on('timeout', () => { req.destroy(); retry(); });
  };
  tryOnce();
});
if (!(await waitHealth(PORT, 10_000))) die('health_check', `/health 10s 内未就绪（看 logs/adapter.log 排查 boot 失败原因）`);

// ④ 假就绪补丁（2026-12-28 顾问 A3）：/health 只代表 HTTP 端口起来了，onebot.start() 在 listen 回调里才发起、
// WS 连不上也不挡 boot。必须再确认 /stats 的 patrol.napcatConnected === true（非巡逻模式不要求 WS），鱼才算真在线。
const waitNapcat = (port, timeoutMs) => new Promise((resolve) => {
  const t0 = Date.now();
  const retry = () => (Date.now() - t0 > timeoutMs ? resolve(false) : setTimeout(tryOnce, 500));
  const tryOnce = () => {
    const req = get({ host: '127.0.0.1', port, path: '/stats', timeout: 1500 }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(s); } catch { /* 半截响应，下轮重试 */ }
        if (j?.ok && (j.patrol?.enabled === false || j.patrol?.napcatConnected === true)) resolve(true);
        else retry();
      });
    });
    req.on('error', retry);
    req.on('timeout', () => { req.destroy(); retry(); });
  };
  tryOnce();
});
if (!(await waitNapcat(PORT, 10_000))) {
  die('napcat', `/health 已过但 /stats 显示 NapCat 10s 内未连上（进程在跑、鱼未上线；查 logs/adapter.log 与 NapCat 状态）`);
}

emit({ ok: true, pid: child.pid, stage: 'ready', napcatConnected: true, ms: Date.now() - T0 },
  `fish-adapter 已重启 pid=${child.pid}（${Date.now() - T0}ms 就绪，NapCat 已连接，boot 日志见 logs/adapter.log）`);
logOp('restart', true, { actor: ACTOR, ms: Date.now() - T0, detail: { pid: child.pid } });
