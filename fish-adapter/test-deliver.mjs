// 出站投递恢复层测试（2026-11-28）：lib/deliver.mjs 是纯逻辑、依赖全注入，直接单测。
// Part A 覆盖 defer 重试：默认延迟表 / 首试成功 / 第二档成功 / 两档均满耗尽 / 其他 action 透传 /
//       process 抛错不炸 / onDone 恰好一次 / cancel（含入队回调竞态）/ 自定义延迟表
// Part B 覆盖打回重写矩阵：直接发出 / 拦截→重写成功 / 重写拿不到正文→兜底机械降级 /
//       缀-only 兜底丢弃 / 开关关闭 / 重写版被拦或延后时透传
// 跑法：node test-deliver.mjs，退出码 0 = 全过
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduleDeferRetry, deliverWithRecovery, DEFER_RETRY_DELAYS_MS, recordUndelivered } from './lib/deliver.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

// 假定时器：收集 (fn, ms)，测试手动 fire——真实 90s 等不起
const tick = () => new Promise((r) => setImmediate(r));
function fakeTimers() {
  const queue = [];
  return {
    queue,
    setTimer: (fn, ms) => { const h = { fn, ms, fired: false, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } }; queue.push(h); return h; },
    clearTimer: (h) => { h.cleared = true; },
    // 触发最早一个未触发的定时器（按入队序）；返回 null 表示没有可触发的
    async fire() {
      const h = queue.find((x) => !x.fired);
      if (!h) return null;
      h.fired = true;
      h.fn();
      await tick();
      return h;
    },
  };
}
// 按序返回结果的假 process，并记录每次收到的 text
function seqProcess(results) {
  const seen = [];
  let i = 0;
  const fn = async (text) => { seen.push(text); const r = results[i++]; if (r instanceof Error) throw r; return r; };
  fn.seen = seen;
  return fn;
}
const run = (process, over = {}) => {
  const t = fakeTimers();
  const done = [];
  const logs = [];
  const h = scheduleDeferRetry({ process, text: '草稿', setTimer: t.setTimer, clearTimer: t.clearTimer, log: (m) => logs.push(m), onDone: (r) => done.push(r), ...over });
  return { t, done, logs, h };
};

ok(Array.isArray(DEFER_RETRY_DELAYS_MS) && DEFER_RETRY_DELAYS_MS.join() === '90000,150000', 'DV1 默认延迟表 = 90s / 150s', String(DEFER_RETRY_DELAYS_MS));

// DV2 首试成功
{
  const p = seqProcess([{ action: 'sent' }]);
  const { t, done, logs } = run(p);
  ok(p.seen.length === 0 && t.queue.length === 1, 'DV2a 排程时不立即重投，挂一个定时器', `seen=${p.seen.length} timers=${t.queue.length}`);
  ok(t.queue[0].ms === 90_000 && t.queue[0].unrefCalled, 'DV2b 首档延迟 90s 且 timer 已 unref（不挂住进程退出）');
  await t.fire();
  ok(p.seen.length === 1 && p.seen[0] === '草稿', 'DV2c 到点用原文重投');
  ok(done.length === 1 && done[0].action === 'sent', 'DV2d 首试成功 → onDone(sent)', JSON.stringify(done));
  ok(logs.some((l) => l.includes('defer 重试 #1 → sent')), 'DV2e 留痕"重试 #1 → sent"');
}

// DV3 第二档成功
{
  const p = seqProcess([{ action: 'defer', reason: 'limit-window' }, { action: 'sent' }]);
  const { t, done, logs } = run(p);
  await t.fire();
  ok(t.queue.length === 2 && t.queue[1].ms === 150_000, 'DV3a 首试仍满 → 按表排第二档 150s', `timers=${t.queue.map((x) => x.ms).join(',')}`);
  ok(logs.some((l) => l.includes('重试 #1 窗口仍满') && l.includes('150s 后再试')), 'DV3b 留痕"窗口仍满，150s 后再试"');
  ok(done.length === 0, 'DV3c 中途不调 onDone');
  await t.fire();
  ok(done.length === 1 && done[0].action === 'sent' && p.seen.length === 2, 'DV3d 第二档成功 → onDone(sent)', JSON.stringify(done));
}

// DV4 两档均满 → 耗尽
{
  const p = seqProcess([{ action: 'defer', reason: 'limit-window' }, { action: 'defer', reason: 'limit-window' }, { action: 'sent' }]);
  const { t, done, logs } = run(p, { tag: ' batch=g:1-1' });
  await t.fire();
  await t.fire();
  ok(t.queue.length === 2 && p.seen.length === 2, 'DV4a 只重试表里的两档，不超表', `timers=${t.queue.length} process=${p.seen.length}`);
  ok(done.length === 1 && done[0].action === 'dropped' && done[0].reason === 'defer-exhausted', 'DV4b 耗尽 → onDone(dropped / defer-exhausted)', JSON.stringify(done));
  ok(logs.some((l) => l.includes('defer 重试耗尽，放弃') && l.includes('batch=g:1-1')), 'DV4c 留痕含放弃原因与 tag');
  ok(!(await t.fire()), 'DV4d 不再排新定时器');
}

// DV5 重试拿到其他 action → 原样透传并结束
{
  const dropped = { action: 'dropped', reason: 'limit-daily' };
  const { t, done } = run(seqProcess([dropped]));
  await t.fire();
  ok(done.length === 1 && done[0] === dropped, 'DV5 其他 action 原样透传', JSON.stringify(done));
  ok(!(await t.fire()), 'DV5b 不再重试');
}

// DV6 process 抛错 → error 结果，链不炸
{
  const { t, done } = run(seqProcess([new Error('boom')]));
  await t.fire();
  ok(done.length === 1 && done[0].action === 'error' && done[0].reason === 'boom', 'DV6 process 抛错 → onDone(error)，不炸', JSON.stringify(done));
}

// DV7 onDone 恰好一次（耗尽后多余的回调不重复结算）
{
  const p = seqProcess([{ action: 'defer' }, { action: 'defer' }]);
  const { t, done } = run(p);
  await t.fire();
  await t.fire();
  t.queue[0].fn(); // 模拟同一定时器被重复触发
  await tick();
  ok(done.length === 1 && p.seen.length === 2, 'DV7 onDone 恰好一次，重复回调不重投', `done=${done.length} process=${p.seen.length}`);
}

// DV8 cancel：取消后不再重投；已入队回调（竞态）也不投
{
  const p = seqProcess([{ action: 'sent' }]);
  const { t, done, h } = run(p);
  h.cancel();
  ok(t.queue[0].cleared === true, 'DV8a cancel 清掉定时器');
  await t.fire(); // 回调仍被调用（竞态）——应被 done 标志拦住
  ok(p.seen.length === 0 && done.length === 0, 'DV8b cancel 后入队回调不再重投、不调 onDone', `seen=${p.seen.length} done=${done.length}`);
  h.cancel(); // 二次 cancel 无害
  ok(true, 'DV8c 重复 cancel 无害');
}

// DV9 onDone 抛错不反噬
{
  const { t } = run(seqProcess([{ action: 'sent' }]), { onDone: () => { throw new Error('cb boom'); } });
  await t.fire();
  ok(true, 'DV9 onDone 抛错被吞，链不炸');
}

// DV10 自定义延迟表
{
  const { t } = run(seqProcess([{ action: 'defer' }, { action: 'sent' }]), { delays: [1_000] });
  ok(t.queue[0].ms === 1_000, 'DV10 自定义延迟表生效');
  await t.fire();
  ok(t.queue.length === 1, 'DV10b 单档表耗尽后不再排程');
}

// ———— 打回重写矩阵 ————
// 假 process：按序返回结果，记录每次收到的 (text, extra)
function recProcess(results) {
  const seen = [];
  let i = 0;
  const fn = async (text, extra) => { seen.push({ text, extra }); const r = results[i++]; if (r instanceof Error) throw r; return r; };
  fn.seen = seen;
  return fn;
}
const ICE = (reason, hint = {}) => ({ action: 'intercepted', reason, hint });
const SENT = { action: 'sent' };
const ICE_SFX = ICE('suffix-cooldown', { originalText: '带缀原稿', strippedText: '剥缀版', suffixes: ['喝茶'] });

// DR1 首调直接发出 → 不调 rewrite
{
  const p = recProcess([SENT]);
  let rewriteCalls = 0;
  const r = await deliverWithRecovery({ process: p, rewrite: async () => { rewriteCalls++; return { content: 'x' }; }, text: '原稿' });
  ok(p.seen.length === 1 && p.seen[0].text === '原稿' && p.seen[0].extra?.rewriteable === true, 'DR1a 首调带 rewriteable 投原文', JSON.stringify(p.seen));
  ok(r.out === SENT && r.finalText === '原稿' && r.rewritten === false && rewriteCalls === 0, 'DR1b 直接发出：不调 rewrite，finalText=原文');
}

// DR2 拦截 → 重写成功 → 发重写版
{
  const p = recProcess([ICE_SFX, SENT]);
  const got = [];
  const logs = [];
  const r = await deliverWithRecovery({
    process: p,
    rewrite: async (draft, ice) => { got.push({ draft, reason: ice.reason, tics: ice.hint.suffixes }); return { content: '重写版' }; },
    text: '带缀原稿',
    log: (m) => logs.push(m),
  });
  ok(got.length === 1 && got[0].draft === '带缀原稿' && got[0].reason === 'suffix-cooldown' && got[0].tics.join() === '喝茶', 'DR2a rewrite 收到原文与拦截信息', JSON.stringify(got));
  ok(p.seen.length === 2 && p.seen[1].text === '重写版' && p.seen[1].extra === undefined, 'DR2b 重写版再投，且不带 rewriteable（仍拦则机械降级，不循环）', JSON.stringify(p.seen[1]));
  ok(r.out === SENT && r.finalText === '重写版' && r.rewritten === true, 'DR2c 发的是重写版', JSON.stringify(r));
  ok(logs.some((l) => l.includes('发重写版')), 'DR2d 留痕');
}

// DR3 重写拿不到正文（沉默 / 失败 / 跳过 / 空）→ 兜底发机械降级版
for (const [name, rwResult, expectLog] of [
  ['沉默', { silent: true }, 'silent'],
  ['失败', { error: 'timeout' }, 'error: timeout'],
  ['跳过', { skipped: true, reason: 'limit-daily-wakes(100)' }, 'skipped: limit-daily-wakes(100)'],
  ['空响应', { content: '   ' }, '空响应'],
]) {
  const p = recProcess([ICE_SFX, SENT]);
  const logs = [];
  const r = await deliverWithRecovery({ process: p, rewrite: async () => rwResult, text: '带缀原稿', log: (m) => logs.push(m) });
  ok(p.seen[1]?.text === '剥缀版' && r.out === SENT && r.finalText === '剥缀版' && r.rewritten === false, `DR3 重写${name} → 兜底发机械降级版`, JSON.stringify(p.seen.map((c) => c.text)));
  ok(logs.some((l) => l.includes('没拿到正文') && l.includes(expectLog)) && logs.some((l) => l.includes('兜底发机械降级版')), `DR3${name}b 留痕原因与兜底`, logs.join(' | '));
}

// DR4 rewrite 抛错 / 未提供 → 兜底
{
  const p = recProcess([ICE_SFX, SENT]);
  const logs = [];
  const r = await deliverWithRecovery({ process: p, rewrite: async () => { throw new Error('boom'); }, text: '带缀原稿', log: (m) => logs.push(m) });
  ok(r.out === SENT && r.finalText === '剥缀版' && logs.some((l) => l.includes('重写调用异常（boom）')), 'DR4 rewrite 抛错 → 兜底发机械降级版', logs.join(' | '));
  const p2 = recProcess([ICE_SFX, SENT]);
  const r2 = await deliverWithRecovery({ process: p2, text: '带缀原稿' });
  ok(r2.out === SENT && r2.finalText === '剥缀版', 'DR4b 未提供 rewrite → 兜底发机械降级版');
}

// DR5 缀-only（机械降级版为空）且重写失败 → 丢弃，不重投
{
  const p = recProcess([ICE('suffix-empty', { originalText: '（喝茶）', strippedText: '' })]);
  const logs = [];
  const r = await deliverWithRecovery({ process: p, rewrite: async () => ({ error: 'x' }), text: '（喝茶）', log: (m) => logs.push(m) });
  ok(p.seen.length === 1, 'DR5a 缀-only 重写失败 → 不重投（没有可发的正文）', `process=${p.seen.length}`);
  ok(r.out.action === 'dropped' && r.out.reason === 'empty' && r.out.intercepted === 'suffix-empty', 'DR5b 结果=丢弃，带上拦截原因', JSON.stringify(r.out));
  ok(logs.some((l) => l.includes('无正文 → 丢弃')), 'DR5c 留痕');
}

// DR6 缀-only 但重写成功 → 发重写版（内容被救活）
{
  const p = recProcess([ICE('suffix-empty', { originalText: '（喝茶）', strippedText: '' }), SENT]);
  const r = await deliverWithRecovery({ process: p, rewrite: async () => ({ content: '这猫是真圆。' }), text: '（喝茶）' });
  ok(r.out === SENT && r.finalText === '这猫是真圆。' && r.rewritten === true, 'DR6 缀-only 重写成功 → 发重写版');
}

// DR7 开关关闭：首调不带 rewriteable、不调 rewrite（拦截在出站层机械降级，与上线前逐字一致）
{
  const p = recProcess([SENT]);
  let rewriteCalls = 0;
  await deliverWithRecovery({ process: p, rewrite: async () => { rewriteCalls++; return {}; }, text: 'x', rewriteEnabled: false });
  ok(p.seen[0].extra === undefined && rewriteCalls === 0, 'DR7 开关关闭：首调不带 rewriteable，不调 rewrite');
  const p2 = recProcess([ICE('os-head', { originalText: 'o', strippedText: '剥段版' }), SENT]);
  const r2 = await deliverWithRecovery({ process: p2, rewrite: async () => ({ content: '不该被调' }), text: 'o', rewriteEnabled: false });
  ok(r2.out === SENT && r2.finalText === '剥段版', 'DR7b 关闭状态下若仍 intercepted → 不重写，直接兜底');
}

// DR8 重写版被出站延后/丢弃 → 结果透传（defer 由 Part A 的重试接手），finalText=重写版
{
  const deferred = { action: 'defer', reason: 'limit-window' };
  const p = recProcess([ICE_SFX, deferred]);
  const r = await deliverWithRecovery({ process: p, rewrite: async () => ({ content: '重写版' }), text: '带缀原稿' });
  ok(r.out === deferred && r.finalText === '重写版', 'DR8 重写版被 defer → 透传，finalText=重写版', JSON.stringify(r));
  const dropped = { action: 'dropped', reason: 'limit-daily' };
  const p2 = recProcess([ICE_SFX, dropped]);
  const r2 = await deliverWithRecovery({ process: p2, rewrite: async () => ({ content: '重写版' }), text: '带缀原稿' });
  ok(r2.out === dropped && r2.rewritten === true, 'DR8b 重写版被丢弃 → 透传');
}

// DR9 hint 缺 originalText → rewrite 收到首调原文；hint 整个缺失也不炸
{
  const p = recProcess([{ action: 'intercepted', reason: 'suffix-cooldown' }, SENT]);
  let gotDraft = null;
  const r = await deliverWithRecovery({ process: p, rewrite: async (draft) => { gotDraft = draft; return { content: '重写版' }; }, text: '首调原文' });
  ok(gotDraft === '首调原文' && r.out === SENT, 'DR9 hint 缺失时 rewrite 收到首调原文，不炸', JSON.stringify({ gotDraft }));
}

// ── DR10 耗尽留痕 recordUndelivered（2026-12-13）：控制台按 batchId 标"未送达"的旁路文件 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'deliver-undel-'));
  const file = join(dir, 'nested', 'undelivered.json');
  ok(recordUndelivered(file, { batchId: 'b-1', chat: 'g_1' }) === 1 && recordUndelivered(file, { batchId: 'b-2', chat: 'g_1' }) === 2, 'DR10a 追加两条并返回条数（目录不存在会自建）');
  const list = JSON.parse(readFileSync(file, 'utf8'));
  ok(list.length === 2 && list[0].batchId === 'b-1' && list[1].batchId === 'b-2' && typeof list[0].at === 'number' && list[0].chat === 'g_1', 'DR10b 条目带 batchId/chat/时间戳原样落盘', JSON.stringify(list));
  writeFileSync(file, 'not-json{{', 'utf8'); // 文件坏了（半截/编码错）：丢旧标注重开，不能为它炸主流程
  ok(recordUndelivered(file, { batchId: 'b-3' }) === 1, 'DR10c 文件损坏时重开并继续记录', readFileSync(file, 'utf8').slice(0, 60));
  const after = JSON.parse(readFileSync(file, 'utf8'));
  ok(after.length === 1 && after[0].batchId === 'b-3', 'DR10c 损坏的旧内容被一份新清单替代');
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
