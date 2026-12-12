// wake 直连客户端（2026-12-12）：绕开 ZCode app-server，直接调所选供应商的 OpenAI 兼容接口
// 动机（方案文档 direct-glm-plan.md）：经 ZCode 时每次唤醒前面被拼一套 agent harness（自检探针实测
// 1581→2898 token，一个月涨 83%，且不随我们的代码变）；唤醒是零工具纯文本，这套头纯属白付。
// 更重的是可用性：ZCode 每次升级都可能新增工具（漏禁靠自检兜底）或改协议——半个月里四次让她闭嘴。
// 契约：与 app-server.mjs 的客户端同形 { wakeOnce, stop, isAlive, inFlight }，wakeOnce 返回
//   { content, thinking, stopReason, usage }（另带 model：探针断言用）——safe.mjs / 试聊台 / 打回重写零改动。
// 第一版只做"去头"：prompt 原样作为一条 user 消息（有图时 content 为数组：图片块在前、文字块在后），
//   不拆 system/user、不动 buildPrompt——减少行为变量，拆分留到观察期之后。
// 物理无工具面：请求不带 tools，模型只出文字。DENY_ALL / 工具面自检在这条链路上不存在。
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

  async function callOnce(prompt, attachments, signal) {
    if (!baseUrl) throw new Error('direct-no-baseurl: 这家供应商还没有填接口地址（glmDirect.baseUrl）');
    const images = imageParts(attachments);
    const content = images.length ? [...images, { type: 'text', text: prompt }] : String(prompt ?? '');
    // 请求体按供应商档案拼：思考开关、档位参数、流式选项都是"档案里有才带"。智谱档案下与改造前逐字段相同
    const body = { model, stream: true, messages: [{ role: 'user', content }] };
    if (P.thinking) body.thinking = P.thinking;
    if (P.effortParam && effort) body[P.effortParam] = effort;
    if (P.streamOptions) body.stream_options = P.streamOptions;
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
    if (stopReason !== 'stop') {
      if (!text.trim()) throw new Error(`direct-finish-${stopReason}`);
      // 有正文但不是正常收尾（length 截断 / 安全审核）：照发（与 safe 层现状一致——它从不看 stopReason），留痕
      log('wake', `WARN direct: finish_reason=${stopReason}，正文 ${text.length} 字照常交付出站`);
    }
    if (!text.trim()) throw new Error('direct-empty: 模型没有输出任何内容');
    return { content: text, thinking: thinking || null, stopReason, usage: mapUsage(usage), model: respModel, provider: P.id };
  }

  async function wakeOnce(prompt, opts = {}) {
    const { timeoutMs = 90_000, attachments } = opts;
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
    live.add(ac);
    inFlight++;
    try {
      return await callOnce(prompt, attachments, ac.signal);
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
