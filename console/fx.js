// 鱼缸控制台 · 鱼上下线的背景动画与合成音效（fx.js，2026-12-05）
// 「她回来了 / 她下班了」是鱼缸里看得见、听得着的事：
//   上线完成 → 气泡从缸底涌上来 + 水泡声，小鱼从右边游进来，粉灯亮起
//   下线     → 气泡往下沉 + 低沉的退水声，鱼接着往左游出画面（她本来就是这个方向），粉灯熄到只剩余光、水体略暗
//   上线进行中（几秒到一两分钟）→ 背景缓缓冒小气泡，像在往缸里注水
// 分三层：纯逻辑（涌泉规划 / 音符映射 / 鱼的状态机——不碰 DOM，Node 里可单测，见 test-fx.mjs）
//        + 画面（往 .tank 里铺气泡、放鱼、切 body 上的鱼状态 class）
//        + 声音（Web Audio 现场合成，不加载任何音频文件——CSP 不用动）。
// app.js 只管喂状态：FX.poll（健康检查的结果）/ FX.fill（上线进行中）/ FX.confirm（控制台内操作的结论）。
// 普通脚本（非模块）：浏览器里挂全局 FX；被 Node require 时只导出纯逻辑那一半。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FX = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ── 参数表：画面与声音的手感都在这里调 ──
  const TUNING = {
    cooldownMs: 20_000, // 一次涌泉之后这段时间里，轮询看到的状态翻转只更新状态、不再涌（防抖）
    offlineNeed: 2,     // 连续几次看到离线才算真下线（轮询 3 秒一次 ≈ 6 秒：WS 短暂重连不算下班）
    lostNeed: 3,        // 健康检查连续失败几次算控制台失联（与顶栏"连接中断"同阈值）
    lockMs: 120_000,    // 下线发起后这段时间里，轮询看到的"在线"不作数（适配器还没停干净）
    fishEnterMs: 2200,   // 巡游周期里鱼刚要露头的那一刻：上涌时从这里接着游
    fishLeave: { pxPerMs: 0.45, minMs: 1100, maxMs: 3000, off: 80 }, // 下班游走：按到左边的距离定时长，游出画面外 80px 为止
    // 涌泉：count 颗气泡，尺寸 / 穿屏秒数 / 起步错开 / 不透明度各一个范围
    up: { count: 46, size: [8, 30], dur: [1.3, 2.6], spread: 0.9, opacity: [0.6, 0.95] },
    down: { count: 34, size: [7, 22], dur: [1.8, 3.2], spread: 1.3, opacity: [0.3, 0.6] },
    note: { // 一颗气泡一个音：泡越大音越低、拖得越长；上涌上滑、下沉下滑
      maxNotes: 28, wave: 'sine', q: 9, attack: 0.012, splash: 3,
      gain: [0.2, 0.42], dur: [0.09, 0.2],
      up: { hi: 780, lo: 320, slide: 1.9 }, down: { hi: 460, lo: 200, slide: 0.5 },
    },
    bed: { up: [500, 1400], down: [1100, 260], gain: 0.5, dur: 2.6, q: 0.8 }, // 水流底噪：带通噪声扫频
    master: 0.4,         // 离线渲染实测：0.22 时峰值只有 0.23（太轻），0.4 时约 0.42，离削顶还远
    // 可见性感知（2026-12-13）：面板收起 / 最小化时 Chromium 会停 rAF 却不停 CSS 动画——鱼与灯继续全速
    // 合成，GPU 进程白烧（实测 48~57%，峰值 92%）；visibilitychange 也不派发 hidden（实测页面全程自以为
    // visible）。所以拿 rAF 当信号：帧回调停超过 gapMs 判定"合成器已不渲染本页"→ 挂起（动画定格，归零）；
    // 帧回来且距上一帧回到 gapMs/3 以内 → 恢复。每 checkMs 查一次。看得见的时候一帧不降；
    // 挂起期间涌泉只出声不铺画面（听得见、看不见），恢复不补放
    suspend: { gapMs: 3000, checkMs: 1000 },
  };

  // ── 纯逻辑（以下到 renderAudio 结束都不碰 DOM / AudioContext 实例）──
  // 挂起判定（可见性感知）：距上一帧超过 gapMs → suspend（合成器已经不渲染本页，看不见了）；
  // 已挂起且距上一帧回到 gapMs/3 以内 → resume（等它稳定，避免刚恢复的第一帧就来回抖）；
  // 其余 → hold。判定只依赖"帧回调的间隔"这一个信号——visibilitychange 在内嵌面板上不可靠（实测）
  function suspendDecision(msSinceFrame, suspended, { gapMs } = TUNING.suspend) {
    if (msSinceFrame > gapMs) return suspended ? 'hold' : 'suspend';
    if (suspended && msSinceFrame <= gapMs / 3) return 'resume';
    return 'hold';
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const lerp = (a, b, k) => a + (b - a) * k;

  // 涌泉规划：同一颗种子每次排出同一串气泡（测试可复现）；小泡居多，大泡穿屏更快
  function planSurge(dir, seed = 1, { reduced = false } = {}) {
    const P = TUNING[dir];
    if (!P) throw new Error('未知方向：' + dir);
    const rnd = mulberry32(seed);
    const n = reduced ? Math.ceil(P.count / 2) : P.count; // 系统开了"减少动态效果"就减半
    const out = [];
    for (let i = 0; i < n; i++) {
      const big = Math.pow(rnd(), 1.7); // 0 小泡 → 1 大泡
      out.push({
        x: +(3 + rnd() * 94).toFixed(2),                                              // 起点横向位置（%）
        size: +lerp(P.size[0], P.size[1], big).toFixed(2),                            // px
        delay: +(rnd() * P.spread).toFixed(3),                                        // 起步错开（秒）
        dur: +(P.dur[1] - (P.dur[1] - P.dur[0]) * big * 0.75 - rnd() * 0.15).toFixed(3), // 穿屏（秒）
        o: +lerp(P.opacity[0], P.opacity[1], rnd()).toFixed(3),                       // 不透明度
      });
    }
    return out.sort((a, b) => a.delay - b.delay);
  }

  // 音符映射：取前 maxNotes 颗气泡，泡越大音越低、越长、越响（上限在参数表里）
  function notesFor(events, dir) {
    const P = TUNING[dir], N = TUNING.note, R = TUNING.note[dir];
    if (!P || !R) throw new Error('未知方向：' + dir);
    const span = P.size[1] - P.size[0];
    return events.slice(0, N.maxNotes).map((ev) => {
      const k = span > 0 ? Math.min(1, Math.max(0, (ev.size - P.size[0]) / span)) : 0;
      const f0 = lerp(R.hi, R.lo, k);
      return {
        t: ev.delay,
        f0,
        f1: f0 * R.slide,
        dur: lerp(N.dur[0], N.dur[1], k),
        gain: lerp(N.gain[0], N.gain[1], k),
      };
    });
  }

  // 鱼的状态机。known ∈ null（还没同步过）/ true / false；输出"要放的动作"（目前只有涌泉），灯与巡游由状态派生。
  //  · 首次同步只设灯不涌（页面刚打开不算事件）      · 上线翻转立刻涌，下线要连续 offlineNeed 次观察才算
  //  · 失联（控制台连不上）：此前在线就沉一次并记一笔 sank——这是"在控制台外面下线"唯一可靠的依据，
  //    代价是控制台自己崩溃也会沉一次（灯用半暗表示拿不准）；恢复后她还在线就游回来，已离线 / 随后到的
  //    下线结论都不再沉
  //  · confirm 是控制台内操作的结论：不受冷却与"两次观察"约束，同值不涌（轮询抢先看到也不重复）；
  //    但轮询若是在冷却里静默翻转的（没放），这次结论把欠下的那一下补上
  //  · 下线发起后加锁：适配器停干净之前轮询还会看到"在线"，那不作数
  function createFishState({ now = Date.now, cooldownMs = TUNING.cooldownMs, offlineNeed = TUNING.offlineNeed, lostNeed = TUNING.lostNeed, lockMs = TUNING.lockMs } = {}) {
    const s = { known: null, lost: false, sank: false, owed: null, filling: false, goingOffline: false, lockUntil: 0, offStreak: 0, failStreak: 0, lastFxAt: -Infinity };
    const surge = (dir) => [{ type: 'surge', dir }];
    return {
      state: s,
      poll({ online, reachable = true } = {}) {
        const ev = [];
        if (!reachable) {
          s.failStreak++;
          if (s.failStreak < lostNeed || s.lost) return ev;
          s.lost = true;
          if (s.known === true) { s.sank = true; s.owed = null; s.lastFxAt = now(); return surge('down'); }
          return ev;
        }
        s.failStreak = 0;
        const wasLost = s.lost, sank = s.sank;
        s.lost = false;
        s.sank = false;
        if (s.goingOffline) {
          if (online !== false && now() < s.lockUntil) return ev;
          s.goingOffline = false;
        }
        if (s.known === null) { s.known = Boolean(online); return ev; }
        if (wasLost && online === false && s.known === true) { s.known = false; s.offStreak = 0; return ev; } // 失联时已经沉过
        if (online === s.known) {
          s.offStreak = 0;
          if (wasLost && online === true) { s.owed = null; s.lastFxAt = now(); return surge('up'); }
          return ev;
        }
        if (online === false && ++s.offStreak < offlineNeed) return ev;
        s.offStreak = 0;
        s.known = Boolean(online);
        if (now() - s.lastFxAt < cooldownMs) { s.owed = online ? 'up' : 'down'; return ev; } // 冷却期内翻转：记一笔欠账
        s.owed = null;
        s.lastFxAt = now();
        return surge(online ? 'up' : 'down');
      },
      fill(on) {
        s.filling = Boolean(on);
        if (on) s.goingOffline = false; // 都在上线了，之前那把下线锁作废
      },
      confirm(dir) {
        s.offStreak = 0;
        s.filling = false;
        if (dir === 'up') {
          s.goingOffline = false;
          // 同值不涌（轮询已抢先放过）——除非那次翻转落在冷却里、其实没放：这次结论把它补上
          if (s.known === true && s.owed !== 'up') return [];
          s.known = true;
          s.owed = null;
          s.lastFxAt = now();
          return surge('up');
        }
        if (dir !== 'down') throw new Error('未知方向：' + dir);
        s.goingOffline = true;
        s.lockUntil = now() + lockMs;
        if (s.sank) { s.sank = false; s.owed = null; s.known = false; return []; } // 失联时已经沉过：这个结论只是把状态落实
        if (s.known === false && s.owed !== 'down') return [];
        s.known = false;
        s.owed = null;
        s.lastFxAt = now();
        return surge('down');
      },
    };
  }

  const noiseCache = new WeakMap(); // AudioContext → 2 秒白噪声
  function noiseBuffer(ctx) {
    let buf = noiseCache.get(ctx);
    if (!buf) {
      buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      noiseCache.set(ctx, buf);
    }
    return buf;
  }

  // 把一次涌泉排进音频图：画面与声音吃的是同一份气泡列表。OfflineAudioContext 也能喂（离线渲染做检查用）
  function renderAudio(ctx, dest, dir, events) {
    const P = TUNING[dir], N = TUNING.note, B = TUNING.bed;
    if (!P) throw new Error('未知方向：' + dir);
    const t0 = ctx.currentTime + 0.03;
    const comp = ctx.createDynamicsCompressor(); // 压限器：泡再密也不刺耳
    comp.threshold.value = -20; comp.knee.value = 24; comp.ratio.value = 6;
    comp.attack.value = 0.004; comp.release.value = 0.22;
    const master = ctx.createGain();
    master.gain.value = TUNING.master;
    master.connect(comp); comp.connect(dest);

    // 水流底噪：白噪声过带通，上涌往上扫（哗——）、下沉往下扫（咕噜——）
    const bed = ctx.createBufferSource(); bed.buffer = noiseBuffer(ctx); bed.loop = true;
    const bpf = ctx.createBiquadFilter(); bpf.type = 'bandpass'; bpf.Q.value = B.q;
    bpf.frequency.setValueAtTime(B[dir][0], t0);
    bpf.frequency.exponentialRampToValueAtTime(B[dir][1], t0 + B.dur);
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0, t0);
    bg.gain.linearRampToValueAtTime(B.gain, t0 + 0.35);
    bg.gain.setValueAtTime(B.gain, t0 + B.dur - 0.9);
    bg.gain.linearRampToValueAtTime(0, t0 + B.dur);
    bed.connect(bpf); bpf.connect(bg); bg.connect(master);
    bed.start(t0); bed.stop(t0 + B.dur + 0.05);

    // 水泡：正弦滑音（上滑 = 冒上来，下滑 = 沉下去）过带通；起音那一小撮噪声走同一个带通，只剩共振
    for (const n of notesFor(events, dir)) {
      const t = t0 + n.t, end = t + n.dur;
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = N.q;
      bp.frequency.setValueAtTime(n.f0, t);
      bp.frequency.exponentialRampToValueAtTime(n.f1, end);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(n.gain, t + N.attack);
      g.gain.exponentialRampToValueAtTime(0.0001, end);
      bp.connect(g); g.connect(master);
      const o = ctx.createOscillator(); o.type = N.wave;
      o.frequency.setValueAtTime(n.f0, t);
      o.frequency.exponentialRampToValueAtTime(n.f1, end);
      o.connect(bp); o.start(t); o.stop(end + 0.03);
      const drop = ctx.createBufferSource(); drop.buffer = noiseBuffer(ctx);
      const dg = ctx.createGain();
      dg.gain.setValueAtTime(N.splash, t);
      dg.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
      drop.connect(dg); dg.connect(bp);
      drop.start(t, Math.random() * 1.5); drop.stop(t + 0.04);
    }
    const until = t0 + B.dur; // 声音结束的音频时钟时刻
    // 放完把主干从输出上摘掉（源节点停了以后整团节点都能回收）
    return () => setTimeout(() => { try { master.disconnect(); comp.disconnect(); } catch { /* 已断开 */ } },
      Math.max(0, until - ctx.currentTime) * 1000 + 300);
  }

  // ── 浏览器侧：画面 + 出声 ──
  const LAMP_CLASSES = ['fish-on', 'fish-off', 'fish-unknown', 'fish-filling'];
  const MUTE_KEY = 'fish.sfx.muted';
  const inBrowser = typeof document !== 'undefined' && typeof document.querySelector === 'function';
  const reduceMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const machine = createFishState();
  let actx = null;
  let muted = false;
  let burstTimer = null;
  let lampCls = '';
  let leaving = null; // 正在往左游走的那段动画（她下班；没在游就是 null）
  let suspended = false; // 可见性感知：合成器已不渲染本页，动画全部定格（上面 suspendDecision 的判定结果落到这里）

  function readMuted() {
    try { return globalThis.localStorage?.getItem(MUTE_KEY) === '1'; } catch { return false; }
  }
  function writeMuted(v) {
    try { globalThis.localStorage?.setItem(MUTE_KEY, v ? '1' : '0'); } catch { /* 存不了就只对本次有效 */ }
  }

  // 灯 / 巡游 / 注水 / 压暗全靠 body 上的鱼状态 class，状态没变就不碰 DOM
  function applyLamp(s) {
    if (!inBrowser) return;
    const cls = [s.lost ? 'fish-unknown' : s.known === true ? 'fish-on' : s.known === false ? 'fish-off' : '', s.filling ? 'fish-filling' : '']
      .filter(Boolean).join(' ');
    if (cls === lampCls) return;
    lampCls = cls;
    const b = document.body.classList;
    b.remove(...LAMP_CLASSES);
    if (cls) b.add(...cls.split(' '));
  }

  // 往常驻的空容器里铺一次性的气泡；放完自动清空。挂起时不铺（看不见就不铺，涌泉只出声——听 play）
  function burst(dir) {
    if (suspended) return [];
    const host = inBrowser && document.querySelector('.tank .surge');
    if (!host) return [];
    const evs = planSurge(dir, (Math.random() * 0xffffffff) >>> 0, { reduced: reduceMotion() });
    host.className = 'surge ' + dir;
    host.replaceChildren(...evs.map((e) => {
      const i = document.createElement('i');
      i.style.cssText = `--x:${e.x}%;--s:${e.size}px;--d:${e.dur}s;--dl:${e.delay}s;--o:${e.o}`;
      return i;
    }));
    clearTimeout(burstTimer);
    const P = TUNING[dir];
    burstTimer = setTimeout(() => { host.replaceChildren(); host.className = 'surge'; }, (P.spread + P.dur[1]) * 1000 + 300);
    return evs;
  }

  // 鱼游进来：巡游周期里有 2 秒多她还在画面右边之外——上涌时直接从"刚要露头"的那一刻接着游，跟气泡一起出现。
  // 她要是在下班游走的半道上被叫回来，先把那段游走撤掉
  function relaunchFish() {
    const lane = inBrowser && document.querySelector('.tank .fish-lane');
    if (leaving) {
      const a = leaving;
      leaving = null;
      a.onfinish = null;
      a.cancel();
      document.body.classList.remove('fish-leaving');
    }
    const swim = lane && lane.getAnimations().find((a) => a.animationName === 'fish-x');
    if (swim) swim.currentTime = TUNING.fishEnterMs;
  }

  // 鱼下班：接着往左游出画面——头本来就是这么朝的。起步接得上巡游的速度，然后越来越快，钻出左边的缸壁。
  // 只有她此刻在画面里才放；正好藏在画面外的那半个多周期里没什么可看的，CSS 直接把她藏起来（透明度切到 0）
  function leaveFish() {
    const lane = inBrowser && document.querySelector('.tank .fish-lane');
    const swim = lane && lane.getAnimations().find((a) => a.animationName === 'fish-x');
    if (!swim || reduceMotion()) return;
    const P = TUNING.fishLeave;
    const cs = getComputedStyle(lane);
    const here = cs.opacity === '0' ? NaN : new DOMMatrixReadOnly(cs.transform === 'none' ? undefined : cs.transform).m41;
    if (!(here >= -P.off && here <= innerWidth - 40)) return;
    swim.pause();
    document.body.classList.add('fish-leaving'); // 这一两秒她还在画面里，先别藏
    const duration = Math.min(P.maxMs, Math.max(P.minMs, (here + P.off) / P.pxPerMs));
    const anim = lane.animate([
      { transform: `translate3d(${here}px,0,0)` },
      { transform: `translate3d(${-P.off}px,0,0)` },
    ], { duration, easing: 'cubic-bezier(.5,.05,.75,.55)', fill: 'forwards' });
    leaving = anim;
    anim.onfinish = () => { // 放完：先把她藏起来，再撤掉这段位移（撤了她会瞬移回原位，藏好了就看不见）
      document.body.classList.remove('fish-leaving');
      anim.cancel();
      leaving = null;
    };
  }

  // 浏览器只认用户手势：没有手势时 AudioContext 是 suspended，resume 也没用——那就只播画面，不出声，不报错
  function ensureAudio() {
    try {
      if (!actx && typeof AudioContext !== 'undefined') actx = new AudioContext();
      if (actx && actx.state === 'suspended') actx.resume().catch(() => {});
    } catch { actx = null; }
    return actx;
  }
  function playSound(dir, events, force) {
    if (muted && !force) return;
    const ctx = ensureAudio();
    if (!ctx || ctx.state !== 'running') return;
    try { renderAudio(ctx, ctx.destination, dir, events)(); } catch { /* 出不了声不该影响画面 */ }
  }

  // 一次涌泉：气泡 + 鱼 + 声（预览不碰鱼，且不管静音）。挂起时只出声：看不见就不铺画面、不动鱼，
  // 音符映射照走（声音不缺席——面板收起时她上下线仍听得见）
  function play(dir, { fish = true, preview = false } = {}) {
    const evs = suspended
      ? planSurge(dir, (Math.random() * 0xffffffff) >>> 0, { reduced: reduceMotion() })
      : burst(dir);
    if (!suspended && fish && inBrowser) { if (dir === 'up') relaunchFish(); else leaveFish(); }
    if (inBrowser) playSound(dir, evs, preview);
  }

  // 三个入口都返回这次放了什么动作（app.js 不用，排障和验证时看得到）
  function poll(obs) { const evs = machine.poll(obs); applyLamp(machine.state); evs.forEach((e) => play(e.dir)); return evs; }
  function fill(on) { machine.fill(on); applyLamp(machine.state); }
  function confirm(dir) { const evs = machine.confirm(dir); applyLamp(machine.state); evs.forEach((e) => play(e.dir)); return evs; }
  // 手动放一次（排障 / 试听）：不走状态机、不改灯
  function surge(dir, opts) {
    if (dir !== 'up' && dir !== 'down') throw new Error('未知方向：' + dir);
    play(dir, opts);
  }

  // ── 可见性感知的挂起与恢复（判定逻辑见 suspendDecision；为什么用 rAF 当信号，见 TUNING.suspend 注释）──
  // 挂起 = 给 .tank 挂 fx-suspended，样式把里面所有动画 play-state 定格：鱼停在原地、灯的呼吸停在那一下、
  // 注水小气泡定格——合成器不再出帧，GPU 归零；恢复 = 摘掉 class，一切从定格处继续，无跳变。
  // 涌泉是即时演出，挂起期间只出声不铺画面（见 play）；下班游走若恰在半道，WAAPI 动画显式暂停、恢复接着走
  function suspendFx() {
    if (suspended || !inBrowser) return;
    suspended = true;
    leaving?.pause();
    document.querySelector('.tank')?.classList.add('fx-suspended');
  }
  function resumeFx() {
    if (!suspended || !inBrowser) return;
    suspended = false;
    document.querySelector('.tank')?.classList.remove('fx-suspended');
    leaving?.play();
    applyLamp(machine.state); // 定格期间灯的状态可能变过——重打一次（class 没变就不碰 DOM）
  }
  let lastFrame = null;
  function frameHeartbeat(now) { lastFrame = now; requestAnimationFrame(frameHeartbeat); }
  if (inBrowser) {
    requestAnimationFrame(frameHeartbeat); // 不可见时浏览器自动停它——停多久，挂起就持续多久，恢复即解
    setInterval(() => {
      if (lastFrame == null) return;
      const d = suspendDecision(performance.now() - lastFrame, suspended);
      if (d === 'suspend') suspendFx();
      else if (d === 'resume') resumeFx();
    }, TUNING.suspend.checkMs);
  }

  // 顶栏静音按钮 + 顺手解锁音频（页面里任何一次点击 / 按键都算手势）
  function initUi() {
    const btn = document.getElementById('sfxToggle');
    if (!btn) return;
    muted = readMuted();
    const paint = () => {
      btn.setAttribute('aria-pressed', String(!muted));
      btn.classList.toggle('off', muted);
      const b = btn.querySelector('b');
      if (b) b.textContent = muted ? '关' : '开';
      btn.title = `音效：${muted ? '关' : '开'}（单击切换 · 双击试听）`;
    };
    let clickTimer = null;
    btn.addEventListener('click', (e) => {
      ensureAudio();
      if (e.detail >= 2) { // 双击 = 试听：撤掉第一次点击排下的切换
        clearTimeout(clickTimer); clickTimer = null;
        play('up', { fish: false, preview: true });
        return;
      }
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = null;
        muted = !muted;
        writeMuted(muted);
        paint();
        if (typeof globalThis.toast === 'function') globalThis.toast(muted ? '音效已关' : '音效已开');
      }, 240);
    });
    document.addEventListener('pointerdown', () => { ensureAudio(); }, { passive: true });
    document.addEventListener('keydown', () => { ensureAudio(); });
    paint();
  }
  if (inBrowser) initUi(); // 脚本在 body 末尾加载，按钮已经在了

  return {
    TUNING, planSurge, notesFor, createFishState, renderAudio, suspendDecision, // 纯逻辑：Node 单测 + 离线渲染检查
    poll, fill, confirm, surge,                                 // app.js 与排障用
    state: () => ({ ...machine.state, muted, reduced: inBrowser ? reduceMotion() : false, audio: actx ? actx.state : 'none', suspended }),
  };
});
