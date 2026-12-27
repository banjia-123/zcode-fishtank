// 工具集：日志、审计、OneBot 消息文本化、属性转义、配置加载
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACE_NAMES } from './qface-names.mjs';

// fish-adapter/ 自身。测试经环境变量 FISH_ADAPTER_ROOT 指到一次性临时目录（见 test-setup.mjs）；生产进程不设该变量
export const ROOT_DIR = process.env.FISH_ADAPTER_ROOT
  ? resolve(process.env.FISH_ADAPTER_ROOT)
  : dirname(dirname(fileURLToPath(import.meta.url)));
const LOG_DIR = join(ROOT_DIR, 'logs');
try { mkdirSync(LOG_DIR, { recursive: true }); } catch { /* 已存在 */ }

export function log(tag, ...parts) {
  const line = `[${new Date().toISOString()}] [${tag}] ${parts.join(' ')}`;
  console.log(line);
  try { appendFileSync(join(LOG_DIR, 'adapter.log'), line + '\n'); } catch { /* 日志失败不阻断业务 */ }
}

// 按内容缓存的小文件读取（2026-11-28）：每次都读文件，内容字符串没变才复用上次的解析结果。
// 不看时间戳。此前两版用 mtime 做键都出过事：毫秒版在同毫秒两次写入时撞车；"纳秒版"读的
// st.mtimeNs 在 statSync 不带 { bigint: true } 时是 undefined——"修改时间变了吗"实际在比
// undefined !== undefined，刷新条件静默退化成"只剩大小"，等长改写（如候选→转正）永不刷新。
// 这些文件都只有几 KB，每轮读一遍的成本可以忽略；时间戳假设带来的坑不能忽略。
// build 抛错时缓存不更新、错误原样抛出；文件读不了同样原样抛出——降级语义归调用方
const contentCache = new Map(); // 文件路径 -> { raw, value }
export function readCached(file, build) {
  const raw = readFileSync(file, 'utf8');
  let c = contentCache.get(file);
  if (!c || c.raw !== raw) { c = { raw, value: build(raw) }; contentCache.set(file, c); }
  return c.value;
}

// 热读 JSON 文件：同一文件的多个读取方共享一次读/解析（D5 收敛原先 emojiGateState /
// typingSecPerChar / selfCheckModel 三处各自为政的同构样板）。缓存见 readCached——按内容，不看时间戳。
// 读/解析失败原样抛出，降级语义归调用方
export function hotJson(file, pick = (d) => d) {
  return pick(readCached(file, (raw) => JSON.parse(raw)));
}

// 审计告警（D12 脱敏版）：出站敏感信息命中、禁词命中。
// ⚠️ 任何情况下不写命中原文——审计日志自己不能成为泄露落点。只记 规则名 + 长度 + 6 位指纹，
// 复核时拿 fp 去日志/信箱存档里对账那一条消息。
export function auditAlert(kind, rule, raw, chatKey = '') {
  const len = typeof raw === 'string' ? raw.length : 0;
  const fp = createHash('sha1').update(String(raw)).digest('hex').slice(0, 6);
  const line = `[${new Date().toISOString()}] [${kind}] rule=${rule} len=${len} fp=${fp} chat=${chatKey}`;
  console.error('[AUDIT] ' + line);
  try { appendFileSync(join(LOG_DIR, 'audit.log'), line + '\n'); } catch { /* 日志失败不阻断 */ }
}

// QQ 小黄豆 face 段 → [小黄豆:名字]（2026-12-27 晚由 [表情:名字] 改为独立前缀：与出站私藏图片标记
// [表情: 文件名.png] 彻底分开，模型不会把别人的小黄豆照抄成 [表情:笑哭] 而被图片提取器当图名剥掉）。
// 保留「小黄豆」标签前缀也便于质量闸标记剥离识别；查不到名字时回退 [小黄豆]（非空占位语义不变）。
function faceLabel(data) {
  const id = String(data?.id ?? '');
  const raw = FACE_NAMES[id] ?? (typeof data?.name === 'string' ? data.name.trim() : '');
  const name = String(raw ?? '').replace(/[\[\]\r\n]/g, '').trim().slice(0, 12);
  return name ? `[小黄豆:${name}]` : '[小黄豆]';
}

// OneBot v11 message → 纯文本（段数组为主，兼容 CQ 码字符串格式）
export function plainText(event) {
  const msg = event?.message;
  if (typeof msg === 'string') {
    return msg
      .replace(/\[CQ:face,([^\]]*)\]/g, (_all, attrs) => {
        const id = /(?:^|,)id=(\d+)/.exec(attrs)?.[1];
        return faceLabel(id != null ? { id } : {});
      })
      .replace(/\[CQ:[^\]]*\]/g, '').trim();
  }
  if (!Array.isArray(msg)) return '';
  const out = [];
  for (const seg of msg) {
    if (seg.type === 'text') out.push(seg.data?.text ?? '');
    else if (seg.type === 'at') out.push(`@${seg.data?.qq ?? ''}`);
    else if (seg.type === 'face') out.push(faceLabel(seg.data));
    else if (seg.type === 'image') out.push('[图片]');
    else if (seg.type === 'reply') { /* 引用单独走 parseReply */ }
    else out.push(`[${seg.type}]`);
  }
  return out.join('').trim();
}

// 收集 OneBot 消息里的图片段 url（只取 http/https；QQ 多媒体链接有效期短，须即时下载）
// 与 plainText() 的 [图片] 占位符按段序对应（plainText 对无 url 的 image 段也输出占位——
// 占位数 ≥ url 数，下载侧按序对齐，多出的占位自然落到"下载失败"降级）
export function collectImages(event) {
  const msg = event?.message;
  if (!Array.isArray(msg)) return [];
  const out = [];
  for (const seg of msg) {
    if (seg.type === 'image') {
      const url = seg.data?.url;
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) out.push(url);
    }
  }
  return out;
}

// 从图片 url 猜扩展名（QQ 多媒体 url 一般无扩展名，默认 .jpg）
export function guessImageExt(url) {
  const m = /\.(jpe?g|png|gif|webp|bmp)(?:\?|#|$)/i.exec(url ?? '');
  const ext = m ? m[1].toLowerCase() : 'jpg';
  return '.' + (ext === 'jpeg' ? 'jpg' : ext);
}

// —— 视频/链接分享卡片（鱼看卡片 v1）：json 小程序卡片 → 标题/简介/链接/封面 ——
// QQ 里各 App 分享（B 站/抖音/微博/网易云等）都是 json 卡片，字段名各家不同：
// 容错遍历提取（不硬编码单一站点），标题/简介截断防超长；卡片内容按不可信数据处理
const CARD_IMG_HINT = /(hdslb|gtimg|qpic|douyinpic|byteimg|ks-cdn|126\.net|xhscdn|alicdn|img\.bilibili)/i;
const CARD_KEY_TITLE = /^(title|preview)$/i;
const CARD_KEY_DESC = /^(desc|subtitle|summary)$/i;

function pickCardFields(obj, depth, out) {
  if (depth > 6 || !obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (/^https?:\/\//i.test(v)) {
        out.urls.push(v);
        if (/\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.test(v) || CARD_IMG_HINT.test(v)) out.covers.push(v);
      } else if (v.trim()) {
        if (CARD_KEY_TITLE.test(k)) out.titles.push(v.trim());
        else if (CARD_KEY_DESC.test(k)) out.descs.push(v.trim());
      }
    } else if (v && typeof v === 'object') {
      pickCardFields(v, depth + 1, out);
    }
  }
}

// 每个 json 段产出一条 {title, desc, url, cover}；提取不到任何字段则 null（降级占位用）
export function extractAppCards(event) {
  const msg = event?.message;
  if (!Array.isArray(msg)) return [];
  const out = [];
  for (const seg of msg) {
    if (seg.type !== 'json') continue;
    let card = null;
    try { card = JSON.parse(seg.data?.data ?? '{}'); } catch { /* 坏 json */ }
    const fields = { titles: [], descs: [], urls: [], covers: [] };
    if (card && typeof card === 'object') pickCardFields(card, 0, fields);
    const title = (fields.titles[0] ?? fields.descs[0] ?? '').slice(0, 120);
    const desc = (fields.descs.find((d) => d !== fields.titles[0]) ?? '').slice(0, 200);
    const url = fields.urls.find((u) => /b23\.tv|bilibili/i.test(u)) ?? fields.urls[0] ?? null;
    const cover = fields.covers[0] ?? null;
    if (title || desc || url || cover) out.push({ title, desc, url, cover });
    else { log('inbound', `card unparsed, raw=${String(seg.data?.data ?? '').slice(0, 400)}`); out.push(null); }
  }
  return out;
}

// 属性值转义：防群友在引用文本里塞 `" mentioned="true` 伪造属性（规格 §4.3 ⑥）
export function escapeAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function loadConfig() {
  const cfg = JSON.parse(readFileSync(join(ROOT_DIR, 'config.json'), 'utf8'));
  // fail-closed 从启动就钉死：白名单为空时绝不允许放行
  if (cfg.allow?.allowAllWhenEmpty !== false) {
    throw new Error('allow.allowAllWhenEmpty 必须为 false（fail-closed），拒绝启动');
  }
  // 白名单形状 fail-fast：groups/private 非数组时启动即拦（缺键曾让健康检查定时器
  // 裸访问 `cfg.allow.groups` 抛 TypeError → unhandledRejection → 进程静默退出）
  if (!Array.isArray(cfg.allow?.groups) || !Array.isArray(cfg.allow?.private)) {
    throw new Error('allow.groups / allow.private 必须为数组（白名单形状 fail-fast），拒绝启动');
  }
  // 限额形状 fail-fast（2026-11-29 审计中危②）：limits 缺失或值不对时，`dailyCount >= undefined`
  // 这类比较全部恒 false = fail-open——她可以无限说话（烧额度 + 刷屏风控风险），而且静默无感。
  // 三个核心限额必须必填且为正整数；其余字段是代码里的 `??` 降级路径（可缺省关掉），但给了值
  // 就必须是合法值——半坏的值比缺省更危险。typingSecPerChar 是 0.15 这类小数，走正数校验
  const L = cfg.limits;
  const reqInt = (name) => {
    const v = L?.[name];
    if (!Number.isInteger(v) || v < 1) throw new Error(`limits.${name} 必须为 ≥1 的整数（当前 ${JSON.stringify(v ?? null)}）——限额 fail-closed，拒绝启动`);
  };
  const optInt = (name) => {
    const v = L?.[name];
    if (v == null) return;
    if (!Number.isInteger(v) || v < 1) throw new Error(`limits.${name} 存在时必须为 ≥1 的整数（当前 ${JSON.stringify(v)}），拒绝启动`);
  };
  const optNum = (name) => {
    const v = L?.[name];
    if (v == null) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`limits.${name} 存在时必须为正数（当前 ${JSON.stringify(v)}），拒绝启动`);
  };
  reqInt('maxRepliesPerMessage');
  reqInt('maxProactivePerGroupPerMinute');
  reqInt('maxDailyTotal');
  optInt('maxRepliesPerGroupPer5Min');
  optInt('maxWindow5MinMs');
  optInt('maxSegments');
  optInt('busyMaxSegments');
  optNum('maxTotalChars');
  optNum('typingSecPerChar');
  return cfg;
}
