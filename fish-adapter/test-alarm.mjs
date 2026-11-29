// lib/alarm.mjs 测试：NapCat 失联告警文件的写/刷/撤三态与文案要点。纯文件操作，
// 根目录用 mkdtemp 隔离；watchdog 探测全部注入桩（不跑真 CIM）。
// 跑法：node test-alarm.mjs，退出码 0 = 全过
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alarmFilePath, writeNapcatAlarm, clearNapcatAlarm, watchdogAlive } from './lib/alarm.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ' —— ' + String(extra).slice(0, 200) : ''}`); } };

const root = mkdtempSync(join(tmpdir(), 'fish-alarm-'));
try {
  const p = alarmFilePath(root);
  ok(p.endsWith('告警-NapCat失联.txt'), '告警文件名（中文，包根）', p);

  // —— 写入（watchdog 不在的场景，2026-11-29 事故形态）——
  const t0 = Date.now() - 12 * 60_000;
  writeNapcatAlarm(root, { sinceTs: t0, fails: 5, watchdogAlive: false, now: Date.now() });
  ok(existsSync(p), '告警文件写出');
  const body = readFileSync(p, 'utf8');
  ok(body.includes('已持续约 12 分钟'), '内容含持续时长（12 分钟）');
  ok(body.includes('连续失败 5 轮'), '内容含失败轮数');
  ok(body.includes('watchdog 守护进程：不在运行'), 'watchdog 不在 → 明确说没人会自动拉起');
  ok(body.includes('火绒/360'), '建议里点名杀软（2026-11-29 事故教训）');
  ok(body.includes('鱼上线.cmd'), '建议里有拉起入口');

  // —— 刷新：持续时长与轮数递增覆盖（时间显式传参，不赌真实时钟）——
  writeNapcatAlarm(root, { sinceTs: t0, fails: 6, watchdogAlive: false, now: t0 + 13 * 60_000 });
  const body2 = readFileSync(p, 'utf8');
  ok(body2.includes('连续失败 6 轮') && body2.includes('已持续约 13 分钟'), '重写覆盖为最新状态', body2.slice(0, 80));

  // —— watchdog 三态文案 ——
  writeNapcatAlarm(root, { sinceTs: t0, fails: 4, watchdogAlive: true, now: Date.now() });
  ok(readFileSync(p, 'utf8').includes('watchdog 守护进程：在运行'), 'watchdog 在跑 → 提示等它自愈');
  writeNapcatAlarm(root, { sinceTs: t0, fails: 4, watchdogAlive: null, now: Date.now() });
  ok(readFileSync(p, 'utf8').includes('状态未知'), '探测失败 → 按未知处理');

  // —— 清除：存在删除返回 true，幂等返回 false ——
  ok(clearNapcatAlarm(root) === true, '恢复时清除返回 true');
  ok(!existsSync(p), '清除后文件不存在');
  ok(clearNapcatAlarm(root) === false, '重复清除幂等返回 false');

  // —— watchdogAlive 桩注入路径 ——
  ok(watchdogAlive(() => true) === true && watchdogAlive(() => false) === false, 'watchdogAlive 接受注入桩');
  ok(watchdogAlive(() => { throw new Error('boom'); }) === null, '探测抛错 → 未知（null），不炸告警流程');
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
