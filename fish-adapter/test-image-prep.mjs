// 入站动图抽帧与魔数修正测试（2026-12-31 B 方案）：mock fetch 与 prepImpl，临时目录隔离，不联网不调真 Python
import './test-setup.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixExtByMagic, buildImageSlotText, SHRINK_THRESHOLD } from './lib/image-prep.mjs';
import { attachImages } from './lib/inbound.mjs';

let pass = 0, fail = 0;
const ok = (c, n, d = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, d); } };

const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(128, 3)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(64, 1)]);

const root = mkdtempSync(join(tmpdir(), 'inb-prep-'));
try {
  const cfg = { bridge: { fishpondDir: root } };
  const dir = join(root, 'attachments', 'inbox');
  mkdirSync(dir, { recursive: true });

  // P1 魔数纠正扩展名
  const jpgName = join(dir, 'test1-1-img1.jpg');
  writeFileSync(jpgName, GIF);
  const fixed = fixExtByMagic(jpgName, 'attachments/inbox/test1-1-img1.jpg');
  ok(fixed.realExt === '.gif' && fixed.absPath.endsWith('.gif') && existsSync(fixed.absPath) && !existsSync(jpgName) && fixed.rel.endsWith('.gif'), 'P1 URL 无扩展名但内容 GIF8 → 文件改名与 rel 都纠正为 .gif');

  // P2 buildImageSlotText 三种形态与批内附件正则交互
  const baseDir = root;
  const mkFrames = (rel) => [0, 1, 2].map((i) => { const abs = join(dir, `a-${i}.png`); writeFileSync(abs, PNG); return abs; });
  const animPrep = { kind: 'animated', files: mkFrames() };
  const b1 = buildImageSlotText('attachments/inbox/a.gif', null, animPrep, baseDir);
  const batchRe = /\[图片[:：]\s*(attachments\/[^\]\s]+?\.(?:png|jpe?g|gif|webp))\]/gi;
  const matched = [...b1.text.matchAll(batchRe)].map((m) => m[1]);
  ok(b1.text.includes('[动图: attachments/inbox/a.gif') && matched.length === 3 && matched.every((r) => r.endsWith('.png')) && b1.recordRel.endsWith('a-1.png'),
    'P2a 动图槽位文本里批内正则只抓 3 个 PNG 帧、不抓原 gif，复核池存中间代表帧');
  const b2 = buildImageSlotText('attachments/inbox/big.png', null, { kind: 'shrunk', files: [join(dir, 'big-small.jpg')] }, baseDir);
  ok(b2.text === '[图片: attachments/inbox/big-small.jpg]' && b2.recordRel === 'attachments/inbox/big-small.jpg', 'P2b 压缩大图替换为压缩后小 jpg 路径');
  ok(buildImageSlotText('attachments/inbox/n.png', null, { kind: 'static', files: [] }, baseDir).text === '[图片: attachments/inbox/n.png]', 'P2c 普通小图文本逐字节不变');

  // P3 attachImages 端到端（mock 网络与 prep）
  const ev = (id) => ({ message_id: id, message: [{ type: 'image', data: { url: 'https://qq.example/noid' } }] });
  const mockFetch = async () => ({ ok: true, arrayBuffer: async () => GIF.buffer.slice(GIF.byteOffset, GIF.byteOffset + GIF.length) });
  const outGif = await attachImages(cfg, ev('101'), '前缀[图片]后缀', 'g:imgprep-t1', {
    fetchImpl: mockFetch,
    prepImpl: async () => ({ kind: 'animated', files: mkFrames() }),
  });
  ok(outGif.startsWith('前缀[动图: attachments/inbox/') && outGif.includes('.gif（共3帧连续画面已紧跟着附上') && outGif.endsWith(']后缀') && [...outGif.matchAll(batchRe)].length === 3,
    'P3a attachImages 动图输出保留原 gif 动图标记+3 帧标准图片标记，周围文字原样保留');
  const outPng = await attachImages(cfg, ev('102'), '[图片]', 'g:imgprep-t2', {
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.length) }),
    prepImpl: async () => { throw new Error('普通小图不该调 prep'); },
  });
  ok(/^\[图片: attachments\/inbox\/\d+-102-img1\.png\]$/.test(outPng), 'P3b 普通 PNG 小图完全不触发预处理、输出格式与原先一致', outPng);
  const outFallback = await attachImages(cfg, ev('103'), '[图片]', 'g:imgprep-t3', {
    fetchImpl: mockFetch,
    prepImpl: async () => { throw new Error('模拟 Python 不存在'); },
  });
  ok(outFallback.includes('下载失败') === false && outFallback.length > 10, 'P3c 抽帧预处理异常时降级不阻塞入站、不误标下载失败');
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
