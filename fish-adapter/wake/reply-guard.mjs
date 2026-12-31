// 出口质量闸（2026-12-22）：她的回复在进出站链之前过一遍规则表，命中的记进日志——本阶段的形态
// 只判定、只留痕，不改稿、不改发送（旁路改稿是后续的事，届时开关默认关）。
// 动机：人设的雷点（"辛苦啦注意休息""这个想法很棒"）此前只靠提示词自觉，出口没有闸；"像不像人"
// 也没有数据。判定是纯正则，零 token；只有改稿才会多一次模型请求。
// 引擎结构来自 dsh-become-human（MIT，github.com/proktophantasmist/dsh-become-human）改写：
// 切句 / 编译 / 求值沿用其语义；豁免与默认规则按伊丽莎白人设重写——它的出厂规则表是给 DeepSeek
// 内胆开的药方，拿 451 条历史回复试跑 96% 会退稿（"缺少语气词/情绪标点"两条与她的冷淡毒舌直接
// 冲突）；本表 10 条，同一批试跑退稿率 0.2%（2026-12-22，主人已拍板）。
// 契约：judgeReply(text, meta) 永不抛错、永不拦截——调用方拿它包住 outbound.processMessage，
//   判定失败发送照旧。留痕 logs/reply-guard.jsonl，每条判定一行。
// 规则数据：默认表内置（下方 DEFAULT_RULES）；fish-adapter/reply-rules.json 存在则整表覆盖
//   （{ rules: [...] }，控制台编辑写的就是它），按内容缓存热读，保存后下一轮生效。
// 豁免：模型输出里的适配器占位标记（[表情: xxx.jpg]、[无语.png]、[SILENT]、[图片: …]）先摘再判
//   ——那是适配器与协议的话，不是她说的；正文里的普通中文方括号不受影响。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hotJson, log, ROOT_DIR } from '../lib/util.mjs';
import { directBaseUrlOf, directProviderOf } from './providers.mjs';

const CONFIG_FILE = join(ROOT_DIR, 'config.json'); // 与 outbound 的 emojiGate/typing 同源
const RULES_FILE = join(ROOT_DIR, 'reply-rules.json');
const GUARD_LOG = join(ROOT_DIR, 'logs', 'reply-guard.jsonl');
const DAY_FILE = join(ROOT_DIR, 'state', 'reply-guard-day.json');

/** 判定位置。全句 / 句首 / 句尾 / 词边界（标点与空白）。 */
export const POSITION = { anywhere: 'anywhere', sentenceHead: 'sentenceHead', sentenceTail: 'sentenceTail', boundary: 'boundary' };
export const ITEM = { keyword: 'keyword', wordlist: 'wordlist', wildcard: 'wildcard' };

const keyword = (text) => ({ kind: ITEM.keyword, text });
const wordlist = (words, label) => ({ kind: ITEM.wordlist, words, label: label ?? '' });
const wildcard = (min, max) => ({ kind: ITEM.wildcard, min, max: max == null ? null : max });
const term = (direction, position, items) => ({ type: 'term', setting: { direction, position, items } });

/**
 * 默认规则表（2026-12-22 定稿，主人拍板）。
 * 保险位 5 条来自 dsh-become-human 出厂表（对 451 条历史回复零命中，纯防患）；
 * 新增 5 条全部来自 persona.md 的明文约定——雷点、烂梗、不发链接、长句上限、不当群管家。
 * 破折号暂不拦：试跑 39/451，且她的破折号是吐槽停顿的用法，读着不出戏——留作观察项，
 * 开改稿之前由主人看活数据定。tag 是归类：生成提示词段时同 tag 摆进同一段。
 */
export const DEFAULT_RULES = [
  rule('self-id', '自报身份', 'red', '不许冒出 AI、模型这类自称。', term('include', 'anywhere', [
    wordlist(['作为一个', '作为']),
    wildcard(0, 3),
    wordlist(['AI', '人工智能', '语言模型']),
  ])),
  rule('warm-tip', '客套提醒', 'red', '不使用温馨提示、建议您这类客套说法。', term('include', 'anywhere', [
    wordlist(['温馨提示', '建议您']),
  ])),
  rule('hedge', '端水', 'yellow', '该选就选一边，别都不错、看个人喜好。人设：好恶分明，从不和稀泥。', term('include', 'anywhere', [
    wordlist(['都不错', '看个人喜好', '看个人口味', '因人而异', '各有千秋']),
  ])),
  rule('conclude', '总结腔', 'yellow', '减少刻意总结。人设：不当群管家，不总结。', term('include', 'anywhere', [
    wordlist(['综上所述', '总而言之', '归根结底', '总的来说', '不难看出']),
  ])),
  rule('not-but', '不是A而是B', 'yellow', '整句转折框架太工整；毒舌吐槽里偶尔用可以，别当万能句式。', term('include', 'anywhere', [
    keyword('不是'),
    wildcard(1, 20),
    keyword('而是'),
  ])),
  rule('persona-taboo', '人设雷点', 'red', '这些话在人设里写明说不出口。', term('include', 'anywhere', [
    wordlist(['辛苦啦', '注意休息', '元气满满', '这个想法很棒', '还需要我做什么', '我会努力学习']),
  ])),
  rule('banned-memes', '烂梗黑名单', 'red', '人设明令不碰的烂梗。', term('include', 'anywhere', [
    wordlist(['绝绝子', 'yyds', '尊嘟假嘟', '包的']),
  ]), ['面包', '背包', '书包', '钱包', '包子']),
  rule('no-link', '不发链接', 'red', '群里不贴链接（人设约定，搜索结果也不贴）。', term('include', 'anywhere', [
    wordlist(['http://', 'https://']),
  ])),
  rule('long-sentence', '长句上限', 'yellow', '句子超过 35 字就算长句。一条回复里最多 1 句（短即正义）。', term('include', 'anywhere', [
    wildcard(35, 999),
  ]), null, { kind: 'count', min: 2, max: null }),
  rule('group-manager', '群管家行为', 'yellow', '不当群管家：不总结群聊、不调解、不 @所有人。', term('include', 'anywhere', [
    wordlist(['@所有人', '总结一下', '我来调解', '我来总结']),
  ])),
];

function rule(id, tag, severity, hint, expr, exclude, rate) {
  return { id, tag, severity, hint, expr, exclude: Array.isArray(exclude) && exclude.length ? exclude : null, rate: rate ?? null };
}

/** 适配器占位标记：表情 / 图片 / 协议标记，判定前整段摘掉。普通中文方括号（【】与文字 [1]）不受影响。 */
const FISH_MARK_RE = /\[(?:表情|小黄豆|图片|SILENT|face)[^\]\n]{0,80}\]|\[[^\]\n]{0,60}\.(?:png|jpe?g|gif|webp)\]/gi;

/**
 * 句子结束标志：全角标点、波浪号和换行。故意不认 ASCII 的 ! ? 和省略号——
 * 那几样多出现在代码、版本号、网址里，切开会把一句话劈成两半。
 */
const FLAG_CHARS = new Set(['。', '！', '？', '~', '～', '\n']);
const BOUNDARY_RE = /[\p{P}\s]/u;

function isFlag(text, i) {
  const ch = text[i];
  if (FLAG_CHARS.has(ch)) return true;
  if (ch !== '.') return false;
  const next = text[i + 1];
  return next === undefined || next === ' ' || next === '\t' || next === '\n' || next === '\r';
}

/**
 * 切句。连续的结束标志按"第一个是上一句的结束、最后一个之后是下一句的开始"处理；
 * 标志串本身不进正文、收进 tail，标点类规则才看得见它。
 */
export function splitSentences(text) {
  const source = typeof text === 'string' ? text : '';
  const out = [];
  const push = (from, to, tail) => {
    const raw = source.slice(from, to);
    const body = raw.trim();
    if (body) out.push({ text: body, tail: tail || '', start: from + (raw.length - raw.trimStart().length), end: from + (raw.length - raw.trimStart().length) + body.length });
  };
  let start = 0;
  let i = 0;
  while (i < source.length) {
    if (!isFlag(source, i)) { i++; continue; }
    const runStart = i;
    let runEnd = i;
    i++;
    while (i < source.length && isFlag(source, i)) { runEnd = i; i++; }
    push(start, runStart, source.slice(runStart, runEnd + 1));
    start = runEnd + 1;
  }
  push(start, source.length, '');
  return out;
}

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function wildcardBody(item) {
  if (item.max == null) return '.+';
  return '.{' + (item.min || 0) + ',' + item.max + '}';
}

/** 词条编译成子正则。纯英文数字的词条套词边界，免得「w」把 sw 里的 w 也算上。 */
function wordBody(word) {
  const text = String(word);
  if (/^[A-Za-z0-9]+$/.test(text)) return '(?<![A-Za-z0-9])' + escapeRegExp(text) + '(?![A-Za-z0-9])';
  return escapeRegExp(text);
}

function compileSetting(setting) {
  const parts = setting.items.map((item) => {
    if (item.kind === ITEM.keyword) return escapeRegExp(item.text);
    if (item.kind === ITEM.wordlist) return '(?:' + item.words.map(wordBody).join('|') + ')';
    if (item.kind === ITEM.wildcard) return wildcardBody(item);
    throw new Error('不认识的元素类型：' + item.kind);
  });
  const first = setting.items[0];
  const last = setting.items[setting.items.length - 1];
  return {
    re: new RegExp(parts.join(''), 'g'),
    direction: setting.direction,
    position: setting.position,
    headSlack: first && first.kind === ITEM.wildcard && first.max != null ? first.max : 0,
    tailSlack: last && last.kind === ITEM.wildcard && last.max != null ? last.max : 0,
  };
}

function compileNode(node) {
  if (!node) return null;
  if (node.type === 'or') return { type: 'or', children: node.children.map(compileNode) };
  if (node.type === 'and') return { type: 'and', children: node.children.map(compileNode) };
  if (node.type === 'term') return { type: 'term', setting: compileSetting(node.setting) };
  throw new Error('不认识的表达式节点：' + node.type);
}

/** 预编译整张规则表。保存配置时调一次，运行时直接求值。 */
export function compileRules(rules) {
  return (rules || []).map((r) => ({ rule: r, expr: r.expr ? compileNode(r.expr) : null }));
}

function isBoundaryAt(text, index) {
  if (index < 0 || index >= text.length) return true;
  return BOUNDARY_RE.test(text[index]);
}

function positionOk(setting, sentence, start, end) {
  const len = sentence.text.length;
  const inTail = start >= len;
  switch (setting.position) {
    case POSITION.sentenceHead: return start <= setting.items[0]?.max || start === 0;
    case POSITION.sentenceTail: return inTail || len - end <= (setting.items.at(-1)?.max ?? 0);
    case POSITION.boundary: return isBoundaryAt(sentence.text, start - 1) && isBoundaryAt(sentence.text, end);
    default: return true;
  }
}

function testSetting(setting, sentence) {
  const probe = sentence.tail ? sentence.text + sentence.tail : sentence.text;
  setting.re.lastIndex = 0;
  let found = false;
  let match;
  while ((match = setting.re.exec(probe)) !== null) {
    if (positionOk(setting, sentence, match.index, match.index + match[0].length)) { found = true; break; }
    if (match[0].length === 0) setting.re.lastIndex++;
  }
  return setting.direction === 'exclude' ? !found : found;
}

function testNode(node, sentence) {
  if (node.type === 'or') return node.children.some((c) => testNode(c, sentence));
  if (node.type === 'and') return node.children.every((c) => testNode(c, sentence));
  return testSetting(node.setting, sentence);
}

function rateOk(rate, hitCount, total) {
  if (!rate) return hitCount > 0;
  if (!total) return false; // 空稿不判：比例没有分母，次数也没有意义
  if (rate.kind === 'count') {
    const max = rate.max == null ? total : rate.max;
    return hitCount >= (rate.min == null ? 0 : rate.min) && hitCount <= max;
  }
  const pct = (hitCount / total) * 100;
  return pct >= (rate.min == null ? 0 : rate.min) && pct <= (rate.max == null ? 100 : rate.max);
}

/**
 * 跑一整张规则表。attempt 是改稿的第几次尝试（第 2 天恒为 0：软规则首稿命中也判脏）；
 * 第 5 天旁路改稿时，改写稿 attempt≥1，软规则退化为提醒不再判脏——防改稿死循环。
 * @returns {{ hits: Array, sentences: number, dirty: boolean }}
 */
export function evaluateRuleTable(text, compiled, options = {}) {
  const attempt = Number.isFinite(options.attempt) ? options.attempt : 0;
  const sentences = splitSentences(text);
  const hits = [];
  for (const entry of compiled) {
    const r = entry.rule;
    if (Array.isArray(options.skipIds) && options.skipIds.includes(r.id)) continue; // 按场景豁免指定规则（不改共享 compiled 数组）
    let hitCount = 0;
    const examples = [];
    if (entry.expr) {
      const excludes = Array.isArray(r.exclude) ? r.exclude : null;
      for (const sentence of sentences) {
        if (!testNode(entry.expr, sentence)) continue;
        if (excludes && excludes.some((word) => sentence.text.includes(word))) continue;
        hitCount++;
        if (!r.rate && examples.length < 3) examples.push(sentence.text.replace(/\s+/g, ' ').slice(0, 40));
      }
    }
    if (!rateOk(r.rate, hitCount, sentences.length)) continue;
    hits.push({ id: r.id, label: r.tag || r.id, severity: r.severity, hint: r.hint || '', count: hitCount, examples, rule: r, must: r.severity === 'red' || attempt === 0, advisory: r.severity !== 'red' && attempt > 0 });
  }
  hits.sort((a, b) => {
    const rank = { red: 0, yellow: 1 };
    if (rank[a.severity] !== rank[b.severity]) return rank[a.severity] - rank[b.severity];
    return b.count - a.count;
  });
  return { hits, sentences: sentences.length, dirty: hits.some((h) => h.must) };
}

// ── 校验（控制台保存规则表前用；内置表启动时也校验一次，坏表宁可不用）──
const POSITIONS = new Set(Object.values(POSITION));

function hasWord(setting) {
  return (setting.items || []).some((item) => item.kind === ITEM.keyword || item.kind === ITEM.wordlist);
}

export function validateRule(r) {
  const errors = [];
  if (!r || typeof r !== 'object') return ['规则为空'];
  if (!r.id) errors.push('规则缺 id');
  const walk = (node, path) => {
    if (!node || typeof node !== 'object' || node.type !== 'term') { errors.push(path + ' 的表达式不认识'); return; }
    const setting = node.setting || {};
    if (!POSITIONS.has(setting.position)) errors.push(path + ' 的判定位置不认识');
    if (setting.direction !== 'include' && setting.direction !== 'exclude') errors.push(path + ' 的包含方向不认识');
    const items = Array.isArray(setting.items) ? setting.items : [];
    if (!items.length) { errors.push(path + ' 里一个元素都没有'); return; }
    // 长句判据是例外：单个通配符 + 全句位置，是"这一句有多长"的合法写法
    const isLengthProbe = items.length === 1 && items[0].kind === ITEM.wildcard && setting.position === POSITION.anywhere;
    if (!hasWord(setting) && !isLengthProbe) errors.push(path + ' 里只有通配符，至少要有一个关键词或词表');
    for (const item of items) {
      if (item.kind === ITEM.keyword && (typeof item.text !== 'string' || !item.text.trim())) errors.push(path + ' 有空关键词');
      if (item.kind === ITEM.wordlist && (!Array.isArray(item.words) || !item.words.length)) errors.push(path + ' 有空词表');
      if (item.kind === ITEM.wildcard && (typeof item.min !== 'number' || item.min < 0)) errors.push(path + ' 有通配符下限不对');
    }
  };
  walk(r.expr, '规则「' + (r.tag || r.id) + '」');
  if (r.exclude != null && (!Array.isArray(r.exclude) || r.exclude.some((w) => typeof w !== 'string' || !w.trim()))) errors.push('排除词不是干净的列表');
  if (r.rate != null && (typeof r.rate !== 'object' || !['count', 'percent'].includes(r.rate.kind))) errors.push('频率设置不认识');
  return errors;
}

export function validateRules(rules) {
  const out = [];
  const seen = new Set();
  (rules || []).forEach((r, i) => {
    const errors = validateRule(r);
    if (r?.id) {
      if (seen.has(r.id)) errors.push('id 跟前面重复了：' + r.id);
      seen.add(r.id);
    }
    if (errors.length) out.push({ rule: (r && (r.tag || r.id)) || '第 ' + (i + 1) + ' 条', errors });
  });
  return { ok: out.length === 0, errors: out };
}

// ── 规则段文案（旁路改稿与提示词注入共用，第 5 天接；文案按伊丽莎白人设写，与 DSH 的 markdown 场景不同）──
export const RULES_HEAD = [
  '下面每条描述了回复有什么问题，再给合格时的样子。',
  '「」里的照这个样子出现就要改；省略号表示中间还隔着几个字。',
  '同一个标签下写了多条时，它们说的是同一类毛病，是分开列的几种判据，每条都要避开。',
].join('\n');

export const RULES_FOOTER = [
  '【例外】必须提到这些词本身的时候，一定要套 banned[] 写，比如要吐槽「刚把 banned[绝绝子] 加进黑名单了」——出口检查会把 banned[...] 整段摘掉再判，不会误伤。这个写法只用来引用禁用词，不许拿它绕过正常表达。',
  '【排版】按句分行，短即正义。不用 markdown 标题、列表、加粗；表情的占位标记（[表情: …]）照原样保留，别自己发明新标记。',
].join('\n');

/** 一条规则念成一行（退稿说明用）。文案与规则段共用，改一边另一边跟着变。 */
export function renderRuleLine(r) {
  if (!r) return '';
  const need = r.rate
    ? (r.rate.kind === 'count' && r.rate.min > 0 ? '命中这条规则的句子要少于 ' + r.rate.min + ' 句' : '命中这条规则的句子要落在设定区间里')
    : '';
  const ex = Array.isArray(r.exclude) && r.exclude.length ? '，含「' + r.exclude.slice(0, 4).join('」「') + '」等词的句子放过' : '';
  return '**' + (r.tag || r.id) + '**：' + (r.hint || '') + (need ? '。' + need : '') + ex;
}

/** 退稿说明：每条命中念一行（硬规则在前），频率与次数规则不给例子，免得模型只改被点名的句子。 */
function hitNotes(report) {
  const lines = [];
  for (const h of report.hits) {
    let text = '· [' + (h.severity === 'red' ? '硬规则' : '软规则') + '] ' + renderRuleLine(h.rule);
    if (!h.rule?.rate && Array.isArray(h.examples) && h.examples.length) {
      text += ' 命中 ' + h.count + ' 处：' + h.examples.map((s) => '「' + s + '」').join('、');
    }
    lines.push(text);
  }
  return lines.join('\n');
}

// 改稿提示词不带「按句分行」四个字（那是人设提示词的排版约定）：2026-12-24 真实首跑教训——原稿 3 行，改稿拆成 5 行，
// 第 5 行「定位快和省…」被出站 maxSegments=4 静默截掉，内容反而丢了。改稿只能少行或同数行，长句在句内改短
const REWRITE_LEAD = [
  '你刚要说出去的话被出口检查拦下来了，还没发出去。本次只改表达，不改原意、不改事实：',
  '保持人设（冷淡底色，吐槽习惯，自称吾），',
  '禁止加"喵/捏/嗷"这类语气词，禁止温情客套，禁止总结收尾。软规则=建议改，硬规则=必须改，不改就还会被退回来。',
].join('\n');
const rewriteTail = (lineCap) => [
  '【例外】必须提到禁用词本身时用 banned[词] 包上，出口检查会整段摘掉再判，不会误伤；只许用于引用禁用词。',
  `【行数与字数硬约束】换行就是一条单独的消息：本次最多输出 ${lineCap} 行，行数不许超过 ${lineCap}，总字数也不要超过原稿。长句要短就在这一句里用逗号断开改短，不许为拆句多切出消息行——多出来的行发不出去、会直接丢内容。`,
  '不用 markdown 标题、列表、加粗；表情占位标记（[表情: …]）照原样保留。',
  '只输出改后的正文，不要解释，不要输出任何别的标记。',
].join('\n');

function buildRewritePrompt(text, report, lineCap) {
  return REWRITE_LEAD + '\n命中的规则：\n' + hitNotes(report) + '\n\n' + rewriteTail(lineCap) + '\n待改的原稿（共 ' + lineCap + ' 行或以内，保持不增行）：\n' + text;
}

/**
 * 行数硬保护（2026-12-24，出站截断事故补丁）：提示词说了模型也可能多切行，机械上再兜一道。
 * 改稿的行数不许超过原稿行数（也不许超过出站普通段数上限）；超出的尾行并回最后一行——内容一个字不丢，只是不多占消息条数。
 */
export function fitLineBudget(text, maxLines) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const cap = Math.max(1, Number(maxLines) || 1);
  if (lines.length <= cap) return lines.join('\n');
  return [...lines.slice(0, cap - 1), lines.slice(cap - 1).join(' ')].join('\n');
}

/**
 * 改稿的一次模型调用：按 glmDirect 档案拼 OpenAI 兼容请求（与 wake/direct.mjs 同一套档案规则），
 * 非流式、纯文本输出——不发 response_format（那是任务链路的 JSON 约定），改稿要的就是正文本身。
 * 自带 60 秒超时；失败原样抛出，fail-open 归调用方。
 */
export async function rewriteCall({ prompt, cfg, fetchImpl }) {
  const doFetch = fetchImpl ?? fetch;
  const g = cfg?.glmDirect ?? {};
  const P = directProviderOf(cfg);
  const body = { model: g.model ?? '', stream: false, messages: [{ role: 'user', content: prompt }] };
  if (P.thinking) body.thinking = P.thinking;
  if (P.effortParam && (g.reasoningEffort || P.effortDefault)) body[P.effortParam] = g.reasoningEffort || P.effortDefault;
  const res = await doFetch(directBaseUrlOf(cfg).replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(g.apiKey ?? '')}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + '：' + (await res.text()).slice(0, 160));
  const j = await res.json();
  const reply = String(j?.choices?.[0]?.message?.content ?? '').trim();
  if (!reply) throw new Error('改稿返回空正文');
  return { reply, usage: j?.usage ?? null };
}

// ── 规则表加载：reply-rules.json 存在且校验通过则整表覆盖，否则用内置默认 ──
// 缓存挂在 readCached 的内容缓存上：文件内容没变时 hotJson 返回同一份解析对象，引用没变就不重编译；
// 文件一改，新引用触发重编译——控制台保存后下一轮生效，不用重启
let cachedRules = null;
let compiledCache = null;
function compiledOf() {
  let rules = DEFAULT_RULES;
  try {
    const fromFile = hotJson(RULES_FILE, (d) => d.rules);
    if (Array.isArray(fromFile) && fromFile.length && validateRules(fromFile).ok) rules = fromFile;
    else if (fromFile) log('reply-guard', 'WARN reply-rules.json 校验没过，先用内置默认表：' + JSON.stringify(validateRules(fromFile).errors.slice(0, 2)));
  } catch { /* 文件不存在：用内置默认表（这是常态，不刷日志） */ }
  if (rules !== cachedRules) { compiledCache = compileRules(rules); cachedRules = rules; }
  return compiledCache;
}

function enabledOf() {
  try { return hotJson(CONFIG_FILE, (d) => d.replyGuard?.enabled) !== false; } catch { return true; }
}

/**
 * 出口判定：永不抛错。判定对象是进入出站链的整条回复（占位标记已摘）。
 * 首稿、打回重写版、延迟重试、试聊台四条链路都从 guardedText 走这里。
 * @returns {{ report: object, dirty: boolean } | null} enabled=false / 空文本 / 判定失败时返回 null
 */
export function judgeReply(text, meta = {}) {
  try {
    if (!enabledOf()) return null;
    if (typeof text !== 'string' || !text.trim()) return null;
    // 长文轮跳过 long-sentence：400 字详细展开自然有多句超 35 字，不该判脏触发改稿或污染脏率统计（开改稿前小修包）
    const report = evaluateRuleTable(stripFishMarks(text), compiledOf(), { skipIds: meta.longForm === true ? ['long-sentence'] : undefined });
    const line = {
      ts: new Date().toISOString(),
      chat: String(meta.chatId ?? meta.chat ?? ''),
      source: String(meta.source ?? ''),
      dirty: report.dirty,
      sentences: report.sentences,
      hits: report.hits.map((h) => ({ id: h.id, tag: h.label, sev: h.severity, n: h.count, ex: h.examples })),
    };
    appendFileSync(GUARD_LOG, JSON.stringify(line) + '\n');
    return { report, dirty: report.dirty };
  } catch (e) {
    try { log('reply-guard', 'WARN 判定失败（不影响发送）：' + String(e.message ?? e).slice(0, 120)); } catch { /* 连日志都写不了就算了 */ }
    return null;
  }
}

/** 本机本地日期 YYYY-MM-DD（每日改稿保险与卡片今日计数共用）。原先按 UTC 日切，会在北京时间早 8 点换日。 */
export function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 每日改稿次数保险（防误伤风暴时改稿请求×3）：当日计数满就不再发改稿请求，fail-open。 */
function bumpDay() {
  const day = localDayKey();
  let n = 0;
  try { const j = JSON.parse(readFileSync(DAY_FILE, 'utf8')); if (j.day === day) n = j.n; } catch { /* 新的一天或没有文件 */ }
  n++;
  try { writeFileSync(DAY_FILE, JSON.stringify({ day, n })); } catch { /* 计数写失败不影响本次改稿 */ }
  return n;
}

/** 改稿开关（缺省关——第 5 天的约定：实现不等于启用，启用要主人看观察期数据后拍板）。 */
function readRewriteCfg() {
  try {
    const d = hotJson(CONFIG_FILE, (r) => r.replyGuard?.rewrite) ?? {};
    const n = Number(d.maxAttempts);
    return { enabled: d.enabled === true, maxAttempts: Number.isFinite(n) ? Math.min(3, Math.max(1, n)) : 2, maxPerDay: 50 };
  } catch { return { enabled: false, maxAttempts: 2, maxPerDay: 50 }; }
}

/**
 * 给控制台 /stats 用的运行态（现读配置，不缓存；永不抛）：页面靠它显示"适配器进程此刻认的开关"，
 * 也是"开关真的生效了"的凭据。没带这段代码的适配器 /stats 里没有 replyGuard 字段，页面据此提示要先重启。
 * todayRewrites = 当日已发的改稿请求数（每日保险用的那个计数，与 bumpDay 同口径：按本机本地日期，午夜跨日清零）。
 */
export function guardStats() {
  const rc = readRewriteCfg();
  let todayRewrites = 0;
  try {
    const j = JSON.parse(readFileSync(DAY_FILE, 'utf8'));
    if (j?.day === localDayKey()) todayRewrites = Number(j.n) || 0;
  } catch { /* 没有计数文件 = 今天还没改过稿 */ }
  return { enabled: enabledOf(), rewrite: { ...rc }, todayRewrites };
}

function appendLine(obj) {
  try { appendFileSync(GUARD_LOG, JSON.stringify(obj) + '\n'); } catch { /* 留痕失败不影响主流程 */ }
}

/**
 * 出站包装的完整流程（2026-12-23 第 5 天）：剥入站占位 → 判定留痕 → dirty 且改稿开着 → 旁路改稿
 * （另发一次模型请求，最多 maxAttempts 遍，每遍重判——软规则在改稿稿里退化为提醒，防死循环）→
 * 无论改没改成都返回要发的文本（fail-open：改稿失败/超时/空正文，用首稿或上一遍的稿）。
 * 改稿不占唤醒额度、不进会话历史；每日次数有保险（maxPerDay=50）。
 */
export async function guardedText({ text, meta = {}, cfg, fetchImpl }) {
  const clean = stripInboundEcho(text);
  const rep = judgeReply(clean, meta);
  const base = { text: clean, report: rep ? rep.report : null, rewrite: [] };
  if (!rep?.dirty) return base;
  const rc = readRewriteCfg();
  if (!rc.enabled) return base;
  let cur = clean;
  let curRep = rep.report; // 引擎口径（hits/sentences/dirty）：改稿说明与重判都用它
  // 行数上限按首稿算：原稿有几行最多改出几行，且不超过出站普通段数上限——防止改稿把原本能发全的行拆多后被出站砍掉
  const origLines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length || 1;
  const maxSegs = Math.floor(Number(cfg?.limits?.maxSegments));
  // 长文轮出站本就合并单气泡（不走 maxSegments 段数截断），改稿行数不套默认 4 段上限，允许到 8 行防压掉内容
  const lineCap = meta.longForm === true
    ? Math.max(origLines, 8)
    : Math.max(1, Math.min(origLines, Number.isFinite(maxSegs) && maxSegs > 0 ? maxSegs : 4));
  for (let attempt = 1; attempt <= rc.maxAttempts; attempt++) {
    if (bumpDay() > rc.maxPerDay) { appendLine({ ts: new Date().toISOString(), chat: String(meta.chatId ?? ''), source: String(meta.source ?? ''), phase: 'rewrite-skip', why: '当日改稿次数已满' }); break; }
    const t0 = Date.now();
    try {
      const rr = await rewriteCall({ prompt: buildRewritePrompt(cur, curRep, lineCap), cfg, fetchImpl });
      const cand = fitLineBudget(stripInboundEcho(rr.reply), lineCap);
      const rep2 = evaluateRuleTable(stripFishMarks(cand), compiledOf(), { attempt, skipIds: meta.longForm === true ? ['long-sentence'] : undefined });
      cur = cand;
      curRep = rep2;
      // 留痕带正文：before 只在第一遍记（那是首稿），after 是这一遍的改稿版——看改稿改得对不对、有没有改过头，
      // 得对着原文看；光有"命中哪条 / 改了几遍 / 耗时用量"看不出来（2026-12-23 控制台加开关时补）
      appendLine({ ts: new Date().toISOString(), chat: String(meta.chatId ?? ''), source: String(meta.source ?? ''), phase: 'rewrite', attempt, before: attempt === 1 ? clean : undefined, after: cand, dirty: rep2.dirty, hits: rep2.hits.map((h) => ({ id: h.id, n: h.count })), usage: rr.usage, ms: Date.now() - t0 });
      base.rewrite.push({ attempt, dirty: rep2.dirty, ms: Date.now() - t0 });
      if (!rep2.dirty) break;
    } catch (e) {
      appendLine({ ts: new Date().toISOString(), chat: String(meta.chatId ?? ''), source: String(meta.source ?? ''), phase: 'rewrite-error', attempt, why: String(e.message ?? e).slice(0, 160) });
      base.rewrite.push({ attempt, error: String(e.message ?? e).slice(0, 120) });
      break; // fail-open：改不动就用当前稿（首稿或上一遍）
    }
  }
  base.text = cur;
  base.report = curRep;
  return base;
}

/** 摘掉适配器占位标记：那不是她说的正文。普通中文方括号与【】不受影响。 */
export function stripFishMarks(text) {
  return String(text ?? '').replace(FISH_MARK_RE, ' ');
}

/**
 * 剥掉她输出里的入站专用占位（2026-12-22 泄漏事故）：入站把 [图片: …]（含"下载失败"占位）写进
 * prompt，她顺着吐槽时会模仿这个格式，以为自己在发图——出站只认 [表情: …]/[xxx.ext]/sticker 三种
 * 出站格式，[图片: …] 没人处理，字面漏进群里。这类标记只属于入站侧，她的输出里出现就是回声，
 * 出站前机械剥掉（与设定回声的"机械剥掉那一行"同一哲学）。[表情: …] 不在剥除范围：那是出站发图的
 * 正规通道，剥它会把表情弄丢。
 */
const INBOUND_ECHO_RE = /\[(?:图片|语音)[:：][^\]\n]{0,80}\]/g;

export function stripInboundEcho(text) {
  return String(text ?? '').replace(INBOUND_ECHO_RE, '').replace(/^[ \t\r\n]+/, '');
}
