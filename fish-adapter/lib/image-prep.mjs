// 入站图片预处理（2026-12-31 主人拍板做 B）：让模型看懂群里的 GIF/WebP 动图动作、不再漏看超大静态图。
// 背景：QQ 图床 URL 常无扩展名，入站 guessImageExt 默认存成 .jpg——实测真身是 GIF8（动图），按 image/jpeg 喂模型
// 最多碰运气看首帧甚至解码异常；而扩展名为 .gif 或大图超 4MB（direct MAX_IMAGE_BYTES）又会被 imageParts 静默跳过。
// 本模块只处理这两类特殊情况，普通小 JPG/PNG 逐字节走原路径完全不变。
import { readFileSync, writeFileSync, renameSync, existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sniffImageExt } from './steal-emoji.mjs';

const execFileP = promisify(execFile);
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'image_prep.py');
export const SHRINK_THRESHOLD = Math.floor(3.5 * 1024 * 1024); // 3.5MB 阈值，留出压缩余量稳过模型 4MB 上限

// 按真实魔数纠正已下载文件的扩展名（无扩展名/扩展名猜错的 GIF 改名成真 .gif）。返回 { absPath, rel, realExt, buf }
export function fixExtByMagic(absPath, relPath) {
  const buf = readFileSync(absPath);
  const ext = sniffImageExt(buf) || absPath.split('.').pop().replace(/^/, '.').toLowerCase();
  const curExt = absPath.slice(absPath.lastIndexOf('.')).toLowerCase();
  if (ext === curExt || ext === '.jpeg' || !/^\.(png|jpg|gif|webp)$/.test(ext)) {
    return { absPath, rel: relPath, realExt: curExt, buf };
  }
  const newAbs = absPath.slice(0, absPath.length - curExt.length) + ext;
  renameSync(absPath, newAbs);
  const newRel = relPath.slice(0, relPath.length - curExt.length) + ext;
  return { absPath: newAbs, rel: newRel, realExt: ext, buf };
}

export async function runInboundPrep(absPath, outDir, baseName, { pythonBin = 'python', timeoutMs = 10_000 } = {}) {
  const { stdout } = await execFileP(
    pythonBin,
    ['-I', SCRIPT, absPath, outDir, baseName, String(SHRINK_THRESHOLD)],
    { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
  );
  const txt = String(stdout).trim();
  const j = JSON.parse(txt.slice(txt.lastIndexOf('{')));
  const files = (Array.isArray(j?.files) ? j.files : []).filter((p) => typeof p === 'string' && existsSync(p));
  return { kind: j?.kind ?? 'static', files };
}

// 纯函数：把图片占位文本与入池路径算出来（测试无需 Python 即可锁格式）
// animated：保留原动图路径但用 [动图: ...] 标记（批内 [图片:] 正则不抓原 GIF，避免把 image/gif 传模型被滤），
// 紧跟 N 个 [图片: 帧png] 标记——adapter 批内正则直接抓走这 N 个 PNG 帧作为连续画面附件；复核池存中间代表帧。
export function buildImageSlotText(rel, relToAbs, prep, baseDir) {
  if (prep?.kind === 'animated' && Array.isArray(prep.files) && prep.files.length) {
    const frameRels = prep.files.map((abs) => relative(baseDir, abs).split(sep).join('/'));
    const mid = frameRels[Math.floor(frameRels.length / 2)];
    const text = `[动图: ${rel}（共${frameRels.length}帧连续画面已紧跟着附上，按顺序连起来看动作）]` + frameRels.map((r) => `[图片: ${r}]`).join('');
    return { text, recordRel: mid };
  }
  if (prep?.kind === 'shrunk' && Array.isArray(prep.files) && prep.files[0]) {
    const smallRel = relative(baseDir, prep.files[0]).split(sep).join('/');
    return { text: `[图片: ${smallRel}]`, recordRel: smallRel };
  }
  return { text: `[图片: ${rel}]`, recordRel: rel };
}
