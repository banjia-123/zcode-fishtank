// fish-guard.mjs（PreToolUse 守卫）测试：子进程真跑脚本、stdin 喂 hook 事件，断言退出码与判定。
// 这是 fail-closed 的守卫——写错一个字鱼的工具就全废，所以回归用例（越界/工具面/坏输入）与
// 新增的受保护文件用例一起锁。根目录/日志/白名单三个路径用环境变量注入到 mkdtemp，不碰生产。
// 跑法：node test-fish-guard.mjs，退出码 0 = 全过
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'fish-guard.mjs');

const root = mkdtempSync(join(tmpdir(), 'fish-guard-'));
const POND = join(root, 'fishpond');
const LOG = join(root, 'fire.log');
const ALLOW = join(root, 'allow.json');
const w = (rel, body = 'x') => { const p = join(POND, ...rel.split('/')); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body, 'utf8'); };
mkdirSync(POND, { recursive: true });
w('persona.md', '# 人格');
w('memory/core.md', '# 记忆');
w('memory/vocab.json', '{}');
w('memory/candidates.md', '# 候选');
w('.learner-prompt.md', '任务书');
writeFileSync(ALLOW, JSON.stringify({ sessions: ['sess_worker'] }), 'utf8');

// 跑一次守卫：ev = hook 事件对象（或原始字符串）；返回退出码与判定
function guard(ev, { pond = POND } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: typeof ev === 'string' ? ev : JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'sess_fish', ...ev }),
    encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, FISH_GUARD_ROOT: pond, FISH_GUARD_LOG: LOG, FISH_GUARD_ALLOW: ALLOW },
  });
  let out = {};
  try { out = JSON.parse(r.stdout.trim() || '{}'); } catch { /* 非 JSON：决策留空，用例自会失败 */ }
  return { code: r.status, decision: out.permissionDecision ?? (r.status === 0 ? 'allow' : '?'), reason: String(out.reason ?? ''), stderr: r.stderr };
}
const T = (tool, file) => ({ tool_name: tool, tool_input: file == null ? {} : { file_path: file } });

try {
  // —— 回归：原有行为逐条锁住 ——
  ok(guard(T('Read', 'memory/vocab.json')).code === 0, 'FG1 鱼读普通文件 → 放行');
  ok(guard(T('Write', 'memory/vocab.json')).code === 0, 'FG2 鱼写普通文件 → 放行');
  { const r = guard(T('Read', join(POND, '..', 'outside.txt'))); ok(r.code === 2 && /路径越界/.test(r.reason), 'FG3 鱼缸外绝对路径 → 拒绝', r.reason); }
  { const r = guard(T('Read', 'memory/../../../outside.txt')); ok(r.code === 2 && /路径越界/.test(r.reason), 'FG4 用 .. 逃出鱼缸 → 拒绝', r.reason); }
  { const r = guard(T('Bash', undefined)); ok(r.code === 2 && /鱼不可使用 Bash/.test(r.reason), 'FG5 非文件类工具 → 拒绝', r.reason); }
  ok(guard(T('Glob', undefined)).code === 0, 'FG6 不带路径的 Glob → 放行');
  { const r = guard('not json at all'); ok(r.code === 2 && /stdin 解析失败/.test(r.reason), 'FG7 stdin 坏输入 → 拒绝（fail-closed）', r.reason); }
  { const r = guard({ ...T('Write', 'memory/core.md'), session_id: 'sess_worker' }); ok(r.code === 0, 'FG8 白名单施工会话 → 全放行（受保护文件也放行）', r.reason); }
  { const r = guard(T('Write', 'memory/vocab.json'), { pond: join(root, 'no-such-pond') }); ok(r.code === 2 && /不存在或不可达/.test(r.reason), 'FG9 鱼缸目录不存在 → 一律拒绝（此前相对路径会被放行）', r.reason); }
  { const r = guard(T('Write', join(POND, 'memory', 'brand-new.md'))); ok(r.code === 0, 'FG9b 鱼缸内新建文件 → 放行', r.reason); }

  // —— 新增：受保护文件不可写 ——
  for (const [f, why] of [
    ['memory/core.md', '长期记忆只走人工审校'],
    ['persona.md', '人格卡是主人写的'],
    ['memory/core.md.bak', '审校备份'],
    ['memory/candidates.md.prev', '审校备份'],
    ['memory/remove-queue.json', '下架队列'],
    ['.learner-prompt.md', '任务指令'],
    ['.diary-prompt.md', '任务指令'],
    ['.zcode/config.json', 'hooks 配置'],
    ['.zcode/hooks/x.mjs', 'hooks 配置'],
  ]) {
    const r = guard(T('Write', f));
    ok(r.code === 2 && r.decision === 'deny' && r.reason.includes(why) && r.reason.includes(f), `FG10 写 ${f} → 拒绝（${why}）`, r.reason);
  }
  for (const tool of ['Edit', 'ApplyPatch']) {
    const r = guard(T(tool, 'memory/core.md'));
    ok(r.code === 2 && /受保护文件不可写/.test(r.reason), `FG11 ${tool} 写 core.md 同样拒绝`, r.reason);
  }
  { const r = guard(T('Write', join(POND, 'memory', 'core.md'))); ok(r.code === 2 && /受保护文件不可写/.test(r.reason), 'FG12 绝对路径写 core.md → 拒绝', r.reason); }
  { const r = guard(T('Write', 'memory/sub/../core.md')); ok(r.code === 2 && /受保护文件不可写/.test(r.reason), 'FG13 路径里藏 ..（解析后是 core.md）→ 拒绝', r.reason); }
  { const r = guard(T('Write', 'memory/new-thing.bak')); ok(r.code === 2 && /审校备份/.test(r.reason), 'FG14 新建一个 .bak 也不行（规则对不存在的文件同样生效）', r.reason); }
  { const r = guard(T('Write', 'memory/CORE.md')); ok(r.code === 2, 'FG15 换大小写（CORE.md）→ 拒绝', r.reason); }
  { const r = guard(T('Read', 'memory/core.md')); ok(r.code === 0, 'FG16 读 core.md 不受限（只拦写）', r.reason); }
  ok(guard(T('Write', 'memory/candidates.md')).code === 0, 'FG17 写 candidates.md（学习任务的合法写入）→ 放行');
  ok(guard(T('Write', 'diary/2026-11-28.md')).code === 0, 'FG18 写日记 → 放行');
  ok(guard(T('Write', 'memory/style.json')).code === 0, 'FG19 写不受保护的杂文件（style.json）→ hook 放行，交给事后检查隔离');

  // —— 守卫自身没被写坏：任何普通调用的拒绝原因都不该是"guard 异常" ——
  for (const ev of [T('Read', 'memory/vocab.json'), T('Write', 'memory/candidates.md'), T('Write', 'memory/core.md'), T('Read', 'memory/core.md'), T('Glob', undefined)]) {
    const r = guard(ev);
    ok(!/guard 异常/.test(r.reason) && r.decision !== '?', `FG20 守卫内部无异常（${ev.tool_name} ${ev.tool_input.file_path ?? ''}）`, r.reason + r.stderr.slice(0, 120));
  }
  // 日志落在了注入的位置，没写进仓库；拒绝与放行都留痕——放行不留痕的话，"守卫有没有在会话里被调用过"无从查证
  const log = readFileSync(LOG, 'utf8');
  const logLines = log.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  ok(logLines.some((j) => j.phase === 'deny' && String(j.reason).includes('受保护文件不可写')), 'FG21 拒绝记录写进注入的日志文件（没写进仓库目录）');
  ok(logLines.some((j) => j.phase === 'allow' && j.by === 'checks' && j.tool === 'Read' && j.files?.join() === 'memory/vocab.json' && j.sessionId === 'sess_fish'), 'FG22 放行也留痕：工具、鱼缸内相对路径、会话 ID', JSON.stringify(logLines.filter((j) => j.phase === 'allow').slice(-1)));
  ok(logLines.some((j) => j.phase === 'allow' && j.by === 'whitelist' && j.sessionId === 'sess_worker'), 'FG22b 白名单放行留痕（原有行为）');
  ok(!log.split('\n').some((l) => l.includes('"phase":"allow"') && l.includes('"by":"checks"') && l.includes(root)), 'FG22c 放行记录不含绝对路径');

  // —— 切片读取闸（2026-11-29 B3）：已学历史物理拦截 ——
  // 日期用运行时"今天"推算，任何日期跑测试都稳定；游标缺失/旧格式时 floor=今日（fail-closed 只放行今日）
  const pad2 = (n) => String(n).padStart(2, '0');
  const dstr = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const todayD = new Date();
  const yesterday = dstr(new Date(todayD.getTime() - 86_400_000));
  const tomorrow = dstr(new Date(todayD.getTime() + 86_400_000));
  w(`logs/chat/${yesterday}.jsonl`, '{"t":1}\n');
  w(`logs/chat/${dstr(todayD)}.jsonl`, '{"t":2}\n');
  w(`logs/chat/${tomorrow}.jsonl`, '{"t":3}\n');
  w('memory/.learner-cursor', JSON.stringify({ date: dstr(todayD), line: 5 }));
  { const r = guard(T('Read', `logs/chat/${yesterday}.jsonl`)); ok(r.code === 2 && /已学历史切片不可读/.test(r.reason), 'FG23a Read 游标日之前的切片 → 物理拒绝', r.reason); }
  ok(guard(T('Read', `logs/chat/${dstr(todayD)}.jsonl`)).code === 0, 'FG23b Read 游标日切片 → 放行（行级 offset 由任务书红线管）');
  ok(guard(T('Read', `logs/chat/${tomorrow}.jsonl`)).code === 0, 'FG23c Read 游标日之后的切片 → 放行');
  { const r = guard(T('Grep', `logs/chat/${dstr(todayD)}.jsonl`)); ok(r.code === 2 && /不允许 Grep/.test(r.reason), 'FG23d Grep 切片文件 → 拒绝（内容输出可绕文件级闸）', r.reason); }
  { const r = guard(T('Grep', 'logs/chat')); ok(r.code === 2 && /不允许 Grep/.test(r.reason), 'FG23e Grep 切片目录 → 拒绝', r.reason); }
  { const r = guard(T('Glob', 'logs/chat')); ok(r.code === 2 && /不允许 Glob/.test(r.reason), 'FG23f Glob 切片目录 → 拒绝', r.reason); }
  ok(guard(T('Grep', 'diary')).code === 0, 'FG23g Grep diary 目录 → 放行（闸只管 logs/chat 树）');
  rmSync(join(POND, 'memory', '.learner-cursor'));
  { const r = guard(T('Read', `logs/chat/${yesterday}.jsonl`)); ok(r.code === 2 && /fail-closed 只放行今日/.test(r.reason), 'FG23h 游标缺失 → 历史全拒（fail-closed）', r.reason); }
  ok(guard(T('Read', `logs/chat/${dstr(todayD)}.jsonl`)).code === 0, 'FG23i 游标缺失 → 今日切片放行（学习不被卡死）');
  w('memory/.learner-cursor', '123');
  { const r = guard(T('Read', `logs/chat/${yesterday}.jsonl`)); ok(r.code === 2 && /fail-closed/.test(r.reason), 'FG23j 旧格式游标 → 同缺失处理', r.reason); }
  w('memory/.learner-cursor', JSON.stringify({ date: dstr(todayD), line: 5 }));
  ok(guard(T('Read', 'memory/vocab.json')).code === 0, 'FG23k 非 logs/chat 路径不受闸影响（恢复游标后回归）');

  // —— 主日志兜底（2026-11-29 审计高危①）：鱼缸内的 chat.jsonl 及衍生文件不可读 ——
  // 与游标无关：原件是切片化前的全史，整份都是已学，不管游标在哪一天都拒
  const FROZEN = 'logs/chat.jsonl.migrated-2026-11-29T01-41-10-320Z';
  w(FROZEN, '{"t":9}\n');
  w('logs/chat.jsonl', '{"t":8}\n');
  w('logs/speak.jsonl', '{"t":7}\n');
  { const r = guard(T('Read', FROZEN)); ok(r.code === 2 && /聊天主日志不可读/.test(r.reason), 'FG24a Read 迁移保底原件 .migrated-* → 拒绝', r.reason); }
  { const r = guard(T('Read', 'logs/chat.jsonl')); ok(r.code === 2 && /聊天主日志不可读/.test(r.reason), 'FG24b Read 主文件本体 chat.jsonl → 拒绝', r.reason); }
  { const r = guard(T('Grep', FROZEN)); ok(r.code === 2 && /聊天主日志不可读/.test(r.reason), 'FG24c Grep 保底原件 → 拒绝', r.reason); }
  ok(guard(T('Read', 'logs/speak.jsonl')).code === 0, 'FG24d 兜底只管 chat 主日志：Read speak.jsonl 不受影响');
  w('memory/.learner-cursor', JSON.stringify({ date: '2000-01-01', line: 0 }));
  { const r = guard(T('Read', FROZEN)); ok(r.code === 2 && /聊天主日志不可读/.test(r.reason), 'FG24e 游标拨到最早（历史切片全放行的日子）→ 保底原件照样拒绝', r.reason); }
  rmSync(join(POND, ...FROZEN.split('/')));
  rmSync(join(POND, 'logs', 'chat.jsonl'));

  // —— logs/ 对鱼只读（2026-11-29 审计高危④）：切片是学习基准，游标对着它推进 ——
  { const r = guard(T('Write', 'logs/speak.jsonl')); ok(r.code === 2 && /受保护文件不可写（日志是学习基准）/.test(r.reason), 'FG25a Write logs/speak.jsonl → 拒绝', r.reason); }
  { const r = guard(T('Edit', `logs/chat/${dstr(todayD)}.jsonl`)); ok(r.code === 2 && /日志是学习基准/.test(r.reason), 'FG25b Edit 游标日切片（唯一可读的那片）→ 同样不可写', r.reason); }
  { const r = guard(T('Write', 'logs/sub/brand-new.txt')); ok(r.code === 2 && /日志是学习基准/.test(r.reason), 'FG25c logs/ 下新建子目录里的新文件 → 拒绝（规则对不存在的路径同样生效）', r.reason); }
  { const r = guard(T('Write', 'LOGS/speak.jsonl')); ok(r.code === 2 && /日志是学习基准/.test(r.reason), 'FG25d 换大小写（LOGS/）→ 拒绝', r.reason); }
  { const r = guard(T('Write', join(POND, 'logs', 'speak.jsonl'))); ok(r.code === 2 && /日志是学习基准/.test(r.reason), 'FG25e 绝对路径写 logs → 拒绝', r.reason); }
  ok(guard(T('Read', 'logs/speak.jsonl')).code === 0, 'FG25f 只拦写不拦读：Read speak.jsonl 仍放行');
  ok(guard(T('Write', 'memory/candidates.md')).code === 0 && guard(T('Write', 'diary/2026-11-28.md')).code === 0, 'FG25g 学习任务的合法写入（候选/日记）不受影响');
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
