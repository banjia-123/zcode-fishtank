// 鱼上下线动画测试（2026-12-05）：console/fx.js 的纯逻辑——涌泉规划 / 音符映射 / 鱼的状态机 / 音频图排布
// 2027-01-01 加 FX7：她刚在群里发言（嘴边小泡规划 + 从总览流水认"新的一条"）与样式 / 页面 / app.js 的接线断言
// fx.js 是 UMD：Node 里按 CommonJS 加载只拿到纯逻辑；画面与真实出声靠内嵌浏览器实测（见 fx.js 头注释）
// 跑法：node test-fx.mjs，退出码 0 = 全过
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { TUNING, planSurge, notesFor, createFishState, renderAudio, suspendDecision, planSpeech, createSpeechTracker } = require('./fx.js');
const __dirname = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const inRange = (v, [lo, hi]) => v >= lo && v <= hi;
const allIn = (evs, key, range) => evs.every((e) => inRange(e[key], range));
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ── FX1 涌泉规划 ──
for (const dir of ['up', 'down']) {
  const P = TUNING[dir];
  const evs = planSurge(dir, 7);
  ok(evs.length === P.count, `FX1a ${dir} 数量 = 参数表（${P.count}）`, `实际 ${evs.length}`);
  ok(allIn(evs, 'x', [3, 97]) && allIn(evs, 'size', P.size) && allIn(evs, 'dur', P.dur) && allIn(evs, 'delay', [0, P.spread]) && allIn(evs, 'o', P.opacity),
    `FX1b ${dir} 每颗气泡的横向位置 / 尺寸 / 穿屏秒数 / 起步错开 / 不透明度都落在范围内`);
  ok(evs.every((e, i) => i === 0 || e.delay >= evs[i - 1].delay), `FX1c ${dir} 按起步时间排好序（声音照这个顺序取前几个）`);
  ok(JSON.stringify(planSurge(dir, 7)) === JSON.stringify(evs) && JSON.stringify(planSurge(dir, 8)) !== JSON.stringify(evs), `FX1d ${dir} 同一颗种子排出同一串气泡，换种子就不同`);
  const half = planSurge(dir, 7, { reduced: true });
  ok(half.length === Math.ceil(P.count / 2) && half.length < P.count, `FX1e ${dir} 系统"减少动态效果"时减半（${half.length}）`);
}
{
  const up = planSurge('up', 3), down = planSurge('down', 3);
  ok(down.length < up.length, 'FX1f 下沉比上涌稀');
  ok(avg(down.map((e) => e.size)) < avg(up.map((e) => e.size)), 'FX1g 下沉的泡更小');
  ok(avg(down.map((e) => e.dur)) > avg(up.map((e) => e.dur)), 'FX1h 下沉更慢（穿屏时间长）');
  ok(Math.max(...down.map((e) => e.delay)) > 0.9 && TUNING.down.spread > TUNING.up.spread, 'FX1i 下沉拖得更长（起步错开更散）');
  ok(avg(down.map((e) => e.o)) < avg(up.map((e) => e.o)), 'FX1j 下沉更暗');
  ok(avg(up.map((e) => e.size)) < (TUNING.up.size[0] + TUNING.up.size[1]) / 2, 'FX1k 小泡居多（大泡是点缀）');
}
{ let threw = false; try { planSurge('sideways', 1); } catch { threw = true; } ok(threw, 'FX1l 未知方向抛错'); }

// ── FX1m 可见性感知的挂起判定（suspendDecision：2026-12-13，信号与动机见 TUNING.suspend 注释）──
{
  const G = TUNING.suspend.gapMs;
  ok(suspendDecision(G / 2, false) === 'hold' && suspendDecision(G / 2, true) === 'hold', `FX1m 帧间隔正常（${G / 2}ms）时无论挂没挂起都保持现状`);
  ok(suspendDecision(G + 1, false) === 'suspend', `FX1m 帧停超过 ${G}ms 且未挂起 → suspend（合成器已不渲染本页）`);
  ok(suspendDecision(G * 10, false) === 'suspend', 'FX1m 帧停很久也是 suspend（幂等入口，不会翻转成别的）');
  ok(suspendDecision(G + 1, true) === 'hold', 'FX1m 已挂起且帧仍停 → hold（不重复挂、也不恢复）');
  ok(suspendDecision(G / 3, true) === 'resume', `FX1m 已挂起且帧回到 ${G / 3}ms 以内 → resume（等它稳定再恢复，防抖）`);
  ok(suspendDecision(G / 3 + 1, true) === 'hold', 'FX1m 已挂起、帧刚回来但还没稳过恢复线 → hold（恢复最多延迟一两个检查周期）');
  ok(suspendDecision(0, true) === 'resume' && suspendDecision(0, false) === 'hold', 'FX1m 帧零间隔（正常心跳）→ 未挂起保持、挂起的恢复');
  ok(TUNING.suspend.checkMs === 1000 && TUNING.suspend.gapMs === 3000, 'FX1n 检查周期 1 秒、挂起阈值 3 秒（参数表锁定）');
}

// ── FX2 音符映射 ──
{
  const evs = planSurge('up', 11);
  const notes = notesFor(evs, 'up');
  const N = TUNING.note;
  ok(notes.length === Math.min(evs.length, N.maxNotes), `FX2a 音符数不超过上限（${notes.length} ≤ ${N.maxNotes}）`);
  const tiny = [{ delay: 0, size: TUNING.up.size[0] }], big = [{ delay: 0, size: TUNING.up.size[1] }];
  const [nt] = notesFor(tiny, 'up'), [nb] = notesFor(big, 'up');
  const [dt] = notesFor(tiny, 'down'), [db] = notesFor(big, 'down');
  ok(nt.f0 === N.up.hi && nb.f0 === N.up.lo && nt.f0 > nb.f0, 'FX2b 泡越大音越低');
  ok(nt.f1 / nt.f0 > 1.8 && nb.f1 / nb.f0 > 1.8, 'FX2c 上涌的音往上滑');
  ok(dt.f1 < dt.f0 && db.f1 < db.f0, 'FX2d 下沉的音往下滑');
  ok(N.down.hi < N.up.hi && N.down.lo < N.up.lo, 'FX2e 下沉整个音域比上涌低');
  ok(nb.dur > nt.dur && nb.gain > nt.gain, 'FX2f 泡越大拖得越长、越响');
  ok([...notes, nt, nb, dt, db].every((n) => n.gain <= N.gain[1] && inRange(n.dur, N.dur) && n.f0 > 0 && n.f1 > 0 && n.t >= 0),
    'FX2g 增益不超上限、时长在范围内、频率恒正（exponentialRamp 不吃 0 和负数）');
  ok(notes.every((n, i) => i === 0 || n.t >= notes[i - 1].t) && notes[0].t === evs[0].delay, 'FX2h 音符时间与气泡起步时间对齐、单调不减');
  ok(TUNING.master > 0 && TUNING.master < 1, 'FX2i 总音量在 0~1 之间');
  ok(notesFor([], 'up').length === 0, 'FX2j 没有气泡就没有声音');
}

// ── FX3 鱼的状态机（时钟注入，时间全由测试拨）──
const ON = { online: true }, OFF = { online: false }, LOST = { reachable: false };
const mk = () => {
  let t = 1_000_000;
  const m = createFishState({ now: () => t });
  return {
    m, s: m.state,
    at: (ms) => { t += ms; },
    run: (...lists) => lists.flat().map((x) => (x.type === 'surge' ? x.dir : x.type)).join(','),
  };
};
{ const h = mk(); ok(h.run(h.m.poll(ON), h.m.poll(ON)) === '' && h.s.known === true, 'FX3a 首次同步看到在线：只设灯，不涌'); }
{ const h = mk(); ok(h.run(h.m.poll(OFF)) === '' && h.s.known === false, 'FX3b 首次同步看到离线：只设灯，不涌'); }
{ const h = mk(); ok(h.run(h.m.poll(ON), h.m.poll(ON)) === '' && h.s.known === true, 'FX3c 同值不涌'); }
{ const h = mk(); h.m.poll(OFF); ok(h.run(h.m.poll(ON), h.m.poll(ON)) === 'up' && h.s.known === true, 'FX3d 离线 → 在线：涌一次，之后不重复'); }
{ const h = mk(); h.m.poll(ON); ok(h.run(h.m.poll(OFF), h.m.poll(OFF)) === 'down' && h.s.known === false, 'FX3e 在线 → 离线：第一次只记一笔，第二次才沉'); }
{ const h = mk(); h.m.poll(ON); ok(h.run(h.m.poll(OFF), h.m.poll(ON)) === '' && h.s.known === true, 'FX3f WS 短暂重连（一次离线观察后恢复在线）：不算下班'); }
{ const h = mk(); h.m.poll(ON); h.m.poll(OFF); h.at(4000); ok(h.run(h.m.poll(OFF)) === 'down', 'FX3g 离线观察不必紧挨着，中间隔着也算连续'); }
{ const h = mk(); h.m.poll(ON); h.m.poll(OFF); h.m.poll(ON); ok(h.run(h.m.poll(OFF)) === '' && h.s.known === true, 'FX3h 离线观察被一次在线打断就重新数（不会攒够两次误沉）'); }
{
  const h = mk(); h.m.poll(OFF); h.m.poll(ON); h.at(5000);
  ok(h.run(h.m.poll(OFF), h.m.poll(OFF)) === '' && h.s.known === false, 'FX3i 冷却期内翻转（上涌 5 秒后下线）：只更新状态，不再涌');
  h.at(20_000);
  ok(h.run(h.m.poll(ON)) === 'up', 'FX3j 冷却期满后再翻转：照常涌');
}
{ const h = mk(); h.m.poll(OFF); ok(h.run(h.m.poll(LOST), h.m.poll(LOST), h.m.poll(LOST)) === '' && h.s.lost === true && h.s.known === false, 'FX3k 此前离线时失联：不沉（她本来就不在）'); }
{ const h = mk(); h.m.poll(ON); ok(h.run(h.m.poll(LOST), h.m.poll(LOST)) === '' && h.s.lost === false, 'FX3l 失联要连续 3 次失败才认（与顶栏"连接中断"同阈值）');
  ok(h.run(h.m.poll(LOST)) === 'down' && h.s.lost === true && h.s.known === true, 'FX3m 此前在线时失联：沉一次（在外面下线时控制台最后才停，这是唯一可靠的依据）');
  ok(h.run(h.m.poll(LOST), h.m.poll(LOST)) === '', 'FX3n 一直失联不重复沉'); }
{ const h = mk(); h.m.poll(ON); h.m.poll(LOST); h.m.poll(LOST); h.m.poll(ON);
  ok(h.s.lost === false && h.run(h.m.poll(LOST), h.m.poll(LOST)) === '', 'FX3o 失联次数被一次成功打断就重新数');
  ok(h.run(h.m.poll(LOST)) === 'down', 'FX3o\' 打断后要再攒满 3 次才沉'); }
{ const h = mk(); h.m.poll(ON); h.m.poll(LOST); h.m.poll(LOST); h.m.poll(LOST); ok(h.run(h.m.poll(ON)) === 'up' && h.s.lost === false && h.s.known === true, 'FX3p 失联恢复后她还在线：游回来'); }
{ const h = mk(); h.m.poll(ON); h.m.poll(LOST); h.m.poll(LOST); h.m.poll(LOST); ok(h.run(h.m.poll(OFF), h.m.poll(OFF)) === '' && h.s.lost === false && h.s.known === false, 'FX3q 失联恢复后她已离线：已经沉过，不再涌'); }
{ const h = mk(); ok(h.run(h.m.poll(LOST), h.m.poll(LOST), h.m.poll(LOST)) === '' && h.s.lost === true && h.s.known === null, 'FX3r 还没同步过就失联：灯转半暗，不涌'); }
{ const h = mk(); h.m.poll(OFF); h.m.poll(LOST); h.m.poll(LOST); h.m.poll(LOST); ok(h.run(h.m.poll(ON)) === 'up' && h.s.known === true, 'FX3s 失联恢复时直接看到在线：按上线处理'); }
{ const h = mk(); h.m.fill(true); ok(h.s.filling === true && h.run(h.m.poll(ON)) === '' && h.s.filling === true, 'FX3t 注水标志不受轮询影响，首次同步仍只设灯'); }

// ── FX4 控制台里的上下线操作（结论走 confirm）──
{
  const h = mk(); h.m.poll(OFF); h.m.fill(true);
  ok(h.run(h.m.poll(OFF), h.m.poll(OFF)) === '' && h.s.filling === true, 'FX4a 注水期间轮询仍是离线：不涌，继续注水');
  ok(h.run(h.m.poll(ON)) === 'up', 'FX4b 轮询先看到她连上：涌');
  ok(h.run(h.m.confirm('up')) === '' && h.s.known === true && h.s.filling === false, 'FX4c 随后操作的确认到达：同值，不重复涌；注水停');
}
{
  const h = mk(); h.m.poll(OFF); h.m.fill(true);
  ok(h.run(h.m.confirm('up')) === 'up' && h.s.filling === false && h.s.known === true, 'FX4d 确认先到：涌，注水停');
  ok(h.run(h.m.poll(ON)) === '', 'FX4e 之后轮询看到在线：不重复');
}
{ const h = mk(); h.m.poll(OFF); h.m.poll(ON); h.at(1000); ok(h.run(h.m.confirm('up')) === '', 'FX4f 上涌后 1 秒内确认到达：同值，冷却与否都不重复'); }
{ const h = mk(); h.m.poll(OFF); h.m.fill(true); h.m.fill(false); ok(h.s.filling === false && h.s.known === false, 'FX4g 上线没连上：停注水，不涌，状态照旧是离线'); }
{ const h = mk(); h.m.poll(OFF); h.m.fill(true); h.m.confirm('up'); h.m.fill(false); ok(h.s.filling === false && h.s.known === true, 'FX4h 上线完成后迟到的"停注水"不改状态'); }
{
  const h = mk(); h.m.poll(ON);
  ok(h.run(h.m.confirm('down')) === 'down' && h.s.known === false && h.s.goingOffline === true, 'FX4i 控制台里点下线：立刻沉（不等两次观察），上锁');
  ok(h.run(h.m.poll(ON), h.m.poll(ON)) === '' && h.s.known === false && h.s.goingOffline === true, 'FX4j 适配器停干净之前轮询还看到"在线"：不作数');
  ok(h.run(h.m.poll(OFF)) === '' && h.s.goingOffline === false, 'FX4k 轮询看到离线：解锁，不重复沉');
  ok(h.run(h.m.poll(LOST), h.m.poll(LOST), h.m.poll(LOST)) === '' && h.s.lost === true, 'FX4l 随后控制台停了（失联）：不再沉');
}
{ const h = mk(); h.m.poll(ON); h.m.poll(LOST); h.m.poll(LOST); h.m.poll(LOST); ok(h.run(h.m.confirm('down')) === '' && h.s.known === false, 'FX4m 失联时已经沉过，下线结论到达不重复沉，但照常上锁'); }
{
  const h = mk(); h.m.poll(ON); h.m.confirm('down'); h.at(30_000);
  h.m.poll(LOST); h.m.poll(LOST); h.m.poll(LOST);
  ok(h.s.lost === true, 'FX4n 下线后控制台停：灯半暗');
  ok(h.run(h.m.poll(OFF)) === '' && h.s.lost === false && h.s.known === false, 'FX4o 上线时控制台回来、她还离线：解锁、灯回到离线，不涌');
  ok(h.run(h.m.poll(ON)) === 'up', 'FX4p 她连上：涌');
}
{ const h = mk(); h.m.poll(ON); h.m.confirm('down'); h.at(TUNING.lockMs + 1); ok(h.run(h.m.poll(ON)) === 'up' && h.s.known === true && h.s.goingOffline === false, 'FX4q 下线没成功、锁过期后她其实还在线：游回来'); }
{ const h = mk(); h.m.poll(OFF); ok(h.run(h.m.confirm('down')) === '' && h.s.known === false, 'FX4r 本来就离线时点下线：不沉，照常上锁'); }
{ const h = mk(); h.m.poll(OFF); h.m.confirm('down'); h.m.fill(true); ok(h.s.goingOffline === false, 'FX4s 都在上线了：之前那把下线锁作废'); }
{ const h = mk(); h.m.poll(OFF); ok(h.run(h.m.confirm('up'), h.m.confirm('up')) === 'up', 'FX4t 结论与已知相同不涌（重复点也不重复放）'); }
{ let threw = false; try { createFishState().confirm('sideways'); } catch { threw = true; } ok(threw, 'FX4u 未知方向的结论抛错'); }

// ── FX5 冷却里欠下的那一下（下线不再让页面失联后，20 秒内"下线 → 上线"成了常规操作）──
{ const h = mk(); h.m.poll(ON); h.m.confirm('down'); h.at(8000); ok(h.run(h.m.poll(OFF)) === '' && h.s.goingOffline === false, 'FX5a 下线 8 秒后轮询看到离线：解锁，不重复沉');
  ok(h.run(h.m.poll(ON)) === '' && h.s.known === true, 'FX5b 10 秒后她又回来：冷却里轮询只静默翻转');                                   // t=11s
  ok(h.run(h.m.confirm('up')) === 'up', 'FX5c 随后"上线"的结论到达：把冷却里欠下的那一下补上');                                          // t=14s
  ok(h.run(h.m.poll(ON), h.m.confirm('up')) === '', 'FX5d 补过之后同值不涌'); }                                                              // t=17s
{ const h = mk(); h.m.poll(OFF); h.m.poll(ON); h.at(5000); h.m.poll(OFF); h.m.poll(OFF); ok(h.s.known === false && h.run(h.m.poll(OFF), h.m.poll(OFF)) === '', 'FX5e 冷却里静默离线：轮询自己不补（防抖照旧）'); }
{ const h = mk(); h.m.poll(ON); h.m.confirm('down'); h.at(8000); h.m.poll(OFF); h.at(15_000); ok(h.run(h.m.poll(ON)) === 'up', 'FX5f 过了冷却再回来：轮询照常涌'); }   // t=23s > 20s
{ const h = mk(); h.m.poll(ON); h.m.confirm('down'); h.at(8000); h.m.poll(OFF); h.at(3000); h.m.poll(ON);
  ok(h.run(h.m.confirm('down')) === 'down' && h.s.known === false, 'FX5g 回来后马上又点下线：照常送她走'); }

// ── FX6 音频图排布（假 AudioContext：只记录调用，检查真实上下文里会抛错或跑偏的用法）──
{
  const calls = [];
  const param = (name) => ({
    value: 0,
    setValueAtTime: (v, t) => { calls.push([name, 'set', v, t]); },
    linearRampToValueAtTime: (v, t) => { calls.push([name, 'lin', v, t]); },
    exponentialRampToValueAtTime: (v, t) => { calls.push([name, 'exp', v, t]); },
  });
  const node = (kind, ps) => ({ kind, started: 0, connect() {}, start() { this.started++; }, stop() {}, disconnect() {}, ...Object.fromEntries(ps.map((p) => [p, param(kind + '.' + p)])) });
  const nodes = [];
  const mkNode = (kind, ps) => { const n = node(kind, ps); nodes.push(n); return n; };
  const ctx = {
    currentTime: 12.5, sampleRate: 8000,
    createDynamicsCompressor: () => mkNode('comp', ['threshold', 'knee', 'ratio', 'attack', 'release']),
    createGain: () => mkNode('gain', ['gain']),
    createBiquadFilter: () => mkNode('biquad', ['frequency', 'Q']),
    createBufferSource: () => mkNode('source', []),
    createOscillator: () => mkNode('osc', ['frequency']),
    createBuffer: (_c, len) => ({ getChannelData: () => new Float32Array(len) }),
  };
  for (const dir of ['up', 'down']) {
    calls.length = 0; nodes.length = 0;
    const evs = planSurge(dir, 5);
    const dispose = renderAudio(ctx, ctx, dir, evs);
    ok(typeof dispose === 'function', `FX6a ${dir} 返回收尾函数（放完摘主干）`);
    ok(calls.filter(([, kind]) => kind === 'exp').every(([, , v]) => v > 0), `FX6b ${dir} exponentialRamp 的目标值全为正（传 0 会抛 RangeError）`);
    ok(calls.every(([, , , t]) => t >= ctx.currentTime), `FX6c ${dir} 没有排到过去的时间点`);
    ok(nodes.filter((n) => n.kind === 'osc').length === Math.min(evs.length, TUNING.note.maxNotes) && nodes.filter((n) => n.kind === 'osc').every((n) => n.started === 1), `FX6d ${dir} 音符数按上限截断，每颗气泡一个音且只起一次`);
    ok(nodes.filter((n) => n.kind === 'source').length === nodes.filter((n) => n.kind === 'osc').length + 1 && nodes.filter((n) => n.kind === 'source').every((n) => n.started === 1), `FX6e ${dir} 噪声源 = 一个底噪 + 每颗气泡一撮起音，都起了且只起一次`);
    ok(nodes.filter((n) => n.kind === 'comp').length === 1 && nodes.some((n) => n.kind === 'comp' && n.ratio.value >= 4), `FX6f ${dir} 有且只有一个压限器`);
  }
  let threw = false; try { renderAudio(ctx, ctx, 'sideways', []); } catch { threw = true; } ok(threw, 'FX6g 未知方向抛错');
}

// ── FX7 她刚在群里发言（UI 第 4 项 ①，2027-01-01）：嘴边小泡的规划 + 从总览流水里认"新的一条" ──
{
  const B = TUNING.speech.bubbles;
  ok(planSpeech(1, { lines: 1 }).length === 2 && planSpeech(1, { lines: 0 }).length === 2 && planSpeech(1).length === 2, 'FX7a 一段发言出 2 颗泡（不传段数也算一段）');
  ok(planSpeech(1, { lines: 2 }).length === 3 && planSpeech(1, { lines: 5 }).length === 3, 'FX7b 两段起出 3 颗泡');
  ok(planSpeech(1, { lines: 1, reduced: true }).length === 1 && planSpeech(1, { lines: 2, reduced: true }).length === 2, 'FX7c 系统"减少动态效果"时泡数减半（向上取整）');
  ok(JSON.stringify(planSpeech(9, { lines: 2 })) === JSON.stringify(planSpeech(9, { lines: 2 })) && JSON.stringify(planSpeech(9)) !== JSON.stringify(planSpeech(10)), 'FX7d 同一颗种子排出同一串泡，换种子就不同');
  for (const lines of [1, 2]) {
    const evs = planSpeech(3, { lines });
    ok(evs.every((e) => inRange(e.dx, [-B.drift, 0]) && e.dx < 0 && inRange(e.dy, [-B.rise[1], -B.rise[0]]) && inRange(e.size, B.size) && inRange(e.dur, B.dur) && inRange(e.delay, [0, B.spread]) && inRange(e.o, B.opacity)),
      `FX7e ${lines} 段：每颗泡往左上飘（dx<0、dy<0），尺寸 / 寿命 / 起步 / 不透明度都在参数表范围内`);
    ok(evs.every((e, i) => i === 0 || e.delay >= evs[i - 1].delay), `FX7f ${lines} 段：按起步时间排好序`);
  }
  // 大泡窜得快（与涌泉一致）：同一颗种子里 size 最大的那颗 dur 不大于 size 最小的那颗
  const one = planSpeech(5, { lines: 3 });
  const bySize = [...one].sort((a, b) => a.size - b.size);
  ok(bySize[bySize.length - 1].dur <= bySize[0].dur, 'FX7g 泡越大窜得越快（寿命更短，同涌泉）');

  // 辨认器：时钟注入，所有时间由测试拨
  const T0 = 1_700_000_000_000;
  let t = T0;
  const tr = createSpeechTracker({ now: () => t, freshMs: 60_000 });
  const row = (ts, over = {}) => ({ ts: new Date(ts).toISOString(), chat: { kind: 'group' }, result: 'sent', lines: 1, msgs: 2, modelMs: 900, undelivered: false, ...over });
  const base = T0 - 5000, r1 = T0 + 4000, r2 = r1 + 3000;
  ok(JSON.stringify(tr.observe([row(base)])) === '[]' && tr.state.synced === true && tr.state.lastTs === base && tr.state.played === 0, 'FX7h 首次观察只记基线、不放（页面刚打开不算事件）');
  ok(JSON.stringify(tr.observe([row(base)])) === '[]', 'FX7i 同一条再看一次：不重复');
  t = r1;
  ok(JSON.stringify(tr.observe([row(base), row(r1)])) === JSON.stringify([{ type: 'speak', ts: new Date(r1).toISOString(), lines: 1 }]) && tr.state.played === 1, 'FX7j 新出现一条"群里 · 已回"：放一次（带段数）');
  t = r2;
  const ignored = [row(r2, { chat: { kind: 'private' } }), row(r2, { result: 'silent' }), row(r2, { result: 'timeout' }), row(r2, { result: 'error' }), row(r2, { result: 'skipped' }),
    row(r2, { undelivered: true }), row(r2, { lines: 0 }), row(r2, { ts: 'not-a-date' }), row(r2, { chat: { kind: 'other' } }), null, 42];
  ok(JSON.stringify(tr.observe(ignored)) === '[]' && tr.state.lastTs === r1, 'FX7k 私聊 / 沉默 / 超时 / 错误 / 拦截 / 未送达 / 零段 / 时间非法 / 其它种类 / 非对象：都不认，基线不动');
  ok(JSON.stringify(tr.observe([row(r1), row(r2, { lines: 3 })])) === JSON.stringify([{ type: 'speak', ts: new Date(r2).toISOString(), lines: 3 }]), 'FX7l 三段的发言带 lines: 3');
  ok(JSON.stringify(tr.observe([row(r2, { lines: null })])) === '[]', 'FX7m 比基线旧的行（乱序到的）不放');
  t = r2 + 120_000; // 两分钟后才切回页面：这段时间里她说的话已经超过 freshMs（60s）
  const stale = t - 70_000;
  ok(JSON.stringify(tr.observe([row(r2), row(stale, { lines: 2 })])) === '[]' && tr.state.skipped === 1 && tr.state.lastTs === stale, 'FX7n 切回来时积压的旧发言（超过 freshMs）不补放，但基线照常推进');
  ok(JSON.stringify(tr.observe([row(stale, { lines: 2 })])) === '[]' && tr.state.skipped === 1, 'FX7o 推进过的旧发言以后也不会补放');
  t += 10_000;
  const a = t - 20_000, b = t - 10_000, c = t - 1000;
  const many = tr.observe([row(c), row(a), row(b)]);
  ok(many.length === 3 && many.map((e) => e.ts).join() === [a, b, c].map((x) => new Date(x).toISOString()).join(), 'FX7p 一次轮询里来了几条新的：按时间顺序各放一次');
  ok(JSON.stringify(tr.observe([])) === '[]' && JSON.stringify(tr.observe(undefined)) === '[]' && JSON.stringify(tr.observe('x')) === '[]', 'FX7q 空数组 / undefined / 非数组：安全返回空');
  ok(tr.state.played === 5, 'FX7r played 计数累计：1（FX7j）+ 1（FX7l）+ 3（FX7p）= 5', String(tr.state.played));

  // 参数表与接线
  ok(TUNING.speech.wagMs === 2600 && TUNING.speech.wagDur === 0.3 && TUNING.speech.freshMs === 90_000, 'FX7s 摆尾 2.6s、尾鳍周期 0.3s、新鲜窗 90s（参数表锁定）');
  const css = readFileSync(join(__dirname, 'style.css'), 'utf8');
  ok(css.includes('body.fish-talking .tank .fish-lane .fin{animation-duration:.3s}'), 'FX7t 样式：fish-talking 时尾鳍周期 0.3s（与参数表 wagDur 一致）');
  ok(css.includes('.tank .speech i{') && css.includes('@keyframes speak-bubble'), 'FX7u 样式：嘴边小泡的容器样式与关键帧在位');
  const reducedBlock = css.slice(css.indexOf('@media (prefers-reduced-motion:reduce)'));
  ok(reducedBlock.includes('.tank .speech i'), 'FX7v 样式：减少动态效果时小泡动画一并关掉');
  const html = readFileSync(join(__dirname, 'index.html'), 'utf8');
  ok(html.includes('<div class="speech"></div>') && html.includes('id="navReviewBadge"'), 'FX7w 页面：.speech 空容器与「审阅」角标元素在位');
  const app = readFileSync(join(__dirname, 'app.js'), 'utf8');
  ok(app.includes("fx()?.speech(d.wake?.recent ?? [])"), 'FX7x app.js：总览轮询把最近流水喂给 fx.js（不加新接口）');
  ok(app.includes("pollEvery('review-badge', REVIEW_BADGE_MS,") && app.includes('renderReviewBadge(reviewCounts(md, vd, rd))') && app.includes("if (curPage() !== 'review') await fetchReviewBadge();"), 'FX7y app.js：角标首轮即拉、2 分钟一轮，审阅页加载后顺手重画，审阅页上轮询不跑');
  const badgeBlock = app.slice(app.indexOf("pollEvery('review-badge'"), app.indexOf("pollEvery('overview'"));
  ok(!badgeBlock.includes('loadReview('), 'FX7z app.js：角标轮询不碰审阅页的卡片与勾选');
}

console.log(`\n${fail ? '✗' : '✓'} test-fx：${pass} 过 / ${fail} 挂`);
process.exit(fail ? 1 : 0);
