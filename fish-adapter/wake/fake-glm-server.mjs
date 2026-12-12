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
// 鉴权：Authorization 必须等于 Bearer <FAKE_KEY>，否则 401——顺带锁定"请求头确实带了 key"
// requests 记录每个请求的 method/path/auth/解析后的 body，测试直接断言请求形态（无 tools、参数、图片块）
// 可选参数（都默认关闭，老用例不受影响；控制台的 test-config-mask 用它测"换密钥 / 模型不存在"）：
//   acceptKeys  允许的 key 数组，默认只认 FAKE_KEY
//   models      模型名单；给了之后 model 不在名单里的请求回 400（智谱的"模型不存在"）；同时 GET …/models 按它列出
//   rejectFields  请求体里出现这些字段就回 400——模拟"拒绝陌生参数"的严格供应商（自定义档案必须不带它们）
//   usageStyle  'deepseek' = 用量按 DeepSeek 的字段名给（缓存命中另有字段、没有 details），测映射的兼容
import { createServer } from 'node:http';

export const FAKE_KEY = 'fake-glm-key-0123456789abcdef';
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

export function startFakeGlm(opts = {}) {
  const acceptKeys = opts.acceptKeys ?? [FAKE_KEY];
  const models = opts.models ?? null;
  const rejectFields = opts.rejectFields ?? [];
  const usageObj = opts.usageStyle === 'deepseek' ? USAGE_DS : null;
  const send = (res, chunks) => sse(res, chunks, usageObj);
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 坏体按空处理 */ }
      requests.push({ method: req.method, path: req.url, auth: req.headers.authorization ?? null, body });
      if (!acceptKeys.some((k) => req.headers.authorization === `Bearer ${k}`)) { json(res, 401, { error: { code: '1000', message: '令牌无效' } }); return; }
      // 列出模型（OpenAI 兼容端点大多有；DeepSeek 的响应带每个模型支持的档位）
      if (req.method === 'GET' && /\/models$/.test(String(req.url))) {
        return json(res, 200, { object: 'list', data: (models ?? [FAKE_MODEL]).map((id) => ({ id, object: 'model', owned_by: 'fake', effort: { supported_levels: ['low', 'high', 'max'] } })) });
      }
      const bad = rejectFields.find((f) => Object.prototype.hasOwnProperty.call(body, f));
      if (bad) return json(res, 400, { error: { code: 'invalid_request_error', message: `Unrecognized request argument supplied: ${bad}` } });
      if (models && !models.includes(String(body?.model ?? ''))) return json(res, 400, { error: { code: '1211', message: '模型不存在，或您没有开通该模型' } });
      const scene = /FAKE:([A-Z0-9]+)/.exec(pick(body))?.[1] ?? 'OK';
      switch (scene) {
        case 'OK': return send(res, normal('好的'));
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
