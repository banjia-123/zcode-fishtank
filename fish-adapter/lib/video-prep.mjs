// 群原生视频抽帧（2026-12-31 方案 A）：让模型看懂群里直接发的 mp4 视频动作（纯看画面帧，不听音频）。
// 模型供应商只收 JPEG/PNG，用本机 PyAV（av）按总时长均匀抽最多 4 帧 JPG 作为连续画面附件喂模型。
// 开关 video.enabled 热读 config.json（默认 true）：关掉时完全不下载、不抽帧、零视频 token 消耗，即时生效无需重启。
import { existsSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR, hotJson } from './util.mjs';

const execFileP = promisify(execFile);
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'video_frames.py');
export const VIDEO_MAX_BYTES = 25 * 1024 * 1024; // 原视频文件下载上限 25MB（防超大文件拖慢入站）

export function isVideoWatchEnabled(cfg) {
  void cfg;
  try { return hotJson(join(ROOT_DIR, 'config.json'), (d) => d?.video?.enabled !== false); } catch { return true; }
}

export function collectVideos(event) {
  const msg = event?.message;
  if (!Array.isArray(msg)) return [];
  const out = [];
  for (const seg of msg) {
    if (seg.type !== 'video') continue;
    const u = seg.data?.url ?? seg.data?.file;
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) out.push(u);
  }
  return out;
}

export async function downloadVideoBuffer(url, fetchImpl) {
  const res = await (fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`视频下载 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > VIDEO_MAX_BYTES) throw new Error(`视频大小超限（${buf.length}B）`);
  return buf;
}

export async function runVideoFrames(absMp4, outDir, baseName, { pythonBin = 'python', timeoutMs = 15_000 } = {}) {
  mkdirSync(outDir, { recursive: true });
  const { stdout } = await execFileP(pythonBin, ['-I', SCRIPT, absMp4, outDir, baseName, '4'], { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true });
  const txt = String(stdout).trim();
  const j = JSON.parse(txt.slice(txt.lastIndexOf('{')));
  const frames = (Array.isArray(j?.frames) ? j.frames : []).filter((p) => typeof p === 'string' && existsSync(p));
  if (!frames.length) throw new Error('视频未解出任何帧');
  return { frames, durationSec: Number(j?.durationSec) || 0 };
}

// 输出文本里用非 [图片:] 的 [视频:] 说明 + 紧跟 N 个标准 [图片: 帧jpg]：批内附件正则直接抓帧喂模型，mp4 本身不当图片发
export function buildVideoSlotText(frameRels, durationSec) {
  const durText = durationSec > 0 ? `时长约${Math.round(durationSec)}秒，` : '';
  return `[视频: ${durText}下面${frameRels.length}张为该视频按时间顺序抽出的画面帧]` + frameRels.map((r) => `[图片: ${r}]`).join('');
}
