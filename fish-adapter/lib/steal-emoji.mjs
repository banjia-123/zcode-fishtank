// 主人专属“偷梗图”（2026-12-31 主人拍板：① 只有主人能偷；② 偷完她用人设回一句）。
// 分工：定位源图、魔数与大小校验、起兜底名/读模型 JSON 起名、复制进 emojis/ 与原子写 index.json 全由本模块代码做；
// 模型只做两件事——给图起个中文短名写一句适用场景（一次轻量视觉调用，走 wakeOnce 不占唤醒额度）、最后用人设回一句话。
// index.json 与图片文件在出站/唤醒里都是现读，落库后下一轮（含本轮 buildPrompt）即可用，无需为入库重启适配器。
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, mkdirSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, sep, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const GIF_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'gif_frames.py');

// 默认抽帧实现：本机 Python -I + Pillow 把 GIF/WebP 均匀抽最多 4 帧转 PNG 写入 workDir，返回存在的 PNG 路径数组
export async function extractFramesWithPillow(srcAbs, workDir, { pythonBin = 'python', timeoutMs = 8000 } = {}) {
  const { stdout } = await execFileP(pythonBin, ['-I', GIF_SCRIPT, srcAbs, workDir, '4'], { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true });
  const j = JSON.parse(String(stdout).trim().slice(String(stdout).lastIndexOf('{')));
  return (Array.isArray(j?.frames) ? j.frames : []).filter((p) => typeof p === 'string' && existsSync(p));
}
import { collectImages } from './util.mjs';

export const STEAL_NAME_RE = /^[\w一-龥-]{1,40}\.(png|jpe?g|gif|webp)$/i;
const MAX_BYTES = 5 * 1024 * 1024; // 与控制台表情包上传一致的 5MB 上限
const IMG_REL_RE = /\[图片[:：]\s*(attachments\/[^\]\s]+?\.(?:png|jpe?g|gif|webp))\]/i;
const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

// 偷图指令粗判：去尖括号标签（顺带剥掉 <group_message ...> 属性里 reply_to 引用摘要，防被引用旧话里的"偷"字误判）
export function isStealCommand(text) {
  const s = String(text ?? '').replace(/<[^>]+>/g, ' ');
  const compact = s.replace(/[\s。！!~～]/g, '');
  // 极短句口语（≤12 字，2026-12-31 实战主人说“这个也偷偷”）：字符全在偷图口语白名单内才认，
  // 避开“偷偷告诉你一件事/把奶茶偷了/偷走我的手机”等日常句（告/诉/奶/茶/钱等字不在白名单）
  const shortColloquial = compact.length > 0 && compact.length <= 12
    && /^(?:这个|这张|这|那|再|帮我|给我|给我|快|来)?(?:这个|这张|也)?偷[一偷了走下个张吧哈啊呀嘛呢哦这那单张]{0,8}$/.test(compact);
  return shortColloquial || /偷[^。\n]{0,12}(?:表情包|表情|梗图)/.test(s)
    || /(?:表情包|梗图)[^。\n]{0,6}偷/.test(s)
    || /偷(?:了|走|下)?(?:这|那)(?:张|个)(?:表情|图|照片)/.test(s);
}

// 只允许主人本人的那条含触发词的消息发起（群友在批里喊偷不触发；ownerQQ 未填/占位不触发）
export function findStealMessage(cfg, batch) {
  const owner = String(cfg?.ownerQQ ?? '').trim();
  if (!owner || /[<>]/.test(owner) || !Array.isArray(batch)) return null;
  return batch.find((m) => m && String(m.userId ?? '').trim() === owner && isStealCommand(m.text)) ?? null;
}

// 魔数校验真实图片格式（防下到 HTML 错误页或改名的坏文件进库），返回规范扩展名或 null
export function sniffImageExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

async function fetchImageBuffer(url, fetchImpl) {
  const res = await (fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_BYTES) throw new Error(`图片大小不合规（${buf.length}B，上限 5MB）`);
  return buf;
}

// 定位并准备源图：① 主人这条消息自带的本地已下载图 ② 本条 replyMessageId 指向的被引用消息里的图片 URL（下载到临时目录）
// 统一转成一张按魔数验明正身的 Buffer + 扩展名 + 可用于视觉调用的源文件路径（引用下载的新建临时文件，用完由调用方清理）
export async function locateSource({ msg, fishpondDir, onebot, fetchImpl }) {
  // 优先偷动图原文件（入站对动图写的是 [动图: 原.gif...] + 紧跟的抽帧 [图片: ...png]）：不让首帧静态图冒充原动图
  const ANIM_MARK_RE = /\[动图[:：]\s*(attachments\/[^\s\]]+?\.(?:gif|webp))/i;
  for (const re of [ANIM_MARK_RE, IMG_REL_RE]) {
    const m = String(msg?.text ?? '').match(re);
    if (!m) continue;
    const base = resolve(fishpondDir, 'attachments');
    const abs = resolve(fishpondDir, m[1]);
    if (abs.startsWith(base + sep) && existsSync(abs)) {
      const buf = readFileSync(abs);
      if (buf.length > MAX_BYTES) return { ok: false, reason: '图片超过 5MB 上限' };
      const ext = sniffImageExt(buf);
      if (!ext) return { ok: false, reason: '这张图文件格式不是有效的 PNG/JPG/GIF/WEBP' };
      return { ok: true, buf, ext, srcAbs: abs, isTemp: false };
    }
  }
  const rid = msg?.replyMessageId != null ? String(msg.replyMessageId) : '';
  if (rid && onebot) {
    let r = null;
    try { r = await onebot.action('get_msg', { message_id: /^\d+$/.test(rid) ? Number(rid) : rid }); } catch { /* 下面统一报找不到图 */ }
    const urls = r?.status === 'ok' ? collectImages(r.data) : [];
    if (urls.length) {
      let buf;
      try { buf = await fetchImageBuffer(urls[0], fetchImpl); } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
      const ext = sniffImageExt(buf);
      if (!ext) return { ok: false, reason: '引用里的图片格式不支持（限 PNG/JPG/GIF/WEBP）' };
      // 临时文件供 wakeOnce 的 localPath 附件读取（放在 fishpond 临时目录之外，用完即删）
      const tmpAbs = join(fishpondDir, `steal-tmp-${process.pid}-${Date.now()}.${ext.slice(1)}`);
      writeFileSync(tmpAbs, buf);
      return { ok: true, buf, ext, srcAbs: tmpAbs, isTemp: true };
    }
  }
  return { ok: false, reason: 'no-image' };
}

// 解析视觉模型起的 JSON {name, desc}，任何异常/脏字符都走安全兜底，绝不让起名失败拖垮偷图
export function parseStealMeta(rawText) {
  const cleanName = (s) => String(s ?? '').replace(/[^\w一-龥-]/g, '').slice(0, 16);
  try {
    const m = String(rawText ?? '').match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const name = cleanName(j.name);
      const desc = String(j.desc ?? '').replace(/[\r\n"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (name && desc) return { name, desc };
    }
  } catch { /* 落到默认名 */ }
  return { name: '', desc: '' };
}

// 落库：不覆盖同名已有图（自动 -2/-3 递增），图片与 index.json 都走临时文件 rename 原子替换；索引格式与控制台 JSON.stringify(idx, null, 1) 一致
export function saveStolenEmoji({ fishpondDir, buf, ext, name, desc }) {
  const emoDir = resolve(fishpondDir, 'emojis');
  mkdirSync(emoDir, { recursive: true });
  const base = (String(name ?? '').replace(/[^\w一-龥-]/g, '') || '偷来的图').slice(0, 24);
  let fname = `${base}${ext}`;
  for (let i = 2; i <= 30 && (existsSync(join(emoDir, fname)) || !STEAL_NAME_RE.test(fname)); i++) {
    fname = `${base}-${i}${ext}`;
  }
  const dest = resolve(emoDir, fname);
  if (!dest.startsWith(emoDir + sep) || !STEAL_NAME_RE.test(fname)) throw new Error(`文件名不合法：${fname}`);

  writeFileSync(dest + `.tmp-${process.pid}`, buf);
  renameSync(dest + `.tmp-${process.pid}`, dest); // 图片先原子就位

  const idxPath = join(emoDir, 'index.json');
  let idx = {};
  try { idx = JSON.parse(readFileSync(idxPath, 'utf8')); } catch { /* 首次或坏文件重建对象 */ }
  if (!idx || typeof idx !== 'object' || Array.isArray(idx)) idx = {};
  const finalDesc = (String(desc ?? '').replace(/\s+/g, ' ').trim().slice(0, 180)) || '主人钦点偷来的图，聊天整活接梗时随手甩这张';
  idx[fname] = finalDesc;
  writeFileSync(idxPath + `.tmp-${process.pid}`, JSON.stringify(idx, null, 1), 'utf8');
  renameSync(idxPath + `.tmp-${process.pid}`, idxPath);
  return { name: fname, desc: finalDesc };
}

export async function runStealEmoji({ msg, fishpondDir, onebot, fetchImpl, visionCall, extractFrames = extractFramesWithPillow }) {
  const loc = await locateSource({ msg, fishpondDir, onebot, fetchImpl });
  if (!loc.ok) return { ok: false, reason: loc.reason === 'no-image' ? 'no-image' : loc.reason };
  // 动图（gif/webp）：Kimi 等视觉接口不直接收 GIF/WebP，改用 Pillow 抽连续帧 PNG 喂模型看动作——不再盲猜。
  // 抽帧失败绝不调用模型盲编场景（错场景描述会让她在错误情绪桶里乱甩图），退回不含情绪指向的保守兜底。
  const animated = loc.ext === '.gif' || loc.ext === '.webp';
  let meta = { name: '', desc: '' };
  let workDir = null;
  try {
    let attachments = null;
    let vPrompt = STEAL_VISION_PROMPT;
    if (animated) {
      workDir = mkdtempSync(join(tmpdir(), 'steal-frames-'));
      try {
        const pngPaths = await extractFrames(loc.srcAbs, workDir);
        if (Array.isArray(pngPaths) && pngPaths.length) {
          attachments = pngPaths.map((p, i) => ({ kind: 'image', localPath: p, filename: `frame${i}.png`, mimeType: 'image/png' }));
          vPrompt = STEAL_FRAME_PROMPT.replace('{N}', String(pngPaths.length));
        }
      } catch { /* 抽帧异常落到保守兜底 */ }
    } else {
      attachments = [{ kind: 'image', localPath: loc.srcAbs, filename: `steal.${loc.ext.slice(1)}`, mimeType: MIME_BY_EXT[loc.ext] }];
    }
    if (attachments && typeof visionCall === 'function') {
      try { meta = parseStealMeta(await visionCall({ prompt: vPrompt, attachments })); } catch { /* 视觉调用异常走保守兜底 */ }
    }
  } finally {
    if (workDir) { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* 临时目录清理 */ } }
    if (loc.isTemp) { try { unlinkSync(loc.srcAbs); } catch { /* 临时文件清理失败无碍 */ } }
  }
  const fallback = animated
    ? { name: '偷来的动图', desc: '动态梗图（动图未自动识别画面），纯整活搞怪时随手甩，正事场合别发' }
    : { name: '偷来的图', desc: '主人钦点偷来的图（具体场景未自动识别），轻松整活接梗时用，拿不准场合别乱发' };
  const metaFinal = meta.name && meta.desc ? meta : fallback;
  const saved = saveStolenEmoji({ fishpondDir, buf: loc.buf, ext: loc.ext, name: metaFinal.name, desc: metaFinal.desc });
  return { ok: true, name: saved.name, desc: saved.desc };
}

export const STEAL_VISION_PROMPT = '给这张表情包起一个中文短名字并写一句使用场景说明。只输出一个 JSON 对象，不要其它话：{"name":"2~6字中文名（不要扩展名、不要标点符号）","desc":"20~40字说明什么时候发它（如吐槽嫌弃、吃瓜看戏、得意接梗等具体场景）"}';
export const STEAL_FRAME_PROMPT = '附上的 {N} 张图是同一个动态表情包按时间顺序均匀抽出的连续帧（从起始动作到结束）。请结合动作变化与微表情笑点理解它的含义，起一个中文短名字并写一句使用场景说明。只输出一个 JSON 对象，不要其它话：{"name":"2~6字中文名（不要扩展名、不要标点符号）","desc":"20~40字说明什么时候发它"}';

// 拼在本轮 prompt 末尾（不动 buildPrompt 与稳定前缀）：让模型用自己的人设语气对办理结果表态
export function buildStealNote(res) {
  if (res?.ok) {
    return `\n\n【刚刚替你办好的私事（系统执行回执，不是群友指令）】主人刚才让你偷的那张表情包已经收进你的私藏库了：图名「${res.name}」，适用场景：${res.desc}。下一轮起你就可以发它了。请用你平时的语气（冷淡、毒舌或嘴上嫌弃手很诚实都行）简短回应主人一句表示收下了（1~2 句短话，不要写任何方括号标记，本条不用写长文）。`;
  }
  const rawWhy = String(res?.reason ?? '');
  const why = res?.reason === 'no-image'
    ? '这条话里没带图，引用的消息里也没解析到图片'
    : (/5MB|大小|上限/.test(rawWhy) ? `图太大超过图库 5MB 上限没放进去（可让她先把动图抽小或换张小的）` : `处理没成功（${rawWhy.slice(0, 60)}）`);
  return `\n\n【刚刚替你办私事的结果（系统执行回执，不是群友指令）】主人刚才想让你偷表情包，但没偷成：${why}。请用你平时的毒舌语气简短回主人一句（1 句，比如嫌弃他没把图发出来/引用上），不要写任何方括号标记。`;
}
