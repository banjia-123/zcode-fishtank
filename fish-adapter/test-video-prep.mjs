// 视频抽帧与开关测试（2026-12-31 方案 A）——纯沙盒隔离测试：
// ① 测试 MP4 由 Python PyAV 现场在系统临时目录合成，不用任何外部视频素材；
// ② 配置开关读写的是 test-setup.mjs 隔离根（FISH_ADAPTER_ROOT）下的沙盒 config.json，绝不读写线上 config.json；
// ③ 下载全部用 mock downloadImpl 喂内存字节，不发任何网络请求、不进线上群、不写线上图库。
import './test-setup.mjs';
import { STATE_ROOT } from './test-setup.mjs';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runVideoFrames } from './lib/video-prep.mjs';
import { attachVideos } from './lib/inbound.mjs';

let pass = 0, fail = 0;
const ok = (c, n, d = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, d); } };

const sandbox = mkdtempSync(join(tmpdir(), 'video-sandbox-'));
try {
  // 1. 在沙盒里用 PyAV 合成一段 2 秒、20 帧、颜色逐帧变化的测试 MP4
  const mp4Path = join(sandbox, 'synthetic.mp4');
  execFileSync('python', ['-I', '-c',
    'import av, sys\nfrom PIL import Image\np=sys.argv[1]\nc=av.open(p,"w")\ns=c.add_stream("mpeg4",rate=10)\ns.width,s.height,s.pix_fmt=160,120,"yuv420p"\n'
    + 'for i in range(20):\n im=Image.new("RGB",(160,120),((i*35)%250,40,220-i*10))\n fr=av.VideoFrame.from_image(im)\n'
    + ' for pkt in s.encode(fr): c.mux(pkt)\nfor pkt in s.encode(): c.mux(pkt)\nc.close()\n', mp4Path], { timeout: 20_000 });
  ok(existsSync(mp4Path), 'V1a 沙盒内 PyAV 合成测试 MP4 成功');

  // 2. 真实 PyAV 抽帧：4 帧都存在、时长约 2 秒、且 4 张画面字节各不相同（真抽到不同时间点）
  const framesOut = join(sandbox, 'frames');
  const fr = await runVideoFrames(mp4Path, framesOut, 'unit');
  const bufs = fr.frames.map((p) => readFileSync(p).toString('base64'));
  ok(fr.frames.length === 4 && fr.frames.every((p) => p.endsWith('.jpg')) && new Set(bufs).size === 4, 'V1b 真实 PyAV 抽出 4 帧 JPG 且画面互不相同（确实覆盖不同时间点）');
  ok(fr.durationSec >= 1.5 && fr.durationSec <= 2.5, 'V1c 识别出视频时长约 2 秒', String(fr.durationSec));

  // 3. 开关关闭（沙盒 config 写 video.enabled:false）→ 原样保留 [video]，零下载调用
  const cfgRoot = process.env.FISH_ADAPTER_ROOT;
  const cfgFile = join(cfgRoot, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ video: { enabled: false } }));
  let downloads = 0;
  const mp4Buf = readFileSync(mp4Path);
  const dlMock = async () => { downloads++; return mp4Buf; };
  const ev = { message_id: '99001', message: [{ type: 'video', data: { url: 'https://qq.example/v.mp4' } }] };
  const cfg = { bridge: { fishpondDir: sandbox } };
  const tOff = await attachVideos(cfg, ev, '有人说[video]看视频', 'g:vsandbox', { downloadImpl: dlMock });
  ok(tOff === '有人说[video]看视频' && downloads === 0, 'V2 开关关闭：文本原样不动、下载调用为 0 次（零流量零 token）', `${tOff} dl=${downloads}`);

  // 4. 不重启直接改写沙盒 config 为 true → 热读即时切换生效，下载 1 次并抽出 4 帧 [图片:] 标记
  writeFileSync(cfgFile, JSON.stringify({ video: { enabled: true } }));
  const tOn = await attachVideos(cfg, ev, '前[video]后', 'g:vsandbox', { downloadImpl: dlMock });
  const batchRe = /\[图片[:：]\s*(attachments\/[^\]\s]+?\.(?:png|jpe?g|gif|webp))\]/g;
  const hitImgs = [...tOn.matchAll(batchRe)].map((m) => m[1]);
  ok(downloads === 1 && tOn.includes('[视频: 时长约2秒') && hitImgs.length === 4 && hitImgs.every((r) => r.endsWith('.jpg') && existsSync(join(sandbox, r))),
    'V3 开关改开后免重启即时生效：下载 1 次、产出 4 个真实存在的帧 jpg 附件标记', `dl=${downloads} imgs=${hitImgs.length}`);

  // 5. 下载的不是合法视频 → 优雅降级为“画面读取失败”，不抛错不阻塞消息入站
  const tBad = await attachVideos(cfg, { message_id: '99002', message: [{ type: 'video', data: { url: 'https://qq.example/bad.mp4' } }] }, '[video]', 'g:vsandbox', { downloadImpl: async () => Buffer.from('not a video at all') });
  ok(tBad === '[视频: 画面读取失败]', 'V4 非法视频文件降级为明确无画面提示，不抛异常', tBad);
} finally {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* 清理 */ }
  try { rmSync(join(process.env.FISH_ADAPTER_ROOT, 'config.json'), { force: true }); } catch { /* 沙盒 config 清理 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
