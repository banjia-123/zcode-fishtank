// 鱼缸控制台 · 前端（G3 骨架）：原生 DOM + 单轮询器 + hash 路由 + 三态渲染
// 原则（方案 v2 §6/§10）：数据旧 > 数据空——断线/降级保留上次快照；"尚未启用"不是错误
'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMs = (n) => n == null ? '—' : (n >= 1000 ? (n / 1000).toFixed(1) + 's' : n + 'ms');
const fmtTime = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toTimeString().slice(0, 8); };
const fmtNum = (n) => n == null ? '—' : (n >= 10000 ? (n / 1000).toFixed(1) + 'K' : String(n));
const hhmm = (h) => String(h).padStart(2, '0') + ':00';

// 鱼上下线的背景动效与音效在 fx.js（先于本文件加载）。拿不到就静默降级为没有动效——例如控制台还没重启、
// 静态白名单里暂时没有 /fx.js 的时候，页面其余功能照常
const fx = () => window.FX;

// ── API 封装：AbortController 超时（默认 8s；长任务用 timeoutMs 覆盖，如上线全家桶 150s）──
async function api(path, opts = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 8000);
  try {
    const r = await fetch(path, {
      signal: ac.signal,
      method: opts.method || 'GET',
      headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), 'X-Fish-Console': '1' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.message || ('HTTP ' + r.status));
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('前端等待超时——后端脚本仍在后台执行，稍等片刻看顶栏状态即可');
    throw e;
  } finally { clearTimeout(timer); }
}

// ── 单轮询器：一个 setInterval，内部按 nextDue 调度（方案 v2 §10）──
const pollTasks = new Map(); // key -> { ms, fn, nextDue, running, fails }
setInterval(() => {
  if (document.hidden) return; // 后台标签暂停轮询
  const now = Date.now();
  for (const [key, t] of pollTasks) {
    if (now < t.nextDue || t.running) continue;
    t.nextDue = now + t.ms;
    t.running = true;
    t.fn().then(() => { t.fails = 0; })
      .catch(() => { t.fails = (t.fails ?? 0) + 1; })
      .finally(() => {
        t.running = false;
        $('#refreshHint').textContent = t.fails >= 3 ? '连接中断' : `${Math.round(t.ms / 1000)}s 轮询`;
      });
  }
}, 1000);
function pollEvery(key, ms, fn) {
  pollTasks.set(key, { ms, fn, nextDue: 0, running: false, fails: 0 });
}

// ── hash 路由 ──
const PAGES = ['overview', 'wakes', 'review', 'memory', 'automations', 'config', 'send', 'chattest', 'emoji', 'ops'];
function route() {
  const h = (location.hash || '#/overview').replace(/^#\//, '');
  const page = PAGES.includes(h) ? h : 'overview';
  for (const p of PAGES) {
    $('#page-' + p).classList.toggle('hidden', p !== page);
    document.querySelector(`.nav-item[data-page="${p}"]`)?.classList.toggle('active', p === page);
  }
  // 工作日志：进入页面立即渲染一轮 + 挂轮询（仅今天 10s），离开摘除
  if (page === 'wakes') { renderWakes().catch(() => {}); startWakesPolling(); }
  else pollTasks.delete('wakes');
  // 审阅 / 记忆与行话 / 配置：进页加载一轮（手动刷新型，不轮询）
  if (page === 'review') loadReview().catch(() => {});
  if (page === 'memory') loadMemoryPage().catch(() => {});
  if (page === 'config') { loadConfig().catch(() => {}); loadPersona().catch(() => {}); }
  if (page === 'send') loadSend().catch(() => {});
  if (page === 'chattest') loadChatTest().catch(() => {});
  if (page === 'emoji') loadEmoji().catch(() => {});
  if (page === 'ops') { loadOps().catch(() => {}); loadBackupStatus().catch(() => {}); }
  if (page === 'automations') { loadAutomations().catch(() => {}); loadDiary().catch(() => {}); }
}
window.addEventListener('hashchange', route);
document.querySelectorAll('.nav-item').forEach((n) => n.addEventListener('click', () => { location.hash = '#/' + n.dataset.page; }));

// ── toast ──
let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
}

// ── 顶栏胶囊（/api/health，3s）──
const lastGood = {}; // key -> 快照（断线保留）
function setPill(id, cls, html) {
  const p = $(id);
  p.className = 'pill ' + cls;
  p.innerHTML = '<i class="dot"></i>' + html;
}
// 唤醒链路的传输层（2026-12-12 直连）：patrol.transport = direct（直连所选供应商）/ app-server（经 ZCode）。
// 直连没有常驻进程可看"存活"，改看探针——不通时这里就是"她为什么不说话"的第一落点
// 直连的是哪一家：适配器上报 patrol.provider（2026-12-12 多供应商）。档案没下发时按内置的两个名字显示；
// 上报了不认识的 id（手改配置写了别的 provider）就只显示"直连"
function directName(id) {
  if (id == null || id === '') return '';
  const P = cfgState.providers?.[id];
  if (P) return String(P.label ?? '').replace(/（.*$/, '');
  return { zhipu: '智谱', deepseek: 'DeepSeek' }[id] ?? '';
}
function transportText(pt) {
  if (!pt) return '—';
  if (pt.transport === 'direct') {
    const who = pt.provider ? directName(pt.provider) : '';
    const d = pt.direct;
    if (!d || (d.ok == null && !d.lastError)) return `直连${who} · 探针未跑`;
    const at = d.lastOkAt ? ` ${new Date(d.lastOkAt).toTimeString().slice(0, 5)}` : '';
    return d.ok ? `直连${who} · 通${at}` : `<span style="color:var(--err)">直连${who} · 不通 ${d.fails} 次</span>`;
  }
  return pt.appServerAlive ? '经 ZCode · 在线' : '经 ZCode · 未拉起';
}
// 直连探针连续 2 次不过 → 巡逻灯转黄（单次失败可能只是上游抖动）
const directTrouble = (pt) => pt?.transport === 'direct' && pt.direct?.ok === false && pt.direct.fails >= 2;
// 配置页模型卡片顶部：配置里的唤醒链路与适配器实际在跑的不一致时提示（多半是改完没重启）——链路不同，
// 或两边都是直连但不是同一家。一致、或适配器离线读不到实际链路时不出声——模型组本身已经按配置里的模式显示了。
// directCfg = 配置里的 glmDirect 段（直连时传），经 ZCode 时传 null
function transportNote(patrol, directCfg) {
  const style = 'padding:8px 14px 0;font-size:10.5px;line-height:1.6;color:var(--err)';
  const running = patrol?.transport;
  const want = directCfg ? directName(directCfg.provider ?? 'zhipu') : '';
  if (directCfg && running === 'app-server') return `<div style="${style}">配置里唤醒链路已是<b>直连${want}</b>，但适配器还在经 ZCode——多半是改完没重启适配器。下面的模型按配置显示（直连）。</div>`;
  if (!directCfg && running === 'direct') return `<div style="${style}">适配器在<b>直连${directName(patrol.provider)}</b>，但配置里唤醒链路已是<b>经 ZCode</b>——多半是改完没重启适配器。下面的模型按配置显示（经 ZCode）。</div>`;
  if (directCfg && running === 'direct' && patrol.provider && patrol.provider !== (directCfg.provider ?? 'zhipu')) {
    return `<div style="${style}">适配器在<b>直连${directName(patrol.provider)}</b>，配置里已是<b>直连${want}</b>——多半是改完没重启适配器。下面的模型按配置显示（直连${want}）。</div>`;
  }
  return '';
}
function renderHealth() {
  return api('/api/health').then((j) => {
    const a = j.data.adapter;
    lastGood.health = j.data;
    renderModeSwitch(Boolean(a.online));
    // 她真在线 = 适配器在线且 WS 连着 NapCat（上线后适配器先起来的那 60~90 秒不算）；
    // 首次同步只设灯，之后在线 / 离线翻转时由 fx.js 放涌泉
    fx()?.poll({ online: Boolean(a.online && a.patrol?.napcatConnected), reachable: true });
    if (a.online) {
      setPill('#pill-adapter', a.stats || a.quotas ? 'ok' : 'warn', `适配器 <b>在线</b> <span class="mono" style="color:var(--mute)">${a.ms}ms</span>`);
      const pt = a.patrol;
      if (pt) {
        const trouble = directTrouble(pt); // 直连探针连续不过
        const cls = !pt.enabled ? 'warn' : (pt.toolsOk === false ? 'err' : (trouble ? 'warn' : 'ok'));
        const label = !pt.enabled ? '已停' : (pt.toolsOk === false ? '熔断' : (trouble ? '直连异常' : '正常'));
        setPill('#pill-patrol', cls, `巡逻 <b>${label}</b>`);
      } else {
        setPill('#pill-patrol', 'warn', '巡逻 <b>未知</b>');
      }
    } else {
      setPill('#pill-adapter', 'err', '适配器 <b>离线</b>');
      setPill('#pill-patrol', 'warn', '巡逻 <b>—</b>');
    }
    $('#ov-banner').classList.add('hidden');
  }).catch(() => {
    // 控制台自身失联：胶囊转红但不清数据（数据旧 > 数据空）
    setPill('#pill-adapter', 'err', '适配器 <b>?</b>');
    renderModeSwitch(false);
    fx()?.poll({ reachable: false }); // 连不上控制台：fx.js 连续 3 次才认失联（与顶栏"连接中断"同阈值）
  });
}

// ── KPI 卡渲染（8 张）──
function kpiCard({ label, value, den, unit, meterPct, meterCls, foot, na, degraded }) {
  const cls = 'kpi' + (na ? ' na' : '') + (degraded ? ' degraded' : '');
  const meter = meterPct != null ? `<div class="meter ${meterCls || ''}"><i style="width:${Math.min(100, meterPct)}%"></i></div>` : '';
  return `<div class="${cls}">
    <div class="kpi-top"><span class="kpi-label">${label}</span></div>
    <div class="kpi-val"><b>${value}</b>${den ? `<span class="den">${den}</span>` : ''}${unit ? `<span class="unit">${unit}</span>` : ''}</div>
    ${meter}
    <div class="kpi-foot">${foot || '&nbsp;'}</div>
  </div>`;
}

function renderOverview() {
  return api('/api/overview').then((j) => {
    const d = j.data;
    lastGood.overview = d;
    $('#ov-sub').textContent = `${d.botName} · 数据截至 ${new Date().toTimeString().slice(0, 8)} · 今日 ${d.day}`;

    const w = d.wake;
    const a = d.adapter;
    const notEnabled = w.state === 'not_enabled';
    const degraded = w.state === 'degraded';

    // —— 8 张 KPI ——
    const c = notEnabled ? null : (w.counts || {});
    const q = a.online ? (a.quotas || {}) : null;
    const cards = [
      kpiCard({
        label: '今日唤醒', value: notEnabled ? '—' : c.wakes, den: q && q.wakes ? '/' + q.wakes.maxDailyWakes : '',
        meterPct: notEnabled ? null : (q && q.wakes ? (c.wakes / Math.max(1, q.wakes.maxDailyWakes)) * 100 : null),
        meterCls: 'warn',
        foot: notEnabled ? '尚未启用（还没有唤醒记录）' : `本地拦截 ${c.skipped} 次（没花钱）`,
        na: notEnabled, degraded,
      }),
      kpiCard({
        label: '今日说话', value: q ? q.says.dailyCount : '—', den: q ? '/' + q.says.maxDailyTotal : '',
        meterPct: q ? (q.says.dailyCount / Math.max(1, q.says.maxDailyTotal)) * 100 : null,
        foot: q ? '来源：出站计数器（/stats）' : '适配器离线，显示 —',
        na: !q, degraded: !q && a.online === false,
      }),
      kpiCard({
        label: '沉默次数', value: notEnabled ? '—' : c.silent, unit: '次',
        foot: notEnabled ? '尚未启用' : '模型选择不说话（tier2 正常行为）',
        na: notEnabled, degraded,
      }),
      kpiCard({
        label: '说话率', value: notEnabled || c.speakRate == null ? '—' : c.speakRate, unit: notEnabled ? '' : '%',
        foot: notEnabled ? '尚未启用' : '口径：sent / (sent+silent)，不含超时与拦截',
        na: notEnabled || c.speakRate == null, degraded,
      }),
      kpiCard({
        label: '异常', value: notEnabled ? '—' : (c.timeout + c.error), unit: notEnabled ? '' : '次',
        foot: notEnabled ? '尚未启用' : `超时 ${c.timeout} · 错误 ${c.error}`,
        na: notEnabled, degraded,
      }),
      kpiCard({
        label: '未送达', value: notEnabled ? '—' : (c.undelivered ?? 0), unit: notEnabled ? '' : '条',
        foot: notEnabled ? '尚未启用' : (c.undelivered ?? 0) > 0 ? '限额耗尽被丢弃——群里没有这条' : '没有（限额耗尽时不会静默）',
        meterCls: (c.undelivered ?? 0) > 0 ? 'warn' : undefined,
        na: notEnabled, degraded,
      }),
      kpiCard({
        label: '今日 Tokens', value: notEnabled ? '—' : fmtNum(w.tokens.input + w.tokens.output + (w.taskTokens?.input ?? 0) + (w.taskTokens?.output ?? 0)),
        unit: notEnabled || degraded ? '' : ((w.taskTokens?.runs ?? 0) > 0 ? `含任务${fmtNum((w.taskTokens?.input ?? 0) + (w.taskTokens?.output ?? 0))}` : ''),
        foot: notEnabled ? '尚未启用' : `唤醒 ${fmtNum(w.tokens.input + w.tokens.output)} · 任务 ${fmtNum((w.taskTokens?.input ?? 0) + (w.taskTokens?.output ?? 0))}（学习${w.taskTokens?.detail?.learn ?? 0}+日记${w.taskTokens?.detail?.diary ?? 0}+自检${w.taskTokens?.detail?.selfcheck ?? 0}次）`,
        na: notEnabled, degraded,
      }),
      kpiCard({
        label: '私聊额度', value: q && q.wakes ? q.wakes.privateWakes : '—', den: q && q.wakes ? '/' + q.wakes.privateMaxPerDay : '',
        meterPct: q && q.wakes ? (q.wakes.privateWakes / Math.max(1, q.wakes.privateMaxPerDay)) * 100 : null,
        foot: q ? '独立钱包，与全局各查一遍' : '适配器离线',
        na: !q,
      }),
      kpiCard({
        label: '排队', value: q ? (q.wakes.queued + (a.patrol?.buffers || []).reduce((s, b) => s + b.pending, 0)) : '—', unit: q ? '条' : '',
        foot: q ? `进行中 ${q.wakes.active} · 缓冲群 ${a.patrol?.peers ?? 0}` : '适配器离线',
        na: !q,
      }),
    ];
    $('#kpis').innerHTML = cards.join('');

    if (notEnabled || degraded) {
      const b = $('#ov-banner');
      b.classList.remove('hidden', 'err');
      $('#ov-banner-text').innerHTML = degraded
        ? `wake.jsonl 读取失败（${esc(w.error || '未知原因')}）——以上为最后成功快照`
        : 'wake.jsonl 尚不存在——鱼还没被唤醒过。这不是错误，陪她聊两句就有了。';
    } else {
      $('#ov-banner').classList.add('hidden');
    }

    // —— 今日小时柱状图（0-23，静默时段高亮）——
    const sh = d.silentHours || {};
    $('#ov-sh').textContent = `${sh.start ?? '—'} ~ ${sh.end ?? '—'}`;
    let [ss, se] = [-1, -1];
    if (sh.start && sh.end) {
      ss = Number(sh.start.split(':')[0]); se = Number(sh.end.split(':')[0]);
    }
    const hours = notEnabled ? new Array(24).fill(0) : (w.hourly ?? []);
    const maxH = Math.max(1, ...hours);
    const nowH = new Date().getHours();
    let bars = '';
    for (let h = 0; h < 24; h++) {
      const inNight = ss >= 0 && (ss <= se ? (h >= ss && h < se) : (h >= ss || h < se));
      const pct = (hours[h] / maxH) * 100;
      // 柱高用 calc(var(--bar-h) * 比例) 内联（--bar-h 挂在 .chart 上；2026-12-23 第二轮把图框从写死的 150px 抬到 280px，
      // 并让左卡把富余高度给图表区，柱子跟着 --bar-h 一起长高）。不用百分比高度——那在 grid 行高 auto + align-items:end 下
      // 会塌陷为 0（实测柱子全不可见的根因）；有数据的柱子至少 3px 可见
      const ratio = Math.round((hours[h] / maxH) * 1000) / 1000;
      const hCss = hours[h] > 0 ? `max(3px,calc(var(--bar-h) * ${ratio}))` : '0';
      bars += `<div class="bar ${inNight ? 'night-bar' : ''} ${hours[h] === 0 ? 'zero' : ''}" title="${hhmm(h)} · ${hours[h]} 次唤醒"><i style="height:${hCss}"></i></div>`;
    }
    $('#chart').innerHTML = (ss >= 0
      ? `<div class="night" style="left:calc(26px + ${(ss <= se ? ss : 0) / 24} * (100% - 26px)); width:calc(${(ss <= se ? se - ss : 24 - ss + se) / 24} * (100% - 26px))"></div>`
      : '') + bars;
    $('#xaxis').innerHTML = Array.from({ length: 24 }, (_, h) => `<span>${h % 3 === 0 ? h : ''}</span>`).join('');

    // —— 侧栏：额度钱包 + 队列 ——
    if (q && q.wakes) {
      const wq = q.wakes, sq = q.says;
      $('#quotas-body').innerHTML = [
        ['思考（唤醒）', `${wq.dailyWakes} / ${wq.maxDailyWakes}`, wq.dailyWakes / wq.maxDailyWakes],
        ['说话（出站）', `${sq.dailyCount} / ${sq.maxDailyTotal}`, sq.dailyCount / sq.maxDailyTotal],
        ['私聊（独立）', `${wq.privateWakes} / ${wq.privateMaxPerDay}`, wq.privateWakes / wq.privateMaxPerDay],
      ].map(([k, v, r]) => `<div class="row"><span class="k">${k}</span><span class="v ${r > 0.8 ? 'warn' : ''}">${v}</span></div>`).join('');
      $('#queues-body').innerHTML = [
        ['唤醒排队', wq.queued], ['进行中', wq.active],
        ['缓冲群数', a.patrol?.peers ?? '—'],
        ['缓冲消息', (a.patrol?.buffers || []).reduce((s, b) => s + b.pending, 0)],
        ['模型链路', transportText(a.patrol)],
        // 联网搜索（2026-12-19）：开关打开时才占一行，一眼看得出"开了但没生效"（多半是没重启适配器）
        ...(a.patrol?.search?.enabled ? [['联网搜索', queueSearchText(a.patrol.search)]] : []),
      ].map(([k, v]) => `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('');
    } else {
      $('#quotas-body').innerHTML = '<div class="na-box"><div class="t">适配器离线</div><div class="d">额度与队列为运行时数据，适配器启动后自动显示。</div></div>';
      $('#queues-body').innerHTML = '';
    }

    // —— 最近流水 ——
    if (notEnabled) {
      $('#recent-body').innerHTML = '<tr><td colspan="7" class="dim" style="text-align:center;height:60px">尚未启用——没有唤醒记录</td></tr>';
    } else {
      const RES = { sent: ['sent', '已回'], silent: ['silent', '沉默'], timeout: ['timeout', '超时'], error: ['error', '错误'], skipped: ['skip', '拦截'] };
      $('#recent-body').innerHTML = (w.recent || []).map((r) => {
        const [cls, label] = RES[r.result] || ['skip', r.result];
        const undel = r.undelivered ? '<span class="bdg undelivered" title="限额窗口持续满，重试耗尽——这条没有发到群里">未送达</span>' : '';
        return `<tr>
          <td class="num">${fmtTime(r.ts)}</td>
          <td title="${esc(r.chat.full)}">${esc(r.chat.display)}</td>
          <td class="num">${r.msgs}</td>
          <td class="num">${fmtMs(r.modelMs)}</td>
          <td><span class="bdg ${cls}">${label}</span>${undel}${searchBadge(r)}</td>
          <td class="num">${r.lines ?? '—'}</td>
          <td class="dim" title="${esc(r.reason ?? '')}">${esc(r.reason ?? '')}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="7" class="dim" style="text-align:center;height:60px">今天还没有记录</td></tr>';
    }
  });
}

// ── 工作日志页（G4）：筛选 + 列表 + 统计 + 展开 ──
// 口径（v2 §5.2 写死）：说话率分母不含 timeout/skipped；平均响应排除 timeout；段数均值仅 sent
const wkState = { date: '', chat: '', result: '', open: new Set() };
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const BUCKET_NAMES = { silent_hours: '静默时段', circuit_open: '熔断退避', quota_wake: '思考额度', quota_private: '私聊额度', interval: '同群间隔', other: '其他' };
const RES_LABEL = { sent: '已回', silent: '沉默', timeout: '超时', error: '错误', skipped: '拦截' };

function startWakesPolling() {
  pollTasks.delete('wakes');
  // date 未初始化（刚进页）视同今天——renderWakes 首轮才会给它赋值，先判断会漏挂轮询
  if (!wkState.date || wkState.date === todayStr()) pollEvery('wakes', 10000, renderWakes); // 历史日期不轮询（v2 §10）
}

function renderWkStats(sw) {
  const el = $('#wk-stats');
  if (!sw || sw.state !== 'ready') {
    el.innerHTML = `<div class="na-box"><div class="t">${sw && sw.state === 'degraded' ? 'wake.jsonl 读取失败' : 'wake.jsonl 尚未启用'}</div><div class="d">${sw && sw.state === 'degraded' ? esc(sw.error || '') : '鱼还没被唤醒过——这不是错误。'}</div></div>`;
    return;
  }
  const c = sw.counts ?? {};
  const chips = Object.entries(sw.buckets ?? {}).filter(([, n]) => n > 0)
    .map(([k, n]) => `<span class="chip">${BUCKET_NAMES[k] ?? k} <b>${n}</b></span>`).join('');
  const t = sw.tokens ?? { input: 0, output: 0, cacheRead: 0 };
  el.innerHTML = `<div class="stats-row">
      <div class="stat"><div class="k">真唤醒</div><div class="v">${c.wakes ?? 0}<small>次</small></div></div>
      <div class="stat"><div class="k">说话率</div><div class="v">${c.speakRate == null ? '—' : c.speakRate}<small>%</small></div></div>
      <div class="stat"><div class="k">平均响应</div><div class="v">${c.avgModelMs == null ? '—' : fmtMs(c.avgModelMs)}<small>· 排除超时</small></div></div>
      <div class="stat"><div class="k">段数均值</div><div class="v">${c.avgLines ?? '—'}<small>· 仅已回</small></div></div>
      <div class="stat"><div class="k">Tokens</div><div class="v">${fmtNum(t.input + t.output + (sw.taskTokens?.input ?? 0) + (sw.taskTokens?.output ?? 0))}<small>缓存 ${fmtNum(t.cacheRead)}${(sw.taskTokens?.runs ?? 0) > 0 ? ` · 任务 ${fmtNum((sw.taskTokens?.input ?? 0) + (sw.taskTokens?.output ?? 0))}` : ''}</small></div></div>
      ${sw.search ? `<div class="stat"><div class="k">联网搜索</div><div class="v">${sw.search.granted ?? 0}<small>轮可搜 · 搜了 ${sw.search.searches ?? 0} 次</small></div></div>` : ''}
    </div>
    ${chips ? `<div class="stats-row2">本地拦截 ${c.skipped ?? 0} 次：${chips}</div>` : (c.skipped ? `<div class="stats-row2">本地拦截 ${c.skipped} 次（没花钱）</div>` : '')}`;
}

function renderWkList(w) {
  const el = $('#wk-list');
  if (!w || w.state !== 'ready') {
    el.innerHTML = `<div class="wempty"><div class="na-box"><div class="t">${w && w.state === 'degraded' ? 'wake.jsonl 读取失败' : '尚未启用'}</div><div class="d">鱼还没被唤醒过——陪她聊两句就有了。</div></div></div>`;
    return;
  }
  if (!w.rows.length) {
    el.innerHTML = `<div class="wempty">这一天没有唤醒记录${w.partial ? '（或超出可回溯范围）' : ''}</div>`;
    return;
  }
  $('#wk-hint').textContent = `${w.total} 条${w.partial ? ' · 尾读截断：早期记录可能不全' : ''} · wake.jsonl 只落元数据（审计红线本体）· 思维链点开行加载（wake-trace.jsonl）`;
  el.innerHTML = w.rows.map((r, i) => {
    const open = wkState.open.has(r.batchId ?? String(i));
    const pct = r.modelMs != null ? Math.min(100, (r.modelMs / 90000) * 100) : 0;
    const msCls = r.modelMs >= 90000 ? 'over' : (r.modelMs >= 60000 ? 'slow' : '');
    const u = r.usage ?? {};
    const uTotal = u.totalTokens ?? ((u.inputTokens ?? 0) + (u.outputTokens ?? 0));
    const dl = [
      ['batchId', r.batchId], ['排队等待', r.waitMs != null ? fmtMs(r.waitMs) : '—'],
      ['模型耗时', r.modelMs != null ? fmtMs(r.modelMs) : '—'],
      ['回复段数', r.lines ?? '—'],
      r.searchGranted ? ['联网搜索', r.search ? `这一轮搜了 ${r.search} 次（查了什么见下方思维链）` : '这一轮她可以搜索（主人触发），她没有用'] : null,
      // 设定回声（2026-12-19）：首调的草稿带着人格要求句被拦下、重写后才发出——batchId 带 -rw 的那一行是重写版
      String(r.batchId ?? '').endsWith('-rw') ? ['打回重写', '上一版草稿没发出去（原因见 adapter.log 的「打回」一行）；这是重写后的版本'] : null,
      r.reason ? ['拦截原因', r.reason] : null,
      r.error ? ['错误', r.error] : null,
    ].filter(Boolean).map(([k, v]) => `<div class="dl"><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('');
    const gate = [
      ['inputTokens', u.inputTokens], ['outputTokens', u.outputTokens],
      ['totalTokens', u.totalTokens], ['cacheReadTokens', u.cacheReadTokens], ['reasoningTokens', r.usage ? (r.usage.reasoningTokens ?? 0) : null],
    ].map(([k, v]) => `<div class="gline"><span class="k">${k}</span><b>${v == null ? '—' : fmtNum(v)}</b></div>`).join('');
    return `<div class="wrow r-${r.result} ${open ? 'open' : ''}">
      <div class="wrow-head" data-i="${i}">
        <span class="wt">${fmtTime(r.ts)}</span>
        <span title="${esc(r.chat.full)}">${esc(r.chat.display)}</span>
        <span class="wcell-dim">${r.msgs}</span>
        <span class="ms-cell"><span class="ms"><i class="${msCls}" style="width:${pct}%"></i></span><span class="lbl">${r.modelMs != null ? fmtMs(r.modelMs) : '—'}</span></span>
        <span><span class="bdg ${r.result === 'skipped' ? 'skip' : r.result}">${RES_LABEL[r.result] ?? r.result}</span>${r.undelivered ? '<span class="bdg undelivered" title="限额窗口持续满，重试耗尽——这条没有发到群里">未送达</span>' : ''}${searchBadge(r)}</span>
        <span class="wcell-dim">${r.lines ?? '—'}</span>
        <span class="wcell-dim">${r.usage ? fmtNum(uTotal) : '—'}</span>
        <span class="chev">▶</span>
      </div>
      <div class="wdetail"><div class="wdetail-inner">
        <div>
          <div class="detail-note">wake.jsonl 只落元数据（审计红线本体）；本批 ${r.msgs} 条消息的完整报文/思考/回复在 trace 旁路文件，展开即加载。${r.dropped ? ' · 本批已丢弃不重放' : ''}${r.undelivered ? ' · <b style="color:#e07b7b">这条回复因限额窗口持续满被丢弃，群里没有收到</b>' : ''}</div>
          ${dl || '<div class="detail-note">（无附加字段）</div>'}
        </div>
        <div class="gate"><div class="gline"><span class="k">usage</span><b>${r.usage ? '' : '（无）'}</b></div>${r.usage ? gate : ''}</div>
        <div class="wk-trace" data-batch="${esc(r.batchId ?? '')}"><div class="detail-note">思维链：尚未加载</div></div>
      </div></div>
    </div>`;
  }).join('');
}

async function renderWakes() {
  if (!wkState.date) {
    wkState.date = todayStr();
    $('#wk-date').value = wkState.date;
  }
  const qs = new URLSearchParams({ date: wkState.date });
  if (wkState.chat) qs.set('chat', wkState.chat);
  if (wkState.result) qs.set('result', wkState.result);
  const [j, s] = await Promise.all([
    api('/api/wakes?' + qs.toString()),
    api('/api/wakes/stats?date=' + wkState.date),
  ]);
  const w = j.data.wake, sw = s.data.wake;
  lastGood.wakes = { w, sw };
  $('#wk-sub').textContent = `按所选日期聚合 · ${wkState.date === todayStr() ? '今天（10s 轮询）' : '历史日期（静态）'} · ${wkState.date}`;
  renderWkStats(sw);
  renderWkList(w);
  // 会话筛选下拉同步（保留当前选择）
  if (w.state === 'ready' && Array.isArray(w.chats)) {
    const sel = $('#wk-chat');
    const cur = wkState.chat;
    sel.innerHTML = '<option value="">全部会话</option>' + w.chats.map((c) => `<option value="${esc(c.full)}" ${c.full === cur ? 'selected' : ''}>${esc(c.display)}</option>`).join('');
  }
}

// 列表事件：行点击展开/收起（事件委托）
$('#wk-list').addEventListener('click', (e) => {
  const head = e.target.closest('.wrow-head');
  if (!head) return;
  const row = head.parentElement;
  // 用行首字段做开合键（batchId 优先，退回索引）
  const rows = (lastGood.wakes?.w?.rows) ?? [];
  const r = rows[Number(head.dataset.i)];
  const k = r?.batchId ?? head.dataset.i;
  if (wkState.open.has(k)) wkState.open.delete(k); else wkState.open.add(k);
  row.classList.toggle('open');
  // 展开时按需加载思维链（一次缓存，收起再开不重复请求）
  if (row.classList.contains('open') && r?.batchId) loadWkTrace(row.querySelector('.wk-trace'), r.batchId);
});

// ── 思维链 trace（2026-11-22 施法事故后加）：▶ 展开时按需拉取，不进轮询 ──
// 联网搜索（2026-12-19）：这一轮搜了什么单独一段放最上面——查询词是她写的，主人要能一眼核对有没有把群里的东西写进去
const SEARCH_WHY = { 'limit-daily': '今日搜索额度已用完', aborted: '本轮时间已到，没有发出', 'unknown-tool': '不是搜索工具' };
function renderSearchTrace(t) {
  if (!Array.isArray(t.searchMeta) || !t.searchMeta.length) return '';
  const line = (m) => {
    if (m.n != null) return `${m.query ? `查询词：<code>${esc(m.query)}</code> → ` : ''}搜到 ${m.n} 条`;
    const why = String(m.reason ?? '');
    if (why === 'error' && m.category && m.category !== 'transient') {
      return `${m.query ? `查询词：<code>${esc(m.query)}</code> → ` : ''}搜索被拒（${m.category === 'account' ? '余额不足或未开通' : '密钥无权限或未开通'}）：${esc(m.error ?? '')}——这类拒绝会持续，适配器已暂停搜索`;
    }
    return `${m.query ? `查询词：<code>${esc(m.query)}</code> → ` : ''}没有执行（${esc(why.startsWith('query-') ? `查询词被审计拦下（${why.slice(6)}）` : why === 'error' ? `搜索出错${m.error ? `：${m.error}` : ''}` : why === 'paused' ? '搜索处于暂停期（上一次被账户拒绝）' : SEARCH_WHY[why] ?? why)}）`;
  };
  return `<div class="wk-tr-sec"><b>🔍 联网搜索</b>${t.searchMeta.map((m) => `<div class="sr-line">${line(m)}</div>`).join('')}</div>`;
}
function renderTrace(t) {
  if (!t || (!t.prompt && !t.reply && !t.thinking)) {
    return '<div class="detail-note">无 trace 内容——此记录早于 trace 功能（2026-11-22 上线）。</div>';
  }
  const att = Array.isArray(t.attachments) && t.attachments.length ? `<div class="detail-note">附件：${esc(t.attachments.join('、'))}</div>` : '';
  return `
    ${renderSearchTrace(t)}
    ${t.thinking ? `<details class="wk-tr-sec"><summary>🧠 思考过程</summary><pre>${esc(t.thinking)}</pre></details>` : '<div class="detail-note">🧠 思考过程：无（该批未吐思考帧）</div>'}
    ${t.reply ? `<div class="wk-tr-sec"><b>💬 回复</b><pre>${esc(t.reply)}</pre></div>` : ''}
    ${t.prompt ? `<details class="wk-tr-sec"><summary>📥 收到报文</summary>${att}<pre>${esc(t.prompt)}</pre></details>` : ''}`;
}

async function loadWkTrace(el, batchId) {
  if (!el || el.dataset.loaded === '1' || !batchId) return;
  el.dataset.loaded = '1';
  try {
    const j = await api('/api/wakes/trace?batchId=' + encodeURIComponent(batchId));
    const d = j.data ?? {};
    el.innerHTML = d.state === 'ready'
      ? renderTrace(d.trace)
      : `<div class="detail-note">trace ${d.state === 'not_enabled' ? '文件尚未生成（功能上线后第一条唤醒起才有）' : d.state === 'not_found' ? '未找到该批次（早于功能上线或超出尾读范围）' : '读取失败：' + esc(d.error ?? d.state)}</div>`;
  } catch (err) {
    el.dataset.loaded = ''; // 失败允许重试
    el.innerHTML = `<div class="detail-note">trace 加载失败：${esc(err.message)}</div>`;
  }
}
$('#wk-date').addEventListener('change', (e) => { wkState.date = e.target.value || todayStr(); wkState.open.clear(); startWakesPolling(); renderWakes(); });
$('#wk-chat').addEventListener('change', (e) => { wkState.chat = e.target.value; wkState.open.clear(); renderWakes(); });
$('#wk-result').addEventListener('change', (e) => { wkState.result = e.target.value; wkState.open.clear(); renderWakes(); });
$('#wk-refresh').addEventListener('click', () => { renderWakes(); toast('已刷新'); });

// ── 审阅页（G5）：候选裁决 · 只批不编 + 删除提案闭环（G5b：批准=执行删除，驳回=撤销提案）──
const rvSel = { memory: new Set(), vocab: new Set(), roster: new Set() };
const rvSelRm = { memory: new Set(), vocab: new Set(), roster: new Set() }; // 删除提案按 rid 选中（与普通 id 空间分开）
const RV_LABEL = { memory: '记忆', vocab: '行话', roster: '名册' };

function rvRemoveCard(q) {
  const sel = rvSelRm[q.kind].has(q.rid);
  return `<div class="rcard remove ${sel ? 'sel' : ''}" data-kind="${q.kind}" data-rid="${esc(q.rid)}">
    <span class="rc-tag del">删除提案</span><span class="rc-tag">${RV_LABEL[q.kind] ?? q.kind}</span><span class="rc-tag">${esc((q.ts || '').slice(0, 10))}</span>
    <div class="rc-text">${esc(q.text)}</div>
    ${q.reason ? `<div class="rc-src">理由：${esc(q.reason)}</div>` : ''}
  </div>`;
}

function rvCard(kind, it) {
  const sel = rvSel[kind].has(it.id);
  if (kind === 'memory') {
    return `<div class="rcard ${sel ? 'sel' : ''}" data-kind="memory" data-id="${esc(it.id)}">
      <span class="rc-tag">${esc(it.date)}</span><span class="rc-tag">候选</span>
      <div class="rc-text">${esc(it.text)}</div>
    </div>`;
  }
  if (kind === 'roster') {
    // 名册候选：id=uid 不渲染进 UI 文本（QQ 号只存在于 data-id 属性供选中传输）
    const act = { high: '常在', mid: '偶尔在', low: '少来' };
    return `<div class="rcard ${sel ? 'sel' : ''}" data-kind="roster" data-id="${esc(it.id)}">
      <span class="rc-tag">${esc(it.nick ?? '(无名)')}</span><span class="rc-tag">${act[it.activity] ?? esc(it.activity) ?? '?'}</span><span class="rc-tag">首见 ${esc(it.firstSeen ?? '?')}</span>
      <div class="rc-text">${esc(it.note ?? '(无备注)')}</div>
      ${it.source ? `<div class="rc-src">来源群 ${esc(it.source)}</div>` : ''}
    </div>`;
  }
  return `<div class="rcard ${sel ? 'sel' : ''}" data-kind="vocab" data-id="${esc(it.id)}">
    <span class="rc-tag">${esc(it.id)}</span><span class="rc-tag">热度 ${Number(it.seenCount ?? 0)}</span><span class="rc-tag">首见 ${esc(it.firstSeen ?? '?')}</span>
    <div class="rc-text">${esc(it.meaning ?? '(无释义)')}${it.usage ? ' · ' + esc(it.usage) : ''}</div>
    ${(it.examples || []).length ? `<div class="rc-src">例：${esc((it.examples || []).join(' / ').slice(0, 100))}</div>` : ''}
  </div>`;
}

async function loadReview() {
  const [m, v, r] = await Promise.all([api('/api/review/memory'), api('/api/review/vocab'), api('/api/review/roster')]);
  const md = m.data, vd = v.data, rd = r.data;
  lastGood.review = { md, vd, rd };
  const mItems = md.items ?? [], vItems = vd.candidates ?? [];
  const mRm = md.removes ?? [], vRm = vd.removes ?? [];
  $('#rv-m-cnt').textContent = (mItems.length + mRm.length)
    ? `${mItems.length} 条待审${mRm.length ? ` + ${mRm.length} 条删除提案` : ''} · core ${md.core ? `${md.core.entries} 条/${md.core.lines} 行（红线 ${md.core.maxLines}）` : '—'}`
    : '没有待审';
  $('#rv-v-cnt').textContent = (vItems.length + vRm.length)
    ? `${vItems.length} 条待审${vRm.length ? ` + ${vRm.length} 条下架提案` : ''} · confirmed ${vd.confirmed ? `${vd.confirmed.count}/${vd.confirmed.max}` : '—'}`
    : '没有待审';
  $('#rv-memory').innerHTML = (mRm.length ? mRm.map(rvRemoveCard).join('') : '')
    + (mItems.length ? mItems.map((it) => rvCard('memory', it)).join('')
      : (mRm.length ? '' : '<div class="na-box"><div class="t">没有记忆候选</div><div class="d">学习任务攒出候选后出现在这里等审批。</div></div>'));
  $('#rv-vocab').innerHTML = (vRm.length ? vRm.map(rvRemoveCard).join('') : '')
    + (vItems.length ? vItems.map((it) => rvCard('vocab', it)).join('')
      : (vRm.length ? '' : '<div class="na-box"><div class="t">没有行话候选</div><div class="d">等学习任务从群聊里攒出新词。</div></div>'));
  const rItems = rd.candidates ?? [], rRm = rd.removes ?? [];
  $('#rv-r-cnt').textContent = (rItems.length + rRm.length)
    ? `${rItems.length} 条待审${rRm.length ? ` + ${rRm.length} 条下架提案` : ''} · confirmed ${rd.confirmed ? rd.confirmed.count : '—'}`
    : '没有待审';
  $('#rv-roster').innerHTML = (rRm.length ? rRm.map(rvRemoveCard).join('') : '')
    + (rItems.length ? rItems.map((it) => rvCard('roster', it)).join('')
      : (rRm.length ? '' : `<div class="na-box"><div class="t">没有名册候选</div><div class="d">学习任务攒出新面孔后出现在这里；转正后她开口就能认人。</div></div>`));
  rvSel.memory.clear(); rvSel.vocab.clear(); rvSel.roster.clear();
  rvSelRm.memory.clear(); rvSelRm.vocab.clear(); rvSelRm.roster.clear();
  rvUpdateBar();
}

function rvUpdateBar() {
  const m = rvSel.memory.size + rvSelRm.memory.size, v = rvSel.vocab.size + rvSelRm.vocab.size, r = rvSel.roster.size + rvSelRm.roster.size;
  const rm = rvSelRm.memory.size + rvSelRm.vocab.size + rvSelRm.roster.size;
  const total = m + v + r;
  $('#rv-sel').innerHTML = (total === 0) ? '点击卡片选择（可跨三栏混合提交）'
    : `已选 <b>${total}</b> 条（记忆 ${m} · 行话 ${v} · 名册 ${r}${rm ? `，其中删除提案 ${rm}` : ''}）`;
  $('#rv-approve').disabled = $('#rv-reject').disabled = (total === 0);
}

function rvToggle(c) {
  if (c.dataset.rid) {
    const kind = c.dataset.kind, rid = c.dataset.rid;
    if (rvSelRm[kind].has(rid)) { rvSelRm[kind].delete(rid); c.classList.remove('sel'); }
    else { rvSelRm[kind].add(rid); c.classList.add('sel'); }
  } else {
    const kind = c.dataset.kind, id = c.dataset.id;
    if (rvSel[kind].has(id)) { rvSel[kind].delete(id); c.classList.remove('sel'); }
    else { rvSel[kind].add(id); c.classList.add('sel'); }
  }
  rvUpdateBar();
}

async function submitReview(action) {
  const kinds = [
    ['memory', rvSel.memory, rvSelRm.memory],
    ['vocab', rvSel.vocab, rvSelRm.vocab],
    ['roster', rvSel.roster, rvSelRm.roster],
  ].filter(([, s, srm]) => s.size || srm.size);
  if (!kinds.length) return;
  const total = kinds.reduce((a, [, s, srm]) => a + s.size + srm.size, 0);
  const label = action === 'approve' ? '批准' : '驳回';
  const detail = action === 'approve'
    ? '批准 = 立即生效（候选迁入/转正，删除提案执行删除，自动备份）'
    : '驳回 = 候选从待审区删除；删除提案撤销（什么都不动）';
  if (!confirm(`确定${label}选中的 ${total} 条？\n${detail}`)) return;
  const parts = [];
  const errs = [];
  for (const [kind, sel, selRm] of kinds) {
    try {
      const t = await api('/api/review/token?kind=' + kind);
      const r = await api('/api/review/decision', {
        method: 'POST',
        body: {
          kind, token: t.data.token,
          items: [...sel].map((id) => ({ id, action })),
          removes: [...selRm].map((rid) => ({ rid, action })),
        },
      });
      parts.push({ kind, ...r.data });
    } catch (e) {
      errs.push(`${RV_LABEL[kind] ?? kind}：${e.message}`);
    }
  }
  const box = $('#rv-result');
  box.classList.remove('hidden');
  box.innerHTML = `<b>${label}完成</b><br>` + parts.map((r) => {
    const all = [...(r.results ?? []), ...(r.removeResults ?? [])];
    const okN = all.filter((x) => x.ok).length, failN = all.length - okN;
    const bk = r.backup ? (typeof r.backup === 'string' ? r.backup : Object.values(r.backup).filter(Boolean).join('，')) : null;
    return `${RV_LABEL[r.kind] ?? r.kind}：成功 ${okN}${failN ? ` · 失败 ${failN}` : ''}${bk ? ` · 备份 <code>${esc(bk)}</code>` : ''}`
      + all.filter((x) => !x.ok).map((x) => `<br><span class="fail">✗ ${esc(String(x.id ?? x.rid ?? '').slice(0, 12))}：${esc(x.error)}</span>`).join('');
  }).join('<br>') + errs.map((e) => `<br><span class="fail">✗ ${esc(e)}</span>`).join('');
  loadReview().catch(() => {});
}

$('#rv-memory').addEventListener('click', (e) => { const c = e.target.closest('.rcard'); if (c) rvToggle(c); });
$('#rv-vocab').addEventListener('click', (e) => { const c = e.target.closest('.rcard'); if (c) rvToggle(c); });
$('#rv-roster').addEventListener('click', (e) => { const c = e.target.closest('.rcard'); if (c) rvToggle(c); });
$('#rv-approve').addEventListener('click', () => submitReview('approve').catch((e) => toast('批准失败：' + e.message)));
$('#rv-reject').addEventListener('click', () => submitReview('reject').catch((e) => toast('驳回失败：' + e.message)));
$('#rv-refresh').addEventListener('click', () => { loadReview().then(() => toast('已刷新')).catch((e) => toast(e.message)); });

// ── 记忆与行话页（G5）：已生效条目只读 + 搜索 + 疑似重复标黄 + 删除提案 ──
const memState = { tab: 'memory', search: '' };

async function loadMemoryPage() {
  if (memState.tab === 'memory') {
    const r = await api('/api/memory');
    const m = r.data.memory;
    lastGood.memMemory = m;
    if (m.state !== 'ready') {
      $('#mem-strip').innerHTML = '';
      $('#mem-sub').textContent = 'core.md 尚未启用或读取失败';
      $('#mem-list').innerHTML = `<div class="wempty"><div class="na-box"><div class="t">${m.state === 'degraded' ? 'core.md 读取失败' : '她还没形成长期记忆'}</div><div class="d">${esc(m.error ?? '记忆由人工审批积累，不是错误。')}</div></div></div>`;
      return;
    }
    $('#mem-sub').textContent = `已生效 ${m.entries.length} 条 / ${m.usedLines} 行（红线 ${m.maxLines}，超线尾部鱼读不到）${m.pendingProposals ? ` · 删除提案 ${m.pendingProposals} 条待处理` : ''}`;
    $('#mem-strip').innerHTML = `记忆 <b>${m.entries.length}</b> 条 · 疑似重复 <b class="${m.dupIds.length ? 'warn' : ''}">${m.dupIds.length}</b> · 提案待处理 <b>${m.pendingProposals}</b>`;
    const kw = memState.search;
    const rows = m.entries.filter((e) => !kw || e.text.includes(kw) || (e.source || '').includes(kw) || e.date.includes(kw));
    $('#mem-list').innerHTML = rows.map((e) => {
      const dup = m.dupIds.includes(e.id);
      return `<div class="mem-item ${dup ? 'dup' : ''}">
        <div>
          <div class="mi-text">${esc(e.text)}</div>
          <div class="mi-meta"><span>${esc(e.date)}</span>${e.source ? `<span>来源：${esc(e.source)}</span>` : '<span>来源未知</span>'}</div>
          ${dup ? '<div class="mi-dup">疑似与另一条重复（内容互相包含）——考虑删除其一</div>' : ''}
        </div>
        <button class="mi-more" data-kind="memory" data-id="${esc(e.id)}" title="申请删除（进提案，人工执行）">···</button>
      </div>`;
    }).join('') || '<div class="wempty">没有匹配的条目</div>';
  } else if (memState.tab === 'roster') {
    // 名册生效态（2026-11-28 对齐闸门模式）：confirmed 列表 + 下架提案入口
    const r = await api('/api/review/roster');
    const rd = r.data;
    lastGood.memRoster = rd;
    const conf = rd.confirmed ?? { count: 0, items: [] };
    $('#mem-sub').textContent = `名册已转正 ${conf.count} 条（每群注入上限 8 人；candidate 去审阅页批）`;
    $('#mem-strip').innerHTML = `名册 confirmed <b>${conf.count}</b> 条 · 来源群可在条目上看`;
    const kw = memState.search;
    const rows = (conf.items || []).filter((e) => !kw || ((e.nick ?? '') + (e.note ?? '') + (e.source ?? '')).includes(kw));
    $('#mem-list').innerHTML = rows.map((e) => `<div class="mem-item">
      <div>
        <div class="mi-text"><b>${esc(e.nick ?? '(无名)')}</b> — ${esc(e.note ?? '(无备注)')}</div>
        <div class="mi-meta"><span>${{ high: '常在', mid: '偶尔在', low: '少来' }[e.activity] ?? esc(e.activity) ?? '?'}</span>${e.firstSeen ? `<span>首见 ${esc(e.firstSeen)}</span>` : ''}${e.source ? `<span>来源群 ${esc(e.source)}</span>` : ''}</div>
      </div>
      <button class="mi-more" data-kind="roster" data-id="${esc(e.id)}" title="申请下架（进提案，人工执行）">···</button>
    </div>`).join('') || '<div class="wempty">名册还没有已转正条目</div>';
  } else {
    const r = await api('/api/vocab-effective');
    const v = r.data.vocab;
    lastGood.memVocab = v;
    $('#mem-sub').textContent = `已上线 ${v.confirmed.count}/${v.confirmed.max} 条（超员尾部鱼读不到）`;
    $('#mem-strip').innerHTML = `行话 confirmed <b>${v.confirmed.count}</b>/${v.confirmed.max} · 来源群可在条目上看`;
    const kw = memState.search;
    const rows = (v.confirmed.items || []).filter((e) => !kw || (e.id + (e.meaning ?? '') + (e.usage ?? '')).includes(kw));
    $('#mem-list').innerHTML = rows.map((e) => `<div class="mem-item">
      <div>
        <div class="mi-text"><b>${esc(e.id)}</b> — ${esc(e.meaning ?? '(无释义)')}${e.usage ? ' · ' + esc(e.usage) : ''}</div>
        <div class="mi-meta"><span>热度 ${Number(e.seenCount ?? 0)}</span>${e.firstSeen ? `<span>首见 ${esc(e.firstSeen)}</span>` : ''}${e.source ? `<span>来源群 ${esc(e.source)}</span>` : ''}</div>
      </div>
      <button class="mi-more" data-kind="vocab" data-id="${esc(e.id)}" title="申请下架（进提案，人工执行）">···</button>
    </div>`).join('') || '<div class="wempty">没有匹配的条目</div>';
  }
}

$('#mem-list').addEventListener('click', async (e) => {
  if (!e.target.matches('.mi-more')) return;
  const kind = e.target.dataset.kind, id = e.target.dataset.id;
  const verb = kind === 'memory' ? '删除这条记忆' : kind === 'roster' ? '下架这个名册条目' : '下架这个词';
  if (!confirm(`确定为「${id.slice(0, 16)}」申请${verb}吗？\n提案会进入审阅页，你在那里批准后才真删（驳回则什么都不动）。`)) return;
  const reason = prompt('理由（可选，会显示在提案卡片上）：') ?? '';
  try {
    const r = await api('/api/review/propose-remove', { method: 'POST', body: { kind, id, reason } });
    const d = r.data;
    toast(d.recorded ? '已加入审阅队列——去审阅页批准后生效' : ('未入队：' + (d.reason ?? '')));
    loadMemoryPage().catch(() => {});
  } catch (err) {
    toast('提案失败：' + err.message);
  }
});

$('#mem-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  memState.tab = b.dataset.k;
  [...$('#mem-seg').children].forEach((x) => x.classList.toggle('on', x === b));
  loadMemoryPage().catch((e2) => toast(e2.message));
});
$('#mem-search').addEventListener('input', (e) => {
  memState.search = e.target.value.trim();
  // 前端本地过滤（数据已在手），不打服务端
  loadMemoryPage().catch(() => {});
});
$('#mem-refresh').addEventListener('click', () => { loadMemoryPage().then(() => toast('已刷新')).catch((e) => toast(e.message)); });

// ── 配置页（G6）：七组表单 + 两段式（PATCH 预览 → 30s applyToken → 落盘备份）──
const GROUPS = ['白名单与人格', '说多少（限额）', '什么时候醒（作息）', '脑子（模型）', '卫生与门禁', '联网搜索（主人专属）', '出口质量闸'];
const BASE_DEFS = [
  { path: 'allow.groups', label: '群白名单', type: 'qq-list', group: 0, hint: '每行一个群号（5~12 位数字）' },
  { path: 'allow.private', label: '私聊白名单', type: 'qq-list', group: 0, hint: '每行一个 QQ 号，名单外私聊不回' },
  { path: 'ownerQQ', label: '主人 QQ', type: 'string', group: 0 },
  { path: 'botName', label: '她叫什么', type: 'string', group: 0 },
  { path: 'identity.names', label: '她的名字（多档触发）', type: 'str-list', group: 0, hint: '每行一个，长名优先匹配' },
  { path: 'identity.blockPhrases', label: '屏蔽短语（不算叫她）', type: 'str-list', group: 0, hint: '每行一个，如「伊丽莎白女王」' },
  { path: 'patrol.maxDailyWakes', label: '思考额度', type: 'int', unit: '次/天', group: 1, hint: '一批消息送模型看一眼算一次' },
  { path: 'private.maxPerDay', label: '私聊额度', type: 'int', unit: '次/天', group: 1, hint: '独立钱包，与全局各查一遍' },
  { path: 'limits.maxDailyTotal', label: '说话额度', type: 'int', unit: '条/天', group: 1 },
  { path: 'limits.maxRepliesPerMessage', label: '每条消息最多回几条', type: 'int', group: 1 },
  { path: 'limits.maxProactivePerGroupPerMinute', label: '每群每分钟主动上限', type: 'int', group: 1 },
  { path: 'limits.maxRepliesPerGroupPer5Min', label: '每群 5 分钟上限', type: 'int', group: 1 },
  { path: 'limits.maxSegments', label: '单次最多分段', type: 'int', group: 1 },
  { path: 'limits.busyMaxSegments', label: '热闹时分段上限', type: 'int', group: 1 },
  { path: 'limits.maxTotalChars', label: '单次总字数', type: 'int', group: 1 },
  { path: 'patrol.silentHours.start', label: '静默开始', type: 'hhmm', group: 2 },
  { path: 'patrol.silentHours.end', label: '静默结束', type: 'hhmm', group: 2, hint: '群里零唤醒；私聊不受限' },
  { path: 'patrol.minWakeIntervalMs', label: '同群最小间隔', type: 'int', unit: 'ms', group: 2, hint: '@她（必回）豁免此间隔' },
  { path: 'patrol.batchWindowMs', label: '攒批窗口', type: 'int', unit: 'ms', group: 2, hint: '闲聊攒几秒一起回' },
  { path: 'patrol.mustWindowMs', label: '必回短窗', type: 'int', unit: 'ms', group: 2, hint: '@她后多少毫秒内必回' },
  { path: 'patrol.maxBufferPerPeer', label: '每群缓冲上限', type: 'int', unit: '条', group: 2 },
  { path: 'maintenance.pruneAfterMin', label: '清会话窗口', type: 'int', unit: '分钟', group: 2 },
  { path: 'maintenance.activeGraceMin', label: '活跃保护', type: 'int', unit: '分钟', group: 2, hint: '最近有活动的会话不清理' },
  { path: 'patrol.wakeTimeoutMs', label: '唤醒超时', type: 'int', unit: 'ms', group: 2, hint: '单次思考的耐心上限，超时算一次空过' },
  { path: 'bannedWords', label: '禁词', type: 'str-list', group: 4, hint: '每行一个，命中整条丢弃并审计' },
  { path: 'audit.blockPrivateIP', label: '拦内网 IP', type: 'bool', group: 4, hint: '误伤率高（聊路由器会中招），默认关' },
  { path: 'onebot.accessToken', label: 'NapCat 令牌', type: 'secret', group: 4, hint: '显示 **** 时保持原样即不改' },
];

// 模型组（第 4 张卡）按唤醒链路模式生成（2026-12-12 直连）。「聊天模型」在直连时写 glmDirect 段——直接调所选
// 供应商的接口（供应商长什么样见 fish-adapter/wake/providers.mjs，由 /api/config 下发），没有供应商可选，
// 档位认哪些值由档案定；在经 ZCode 时写 patrol.model 段。自检模型属于工具面自检，只在经 ZCode 时存在。
// 哪条链路跑什么（2026-12-13 两任务都直连化后）——直连：群聊唤醒 + 学习 + 写日记，共用同一组供应商 / 密钥 / 模型；
// 经 ZCode：回退链路——切回它时才有聊天 / 学习 / 日记 / 自检四组（任务的 tasks.*Model 那时才生效）。卡片里按这两个小节排，
// 直连画面下「经 ZCode」小节整个不出现（里面没有还生效的组）
const TRANSPORT_DEF = {
  path: 'glmDirect.enabled', label: '唤醒链路', type: 'transport', group: 3,
};
// 这一行两边各是什么，跟着当前选的链路说
const transportHint = (direct) => (direct
  ? '直连：不经 ZCode，直接调所选供应商的接口——群聊唤醒、学习和写日记都走它。经 ZCode：回退链路，学习与日记的 ZCode 模型组只在它上面生效。切换后要点「现在重启适配器」'
  : '直连：不经 ZCode，直接调所选供应商的接口，群聊唤醒、学习和写日记都走它；经 ZCode：回退链路。切换后要点「现在重启适配器」');
// 直连供应商与接口地址：只在直连模式下显示。地址预填所选供应商的默认地址，走中转 / 换端点时才改。
// 老配置没写 provider = 智谱，所以这一项的"原值"缺省按智谱比
const PROVIDER_DEF = {
  path: 'glmDirect.provider', label: '直连供应商', type: 'provider-direct', group: 3, dflt: 'zhipu',
  hint: '预置智谱、DeepSeek、Kimi（按量）、Kimi Code（订阅套餐）；别家 OpenAI 兼容的接口选「自定义」',
};
const BASEURL_DEF = {
  path: 'glmDirect.baseUrl', label: '接口地址', type: 'string', group: 3,
  hint: '一般不用改。必须 https（本机地址可以 http）；只填基址，不带 /chat/completions',
};
// 直连密钥：两种链路模式下都显示——还没填密钥时「直连」是灰的，这行藏起来就成了死局
const KEY_DEF = {
  path: 'glmDirect.apiKey', label: '直连密钥', type: 'secret', veil: true, group: 3,
  hint: '所选直连供应商的 APIKey，群聊唤醒、学习、写日记和联网搜索共用。只存在本机 config.json，页面不回显；预览时会用它实测一次，通过才能应用',
};
const CHAT_TRIO_ZCODE = [
  { path: 'patrol.model.providerId', label: '聊天·供应商', type: 'provider', trio: 'chat', trioLabel: '聊天模型', group: 3, hint: '经 ZCode 链路在用的模型，改它请保持「唤醒链路」选着经 ZCode' },
  { path: 'patrol.model.modelId', label: '聊天·模型', type: 'model', provPath: 'patrol.model.providerId', trio: 'chat', group: 3 },
  { path: 'patrol.model.reasoningLevel', label: '聊天·档位', type: 'enum', values: ['low', 'medium', 'high'], trio: 'chat', group: 3 },
];
// 学习的 ZCode 模型组：只在经 ZCode 时生效（2026-12-13 学习直连化——直连启用后「立即学习」用上面直连那一组，
// 这一组改了没有作用，直连画面里不显示，省得改了半天不生效）
const LEARN_TRIO = [
  { path: 'tasks.learnModel.providerId', label: '学习·供应商', type: 'provider', trio: 'learn', trioLabel: '学习任务模型', group: 3, hint: '「立即学习」按钮用，只在经 ZCode 时生效——直连后学习改用直连那一组；不配走默认 GLM-5.3-Flash/low' },
  { path: 'tasks.learnModel.modelId', label: '学习·模型', type: 'model', provPath: 'tasks.learnModel.providerId', trio: 'learn', group: 3 },
  { path: 'tasks.learnModel.reasoningLevel', label: '学习·档位', type: 'enum', values: ['low', 'medium', 'high'], trio: 'learn', group: 3 },
];
// 日记的 ZCode 模型组：只在经 ZCode 时生效。直连启用后「写今日日记」用上面直连那一组（server.mjs 的日记直连
// 分支），这一组改了没有作用——所以直连模式下不显示，省得改了半天不生效
const DIARY_TRIO = [
  { path: 'tasks.diaryModel.providerId', label: '日记·供应商', type: 'provider', trio: 'diary', trioLabel: '日记任务模型', group: 3, hint: '「写今日日记」按钮用，只在经 ZCode 时生效——直连后日记改用直连那一组；不配走默认 GLM-5.3-Flash/low' },
  { path: 'tasks.diaryModel.modelId', label: '日记·模型', type: 'model', provPath: 'tasks.diaryModel.providerId', trio: 'diary', group: 3 },
  { path: 'tasks.diaryModel.reasoningLevel', label: '日记·档位', type: 'enum', values: ['low', 'medium', 'high'], trio: 'diary', group: 3 },
];
const SELFCHECK_TRIO = [
  { path: 'tasks.selfCheckModel.providerId', label: '自检·供应商', type: 'provider', trio: 'selfcheck', trioLabel: '自检模型', group: 3, hint: '每小时工具面自检用；不配跟随聊天模型，改完下个自检周期生效（无需重启）' },
  { path: 'tasks.selfCheckModel.modelId', label: '自检·模型', type: 'model', provPath: 'tasks.selfCheckModel.providerId', trio: 'selfcheck', group: 3 },
  { path: 'tasks.selfCheckModel.reasoningLevel', label: '自检·档位', type: 'enum', values: ['low', 'medium', 'high'], trio: 'selfcheck', group: 3 },
];
// 直连的聊天组：[供应商名（静态）| 模型 | 档位]，随当前供应商的档案生成。智谱 / DeepSeek 按档案认 low / high / max；
// 自定义端点各家写法不同、传错有的直接拒绝，所以不传档位——档位格是静态的，模型名手填。
// 这一组建连学习、日记一起供（2026-12-13 两任务直连化）。学习 / 日记的请求体已按供应商档案拼（与唤醒同一份档案：
// DeepSeek 带流式用量，自定义只发最稳的基本字段、JSON 输出靠解析层兜底）——但真实验证过的仍只有智谱，照实说
function chatTrioDirect(P = currentProvider()) {
  const custom = P.id === 'custom';
  const diaryNote = P.id === 'zhipu' ? ''
    : custom ? '。学习与日记对这家只发最稳的基本参数、还没验证过'
      : '。学习与日记直连还没在这家验证过，换过来后各点一次按钮确认';
  return [
    {
      path: 'glmDirect.model', label: '直连·模型', type: 'model-direct', trio: 'chat', trioLabel: '聊天 · 学习 · 日记', group: 3,
      lead: custom ? '自定义直连' : `${directName(P.id)}直连`,
      hint: `群聊唤醒、「立即学习」、「写今日日记」共用这一组：聊天改完要重启适配器，学习与日记不用、下次点按钮就按新配置走${diaryNote}`,
      // 模型格的悬停说明（原来写在这行标签下，那块位置让给上面这句"谁在用"）
      note: custom
        ? '填对方文档里的模型名（「拉取模型列表」问得到的会变成可选的建议）'
        : '下拉是维护的清单（带价格档）；「拉取模型列表」向接口要最新的。清单外的模型也能用，存不存得进去由保存前的实测说了算',
    },
    P.effortParam
      ? { path: 'glmDirect.reasoningEffort', label: '直连·档位', type: 'enum', values: P.efforts ?? [], trio: 'chat', group: 3 }
      : { path: 'glmDirect.reasoningEffort', label: '直连·档位', type: 'static', text: '跟随服务端默认', title: '自定义端点各家写法不同，不传档位', trio: 'chat', group: 3 },
  ];
}
const chatTrio = (direct) => (direct ? chatTrioDirect() : CHAT_TRIO_ZCODE);
// 当前唤醒链路模式下生效的字段表：直连多出供应商 / 地址两行，聊天组随模式换；学习 / 日记 / 自检的 ZCode 组只在经 ZCode 时有。
// 联网搜索组两种模式下都在：它在经 ZCode 时用不了，但配置可以留着（切回直连并重启后生效）。出口质量闸组与链路无关
const fieldDefs = (direct) => (direct
  ? [...BASE_DEFS, TRANSPORT_DEF, PROVIDER_DEF, BASEURL_DEF, KEY_DEF, ...chatTrioDirect(), ...searchDefs(), ...guardDefs()]
  : [...BASE_DEFS, TRANSPORT_DEF, KEY_DEF, ...CHAT_TRIO_ZCODE, ...LEARN_TRIO, ...DIARY_TRIO, ...SELFCHECK_TRIO, ...searchDefs(), ...guardDefs()]);

// ── 联网搜索组（第 6 张卡，2026-12-19 主人专属）：开关 / 搜索走哪家 / 搜索密钥 / 搜索引擎 / 额度 ──
// 授权由适配器按发送者号判定（整批都是主人发的那一轮才带工具），页面上只管开关、走哪家、密钥与额度。
// 2026-12-19 晚搜索与对话分家：search.provider 选一家（'chat' = 跟随对话供应商，老配置没写就是这个），search.apiKey 是
// 搜索专用的密钥（留空：与对话同一家就回落到对话密钥）。档案来自 /api/config 下发的 searchProviders（与适配器共用一份）；
// 跟随时用的是对话供应商档案里的 search 子档案。引擎行与密钥行各在自己的槽位里——换了搜索服务商 / 对话供应商 / 链路就重画
// 开关、走哪家、引擎都带缺省值：老配置没写 search 段时，页面不该凭空多出一条 diff
const SEARCH_GROUP = 5;
const SEARCH_FOLLOW = 'chat'; // search.provider 没填 = 跟随对话供应商（与适配器 wake/providers.mjs 的 SEARCH_FOLLOW 同值）
const SEARCH_PROVIDER_PATH = 'search.provider';
const SEARCH_KEY_PATH = 'search.apiKey';
const SEARCH_ENGINE_PATH = 'search.engine';
// 页面上当前选的搜索服务商：没显式切过就是配置里的那个（没写 / 空串 = 跟随）；写了清单外的也按跟随画
function currentSearchProviderId() {
  const raw = cfgState.viewSearchProvider ?? String(cfgState.original?.search?.provider ?? '');
  const id = raw || SEARCH_FOLLOW;
  return id === SEARCH_FOLLOW || cfgState.searchProviders?.[id] ? id : SEARCH_FOLLOW;
}
// 当前生效的搜索档案：另选一家时是那家的；跟随时是对话供应商档案里的 search（自定义端点没有 → null）
function currentSearchProfile() {
  const id = currentSearchProviderId();
  if (id !== SEARCH_FOLLOW) return cfgState.searchProviders?.[id] ?? null;
  return currentProvider().search ?? null;
}
// 两家的搜索是不是用同一家的密钥（智谱普通接口与编码套餐通用智谱密钥）
const sameKeyFamily = (a, b) => Boolean(a?.keyFrom && b?.keyFrom && a.keyFrom.some((k) => b.keyFrom.includes(k)));
// 索引固定：renderSearchCard 与各 refresh 函数按下标取——[0] 开关 [1] 走哪家 [2] 密钥 [3] 引擎 [4..6] 额度
function searchDefs() {
  const P = currentProvider();
  const SP = currentSearchProfile();
  const cur = currentSearchProviderId();
  const labels = { [SEARCH_FOLLOW]: `跟随对话供应商（${directName(P.id)}${P.search ? '' : '，没有搜索接口'}）` };
  for (const [id, sp] of Object.entries(cfgState.searchProviders ?? {})) labels[id] = sp.label;
  const keyRow = cur === SEARCH_FOLLOW
    ? { path: SEARCH_KEY_PATH, label: '搜索密钥', type: 'static', text: '用对话密钥', title: '跟随对话供应商时，搜索用「直连密钥」那一把', group: SEARCH_GROUP }
    : { path: SEARCH_KEY_PATH, label: '搜索密钥', type: 'secret', veil: true, group: SEARCH_GROUP,
        hint: SP?.keyFrom?.includes(currentProviderId()) ? '留空就用对话密钥（这家与对话同一家）；填了就用这把。预览时会用它真搜一次' : '这家与对话不是同一家，必须填它的密钥。预览时会用它真搜一次' };
  const engine = !SP
    ? { path: SEARCH_ENGINE_PATH, label: '搜索引擎', type: 'static', text: '没有搜索接口', title: `跟随对话供应商，但「${P.label}」没有搜索接口——在上面另选一家`, group: SEARCH_GROUP }
    : SP.engines?.length
      ? { path: SEARCH_ENGINE_PATH, label: '搜索引擎', type: 'enum', values: SP.engines, group: SEARCH_GROUP, dflt: SP.engineDefault ?? SP.engines[0], hint: SP.priceNote ?? '',
          // 编码套餐的引擎是工具名，下拉里带上中文说明
          labels: SP.kind === 'mcp' ? Object.fromEntries(SP.engines.map((e) => [e, `${SP.tools?.[e]?.label ?? ''}（${e}）`])) : undefined }
      : { path: SEARCH_ENGINE_PATH, label: '搜索引擎', type: 'static', text: `${SP.label}（没有引擎可选）`, title: SP.priceNote ?? '', group: SEARCH_GROUP };
  return [
    { path: 'search.enabled', label: '联网搜索', type: 'bool', group: SEARCH_GROUP, dflt: false, hint: '只有主人 QQ 触发的轮次才带搜索工具——群友说什么都搜不了' },
    { path: SEARCH_PROVIDER_PATH, label: '搜索走哪家', type: 'enum', values: [SEARCH_FOLLOW, ...Object.keys(cfgState.searchProviders ?? {})], labels, group: SEARCH_GROUP, dflt: SEARCH_FOLLOW,
        hint: SP ? `${SP.priceNote ?? ''}${SP.note ? `；${SP.note}` : ''}` : '对话供应商没有搜索接口——在这里另选一家' },
    keyRow,
    engine,
    { path: 'search.maxPerDay', label: '搜索额度', type: 'int', unit: '次/天', group: SEARCH_GROUP, hint: '不填按 20' },
    { path: 'search.maxPerWake', label: '每轮最多搜', type: 'int', unit: '次', group: SEARCH_GROUP, hint: '一批消息送模型看一眼算一轮；不填按 1' },
    { path: 'search.maxResults', label: '每次取几条', type: 'int', unit: '条', group: SEARCH_GROUP, hint: '只回摘要，不带链接；不填按 5' },
  ];
}
// 运行态里"走哪家"的显示名（/stats.patrol.search.provider）
function searchProviderName(id) {
  if (!id || id === SEARCH_FOLLOW) return '跟随对话供应商';
  return cfgState.searchProviders?.[id]?.label ?? id;
}
// 卡片顶部的说明：规则一句话 + 适配器此刻的搜索状态（cfgState.patrol.search，离线读不到就只说规则）
function searchCardNote() {
  const style = 'padding:8px 14px 0;font-size:10.5px;line-height:1.6;color:var(--mute)';
  const rule = '规则：一批消息<b>全部</b>是主人发的，这一轮她才能搜（私聊主人天然满足）；夹着群友的话就不给。搜不搜、搜什么由她判断，查询词发出前过审计，结果只回摘要不带链接。她用的聊天模型要支持函数调用。';
  const s = cfgState.patrol?.search;
  if (!s) return `<div style="${style}">${rule}</div>`;
  const where = s.provider ? `，走${esc(searchProviderName(s.provider))}${s.keySource === 'search' ? '（独立密钥）' : s.keySource === 'chat' ? '（对话密钥）' : ''}` : '';
  let run;
  if (!s.enabled) run = '<b>未开启</b>';
  else if (!s.usable) run = `<b style="color:var(--err)">已开启但没生效</b>${where}：${esc(s.reason ?? '原因未知')}（多半是改完没重启适配器）`;
  else if (s.paused) run = `<b style="color:var(--warn)">已暂停</b>${where} · ${esc(s.pauseReason ?? '')}。充值或开通后重启适配器可立即恢复，不然到期自动再试一次`;
  else run = `<b style="color:var(--ok)">运行中</b>${where} · 今日已搜 ${s.today ?? 0} 次${s.lastError ? ` · <span style="color:var(--err)">最近一次出错：${esc(s.lastError)}</span>` : ''}`;
  return `<div style="${style}">${rule}<br>适配器当前：${run}</div>`;
}
// 总览页队列侧栏里的搜索状态（开关打开时才占一行）
function queueSearchText(s) {
  const where = searchProviderName(s.provider);
  if (!s.usable) return `<span style="color:var(--err)">没生效 · ${esc(s.reason ?? '')}</span>`;
  if (s.paused) return `${esc(where)} · <span style="color:var(--warn)">已暂停 · ${esc(String(s.pauseReason ?? '').replace(/^搜索已暂停到 /, '到 '))}</span>`;
  return `${esc(where)} · 可用 · 今日 ${s.today ?? 0} 次${s.lastError ? ' · <span style="color:var(--err)">最近一次出错</span>' : ''}`;
}
// 唤醒记录上的搜索标记：这一轮带没带工具（searchGranted）、真的搜了几次（search）
const searchBadge = (r) => (r.searchGranted
  ? `<span class="bdg search" title="${r.search ? `这一轮她搜了 ${r.search} 次` : '这一轮她可以搜索（主人触发），她没有用'}">${r.search ? `搜 ${r.search}` : '可搜'}</span>`
  : '');

// ── 出口质量闸组（第 7 张卡，2026-12-23）：判定留痕 / 旁路改稿 / 最多改几遍 ──
// 三项都是适配器现读配置的（wake/reply-guard.mjs）：应用后即时生效，不用重启——与其余字段的"重启后生效"不同，
// 应用后的横幅与服务端的提示都按这个口径说（见 applyConfig 与 server.mjs 的 apiPatchConfig）。规则表本身不在这里改
const GUARD_GROUP = 6;
// 三项都带缺省值：老配置没写 replyGuard 段是常态（判定不写 = 开，改稿不写 = 关，遍数不写 = 2）——页面按缺省值画、
// 也按缺省值比，不该凭空多出一条 diff；更不能把"判定（实际开着）"画成没勾
function guardDefs() {
  return [
    { path: 'replyGuard.enabled', label: '判定留痕', type: 'bool', group: GUARD_GROUP, dflt: true,
      hint: '回复发出前过一遍规则表（纯正则，零 token），命中只留痕、不改动回复。关了连改稿也不跑' },
    { path: 'replyGuard.rewrite.enabled', label: '旁路改稿', type: 'bool', group: GUARD_GROUP, dflt: false,
      hint: '命中规则的回复另发一次改稿请求（用她自己的内胆，按量计费，每日最多 50 次），改不动就原样发。应用后即时生效' },
    { path: 'replyGuard.rewrite.maxAttempts', label: '最多改几遍', type: 'int', unit: '遍', group: GUARD_GROUP, dflt: 2,
      hint: '1~3，不填按 2。每遍改完重新判定，改干净就停' },
  ];
}
// 卡片顶部的说明：规则一句话 + 适配器此刻认的开关（/stats 里的 replyGuard，现读配置）。运行态是"开关真的生效了"的凭据：
// 适配器在线却没有这个字段 = 跑的还是没带这次更新的代码，要先重启才认这里的开关
function guardCardNote() {
  const style = 'padding:8px 14px 0;font-size:10.5px;line-height:1.6;color:var(--mute)';
  const rule = '她的回复发出去之前先过一遍规则表：人设雷点、烂梗、链接、长句、群管家腔，外加出厂保险 5 条。判定是纯正则、零 token，命中只留痕（fish-adapter/logs/reply-guard.jsonl），不改动回复。';
  const g = cfgState.guard;
  let run;
  if (!g?.online) run = '适配器离线——连上后显示';
  else if (!g.stats) run = '<b style="color:var(--warn)">适配器还没重启加载这次更新的代码</b>——这里的开关要重启适配器后才认';
  else {
    const s = g.stats;
    const on = (v, text) => `<b style="color:${v ? 'var(--ok)' : 'var(--mute)'}">${text}</b>`;
    run = `判定 ${on(s.enabled === true, s.enabled === true ? '开' : '关')} · 改稿 ${on(s.rewrite?.enabled === true, s.rewrite?.enabled === true ? `开（最多 ${s.rewrite.maxAttempts} 遍）` : '关')} · 今日已改稿 ${s.todayRewrites ?? 0} 次`;
  }
  return `<div style="${style}">${rule}<br>适配器当前：${run}</div>`;
}
function renderGuardCard() {
  return `<div class="cfg-card" id="cfg-card-guard">
    <div class="card-head"><h2>${GROUPS[GUARD_GROUP]}</h2></div>
    <div>${guardCardNote()}</div>
    <div class="cfg-body">
      ${guardDefs().map((f) => renderRow([f], { [f.path]: getPath(cfgState.original, f.path) ?? f.dflt })).join('')}
    </div>
  </div>`;
}

const cfgState = { baseVersion: null, original: null, pending: null, models: [], providers: {}, fetched: null, viewProvider: null, baseUrl: null, switchedTo: null, defs: [], patrol: null, searchProviders: {}, viewSearchProvider: null, searchKeyClear: false, searchEngineDraft: undefined, guard: null }; // pending = PATCH 预览返回；models = /api/models；providers = 直连供应商档案（/api/config 下发，与适配器共用同一份）；fetched = 「拉取模型列表」问到的 {provider, models}；viewProvider = 页面当前按哪个供应商渲染（null = 配置里的那个）；baseUrl = 页面上的接口地址（null = 配置里的）；switchedTo = 本次在页面上切过去的供应商（提示用）；defs = 当前模式下的字段表；patrol = 适配器上报的巡逻状态；searchProviders = 搜索供应商档案（/api/config 下发）；viewSearchProvider = 页面当前选的搜索服务商（null = 配置里的那个）；searchKeyClear = 换了密钥归属不同的一家后，密钥框被清空、要把"清空"一起提交；searchEngineDraft = 换过家之后引擎行显示的值（undefined = 按配置原值）；guard = 适配器此刻认的出口质量闸开关（{ online, stats }，stats = /stats 的 replyGuard，适配器没带这次代码时为 null）
// 各链路模式下聊天模型组、自检模型组、日记 ZCode 组的未应用修改（值 = 当时表单里的字符串）：切到另一条链路看一眼再切回来，不改丢。
// 直连的聊天组按供应商各存一份（'direct:zhipu' / 'direct:deepseek' / 'direct:custom'）——各家的模型名不通用，不能跨家保留
const modelDraft = { zcode: null, selfcheck: null, diary: null, learn: null };
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
// 档案没下发时的兜底：按自定义的形态处理（模型手填、不传档位），不至于整页报错
const PROVIDER_FALLBACK = { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', efforts: [], effortDefault: '', models: [] };
// 页面当前按哪个供应商渲染：没显式切过就是配置里的那个（没写 = 智谱）；写了不认识的按自定义——与适配器同一口径
function currentProviderId() {
  const id = cfgState.viewProvider ?? cfgState.original?.glmDirect?.provider ?? 'zhipu';
  return cfgState.providers[id] ? id : 'custom';
}
const currentProvider = () => cfgState.providers[currentProviderId()] ?? PROVIDER_FALLBACK;
const draftKey = (direct) => (direct ? `direct:${currentProviderId()}` : 'zcode');
// 从表单读一组字段的当前值（不存在的元素不读——比如自定义供应商时档位格是静态的）
function readDraft(defs) {
  const draft = {};
  for (const f of defs) {
    const el = document.querySelector(`[data-path="${CSS.escape(f.path)}"]`);
    if (el) draft[f.path] = el.value;
  }
  return draft;
}

// provider/model 联动下拉的 options（列表拉不到时回退手填）
function providerOptions(cur) {
  const list = cfgState.models;
  if (!list.length) return null;
  // 订阅型（account:）条目：ZCode 无头会话运行时不装载账号型 provider（实测 modelUnavailable），置灰留位——
  // 未来 ZCode 无头支持后 option 恢复可选即自动可用
  const label = (p) => p.plan ? `${esc(p.name)} · 订阅🎫（无头会话暂不可用）` : `${esc(p.name)}（${esc(p.providerId)}）`;
  const opts = list.map((p) => `<option value="${esc(p.providerId)}" ${p.providerId === cur ? 'selected' : ''} ${p.plan ? 'disabled' : ''}>${label(p)}</option>`).join('');
  return cur && !list.some((p) => p.providerId === cur)
    ? `<option value="${esc(cur)}" selected>${esc(cur)}（当前值，不在列表）</option>` + opts
    : `<option value="">（选择供应商）</option>` + opts;
}
function modelOptions(cur, provIdOverride, provPath) {
  // 联动源优先级：显式传入 > DOM 里同 provPath 的供应商下拉（用户刚换、config 未落的场景）
  const pp = provPath ?? 'patrol.model.providerId';
  const provId = provIdOverride ?? document.querySelector(`[data-path="${CSS.escape(pp)}"]`)?.value ?? '';
  const p = cfgState.models.find((x) => x.providerId === provId);
  const models = p ? p.models : [];
  if (!cfgState.models.length) return null;
  const opts = models.map((m) => `<option value="${esc(m)}" ${m === cur ? 'selected' : ''}>${esc(m)}</option>`).join('');
  return cur && !models.includes(cur)
    ? `<option value="${esc(cur)}" selected>${esc(cur)}（当前值，不在该供应商列表）</option>` + opts
    : opts;
}
// 直连链路的模型下拉：当前供应商的档案清单在前（带价格档与说明）；「拉取模型列表」问到的、清单里没有的名字
// 追加在后（按忽略大小写去重——智谱的接口给的是小写，清单写的是 GLM-5.3-Flash，同一个模型不该出现两次）。
// 自定义端点没有清单 → 返回 null，由 fieldInput 给手填输入框。当前值不在清单里时保留为"当前值"选项——
// 清单外的模型仍能用，存不存得进去由保存前的实测说了算
function directModelOptions(cur) {
  const P = currentProvider();
  if (P.id === 'custom') return null;
  const known = P.models ?? [];
  const asked = cfgState.fetched?.provider === P.id ? cfgState.fetched.models : [];
  const listed = new Set(known.map((m) => m.id.toLowerCase()));
  const list = [...known, ...asked.filter((id) => !listed.has(id.toLowerCase())).map((id) => ({ id }))];
  if (!list.length) return null;
  const opts = list.map((m) => `<option value="${esc(m.id)}" ${m.id === cur ? 'selected' : ''} title="${esc(m.note ?? '')}">${esc(m.id)}${m.tier ? ` · ${esc(m.tier)}` : ''}</option>`).join('');
  const names = list.map((m) => m.id);
  if (cur && !names.includes(cur)) return `<option value="${esc(cur)}" selected>${esc(cur)}（当前值，不在清单）</option>` + opts;
  return (cur ? '' : `<option value="" selected>（选择模型）</option>`) + opts;
}
// 某个直连模型支持的档位：档案里这个模型的 > 供应商档案的。自定义端点不传档位，不会走到这里
function effortsForModel(modelId) {
  const P = currentProvider();
  return P.models?.find((m) => m.id === modelId)?.efforts ?? P.efforts ?? ['low', 'high', 'max'];
}
// 换了直连的模型：档位下拉换成该模型支持的那几档，当前档位不在其中就落到第一档
function refreshEffortOptions() {
  const sel = document.querySelector('[data-path="glmDirect.reasoningEffort"]');
  if (!sel || sel.tagName !== 'SELECT') return;
  const efforts = effortsForModel(document.querySelector('[data-path="glmDirect.model"]')?.value);
  const cur = sel.value;
  sel.innerHTML = efforts.map((x) => `<option value="${x}" ${x === cur ? 'selected' : ''}>${x}</option>`).join('');
  if (!efforts.includes(cur)) sel.value = efforts[0];
}
// 直连密钥算不算已填：已保存的（接口回的是掩码 ****），或者本页密钥框里刚填了别的值。
// 例外——页面上换了供应商：配置里只有一把密钥，是上一家的，服务端不会把它发给新供应商（发了就收不回来）。
// 这时"已保存"不算数，必须新填这家的
function directKeyOk() {
  const typed = document.querySelector('[data-path="glmDirect.apiKey"]')?.value?.trim();
  if (typed && typed !== '****') return true;
  if (providerSwitched()) return false;
  return cfgState.original?.glmDirect?.apiKey === '****';
}
// 配置里的供应商（没写 = 智谱；写了清单里没有的按自定义，与适配器同一口径）
const configProviderId = () => {
  const id = cfgState.original?.glmDirect?.provider ?? 'zhipu';
  return cfgState.providers[id] ? id : 'custom';
};
// 页面上的供应商和配置里的已经不是同一家
const providerSwitched = () => currentProviderId() !== configProviderId();
// 密钥行右侧的状态字：换了供应商之后"已保存"的是上一家的密钥——说清楚，免得以为直接预览就行
function refreshKeyStat() {
  const el = document.querySelector('.frow[data-row="glmDirect.apiKey"] .kstat');
  if (!el) return;
  const typed = document.querySelector('[data-path="glmDirect.apiKey"]')?.value?.trim();
  el.textContent = typed && typed !== '****' ? '将用新填的密钥'
    : providerSwitched() ? '已保存的是上一家的密钥——请换成这家的'
      : (cfgState.original?.glmDirect?.apiKey === '****' ? '已保存：保持 **** 即不改' : '未填');
}
// 在密钥框里打字后，「直连」可能从不可选变成可选（或反过来）：只在可选状态真变了时重画唤醒链路那一行。
// 密钥行自己不动——重画会把正在输入的内容冲掉
function refreshTransportRow() {
  const radio = document.querySelector('input[name="glmDirect.enabled"][value="direct"]');
  if (!radio || radio.disabled === !directKeyOk()) return;
  $('#cfg-transport-slot').innerHTML = renderRow([TRANSPORT_DEF]);
  collectPatch();
}

function fieldInput(def, val, providerId) {
  const v = val == null ? '' : val;
  const name = `data-path="${esc(def.path)}"`;
  if (def.type === 'bool') {
    return `<div class="bool-row"><input type="checkbox" ${name} ${v === true ? 'checked' : ''}><span>${v === true ? '开' : '关'}</span></div>`;
  }
  if (def.type === 'transport') {
    const on = v === true;
    // 两条链路各自的"能启动"前提，与服务端落盘前的校验同一口径。密钥：已保存的（接口回的是掩码）或本页刚填的
    const keyOk = directKeyOk();
    const cliOk = Boolean(cfgState.original?.patrol?.cliPath);
    const opt = (value, text, ok, why) => {
      const sel = (value === 'direct') === on;
      return `<label class="${sel ? 'on' : ''}${ok ? '' : ' off'}"${ok ? '' : ` title="${esc(why)}"`}><input type="radio" name="${esc(def.path)}" data-path="${esc(def.path)}" value="${value}" ${sel ? 'checked' : ''} ${ok ? '' : 'disabled'}>${text}</label>`;
    };
    // 直连的是哪家由下面的「直连供应商」一行决定，这里只写"直连"——适配器实际上在跑的那家显示在右侧
    const whyNoKey = providerSwitched() ? '换了直连供应商：先在下面「直连密钥」里填这家的密钥，这里才可以选' : '还没填直连密钥——在下面「直连密钥」里填好，这里才可以选';
    return `<div class="tpick"><div class="seg">${opt('direct', '直连', keyOk, whyNoKey)}${opt('zcode', '经 ZCode', cliOk, 'config.json 的 patrol.cliPath 没填——经 ZCode 链路需要它')}</div><span class="t-now">适配器当前：${transportText(cfgState.patrol)}</span></div>`;
  }
  if (def.type === 'enum') {
    // labels：选项的显示文案（值仍是原值）——搜索引擎这种值是英文标识的，给人看的是中文说明
    return `<select ${name}>${def.values.map((x) => `<option value="${esc(x)}" ${x === v ? 'selected' : ''}>${esc(def.labels?.[x] ?? x)}</option>`).join('')}</select>`;
  }
  if (def.type === 'provider') {
    const opts = providerOptions(v);
    return opts == null ? `<input type="text" ${name} value="${esc(v ?? '')}">` : `<select ${name}>${opts}</select>`;
  }
  if (def.type === 'model') {
    const opts = modelOptions(v, providerId, def.provPath);
    return opts == null ? `<input type="text" ${name} value="${esc(v ?? '')}">` : `<select ${name}>${opts}</select>`;
  }
  if (def.type === 'provider-direct') {
    // 供应商下拉 + 「拉取模型列表」。写了清单里没有的 provider（手改配置）保留为"当前值"选项，看得见、也换得掉
    const cur = v || 'zhipu';
    const opts = Object.values(cfgState.providers).map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
    const extra = cfgState.providers[cur] ? '' : `<option value="${esc(cur)}" selected>${esc(cur)}（当前值，不在列表）</option>`;
    return `<div class="provrow"><select ${name}>${extra}${opts}</select><button type="button" class="btn sm" data-act="fetch-direct-models" title="向接口要这家支持的模型清单（对方提供 /models 才行；这一步会把直连密钥发往接口地址）">拉取模型列表</button></div>`;
  }
  if (def.type === 'static') {
    return `<div class="static" title="${esc(def.title ?? '')}">${esc(def.text ?? v)}</div>`;
  }
  if (def.type === 'model-direct') {
    const opts = directModelOptions(v);
    if (opts != null) return `<select ${name}>${opts}</select>`;
    // 自定义端点：模型名手填。拉取到的模型挂在输入建议上——能从里面选，也能填清单外的
    const mine = cfgState.fetched?.provider === currentProviderId() ? cfgState.fetched.models : [];
    const list = mine.length ? `<datalist id="direct-model-list">${mine.map((m) => `<option value="${esc(m)}">`).join('')}</datalist>` : '';
    return `<input type="text" ${name} ${mine.length ? 'list="direct-model-list"' : ''} value="${esc(v ?? '')}" placeholder="填对方的模型名" autocomplete="off" spellcheck="false">${list}`;
  }
  if (def.type === 'qq-list' || def.type === 'str-list') {
    return `<textarea ${name} placeholder="${esc(def.hint ?? '')}">${esc(Array.isArray(v) ? v.join('\n') : v)}</textarea>`;
  }
  if (def.type === 'secret') {
    if (!def.veil) return `<input type="text" ${name} value="${esc(v || '****')}" autocomplete="off">`;
    // 密钥输入（veil）：遮住显示，不让浏览器当密码记下来。值只会从页面流向服务端——接口回的永远是掩码 ****
    const saved = v === '****';
    return `<div class="keyrow"><input type="password" ${name} value="${esc(v)}" autocomplete="new-password" spellcheck="false" placeholder="${saved ? '' : '粘贴 APIKey'}"><span class="kstat">${saved ? '已保存：保持 **** 即不改' : '未填'}</span></div>`;
  }
  if (def.type === 'hhmm') {
    return `<input type="text" ${name} value="${esc(v)}" placeholder="HH:MM">`;
  }
  if (def.path === BASEURL_DEF.path) {
    // 配置里没写地址（老配置）时预填所选供应商的默认地址——输入框里显示的就是实际会用的那个
    const dflt = currentProvider().baseUrl ?? '';
    return `<input type="text" ${name} value="${esc(v || dflt)}" placeholder="${esc(dflt || 'https://…（只填基址）')}" spellcheck="false">`;
  }
  return `<input type="${def.type === 'int' ? 'number' : 'text'}" ${name} value="${esc(v)}">`;
}

// 渲染：trio 标记的字段聚合成一行（供应商/模型/档位），其余一字段一行。
// 值一律取 cfgState.original；带草稿的字段（聊天组、自检组）取草稿——切过链路再切回来，没应用的修改还在
function renderRow(fields, draft) {
  const cfg = cfgState.original;
  const valOf = (f) => (draft && f.path in draft ? draft[f.path] : getPath(cfg, f.path));
  const provOf = (f) => (f.provPath ? { path: f.provPath } : { path: 'patrol.model.providerId' });
  // 直连档位的可选值跟着同一行的模型走（草稿里改过的模型也算）
  const modelField = fields.find((x) => x.path === 'glmDirect.model');
  const withEfforts = (f) => (modelField && f.path === 'glmDirect.reasoningEffort' ? { ...f, values: effortsForModel(valOf(modelField)) } : f);
  // 格子的悬停说明：字段带 note 用 note（比如直连模型格——"下拉从哪来"的话从标签下挪到了这里），没有就用字段名
  const cell = (f) => `<div class="trio-cell" title="${esc(f.note ?? f.label)}">${fieldInput(withEfforts(f), valOf(f), valOf(provOf(f)))}</div>`;
  if (fields[0].trio) {
    const head = fields.find((x) => x.trioLabel) ?? fields[0];
    return `<div class="frow" data-row="${esc(fields[0].path)}">
      <div class="flabel">${esc(head.trioLabel ?? fields[0].label)}${head.hint ? `<small>${esc(head.hint)}</small>` : ''}</div>
      <div class="trio">${head.lead ? `<div class="trio-cell"><div class="static" title="直连的是哪家，在上面「直连供应商」一行里选；这里直接写这家的模型名">${esc(head.lead)}</div></div>` : ''}${fields.map(cell).join('')}</div>
    </div>`;
  }
  const f = fields[0];
  return `<div class="frow" data-row="${esc(f.path)}">
    <div class="flabel">${f.label}${f.unit ? ` <span class="unit">(${f.unit})</span>` : ''}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</div>
    <div>${fieldInput(f, valOf(f), valOf(provOf(f)))}</div>
  </div>`;
}
// 一组字段 → 行列表：trio 组整行渲染一次（成员一起传），其余一字段一行
function groupRows(gi) {
  const rows = [];
  for (const f of cfgState.defs.filter((x) => x.group === gi)) {
    if (f.trio) {
      if (!rows.some((r) => r[0].trio === f.trio)) rows.push(cfgState.defs.filter((x) => x.trio === f.trio));
      continue;
    }
    rows.push([f]);
  }
  return rows;
}
function renderCard(gi) {
  if (gi === SEARCH_GROUP) return renderSearchCard();
  if (gi === GUARD_GROUP) return renderGuardCard();
  return `<div class="cfg-card">
    <div class="card-head"><h2>${GROUPS[gi]}</h2></div>
    <div class="cfg-body">${groupRows(gi).map((r) => renderRow(r)).join('')}</div>
  </div>`;
}
// 联网搜索卡：顶部说明 + 开关、走哪家、密钥行、引擎行、三个额度。密钥行与引擎行各在自己的槽位里——换了搜索服务商、
// 对话供应商或链路，这两行跟着变（refreshSearchRows 重画它们）
function renderSearchCard() {
  const defs = searchDefs();
  return `<div class="cfg-card" id="cfg-card-search">
    <div class="card-head"><h2>${GROUPS[SEARCH_GROUP]}</h2></div>
    <div id="cfg-search-note-slot">${searchCardNote()}</div>
    <div class="cfg-body">
      ${renderRow([defs[0]])}
      ${renderRow([defs[1]])}
      <div id="cfg-search-key-slot">${renderRow([defs[2]])}</div>
      <div id="cfg-search-engine-slot">${renderRow([defs[3]])}</div>
      ${renderRow([defs[4]])}
      ${renderRow([defs[5]])}
      ${renderRow([defs[6]])}
    </div>
  </div>`;
}
// 模型卡片：唤醒链路切换在最上面，底下按链路分两个小节——「直连」（供应商 / 地址 / 密钥 / 聊天 · 学习 · 日记）和
// 「经 ZCode」（聊天 / 学习 / 日记 / 自检），哪一组走哪条链路一眼分得清。随链路变的几个槽位见 switchTransport
// （只换槽位，密钥行不动）。供应商 / 地址两行只在直连时有，放在单独的槽位里——换供应商时整段重画
// （switchProvider：地址跟着换、提示跟着换）。直连画面下「经 ZCode」小节整个不出现（直连时 ZCode 侧没有还生效的组）
const MODEL_NOTE = '下拉里带「订阅🎫」的条目（Start Plan 等）已列出但置灰：ZCode 的无头任务/巡逻会话暂不装载账号型订阅模型（2026-11-21 实测 modelUnavailable，刷新 registry 与 --surface desktop 均无效）——官方开放后置灰自动解除。当前请从按量条目选择。直连的模型下拉不受此限——它不经 ZCode。';
// 一个小节标题：链路名 + 一条线 + 线尾一句"这条链路管哪些事"
const subhead = (text, use, on) => `<div class="subhead${on ? ' on' : ''}">${esc(text)}<span class="use">${esc(use)}</span></div>`;
// 卡片顶部的 ZCode 订阅条目长说明：只在经 ZCode 的画面——四组都是 ZCode 的模型下拉，才用得上这一段
const topNote = (direct) => (direct ? '' : `<div style="padding:8px 14px 0;font-size:10.5px;color:var(--mute);line-height:1.6">${MODEL_NOTE}</div>`);
const hasZcode = () => Boolean(cfgState.original?.patrol?.cliPath);
function subheads(direct) {
  return {
    direct: subhead('直连', direct ? '群聊唤醒 · 学习 · 写日记' : '未启用——备好密钥，切过去就能用', direct),
    zcode: direct ? '' : subhead('经 ZCode', '群聊唤醒 · 学习 · 写日记 · 自检', true),
  };
}
// 唤醒链路那一行：说明跟着页面上选的链路走，选中态也按页面上的来（切过还没应用时不弹回配置里的值）
const transportRow = () => renderRow([{ ...TRANSPORT_DEF, hint: transportHint(radioDirect()) }], { [TRANSPORT_DEF.path]: radioDirect() });
// 页面上选的是不是直连（单选还没画出来时按 false 算）
const radioDirect = () => document.querySelector(`input[name="${CSS.escape(TRANSPORT_DEF.path)}"]:checked`)?.value === 'direct';
function renderModelCard(direct) {
  const sh = subheads(direct);
  return `<div class="cfg-card" id="cfg-card-models">
    <div class="card-head"><h2>${GROUPS[3]}</h2></div>
    ${transportNote(cfgState.patrol, direct ? cfgState.original.glmDirect : null)}
    <div id="cfg-topnote-slot">${topNote(direct)}</div>
    <div class="cfg-body">
      <div id="cfg-transport-slot">${renderRow([{ ...TRANSPORT_DEF, hint: transportHint(direct) }], { [TRANSPORT_DEF.path]: direct })}</div>
      <div id="cfg-sub-direct">${sh.direct}</div>
      <div id="cfg-provider-slot">${direct ? providerRows() : ''}</div>
      ${renderRow([KEY_DEF])}
      <div id="cfg-direct-chat-slot">${direct ? renderRow(chatTrioDirect(), modelDraft[draftKey(true)]) : ''}</div>
      <div id="cfg-sub-zcode">${sh.zcode}</div>
      <div id="cfg-chat-slot">${direct ? '' : renderRow(CHAT_TRIO_ZCODE, modelDraft.zcode)}</div>
      <div id="cfg-learn-slot">${direct ? '' : renderRow(LEARN_TRIO, modelDraft.learn)}</div>
      <div id="cfg-diary-slot">${direct ? '' : renderRow(DIARY_TRIO, modelDraft.diary)}</div>
      <div id="cfg-selfcheck-slot">${direct ? '' : renderRow(SELFCHECK_TRIO, modelDraft.selfcheck)}</div>
    </div>
  </div>`;
}
// 供应商 / 地址两行 + 换过供应商的提示（只在直连模式下渲染）。这两行的值不走配置：供应商取页面当前按哪家渲染的，
// 地址取页面上的当前值（没动过就是配置里的，换过供应商就是新档案的默认）——换供应商时整段重画，值才不会弹回去
function providerRows() {
  const provVal = cfgState.viewProvider ?? cfgState.original?.glmDirect?.provider ?? 'zhipu';
  return renderRow([PROVIDER_DEF], { [PROVIDER_DEF.path]: provVal })
    + renderRow([BASEURL_DEF], cfgState.baseUrl == null ? null : { [BASEURL_DEF.path]: cfgState.baseUrl })
    + switchedNote();
}
// 在页面上换过供应商：提醒密钥必须换成这家的。密钥框不清空——先贴密钥再选供应商是常见顺序，清了反而要重贴；
// 真拿着上一家的密钥去预览，服务端在发出之前就拒绝（那把密钥不能发给新供应商）
function switchedNote() {
  const id = cfgState.switchedTo;
  if (!id) return '';
  const style = 'padding:2px 14px 5px;font-size:10.5px;line-height:1.6;color:var(--mute)';
  if (!providerSwitched()) return `<div style="${style}">已换回「${esc(directName(id))}」——与配置里的供应商相同，密钥沿用已保存的那把。</div>`;
  if (id === 'custom') return `<div style="${style}">已换成「自定义」：它没有默认地址和模型清单——<b>接口地址、模型名都要自己填</b>，密钥填这家的。应用后要点「现在重启适配器」才生效。</div>`;
  return `<div style="${style}">已换成「${esc(directName(id))}」：接口地址换成它的默认，聊天 · 日记的模型换成它清单里的（可以再选）。<b>密钥必须换成这家的</b>——上一家保存的密钥不会发给新供应商，没填新密钥之前「直连」是灰的。应用后要点「现在重启适配器」才生效。</div>`;
}

// ── 配置页分列（2026-12-23 第二轮）──
// 原来靠 CSS columns:2 瀑布流：卡高随内容和视口变、按顺序填，短的那一列下面会留一大块空洞（实测左列比右列短 318px）。
// 改成脚本分列：渲染之后量每张卡在"一列宽"下的实际高度，再挑两列高度差最小的分法（卡只有七八张，直接枚举 2^n 种；
// 超过 12 张退回贪心）。每列内部仍按原有顺序排。
// 只决定"卡放在哪一列"——卡内部的 DOM、data-path、槽位 id 一律不动，表单收集（collectPatch）/ 预览 / 应用都不受影响；
// 卡片只做 appendChild / insertBefore 搬家、不重建，卡里已填的值与已展开的状态都留着。
let cfgCardOrder = []; // 卡片的原始顺序（loadConfig 整块重画后按 DOM 顺序重记）
const CFG_TWO_COL = '(min-width:1101px)'; // 与 style.css 的 @media (max-width:1100px) 是同一个断点
// 把一列里的卡片摆成给定顺序：已经在位的卡片不动（少动 DOM，正在输入的控件不丢焦点）
function placeCfgCards(col, want) {
  let node = col.firstElementChild;
  for (const c of want) {
    if (node === c) { node = node.nextElementSibling; continue; }
    col.insertBefore(c, node);
  }
}
// 搬家会把焦点所在的那张卡一起移走——搬完把焦点还给原控件（控件已被重画掉就不管）
function restoreCfgFocus(el) {
  if (!el || !el.isConnected || document.activeElement === el) return;
  try { el.focus({ preventScroll: true }); } catch { /* 控件已不在页面里 */ }
}
function layoutCfgColumns() {
  const grid = $('#cfg-forms');
  if (!grid || !grid.clientWidth) return; // 配置页没显示（display:none）时量不到高度，先不动
  const flat = [...grid.children].filter((el) => el.classList.contains('cfg-card'));
  if (flat.length) cfgCardOrder = flat; // 刚整块重画、还没分列：DOM 顺序就是原始顺序
  const cards = cfgCardOrder.filter((c) => grid.contains(c));
  if (!cards.length) return;
  let cols = [...grid.children].filter((el) => el.classList.contains('cfg-col'));
  while (cols.length < 2) {
    const col = document.createElement('div');
    col.className = 'cfg-col';
    grid.appendChild(col);
    cols.push(col);
  }
  const active = document.activeElement;
  const keep = active && active !== document.body && grid.contains(active) ? active : null;
  // 窄屏单列：全部按原有顺序放回第一列（不是"第 1、3、5 张在前"的分列顺序）
  if (!window.matchMedia(CFG_TWO_COL).matches) {
    placeCfgCards(cols[0], cards);
    restoreCfgFocus(keep);
    return;
  }
  // 量高度前先让每张卡都待在一列宽的容器里：两列等宽，卡高与它落在哪一列无关
  if (cards.some((c) => c.parentElement === grid)) placeCfgCards(cols[0], cards);
  const hs = cards.map((c) => c.getBoundingClientRect().height);
  const n = cards.length;
  let pick;
  if (n <= 12) {
    // 卡只有七八张：直接枚举所有分法（每张卡放左或放右，共 2^n 种），取两列高度差最小的。
    // 列高 = 卡高之和 + (张数 − 1) × 12；每列内部仍按原有顺序排。
    // 贪心（按顺序逐张放进较矮的一列）在"脑子（模型）"卡变高时会失手：轮到它时左列已经堆高，结果 1590 / 1698、差 108px。
    // 一样接近时取左列更高的那种（实测直连 1590 / 1577、经 ZCode 1651 / 1636 都落在这一档）
    let bestDiff = Infinity, bestLeft = -1, bestMask = 0;
    for (let mask = 0; mask < (1 << n); mask++) {
      let l = 0, r = 0, lc = 0, rc = 0;
      for (let i = 0; i < n; i++) {
        if (mask & (1 << i)) { r += hs[i]; rc++; } else { l += hs[i]; lc++; } // 置位 = 放右列
      }
      const lh = l + Math.max(0, lc - 1) * 12;
      const rh = r + Math.max(0, rc - 1) * 12;
      const diff = Math.abs(lh - rh);
      if (diff < bestDiff - 0.5 || (Math.abs(diff - bestDiff) <= 0.5 && lh > bestLeft)) {
        bestDiff = Math.min(bestDiff, diff); bestLeft = lh; bestMask = mask;
      }
    }
    pick = cards.map((_, i) => (bestMask & (1 << i) ? 1 : 0));
  } else {
    // 卡太多（>12 张）枚举不动，退回贪心：按原有顺序逐张放进当前较矮的一列
    const sums = [0, 0];
    pick = cards.map((_, i) => { const k = sums[0] <= sums[1] ? 0 : 1; sums[k] += hs[i] + 12; return k; });
  }
  placeCfgCards(cols[0], cards.filter((_, i) => pick[i] === 0));
  placeCfgCards(cols[1], cards.filter((_, i) => pick[i] === 1));
  restoreCfgFocus(keep);
}
// 窗口缩放跨过断点（或列宽变了、卡高跟着变）时重新分列；120ms 去抖，只在停下时排一次
let cfgLayoutTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(cfgLayoutTimer);
  cfgLayoutTimer = setTimeout(layoutCfgColumns, 120);
});

async function loadConfig(reload) {
  const [r, m, h] = await Promise.all([
    api('/api/config'),
    api('/api/models').catch(() => ({ data: { providers: [] } })), // 拉不到列表 → 手填回退
    api('/api/health').catch(() => null), // 只为读适配器实际在用的传输层（直连是否真生效）；拉不到不影响表单
  ]);
  cfgState.models = m.data.providers ?? [];
  const d = r.data;
  const pv = d.directProviders;
  cfgState.providers = pv && typeof pv === 'object' && !Array.isArray(pv) ? pv : {};
  const spv = d.searchProviders;
  cfgState.searchProviders = spv && typeof spv === 'object' && !Array.isArray(spv) ? spv : {}; // 控制台比前端旧（没下发）时按空处理：下拉只剩"跟随"
  cfgState.viewSearchProvider = null;
  cfgState.searchKeyClear = false;
  cfgState.searchEngineDraft = undefined;
  cfgState.fetched = null;
  cfgState.viewProvider = null;
  cfgState.switchedTo = null;
  cfgState.baseUrl = null;
  // 模型组按配置文件里的唤醒链路显示；适配器实际上报的 transport（cfgState.patrol）另存，两者不一致时卡片顶部提示
  cfgState.patrol = h?.data?.adapter?.patrol ?? null;
  // 出口质量闸的运行态：适配器在线却没有 replyGuard 字段 = 还没重启加载这次更新的代码（卡片顶部照实说）
  cfgState.guard = { online: h?.data?.adapter?.online === true, stats: h?.data?.adapter?.replyGuard ?? null };
  const direct = d.config.glmDirect?.enabled === true;
  cfgState.baseVersion = d.baseVersion;
  cfgState.original = d.config;
  cfgState.pending = null;
  // 配置页每次加载都刷新任务按钮的前提缓存（cliPath 与直连开关都不在白名单里，页面改不了它们，
  // 只会因手改 config + 重启/重载而变化——这里跟着刷新即可）
  taskCapCache = {
    zcode: Boolean(d.config.patrol?.cliPath),
    direct: d.config.glmDirect?.enabled === true && Boolean(d.config.glmDirect?.apiKey),
  };
  cfgState.defs = fieldDefs(direct);
  modelDraft.zcode = modelDraft.selfcheck = modelDraft.diary = modelDraft.learn = null;
  for (const k of Object.keys(modelDraft)) if (k.startsWith('direct:')) delete modelDraft[k];
  $('#cfg-forms').innerHTML = GROUPS.map((_, gi) => (gi === 3 ? renderModelCard(direct) : renderCard(gi))).join('');
  layoutCfgColumns(); // 七张卡刚画完：量高度、分两列（见上面的 layoutCfgColumns）
  $('#cfg-sub').textContent = `两段式：改表单 → 预览 diff → 30 秒内确认应用（自动备份 10 份）· 基线 ${d.baseVersion.slice(-8)}`;
  if (reload) toast('已重载（未应用的修改已丢弃）');
}
// 联网搜索卡里随"走哪家"变的两行：密钥行与引擎行。换搜索服务商 / 换对话供应商 / 换链路之后各家的档案不同，重画它们
function refreshSearchKeyRow() {
  const slot = $('#cfg-search-key-slot');
  if (!slot) return;
  // 框里正在输入的内容先读出来再重画（重画会冲掉）；换了密钥归属不同的一家之后，框是清空的
  const typed = document.querySelector('[data-path="search.apiKey"]')?.value?.trim();
  const draft = cfgState.searchKeyClear ? { [SEARCH_KEY_PATH]: '' }
    : typed && typed !== '****' ? { [SEARCH_KEY_PATH]: typed } : undefined;
  slot.innerHTML = renderRow([searchDefs()[2]], draft);
}
function refreshSearchEngineRow() {
  const slot = $('#cfg-search-engine-slot');
  if (slot) slot.innerHTML = renderRow([searchDefs()[3]], cfgState.searchEngineDraft !== undefined ? { [SEARCH_ENGINE_PATH]: cfgState.searchEngineDraft } : undefined);
}
function refreshSearchRows() {
  // 跟随对话供应商时档案随对话变：引擎换成新档案的默认（各家的引擎不通用，这行的修改不保留）
  if (currentSearchProviderId() === SEARCH_FOLLOW) cfgState.searchEngineDraft = currentSearchProfile()?.engineDefault ?? '';
  refreshSearchKeyRow();
  refreshSearchEngineRow();
}
// 换搜索服务商（页面上，还没落盘）：引擎换成这家的默认。两家的搜索不共用一种密钥时（比如智谱 → DeepSeek），已存的
// 搜索密钥是上一家的——框清空重画，并把"清空"一起提交（新家与对话同一家就回落到对话密钥；不同家则要填这家的，不填服务端会拦）
function switchSearchProvider(id) {
  if (id === currentSearchProviderId()) return;
  const from = currentSearchProfile();
  cfgState.viewSearchProvider = id;
  cfgState.searchEngineDraft = currentSearchProfile()?.engineDefault ?? '';
  if (from && !sameKeyFamily(from, currentSearchProfile())) cfgState.searchKeyClear = true;
  refreshSearchKeyRow();
  refreshSearchEngineRow();
  collectPatch();
  layoutCfgColumns(); // 搜索卡的密钥行 / 引擎行换了控件，卡高可能变：重新分列
}
// 搜索密钥行右侧的状态字：打了字就说"将用新填的密钥"；换家后框被清空时说清楚提交的是"清空"
function refreshSearchKeyStat() {
  const el = document.querySelector('.frow[data-row="search.apiKey"] .kstat');
  if (!el) return;
  const typed = document.querySelector('[data-path="search.apiKey"]')?.value?.trim();
  el.textContent = typed && typed !== '****' ? '将用新填的密钥'
    : cfgState.searchKeyClear ? '将清空已存的搜索密钥（留空 = 回落到对话密钥）'
      : cfgState.original?.search?.apiKey ? '已保存：保持 **** 即不改' : '未填';
}

// 切换唤醒链路（页面上，还没应用）：按链路走的行各自换到另一套——直连这边（供应商 / 地址、聊天 · 学习 · 日记）
// 和经 ZCode 那边（聊天、学习、日记、自检）互斥出现，「经 ZCode」小节标题在直连画面下不出现，唤醒链路行的说明
// 跟着换。只换槽位——密钥行 DOM 不动，已改的值自然留住；被换掉那几组的修改存进草稿，切回来还在
function switchTransport(direct) {
  modelDraft[draftKey(!direct)] = readDraft(chatTrio(!direct));
  if (direct) {
    modelDraft.selfcheck = readDraft(SELFCHECK_TRIO);
    modelDraft.diary = readDraft(DIARY_TRIO);
    modelDraft.learn = readDraft(LEARN_TRIO); // 切到直连后学习组换成隐藏，修改先收着
  }
  cfgState.defs = fieldDefs(direct);
  $('#cfg-topnote-slot').innerHTML = topNote(direct);
  $('#cfg-transport-slot').innerHTML = transportRow();
  const sh = subheads(direct);
  $('#cfg-sub-direct').innerHTML = sh.direct;
  $('#cfg-sub-zcode').innerHTML = sh.zcode;
  $('#cfg-provider-slot').innerHTML = direct ? providerRows() : '';
  if (direct) refreshKeyStat();
  $('#cfg-direct-chat-slot').innerHTML = direct ? renderRow(chatTrioDirect(), modelDraft[draftKey(true)]) : '';
  $('#cfg-chat-slot').innerHTML = direct ? '' : renderRow(CHAT_TRIO_ZCODE, modelDraft.zcode);
  $('#cfg-learn-slot').innerHTML = direct ? '' : renderRow(LEARN_TRIO, modelDraft.learn);
  $('#cfg-diary-slot').innerHTML = direct ? '' : renderRow(DIARY_TRIO, modelDraft.diary);
  $('#cfg-selfcheck-slot').innerHTML = direct ? '' : renderRow(SELFCHECK_TRIO, modelDraft.selfcheck);
  refreshSearchRows(); // 搜索卡跟着链路走：经 ZCode 时搜索用不了，但档案与引擎行仍按所选的那家画
  collectPatch();
  layoutCfgColumns(); // 换了一整套行，卡高变了：重新分列
}

// 换直连供应商（页面上，还没落盘）：地址换成新档案的默认；聊天组按新档案重画——模型取这家上次在本页的草稿，
// 没有就取它清单的第一个，档位取档案的默认。上一家的模型草稿存起来，切回来还在：各家的模型名不通用，不能跨家保留
function switchProvider(id) {
  if (!cfgState.providers[id] || id === cfgState.viewProvider) return;
  modelDraft[`direct:${currentProviderId()}`] = readDraft(chatTrioDirect());
  cfgState.viewProvider = id;
  cfgState.switchedTo = id;
  cfgState.baseUrl = cfgState.providers[id].baseUrl ?? ''; // 地址跟着换成新档案的默认（想走中转的在这之后自己改）
  cfgState.defs = fieldDefs(true);
  const P = cfgState.providers[id];
  modelDraft[`direct:${id}`] = modelDraft[`direct:${id}`] ?? {
    'glmDirect.model': P.models?.[0]?.id ?? '',
    'glmDirect.reasoningEffort': P.effortDefault ?? '',
  };
  $('#cfg-provider-slot').innerHTML = providerRows();
  $('#cfg-direct-chat-slot').innerHTML = renderRow(chatTrioDirect(), modelDraft[`direct:${id}`]);
  refreshSearchRows(); // 搜索卡跟着对话供应商走：跟随时档案与引擎随它变；另选一家时"是不是同一家"（密钥能不能留空）也随它变
  refreshKeyStat();
  // 换了供应商而密钥框里没有新填的：已保存的是上一家的密钥，「直连」重新变灰，直到填了这家的密钥
  refreshTransportRow();
  collectPatch();
  layoutCfgColumns(); // 模型卡的行重画了，卡高变了：重新分列
}

// 「拉取模型列表」：让服务端向接口要这家的模型清单（密钥用密钥框里新填的，没填就用已保存的那把——页面不经手
// 已保存的密钥）。拉到后模型下拉换成它（当前选择保留）；对方不提供 /models、密钥不对都只提示，清单仍是维护的那份
async function fetchDirectModels() {
  const btn = document.querySelector('[data-act="fetch-direct-models"]');
  if (!btn || btn.disabled) return;
  const P = currentProvider();
  const typed = document.querySelector(`[data-path="${KEY_DEF.path}"]`)?.value?.trim() ?? '';
  btn.disabled = true;
  btn.textContent = '拉取中…';
  try {
    const r = await api('/api/config/models', {
      method: 'POST',
      body: { provider: P.id, baseUrl: document.querySelector(`[data-path="${BASEURL_DEF.path}"]`)?.value ?? '', apiKey: typed && typed !== '****' ? typed : '' },
      timeoutMs: 15_000,
    });
    const models = Array.isArray(r.data?.models) ? r.data.models : [];
    cfgState.fetched = { provider: P.id, models };
    $('#cfg-direct-chat-slot').innerHTML = renderRow(chatTrioDirect(), readDraft(chatTrioDirect())); // 只换直连的聊天 · 日记行：模型格换成新清单，当前选择保留
    collectPatch();
    layoutCfgColumns(); // 模型行可能从下拉变成手填框，卡高变了：重新分列
    toast(`向${directName(P.id)}拉到 ${models.length} 个模型`);
  } catch (err) {
    toast('拉取模型列表失败：' + err.message);
  } finally {
    const b = document.querySelector('[data-act="fetch-direct-models"]');
    if (b) { b.disabled = false; b.textContent = '拉取模型列表'; }
  }
}

// 收集与原值不同的字段 → patch
function collectPatch() {
  const patch = {};
  let dirty = 0;
  const rowDirty = new Map(); // 一行里可能有几个字段（模型 + 档位）：任一个改了，整行就算改了
  // 搜索组的字段表按页面上当前选的搜索服务商现算（密钥行在"跟随"与"另选一家"之间是两种控件）
  for (const f of [...cfgState.defs.filter((x) => x.group !== SEARCH_GROUP), ...searchDefs()]) {
    const el = f.type === 'transport'
      ? document.querySelector(`input[name="${CSS.escape(f.path)}"]:checked`)
      : document.querySelector(`[data-path="${CSS.escape(f.path)}"]`);
    if (!el) continue;
    let v;
    if (f.type === 'bool') v = el.checked;
    else if (f.type === 'transport') v = el.value === 'direct';
    else if (f.type === 'qq-list') v = el.value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
    else if (f.type === 'str-list') v = el.value.split('\n').map((x) => x.trim()).filter(Boolean);
    else if (f.type === 'int') {
      if (el.value.trim() === '') continue; // 空输入不进 patch——未显式配置的字段保持用默认值（Number('')=0 会误判）
      v = Number(el.value);
    }
    else if (f.type === 'secret' && f.veil) {
      if (el.value.trim() === '') {
        // 对话密钥留空 = 不改（服务端也不允许用页面清空密钥）。搜索密钥有一种例外：换了密钥归属不同的一家之后框被
        // 清空，这时空值的意思是"清空已存的密钥"（回落到对话密钥），要提交；配置里本来就没存的没什么可清
        if (!(f.path === SEARCH_KEY_PATH && cfgState.searchKeyClear && cfgState.original?.search?.apiKey)) continue;
        v = '';
      } else v = el.value.trim();
    }
    else v = el.value;
    const old = getPath(cfgState.original, f.path);
    // 原值缺省：列表类是 []，唤醒链路开关是 false，供应商是智谱（老配置没写 provider），其余是 ''
    const dflt = f.dflt !== undefined ? f.dflt : f.type === 'qq-list' || f.type === 'str-list' ? [] : f.type === 'transport' ? false : '';
    // search.provider 没写或空串都是"跟随对话供应商"，与 'chat' 等价——按等价比较，别凭空多出一条 diff
    const oldCmp = f.path === SEARCH_PROVIDER_PATH ? (old || SEARCH_FOLLOW) : (old ?? dflt);
    const changed = JSON.stringify(oldCmp) !== JSON.stringify(v);
    // 从输入元素向上找所属行（trio 聚合行没有独立 data-row，closest 通用）
    const row = el.closest('.frow');
    if (row) rowDirty.set(row, (rowDirty.get(row) ?? false) || changed);
    if (changed) { patch[f.path] = v; dirty++; }
  }
  for (const [row, d] of rowDirty) row.classList.toggle('dirty', d);
  return { patch, dirty };
}

async function previewConfig() {
  const { patch, dirty } = collectPatch();
  if (!dirty) { toast('没有修改任何字段'); return; }
  // 页面上选着直连、供应商是自定义：地址和模型名没有默认值，空着发过去只会换来一句"值非法"——这里先说清楚
  if (currentProviderId() === 'custom' && document.querySelector('input[name="glmDirect.enabled"]:checked')?.value === 'direct') {
    const miss = [
      ...(document.querySelector('[data-path="glmDirect.baseUrl"]')?.value?.trim() ? [] : ['接口地址']),
      ...(document.querySelector('[data-path="glmDirect.model"]')?.value?.trim() ? [] : ['模型名']),
    ];
    if (miss.length) { toast(`自定义供应商要先填${miss.join('和')}（没有默认值）`); return; }
  }
  try {
    // 改了直连的密钥 / 模型 / 档位 / 开关时，服务端会拿应用后的配置真调一次接口，最多等十几秒
    const r = await api('/api/config', { method: 'PATCH', body: { patch, baseVersion: cfgState.baseVersion }, timeoutMs: 30_000 });
    cfgState.pending = { ...r.data, patch };
    renderDiffModal(r.data);
  } catch (e) {
    toast('预览失败：' + e.message);
  }
}

function renderDiffModal(d) {
  $('#cfg-diff').innerHTML = d.diff.map((x) => `<div class="diff-row">
    <div class="dp">${esc(x.path)}</div>
    <div class="from">${esc(JSON.stringify(x.from) ?? '')}</div><div class="arrow">→</div><div class="to">${esc(JSON.stringify(x.to) ?? '')}</div>
  </div>`).join('');
  // 实测通过单独一行；没通过的情况到不了这里——服务端直接拒绝预览，或者（应用后仍经 ZCode 时）把它写进了 warnings。
  // 实测走的是群聊唤醒那一路（适配器唤醒用的同一个客户端）；应用后走直连时写日记用同一组配置，但那一路的
  // JSON 模式要等点按钮才真跑——说清楚，免得把"实测通过"当成日记也验过了
  const diarySub = patchWillDirect(cfgState.pending.patch)
    ? '<span class="sub">——测的是群聊唤醒这一路；写日记用同一组配置，点「写今日日记」时才真跑一遍</span>' : '';
  const probeLine = d.probe?.ok ? `<div class="w ok">✓ 直连实测通过：${esc(d.probe.model ?? '')}${d.probe.ms != null ? `，${d.probe.ms}ms` : ''}${diarySub}</div>` : '';
  // 搜索实测：动了搜索服务商或搜索密钥时服务端真搜了一次。没通过的到不了这里——开关开着时服务端拒绝预览，关着时写进了 warnings
  const searchProbeLine = d.searchProbe?.ok ? `<div class="w ok">✓ 搜索实测通过：${esc(searchProviderName(d.searchProbe.provider))}，搜到 ${d.searchProbe.n} 条${d.searchProbe.ms != null ? `，${d.searchProbe.ms}ms` : ''}<span class="sub">——用的是应用后的搜索服务商与密钥，这一次真实搜索花了不到一分钱</span></div>` : '';
  const warnLines = (d.warnings || []).map((w) => `<div class="w">⚠ ${esc(w)}</div>`).join('');
  $('#cfg-warnings').innerHTML = probeLine || searchProbeLine || warnLines ? `<div class="warn-list">${probeLine}${searchProbeLine}${warnLines}</div>` : '';
  $('#cfg-modal').classList.remove('hidden');
  const t0 = Date.now();
  const tick = setInterval(() => {
    const left = Math.max(0, d.expiresAt - Date.now());
    $('#cfg-countdown').textContent = `令牌剩余 ${Math.ceil(left / 1000)} 秒（过期需重新预览）`;
    if (left <= 0) { clearInterval(tick); closeCfgModal(); toast('令牌已过期，请重新预览'); }
  }, 500);
  cfgState._tick = tick;
}
function closeCfgModal() {
  $('#cfg-modal').classList.add('hidden');
  clearInterval(cfgState._tick);
}

// 这一单应用后走不走直连：显式切了链路听它的，没切就沿用配置里的
const patchWillDirect = (patch) => patch['glmDirect.enabled'] === true
  || (patch['glmDirect.enabled'] === undefined && cfgState.original?.glmDirect?.enabled === true);

async function applyConfig() {
  if (!cfgState.pending) return;
  try {
    const r = await api('/api/config/apply', { method: 'POST', body: { applyToken: cfgState.pending.applyToken, patchHash: cfgState.pending.patchHash } });
    closeCfgModal();
    const b = $('#cfg-banner');
    b.classList.remove('hidden', 'err');
    // 要在 loadConfig 清掉 pending 之前读：这一单是不是切了唤醒链路、换了直连供应商或密钥
    const patch = cfgState.pending.patch;
    const switching = patch['glmDirect.enabled'];
    const rekeyed = patch['glmDirect.apiKey'] && patch['glmDirect.apiKey'] !== '****';
    const prov = patch['glmDirect.provider'] ?? cfgState.original?.glmDirect?.provider ?? 'zhipu';
    const willDirect = patchWillDirect(patch);
    const route = willDirect ? `直连${directName(prov)}` : '经 ZCode';
    // 动了直连这一段：适配器要重启才换，但日记不用——日记任务每次运行时现读配置（server.mjs 的日记直连分支）
    const directTouched = switching !== undefined || Object.keys(patch).some((k) => k.startsWith('glmDirect.'));
    // 动了搜索走哪家或搜索密钥：同样是重启后才换；搜索卡里显示的是配置里的值，适配器实际在跑的那家要等重启
    const searchTouched = patch[SEARCH_PROVIDER_PATH] !== undefined || patch[SEARCH_KEY_PATH] !== undefined;
    const searchNow = patch[SEARCH_PROVIDER_PATH] ?? cfgState.original?.search?.provider ?? SEARCH_FOLLOW;
    // 出口质量闸的字段是适配器现读的：应用后即时生效。只改了它就不提"重启后生效"，免得白重启一次；混着别的字段时
    // 另补一句，免得让人以为它也要等重启。适配器还没带这次更新的代码时（重启后才带）照实说——开关先存着，重启后才认。
    // 要在 loadConfig 刷新 cfgState.guard 之前算（重启不会发生在这两句之间，旧值有效）
    const guardKeys = Object.keys(patch).filter((k) => k.startsWith('replyGuard.'));
    const onlyGuard = guardKeys.length > 0 && guardKeys.length === Object.keys(patch).length;
    const guardLoaded = cfgState.guard?.stats != null;
    const guardHot = '出口质量闸的开关是适配器现读的配置';
    const guardNote = !guardKeys.length ? ''
      : guardLoaded
        ? (onlyGuard ? `——${guardHot}，<b>已即时生效，不用重启</b>。` : `<br>${guardHot}，已即时生效，不用等重启。`)
        : (onlyGuard ? `——${guardHot}，但适配器还没重启加载这次更新的代码，<b>重启适配器后才生效</b>。` : `<br>${guardHot}，但适配器还没加载这次更新的代码，重启后才认。`);
    const restartBtn = onlyGuard && guardLoaded ? '' : '<button class="btn sm" id="cfg-restart" style="margin-left:10px">现在重启适配器</button>';
    b.innerHTML = onlyGuard
      ? `<b>已写入</b>（备份 ${esc(r.data.backupId)}）${guardNote}${restartBtn}`
      : `<b>已写入</b>（备份 ${esc(r.data.backupId)}）——适配器的配置是启动时读一次的快照，<b>重启适配器后生效</b>。${switching !== undefined || patch['glmDirect.provider'] !== undefined ? `<br>唤醒链路将在重启后是「${route}」。` : ''}${rekeyed ? '<br>直连密钥已更新。' : ''}${willDirect && directTouched ? '<br>写日记不用等重启：下次点「写今日日记」就按新配置走。' : ''}${searchTouched ? `<br>联网搜索将在重启后走${esc(searchProviderName(searchNow))}。` : ''}${guardNote}${restartBtn}`;
    document.querySelector('#cfg-restart')?.addEventListener('click', () => doRestart());
    await loadConfig();
  } catch (e) {
    toast('应用失败：' + e.message);
  }
}

async function doRestart() {
  toast('正在重启适配器…');
  try {
    const r = await api('/api/actions/restart', { method: 'POST', body: { confirm: 'RESTART' }, timeoutMs: 30_000 });
    if (r.data.ok) { toast(`适配器已重启（pid=${r.data.pid}，${r.data.ms}ms 就绪）`); renderHealth(); }
    else toast('重启失败：停在 ' + (r.data.stage ?? '?') + '，看 fish-adapter/logs/adapter.log');
  } catch (e) { toast('重启失败：' + e.message); }
}

$('#cfg-preview').addEventListener('click', previewConfig);
$('#cfg-apply').addEventListener('click', applyConfig);
$('#cfg-cancel').addEventListener('click', closeCfgModal);
$('#cfg-modal-x').addEventListener('click', closeCfgModal);
$('#cfg-reload').addEventListener('click', () => loadConfig(true).catch((e) => toast(e.message)));
// 输入即时脏标记；在密钥框里打字会让「直连」在可选 / 不可选之间变化，那时只重画唤醒链路那一行。
// select 的变化走 change 不走 input
$('#cfg-forms').addEventListener('input', (e) => {
  // 开关型字段：旁边的"开 / 关"跟着勾选状态变。那两个字是按配置原值画出来的，不改的话勾上了旁边还写着"关"
  // （2026-12-19 加联网搜索开关时发现是所有开关字段的通病，一并修）
  if (e.target?.type === 'checkbox' && e.target.parentElement?.classList.contains('bool-row')) {
    const label = e.target.parentElement.querySelector('span');
    if (label) label.textContent = e.target.checked ? '开' : '关';
  }
  // 搜索密钥框：换家后被清空的框里又打了字 → 提交的就是新填的这把，不再是"清空"
  if (e.target?.dataset?.path === SEARCH_KEY_PATH) {
    if (cfgState.searchKeyClear && e.target.value.trim()) cfgState.searchKeyClear = false;
    refreshSearchKeyStat();
  }
  collectPatch();
  if (e.target?.dataset?.path === KEY_DEF.path) { refreshTransportRow(); refreshKeyStat(); }
  // 接口地址记一份在页面上：之后重画供应商那一段（切供应商、切链路再切回）时不弹回配置里的值
  if (e.target?.dataset?.path === BASEURL_DEF.path) cfgState.baseUrl = e.target.value;
});
$('#cfg-forms').addEventListener('click', (e) => {
  if (e.target?.dataset?.act === 'fetch-direct-models') fetchDirectModels();
});
$('#cfg-forms').addEventListener('change', (e) => {
  const changed = e.target.dataset?.path;
  if (changed === TRANSPORT_DEF.path) { switchTransport(e.target.value === 'direct'); return; } // 切换唤醒链路：聊天组、自检组换成另一套字段
  if (changed === PROVIDER_DEF.path) { switchProvider(e.target.value); return; } // 换直连供应商：地址换成它的默认，聊天组按它的档案重画
  if (changed === SEARCH_PROVIDER_PATH) { switchSearchProvider(e.target.value); return; } // 换搜索服务商：引擎换成这家的默认，密钥行按"是不是同一种密钥"处理
  if (changed === 'glmDirect.model') { refreshEffortOptions(); collectPatch(); return; } // 换了直连的模型：档位下拉跟着换
  // 任意供应商下拉变化 → 联动刷新以它为 provPath 的模型下拉（G9 起三组模型各自独立联动）
  for (const f of cfgState.defs) {
    if (f.type !== 'model' || f.provPath !== changed) continue;
    const sel = document.querySelector(`[data-path="${CSS.escape(f.path)}"]`);
    if (sel && sel.tagName === 'SELECT') {
      const cur = cfgState.original ? getPath(cfgState.original, f.path) : '';
      sel.innerHTML = modelOptions(cur, undefined, f.provPath) ?? '';
    }
  }
  collectPatch();
});

// ── 顶栏上下线开关（G6/A11）：预检 → 确认模态 → spawn ps1 全家桶 ──
let modeBusy = false;
function renderModeSwitch(online) {
  const sw = $('#modeSwitch');
  sw.className = 'mode-switch ' + (online ? 'on' : 'off') + (modeBusy ? ' busy' : '');
  $('#modeLabel').textContent = modeBusy ? '执行中…' : (online ? '秒回 · 已上线' : '已下线');
  sw.dataset.online = online ? '1' : '';
}

// 关掉上下线模态。上线确认 / 下线完成时会自动关：结论已有 toast，模态留着只会挡住涌泉和进出的鱼
const closeModeModal = () => $('#mode-modal').classList.add('hidden');

async function openModeModal() {
  if (modeBusy) return;
  $('#mode-modal').classList.remove('running'); // 上一次执行留下的"遮罩变淡"不带进这一次
  const online = Boolean($('#modeSwitch').dataset.online);
  const target = online ? 'offline' : 'online';
  $('#mode-title').textContent = online ? '下线（全家桶）' : '上线（全家桶）';
  // 预检。控制台自己连不上时（在运维页关过 / 崩了）这个页面发不出任何请求——以前照常显示几项假红，
  // 点了「上线」才报 "执行失败：Failed to fetch"；现在先探活，探不到就直说该怎么办，按钮也置灰
  const checks = [];
  let cfg = null;
  let searchProviders = {};
  try { const r = await api('/api/config'); cfg = r.data.config; searchProviders = r.data.searchProviders ?? {}; } catch { /* 配置读不了 */ }
  let consoleUp = true;
  if (!cfg) { try { await api('/api/health'); } catch { consoleUp = false; } }
  if (consoleUp && target === 'online') {
    checks.push([cfg?.allow?.groups?.length > 0, `群白名单非空（${cfg?.allow?.groups?.length ?? 0} 群）`]);
    checks.push([Boolean(cfg?.allow?.private?.length), `私聊白名单非空（${cfg?.allow?.private?.length ?? 0} 人）`]);
    checks.push([Boolean(cfg?.patrol?.model?.modelId), `模型已配置（${cfg?.patrol?.model?.modelId ?? '未配'}）`]);
    checks.push([cfg?.patrol?.cliPath !== undefined, 'ZCode CLI 路径已配置（上线脚本自动拉起 NapCat/watchdog/适配器）']);
    // 联网搜索开着时提一句：它靠 ownerQQ 认人，没填主人号开了也不生效；搜索与对话不是同一家时还得有搜索密钥
    if (cfg?.search?.enabled === true) {
      const sp = String(cfg.search?.provider ?? '') || SEARCH_FOLLOW;
      const chatProv = String(cfg.glmDirect?.provider ?? 'zhipu');
      const nameOf = (id) => (id === SEARCH_FOLLOW ? '跟随对话供应商' : searchProviders[id]?.label ?? id);
      const keyFrom = sp === SEARCH_FOLLOW ? (cfgState.providers[chatProv]?.search ? [chatProv] : []) : (searchProviders[sp]?.keyFrom ?? []);
      const keyOk = cfg.search?.apiKey === '****' || keyFrom.includes(chatProv);
      const why = !cfg?.ownerQQ ? 'ownerQQ 没填' : !keyOk ? '搜索密钥没填' : '';
      checks.push([Boolean(cfg?.ownerQQ) && keyOk, `联网搜索已开启（走${nameOf(sp)}）${why ? `——但${why}，搜索不会生效` : '，只有主人的轮次能搜'}`]);
    }
  } else if (consoleUp && online) {
    try {
      const s = (await api('/api/health')).data.adapter;
      const q = s.quotas?.wakes;
      checks.push([!q || q.active === 0, `进行中唤醒 ${q ? q.active : '—'} 个`]);
      checks.push([!q || q.queued === 0, `排队唤醒 ${q ? q.queued : '—'} 条`]);
      checks.push([!s.patrol || s.patrol.peers === 0, `缓冲群 ${s.patrol?.peers ?? '—'} 个（有积压建议等她说完）`]);
    } catch { checks.push([true, '适配器状态未知——按直接下线处理']); }
  } else if (consoleUp) {
    checks.push([true, '已是下线状态（幂等，再执行一遍也行）']);
  }
  $('#mode-body').innerHTML = `<div class="mode-pre">${checks.map(([ok, text]) =>
    `<div class="p"><span class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'}</span><span>${esc(text)}</span></div>`).join('')}
    ${consoleUp ? '' : '<div class="p"><span class="bad">✗</span><span><b>控制台连不上</b>——它已经停了（在运维页关过，或自己崩了），这个页面发不出上线 / 下线请求。双击桌面「鱼缸控制台」图标把它拉起来，再回来点。</span></div>'}
    <div class="p"><span>↻</span><span>${target === 'online' ? '将依次拉起 NapCat → watchdog → 适配器；通常几秒内鱼就连上，慢时一两分钟' : '将停止 watchdog → NapCat → 适配器 → app-server（不动主号 QQ；控制台留着，这个页面可以继续用）'}</span></div>
  </div><div class="mode-out hidden" id="mode-out"></div>`;
  $('#mode-go').textContent = target === 'online' ? '上线' : '下线';
  $('#mode-go').dataset.target = target;
  $('#mode-go').disabled = !consoleUp;
  $('#mode-modal').classList.remove('hidden');
}

async function execMode() {
  const target = $('#mode-go').dataset.target;
  modeBusy = true;
  renderModeSwitch(Boolean($('#modeSwitch').dataset.online));
  $('#mode-go').disabled = true;
  const out = $('#mode-out');
  out.classList.remove('hidden');
  $('#mode-modal').classList.add('running'); // 执行中遮罩变淡：涌泉若发生在模态后面也看得见（模态框本身照旧挡误点）
  if (target === 'online') fx()?.fill(true); // 上线进行中：背景缓缓冒泡，像在注水——连上或失败时停
  out.textContent = `正在${target === 'online' ? '上线' : '下线'}…（最长等 2 分钟，别关页面）\n`;
  try {
    const r = await api('/api/actions/mode', { method: 'POST', body: { target, confirm: target.toUpperCase() }, timeoutMs: 150_000 }); // 服务端上限 120s，前端留余量
    const d = r.data;
    out.textContent = (d.output || []).join('\n') + (d.error ? `\n[失败] ${d.error}` : '');
    if (!d.ok) {
      toast(`${target === 'online' ? '上线' : '下线'}失败（退出码 ${d.exitCode ?? '?'}）`);
      fx()?.fill(false); // 模态留着看诊断；不涌。下线失败时她的去留交给轮询照实观察
    } else if (target === 'offline') {
      // 下线和上线一样，等脚本跑完才返回（各几秒）。控制台不随下线停止——"上线"接口就挂在它上面，
      // 以前把它一起停了，下线后这个页面立刻失联，想再上线只能先去桌面把控制台拉回来
      out.textContent += '\n✓ 她已下班。想让她回来，在这个页面点「上线」就行；想连控制台一起关，去运维页点「关闭控制台」。';
      toast('鱼已下线');
      closeModeModal();
      fx()?.confirm('down'); // 现在就送她走：之后轮询还会看到几次"在线"（适配器正在停），fx.js 里有锁不作数
    } else {
      // 上线：适配器就绪 ≠ 鱼上线——轮询 WS 连接状态，给确定结论
      out.textContent += '\n[确认] 等待鱼连上 QQ（NapCat 快速登录 + WS 重连）…';
      const deadline = Date.now() + 180_000;
      let fishOk = false;
      while (Date.now() < deadline) {
        await new Promise((r2) => setTimeout(r2, 3000));
        try {
          const h = await api('/api/health');
          const nc = h.data.adapter.patrol?.napcatConnected;
          const left = Math.round((deadline - Date.now()) / 1000);
          out.textContent = out.textContent.replace(/\n\[确认\][^\n]*$/, `\n[确认] 等待鱼连上 QQ…（剩余 ${left}s，WS ${nc ? '已连接' : '未连接'}）`);
          if (nc) { fishOk = true; break; }
        } catch { /* 适配器可能还在起，继续等 */ }
      }
      if (fishOk) {
        out.textContent += '\n✓ 鱼已上线（WS 已连接，群里可以 @她了）';
        toast('鱼已上线');
        closeModeModal();
        fx()?.confirm('up'); // 涌泉 + 鱼游进来；轮询若已抢先看到在线，这里是同值不重复
      } else {
        out.textContent += '\n⚠ 迟迟未连上——NapCat 可能需要扫码登录，去 NapCat 窗口看一眼；或看 fish-adapter/logs/adapter.log';
        toast('全家桶已拉起，但鱼还没连上 QQ');
        fx()?.fill(false); // 模态留着看诊断；不涌
      }
    }
    renderHealth();
  } catch (e) {
    out.textContent += '\n[失败] ' + e.message;
    toast('执行失败：' + e.message);
    fx()?.fill(false); // 两个方向一样处理：控制台不再随下线停止，请求失败就是真失败（超时的话脚本仍在后台跑，看顶栏状态）
  } finally {
    modeBusy = false;
    renderModeSwitch(Boolean($('#modeSwitch').dataset.online));
    $('#mode-go').disabled = false;
    $('#mode-modal').classList.remove('running');
  }
}

$('#modeSwitch').addEventListener('click', openModeModal);
$('#mode-go').addEventListener('click', execMode);
$('#mode-cancel').addEventListener('click', () => { if (!modeBusy) $('#mode-modal').classList.add('hidden'); });
$('#mode-modal-x').addEventListener('click', () => { if (!modeBusy) $('#mode-modal').classList.add('hidden'); });

// ── 测试发送页（G7/A9）：干跑预检 → 真发两档，同一根出站链，拦了置灰不许绕 ──
const STAGE_NAMES = { banned_words: '禁词闸', audit: '泄露审计', quota: '额度闸', interval: '频率/错峰闸', other: '其他' };
const sendState = { sessions: [], online: null, lastOk: null };

async function loadSend() {
  const body = $('#send-body');
  // 适配器离线 → 整块降级（绝不退化成直连 NapCat）
  let online = false;
  try { online = Boolean((await api('/api/health')).data.adapter.online); } catch { /* 离线 */ }
  sendState.online = online;
  if (!online) {
    body.innerHTML = '<div class="na-box"><div class="t">适配器离线——测试发送不可用</div><div class="d">出站链在适配器进程里，控制台绝不直连 NapCat。先在顶栏把鱼上线，再回来用这一页。</div></div>';
    return;
  }
  if (!body.querySelector('#send-chat')) {
    body.innerHTML = `
      <div class="frow"><div class="flabel">发给谁</div><div><select id="send-chat"></select></div></div>
      <div class="frow"><div class="flabel">内容<small>最多 500 字，与真发完全同链</small></div><div><textarea id="send-text" maxlength="500" placeholder="想发什么就写什么——预检不花钱不发送，真发计入额度并进聊天记录"></textarea></div></div>
      <div class="frow"><div class="flabel"></div><div style="display:flex;gap:8px">
        <button class="btn" id="send-preview">① 预检（干跑）</button>
        <button class="btn primary" id="send-go" disabled>② 真发送（计入额度）</button>
      </div></div>
      <div id="send-result" class="send-result"></div>`;
  }
  const s = await api('/api/send/sessions');
  sendState.sessions = s.data.sessions;
  const sel = body.querySelector('#send-chat');
  sel.innerHTML = sendState.sessions.map((x) => `<option value="${esc(x.key)}">${esc(x.label)}</option>`).join('');
}

// 按钮事件用委托绑在容器上（loadSend 可能重建内部 DOM，委托不受影响）
$('#send-card').addEventListener('click', (e) => {
  if (e.target.id === 'send-preview') doSendTest(true).catch((err) => toast(err.message));
  if (e.target.id === 'send-go') {
    if (confirm('真发送：计入今日说话额度、会进聊天记录、真的发到对方 QQ。\n确定？')) doSendTest(false).catch((err) => toast(err.message));
  }
});

function renderSendResult(d) {
  const box = document.querySelector('#send-result');
  const go = document.querySelector('#send-go');  box.classList.add('on');
  if (d.action === 'dry-run') {
    box.innerHTML = `<span class="send-ok">✓ 预检通过：四道闸全过，将发 ${d.segments ?? '?'} 段${d.emoji ? '（含表情）' : ''}${d.replyTo ? '（带引用）' : ''}</span><div class="send-meta">干跑不发送不扣额度；真发与预检走完全相同的链。</div>`;
    go.disabled = false;
    sendState.lastOk = true;
  } else if (d.action === 'sent') {
    box.innerHTML = `<span class="send-ok">✓ 已发送</span><div class="send-meta">已计入今日说话额度，聊天记录里能看到。</div>`;
    go.disabled = true;
  } else {
    const stage = STAGE_NAMES[d.stage] ?? (d.code === 'E_CHAT_NOT_ALLOWED' ? '白名单闸' : (d.code ? '参数/权限闸' : '出站闸'));
    const why = d.message || d.reason || d.error || d.code || '未知';
    box.innerHTML = `<span class="send-bad">✗ 会被「${stage}」拦截</span><div class="send-meta">原因：${esc(why)}（${esc(d.action)}）——这是出站闸在正常工作，不许绕。</div>`;
    go.disabled = true;
    sendState.lastOk = false;
  }
}

async function doSendTest(dryRun) {
  const chatKey = document.querySelector('#send-chat')?.value;
  const text = document.querySelector('#send-text')?.value ?? '';
  if (!sendState.online) { toast('适配器离线'); return; }
  if (!chatKey) { toast('没有可选会话（白名单为空）'); return; }
  if (!text.trim()) { toast('内容不能为空'); return; }
  const r = await api(dryRun ? '/api/send/preview' : '/api/send', { method: 'POST', body: { chatKey, text }, timeoutMs: 60000 });
  renderSendResult(r.data);
}

// ── 试聊台（2026-11-27，人格调试）：与鱼直聊，完全隔离正式状态 ──
// 历史由前端持有（localStorage 持久化，刷新不丢）；[SILENT] 显示为沉默；thinking 折叠展示
const ctState = { history: [], busy: false, online: null };
const CT_STORE_KEY = 'chattest-history-v1';

function ctSaveHistory() { try { localStorage.setItem(CT_STORE_KEY, JSON.stringify(ctState.history.slice(-40))); } catch { /* 私密模式等 */ } }
function ctLoadHistory() { try { const a = JSON.parse(localStorage.getItem(CT_STORE_KEY) ?? '[]'); return Array.isArray(a) ? a.filter((h) => h && typeof h.text === 'string') : []; } catch { return []; } }

function ctBubble(h) {
  const isUser = h.role === 'user';
  const body = /^\s*\[?(SILENT|沉默)\]?\s*$/i.test(h.text) && !isUser
    ? '<div class="ct-silent">（她选择了沉默）</div>'
    : `<div class="ct-text">${esc(h.text).replace(/\n/g, '<br>')}</div>`;
  const think = h.thinking ? `<details class="ct-think"><summary>思考过程（${h.thinking.length} 字）</summary><div>${esc(h.thinking).replace(/\n/g, '<br>')}</div></details>` : '';
  // usage 数字强转（2026-11-29 审计低危⑤）：来源是 JSON，但字符串数字/坏值不拦一道会直接进 HTML
  const meta = h.usage ? `<div class="ct-meta">${Number(h.usage.inputTokens ?? 0)}→${Number(h.usage.outputTokens ?? 0)} tok${h.modelMs ? ` · ${Math.round(h.modelMs / 100) / 10}s` : ''}</div>` : '';
  return `<div class="ct-row ${isUser ? 'ct-user' : 'ct-fish'}">${think}${body}${meta}</div>`;
}

function ctRender() {
  const log = $('#chattest-log');
  if (!log) return;
  log.innerHTML = ctState.history.length
    ? ctState.history.map(ctBubble).join('')
    : '<div class="na-box">还没有对话——发一条试试（改完 persona.md 立刻生效，每次 prompt 现读）</div>';
  log.scrollTop = log.scrollHeight;
}

async function loadChatTest() {
  const body = $('#chattest-body');
  if (!body) return;
  try {
    const h = await api('/api/health', { timeoutMs: 5000 });
    ctState.online = Boolean(h?.data?.adapter?.online);
  } catch { ctState.online = false; }
  if (!ctState.online) {
    $('#chattest-log')?.replaceWith(Object.assign(document.createElement('div'), { className: 'na-box', textContent: '适配器离线——试聊台需要巡逻链路在线（fish-adapter :3200）' }));
    return;
  }
  if (!ctState.history.length) ctState.history = ctLoadHistory();
  ctRender();
}

async function doChatTest() {
  if (ctState.busy) { toast('上一条还在等她回……'); return; }
  const ta = $('#chattest-text');
  const message = (ta?.value ?? '').trim();
  if (!ctState.online) { toast('适配器离线'); return; }
  if (!message) { toast('内容不能为空'); return; }
  ta.value = '';
  ctState.history.push({ role: 'user', text: message });
  ctState.history.push({ role: 'fish', text: '……', pending: true });
  ctRender();
  ctState.busy = true;
  const btn = $('#chattest-go');
  if (btn) { btn.disabled = true; btn.textContent = '等她回…'; }
  try {
    const r = await api('/api/chat-test', {
      method: 'POST',
      body: { history: ctState.history.slice(0, -2), message }, // 发给后端的历史不含本条（后端拼"主人：本条"）
      timeoutMs: 120_000,
    });
    const d = r.data;
    ctState.history[ctState.history.length - 1] = { role: 'fish', text: d.reply ?? '', thinking: d.thinking ?? null, usage: d.usage ?? null, modelMs: d.modelMs ?? null };
  } catch (e) {
    ctState.history[ctState.history.length - 1] = { role: 'fish', text: `〔出错：${e.message}〕` };
    toast(e.message);
  } finally {
    ctState.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '发送'; }
    ctSaveHistory();
    ctRender();
  }
}

// 事件委托绑在 page section 上（清空按钮在 page-head 的 .page-actions 里，不在 #chattest-card
// 内——绑 card 会让清空按钮的点击根本到不了处理函数，2026-11-27 用户实测踩到）
$('#page-chattest').addEventListener('click', (e) => {
  if (e.target.id === 'chattest-go') doChatTest().catch((err) => toast(err.message));
  if (e.target.id === 'chattest-clear') {
    if (ctState.history.length && confirm('清空试聊历史？（不影响任何正式数据）')) {
      ctState.history = [];
      try { localStorage.removeItem(CT_STORE_KEY); } catch { /* 无妨 */ }
      ctRender();
    }
  }
});
$('#chattest-text')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doChatTest().catch((err) => toast(err.message)); }
});

// ── 表情包页（G7/A10）：浏览/搜索/排序 + 上传（六道校验+补索引）+ 删除进回收站 ──
const emState = { q: '', sort: 'usage' };

// ── 表情包页算列数（2026-12-23 第二轮 · 第二版）──
// 第一版用 flex-wrap + flex-grow，实测末行落单的几张被拉得比上面大一圈（前两行 201 宽、末行 320 宽封顶、右边还空 367px），
// 格子忽大忽小；竖图还把图片区顶成了非正方形。改成脚本算列数：格子等宽（repeat(k, 1fr)），
// k 由"尽量塞满可视高度、末行少空位"打分选出。只设列数（张数很少时再限宽居中），不动格子内部的 DOM。
const EMO_GAP = 10; // .emoji-grid 的 gap
const EMO_CAP = 300; // 格子宽度上限
function layoutEmojiGrid() {
  const grid = $('#emoji-grid');
  if (!grid) return;
  const items = [...grid.children].filter((el) => el.classList.contains('emo'));
  const n = items.length;
  // 先清掉上一次设的列数 / 限宽再量宽度——否则"张数很少"那一档留下的 max-width 会把这一次的测量带偏
  grid.style.gridTemplateColumns = '';
  grid.style.maxWidth = '';
  grid.style.margin = '';
  if (!n) return; // 没有格子（库没建 / 搜索没命中）：回落 CSS 的 auto-fill
  const W = grid.clientWidth;
  const main = grid.closest('.main');
  if (!W || !main) return; // 表情页没显示（display:none）时量不到宽度，先不动——回落 CSS 的 auto-fill
  // 可用高度 = 主区可视高度 − 网格顶部相对主区内容顶的偏移 − 主区底部内边距。
  // 不用网格自己的 clientHeight：内容多时那是内容高，会把"已经溢出"当成"刚好填满"
  const padB = parseFloat(getComputedStyle(main).paddingBottom) || 0;
  const H = main.clientHeight - (grid.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop) - padB;
  const info = items[0].querySelector('.emo-info');
  const infoH = (info ? info.getBoundingClientRect().height : 40) + 2; // +2 = 格子上下边框
  const kMin = Math.max(1, Math.ceil((W + EMO_GAP) / (EMO_CAP + EMO_GAP))); // 格子宽不超过上限的最少列数
  let best = null;
  for (let k = kMin; k <= n; k++) {
    const w = (W - EMO_GAP * (k - 1)) / k;
    const rows = Math.ceil(n / k);
    const total = rows * (w + infoH) + EMO_GAP * (rows - 1);
    const over = total - H;
    const last = n - (rows - 1) * k;
    // 溢出多少记多少；留白比轻微滚动更不可取，所以富余的高度按 1.5 倍记；末行空位再按面积 × 0.25 记
    const score = (over > 0 ? over : -over * 1.5) + (k - last) * w * 0.25;
    if (!best || score < best.score) best = { k, w, score };
  }
  if (!best) {
    // 张数很少：连一行都排不满（n < kMin）——格子按上限宽，网格限宽居中，不偏在左边
    grid.style.gridTemplateColumns = `repeat(${n}, ${EMO_CAP}px)`;
    grid.style.maxWidth = (n * EMO_CAP + EMO_GAP * (n - 1)) + 'px';
    grid.style.margin = '0 auto';
    return;
  }
  grid.style.gridTemplateColumns = `repeat(${best.k}, 1fr)`;
  grid.style.maxWidth = '';
  grid.style.margin = '';
}
// 窗口缩放后重新算列数（120ms 去抖，只在停下时算一次）
let emLayoutTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(emLayoutTimer);
  emLayoutTimer = setTimeout(layoutEmojiGrid, 120);
});

async function loadEmoji() {
  const qs = new URLSearchParams({ sort: emState.sort, ...(emState.q ? { q: emState.q } : {}) });
  const [r, g] = await Promise.all([
    api('/api/emoji?' + qs.toString()),
    api('/api/emoji/gate').catch(() => null), // 闸门状态（config.emojiGate，独立于表情列表）
  ]);
  const d = r.data.emoji;
  const gateBtn = $('#em-gate-btn');
  if (gateBtn) {
    const on = g?.data?.emoji?.enabled;
    gateBtn.textContent = '🚦 表情硬闸：' + (on ? '开（防刷屏生效中）' : '关');
    gateBtn.style.color = on ? '#6cc494' : '#8a959c';
    gateBtn.dataset.on = on ? '1' : '0';
    const gw = document.getElementById('em-gate-window');
    const gm = document.getElementById('em-gate-max');
    if (gw && g?.data?.emoji?.window) gw.value = g.data.emoji.window;
    if (gm && g?.data?.emoji?.max) gm.value = g.data.emoji.max;
  }
  if (d.state !== 'ready') {
    $('#em-strip').innerHTML = '';
    $('#emoji-grid').innerHTML = `<div class="wempty" style="grid-column:1/-1"><div class="na-box"><div class="t">表情库还没建</div><div class="d">fishpond/emojis 目录不存在或读不了。上传第一张也会自动建目录。</div></div></div>`;
    layoutEmojiGrid(); // 清掉上一次设的列数 / 限宽，回到 CSS 的 auto-fill
    $('#em-sub').textContent = '尚未启用';
    return;
  }
  const s = d.stats;
  $('#em-sub').textContent = `${s.total} 张 · 回收站 ${s.trash} 张 · 上传会同步补选图索引`;
  $('#em-strip').innerHTML = `共 <b>${s.total}</b> 张 · 从未使用（自统计起）<b class="${s.neverUsed ? 'warn' : ''}">${s.neverUsed}</b> 张 · 使用数据来源 speak.jsonl（G2 起累积，历史无记录）`;
  $('#emoji-grid').innerHTML = d.items.map((i) => `<div class="emo ${i.desc ? '' : 'no-desc'}">
    <div class="emo-img"><img loading="lazy" src="/api/emoji/${encodeURIComponent(i.name)}" alt="${esc(i.name)}"></div>
    <button class="emo-ren" data-name="${esc(i.name)}" title="改名">✎</button><button class="emo-del" data-name="${esc(i.name)}" title="删除（进回收站）">×</button>
    <div class="emo-info">
      <div class="emo-name" title="${esc(i.name)}">${esc(i.name)}</div>
      <div class="emo-meta"><span class="${i.used ? 'used-mark' : ''}">${i.used} 次</span><span>${i.last ? esc(i.last.slice(0, 10)) : '—'}</span></div>
    </div>
  </div>`).join('') || '<div class="wempty" style="grid-column:1/-1">没有匹配的表情</div>';
  $('#emoji-foot').innerHTML = `悬停图片右上角 ✎ 改名 / × 删除（进回收站可捞回）· 描述空着的图（半透明）鱼不太知道什么时候用`;
  layoutEmojiGrid(); // 网格刚重画（搜索 / 排序 / 上传 / 删除后张数都变了）：按当前张数与视口重新算列数
}

$('#em-search').addEventListener('input', (e) => { emState.q = e.target.value.trim(); loadEmoji().catch(() => {}); });
$('#em-sort').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  emState.sort = b.dataset.k;
  [...$('#em-sort').children].forEach((x) => x.classList.toggle('on', x === b));
  loadEmoji().catch(() => {});
});
$('#em-upload-btn').addEventListener('click', () => {
  $('#em-modal').classList.remove('hidden');
  $('#em-file').value = ''; $('#em-desc').value = ''; $('#em-overwrite').checked = false;
  $('#em-upload-go').disabled = true;
  document.querySelectorAll('.emo-preview').forEach((x) => x.remove());
});
$('#em-modal-x').addEventListener('click', () => $('#em-modal').classList.add('hidden'));
$('#em-cancel').addEventListener('click', () => $('#em-modal').classList.add('hidden'));
$('#em-file').addEventListener('change', (e) => {
  document.querySelectorAll('.emo-preview').forEach((x) => x.remove());
  $('#em-upload-go').disabled = !e.target.files?.length;
});
$('#em-upload-go').addEventListener('click', () => {
  const f = $('#em-file').files?.[0];
  if (!f) { toast('先选一张图'); return; }
  const rd = new FileReader();
  rd.onload = async () => {
    try {
      const r = await api('/api/emoji', {
        method: 'POST', timeoutMs: 30000,
        body: { name: f.name, dataBase64: String(rd.result).split(',')[1] ?? '', desc: $('#em-desc').value, overwrite: $('#em-overwrite').checked },
      });
      $('#em-modal').classList.add('hidden');
      toast(`已上传 ${r.data.name}（${(r.data.size / 1024).toFixed(0)}KB，索引已同步）`);
      loadEmoji().catch(() => {});
    } catch (e) { toast('上传失败：' + e.message); }
  };
  rd.readAsDataURL(f);
});
// ── 回收站（G8c）：列表 + 一键恢复（描述从 ops 流水找回，恢复时可改）──
async function loadTrash() {
  const r = await api('/api/emoji/trash');
  const t = r.data.trash;
  const list = $('#trash-list');
  if (t.state !== 'ready' || !t.items.length) {
    list.innerHTML = '<div class="na-box"><div class="t">回收站是空的</div><div class="d">删掉的表情包会在这里等你反悔。</div></div>';
    $('#trash-hint').textContent = '';
    return;
  }
  list.innerHTML = t.items.map((i) => `<div style="display:grid;grid-template-columns:64px 1fr auto;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)">
    <img loading="lazy" src="/api/emoji-trash-img?name=${encodeURIComponent(i.trashName)}" style="width:64px;height:64px;object-fit:contain;border-radius:4px;background:rgba(4,16,38,.4)">
    <div>
      <div style="font-size:12px;color:#cfdde4">${esc(i.name)}</div>
      <div class="send-meta">${i.deletedAt ? esc(i.deletedAt.replace('T', ' ').slice(0, 16)) : '—'} 删除 · ${(i.size / 1024).toFixed(0)}KB${i.oldDesc ? ` · 原描述：${esc(i.oldDesc.slice(0, 30))}` : ' · 原描述未留档'}</div>
    </div>
    <button class="btn sm" data-trash="${esc(i.trashName)}" data-name="${esc(i.name)}" data-desc="${esc(i.oldDesc ?? '')}">恢复</button>
  </div>`).join('');
  $('#trash-hint').textContent = `共 ${t.items.length} 张 · 恢复 = 搬回表情库 + 索引描述找回（库里已有同名会拒绝，先处理冲突）`;
}

$('#emoji-grid').addEventListener('click', async (e) => {
  if (e.target.matches('.emo-ren')) {
    const name = e.target.dataset.name;
    const stem = name.replace(/\.[a-z]+$/i, '');
    const ext = name.slice(stem.length);
    const nn = prompt(`给「${name}」改名——输入新名字（不用带扩展名 ${ext}）：`, stem)?.trim();
    if (!nn || nn === stem) return;
    const to = nn + ext;
    if (!confirm(`「${name}」→「${to}」？\n文件与索引描述同步改名，她的表情索引立即生效。`)) return;
    try {
      await api('/api/emoji/rename', { method: 'POST', body: { from: name, to } });
      toast(`已改名 → ${to}`);
      loadEmoji().catch(() => {});
    } catch (err) { toast('改名失败：' + err.message); }
    return;
  }
  if (e.target.matches('.emo-del')) {
    const name = e.target.dataset.name;
    if (!confirm(`删除「${name}」？\n移入回收站（.trash），可随时在回收站一键恢复。`)) return;
    try {
      await api('/api/emoji/' + encodeURIComponent(name), { method: 'DELETE' });
      toast('已移入回收站');
      loadEmoji().catch(() => {});
    } catch (err) { toast('删除失败：' + err.message); }
  }
});

// ── 运维页（G8/A12）：进程 / 额度 / 会话清理 / 操作流水 ──
const OPS_ACTION_NAMES = {
  online: '上线', offline: '下线', restart: '重启适配器', prune: '清会话',
  'review.memory': '审记忆', 'review.vocab': '审行话', emoji_upload: '传表情', emoji_delete: '删表情',
};

async function loadOps() {
  // 进程 + 额度（/api/health 一次拿全）
  let h = null;
  try { h = (await api('/api/health')).data.adapter; } catch { /* 离线 */ }
  if (h && h.online) {
    const up = h.uptimeMs ? Math.round(h.uptimeMs / 60000) : 0;
    $('#ops-proc').innerHTML = [
      ['状态', `<span class="send-ok">在线</span>`], ['PID', h.pid], ['运行时长', up >= 60 ? `${Math.floor(up / 60)} 小时 ${up % 60} 分` : `${up} 分钟`],
      ['模式', h.mode], ['WS 连 NapCat', h.patrol?.napcatConnected ? '✓ 已连接' : '✗ 未连接'],
      ['模型链路', transportText(h.patrol)],
      ['工具面自检', h.patrol?.transport === 'direct' ? '直连（无工具面）' : `${h.patrol?.toolsOk === false ? '✗ 熔断中' : '✓ 正常'} · ${h.patrol?.selfCheckModel ? `${h.patrol.selfCheckModel.modelId}/${h.patrol.selfCheckModel.reasoningLevel ?? '默认档'}` : '跟随聊天'}`],
    ].map(([k, v]) => `<div class="side-card-row" style="display:flex;justify-content:space-between;padding:6px 0;font-size:11.5px;border-bottom:1px solid var(--line)"><span class="k" style="color:var(--dim)">${k}</span><span style="font-family:var(--mono);font-size:11px;color:#b9c9d1">${v}</span></div>`).join('');
    const w = h.quotas?.wakes, s = h.quotas?.says;
    // 每行带一条用量进度条（2026-12-23 第二轮）：左卡「进程」七行、这张卡只有三行文字，并排等高时下半张是空的。
    // 与其把三行拉开，不如让每行多一条水色进度条——填满了卡，也多给了一个信息（用了几成）。超八成转警示色
    $('#ops-quota').innerHTML = w && s
      ? [
        ['思考（唤醒）', w.dailyWakes, w.maxDailyWakes],
        ['说话（出站）', s.dailyCount, s.maxDailyTotal],
        ['私聊（独立）', w.privateWakes, w.privateMaxPerDay],
      ].map(([k, used, max]) => {
        const r = max > 0 ? used / max : 0;
        const warn = r > 0.8 ? 'warn' : '';
        return `<div class="quota-row"><div class="quota-top"><span class="k">${k}</span><span class="v ${warn}">${used} / ${max}</span></div><div class="meter ${warn}"><i style="width:${Math.min(100, Math.round(r * 1000) / 10)}%"></i></div></div>`;
      }).join('')
      : '';
  } else {
    $('#ops-proc').innerHTML = '<div class="na-box"><div class="t">适配器离线</div><div class="d">顶栏开关可上线。</div></div>';
    $('#ops-quota').innerHTML = '';
  }
  // 操作流水
  let ops = null;
  try { ops = (await api('/api/ops')).data.ops; } catch { /* 挂了 */ }
  $('#ops-body').innerHTML = ops && ops.state === 'ready' && ops.items.length
    ? ops.items.map((o) => `<tr>
        <td class="num">${fmtTime(o.ts)}</td>
        <td class="dim">${o.actor === 'console' ? '控制台' : (o.actor === 'cli' ? '终端' : o.actor)}</td>
        <td>${OPS_ACTION_NAMES[o.action] ?? esc(o.action)}</td>
        <td>${o.ok ? '<span class="bdg sent">成功</span>' : `<span class="bdg error">失败${o.stage ? '·' + esc(o.stage) : ''}</span>`}</td>
        <td class="num">${o.ms ? fmtMs(o.ms) : '—'}</td>
        <td class="dim" title="${esc(JSON.stringify(o.detail ?? {}))}">${esc(Object.values(o.detail ?? {}).join(' ').slice(0, 30))}</td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="dim" style="text-align:center;height:50px">暂无操作记录</td></tr>';
  $('#prune-go').disabled = true;
  $('#prune-out').textContent = '';
}

// ── 数据备份（2026-11-28）：立即备份按钮 + 状态行 ──
async function loadBackupStatus() {
  try {
    const r = await api('/api/backup');
    const d = r.data;
    const fmt = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)}M` : `${Math.round(n / 1024)}K`;
    if (d.latest) {
      const days = d.daysSinceLast;
      const stale = days != null && days >= 3;
      $('#bk-out').innerHTML = `最近快照 ${d.latest.snapshot}（${d.latest.count} 文件 · ${fmt(d.latest.bytes)}）· 保留 ${d.snapshots.length}/${d.keep} 份`
        + (days != null ? ` · ${stale ? `<b style="color:#c25e5e">距上次备份 ${days} 天——该备份了</b>` : `距上次备份 ${days} 天`}` : '');
    } else {
      $('#bk-out').innerHTML = '<b style="color:#c25e5e">还没有快照——点「立即备份」生成第一份</b>';
    }
  } catch (e) {
    $('#bk-out').textContent = '状态读取失败：' + e.message;
  }
}

$('#bk-run').addEventListener('click', async () => {
  const b = $('#bk-run');
  if (b.disabled) return;
  b.disabled = true;
  $('#bk-out').textContent = '打包中…';
  try {
    const r = await api('/api/backup/run', { method: 'POST', timeoutMs: 70_000 });
    const d = r.data;
    const fmt = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)}M` : `${Math.round(n / 1024)}K`;
    toast(`备份完成：${d.files} 文件 ${fmt(d.totalBytes)}`);
    await loadBackupStatus();
  } catch (e) {
    toast('备份失败：' + e.message);
    $('#bk-out').textContent = '失败——' + e.message;
  } finally { b.disabled = false; }
});

$('#ops-refresh').addEventListener('click', () => { loadOps().then(() => toast('已刷新')).catch((e) => toast(e.message)); });
$('#prune-preview').addEventListener('click', async () => {
  try {
    const r = await api('/api/actions/prune', { timeoutMs: 60_000 });
    const d = r.data;
    $('#prune-out').textContent = d.ok ? `将软删 ${d.tasks ?? '?'} 条旧会话条目` : ('预览失败：' + d.error);
    $('#prune-go').disabled = !(d.ok && d.tasks > 0);
  } catch (e) { toast('预览失败：' + e.message); }
});
$('#prune-go').addEventListener('click', async () => {
  if (!confirm('执行清理：软删旧会话条目（删前逐条归档到 sessions.jsonl，删除不可逆但留档可查）。\n确定？')) return;
  try {
    const r = await api('/api/actions/prune', { method: 'POST', body: { confirm: 'PRUNE' }, timeoutMs: 90_000 });
    const d = r.data;
    $('#prune-out').textContent = d.ok ? `完成（输出 ${d.output?.length ?? 0} 行）` : ('失败：' + d.error);
    $('#prune-go').disabled = true;
  } catch (e) { toast('执行失败：' + e.message); }
});
$('#ops-open-logs').addEventListener('click', () => {
  api('/api/actions/open-logs', { method: 'POST', body: {} }).catch((e) => toast(e.message));
});
$('#ops-shutdown').addEventListener('click', async () => {
  const online = $('#modeSwitch').dataset.online === '1';
  const msg = online
    ? '关闭控制台：鱼当前在线，会先自动下线鱼，然后控制台进程退出。\n（外部强杀/崩溃不会触发此联动）\n确定？'
    : '关闭控制台进程？（桌面「鱼缸控制台」图标可随时拉起）\n确定？';
  if (!confirm(msg)) return;
  try {
    const r = await api('/api/actions/shutdown', { method: 'POST', body: { confirm: 'SHUTDOWN' }, timeoutMs: 60_000 });
    toast(r.data.fishOffline ? '鱼已下线，控制台即将退出' : '控制台即将退出');
    $('#ops-proc').innerHTML = '<div class="na-box"><div class="t">控制台正在退出…</div><div class="d">桌面「鱼缸控制台」图标可随时拉起。</div></div>';
  } catch (e) {
    // 连接断开 = 已退出（预期内）
    if (String(e.message).includes('fetch') || String(e.message).includes('Failed')) toast('控制台已退出');
    else toast('关闭失败：' + e.message);
  }
});

// ── 人格卡编辑（G8b：persona.md 主人创作的人格设定——与 core.md 记忆闸门无关，保存即生效）──
const personaState = { hash: null, original: '' };

async function loadPersona() {
  const ta = $('#persona-text');
  try {
    const r = await api('/api/persona');
    const p = r.data.persona;
    if (p.state !== 'ready') {
      ta.value = '';
      ta.disabled = true;
      $('#persona-meta').textContent = 'persona.md 尚未启用（fishpond/persona.md 不存在）';
      $('#persona-save').disabled = true;
      return;
    }
    ta.disabled = false;
    if (ta.value !== p.content && !ta.dataset.dirty) { // 只在非编辑中时覆盖（刷新不打断编辑）
      ta.value = p.content;
      personaState.original = p.content;
      personaState.hash = p.hash;
    }
    $('#persona-meta').textContent = `${p.chars} 字 · ${p.lines} 行 · 基线 ${p.hash}（每次唤醒全文内嵌，太长吃 token）`;
  } catch (e) {
    $('#persona-meta').textContent = '读取失败：' + e.message;
  }
}

$('#persona-text').addEventListener('input', (e) => {
  e.target.dataset.dirty = '1';
  const changed = e.target.value !== personaState.original;
  $('#persona-save').disabled = !changed;
  $('#persona-meta').textContent = changed
    ? `已修改（${e.target.value.length} 字，原 ${personaState.original.length} 字）——保存后鱼下一次唤醒就用新人格`
    : `${personaState.original.length} 字 · 基线 ${personaState.hash}`;
});

$('#persona-reload').addEventListener('click', () => {
  delete $('#persona-text').dataset.dirty;
  $('#persona-text').value = personaState.original;
  $('#persona-save').disabled = true;
  toast('已还原为当前文件内容');
});

$('#persona-save').addEventListener('click', async () => {
  const txt = $('#persona-text').value;
  if (!confirm(`保存人格卡？\n· 立即生效：鱼下一次唤醒就用新人格（无需重启）\n· 旧版本备份到 persona.md.bak\n确定？`)) return;
  try {
    const r = await api('/api/persona', { method: 'POST', body: { content: txt, baseHash: personaState.hash }, timeoutMs: 15000 });
    const p = r.data.persona;
    personaState.original = txt;
    personaState.hash = p.hash;
    delete $('#persona-text').dataset.dirty;
    $('#persona-save').disabled = true;
    $('#persona-meta').textContent = `${p.chars} 字 · 新基线 ${p.hash} · 已生效`;
    toast('人格已保存——下一次唤醒生效');
  } catch (e) {
    toast('保存失败：' + e.message);
    if (String(e.message).includes('外部修改')) loadPersona(); // 基线冲突 → 重拉
  }
});

// 表情硬闸开关（G9b）：一键切换 config.emojiGate.enabled——适配器现读 config，即时生效无需重启
$('#em-gate-btn').addEventListener('click', async () => {
  const btn = $('#em-gate-btn');
  const cur = btn.dataset.on === '1';
  const next = !cur;
  if (!confirm(next
    ? '开启表情硬闸？\n同群最近 5 条发言已带 2 次表情时，本次回复的表情将降级为纯文本（即时生效，无需重启）。'
    : '关闭表情硬闸？\n关闭后她可以按自己的节奏随意发表情（即时生效）。')) return;
  try {
    const gw = Number(document.getElementById('em-gate-window')?.value ?? 5);
    const gm = Number(document.getElementById('em-gate-max')?.value ?? 2);
    const r = await api('/api/emoji/gate', { method: 'POST', body: { enabled: next, window: gw, max: gm } });
    toast(r.data.enabled ? '硬闸已开启（即时生效）' : '硬闸已关闭');
    loadEmoji().catch(() => {});
  } catch (e) { toast('切换失败：' + e.message); }
});

// 硬闸阈值数字自定义（change 即保存，即时生效）
['em-gate-window', 'em-gate-max'].forEach((id) => {
  document.getElementById(id)?.addEventListener('change', async (e) => {
    const body = id === 'em-gate-window'
      ? { window: Number(e.target.value), max: Number(document.getElementById('em-gate-max')?.value ?? 2) }
      : { max: Number(e.target.value), window: Number(document.getElementById('em-gate-window')?.value ?? 5) };
    try {
      await api('/api/emoji/gate', { method: 'POST', body });
      toast('阈值已更新（即时生效）');
    } catch (err) { toast('保存失败：' + err.message); loadEmoji().catch(() => {}); }
  });
});

// 回收站模态交互
$('#em-trash-btn').addEventListener('click', () => {
  $('#trash-modal').classList.remove('hidden');
  loadTrash().catch((e) => toast(e.message));
});
$('#trash-modal-x').addEventListener('click', () => $('#trash-modal').classList.add('hidden'));
$('#trash-list').addEventListener('click', async (e) => {
  if (!e.target.matches('button[data-trash]')) return;
  const { trash, name, desc } = e.target.dataset;
  const newDesc = prompt(`恢复「${name}」的选图描述（可改，留空则不写）：`, desc || '') ?? null;
  if (newDesc === null) return; // 取消
  try {
    await api('/api/emoji/trash/restore', { method: 'POST', body: { trashName: trash, desc: newDesc } });
    toast(`已恢复「${name}」到表情库`);
    loadTrash().catch(() => {});
    loadEmoji().catch(() => {});
  } catch (err) { toast('恢复失败：' + err.message); }
});

// ── 自动化任务页（G8e）：学习/日记按钮手动触发 + 积压 + 日记阅读 ──
const amState = { poll: null };

function amStatusBadge(run) {
  if (!run) return '<span class="bdg skip">未运行过</span>';
  if (run.status === 'running') return `<span class="bdg warnb">运行中 ${Math.round(run.elapsedMs / 1000)}s</span>`;
  if (run.status === 'done') return '<span class="bdg sent">上次完成</span>';
  return `<span class="bdg error">上次出错</span>`;
}

// 任务按钮的前提（2026-12-13 两任务直连化后同一口径）：学习 / 日记都是直连或 ZCode 任一可用即可
// （直连 = glmDirect 已启用且密钥已配；ZCode = patrol.cliPath）。结果按页面缓存，配置页每次加载刷新
let taskCapCache = null;
async function taskCapability() {
  if (taskCapCache) return taskCapCache;
  try {
    const c = (await api('/api/config')).data?.config ?? {};
    taskCapCache = {
      zcode: Boolean(c.patrol?.cliPath),
      direct: c.glmDirect?.enabled === true && Boolean(c.glmDirect?.apiKey),
    };
  } catch { taskCapCache = { zcode: false, direct: false }; }
  return taskCapCache;
}

async function loadAutomations() {
  const r = await api('/api/tasks/status');
  const d = r.data.tasks;

  // 学习积压卡
  const b = d.backlog;
  $('#am-backlog').innerHTML = b
    ? `<div class="card-head"><h2>学习任务积压${b.cursorOverflow ? ' <span style="color:#e07b7b">⚠ 游标越界</span>' : ''}</h2><span class="hint">游标 vs 消息日志行数（纯文件读，零成本）</span></div>
       <div class="card-body"><div class="stats-row">
         <div class="stat"><div class="k">已学到</div><div class="v" style="color:${b.cursorOverflow ? '#e07b7b' : ''}">${esc(String(b.cursorDate ?? '?'))}<small>:${b.cursorLine ?? 0} 行</small></div></div>
         <div class="stat"><div class="k">切片总行</div><div class="v">${b.chatLines}<small>行</small></div></div>
         <div class="stat"><div class="k">积压未学</div><div class="v" style="color:${b.cursorOverflow ? '#e07b7b' : b.unlearned > 100 ? '#d7ac5c' : '#6cc494'}">${b.unlearned}<small>行</small></div></div>
         <div class="stat"><div class="k">行话库最后产出</div><div class="v" style="font-size:13px">${d.vocabMtime ? esc(d.vocabMtime.replace('T', ' ').slice(0, 16)) : '—'}</div></div>
       </div>${b.cursorOverflow ? '<div style="color:#e07b7b;font-size:12px;padding:6px 14px 12px">游标超过日志实际行数（虚推）——学习被短路拦下，需手动回拨 .learner-cursor</div>' : ''}</div>`
    : '';

  // 日记积压卡（G9 加菜：今日是否已写 / 今日素材 / 连续记录 / 最近 7 天缺口）
  const db2 = d.diaryBacklog;
  $('#am-diary-backlog').innerHTML = db2 ? `<div class="card-head"><h2>日记任务积压</h2><span class="hint">今天的素材够不够写、记录断没断（纯文件读，零成本）</span></div>
       <div class="card-body"><div class="stats-row">
         <div class="stat"><div class="k">今日日记</div><div class="v" style="color:${db2.todayWritten ? '#6cc494' : '#d7ac5c'}">${db2.todayWritten ? '✓ 已写 <small>' + (db2.todaySize / 1024).toFixed(1) + 'KB</small>' : '还没写'}</div></div>
         <div class="stat"><div class="k">今日素材</div><div class="v">${db2.todayMsgs}<small>条群消息</small></div></div>
         <div class="stat"><div class="k">连续记录</div><div class="v">${db2.streak}<small>天</small></div></div>
         <div class="stat"><div class="k">近 7 天缺口</div><div class="v" style="color:${db2.missing.length ? '#d7ac5c' : '#6cc494'}">${db2.missing.length ? db2.missing.map((x) => x.slice(5)).join('、') : '无'}</div></div>
       </div></div>`
    : '';

  // 学习 / 日记状态
  const learn = d.runs.learn, diary = d.runs.diary;
  $('#am-learn-badge').innerHTML = amStatusBadge(learn);
  $('#am-diary-badge').innerHTML = amStatusBadge(diary);
  // 任务按钮的前提：两个任务都是直连或 ZCode 任一可用即可（学习 2026-12-13 也直连化了）。各缺各的，分别说明
  const cap = await taskCapability();
  const noLearn = !cap.zcode && !cap.direct;
  const noDiary = !cap.zcode && !cap.direct;
  const noteStyle = 'font-size:11px;color:var(--err);margin-top:6px;line-height:1.6';
  const bothNote = 'config 没配 patrol.cliPath，直连也未启用——在配置页「直连密钥」填好并启用即可用';
  const learnNote = noLearn ? `<div style="${noteStyle}">学习任务需要 ZCode 或直连：${bothNote}。</div>` : '';
  const diaryNote = noDiary ? `<div style="${noteStyle}">日记任务需要 ZCode 或直连：${bothNote}。</div>` : '';
  $('#am-learn-status').innerHTML = runStatusText(learn, 'learn', cap) + learnNote;
  $('#am-diary-status').innerHTML = runStatusText(diary, 'diary', cap) + diaryNote;
  $('#am-learn-go').disabled = learn?.status === 'running' || noLearn;
  $('#am-diary-go').disabled = diary?.status === 'running' || noDiary;
  $('#am-learn-go').title = noLearn ? '需要配置 ZCode 或启用直连' : '';
  $('#am-diary-go').title = noDiary ? '需要配置 ZCode 或启用直连' : '';

  // 卡片小字：当前生效模型（直连可用时学习/日记走 glmDirect 组，providerId 带 direct: 前缀；配置页「脑子（模型）」可改）
  const fmtModel = (m) => m ? `${m.modelId} · ${m.options?.reasoningLevel ?? '默认档'}${String(m.providerId ?? '').startsWith('direct:') ? '（直连）' : ''}` : '（未配置，走全局默认）';
  const lm = $('#am-learn-model'); if (lm) lm.textContent = `生效模型：${fmtModel(d.models?.learn)} · 配置页「脑子（模型）」可改 · 产出进候选区待审阅转正`;
  const dm = $('#am-diary-model'); if (dm) dm.textContent = `生效模型：${fmtModel(d.models?.diary)} · 配置页「脑子（模型）」可改 · 产物落在下方日记列表`;
}

// 任务书外写入报告（2026-11-28，后端 task-guard.mjs）：任务动了任务书没让它动的文件时，状态行下面亮一行
// 另一个任务在本次运行期间也跑过时（s.concurrent），新增的文件分不清是谁写的，后端不隔离、只报告
function strayHtml(s) {
  if (!s || s.checkError) return s?.checkError ? `<div class="send-meta" style="color:#e07b7b">⚠ 越界检查失败：${esc(s.checkError)}</div>` : '';
  // 文件名由模型决定，一律过 esc——不能让任务写出的文件名把标签带进管理面板
  const failed = s.quarantineFailed ?? [];
  const parts = [
    ...failed.map((x) => `${esc(x.rel)}（隔离失败：${esc(x.error)}）`),
    ...(s.modified ?? []).map((x) => `${esc(x)}（被改动，请检查）`),
    ...(s.removed ?? []).map((x) => `${esc(x)}（被删除）`),
    ...(s.added ?? []).filter((x) => !failed.some((f) => f.rel === x)).map((x) => (s.quarantineDir ? `${esc(x)}（已隔离）` : `${esc(x)}（未隔离）`)),
  ];
  if (!parts.length) return '';
  if (s.concurrent) return `<div style="font-size:11px;color:#e07b7b;margin-top:4px">⚠ 任务运行期间任务书之外的文件有变化：${parts.join('、')}（另一个任务期间也在跑，可能是它写的——新增的没有隔离，原样留在鱼缸里）</div>`;
  return `<div style="font-size:11px;color:#e07b7b;margin-top:4px">⚠ 任务动了任务书之外的文件：${parts.join('、')}</div>`;
}

// 任务会话 ID（2026-11-28 挂账销账）：任务跑完保留 ZCode sessionId——事后要翻原会话排查
// "模型当时到底干了什么"时，复制这串去会话工具里定位（控制台不做打开会话功能，给到 id 即可）
function sessIdHtml(run) {
  return run?.sessionId ? `<div style="font-size:10.5px;color:var(--mute);margin-top:2px">会话 <span style="user-select:all">${esc(String(run.sessionId))}</span></div>` : '';
}

function runStatusText(run, kind, cap = null) {
  if (!run || run.status === 'error' && !run.error && !run.finishedAt) return '<span style="color:var(--mute)">还没跑过——点下面按钮开始第一次</span>';
  if (run.status === 'running') {
    const how = cap?.direct ? '直连执行：读积压、一次出结果，通常一两分钟内' : '经 ZCode 会话：读积压提取行话，可能要几分钟';
    return `<div><span class="bdg warnb">运行中 ${Math.round(run.elapsedMs / 1000)}s</span></div>
      <div style="font-size:11px;color:var(--mute);margin-top:4px">${kind === 'learn' ? how : '写今天的吐槽日记，一两分钟'}——完成后自动刷新</div>`;
  }
  if (run.status === 'done') {
    return `<div><span class="send-ok">✓ 上次完成</span> <span class="send-meta">耗时 ${fmtMs(run.elapsedMs)}${run.finishedAt ? ' · ' + new Date(run.finishedAt).toTimeString().slice(0, 5) : ''}</span></div>${run.note ? `<div class="detail-note">${esc(run.note)}</div>` : ''}${sessIdHtml(run)}${strayHtml(run.stray)}`;
  }
  return `<div><span class="send-bad">✗ 上次出错</span></div><div class="send-meta">${esc(run.error ?? '')}</div><div style="font-size:10.5px;color:var(--mute)">可重试</div>${sessIdHtml(run)}${strayHtml(run.stray)}`;
}

// 触发 + 运行期间 5s 轮询
async function triggerTask(kind) {
  const label = kind === 'learn' ? '学习' : '写日记';
  try {
    const j = await api('/api/tasks/run', { method: 'POST', body: { kind, confirm: 'RUN' } });
    if (j.data?.skipped) { toast(j.data.message); loadAutomations().catch(() => {}); return; }
    toast(label + '任务已启动');
  } catch (e) {
    toast('启动失败：' + e.message);
    return;
  }
  loadAutomations().catch(() => {});
  // 运行期间挂轮询（loadAutomations 内部在 done 后自动停止——running 时 loadAutomations 会重新挂）
  pollEvery('task-run', 5000, async () => {
    const r = (await api('/api/tasks/status')).data.tasks;
    const running = r.runs[kind]?.status === 'running';
    await loadAutomations().catch(() => {});
    if (!running) {
      pollTasks.delete('task-run');
      if (kind === 'diary') loadDiary().catch(() => {}); // 日记完成后刷新列表（新文件落盘要重新拉）
    }
  });
}

$('#am-learn-go').addEventListener('click', () => {
  if (!confirm('立即学习？\n· 按配置页「学习任务模型」运行（有模型成本），读约 400 行积压消息\n· 产出行话候选，稍后去审阅页转正\n确定？')) return;
  triggerTask('learn');
});
$('#am-diary-go').addEventListener('click', () => {
  if (!confirm('写今日日记？\n· 按配置页「日记任务模型」运行，一两分钟\n· 产物出现在下方日记列表\n确定？')) return;
  triggerTask('diary');
});
$('#am-refresh').addEventListener('click', () => { loadAutomations().then(() => toast('已刷新')).catch((e) => toast(e.message)); });

// ── 日记列表与阅读 ──
function renderDiary(md) {
  // 零依赖轻量 md 渲染：先整体转义，再做有限的白名单语法处理
  let h = esc(md);
  h = h.replace(/^### (.+)$/gm, '<h4>$1</h4>')
    .replace(/^## (.+)$/gm, '<h3>$1</h3>')
    .replace(/^# (.+)$/gm, '<h2>$1</h2>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/^[-*] (.+)$/gm, '<div style="padding-left:16px">· $1</div>')
    .replace(/\n{2,}/g, '<br><br>')
    .replace(/\n/g, '<br>');
  return h;
}

async function loadDiary(openName) {
  const r = await api('/api/diary');
  const d = r.data.diary;
  const list = $('#diary-list');
  if (d.state !== 'ready' || !d.items.length) {
    list.innerHTML = '<div class="na-box"><div class="t">还没有日记</div><div class="d">点上方「写今日日记」让她开始记录。</div></div>';
    $('#am-diary-hint').textContent = '';
    return;
  }
  $('#am-diary-hint').textContent = `${d.items.length} 篇 · 点击阅读 · 悬停右侧 × 删除`;
  list.innerHTML = d.items.map((i) => `<div class="mem-item" style="cursor:pointer" data-diary="${esc(i.name)}">
    <div>
      <div class="mi-text">${esc(i.name.replace('.md', ''))} 的日记</div>
      <div class="mi-meta"><span>${(i.size / 1024).toFixed(1)}KB</span><span>${esc(i.mtime.replace('T', ' ').slice(0, 16))}</span></div>
    </div>
    <button class="mi-more" data-diary-del="${esc(i.name)}" title="删除（删前归档留痕）" style="height:auto;padding:2px 0">×</button>
  </div>`).join('');
}

$('#diary-list').addEventListener('click', async (e) => {
  // 删除按钮先于阅读判定（按钮在 mem-item 内部，closest('[data-diary]') 会命中整卡）
  const del = e.target.closest('[data-diary-del]');
  if (del) {
    const name = del.dataset.diaryDel;
    if (!confirm(`删除「${name.replace('.md', '')} 的日记」？\n内容会先归档留痕（fish-adapter/logs/diary-deleted.jsonl），误删可手工写回恢复。`)) return;
    try {
      await api('/api/diary/' + encodeURIComponent(name), { method: 'DELETE' });
      toast('已删除（已归档留痕）');
      loadDiary().catch(() => {});
    } catch (err) { toast('删除失败：' + err.message); }
    return;
  }
  const item = e.target.closest('[data-diary]');
  if (!item) return;
  const name = item.dataset.diary;
  try {
    const r = await fetch('/api/diary/' + encodeURIComponent(name));
    const md = await r.text();
    $('#diary-reader').classList.remove('hidden');
    $('#diary-reader-name').textContent = name;
    $('#diary-reader-body').innerHTML = renderDiary(md);
    $('#diary-reader').scrollIntoView({ behavior: 'smooth' });
  } catch (err) { toast('读取失败：' + err.message); }
});
$('#diary-reader-close').addEventListener('click', () => $('#diary-reader').classList.add('hidden'));

// ── 启动 ──
window.__cfg = { loadConfig, fieldDefs, fieldInput, cfgState, providerOptions, modelOptions, directModelOptions, switchTransport, switchProvider, fetchDirectModels, currentProvider, chatTrioDirect, collectPatch, transportNote, transportText, subheads, topNote, transportHint, patchWillDirect, renderDiffModal, getTaskCap: () => ({ ...taskCapCache }), setTaskCap: (v) => { taskCapCache = v; }, loadAutomations }; // 调试钩子（get/setTaskCap：浏览器里切任务按钮的前提，验证置灰两态用）（排障用，无敏感）
$('#btn-refresh').addEventListener('click', () => { renderHealth(); renderOverview(); toast('已手动刷新'); });
setInterval(() => { $('#clock').textContent = new Date().toTimeString().slice(0, 8); }, 1000);
route();
pollEvery('health', 3000, renderHealth);
pollEvery('overview', 3000, renderOverview);
