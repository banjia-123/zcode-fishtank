// chat 切片统计测试（2026-11-29 切片防线 B1）：console/chat-slices.mjs
// 覆盖：日期列表 / 行数缓存与刷新 / 游标读写与降级 / 积压计算 / 越界钳制 / 写读回环
// 跑法：node test-chat-slices.mjs，退出码 0 = 全过
import { sliceDates, sliceLineCount, readLearnerCursor, writeLearnerCursor, backlogOf, clampCursor, slicePath, cursorPath } from './chat-slices.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), 'fish-cs-'));
const pond = join(root, 'fishpond');
const slice = (date, body) => { mkdirSync(join(pond, 'logs', 'chat'), { recursive: true }); writeFileSync(slicePath(pond, date), body, 'utf8'); };
const wCursor = (raw) => { mkdirSync(join(pond, 'memory'), { recursive: true }); writeFileSync(cursorPath(pond), raw, 'utf8'); };

try {
  // ── CS1 日期列表 ──
  ok(sliceDates(pond).length === 0, 'CS1a 无切片目录 = 空列表');
  slice('2026-11-27', 'a\nb\n');
  slice('2026-11-28', 'c\nd\ne\n');
  slice('2026-11-29', 'f\n');
  writeFileSync(join(pond, 'logs', 'chat', 'notes.txt'), '非切片文件', 'utf8');
  writeFileSync(join(pond, 'logs', 'chat', '2026-13-99.jsonl'), '非法日期', 'utf8');
  ok(JSON.stringify(sliceDates(pond)) === '["2026-11-27","2026-11-28","2026-11-29"]', 'CS1b 只认 YYYY-MM-DD.jsonl 且排序', JSON.stringify(sliceDates(pond)));

  // ── CS2 行数 ──
  ok(sliceLineCount(pond, '2026-11-27') === 2, 'CS2a 行数统计（尾空行不计）');
  ok(sliceLineCount(pond, '2026-12-01') === 0, 'CS2b 无该日切片 = 0');
  appendFileSync(slicePath(pond, '2026-11-29'), 'g\n', 'utf8');
  ok(sliceLineCount(pond, '2026-11-29') === 2, 'CS2c 追加后缓存刷新（size 变化）');
  await sleep(15);
  slice('2026-11-27', 'a\nb\nc\n'); // 等长不可能，这里 size 变；mtime 同键也会拦
  ok(sliceLineCount(pond, '2026-11-27') === 3, 'CS2d 重写后缓存刷新');

  // ── CS3 游标读取与降级 ──
  wCursor(JSON.stringify({ date: '2026-11-28', line: 2 }));
  let cur = readLearnerCursor(pond);
  ok(cur.date === '2026-11-28' && cur.line === 2 && !cur.degraded, 'CS3a 正常 JSON 游标');
  wCursor('2589');
  cur = readLearnerCursor(pond);
  ok(cur.degraded && cur.line === 0 && /^\d{4}-\d{2}-\d{2}$/.test(cur.date), 'CS3b 旧格式纯数字 → 降级 {今日,0}');
  wCursor('{"date":"2026-13-99","line":5}');
  ok(readLearnerCursor(pond).degraded, 'CS3c 非法日期 → 降级');
  wCursor('{"date":"2026-11-28","line":-3}');
  ok(readLearnerCursor(pond).degraded, 'CS3d 负行号 → 降级');
  wCursor('这不是JSON{');
  ok(readLearnerCursor(pond).degraded, 'CS3e 损坏 JSON → 降级');
  rmSync(cursorPath(pond));
  ok(readLearnerCursor(pond).degraded, 'CS3f 游标文件缺失 → 降级（历史视为已学，不重读）');

  // ── CS4 游标写入 ──
  writeLearnerCursor(pond, { date: '2026-11-29', line: 1 });
  cur = readLearnerCursor(pond);
  ok(cur.date === '2026-11-29' && cur.line === 1 && !cur.degraded, 'CS4a 写读回环');
  ok(!existsSync(cursorPath(pond) + '.tmp'), 'CS4b 原子写不留 .tmp');
  ok(readFileSync(cursorPath(pond), 'utf8').trim() === '{"date":"2026-11-29","line":1}', 'CS4c 落盘为紧凑 JSON');

  // ── CS5 积压 ──
  // 切片：27=3行、28=3行（c/d/e）、29=2行；游标 {28, 1} → 未学 = 28 剩 2 + 29 全部 2 = 4；total = 8
  let b = backlogOf(pond, { date: '2026-11-28', line: 1 });
  ok(b.unlearned === 4 && b.total === 8 && !b.overflow, 'CS5a 游标在中间日：当日剩余+后续全部', JSON.stringify(b));
  b = backlogOf(pond, { date: '2026-11-29', line: 2 });
  ok(b.unlearned === 0 && b.total === 8, 'CS5b 全部学完 = 积压 0');
  b = backlogOf(pond, { date: '2026-11-26', line: 0 });
  ok(b.unlearned === 8 && b.total === 8, 'CS5c 游标早于全部切片 = 全部未学');
  b = backlogOf(pond, { date: '2026-11-28', line: 99 });
  ok(b.overflow && b.unlearned === 2, 'CS5d line 超过该片实际行数 = overflow（虚推指纹）', JSON.stringify(b));
  // "未来日期"两条显式注入"今天"：被测函数默认取系统日期，测试里不注入就得靠日历——
  // 原先写死 2026-12-05 当未来日，到了 2026-12-05 当天它不再是未来，这两条自己挂了
  b = backlogOf(pond, { date: '2026-12-05', line: 0 }, sliceDates(pond), '2026-12-04');
  ok(b.overflow, 'CS5e 游标指向未来日期 = overflow');

  // ── CS6 钳制 ──
  let c = clampCursor(pond, { date: '2026-12-05', line: 0 }, sliceDates(pond), '2026-12-04');
  ok(c?.clamped === 'future-date' && c.date === '2026-11-29' && c.line === 2, 'CS6a 未来日回拨到最后切片末行', JSON.stringify(c));
  c = clampCursor(pond, { date: '2026-11-28', line: 99 });
  ok(c?.clamped === 'line-overflow' && c.line === 3, 'CS6b 行号越界钳到实际行数', JSON.stringify(c));
  ok(clampCursor(pond, { date: '2026-11-28', line: 1 }) === null, 'CS6c 合法游标 = null（无需钳）');
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
