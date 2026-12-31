// 审阅并发锁（接口契约 §2.1）：同一时刻只允许一个 --apply 写 candidates/core/vocab。
// state/review.lock 用 openSync(..., 'wx') 原子创建；进程正常退出时删锁（只删自己 pid 持有的锁）。
// 崩溃残留的陈旧锁（>60s 未更新）视为死锁自动接管——--apply 都是秒级完成，60s 足够宽。
// 2026-12-31（顾问 B7）：锁目录每次调用动态取——设了 FISH_ADAPTER_ROOT（test-setup.mjs）就落在该隔离根的 state/ 下，
// 测试不再借用生产锁；未设时路径与原 fish-adapter/state/review.lock 逐字一致。释放锁先读 PID 核对，锁已被别人接管不删。
import { openSync, closeSync, writeFileSync, readFileSync, statSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const lockDir = () => join(process.env.FISH_ADAPTER_ROOT ? resolve(process.env.FISH_ADAPTER_ROOT) : dirname(dirname(fileURLToPath(import.meta.url))), 'state');
const lockPath = () => join(lockDir(), 'review.lock');
const STALE_MS = 60_000;

function tryCreate() {
  const fd = openSync(lockPath(), 'wx');
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
}

// 成功返回 null，被占返回人话错误（调用方 exit 2）
export function acquireLock() {
  try { mkdirSync(lockDir(), { recursive: true }); } catch { /* 已存在 */ }
  try {
    tryCreate();
    return null;
  } catch (e) {
    if (e.code !== 'EEXIST') return `无法创建锁：${e.message}`;
    try {
      if (Date.now() - statSync(lockPath()).mtimeMs > STALE_MS) {
        rmSync(lockPath()); // 上个进程崩溃留下的死锁，接管
        tryCreate();
        return null;
      }
    } catch { /* 锁状态读不了，按被占处理 */ }
    return '另一个审校正在进行（state/review.lock 被持有）';
  }
}

export function releaseLock() {
  try {
    const p = lockPath();
    if (readFileSync(p, 'utf8').trim() === String(process.pid)) rmSync(p); // 只释放本进程持有的锁
  } catch { /* 已不存在或读失败：不阻断 */ }
}
