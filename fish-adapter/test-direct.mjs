// 直连客户端离线测试（2026-12-12）：wake/direct.mjs 对 wake/fake-glm-server.mjs 跑
// 覆盖：往返与 usage 映射 / 思考采集 / 请求形态（无 tools、参数、图片块）/ 跨块中文与半帧 / 超时文本 /
//       非 2xx 与错误帧 / 流提前结束 / 结束原因处理 / key 不外泄 / 不支持的图片跳过 / stop() 中止在途 /
//       safe 层集成（wake.jsonl 字段、超时归类、熔断对直连同样生效）
// 跑法：node test-direct.mjs，退出码 0 = 全过
import { STATE_ROOT, cleanOnExit } from './test-setup.mjs';
import { createDirectClient } from './wake/direct.mjs';
import { createWakeSafe } from './wake/safe.mjs';
import { startFakeGlm, FAKE_KEY, FAKE_MODEL } from './wake/fake-glm-server.mjs';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}
const errOf = async (p) => { try { await p; return ''; } catch (e) { return String(e.message); } };

const srv = await startFakeGlm();
const baseCfg = {
  glmDirect: { enabled: true, baseUrl: srv.baseUrl, apiKey: FAKE_KEY, model: FAKE_MODEL, reasoningEffort: 'low' },
  patrol: { minWakeIntervalMs: 0, maxDailyWakes: 1000, silentHours: null },
};
const mk = (over = {}) => createDirectClient({ ...baseCfg, glmDirect: { ...baseCfg.glmDirect, ...over } });

// —— D1-D3 正常往返 + 请求形态 ——
{
  const c = mk();
  const r = await c.wakeOnce('你好 FAKE:OK', { timeoutMs: 8000 });
  ok(r.content === '好的' && r.thinking === '想一下' && r.stopReason === 'stop', 'D1 往返：正文 + 思考 + 结束原因', JSON.stringify(r).slice(0, 120));
  ok(r.model === FAKE_MODEL, 'D1b 返回值带响应里的 model（探针断言用）', String(r.model));
  ok(JSON.stringify(r.usage) === JSON.stringify({ inputTokens: 12, outputTokens: 7, totalTokens: 19, cacheReadTokens: 4, reasoningTokens: 3 }), 'D2 usage 五字段映射成 ZCode 口径（控制台只认这五个键）', JSON.stringify(r.usage));
  const q = srv.requests.at(-1);
  ok(q.method === 'POST' && q.path === '/v4/chat/completions' && q.auth === `Bearer ${FAKE_KEY}`, 'D3 请求：POST {baseUrl}/chat/completions + Bearer 头', `${q.method} ${q.path} auth=${q.auth ? '有' : '无'}`);
  const b = q.body;
  ok(b.model === FAKE_MODEL && b.stream === true && !('tools' in b) && !('tool_choice' in b), 'D3b 请求体：配置的模型 + 流式，且不带任何工具字段（物理无工具面）', JSON.stringify(Object.keys(b)));
  ok(b.thinking?.type === 'enabled' && b.reasoning_effort === 'low', 'D3c thinking 开启 + 档位取配置值', JSON.stringify([b.thinking, b.reasoning_effort]));
  ok(b.messages?.length === 1 && b.messages[0].role === 'user' && b.messages[0].content === '你好 FAKE:OK', 'D3d 第一版只去头：整串 prompt 原样作为一条 user 消息（不拆 system）', JSON.stringify(b.messages).slice(0, 100));
  c.stop();
}

// —— D4 缺 usage ——
{
  const c = mk();
  const r = await c.wakeOnce('FAKE:NOUSAGE', { timeoutMs: 8000 });
  ok(r.content === '好的' && r.usage === null, 'D4 上游没给 usage → null（不编数），正文照常', JSON.stringify(r));
  c.stop();
}

// —— D5 跨块中文与半帧 ——
{
  const c = mk();
  const r = await c.wakeOnce('FAKE:FRAG', { timeoutMs: 8000 });
  ok(r.content === '中文回复跨块' && r.thinking === '想一下' && r.stopReason === 'stop', 'D5 按 2 字节分块发送：中文与半帧跨块不丢不乱', JSON.stringify(r).slice(0, 140));
  c.stop();
}

// —— D6 超时文本 ——
{
  const c = mk();
  const t0 = Date.now();
  const e = await errOf(c.wakeOnce('FAKE:HANG', { timeoutMs: 400 }));
  ok(/wake-timeout/.test(e) && Date.now() - t0 < 2000, 'D6 超时抛 wake-timeout（safe 层按它归类 timeout）', `err=${e} elapsed=${Date.now() - t0}`);
  ok(c.inFlight() === 0, 'D6b 超时后在途计数归零', `inFlight=${c.inFlight()}`);
  c.stop();
}

// —— D7 stop() 中止在途 ——
{
  const c = mk();
  const p = c.wakeOnce('FAKE:HANG', { timeoutMs: 8000 });
  await sleep(150);
  c.stop();
  const t0 = Date.now();
  const e = await errOf(p);
  ok(/direct-stopped/.test(e) && Date.now() - t0 < 1500, 'D7 stop() 立即中止在途请求（不等超时）', `err=${e}`);
}

// —— D8-D10 非 2xx ——
{
  const c = mk();
  const e429 = await errOf(c.wakeOnce('FAKE:HTTP429', { timeoutMs: 8000 }));
  ok(/direct-http-429/.test(e429) && /并发超限/.test(e429), 'D8 429：状态码 + 上游错误消息', e429);
  const e500 = await errOf(c.wakeOnce('FAKE:HTTP500', { timeoutMs: 8000 }));
  ok(/direct-http-500/.test(e500) && /上游内部错误/.test(e500), 'D9 500：状态码 + 上游错误消息', e500);
  const e502 = await errOf(c.wakeOnce('FAKE:BADJSON', { timeoutMs: 8000 }));
  ok(/direct-http-502/.test(e502) && /bad gateway/.test(e502), 'D10 错误体不是 JSON：状态码 + 原文截断', e502);
  c.stop();
}

// —— D11 key 不外泄 ——
{
  const c = mk();
  const e = await errOf(c.wakeOnce('FAKE:ECHOKEY', { timeoutMs: 8000 }));
  ok(!e.includes(FAKE_KEY) && e.includes('<redacted>') && /direct-http-401/.test(e), 'D11 上游在错误消息里回显 key → 对外错误里被抹掉', e);
  const logFile = join(STATE_ROOT, 'logs', 'adapter.log');
  const logText = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  ok(!logText.includes(FAKE_KEY), 'D11b 运行日志全文不含 key', `bytes=${logText.length}`);
  c.stop();
}

// —— D12 错误帧 ——
{
  const c = mk();
  const e = await errOf(c.wakeOnce('FAKE:ERRFRAME', { timeoutMs: 8000 }));
  ok(/direct-api-error/.test(e) && /安全审核/.test(e), 'D12 流里夹带 error 帧 → 整次失败（不带半截正文去发）', e);
  c.stop();
}

// —— D13 流提前结束 ——
{
  const c = mk();
  const e = await errOf(c.wakeOnce('FAKE:TRUNC', { timeoutMs: 8000 }));
  ok(/direct-truncated/.test(e), 'D13 没有结束帧就断开 → 失败（不把半截当完整回复）', e);
  c.stop();
}

// —— D14-D16 结束原因 ——
{
  const c = mk();
  const r = await c.wakeOnce('FAKE:LEN', { timeoutMs: 8000 });
  ok(r.content === '被截断的半句' && r.stopReason === 'length', 'D14 finish=length 且有正文：照常交付（与 safe 层现状一致）', JSON.stringify(r).slice(0, 100));
  const es = await errOf(c.wakeOnce('FAKE:SENSITIVE', { timeoutMs: 8000 }));
  ok(/direct-finish-sensitive/.test(es), 'D15 finish=sensitive 且无正文 → 失败', es);
  const ee = await errOf(c.wakeOnce('FAKE:EMPTY', { timeoutMs: 8000 }));
  ok(/direct-empty/.test(ee), 'D16 正常收尾但一个字没输出 → 失败（记 error，不记成已发）', ee);
  c.stop();
}

// —— D17-D19 图片 ——
{
  const dir = mkdtempSync(join(tmpdir(), 'fish-direct-img-'));
  cleanOnExit(dir);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8]);
  const gif = Buffer.from('GIF89a-secret-gif-bytes');
  writeFileSync(join(dir, 'a.jpg'), jpg);
  writeFileSync(join(dir, 'b.png'), png);
  writeFileSync(join(dir, 'c.gif'), gif);
  const att = (filename, mimeType) => ({ kind: 'image', localPath: join(dir, filename), filename, mimeType });
  const attachments = [att('a.jpg', 'image/jpeg'), att('b.png', 'image/png'), att('c.gif', 'image/gif'), att('missing.png', 'image/png')];
  const before = JSON.stringify(attachments);
  const c = mk();
  const r = await c.wakeOnce('看图 FAKE:OK', { timeoutMs: 8000, attachments });
  ok(r.content === '好的', 'D17a 带图往返正常');
  const content = srv.requests.at(-1).body.messages[0].content;
  ok(Array.isArray(content) && content.length === 3, 'D17b 有图时 content 为数组：2 张图 + 1 段文字（gif 与读不到的被跳过）', `len=${Array.isArray(content) ? content.length : typeof content}`);
  const urls = content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url);
  ok(urls[0] === `data:image/jpeg;base64,${jpg.toString('base64')}` && urls[1] === `data:image/png;base64,${png.toString('base64')}`, 'D17c data URL：mime 正确、内容与文件逐字节一致、顺序保持（适配器已按从新到旧排好）', urls.map((u) => u.slice(0, 30)).join(' | '));
  ok(content.at(-1).type === 'text' && content.at(-1).text === '看图 FAKE:OK', 'D17d 文字块排在图片块之后');
  ok(!JSON.stringify(srv.requests.at(-1).body).includes(gif.toString('base64')), 'D17e 不支持的格式（gif）不进请求体');
  ok(JSON.stringify(attachments) === before, 'D17f 附件对象不被改写（trace 仍只记路径，不会写入整段 base64）');
  const r2 = await c.wakeOnce('单图 FAKE:OK', { timeoutMs: 8000, attachments: [att('a.jpg', 'image/jpeg')] });
  ok(r2.content === '好的' && srv.requests.at(-1).body.messages[0].content.length === 2, 'D18 单图：1 图 + 1 文字');
  await c.wakeOnce('无图 FAKE:OK', { timeoutMs: 8000, attachments: [] });
  ok(typeof srv.requests.at(-1).body.messages[0].content === 'string', 'D19 无图时 content 是字符串（不套数组）');
  c.stop();
}

// —— D20 key 确实进了请求头 ——
{
  const c = mk({ apiKey: 'wrong-key-0123456789abcdef' });
  const e = await errOf(c.wakeOnce('FAKE:OK', { timeoutMs: 8000 }));
  ok(/direct-http-401/.test(e), 'D20 换一个错的 key → 401（证明请求头带的是配置里的 key）', e);
  c.stop();
}

// —— D21 safe 层集成：wake.jsonl 字段 / 超时归类 / 熔断 ——
{
  const WAKE_LOG = join(STATE_ROOT, 'logs', 'wake.jsonl');
  const lastRow = () => readFileSync(WAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  const c = mk();
  const safe = createWakeSafe({ ...baseCfg, patrol: { ...baseCfg.patrol, wakeTimeoutMs: 8000 } }, c);
  const r1 = await safe.wakeSafe('g:d1', 'FAKE:OK', { batchId: 'd1', msgs: 1 });
  ok(r1.content === '好的' && r1.usage?.inputTokens === 12, 'D21 safe 层拿到正文与映射后的 usage', JSON.stringify(r1).slice(0, 120));
  ok(lastRow().result === 'sent' && lastRow().usage?.inputTokens === 12 && lastRow().lines === 1, 'D21a wake.jsonl 记 sent，usage 是 ZCode 口径的五个键', JSON.stringify(lastRow().usage));
  const r2 = await safe.wakeSafe('g:d1', 'FAKE:SILENT', { batchId: 'd2', msgs: 1 });
  ok(r2.silent === true && lastRow().result === 'silent', 'D21b [SILENT] 照常判成 silent（判定仍在 safe 层）');
  const safeT = createWakeSafe({ ...baseCfg, patrol: { ...baseCfg.patrol, wakeTimeoutMs: 400 } }, c);
  const r3 = await safeT.wakeSafe('g:d3', 'FAKE:HANG', { batchId: 'd3', msgs: 1 });
  ok(/wake-timeout/.test(String(r3.error)) && lastRow().result === 'timeout', 'D21c 超时在 wake.jsonl 里记成 timeout（不是 error）', `row=${JSON.stringify(lastRow()).slice(0, 120)}`);
  for (let i = 0; i < 3; i++) await safe.wakeSafe('g:df', 'FAKE:HTTP500', { batchId: `df${i}`, msgs: 1 });
  const r4 = await safe.wakeSafe('g:df', 'FAKE:OK', { batchId: 'df9', msgs: 1 });
  ok(r4.skipped === true && /circuit-open/.test(String(r4.reason)), 'D21d 连续 3 次上游 500 → 第 4 次被按群熔断拦下（熔断对直连同样生效）', JSON.stringify(r4).slice(0, 100));
  c.stop();
}

await srv.close();
console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
