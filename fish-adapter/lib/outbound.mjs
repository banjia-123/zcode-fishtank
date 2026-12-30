// 出站链路（规格 §4.4 / 改造任务书 v6 阶段 1 · T2 出站结构化）：
// ① silent → ② 验签外层 → ③ [SILENT] → ④ 禁词 → ⑤ 出站审计（整段+逐行双扫，命中整条丢弃）
// → ⑥ 限额 → ⑦ 分段发送（部分成功即成功，不整条重发）
// 入参归一化（D7，永久保留）：老格式 {text} / 新格式 {lines,reply_to,sticker,voice,silent} / 纯字符串
// 调用方：patrol 链路（lib/deliver.mjs 包装）与试聊台。HTTP 回调（/zcode）与文件桥（outbox 轮询）
// 这两个老调用方已分别于 2026-11-28、2026-12-26 移除。
import { auditAlert, hotJson, log, ROOT_DIR } from './util.mjs';
import { isBusy } from './inbound.mjs';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bridgeDirs } from './bridge.mjs';
import { FACE_NAMES } from './qface-names.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

// —— 表情包（鱼发表情 v1）：三重防穿越校验（basename 化 / 扩展名白名单 / 存在性）——
// v6 起拆成纯校验函数：老格式走 text 里 [表情: 文件名] 标记，新格式走 sticker 字段，共用同一套校验
const EMOJI_EXTS = /\.(jpe?g|png|gif|webp)$/i;
const EMOJI_MARK = /\[表情[:：]\s*([^\]]{1,120}?)\s*\]/g;
// 简写标记 [欸嘿嘿.jpg]（2026-11-22 模型格式漂移实测：教的是 [表情: xxx]，她偷懒省前缀——
// 字面文本漏出站两次后补的宽容解析）。库里存在才解析，不存在保留字面（不误伤真想发 [xx.jpg] 文字的场景）
const EMOJI_SHORT = /\[([^\[\]]{1,40}\.(?:jpe?g|png|gif|webp))\]/gi;
// 全角括号（叼猎物.png）（2026-11-28 第三次漂移实测：群内全角括号文化（）强势，她连发三条把图名写进
// 全角括号当"发图"，字面漏出站——选图没错（索引描述与语境吻合），发送形态错）。处置对齐简写漂移：
// 库里存在才转图，不存在保留字面；半角圆括号不收（英文正文括号注释常见，误伤面大）
// 2026-11-28 二轮实战：主修复生效（完整形态转图+冷却首拦）后漂移变异出半开形态（欸嘿嘿.jpg——漏闭
// 括号，两条字面漏出站）。正则放宽为"开括号+图名"即可，前瞻要求图名后紧跟闭括号/空白/行尾/中文标点
// （防"（xx.jpg 的梗）"这类括号内引用被误转——图名后紧跟非空白才保留）；剥除时完整括号优先，半开退而剥
const EMOJI_SHORT_FULL = /（([^（）]{1,40}\.(?:jpe?g|png|gif|webp))(?=）|[\n\r]|$|[，。！？；、])/g;

// —— QQ 原生小黄豆（face 段，2026-12-27 晚新增）：与私藏图片表情包分开的独立标记 [小黄豆:名字] ——
// 模型在正文句尾写 [小黄豆:笑哭] → 剥掉标记、反查官方中文名对应 QSid，转成 OneBot { type:'face' } 段
// 跟在最后一条文字后面一起发出（同一条消息，不另发图片气泡）。一条回复最多发 1 个小黄豆；
// 不认识的名字或第二个及以后的小黄豆一律剥掉字面、记日志，绝不漏 [小黄豆:…] 字面到群里。
// 不占私藏图片的 emojiGate / 同图冷却额度（那是管图片刷屏的，小黄豆是文字标点级的轻点缀）。
const FACE_MARK = /\[小黄豆[:：]\s*([^\]]{1,20}?)\s*\]/g;
const FACE_ID_BY_NAME = new Map(Object.entries(FACE_NAMES).map(([id, name]) => [name, Number(id)]));
function extractFaceMark(rawText) {
  const raw = String(rawText ?? '');
  const hits = raw.includes('[') ? [...raw.matchAll(FACE_MARK)] : [];
  let pick = null, ignored = 0;
  for (const m of hits) {
    const id = FACE_ID_BY_NAME.get(m[1].trim());
    if (id != null && !pick) pick = { id, name: m[1].trim() };
    else ignored += 1;
  }
  const text = raw.replace(FACE_MARK, '').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, pick, ignored };
}

// 表情文件名 → 库内绝对路径；不合法/不存在返回 null（降级纯文本）
function resolveEmojiFile(cfg, name) {
  const base = String(name ?? '').replace(/\\/g, '/').split('/').pop(); // basename 化：任何路径成分一律剥掉
  if (!base || !EMOJI_EXTS.test(base)) return null;
  const abs = join(bridgeDirs(cfg).base, 'emojis', base);
  try { if (statSync(abs).isFile()) return abs; } catch { /* 不存在 → 降级 */ }
  return null;
}

// 把 text 里的表情标记全部剥除（防字面外漏），返回清理后文本。
// [表情: xxx] 教过的规范格式：一律剥除（不在库内也剥，只留日志）；
// [xxx.ext] 简写漂移：库里存在才剥（会作为表情发送），不存在保留字面。
function stripEmojiMarks(rawText, cfg, chatKey) {
  let text = rawText;
  const marks = [...text.matchAll(EMOJI_MARK)];
  for (const m of marks) {
    if (!resolveEmojiFile(cfg, m[1].trim())) {
      log('outbound', `emoji skipped: "${m[1].trim().slice(0, 60)}"（不在库内或扩展名不符，按纯文本发）`);
    }
    text = text.replace(m[0], '');
  }
  for (const m of [...text.matchAll(EMOJI_SHORT)]) {
    if (resolveEmojiFile(cfg, m[1])) {
      log('outbound', `emoji shorthand accepted: "${m[1].slice(0, 60)}"（简写漂移，按表情发）`);
      text = text.replace(m[0], '');
    }
  }
  for (const m of [...text.matchAll(EMOJI_SHORT_FULL)]) {
    if (resolveEmojiFile(cfg, m[1])) {
      log('outbound', `emoji fullwidth-paren accepted: "${m[1].slice(0, 60)}"（全角括号漂移，按表情发）`);
      text = text.replace(m[0] + '）', '').replace(m[0], ''); // 完整括号优先剥；半开形态只剥开括号段
    }
  }
  return text.trim();
}

// —— 表情硬闸（G9b，2026-11-21）：emojiGate.enabled 且该 chatKey 最近 window 条发言已有 ≥ max 条
// 带表情 → 本次表情降级纯文本。prompt 软引导（踩坑 31 / 措辞 v1-v3）对 Flash/low 档无效的工程兜底。
// 开关/阈值现读 config（mtime 缓存）——控制台切开关即时生效，无需重启适配器。
const EMOJI_GATE_DEFAULT = { enabled: true, window: 5, max: 2, cooldownSec: 600 };
// EMOJI_GATE_FILE（2026-11-23 修复）：此前按 import.meta.url 推导，指向不存在的 lib/config.json，
// 硬闸永远走默认值——控制台开关从未生效过。配置在包根 config.json（= ROOT_DIR）；测试隔离下 ROOT_DIR
// 指向临时目录、读不到即走默认，行为不变。
const EMOJI_GATE_FILE = join(ROOT_DIR, 'config.json');
function emojiGateState() {
  try {
    const g = hotJson(EMOJI_GATE_FILE, (d) => d.emojiGate ?? {}) ?? {};
    const cd = Math.floor(Number(g.cooldownSec));
    return {
      enabled: g.enabled !== false,
      window: Math.max(2, Number(g.window) || 5),
      max: Math.max(1, Number(g.max) || 2),
      // 同图冷却秒数（P2）：显式 0 = 关闭；非法回退默认 600
      cooldownSec: Number.isFinite(cd) && cd >= 0 ? cd : EMOJI_GATE_DEFAULT.cooldownSec,
    };
  } catch (e) { log('outbound', `WARN emojiGate 读 config 失败，回退默认 ${JSON.stringify(EMOJI_GATE_DEFAULT)}: ${e.message}`); return { ...EMOJI_GATE_DEFAULT }; }
}
// —— 拟真打字节奏（2026-11-25，借鉴 dsh-sansan-qq 的 typingDelayMs）——
// 段间延迟按上一行字数 × 打字速度算：长句等得久、短句快，外加构思抖动与 12% 概率手快。
// 下限 1500ms 与旧算法下限一致（防洪节奏不变，测试 2b/T1b 断言零修改兼容）；
// 上限 8000ms 防长行极端（60 字截断已物理限长）。
// typingSecPerChar 现读 config（mtime 缓存，同 emojiGateState 模式）：≤0 或显式 0 = 回退旧随机节奏。
const TYPING_FILE = EMOJI_GATE_FILE; // 同源：包根 config.json（与 emojiGate 共享 hotJson 的同文件缓存）
function typingSecPerChar() {
  try {
    const n = Number(hotJson(TYPING_FILE, (d) => d.limits?.typingSecPerChar));
    return n > 0 ? n : (n === 0 ? 0 : 0.15);
  } catch (e) { log('outbound', `WARN typingSecPerChar 读 config 失败，回退 0.15: ${e.message}`); return 0.15; }
}
// 纯函数可单测：secPerChar 无效（≤0/NaN）走旧分支 1500~4000ms
export function typingDelayMs(prevText, secPerChar) {
  if (!(Number(secPerChar) > 0)) return 1500 + Math.random() * 2500;
  const chars = Array.from(String(prevText ?? '')).length; // 码点数（emoji 代理对按 1）
  let sec = rand(0.8, 2.2) + chars * secPerChar * rand(0.8, 1.2); // 构思 + 按字打
  sec *= rand(0.85, 1.15); // 总抖动
  if (Math.random() < 0.12) sec *= 0.5; // 偶尔手快
  return Math.min(8000, Math.max(1500, Math.round(sec * 1000)));
}

// —— 引用概率化（2026-11-28，借鉴 MaiBot scenes/group/quoting.py 的离线拟合思路，砍成规则+低概率）——
// 此前巡逻回复每条首段必挂引用——真人不这样：QQ 的 @ 通知天然指向，被 @ 回复没人引用；
// 单人闲聊回复最近一条直接说；只有多人同时说话（要指定回复谁）和隔久了的慢回复才需要引用指方向。
// 纯函数可单测，rand 注入（测试固定行为）。
export function shouldQuoteDecision({ must, batchLen, ageSec }, rand = Math.random) {
  if (must) return false; // 被 @/叫名：@ 通知已指向，引用冗余
  if (batchLen >= 3) return true; // 多人讨论：不引用不知道在回谁
  if (ageSec >= 90) return true; // 慢回复（错峰/熔断延迟）：隔久了要指向
  return rand() < 0.2; // 单人闲聊偶尔引用——真人会引用好笑的那条
}

// —— OS 首段剥除（2026-11-26）：模型的"内心 OS"（被 @ 了、有人叫吾、得回）偶尔混进正文首段——
// 群友看到的是她的决策过程而非回复（11-22/11-26 两次实战）。特征：首段极短且是"叙述自己收到消息"
// 的元语句。剥掉该段保留后续正常正文（比整条丢弃好——本次 89 字好内容差点陪葬）；无后续段则整条照发
// （纯 OS 也可能是真想说的短话，宁放过不误杀，靠 prompt 反例兜）。
const OS_HEAD_RE = /^(?:被\s*@\s*了?|有人?[在要]?[叫喊@]吾|得回[一-]?|该吾回)/;
export function stripOsHead(text, chatKey) {
  const segs = String(text ?? '').split(/\r?\n/);
  if (segs.length <= 1) return text; // 单段不剥（可能是真短话）
  const head = segs[0].trim();
  if (head.length <= 14 && OS_HEAD_RE.test(head)) {
    log('outbound', `os-head stripped → ${chatKey}: "${head.slice(0, 20)}"`);
    return segs.slice(1).join('\n').trim();
  }
  return text;
}

// speak.jsonl 尾部读取（P2-2b，2026-11-28）：文件长期只增不删（控制台表情统计页的数据源，
// 不能清），冷却/条数闸每次发表情都全文件 scan+parse 会随时间线性变慢——只扫尾部 256KB
//（≈4000 行，两个闸的窗口绰绰有余），截断点首行不完整直接丢（宁丢不错）。ENOENT 返回空，
// 真读失败抛给调用方（fail-closed 语义各自处理）。
const SPEAK_TAIL_BYTES = 256 * 1024;
function readSpeakLines(cfg) {
  const speak = join(bridgeDirs(cfg).base, 'logs', 'speak.jsonl');
  let buf;
  try {
    buf = readFileSync(speak);
  } catch (e) {
    if (e?.code === 'ENOENT') return []; // 还没发过言（首跑）= 0 条记录，不是错误
    throw e; // 其他读失败原样抛，fail-closed 语义归调用方
  }
  const oversized = buf.length > SPEAK_TAIL_BYTES;
  const str = (oversized ? buf.subarray(-SPEAK_TAIL_BYTES) : buf).toString('utf8');
  const lines = str.split('\n');
  if (oversized) lines.shift();
  return lines.filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function recentEmojiCount(cfg, chatKey, window) {
  try {
    const rows = readSpeakLines(cfg).filter((r) => r.chat === chatKey).slice(-window);
    return rows.filter((r) => r.emoji).length;
  } catch (e) {
    // 真读失败（损坏/权限/磁盘）：fail-closed——按"已达上限"拦截。
    // 原先 return 0 是 fail-open：speak.jsonl 读不了时硬闸无声失效，表情照发（G9b 的后门）
    log('outbound', `WARN emoji gate 读 speak.jsonl 失败，本次按已达上限拦截: ${e.message}`);
    return Infinity;
  }
}

// 同图冷却（P2，2026-11-28，借鉴 MaiBot emoji_system 对 600s 内用过的表情降权）：条数闸（G9b）
// 只防"表情刷屏"，防不了"同一张图连发"——复读机形态。数据源复用 speak.jsonl 的 emoji 字段
// （recordSpeak 已记 basename），零新存储。冷却窗内该 chatKey 发过同 basename → 拦。
// 真读失败 fail-closed 当冷却命中（与 recentEmojiCount 同哲学）。
export function sameStickerRecentlyUsed(cfg, chatKey, emojiBase, cooldownSec, now = Date.now()) {
  try {
    return readSpeakLines(cfg).some((r) => r.chat === chatKey
      && r.emoji === emojiBase
      && now - Date.parse(r.ts) < cooldownSec * 1000);
  } catch (e) {
    log('outbound', `WARN emoji cooldown 读 speak.jsonl 失败，本次按冷却命中拦截: ${e.message}`);
    return true;
  }
}

// —— 动作缀同缀冷却（2026-11-28）：（喝茶）（目移）这类文字缀同群 300s 内不重复，重复时剥缀保正文 ——
// 起因：最近 30 条出站 57% 带缀、（喝茶）单缀 8 次霸榜——表情闸管图管不了文字缀，prompt 软约束（方法一）
// 对 Flash 档只敢当引导。记账天然自洽：speak.jsonl 的 text 是剥后落盘的——历史 text 里出现的缀=当年
// 放行的缀，被剥的不在账上，无需额外字段。与同图冷却分工同款：图闸管图、缀闸管文字缀。
// 形态约束（防误杀）：只认"行尾/段尾收束"位置的缀（闭括号后紧跟 换行/结束/中文标点）；句中括号
// （"（不是）我说真的"）不提不剥；含 "." 的（图名域）不收（那是表情链路的事）
const ACTION_SUFFIX = /（([^（()）.]{1,12})）(?=[\n\r]|$|[，。！？；、])/g;

function suffixGateState() {
  const DEF = { enabled: true, cooldownSec: 300 };
  try {
    const g = hotJson(EMOJI_GATE_FILE, (d) => d.suffixGate ?? {}) ?? {};
    return {
      enabled: g.enabled !== false,
      cooldownSec: Number.isFinite(Number(g.cooldownSec)) && Number(g.cooldownSec) >= 0 ? Number(g.cooldownSec) : DEF.cooldownSec, // 显式 0 = 关闭
    };
  } catch (e) {
    log('outbound', `WARN suffixGate 读 config 失败，回退默认 ${JSON.stringify(DEF)}: ${e.message}`);
    return { ...DEF };
  }
}

export function sameSuffixRecentlyUsed(cfg, chatKey, suffix, cooldownSec, now = Date.now()) {
  try {
    return readSpeakLines(cfg).some((r) => r.chat === chatKey
      && typeof r.text === 'string' && r.text.includes(`（${suffix}）`)
      && now - Date.parse(r.ts) < cooldownSec * 1000);
  } catch (e) {
    log('outbound', `WARN suffix cooldown 读 speak.jsonl 失败，本次按冷却命中剥缀: ${e.message}`);
    return true;
  }
}

// 发言记录（v3 §8.2 feedback 迭代基础）：鱼每次成功发言追加一行，供"像人/像AI"标注
// emojiPath：随行的表情绝对路径（记 basename）——控制台表情包页"使用次数/从未使用"的数据源（G2 起累积）
function recordSpeak(cfg, chatKey, text, source, emojiPath, faceName = null) {
  try {
    const dir = join(bridgeDirs(cfg).base, 'logs');
    appendFileSync(join(dir, 'speak.jsonl'), JSON.stringify({
      ts: new Date().toISOString(), chat: chatKey, text: text.slice(0, 500), source,
      ...(emojiPath ? { emoji: basename(emojiPath) } : {}),
      ...(faceName ? { face: faceName } : {}), // 小黄豆单列 face 字段：不进 emoji 字段，避免污染图片条数闸与使用统计
    }) + '\n', 'utf8');
  } catch (e) {
    // 记录失败不阻断发送，但必须留痕——静默吞掉 = 表情统计/同图冷却的数据源无声消失
    //（P2-2a 审计修复：原先空 catch，测试环境目录缺失时冷却直接失效无人知晓）
    log('outbound', `WARN speak.jsonl 记录失败（表情统计/同图冷却数据源缺失）: ${e.message}`);
  }
}

// 模型说沉默就沉默——适配器层硬拦，不依赖提示词（提示词说"不想回就输出 [SILENT]"，模型可能忘）。
// 2026-11-29 审计低危①收紧（旧版吞话实锤："沉默是金啊今天"开头两字命中 → 整条丢弃）：
//   SILENT_MARK —— [标记] 开头整条丢（明确的沉默指令，标记后跟正文也算）；
//   SILENT_BARE —— 整条恰好就是一个裸词（允许首尾空白/大小写）才丢。
// 词后跟别的字（沉默是金 / passing / passive-aggressive）一律放行
const SILENT_MARK = /^\s*\[(?:SILENT|沉默|不说话|pass)\]\s*(?![a-zA-Z])/i;
const SILENT_BARE = /^\s*(?:SILENT|沉默|不说话|pass)\s*$/i;
// 行内 SILENT 标记（2026-11-22 模型把 [SILENT] 当段落间沉默符号写在正文中间——字面漏出站）：
// 只剥方括号标记形态，裸词不动（防误伤"沉默是金"这类正文）；开头的真沉默由 SILENT_MARK 整条丢
const SILENT_INLINE = /\s*\[(?:SILENT|沉默|不说话|pass)\]/gi;

// 出站审计：命中即整条丢弃，不脱敏（脱敏可能漏，漏一次就是不可逆的泄露）。
// 2026-11-29 审计中危①放宽覆盖面（探针实测旧规则对 10 条样本漏掉大半）：
//   盘符大小写不敏感 + 正反斜杠（d:/users/x/y 与 D:\Users\x\y 同样拦）；
//   file:// URI 单列一条；UNC 的正斜杠形态行首/空白后锚定（协议相对 URL 里的 // 不误伤，
//   反斜杠形态不锚定——正文里 \\ 出现的场景本就少）；
//   credential 关键词扩到 authorization/bearer/access token/api token/secret key，值前允许可选引号；
//   Bearer 令牌单独一条（"Bearer eyJ…" 的值前面没有 key: 形态，credential 抓不到）。
// 误伤的代价是她少说一句话，漏的代价是不可逆泄露——往宽里收。
// 2026-12-19 起导出：主人专属联网搜索的查询词发出前过同一套形态规则（wake/search.mjs）。规则带 g 标志，
// 跨模块共用时只能用 match（不受 lastIndex 残留影响），不能 test
export const BLOCK_RULES = [
  // 盘符前不能是字母数字：https:// 的 "s:/" 是字母+冒号+斜杠，没有这条防线她会发的每个链接都被整条丢弃
  { name: 'win-path', re: /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]{3,}/g },
  { name: 'unc-path', re: /\\\\[\w.-]+[\\/][\w$.-]+/g },
  { name: 'unc-path-slash', re: /(?:^|\s)\/\/[\w.-]+\/[\w$.-]+/g },
  { name: 'file-uri', re: /\bfile:\/\/\/?[^\s"'<>|]{3,}/gi },
  // 值部分允许可选的 "bearer " 前缀：authorization: Bearer eyJ… 的真值带空格，裸 \S{8,} 会断在空格上
  { name: 'credential', re: /\b(?:api[\s_-]?key|api[\s_-]?token|access[\s_-]?token|authorization|bearer|secret[\s_-]?key|secret|password|passwd|pass)\s*[:=]\s*["']?(?:bearer\s+)?\S{8,}/gi },
  { name: 'bearer', re: /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: 'api-key', re: /\bsk-[A-Za-z0-9]{16,}\b/g },
];

// ④.6 密钥值第二道闸的数据源（2026-11-29 审计中危①b，代码内置、不进禁词表）：
// 配置里字段名含 token/key/secret 的字符串值（≥12 字符，短的凑不成密钥还会误伤正文）。
// 正则拦"形态"，这道拦"值本身"——正则再怎么改总有没覆盖的形态，值真泄露时兜底。
// 数组值按父键名判定。cfg 常驻内存，每条出站消息遍历一次成本可忽略；不缓存——测试里 cfg 每次新建
export function collectSecretValues(obj, out = [], depth = 0) {
  if (depth > 4 || !obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (!/token|key|secret/i.test(k)) {
      if (v && typeof v === 'object') collectSecretValues(v, out, depth + 1);
      continue;
    }
    if (typeof v === 'string' && v.length >= 12) out.push(v);
    else if (Array.isArray(v)) out.push(...v.filter((x) => typeof x === 'string' && x.length >= 12));
    else if (v && typeof v === 'object') collectSecretValues(v, out, depth + 1);
  }
  return out;
}
// 内网 IP 默认关闭（误伤率高：群里聊"192.168.1.1 连不上"很常见）。要开就 config.audit.blockPrivateIP: true
export const PRIVATE_IP_RE = /\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/;

function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// —— D13 · 计数器落盘（state/counters.json）：重启不清零，限额才兜得住失控 ——
// 写入时机：每次成功发送后（原子写：临时文件 + rename）。损坏时保守处理：按已达上限，宁可不发也不超发
const STATE_DIR = join(ROOT_DIR, 'state');
const COUNTERS_FILE = join(STATE_DIR, 'counters.json');

// —— D7 · 入参归一化（永久保留，不许删）——
// 三种入参形态都要认：patrol 传 {lines,...} 对象，试聊台与测试传 {text} 或纯字符串。不归一的话传错
// 形态会变成 text='' → 鱼彻底沉默（当年为信箱回滚路径而加；那条路径 2026-12-26 已移除，归一化照旧保留）。
// 长文通道（2026-12-30 主人拍板）：主人本人的某条消息里明确出现触发词「详细说说」才开启，
// 字数上限 400。判定看的是"那条含触发词的消息"的 userId——同批里群友喊触发词、或群友喊而主人没说，
// 都不算；ownerQQ 未填（仍是模板尖括号占位）也一律关。prompt 的 longForm 文案与此处上限同步改。
export const LONG_FORM_TRIGGER = '详细说说';
export const LONG_FORM_MAX_CHARS = 400;
export function isLongFormBatch(cfg, batch) {
  const owner = String(cfg?.ownerQQ ?? '').trim();
  if (!owner || /[<>]/.test(owner)) return false;
  if (!Array.isArray(batch)) return false;
  return batch.some((m) => m && String(m.userId ?? '').trim() === owner && String(m.text ?? '').includes(LONG_FORM_TRIGGER));
}
// 超上限时优先回退到最后一个句末标点收束（不掐半句话），且收束结果绝不超 max；句点太靠前才按上限硬截
export function clipLongFormText(text, max = LONG_FORM_MAX_CHARS) {
  const s = String(text ?? '').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const m = head.match(/[\s\S]*[。！？!?…]/);
  if (m && m[0].length >= Math.floor(max * 0.6)) return m[0];
  return head;
}

function normalize(raw) {
  if (typeof raw === 'string') return { text: raw };
  if (raw && Array.isArray(raw?.lines)) {
    return { lines: raw.lines, reply_to: raw?.reply_to, voice: raw?.voice, sticker: raw?.sticker, silent: raw?.silent === true || raw?.silent === 'true' };
  }
  if (raw && typeof raw?.text === 'string') return { text: raw.text };
  return { text: '' }; // 兜底：宁可发空走丢弃逻辑，也不抛
}

// perChat 复合键淘汰（审计专项债）：`${chatKey}|<replyKey>` 每条被回复消息生成一个键，
// 原先只增不清（月级内存单调上涨）。回复窗口实际只有几分钟——超龄复合键不会有人再读。
// 本体键（纯 chatKey）数量有限（白名单群+私聊），不淘汰。导出纯函数供单测。
export function sweepStalePerChat(perChat, now, maxAgeMs = 30 * 60_000) {
  let removed = 0;
  for (const [k, v] of perChat) {
    if (k.includes('|') && (v?.ts ?? 0) < now - maxAgeMs) { perChat.delete(k); removed += 1; }
  }
  return removed;
}

export function createOutbound(cfg, onebot, inboundState) {
  const perChat = new Map(); // chatKey -> { repliesToLastInbound, proactive: number[], ts }
  const rollWindow = new Map(); // chatKey -> ts[]，同群 5 分钟滚动窗口（防多轮触发叠加刷屏）
  const lastDeferLog = new Map(); // chatKey -> ts，defer 日志节流（轮询 1s 一次，不能每条都打）
  const windowMs = cfg.limits?.maxWindow5MinMs ?? 300_000;
  let dailyCount = 0;
  let daily = dayKey();
  // 复合键定期淘汰（10 分钟一轮；unref 不挡进程退出，测试多实例无碍）
  setInterval(() => { sweepStalePerChat(perChat, Date.now()); }, 10 * 60_000).unref?.();

  // 启动读回计数器（D13）：跨天清零；损坏按已达上限（保守）
  let countersCorrupted = false;
  try {
    const o = JSON.parse(readFileSync(COUNTERS_FILE, 'utf8'));
    if (o.day === dayKey()) {
      dailyCount = o.dailyCount | 0;
      for (const [k, arr] of Object.entries(o.roll ?? {})) {
        const f = (Array.isArray(arr) ? arr : []).filter((t) => Date.now() - t < windowMs);
        if (f.length) rollWindow.set(k, f);
      }
      log('outbound', `counters restored: daily=${dailyCount} roll=${rollWindow.size}群`);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      countersCorrupted = true;
      log('outbound', `WARN counters.json 损坏（${e.message}）——保守处理：今日按已达上限，宁可不发也不超发`);
      dailyCount = cfg.limits.maxDailyTotal;
    }
  }

  function saveCounters() {
    try {
      mkdirSync(STATE_DIR, { recursive: true });
      const roll = {};
      for (const [k, arr] of rollWindow) {
        const f = arr.filter((t) => Date.now() - t < windowMs);
        if (f.length) roll[k] = f;
      }
      const tmp = COUNTERS_FILE + '.tmp';
      writeFileSync(tmp, JSON.stringify({ day: dayKey(), dailyCount, roll }), 'utf8');
      renameSync(tmp, COUNTERS_FILE);
    } catch (e) {
      log('outbound', `counters save failed: ${e.message}`);
    }
  }

  // 核心：一条待发送内容的完整出站处理。meta = { chatType, chatId, userId, source, inboxFile?, rewriteable? }
  // 返回 { action: 'sent'|'dropped'|'error'|'defer'|'intercepted', reason?, truncated?, inboxFile?, hint? }
  // intercepted（2026-11-28 打回重写）：meta.rewriteable=true 且命中"可重写"的拦截（缀冷却/缀-only/OS 首段）
  // 时不降级发送，改把 { originalText, strippedText, ... } 交给投递层去让模型重写（lib/deliver.mjs）。
  // 默认不带 rewriteable——拦截一律走机械降级，行为与打回重写上线前逐字一致
  async function processMessage(raw, meta) {
    const batch = normalize(raw);
    const isNew = Array.isArray(batch.lines);
    // D3：inboxFile 只认调用方传进来的 meta（patrol 拿它当"每消息回复数"的计数键），不认模型输出——
    // 当年是防模型自己决定删哪个信箱文件；信箱已移除，这道防线留着无妨
    const inboxFile = typeof meta.inboxFile === 'string' ? meta.inboxFile : null;
    const chatType = meta.chatType === 'group' ? 'group' : 'private';
    const chatId = meta.chatId != null ? String(meta.chatId) : null;
    const userId = meta.userId != null ? String(meta.userId) : null;
    const source = meta.source ?? 'http';
    const rewriteable = meta.rewriteable === true;
    const longForm = meta.longForm === true; // 仅代码侧经 isLongFormBatch 置位（adapter outMeta），模型无法伪造
    let pendingIntercept = null; // 缀类拦截的打回信息：等原文过完 ②~④.5 安全闸再交出（见 ①.7 与交出点）

    const drop = (reason, extra = '') => {
      log('outbound', `dropped (${reason}) ${extra} [${source}]`);
      return { action: 'dropped', reason };
    };

    // ⓪ silent 最高优先：模型明确说闭嘴就一个字都不发（有 lines 也忽略）
    if (batch.silent === true) return drop('silent');

    // ① 表情与文本提取
    // 老格式：text 里 [表情: xxx] 标记剥除（在 empty 检查前：纯表情无文字也合法）
    // 新格式：sticker 字段为表情通道（同三重校验）；行内的表情标记一律剥掉防字面外漏
    let joinedRaw;
    let textLines;
    let truncated = 0;
    let inlineEmoji = null; // 行内标记兜底提取的结果（isNew 分支赋值；sticker 字段显式给出时仍优先）
    let facePick = null, faceIgnored = 0; // QQ 小黄豆（face 段）：独立于图片表情包 emojiPath 的第二条轻表情通道
    if (isNew) {
      // 先剥小黄豆标记并记下首个合法小黄豆（图片标记留在各行里按原逻辑提取）
      const faceLines = batch.lines.map((s) => {
        const f = extractFaceMark(String(s ?? ''));
        if (!facePick && f.pick) facePick = f.pick;
        faceIgnored += f.ignored;
        return f.text;
      });
      // 行内标记兜底提取（2026-11-28）：模型把表情写在 lines 里（而非 sticker 字段）是常态——
      // 此前新格式只认 sticker 字段，行内 [表情: xxx]/[xxx.ext]/（xxx.ext）一律只剥不转图，图静默丢失
      // （11-28 实战：全角括号三连漏字面）。先提取后剥除；sticker 字段显式给出时仍优先（含非法降级语义）
      for (const t of faceLines) {
        for (const m of [...t.matchAll(EMOJI_MARK), ...t.matchAll(EMOJI_SHORT), ...t.matchAll(EMOJI_SHORT_FULL)]) {
          const p = resolveEmojiFile(cfg, m[1].trim());
          if (p && !inlineEmoji) inlineEmoji = p;
        }
      }
      const wanted = faceLines.filter((s) => s.trim()).map((s) => stripEmojiMarks(s, cfg)).filter(Boolean);
      if (wanted.length > 5) {
        truncated += wanted.length - 5;
        log('outbound', `WARN outbound lines-overflow n=${wanted.length} kept=5 [${source}]`);
      }
      const kept = wanted.slice(0, 5).map((s) => {
        if (s.length > 60) { truncated += 1; return s.slice(0, 60); } // 单条超 60 字截断，计入 truncated
        return s;
      });
      textLines = kept;
      joinedRaw = kept.join('\n');
    } else {
      const fx = extractFaceMark(String(batch.text ?? ''));
      facePick = fx.pick; faceIgnored = fx.ignored;
      joinedRaw = fx.text;
    }
    const emoji0 = isNew
      ? { text: joinedRaw, emojiPath: batch.sticker != null ? resolveEmojiFile(cfg, batch.sticker) : inlineEmoji }
      : (() => {
          const stripped = stripEmojiMarks(joinedRaw, cfg);
          let emojiPath = null;
          for (const m of [...joinedRaw.matchAll(EMOJI_MARK), ...joinedRaw.matchAll(EMOJI_SHORT), ...joinedRaw.matchAll(EMOJI_SHORT_FULL)]) {
            const p = resolveEmojiFile(cfg, m[1].trim());
            if (p && !emojiPath) emojiPath = p;
          }
          return { text: stripped, emojiPath };
        })();
    let text = emoji0.text;
    let emojiPath = emoji0.emojiPath;
    if (faceIgnored > 0) log('outbound', `face mark ignored n=${faceIgnored}（未知小黄豆名字或超过 1 个上限的多余小黄豆已剥标记） [${source}]`);
    // 新格式 sticker 校验失败的降级日志（字段非法/文件不在库内 → 纯文本发）
    if (isNew && batch.sticker != null && !emojiPath) {
      log('outbound', `WARN outbound sticker 非法已忽略: ${String(batch.sticker).slice(0, 40)} [${source}]`);
    }

    const chatKey = chatType === 'group' ? `g:${chatId}` : `p:${userId}`;

    // ①.5 表情硬闸判定（G9b）：闸开且该 chatKey 最近 window 条已带 ≥ max 次表情 → 本次降级纯文本
    const gate = emojiGateState();
    if (emojiPath && gate.enabled) {
      const recent = recentEmojiCount(cfg, chatKey, gate.window);
      if (recent >= gate.max) {
        log('outbound', `emoji gated: ${chatKey} 最近 ${gate.window} 条已带 ${recent} 次表情（上限 ${gate.max}）——本次降级纯文本`);
        emojiPath = null;
      }
    }

    // ①.6 同图冷却（P2）：同 chatKey 同 basename 在 cooldownSec 窗内已发过 → 本次降级纯文本。
    // 显式 cooldownSec=0 关闭；与条数闸独立——刷屏闸管"量"，冷却管"重复"。
    // enabled=false = 总开关关闭，两个闸（含冷却）全关（P1-1 审计修复：原先只关条数闸，
    // 冷却仍以默认 600s 生效——控制台"关闭硬闸"的意图是表情自由）
    if (emojiPath && gate.enabled && gate.cooldownSec > 0 && sameStickerRecentlyUsed(cfg, chatKey, basename(emojiPath), gate.cooldownSec)) {
      log('outbound', `emoji cooldown: ${chatKey} "${basename(emojiPath).slice(0, 40)}" ${gate.cooldownSec}s 内已用过——本次降级纯文本`);
      emojiPath = null;
    }

    // ①.7 同缀冷却（2026-11-28）：同一动作缀同群 300s 内不重复——重复时剥缀保正文（缀是装饰，
    // 剥掉正文语义无损）。config suffixGate {enabled, cooldownSec}；显式 0 = 关闭。
    // 双路剥除：isNew 发送走 textLines（行数组）、老格式走 text——只剥一处会漏（SF2 实测）
    const sGate = suffixGateState();
    const suffixHits = []; // 本条命中冷却的缀（打回模式随 intercepted 上报）
    const beforeSuffix = text;
    if (sGate.enabled && sGate.cooldownSec > 0) {
      const stripRow = (row) => {
        for (const m of [...row.matchAll(ACTION_SUFFIX)]) {
          if (sameSuffixRecentlyUsed(cfg, chatKey, m[1], sGate.cooldownSec)) {
            suffixHits.push(m[1]);
            log('outbound', `suffix cooldown: ${chatKey} "（${m[1]}）" ${sGate.cooldownSec}s 内已用过——${rewriteable ? '打回重写' : '剥缀保正文'}`);
            row = row.replace(m[0], '');
          }
        }
        return row;
      };
      if (isNew) { textLines = textLines.map(stripRow); text = textLines.join('\n'); }
      else text = stripRow(text);
    }
    if (rewriteable && suffixHits.length) {
      // 打回模式：不剥不发。原文（含冷却中的缀）继续往下过 ②~④.5 安全闸，全过才在交出点返回
      // intercepted——敏感草稿（审计/禁词/QQ 泄露命中）永远不打回、不进重写 prompt。
      // strippedText = 机械剥缀版（投递层重写失败时的兜底；整条只有缀时为空串）
      pendingIntercept = {
        action: 'intercepted',
        reason: text.trim() ? 'suffix-cooldown' : 'suffix-empty',
        hint: { originalText: beforeSuffix, strippedText: text, suffixes: [...suffixHits] },
      };
      text = beforeSuffix;
    }

    if (!text.trim() && !emojiPath && !facePick) return drop('empty');

    // ② [SILENT] 过滤（对整段——模型可能两种格式都写）
    if (SILENT_MARK.test(text) || SILENT_BARE.test(text)) return drop('silent');
    // ②.5 行内 [SILENT] 标记剥除：混合输出（说完话补个标记）里标记已是噪音，剥掉照发
    text = text.replace(SILENT_INLINE, '').trim();

    // ③ 禁词（默认空表；config.bannedWords 配置，命中丢弃 + 审计）
    const banned = Array.isArray(cfg.bannedWords) ? cfg.bannedWords : [];
    const hitWord = banned.find((w) => w && text.includes(w));
    if (hitWord) {
      auditAlert('banned-word', hitWord.slice(0, 40), text, chatKey);
      return drop('banned-word');
    }

    // ④ 出站审计（D1 双扫+无缝拼接，顺序不可换）：先整段，再无缝拼接（抓跨行拆密钥：
    //    lines:["sk-","abc…"] 拼起来才是完整密钥，带换行的整段抓不到），最后逐行。
    //    带 g 标志的正则必须用 match（不受 lastIndex 残留影响）。任一形态命中 → 整条不发。
    const joined = text;
    const auditTargets = [joined, joined.replace(/\n/g, ''), ...text.split(/\r?\n/).filter(Boolean)];
    for (const s of auditTargets) {
      for (const rule of BLOCK_RULES) {
        const m = s.match(rule.re);
        if (m) {
          auditAlert('leak', rule.name, s, chatKey);
          return drop('audit-' + rule.name);
        }
      }
    }
    // ④.5 QQ 号泄露拦截（2026-11-21 实际事故：她把主人 QQ 明文发进群）：
    // 配置里所有 QQ 数字（selfId/ownerQQ/白名单群与私聊）出现在出站文本 → 整条丢弃。
    // 数字来自配置自身（非硬编码），QQ 号是主人隐私——按纪律宁可不说也不漏。
    const qqDigits = [...new Set([
      String(cfg.onebot?.selfId ?? ''),
      String(cfg.ownerQQ ?? ''),
      ...(Array.isArray(cfg.allow?.groups) ? cfg.allow.groups.map(String) : []),
      ...(Array.isArray(cfg.allow?.private) ? cfg.allow.private.map(String) : []),
    ].filter((q) => /^\d{5,12}$/.test(q)))];
    const qqHit = qqDigits.find((q) => text.includes(q) || joined.includes(q));
    if (qqHit) {
      auditAlert('qq-leak', 'QQ号 ' + qqHit.slice(0, 3) + '****', text, chatKey);
      return drop('qq-leak');
    }
    // ④.6 密钥值第二道闸（2026-11-29 审计中危①b）：配置里的密钥值原样（含大小写变体）出现在
    // 出站文本 → 整条丢弃。值只进内存比较，不落日志不进审计原文（auditAlert 只记规则名+指纹）
    for (const s of collectSecretValues(cfg)) {
      if (text.toLowerCase().includes(s.toLowerCase())) {
        auditAlert('leak', 'config-secret', text, chatKey);
        return drop('audit-config-secret');
      }
    }
    if (cfg.audit?.blockPrivateIP && PRIVATE_IP_RE.test(joined)) {
      auditAlert('leak', 'private-ip', joined, chatKey);
      return drop('audit-private-ip');
    }

    // 打回交出点（2026-11-28）：缀类拦截且原文已过 ②~④.5 全部安全闸——到这里说明草稿不敏感，
    // 交给投递层重写。不发送、不占额度（⑤.5 预占在后面）
    if (pendingIntercept) return pendingIntercept;

    // ⑤ 限额（D13：计数器已落盘，重启不清零）：daily 兜底 / 单条消息回复数 / 每群主动消息频率 / 滚动窗口
    if (daily !== dayKey()) { daily = dayKey(); dailyCount = 0; saveCounters(); }
    if (dailyCount >= cfg.limits.maxDailyTotal) return drop('limit-daily', `count=${dailyCount}`);

    const st = perChat.get(chatKey) ?? { repliesToLastInbound: 0, proactive: [] };
    const inbound = inboundState.get(chatKey);
    // 回复归属：出站带 inboxFile → 按入站文件计数（每条消息回复数天然 1:1）；
    // 无 inboxFile（主动消息）→ 退回时间窗近似（入站 2 分钟内算回复）
    const replyKey = inboxFile;
    const isReply = replyKey != null || Boolean(inbound && Date.now() - inbound.lastInboundAt < 120_000);
    const countKey = replyKey != null ? `${chatKey}|${replyKey}` : chatKey;
    if (isReply) {
      const used = replyKey != null ? 0 : st.repliesToLastInbound;
      const cnt = (perChat.get(countKey)?.repliesToLastInbound ?? used);
      if (cnt >= cfg.limits.maxRepliesPerMessage) {
        return drop('limit-replies-per-message', `key=${countKey} count=${cnt}`);
      }
    } else {
      const now = Date.now();
      st.proactive = st.proactive.filter((t) => now - t < 60_000);
      if (st.proactive.length >= cfg.limits.maxProactivePerGroupPerMinute) {
        return drop('limit-proactive', `chat=${chatKey}`);
      }
    }

    // 滚动窗口（第四类）：同群 5 分钟出站总量封顶。超限返回 defer——本层不排队不重发，由投递层
    // （lib/deliver.mjs scheduleDeferRetry）按延迟表重投，窗口滑走即发出、耗尽才丢弃。
    // 2026-11-28 前：outbox 轮询时代靠文件保留下轮重发兜住；切除 outbox 后无人消费 defer = 静默丢失
    const windowMin = windowMs / 60_000;
    const maxPerWindow = cfg.limits?.maxRepliesPerGroupPer5Min;
    const rl = (rollWindow.get(chatKey) ?? []).filter((t) => Date.now() - t < windowMs);
    rollWindow.set(chatKey, rl);
    if (chatType === 'group' && maxPerWindow != null && rl.length >= maxPerWindow) {
      const last = lastDeferLog.get(chatKey) ?? 0;
      if (Date.now() - last > 30_000) {
        log('outbound', `defer (limit-window-${windowMin}min) chat=${chatKey} 窗内已发 ${rl.length}/${maxPerWindow}（投递层延迟重试）`);
        lastDeferLog.set(chatKey, Date.now());
      }
      return { action: 'defer', reason: 'limit-window' };
    }

    // ⑥ 发送（经 NapCat HTTP）。
    // 行来源解耦（D2）：新格式以 lines 为准（5 条硬上限，不受 maxTotalChars/maxSegments 约束）；
    // 老格式维持原逻辑（maxSegments 分段 + maxTotalChars 总字数闸门，宁说一半不刷屏）
    let segments;
    if (longForm) {
      // 长文模式：跳过 maxSegments（默认 4 / 忙时 2）与 maxTotalChars（默认 150）短句截断，保留多行排版，
      // 合并成单条多行 QQ 气泡发出（无段间打字延迟、不刷屏）；总字数收束在 LONG_FORM_MAX_CHARS（400）内。
      // 上方禁词、QQ 号/密钥/敏感出站审计已对完整 text 跑过，一道不绕；小黄豆 face 与梗图段照常挂末尾。
      const cleaned = stripOsHead(text, chatKey);
      const clipped = clipLongFormText(cleaned, LONG_FORM_MAX_CHARS);
      segments = [clipped || text.trim().slice(0, LONG_FORM_MAX_CHARS)];
      if (clipped && clipped.length < text.trim().length) {
        truncated += 1;
        log('outbound', `long-form clip → ${chatKey}（${text.trim().length}→${clipped.length} 字，句末收束、单条气泡发出）`);
      } else {
        log('outbound', `long-form → ${chatKey}（${segments[0].length} 字合并单条气泡，跳过短句分段/字数闸）`);
      }
    } else if (isNew) {
      segments = textLines; // 纯表情轮走下方 !segments.length && emojiSeg 分支，无需在此重置
    } else {
      const maxSegs = isBusy(chatKey, cfg)
        ? (cfg.limits?.busyMaxSegments ?? 2)
        : (cfg.limits?.maxSegments ?? 4);
      const rawAll = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const raw = rawAll.slice(0, maxSegs);
      // 超段数截断以前不打日志、不计数（只有超字数才写日志）——2026-12-24 改稿把 3 行拆成 5 行、第 5 行被静默丢掉时没留下线索
      if (rawAll.length > maxSegs) {
        log('outbound', `truncated-segments → ${chatKey}（原 ${rawAll.length} 段超 maxSegments=${maxSegs}，只发前 ${maxSegs} 段，末段 ${rawAll[rawAll.length - 1]?.slice(0, 20)} 未发）`);
        truncated += rawAll.length - raw.length;
      }
      // OS 首段剥除：首段是"被 @ 了/得回"这类内心 OS 时去掉（正文在后续段）。
      // （注：只有老格式过这道；新格式 lines 取 textLines 直发——旧注释写"同样过"与代码不符，挂账待清）
      const rawJoined = raw.join('\n');
      const cleaned = stripOsHead(rawJoined, chatKey);
      if (cleaned !== rawJoined) {
        // 打回模式：内心 OS 混进首段 → 交出重写。原文此时已过 ②~⑤ 全部闸（含限额窗口）；
        // intercepted 不发送、⑤.5 预占在其后——额度未占。窗口满时到不了这里（上面已先返回 defer）
        if (rewriteable) {
          log('outbound', `os-head intercepted → ${chatKey}（打回重写）`);
          return { action: 'intercepted', reason: 'os-head', hint: { originalText: text, strippedText: cleaned } };
        }
        const kept = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, maxSegs);
        if (kept.length) { raw.length = 0; raw.push(...kept); }
      }
      // 总字数闸门：累计超限截断（至少保留 1 段），宁说一半不刷屏
      const maxChars = cfg.limits?.maxTotalChars ?? 150;
      let acc = 0;
      segments = [];
      for (const l of raw) {
        segments.push(l);
        acc += l.length;
        if (acc >= maxChars) break;
      }
      if (segments.length && segments[segments.length - 1] !== raw[raw.length - 1]) {
        log('outbound', `truncated → ${chatKey}（${raw.length} 段 ${text.length} 字超 maxTotalChars=${maxChars}，保留 ${segments.length} 段）`);
        truncated += raw.length - segments.length;
      }
      if (!segments.length && text.trim()) segments = [text.trim().slice(0, maxChars)];
    }
    const emojiSeg = emojiPath ? { type: 'image', data: { file: 'file:///' + emojiPath.replace(/\\/g, '/') } } : null;
    const faceSeg = facePick ? { type: 'face', data: { id: facePick.id } } : null;
    // 小黄豆顶替句号（2026-12-30 主人拍板）：末段挂了原生小黄豆时剥掉句末的「。」（「话。」→「话😏」），更像群友随手表情收尾；
    // 问号/感叹号等语气标点保留，不带小黄豆的回复一字不动。剥完若空串则去掉该文本段（走纯表情发送分支）
    if (faceSeg && segments.length) {
      const li = segments.length - 1;
      const next = segments[li].replace(/。\s*$/, '');
      if (next.trim()) segments[li] = next; else segments.splice(li, 1);
    }
    // 引用目标（S1.2）：新格式 reply_to 优先（D15 校验：纯数字 15~20 位，非法则 WARN 忽略），回落文件名正则（老行为）
    let replyToId = null;
    const replyCandidate = isNew && batch.reply_to != null ? String(batch.reply_to) : String(meta.replyToMessageId ?? '');
    if (isNew && batch.reply_to != null && !/^\d{15,20}$/.test(replyCandidate)) {
      log('outbound', `WARN outbound reply_to 非法已忽略: ${replyCandidate.slice(0, 20)} [${source}]`);
      replyToId = /^\d+$/.test(String(meta.replyToMessageId ?? '')) ? Number(meta.replyToMessageId) : null;
    } else {
      replyToId = /^\d+$/.test(replyCandidate) ? Number(replyCandidate) : null;
    }
    if (isNew && batch.voice != null) {
      // voice：本阶段只占位（只接受纯数字语音 id，其余 WARN 忽略——文本请走 lines）
      if (!/^\d{1,20}$/.test(String(batch.voice))) log('outbound', `WARN outbound voice 非法已忽略: ${String(batch.voice).slice(0, 20)} [${source}]`);
      else log('outbound', `voice ignored (not implemented) [${source}]`);
    }

    // 干跑（控制台测试发送预检）：⓪-⑤ 四道闸 + ⑥ 分段全部走完后原路返回——
    // 不发送、不扣任何额度（计数器变更全在真发成功之后，⓪-⑤ 只读），预检结论与真发一致
    if (meta.dryRun === true) {
      log('outbound', `dry-run → ${chatKey} segments=${segments.length || (emojiSeg || faceSeg ? 1 : 0)}${emojiPath ? ' +emoji' : ''}${facePick ? ' +face' : ''} [${source}]`);
      return {
        action: 'dry-run',
        segments: segments.length || (emojiSeg || faceSeg ? 1 : 0),
        emoji: emojiPath ? true : null,
        face: facePick ? facePick.name : null,
        replyTo: replyToId,
        truncated,
      };
    }

    // ⑤.5 限额预占（C1）：计数点从"发送成功后"提前到"检查通过后（dry-run 已 return 不占）"。
    // 本点与限额检查之间无 await（同一同步段，JS 单线程天然原子）——原先检查与计数隔着
    // 1.5~8s 拟真打字延迟 + 网络往返，两个并发 processMessage 都能通过检查再各自发送（TOCTOU 超发）。
    // 预占后发送失败也占额度：宁少发不多发（fail-closed，与计数器损坏按上限同哲学）。
    dailyCount += 1;
    saveCounters();
    if (chatType === 'group') { rl.push(Date.now()); rollWindow.set(chatKey, rl); }
    if (replyKey != null) {
      const ck = perChat.get(countKey) ?? { repliesToLastInbound: 0, proactive: [] };
      ck.repliesToLastInbound += 1;
      ck.ts = Date.now(); // 复合键淘汰依据（sweepStalePerChat）
      perChat.set(countKey, ck);
    } else if (isReply) {
      st.repliesToLastInbound += 1;
      perChat.set(chatKey, st);
    } else {
      st.proactive.push(Date.now());
      perChat.set(chatKey, st);
    }

    // 发送分支（D5 收敛）：群/私聊 + 纯数字 ID 归一（OneBot 要 Number）——原先纯表情/文字循环两处四份同构
    const sendMsg = (message) => chatType === 'group'
      ? onebot.action('send_group_msg', { group_id: /^\d+$/.test(chatId) ? Number(chatId) : chatId, message })
      : onebot.action('send_private_msg', { user_id: /^\d+$/.test(userId) ? Number(userId) : userId, message });

    try {
      // 纯表情（无文字）：只发一条 image 消息；否则文字段逐条发，首段挂引用、末段拼表情（图文同条）
      let r = null;
      let sent = 0;
      let lastErr = null;
      if (!segments.length && (emojiSeg || faceSeg)) {
        const message = [];
        if (faceSeg) message.push(faceSeg);
        if (emojiSeg) message.push(emojiSeg);
        if (replyToId != null) message.unshift({ type: 'reply', data: { id: replyToId } });
        r = await sendMsg(message);
        if (r && r.status === 'ok') sent = 1; else lastErr = r;
      } else {
        for (let i = 0; i < segments.length; i++) {
          // 拟真打字：段间延迟按上一行字数 × 速度算（长句慢短句快，12% 手快）——
          // 下限 1500ms 同旧算法（防洪节奏不变）；typingSecPerChar=0 可热切回旧随机
          if (i > 0) await sleep(typingDelayMs(segments[i - 1], typingSecPerChar()));
          const message = [{ type: 'text', data: { text: segments[i] } }];
          if (i === segments.length - 1) { if (faceSeg) message.push(faceSeg); if (emojiSeg) message.push(emojiSeg); }
          if (i === 0 && replyToId != null) message.unshift({ type: 'reply', data: { id: replyToId } }); // 引用只挂首条
          r = await sendMsg(message);
          if (!r || r.status !== 'ok') { lastErr = r; break; }
          sent += 1;
        }
      }
      // D4b · 部分成功即成功：发出去至少一段就不重试（宁可少发一段，不为补一句把整段刷两遍）。
      // 一段都没发出去才算 error——此时重试是安全的（没有重复）。
      // 限额计数已在 ⑤.5 预占（C1），此处不再动计数器。
      if (sent > 0) {
        const partial = sent < (segments.length || 1) ? `${sent}/${segments.length || 1}` : null;
        if (partial) log('outbound', `WARN outbound partial ${partial} chat=${chatKey} err=${JSON.stringify(lastErr).slice(0, 120)} [${source}]`);
        // 留痕与实发对齐（2026-12-30）：记实际发出的前 sent 个文本段（含句号被小黄豆顶替、分段/字数截断后的真实文本），
        // 不再记处理中途的 text 变量——避免 speak.jsonl 里留着群里根本没发出去的句号或尾部段
        const sentText = segments.length ? segments.slice(0, sent).join('\n') : text;
        recordSpeak(cfg, chatKey, sentText, source, emojiPath, facePick ? facePick.name : null);
        log('outbound', `sent → ${chatKey} (${isReply ? 'reply' : 'proactive'} daily=${dailyCount} lines=${sent}${partial ? ` partial=${partial}` : ''}${truncated ? ` truncated=${truncated}` : ''}${emojiPath ? ' +emoji' : ''}${facePick ? ` +face:${facePick.name}` : ''}) [${source}]`);
        return { action: 'sent', truncated, inboxFile };
      }
      log('outbound', `onebot send failed: ${JSON.stringify(lastErr).slice(0, 200)} [${source}]`);
      return { action: 'error', reason: 'onebot-send-failed', inboxFile };
    } catch (e) {
      log('outbound', `send error (${chatKey}): ${e.message} [${source}]`);
      return { action: 'error', reason: 'send-error', inboxFile };
    }
  }

  // 控制台 /stats 用（只读快照，无副作用）：今日已说条数 / 上限 / 各群滚动窗口余量
  function stats() {
    const roll = {};
    for (const [k, arr] of rollWindow) {
      const f = arr.filter((t) => Date.now() - t < windowMs);
      if (f.length) roll[k] = f.length;
    }
    return { dailyCount, maxDailyTotal: cfg.limits.maxDailyTotal, roll };
  }

  return { processMessage, stats };
}
