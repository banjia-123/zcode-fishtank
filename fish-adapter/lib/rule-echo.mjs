// 设定回声拦截（2026-12-19）：她把人格设定里"写给你的要求"原样抄进了回复。
// 为什么要有这道闸：历史留痕里 400 多条回复从没出现过，第一次出现就是联网搜索的第一轮——工具循环的消息结构
// （申请搜索 → 拿着结果作答）她没见过，收尾时把一条输出风格要求当成了要说的话。出站审计拦不住它：形态上就是
// 一句普通的话，而 OS 首段拦截只管开头。
// 怎么判：代码拿回复和 persona.md 里的要求句做原文比对——不看语义、不靠模型。回复里原样包含某条 ≥8 字的要求句
// 就算命中。命中后走现成的打回重写（lib/deliver.mjs：带着原因重写一版）；重写版还带就机械剥掉那一行。
// 这是质量闸不是安全闸：persona 里的要求句写得口语化时可能误伤，代价是多一次重写或剥掉一行，可接受。
import { auditAlert } from './util.mjs';

// 短于这个字数的要求句不参与比对——越短越容易撞上日常用语
const RULE_MIN_CHARS = 8;

// persona.md 里的"要求句"：列表项 / 编号项的正文，去掉加粗符号，按 ；。 拆成短句。
// 占位符没替换的行（<…>）不算——那是模板不是要求
export function rulesOfPersona(text) {
  const out = new Set();
  for (const raw of String(text ?? '').split('\n')) {
    const m = /^\s*(?:[-*•·]|\d+[.、)）]|[（(]\d+[）)])\s*(.+)$/.exec(raw);
    if (!m) continue;
    const body = m[1].replace(/\*\*/g, '').trim();
    if (!body || /[<>]/.test(body)) continue;
    for (const part of body.split(/[；;。]/)) {
      const p = part.trim();
      if ([...p].length >= RULE_MIN_CHARS) out.add(p);
    }
  }
  return [...out];
}

// 比对时无视空白与加粗符号：她写" 按句分行，短即正义。"、设定里是"按句分行，短即正义"，要能对上
const flat = (s) => String(s ?? '').replace(/\*\*/g, '').replace(/\s+/g, '');

// 回复里原样出现了哪些要求句（没有则返回 null）
export function findRuleEcho(text, rules) {
  const t = flat(text);
  const hits = (Array.isArray(rules) ? rules : []).filter((r) => flat(r) && t.includes(flat(r)));
  return hits.length ? hits : null;
}

// 剥掉含要求句的那些行
export function stripRuleEcho(text, rules) {
  return String(text ?? '').split('\n').filter((line) => !findRuleEcho(line, rules)).join('\n');
}

// 包在出站调用外面的一层（不改 outbound.mjs）。与 lib/deliver.mjs 的打回重写同一套约定：
//   带 rewriteable 的那次命中 → 返回 intercepted（附剥掉后的文本，重写拿不到正文时兜底发它）
//   不带 rewriteable 的那次命中（重写版仍带着 / 打回重写关着）→ 机械降级：发剥掉后的文本，剥光了丢弃
// rulesOf：每次调用取最新的要求句（persona 热改即生效）
export function wrapRuleEcho(process, rulesOf, { audit = auditAlert, chatKey = '' } = {}) {
  return async (text, extra) => {
    const raw = String(text ?? '');
    const rules = rulesOf() ?? [];
    const hits = rules.length ? findRuleEcho(raw, rules) : null;
    if (!hits) return process(text, extra);
    audit('echo', 'rule-echo', raw, chatKey); // 审计只落规则名与指纹，不落原文
    const stripped = stripRuleEcho(raw, hits).trim();
    if (extra?.rewriteable) {
      return { action: 'intercepted', reason: 'rule-echo', hint: { originalText: raw, strippedText: stripped, suffixes: [] } };
    }
    if (!stripped) return { action: 'dropped', reason: 'rule-echo' };
    // 带上 finalText：投递层的便签与延迟重试要用实际发出去的文本，不能记下带规则句的那一版
    const res = await process(stripped);
    return res && typeof res === 'object' ? { ...res, finalText: stripped } : res;
  };
}
