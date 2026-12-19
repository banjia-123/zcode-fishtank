// wake 直连客户端（2026-12-12）：绕开 ZCode app-server，直接调所选供应商的 OpenAI 兼容接口
// 动机（方案文档 direct-glm-plan.md）：经 ZCode 时每次唤醒前面被拼一套 agent harness（自检探针实测
// 1581→2898 token，一个月涨 83%，且不随我们的代码变）；唤醒是零工具纯文本，这套头纯属白付。
// 更重的是可用性：ZCode 每次升级都可能新增工具（漏禁靠自检兜底）或改协议——半个月里四次让她闭嘴。
// 契约：与 app-server.mjs 的客户端同形 { wakeOnce, stop, isAlive, inFlight }，wakeOnce 返回
//   { content, thinking, stopReason, usage }（另带 model：探针断言用）——safe.mjs / 试聊台 / 打回重写零改动。
// 第一版只做"去头"：prompt 原样作为一条 user 消息（有图时 content 为数组：图片块在前、文字块在后），
//   不拆 system/user、不动 buildPrompt——减少行为变量，拆分留到观察期之后。
// 物理无工具面：请求不带 tools，模型只出文字。DENY_ALL / 工具面自检在这条链路上不存在。
// 唯一的例外是主人专属联网搜索（2026-12-19，wake/search.mjs）：授权轮次的请求里带一个 web_search 函数，模型只能
// "申请搜某个词"，真正执行、审计、限额度的是代码（见下方工具循环）。带不带 tools 由调用方按发送者号决定——
// 这里的缺省行为仍然是无工具，不带 tools 的请求体与搜索上线前逐字节相同（test-direct D3b 锁着键集合）。
// 不重试：与 app-server 客户端一致（超时/失败批次由 safe 层直接丢弃，按群熔断兜底）；重试会造成
//   "一次唤醒多次计费"的口径差异，等观察期数据说话。
// key 纪律：apiKey 只进请求头，不进任何日志与错误消息（对外错误统一过 redact）。
// 供应商（2026-12-12）：不只智谱。请求里的思考开关、档位参数、流式选项、图片格式都按供应商档案拼
//   （wake/providers.mjs）；接口形态限定 OpenAI 兼容的 chat/completions。智谱是缺省档案，请求体与只有智谱时
//   逐字段相同（test-direct 锁着键集合）。
import { readFileSync, statSync } from 'node:fs';
import { log } from '../lib/util.mjs';
import { directBaseUrlOf, directProviderOf } from './providers.mjs';

export const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
// 单张图片上限：官方接口页写 5M——这里留余量取 4M
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export function createDirectClient(cfg) {
  const D = cfg.glmDirect ?? {};
  const P = directProviderOf(cfg); // 供应商档案：地址、思考参数、档位、图片格式都从它来
  const baseUrl = directBaseUrlOf(cfg, P);
  const apiKey = String(D.apiKey ?? '');
  const model = String(D.model ?? '');
  const effort = String(D.reasoningEffort || P.effortDefault || ''); // 自定义供应商没有缺省档位 = 不传
  const imageMimes = new Set(P.imageMimes ?? ['image/jpeg', 'image/png']);

  let inFlight = 0;
  let stopped = false;
  const live = new Set(); // 在途请求的 AbortController（stop() 时统一中止）

  // 对外错误消息：截断 + 抹掉 key（上游回显/异常对象里万一带了认证头也不外泄）
  const redact = (s) => {
    let t = String(s ?? '');
    if (apiKey && t.includes(apiKey)) t = t.split(apiKey).join('<redacted>');
    return t.slice(0, 160);
  };

  // usage 字段名对齐 ZCode 协议口径（wake.jsonl / 控制台只认这五个键，不映射则 token 统计归零）
  function mapUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const input = Number(u.prompt_tokens) || 0;
    const output = Number(u.completion_tokens) || 0;
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: Number(u.total_tokens) || input + output,
      cacheReadTokens: Number(u.prompt_tokens_details?.cached_tokens) || Number(u.prompt_cache_hit_tokens) || 0, // 后者是 DeepSeek 等家的字段名
      reasoningTokens: Number(u.completion_tokens_details?.reasoning_tokens) || 0,
    };
  }

  // 附件：{kind:'image', localPath, filename, mimeType} → data URL 内容块。不支持的格式/过大/读不到的跳过
  // 并留痕（这一轮她看不到这些图——prompt 里的 [图片: …] 标记仍在，观察期盯带图轮的表现）。
  // 收哪些格式看供应商档案：智谱 jpg / png，DeepSeek 另收 gif / webp
  function imageParts(attachments) {
    const parts = [];
    let skipped = 0;
    for (const a of Array.isArray(attachments) ? attachments : []) {
      const p = String(a?.localPath ?? a?.path ?? '');
      const mime = String(a?.mimeType ?? '').toLowerCase();
      if (!p) continue;
      if (!imageMimes.has(mime)) { skipped++; continue; }
      try {
        if (statSync(p).size > MAX_IMAGE_BYTES) { skipped++; continue; }
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${readFileSync(p).toString('base64')}` } });
      } catch { skipped++; }
    }
    if (skipped) log('wake', `WARN direct: 跳过 ${skipped} 张附件（格式不支持/过大/读不到）——这一轮模型看不到这些图`);
    return parts;
  }

  // 两次请求的用量相加（工具循环：第一段是申请调用，第二段是拿着结果作答，两段都计费）
  function addUsage(a, b) {
    if (!a) return b ?? null;
    if (!b) return a;
    const out = {};
    for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'reasoningTokens']) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
    return out;
  }

  // 一次 chat/completions 往返。messages 是完整的消息数组（工具循环的第二段要带上前面的 assistant / tool 消息）。
  // extra.tools 只在授予了工具的轮次传入——请求体里有没有 tools，是"这一轮她能不能搜"的唯一开关
  async function callOnce(messages, signal, extra = {}) {
    if (!baseUrl) throw new Error('direct-no-baseurl: 这家供应商还没有填接口地址（glmDirect.baseUrl）');
    // 请求体按供应商档案拼：思考开关、档位参数、流式选项都是"档案里有才带"。智谱档案下与改造前逐字段相同
    const body = { model, stream: true, messages };
    if (P.thinking) body.thinking = P.thinking;
    if (P.effortParam && effort) body[P.effortParam] = effort;
    if (P.streamOptions) body.stream_options = P.streamOptions;
    if (extra.tools?.length) body.tools = extra.tools;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      let msg = raw;
      try { msg = JSON.parse(raw)?.error?.message ?? raw; } catch { /* 非 JSON 错误体，原样截断 */ }
      throw new Error(`direct-http-${res.status}: ${redact(msg).slice(0, 120)}`);
    }

    // SSE 解析：流式解码（中文字符可能跨块）+ 行缓冲（半帧留在 buf 里等下一块）
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let thinking = '';
    let stopReason = null;
    let usage = null;
    let respModel = null;
    let sawDone = false;
    // delta.tool_calls 按 index 累积：arguments 分片到达，逐片拼（有的实现整块一次给全——同一套逻辑两种都兼容）
    const toolCalls = [];
    const onLine = (line) => {
      if (!line.startsWith('data:')) return; // event:/id:/注释行与空行一律跳过
      const data = line.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') { sawDone = true; return; }
      let j;
      try { j = JSON.parse(data); } catch { return; } // 坏帧跳过（与 app-server 客户端同款容忍）
      if (j.error) throw new Error(`direct-api-error: ${redact(j.error.message ?? j.error.code ?? 'unknown')}`);
      if (j.model) respModel = String(j.model);
      if (j.usage && typeof j.usage === 'object') usage = j.usage;
      const c = j.choices?.[0];
      const d = c?.delta ?? {};
      if (typeof d.content === 'string') text += d.content;
      if (typeof d.reasoning_content === 'string') thinking += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const idx = Number.isInteger(tc.index) ? tc.index : 0;
          let cur = toolCalls.find((t) => t.index === idx);
          if (!cur) { cur = { index: idx, id: '', type: 'function', name: '', arguments: '' }; toolCalls.push(cur); }
          if (tc.id) cur.id = String(tc.id);
          if (tc.type) cur.type = String(tc.type);
          const fn = tc.function ?? {};
          // 函数名一般首片给全、后续片不带；也有的实现每片重复给全名——新片以已累积的开头就当重复，否则拼接
          if (fn.name) cur.name = cur.name && !String(fn.name).startsWith(cur.name) ? cur.name + String(fn.name) : String(fn.name);
          if (typeof fn.arguments === 'string') cur.arguments += fn.arguments;
        }
      }
      if (c?.finish_reason != null) stopReason = String(c.finish_reason);
    };
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        onLine(line);
        if (sawDone) break;
      }
      if (sawDone) break;
    }
    if (!sawDone) {
      buf += decoder.decode(); // 收尾：冲掉解码器里残留的字节与 buf 里的末行
      const tail = buf.trim();
      if (tail) onLine(tail);
    }

    if (stopReason == null) throw new Error('direct-truncated: 流提前结束（没有收到结束帧）');
    // 工具调用：模型申请调用（finish_reason=tool_calls）。这里只整理成 OpenAI 形态交给 wakeOnce，执行与回填在那边
    if (stopReason === 'tool_calls') {
      const calls = toolCalls
        .filter((t) => t.name || t.arguments)
        .sort((a, b) => a.index - b.index)
        .map((t) => ({ id: t.id || `call_${t.index}`, type: t.type || 'function', function: { name: t.name, arguments: t.arguments || '{}' } }));
      if (!calls.length) throw new Error('direct-finish-tool_calls: 结束帧是 tool_calls，但没有解析到任何工具调用');
      return { content: text, thinking: thinking || null, stopReason, usage: mapUsage(usage), model: respModel, provider: P.id, toolCalls: calls };
    }
    if (stopReason !== 'stop') {
      if (!text.trim()) throw new Error(`direct-finish-${stopReason}`);
      // 有正文但不是正常收尾（length 截断 / 安全审核）：照发（与 safe 层现状一致——它从不看 stopReason），留痕
      log('wake', `WARN direct: finish_reason=${stopReason}，正文 ${text.length} 字照常交付出站`);
    }
    if (!text.trim()) throw new Error('direct-empty: 模型没有输出任何内容');
    return { content: text, thinking: thinking || null, stopReason, usage: mapUsage(usage), model: respModel, provider: P.id };
  }

  // opts.tools / onToolCall / maxToolCalls（可选，2026-12-19）：只在授予了搜索的轮次传入（调用方按发送者号决定）。
  // 不传 = 无工具，行为与搜索上线前完全一致
  async function wakeOnce(prompt, opts = {}) {
    const { timeoutMs = 90_000, attachments, tools, onToolCall, maxToolCalls = 1 } = opts;
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    live.add(ac);
    inFlight++;
    try {
      const images = imageParts(attachments);
      const messages = [{ role: 'user', content: images.length ? [...images, { type: 'text', text: prompt }] : String(prompt ?? '') }];
      const granted = Array.isArray(tools) && tools.length > 0;
      let r = await callOnce(messages, ac.signal, granted ? { tools } : {});
      if (!r.toolCalls?.length) return r;
      if (!onToolCall) throw new Error('direct-unexpected-toolcall: 模型发起了工具调用，但这一轮没有授予工具');
      // —— 工具循环（最多一批，总超时仍是同一个 timeoutMs）——
      // assistant 消息原样回填（含 tool_calls 与思考：DeepSeek 规定带过工具的后续请求必须回传 reasoning_content，
      // 否则 400），每个调用配一条 tool 结果消息（供应商会校验配对，超出本轮上限的调用也要回一条"没执行"），
      // 然后发一次不带工具的请求——模型拿到结果只能作答，不能看着结果再申请下一轮
      const cap = Math.max(1, Number(maxToolCalls) || 1);
      messages.push({ role: 'assistant', content: r.content || '', tool_calls: r.toolCalls, ...(r.thinking ? { reasoning_content: r.thinking } : {}) });
      let searches = 0;
      const searchMeta = [];
      for (let i = 0; i < r.toolCalls.length; i++) {
        const tc = r.toolCalls[i];
        if (i >= cap) {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: '这一步没有执行：本轮的工具次数已用完。' });
          continue;
        }
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* 参数不是合法 JSON：按空参数交给执行器，由它拒绝 */ }
        const out = await onToolCall(tc.function.name, args, ac.signal);
        messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out?.text ?? '') });
        if (out?.counted) searches += 1;
        if (out?.meta) searchMeta.push(out.meta);
      }
      const r2 = await callOnce(messages, ac.signal, {});
      const usage = addUsage(r.usage, r2.usage);
      const thinking = [r.thinking, r2.thinking].filter(Boolean).join('\n\n') || null;
      return { ...r2, thinking, usage, ...(searches ? { searches } : {}), ...(searchMeta.length ? { searchMeta } : {}) };
    } catch (e) {
      // 超时文本必须是 wake-timeout：safe 层按 /timeout/i 把它归类成 timeout（否则记成 error）
      if (timedOut) throw new Error('wake-timeout');
      if (stopped) throw new Error('direct-stopped');
      throw e instanceof Error ? e : new Error(redact(e?.message ?? e));
    } finally {
      clearTimeout(timer);
      live.delete(ac);
      inFlight--;
    }
  }

  function stop() {
    stopped = true;
    for (const ac of live) ac.abort();
  }

  return {
    wakeOnce,
    stop,
    // 直连没有常驻进程：isAlive 恒 true；链路是否真通看 /stats.patrol.direct（探针结果）
    isAlive: () => true,
    inFlight: () => inFlight,
  };
}
