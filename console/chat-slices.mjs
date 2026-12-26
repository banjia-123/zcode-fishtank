// chat 切片统计 + 学习游标读写（2026-11-29 切片防线 B1）。
// 背景：学习任务读 chat 日志只靠任务书里的游标红线（prompt 层约束，模型自律）——2026-11-28 实锤
// 四犯。切片防线 = 日志按日切成 logs/chat/<YYYY-MM-DD>.jsonl（写入侧 Session A 已双写），读取方
// 改从切片取、只从游标处往后读（当年的 fish-guard 切片读取闸 B3 已随经 ZCode 链路于 2026-12-25 移除；
// 直连学习是控制台代码按游标取切片，模型没有工具，不存在"自己翻历史切片"的通道）。
// 抽成独立模块的原因：server.mjs 内部函数要起 HTTP 才能跑、测试进不去——
// 这里纯逻辑 + 注入 fishpond 路径，可单测（test-chat-slices.mjs）。
// 游标语义：{date, line}——date=最后学到的切片日期，line=该切片内已学行数；date 早于今日 = 该日全学完。
// 旧格式（纯数字行号）在迁移后不应再出现，读到一律降级 {date: 今日, line: 0}：历史切片视为已学
// （迁移时已全学），不重读历史；宁漏不重。degraded 标记由调用方留痕。
import { readFileSync, writeFileSync, renameSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SLICE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 形状 + 语义双重校验：数字形状的 "2026-13-99" 不是日期，混进切片列表会污染积压统计
export function isSliceDate(s) {
  if (!SLICE_RE.test(s)) return false;
  const m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  return m >= 1 && m <= 12 && d >= 1 && d <= 31;
}
const pad2 = (n) => String(n).padStart(2, '0');
export function localDay(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }

export function sliceDir(fishpond) { return join(fishpond, 'logs', 'chat'); }
export function slicePath(fishpond, date) { return join(sliceDir(fishpond), date + '.jsonl'); }
export function cursorPath(fishpond) { return join(fishpond, 'memory', '.learner-cursor'); }

// 切片日期列表（排序）。目录不存在/为空 = 还没有任何切片
export function sliceDates(fishpond) {
  try {
    return readdirSync(sliceDir(fishpond))
      .filter((f) => f.endsWith('.jsonl') && isSliceDate(f.slice(0, 10)))
      .map((f) => f.slice(0, 10))
      .sort();
  } catch { return []; }
}

// 切片行数：每文件 (mtimeMs, size) 双键缓存——append-only 文件行数变化必带来 size 变化
// （同 server.mjs chatJsonlLines 的账；同毫秒两次追加不再差 1 行）。无该日切片 = 0 行
const lineCache = new Map(); // date -> { mtime, size, lines }
export function sliceLineCount(fishpond, date) {
  try {
    const p = slicePath(fishpond, date);
    const st = statSync(p);
    const c = lineCache.get(date);
    if (c && c.mtime === st.mtimeMs && c.size === st.size) return c.lines;
    const lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).length;
    lineCache.set(date, { mtime: st.mtimeMs, size: st.size, lines });
    return lines;
  } catch { return 0; } // 文件不存在 = 该日无切片
}

// 读游标：JSON {date, line}；旧格式（纯数字）/损坏/缺失 → {date: 今日, line: 0, degraded: true}
export function readLearnerCursor(fishpond, now = new Date()) {
  try {
    const j = JSON.parse(readFileSync(cursorPath(fishpond), 'utf8').trim());
    if (j && typeof j === 'object' && isSliceDate(String(j.date ?? '')) && Number.isFinite(j.line) && j.line >= 0) {
      return { date: String(j.date), line: Math.floor(j.line) };
    }
  } catch { /* 非法 JSON / 读失败 → 降级 */ }
  return { date: localDay(now), line: 0, degraded: true };
}

// 写游标（原子：tmp + rename；同一时刻只有 console 的钳制或学习任务本身会写）
export function writeLearnerCursor(fishpond, { date, line }) {
  const tmp = cursorPath(fishpond) + '.tmp';
  writeFileSync(tmp, JSON.stringify({ date: String(date), line: Math.max(0, Math.floor(line)) }), 'utf8');
  renameSync(tmp, cursorPath(fishpond));
}

// 积压计算：unlearned = 游标日之后各片行数合计 + 游标日切片内未学行；
// total = 全部切片行数（含已学历史，缓存兜着）；overflow = 游标虚推指纹（line 超过该片实际行数）
export function backlogOf(fishpond, cursor, dates = sliceDates(fishpond), todayStr = localDay()) {
  let unlearned = 0, total = 0;
  for (const d of dates) {
    const n = sliceLineCount(fishpond, d);
    total += n;
    if (d > cursor.date) unlearned += n;
    else if (d === cursor.date) unlearned += Math.max(0, n - cursor.line);
  }
  // overflow：游标日切片存在但 line 超过实际行数；或游标指向不存在的未来日期（date > 今日且无该切片）
  const cursorDayExists = dates.includes(cursor.date);
  const overflow = cursorDayExists ? cursor.line > sliceLineCount(fishpond, cursor.date) : cursor.date > todayStr;
  return { unlearned, total, overflow };
}

// 游标钳制（返回修正后的游标；合法返回 null——调用方留痕后写回）：
// date 为未来日 → 回拨到最后一切片的末行（该日不可能有未学内容，虚推）；line 超过该片实际行数 → 钳到实际行数
export function clampCursor(fishpond, cursor, dates = sliceDates(fishpond), todayStr = localDay()) {
  if (cursor.date > todayStr) {
    const last = dates.length ? dates[dates.length - 1] : todayStr;
    return { date: last, line: sliceLineCount(fishpond, last), clamped: 'future-date' };
  }
  if (dates.includes(cursor.date)) {
    const n = sliceLineCount(fishpond, cursor.date);
    if (cursor.line > n) return { date: cursor.date, line: n, clamped: 'line-overflow' };
  }
  return null;
}
