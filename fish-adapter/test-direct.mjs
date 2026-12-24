// 直连客户端离线测试（2026-12-12）：wake/direct.mjs 对 wake/fake-glm-server.mjs 跑
// 覆盖：往返与 usage 映射 / 思考采集 / 请求形态（无 tools、参数、图片块）/ 跨块中文与半帧 / 超时文本 /
//       非 2xx 与错误帧 / 流提前结束 / 结束原因处理 / key 不外泄 / 不支持的图片跳过 / stop() 中止在途 /
//       safe 层集成（wake.jsonl 字段、超时归类、熔断对直连同样生效）
// 跑法：node test-direct.mjs，退出码 0 = 全过
import { STATE_ROOT, cleanOnExit } from './test-setup.mjs';
import { createDirectClient } from './wake/direct.mjs';
import { createWakeSafe } from './wake/safe.mjs';
import { startFakeGlm, FAKE_KEY, FAKE_MODEL } from './wake/fake-glm-server.mjs';
import { DIRECT_PROVIDERS, SEARCH_PROVIDERS, directBaseUrlOf } from './wake/providers.mjs';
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

// —— D22~ 供应商档案（2026-12-12）：直连不只智谱。请求按档案拼；智谱是缺省档案，请求体与只有智谱时逐字段相同 ——
{
  // 两个端点：一个按 DeepSeek 的用量字段回话；一个"严格"——请求体里出现陌生参数就拒绝
  const ds = await startFakeGlm({ models: [FAKE_MODEL, 'deepseek-flash', 'any-model'], usageStyle: 'deepseek' });
  const strict = await startFakeGlm({ models: ['any-model', 'm'], rejectFields: ['thinking', 'reasoning_effort', 'stream_options'] });
  const mkP = (s2, over) => createDirectClient({ ...baseCfg, glmDirect: { ...baseCfg.glmDirect, baseUrl: s2.baseUrl, ...over } });
  const keys = (s2) => JSON.stringify(Object.keys(s2.requests.at(-1).body));

  const c0 = mkP(ds, {});
  const r0 = await c0.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(keys(ds) === JSON.stringify(['model', 'stream', 'messages', 'thinking', 'reasoning_effort']), 'D22 缺省档案 = 智谱：请求体的键与只有智谱时逐字段相同（没有多带流式选项之类）', keys(ds));
  ok(r0.provider === 'zhipu', 'D22b 返回值带供应商 id', String(r0.provider));
  c0.stop();

  const cd = mkP(ds, { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' });
  const rd = await cd.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  const bd = ds.requests.at(-1).body;
  ok(rd.provider === 'deepseek' && bd.thinking?.type === 'enabled' && bd.reasoning_effort === 'high' && bd.stream_options?.include_usage === true && bd.model === 'deepseek-flash', 'D23 DeepSeek 档案：思考开启 + 档位取配置值 + 流式带用量', JSON.stringify(bd).slice(0, 170));
  ok(rd.usage?.inputTokens === 12 && rd.usage?.cacheReadTokens === 4 && rd.usage?.outputTokens === 7, 'D23b DeepSeek 字段名的用量（prompt_cache_hit_tokens）也映射到缓存命中数', JSON.stringify(rd.usage));
  cd.stop();
  const cd2 = mkP(ds, { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: '' });
  await cd2.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(ds.requests.at(-1).body.reasoning_effort === 'low', 'D23c 没配档位 → 用档案的缺省档（这家官方默认是 high，显式传 low 才是便宜快档）', String(ds.requests.at(-1).body.reasoning_effort));
  cd2.stop();

  const cc = mkP(strict, { provider: 'custom', model: 'any-model', reasoningEffort: 'low' });
  const rc = await cc.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(rc.provider === 'custom' && rc.content === '好的' && keys(strict) === JSON.stringify(['model', 'stream', 'messages']), 'D24 自定义档案：只发模型 / 流式 / 消息三样（配置里残留的档位也不传），拒绝陌生参数的严格端点能过', `${rc.content} keys=${keys(strict)}`);
  cc.stop();
  const cu = mkP(strict, { provider: 'openai', model: 'any-model', reasoningEffort: 'low' });
  const ru = await cu.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(ru.provider === 'custom' && keys(strict) === JSON.stringify(['model', 'stream', 'messages']), 'D25 配了不认识的供应商 → 按自定义处理（不猜是哪一家）', String(ru.provider));
  cu.stop();
  // 对照：同一个严格端点，带智谱参数的请求会被拒——证明上面"能过"确实是因为自定义档案没带那些参数
  const cz = mkP(strict, {});
  const ez = await errOf(cz.wakeOnce('FAKE:OK', { timeoutMs: 8000 }));
  ok(/direct-http-400/.test(ez) && /thinking/.test(ez), 'D24b 对照：带智谱参数的请求被严格端点拒绝', ez);

  const cn = createDirectClient({ ...baseCfg, glmDirect: { enabled: true, provider: 'custom', apiKey: FAKE_KEY, model: 'm' } });
  const en = await errOf(cn.wakeOnce('FAKE:OK', { timeoutMs: 8000 }));
  ok(/direct-no-baseurl/.test(en), 'D26 自定义供应商没填接口地址 → 明确报错（不是含糊的网址解析失败）', en);
  ok(directBaseUrlOf({ glmDirect: { provider: 'deepseek' } }) === DIRECT_PROVIDERS.deepseek.baseUrl, 'D27a 预置供应商没填地址 → 档案默认地址');
  ok(directBaseUrlOf({ glmDirect: { provider: 'deepseek', baseUrl: 'https://relay.invalid/v4/' } }) === 'https://relay.invalid/v4', 'D27b 填了地址就用填的（走中转；去掉末尾斜杠）');
  ok(directBaseUrlOf({ glmDirect: { provider: 'custom' } }) === '', 'D27c 自定义供应商没有默认地址');

  // 图片格式按档案：DeepSeek 收 gif / webp，智谱只收 jpg / png
  const dir = mkdtempSync(join(tmpdir(), 'direct-provider-img-'));
  cleanOnExit(dir);
  const gif = Buffer.from('GIF89a-provider-gif');
  writeFileSync(join(dir, 'c.gif'), gif);
  const gifAtt = [{ kind: 'image', localPath: join(dir, 'c.gif'), filename: 'c.gif', mimeType: 'image/gif' }];
  const cg = mkP(ds, { provider: 'deepseek', model: 'deepseek-flash' });
  await cg.wakeOnce('看图 FAKE:OK', { timeoutMs: 8000, attachments: gifAtt });
  const parts = ds.requests.at(-1).body.messages[0].content;
  ok(Array.isArray(parts) && parts[0]?.image_url?.url === `data:image/gif;base64,${gif.toString('base64')}`, 'D28 DeepSeek 档案：gif 附件被内联（官方接口页列了 GIF / WebP）', Array.isArray(parts) ? String(parts[0]?.type) : typeof parts);
  cg.stop();
  const cz2 = mkP(ds, {});
  await cz2.wakeOnce('看图 FAKE:OK', { timeoutMs: 8000, attachments: gifAtt });
  ok(typeof ds.requests.at(-1).body.messages[0].content === 'string', 'D28b 智谱档案：gif 仍不内联（与改造前一致，这一轮她看不到这张图）');
  cz2.stop();
  await ds.close();
  await strict.close();
}

// —— D29 供应商档案：Kimi 两条线（2026-12-24）：开放平台（按量）与 Kimi Code（订阅套餐）——
// 共同点：K3 系列不传 thinking（不支持 / 关思考被拒），思考强度走顶层 reasoning_effort（low / high / max），流式带 stream_options.include_usage。
// 不同点：端点与模型名各一套、密钥不通用；订阅套餐没有搜索子档案。假端点收 JSON 解析，不出本机。
{
  const k = await startFakeGlm({ models: ['k3.2-flash', 'k3.1-pro', 'kimi-k3.1-pro'] });
  const mkK = (over) => createDirectClient({ ...baseCfg, glmDirect: { ...baseCfg.glmDirect, provider: 'kimi-code', baseUrl: k.baseUrl, apiKey: FAKE_KEY, model: 'k3.2-flash', reasoningEffort: '', ...over } });
  const c1 = mkK({});
  const r1 = await c1.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  const b1 = k.requests.at(-1).body;
  ok(r1.provider === 'kimi-code' && JSON.stringify(Object.keys(b1)) === JSON.stringify(['model', 'stream', 'messages', 'reasoning_effort', 'stream_options']) && b1.reasoning_effort === 'low' && b1.stream_options?.include_usage === true, 'D29a Kimi Code 档案：不带 thinking、带 reasoning_effort 与流式用量；没配档位用缺省 low', JSON.stringify(b1).slice(0, 170));
  ok(r1.usage?.inputTokens === 12, 'D29b 流式用量解析正常', JSON.stringify(r1.usage));
  c1.stop();
  const c2 = mkK({ reasoningEffort: 'high', model: 'k3.1-pro' });
  await c2.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(k.requests.at(-1).body.reasoning_effort === 'high' && k.requests.at(-1).body.model === 'k3.1-pro', 'D29c 页面选的档位与模型原样传', String(k.requests.at(-1).body.reasoning_effort));
  c2.stop();
  const c3 = mkK({ provider: 'kimi', model: 'kimi-k3.1-pro' });
  const r3 = await c3.wakeOnce('FAKE:OK', { timeoutMs: 8000 });
  ok(r3.provider === 'kimi' && !('thinking' in k.requests.at(-1).body), 'D29d Kimi 开放平台档案：同样不传 thinking', r3.provider);
  c3.stop();
  ok(DIRECT_PROVIDERS.kimi.baseUrl === 'https://api.moonshot.cn/v1' && DIRECT_PROVIDERS['kimi-code'].baseUrl === 'https://api.kimi.com/coding/v1', 'D29e 两家默认接口地址分开（按量 vs 订阅）');
  ok(DIRECT_PROVIDERS.kimi.models.every((m) => m.id !== 'kimi-k3.2-flash') && DIRECT_PROVIDERS['kimi-code'].models.some((m) => m.id === 'k3.2-flash'), 'D29f 模型清单按线路分开：开放平台未上线的不列，订阅线列 k3.2-flash');
  ok(DIRECT_PROVIDERS['kimi-code'].search === undefined && DIRECT_PROVIDERS.kimi.search === SEARCH_PROVIDERS.kimi, 'D29g 订阅套餐没有搜索子档案；开放平台有');
  await k.close();
}

await srv.close();
console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
