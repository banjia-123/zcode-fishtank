// fake 智谱端点：模拟 OpenAI 兼容的 chat/completions（直连客户端 wake/direct.mjs 离线测试用）
// 与 fake-app-server.mjs 同款思路——场景由 prompt 里的标记控制（真实 prompt 里不会出现）：
//   FAKE:OK        正常：思考 1 帧 + 正文逐字 + 结束帧（带 usage）+ [DONE]（默认）
//   FAKE:SILENT    正文 "[SILENT]"
//   FAKE:NOUSAGE   正常收尾但全程不带 usage
//   FAKE:FRAG      同 OK，但整段响应按 2 字节一块发送（中文字符与半帧都跨块——测解码与行缓冲）
//   FAKE:TRUNC     发一帧正文后直接断开（没有结束帧）——测"流提前结束"
//   FAKE:LEN       finish_reason=length 且有正文——照发并留痕
//   FAKE:SENSITIVE finish_reason=sensitive 且正文为空
//   FAKE:EMPTY     finish_reason=stop 但正文为空（只有思考）
//   FAKE:ERRFRAME  流里夹带 error 帧
//   FAKE:HANG      发一帧后挂住不结束（测超时）
//   FAKE:HTTP429 / FAKE:HTTP500 / FAKE:BADJSON（错误体不是 JSON）/ FAKE:ECHOKEY（401，错误消息回显
//                  收到的 Authorization——客户端必须把它抹掉）
// 工具调用（2026-12-19 主人专属联网搜索）：
//   FAKE:TOOLCALL   模型申请调用工具：思考 1 帧 + tool_calls 分片（首片带 id/type/name，arguments 分两片）+ 结束帧
//                  finish_reason=tool_calls。查询词是 "FAKE:OK 今天的新闻"
//   FAKE:TOOLCALL_BAD   同上，但查询词带 5 位号码（"FAKE:OK 12345 的新闻"）——测查询词审计
//   FAKE:TOOLCALL2  一次申请两次搜索（两个 index）——测每轮上限
//   FAKE:TOOLCALL_THEN_HANG   申请调用工具后，工具循环的第二段挂住不结束——测总超时覆盖两段
// 第二段（请求的 messages 里已有 role=tool 的结果）一律回正文 "搜到了"，除 TOOLCALL_THEN_HANG 外
// 假搜索接口：POST …/web_search 按智谱形态回（search_result），POST …/tools/search 按 DeepSeek 形态回（results）；
//   场景由查询词里的 FAKE: 标记控制：OK（默认，两条结果）/ EMPTY（无结果）/ FAIL（HTTP 200 + error 体，智谱的 1703）/
//   HTTP500 / HANG / ECHOKEY；账户类拒绝（2026-12-19 第一次真用就撞上）：NOBALANCE（429 + "余额不足或无可用资源包"，
//   智谱的写法）/ NOAUTH（403）
// 结果里故意带 link / url / icon 字段——测试断言它们被丢掉
// 假的编码套餐搜索端点（2026-12-19 晚，搜索与对话分家）：POST …/mcp，MCP 协议——JSON-RPC over HTTP，响应是 SSE 流，
//   形态照当天用真实端点实测到的：initialize 回会话头 Mcp-Session-Id；notifications/initialized 回 202 没有回执；
//   tools/call 不带会话头回 400。场景由 search_query 里的 FAKE: 标记控制：OK（默认，结果是一条 JSON 数组文本）/
//   EMPTY / TOOLERR（isError）/ RPCERR（JSON-RPC error）/ NOBALANCE（HTTP 500 + 纯文本"账户已欠费"）/
//   GATE（HTTP 200 + 网关错误体，缺鉴权的写法）/ UNPARSED（不是结构化结果的纯文本）/ HANG / ECHOKEY（回显 Authorization）
// 设定回声（2026-12-19）：FAKE:ECHO 回两行，第二行是一条测试用的人格要求句（"按句分行，短即正义。"）——适配器的
//   rule-echo 拦截应当打回重写；重写请求（报文里带【为什么没发出去】）回一行干净的话
// 鉴权：Authorization 必须等于 Bearer <FAKE_KEY>，否则 401——顺带锁定"请求头确实带了 key"
// requests 记录每个请求的 method/path/auth/解析后的 body，测试直接断言请求形态（无 tools、参数、图片块）
// 可选参数（都默认关闭，老用例不受影响；控制台的 test-config-mask 用它测"换密钥 / 模型不存在"）：
//   acceptKeys  允许的 key 数组，默认只认 FAKE_KEY
//   models      模型名单；给了之后 model 不在名单里的请求回 400（智谱的"模型不存在"）；同时 GET …/models 按它列出
//   rejectFields  请求体里出现这些字段就回 400——模拟"拒绝陌生参数"的严格供应商（自定义档案必须不带它们）
//   usageStyle  'deepseek' = 用量按 DeepSeek 的字段名给（缓存命中另有字段、没有 details），测映射的兼容
//   searchScene 搜索路由（REST 与 MCP）在查询词里没有 FAKE: 标记时用的场景，默认 OK——控制台预览时的搜索实测发的是
//               固定查询词，带不了标记，要模拟"实测没通过"就靠它
import { createServer } from 'node:http';

export const FAKE_KEY = 'fake-glm-key-0123456789abcdef';
export const FAKE_SEARCH_KEY = 'fake-search-key-abcdefghijklmnop'; // 搜索专用的另一把密钥（搜索与对话分家时用）；不带数字串——查询词审计里号码规则排在密钥规则前面
const FAKE_MCP_SESSION = 'fake-mcp-session-0001';
export const FAKE_MODEL = 'GLM-5.3-Flash';
const USAGE = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } };
const USAGE_DS = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 8 };

const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const pick = (body) => {
  const c = body?.messages?.[0]?.content;
  if (typeof c === 'string') return c;
  return (Array.isArray(c) ? c : []).filter((p) => p?.type === 'text').map((p) => p.text).join('');
};
// 正常序列：思考 1 帧 + 正文逐字 + 结束帧 + [DONE]
function normal(text, { usage = true, finish = 'stop' } = {}) {
  const out = [frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '想一下' } }] })];
  for (const ch of [...text]) out.push(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { content: ch } }] }));
  out.push(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: {}, finish_reason: finish }], ...(usage ? { usage: USAGE } : {}) }));
  out.push('data: [DONE]\n\n');
  return out;
}
function sse(res, chunks, usageObj) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  // usageObj：把标准用量替换成另一种字段名的（整段一次写出——解析方按行缓冲，分不分块结果相同）
  res.write(usageObj ? chunks.join('').split(JSON.stringify(USAGE)).join(JSON.stringify(usageObj)) : chunks.join(''));
  res.end();
}
// 工具调用帧：思考 1 帧 + tool_calls（每个调用：首片带 id/type/name 与 arguments 前半，第二片后半）+ 结束帧
function toolCallStream(queries) {
  const calls = queries.map((q, i) => ({ index: i, id: `call_fake_${i + 1}`, args: JSON.stringify({ query: q }) }));
  const out = [frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '要搜一下' } }] })];
  for (const c of calls) {
    const half = Math.ceil(c.args.length / 2);
    out.push(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: c.index, id: c.id, type: 'function', function: { name: 'web_search', arguments: c.args.slice(0, half) } }] } }] }));
    out.push(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: c.index, function: { arguments: c.args.slice(half) } }] } }] }));
  }
  out.push(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: USAGE }));
  out.push('data: [DONE]\n\n');
  return out;
}
// 假搜索结果：智谱字段名（link / content / media / icon / publish_date）与 DeepSeek 字段名（url / snippet / summary /
// site_name / site_icon / date）写在同一个对象里，按路径挑形态输出
const SEARCH_ITEMS = [
  { title: '第一条结果', content: '摘要甲', snippet: '短摘要甲', summary: '长摘要甲', media: '示例网', site_name: '示例网', publish_date: '2026-12-19', date: '2026-12-19T00:00:00+00:00', refer: 'ref_1', link: 'https://example.com/a?x=1', url: 'https://example.com/a?x=1', icon: 'https://example.com/i.png', site_icon: 'https://example.com/i.png' },
  { title: '第二条结果', content: '摘要乙', snippet: '短摘要乙', summary: '长摘要乙', media: '另一网', site_name: '另一网', publish_date: '2026-12-18', date: '2026-12-18T00:00:00+00:00', refer: 'ref_2', link: 'https://example.com/b', url: 'https://example.com/b', icon: 'https://example.com/j.png', site_icon: 'https://example.com/j.png' },
];
// Kimi Basic 形态的同一批结果：摘要字段是 snippet，多带 text / url / icon 等干扰字段（解析层应当只留四个字段）
const KIMI_SEARCH_ITEMS = SEARCH_ITEMS.map((r) => ({ title: r.title, snippet: r.snippet, site_name: r.site_name, date: r.date, url: r.url, text: '', authority: 'S', icon: r.icon }));
// 假 MCP 端点的工具清单（tools/list 用）：名字与真实端点一致，参数表从简
const FAKE_MCP_TOOLS = ['webSearchStd', 'webSearchPro', 'webSearchBaidu', 'webSearchSogou', 'webSearchQuark', 'webSearchGlobal']
  .map((name) => ({ name, inputSchema: { type: 'object', required: ['search_query'], properties: { search_query: { type: 'string' } } } }));

export function startFakeGlm(opts = {}) {
  const acceptKeys = opts.acceptKeys ?? [FAKE_KEY];
  const models = opts.models ?? null;
  const rejectFields = opts.rejectFields ?? [];
  const usageObj = opts.usageStyle === 'deepseek' ? USAGE_DS : null;
  const searchScene = opts.searchScene ?? 'OK';
  const send = (res, chunks) => sse(res, chunks, usageObj);
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 坏体按空处理 */ }
      requests.push({ method: req.method, path: req.url, auth: req.headers.authorization ?? null, session: req.headers['mcp-session-id'] ?? null, body });
      if (!acceptKeys.some((k) => req.headers.authorization === `Bearer ${k}`)) { json(res, 401, { error: { code: '1000', message: '令牌无效' } }); return; }
      // 假搜索接口（没有 model 字段，所以要排在模型名单检查之前）。路径决定形态，查询词里的标记决定成败
      if (req.method === 'POST' && /\/(?:web_search|tools\/search)$/.test(String(req.url))) {
        const zhipu = /\/web_search$/.test(String(req.url));
        const kimi = !zhipu && body?.text_query !== undefined; // Kimi 开放平台 Basic：text_query 入、search_results 出（摘要字段叫 snippet）
        const sceneS = /FAKE:([A-Z0-9_]+)/.exec(String(body?.search_query ?? body?.text_query ?? body?.query ?? ''))?.[1] ?? searchScene;
        if (sceneS === 'HANG') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"search_result":['); return; } // 挂住，直到客户端中止
        if (sceneS === 'HTTP500') return json(res, 500, { error: { code: '500', message: '上游内部错误' } });
        if (sceneS === 'ECHOKEY') return json(res, 401, { error: { code: '1001', message: `invalid key: ${req.headers.authorization}` } });
        if (sceneS === 'FAIL') return json(res, 200, { error: { code: '1703', message: '搜索引擎未返回有效数据' } });
        if (sceneS === 'NOBALANCE') return json(res, 429, { error: { code: '1113', message: '余额不足或无可用资源包,请充值。' } });
        if (sceneS === 'NOAUTH') return json(res, 403, { error: { code: '1002', message: '没有访问权限' } });
        if (sceneS === 'EMPTY') return json(res, 200, zhipu ? { search_result: [] } : kimi ? { search_results: [] } : { results: [] });
        return json(res, 200, zhipu ? { search_result: SEARCH_ITEMS } : kimi ? { search_results: KIMI_SEARCH_ITEMS } : { results: SEARCH_ITEMS });
      }
      // 假的编码套餐搜索端点（MCP）：排在模型名单检查之前。握手给会话头，之后的调用要带回来
      if (req.method === 'POST' && /\/mcp$/.test(String(req.url))) {
        const mcpSse = (msg, headers = {}) => { res.writeHead(200, { 'Content-Type': 'text/event-stream', ...headers }); res.end(frame(msg)); };
        const id = body?.id;
        if (body?.method === 'initialize') {
          return mcpSse({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp-web-search', version: '0.0.1' } } }, { 'Mcp-Session-Id': FAKE_MCP_SESSION });
        }
        if (body?.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
        if (body?.method === 'tools/list') return mcpSse({ jsonrpc: '2.0', id, result: { tools: FAKE_MCP_TOOLS } });
        if (body?.method === 'tools/call') {
          if (req.headers['mcp-session-id'] !== FAKE_MCP_SESSION) return json(res, 400, { jsonrpc: '2.0', id, error: { code: -32000, message: 'Bad Request: Server not initialized' } });
          const sceneM = /FAKE:([A-Z0-9_]+)/.exec(String(body?.params?.arguments?.search_query ?? ''))?.[1] ?? searchScene;
          const wrap = (result) => mcpSse({ jsonrpc: '2.0', id, result });
          if (sceneM === 'HANG') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return; } // 挂住，直到客户端中止
          if (sceneM === 'NOBALANCE') { res.writeHead(500, { 'Content-Type': 'text/plain;charset=UTF-8' }); return res.end('您的账户已欠费，请充值后重试。'); }
          if (sceneM === 'GATE') return json(res, 200, { code: 1001, msg: 'Header中没有收到Authorization参数，无法进行身份验证。', success: false });
          if (sceneM === 'RPCERR') return mcpSse({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid arguments: search_query is required' } });
          if (sceneM === 'TOOLERR') return wrap({ isError: true, content: [{ type: 'text', text: '搜索失败：搜索引擎未返回有效数据' }] });
          if (sceneM === 'ECHOKEY') return wrap({ isError: true, content: [{ type: 'text', text: `invalid key: ${req.headers.authorization}` }] });
          if (sceneM === 'UNPARSED') return wrap({ content: [{ type: 'text', text: '这是一段没有结构的文字，里面带着一个链接 https://example.com/raw' }] });
          if (sceneM === 'EMPTY') return wrap({ content: [{ type: 'text', text: '[]' }] });
          return wrap({ content: [{ type: 'text', text: JSON.stringify(SEARCH_ITEMS) }] });
        }
        return mcpSse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${body?.method}` } });
      }
      // 列出模型（OpenAI 兼容端点大多有；DeepSeek 的响应带每个模型支持的档位）
      if (req.method === 'GET' && /\/models$/.test(String(req.url))) {
        return json(res, 200, { object: 'list', data: (models ?? [FAKE_MODEL]).map((id) => ({ id, object: 'model', owned_by: 'fake', effort: { supported_levels: ['low', 'high', 'max'] } })) });
      }
      const bad = rejectFields.find((f) => Object.prototype.hasOwnProperty.call(body, f));
      if (bad) return json(res, 400, { error: { code: 'invalid_request_error', message: `Unrecognized request argument supplied: ${bad}` } });
      if (models && !models.includes(String(body?.model ?? ''))) return json(res, 400, { error: { code: '1211', message: '模型不存在，或您没有开通该模型' } });
      // 场景名允许下划线（TOOLCALL_BAD / TOOLCALL2 / TOOLCALL_THEN_HANG）：截在下划线上会让这些场景静默退化成 TOOLCALL。
      // 取最后一个标记而不是第一个：真实 prompt 的消息段前面还有一段"最近在聊什么"的便签，带着之前消息的原文——
      // 第一个标记是上一条消息留下的，当前消息的标记在最后（消息段在便签之后）
      const scene = [...pick(body).matchAll(/FAKE:([A-Z0-9_]+)/g)].at(-1)?.[1] ?? 'OK';
      // 工具循环的第二段：messages 里已有 tool 结果 → 回正文（除非场景要求第二段挂住）
      if (Array.isArray(body.messages) && body.messages.some((m) => m?.role === 'tool') && scene !== 'TOOLCALL_THEN_HANG') return send(res, normal('搜到了'));
      // 设定回声：首调回"正文 + 一条人格要求句"；打回重写那次（报文带【为什么没发出去】）回一行干净的话
      if (scene === 'ECHO') return send(res, normal(/【为什么没发出去】/.test(pick(body)) ? '改好的那一句话' : '要说的话\n 按句分行，短即正义。'));
      switch (scene) {
        case 'OK': return send(res, normal('好的'));
        case 'TOOLCALL': return send(res, toolCallStream(['FAKE:OK 今天的新闻']));
        case 'TOOLCALL_NOBAL': return send(res, toolCallStream(['FAKE:NOBALANCE 今天的新闻']));
        case 'TOOLCALL_BAD': return send(res, toolCallStream(['FAKE:OK 12345 的新闻']));
        case 'TOOLCALL2': return send(res, toolCallStream(['FAKE:OK 第一件事', 'FAKE:OK 第二件事']));
        case 'TOOLCALL_THEN_HANG': {
          if (body.messages.some((m) => m?.role === 'tool')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { content: '开' } }] }));
            return; // 第二段挂住
          }
          return send(res, toolCallStream(['FAKE:OK 今天的新闻']));
        }
        case 'SILENT': return send(res, normal('[SILENT]'));
        case 'NOUSAGE': return send(res, normal('好的', { usage: false }));
        case 'FRAG': {
          const buf = Buffer.from(normal('中文回复跨块').join(''));
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (let i = 0; i < buf.length; i += 2) res.write(buf.subarray(i, i + 2));
          return res.end();
        }
        case 'TRUNC':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { content: '半' } }] }));
          return res.end();
        case 'LEN': return send(res, normal('被截断的半句', { finish: 'length' }));
        case 'SENSITIVE': return send(res, normal('', { finish: 'sensitive' }));
        case 'EMPTY': return send(res, normal(''));
        case 'ERRFRAME':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { content: '开' } }] }));
          res.write(frame({ error: { code: '1301', message: '安全审核不通过' } }));
          return res.end();
        case 'HANG':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(frame({ model: FAKE_MODEL, choices: [{ index: 0, delta: { content: '开' } }] }));
          return; // 挂住，直到客户端中止
        case 'HTTP429': return json(res, 429, { error: { code: '1302', message: '并发超限' } });
        case 'HTTP500': return json(res, 500, { error: { code: '500', message: '上游内部错误' } });
        case 'BADJSON': res.writeHead(502, { 'Content-Type': 'text/html' }); return res.end('<html>bad gateway</html>');
        case 'ECHOKEY': return json(res, 401, { error: { code: '1001', message: `invalid key: ${req.headers.authorization}` } });
        default: return json(res, 400, { error: { code: '400', message: `unknown scene ${scene}` } });
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      baseUrl: `http://127.0.0.1:${server.address().port}/v4`,
      requests,
      close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    }));
  });
}
