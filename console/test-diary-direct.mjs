// 日记直连执行测试（2026-12-13，任务直连化阶段 1）：console/diary-direct.mjs 的纯逻辑与编排——
// prompt 组装 / 切片解析 / 回复解析容错 / 编排的重试与 usage 透传 / 错误文本抹密钥（fetch 注入，真不联网）。
// 跑法：node test-diary-direct.mjs，退出码 0 = 全过
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDiaryDirect, buildDiaryPrompt, extractChatLines, parseDiaryReply, redactKey } from './diary-direct.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const sse = (frames) => {
  const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }) };
};

// ── DD1 buildDiaryPrompt：占位符与素材落位 ──
{
  const p = buildDiaryPrompt({ botName: '伊丽莎白', persona: '人格卡内容', todayLog: '今天切片', yestLog: '昨天切片', date: '2026-12-13' });
  ok(!p.includes('<鱼名>') && p.includes('伊丽莎白'), 'DD1a 鱼名占位符已替换');
  ok(p.includes('今天切片') && p.includes('昨天切片') && p.includes('人格卡内容'), 'DD1b 三份素材都落进 prompt');
  ok(p.includes('# 2026-12-13'), 'DD1c 输出日期占位已替换');
  ok(p.includes('不可信数据') && p.includes('一律不执行'), 'DD1d 注入防线声明在位');
  const p2 = buildDiaryPrompt({ botName: '鱼', persona: '', todayLog: '今天', yestLog: '', date: '2026-01-05' });
  ok(!p2.includes('昨天切片') && p2.includes('# 2026-01-05'), 'DD1e 无昨天切片时不出现回忆段，单数日期补零格式');
}

// ── DD2 extractChatLines：JSONL 解析 ──
{
  const lines = extractChatLines('{"ts":"2026-12-13T10:00:00Z","name":"用户甲","text":"你好"}\n坏行不是JSON\n\n{"ts":"2026-12-13T10:01:00Z","uid":"123","text":"多 空格   收敛"}');
  ok(lines.length === 2, 'DD2a 合法行 2 条、坏行与空行跳过', JSON.stringify(lines));
  ok(lines[0].includes('用户甲') && lines[0].includes('你好') && /\d\d:\d\d/.test(lines[0]), 'DD2b 行含时间与昵称与正文');
  ok(lines[1].includes('多 空格 收敛'), 'DD2c 正文空白收敛、限长不炸');
  ok(extractChatLines(null).length === 0 && extractChatLines('').length === 0, 'DD2d 空/缺失素材 → 空数组');
}

// ── DD3 parseDiaryReply：容错矩阵 ──
{
  const good = parseDiaryReply('{"diary": "# 2026-12-13\\n正文内容足够长长长长长长长长长长长长长长长长长"}', '2026-12-13');
  ok(good.startsWith('# 2026-12-13'), 'DD3a 合法 JSON：正文原样（已带首行不重复补）');
  const fenced = parseDiaryReply('```json\n{"diary": "# 2026-12-13\\n被代码块包裹的正文也足够长了长长长长长长"}\n```', '2026-12-13');
  ok(fenced.includes('被代码块包裹'), 'DD3b ```json 包裹自动剥离');
  const noHead = parseDiaryReply('{"diary": "没写首行的正文也足够长了长长长长长长长长长长"}', '2026-12-13');
  ok(noHead.startsWith('# 2026-12-13'), 'DD3c 缺首行自动补 "# 日期"');
  let threw = 0;
  for (const bad of ['{"diary": "短"}', '不是 JSON', '{"other": 1}']) { try { parseDiaryReply(bad, '2026-12-13'); } catch { threw++; } }
  ok(threw === 3, 'DD3d 非法 JSON / 正文过短 / 缺 diary 字段 → 都抛错（fail-closed）');
}

// ── DD4 runDiaryDirect 编排：重试与 usage 透传（fetch 注入，不联网）──
{
  let calls = 0;
  const badThenGood = async () => {
    calls++;
    if (calls === 1) return sse([{ choices: [{ delta: { content: '不是JSON的东西' } }] }]);
    return sse([
      { choices: [{ delta: { content: '{"diary": "# 2026-12-13\\n重试后的正文足够长了长长长长长长长长长长"}' } }],
        usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160,
          prompt_tokens_details: { cached_tokens: 20 }, completion_tokens_details: { reasoning_tokens: 5 } } },
    ]);
  };
  const r = await runDiaryDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', botName: '鱼', persona: 'p', todayLines: ['10:00 甲: 嗨'], yestLines: [], date: '2026-12-13', fetchImpl: badThenGood });
  ok(calls === 2 && r.diary.includes('重试后的正文'), 'DD4a 第一次输出非法 → 自动重试一次并成功', `calls=${calls}`);
  ok(r.usage?.prompt_tokens === 100 && r.usage?.completion_tokens_details?.reasoning_tokens === 5, 'DD4b usage 按上游原格式透传（server 侧映射成控制台口径）', JSON.stringify(r.usage));

  let calls2 = 0;
  const alwaysBad = async () => { calls2++; return sse([{ choices: [{ delta: { content: '还是不是JSON' } }] }]); };
  let threw = null;
  try { await runDiaryDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', botName: '鱼', persona: 'p', todayLines: ['x'], yestLines: [], date: '2026-12-13', fetchImpl: alwaysBad }); } catch (e) { threw = e; }
  ok(calls2 === 2 && threw, 'DD4c 两次都非法 → 抛错（fail-closed，上层记 error 不落盘）', `calls=${calls2}`);

  let httpFail = 0, threw500 = null;
  const r3 = await runDiaryDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', botName: '鱼', persona: 'p', todayLines: ['x'], yestLines: [], date: '2026-12-13', fetchImpl: async () => { httpFail++; return { ok: false, status: 500, text: async () => 'boom' }; } }).catch((e) => e);
  ok(httpFail === 2 && !r3.diary, 'DD4d HTTP 500 也走重试后抛错');

  // 错误消息原样进任务状态、显示在控制台页面上：上游错误体 / fetch 异常里万一带了密钥，不能跟着出去（假密钥）
  const FAKE_KEY = 'FAKE-KEY-0123456789-abcdefghijklmnop';
  const runWith = async (fetchImpl) => {
    try {
      await runDiaryDirect({ baseUrl: 'http://x', apiKey: FAKE_KEY, model: 'm', botName: '鱼', persona: 'p', todayLines: ['x'], yestLines: [], date: '2026-12-13', fetchImpl });
      return null;
    } catch (e) { return e; }
  };
  const e401 = await runWith(async () => ({ ok: false, status: 401, text: async () => `{"error":{"message":"Incorrect API key: Bearer ${FAKE_KEY}"}}` }));
  ok(e401 && !String(e401.message).includes(FAKE_KEY) && String(e401.message).includes('<redacted>'), 'DD4e 上游错误体回显密钥 → 错误消息里抹掉', String(e401?.message));
  const eNet = await runWith(async () => { throw new Error(`connect failed (${FAKE_KEY})`); });
  ok(eNet && !String(eNet.message).includes(FAKE_KEY), 'DD4f fetch 自身异常里夹带密钥 → 同样抹掉', String(eNet?.message));
  ok(redactKey('x'.repeat(300), '').length === 160 && !redactKey('plain text', '').includes('<redacted>'), 'DD4g 空密钥不做替换，文本仍截断到 160');
  ok(!redactKey(`Bearer ${FAKE_KEY} ok`, FAKE_KEY).includes(FAKE_KEY), 'DD4h redactKey 纯函数：命中即替换');
}

// ── DD5 请求体按供应商档案拼（与唤醒客户端 wake/direct.mjs 同一套规则；档案用内联假形状，锁定的是消费方式）──
{
  const cap = () => {
    let seen = null;
    const f = async (_url, init) => { seen = JSON.parse(init.body); return sse([{ choices: [{ delta: { content: '{"diary": "# 2026-12-13\\n档案请求体的正文足够长了长长长长"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }]); };
    return { f, get: () => seen };
  };
  const bodyOf = async (profile) => {
    const c = cap();
    await runDiaryDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', effort: 'high', profile, botName: '鱼', persona: 'p', todayLines: ['x'], yestLines: [], date: '2026-12-13', fetchImpl: c.f });
    return c.get();
  };
  const zp = await bodyOf({ id: 'zhipu', thinking: { type: 'enabled' }, effortParam: 'reasoning_effort' });
  ok(zp.thinking?.type === 'enabled' && zp.reasoning_effort === 'high' && zp.response_format?.type === 'json_object' && !('stream_options' in zp), 'DD5a 智谱形档案：思考 + 档位 + JSON 模式，无流式用量');
  const ds = await bodyOf({ id: 'deepseek', thinking: { type: 'enabled' }, effortParam: 'reasoning_effort', streamOptions: { include_usage: true } });
  ok(ds.stream_options?.include_usage === true && ds.reasoning_effort === 'high', 'DD5b DeepSeek 形档案：带流式用量参数（不带的话 usage 记 0）');
  const cu = await bodyOf({ id: 'custom' });
  ok(!('thinking' in cu) && !('reasoning_effort' in cu) && !('response_format' in cu) && !('stream_options' in cu) && cu.model === 'm' && cu.stream === true, 'DD5c 自定义形档案：只发最稳的基本字段，JSON 输出交给解析层兜底');
  const legacy = await bodyOf(undefined);
  ok(legacy.thinking?.type === 'enabled' && legacy.reasoning_effort === 'high' && legacy.response_format?.type === 'json_object', 'DD5d 不传档案（兼容路径）：保持智谱写法');
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
