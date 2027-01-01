#!/usr/bin/env node
// 控制台启动器（项目A 交付物 4）：拉起 server.mjs（detached，关掉本窗口控制台不死）
// 用法：node start-console.mjs [--json]   —— 已在跑则直接报 ready（幂等）
// 探活：GET http://127.0.0.1:3201/api/health（200 即就绪）
// 2027-01-01（防控制台失联·环 2）：
//   · server.mjs 的 stdout/stderr 不再丢弃：append 重定向到 fish-adapter/logs/console.log（超过 2MB 先轮转成 .1）。
//     控制台再莫名没了先看它——有 boot 没 exit = 被外部强杀（Windows TerminateProcess 不给进程留遗言）。
//     这是所有启动方式的汇合点：桌面「鱼缸控制台」图标（console-start.ps1）、鱼上线脚本、watchdog 复活都走这里。
//   · 真要拉起时删掉 fish-adapter/state/console-manual-stop（运维页「关闭控制台」写的"别复活"标记）：
//     主人主动打开 = 恢复 watchdog 守护。已在跑的幂等路径不删——关闭请求发出到进程退出有 1.2s，
//     这窗口里若有人误触发本脚本又把标记删了，刚关的控制台会被 watchdog 拉回来。
import { spawn } from 'node:child_process';
import { get as httpGet } from 'node:http';
import { writeSync, openSync, closeSync, existsSync, statSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const CONSOLE_LOG = join(HERE, '..', 'fish-adapter', 'logs', 'console.log');
export const MANUAL_STOP = join(HERE, '..', 'fish-adapter', 'state', 'console-manual-stop');
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

// 轮转 + 打开 append 句柄，返回 fd（调用方 spawn 后 closeSync 自己这份）。
// 日志开不了（磁盘满 / 被占用 / 轮转失败）返回 null——控制台照旧起、只是不记日志，可用性优先；返回值会体现在 --json 里
export function openLogFile(path = CONSOLE_LOG, maxBytes = LOG_MAX_BYTES) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > maxBytes) renameSync(path, path + '.1'); // 覆盖上一份 .1，只留一代
    return openSync(path, 'a');
  } catch { return null; }
}

// 删"手动关闭"标记：主人主动打开控制台 = 恢复守护。没标记、删失败都不吭声
export function clearManualStop(path = MANUAL_STOP) {
  try { rmSync(path, { force: true }); return true; } catch { return false; }
}

const waitReady = (timeoutMs) => new Promise((resolve) => {
  const t0 = Date.now();
  const retry = () => (Date.now() - t0 > timeoutMs ? resolve(false) : setTimeout(tryOnce, 250));
  const tryOnce = () => {
    const req = httpGet('http://127.0.0.1:3201/api/health', { timeout: 1500 }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode === 200 ? resolve(true) : retry()));
    });
    req.on('error', retry);
    req.on('timeout', () => { req.destroy(); retry(); });
  };
  tryOnce();
});

async function main() {
  const JSON_MODE = process.argv.includes('--json');
  const T0 = Date.now();
  const out = (code, obj, msg) => {
    if (JSON_MODE) {
      try { writeSync(1, JSON.stringify(obj) + '\n'); } catch { /* stdout 关闭 */ }
    } else if (msg) console.log(msg);
    process.exit(code);
  };

  // 幂等：已在跑直接成功（不删标记，见文件头）
  if (await waitReady(800)) {
    out(0, { ok: true, stage: 'ready', noop: true, ms: Date.now() - T0 }, '控制台已在运行：http://127.0.0.1:3201');
  }

  clearManualStop();
  const logFd = openLogFile();
  const child = spawn(process.execPath, [join(HERE, 'server.mjs')], {
    cwd: HERE, detached: true, windowsHide: true,
    stdio: logFd == null ? 'ignore' : ['ignore', logFd, logFd], // 子进程拿的是副本，本进程这份随手关
  });
  if (logFd != null) { try { closeSync(logFd); } catch { /* */ } }
  child.on('error', (e) => out(1, { ok: false, stage: 'spawn', error: e.message }, `[启动失败] 拉不起 server.mjs：${e.message}`));
  child.unref();

  if (!(await waitReady(10_000))) {
    out(1, { ok: false, stage: 'health_check', error: '3201 10s 内未就绪', log: logFd == null ? null : CONSOLE_LOG }, `[启动失败] 控制台 10s 内未就绪（看 ${CONSOLE_LOG}，或 node server.mjs 直接跑看报错）`);
  }
  out(0, { ok: true, pid: child.pid, stage: 'ready', ms: Date.now() - T0, log: logFd == null ? null : CONSOLE_LOG },
    `控制台已就绪 pid=${child.pid}（${Date.now() - T0}ms）→ http://127.0.0.1:3201${logFd == null ? '' : '（日志 fish-adapter/logs/console.log）'}`);
}

// 只有直接执行才启动；被测试 import 时只有上面的纯函数可用
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => {
    console.error('[start-console] 异常：', e?.stack ?? e);
    process.exit(1);
  });
}
