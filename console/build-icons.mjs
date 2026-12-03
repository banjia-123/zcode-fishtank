#!/usr/bin/env node
// 控制台图标生成器（2026-12-03）：把 icon-src.html 渲染成 7 个尺寸的透明 PNG，打包成 favicon.ico，
// 另存 256 那张为 icon-256.png。产物落在本脚本旁边。
// 用法：node build-icons.mjs <浏览器可执行文件>
//      （Edge 或 Chrome，例如 "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"）
//
// 为什么不用浏览器的 --screenshot 一把梭（2026-12-03 实测，三个坑）：
//  - 新版无头模式仍会开真实窗口，Windows 有约 500px 的窗口最小宽度：--window-size=256,256 得到的视口
//    约 488 宽，截图却只截左上 256×256，图标整体偏右被裁 → 改用调试协议把视口精确设成 N×N（每个尺寸
//    都是矢量原生光栅化，不是缩放图）
//  - 透明背景：--default-background-color=00000000 这个启动参数会让页面目标根本不出现（浏览器随后自行
//    退出）→ 改用协议里的 Emulation.setDefaultBackgroundColorOverride
//  - SVG 直接当文档打开时，浏览器的居中规则不确定 → 源文件用零边距的 HTML 包装页
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BROWSER = process.argv[2];
if (!BROWSER) {
  console.error('用法：node build-icons.mjs <浏览器可执行文件>');
  process.exit(2);
}
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, 'icon-src.html');
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 每次用全新的临时配置目录：复用的目录可能还被上一轮正在退出的实例占着
const work = mkdtempSync(join(tmpdir(), 'fish-icon-'));
const profile = join(work, 'profile');
const portFile = join(profile, 'DevToolsActivePort'); // --remote-debugging-port=0 时实际端口写在这里

const proc = spawn(BROWSER, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--force-device-scale-factor=1', '--remote-debugging-port=0', '--window-size=600,600',
  `--user-data-dir=${profile}`, pathToFileURL(SRC).href,
], { stdio: 'ignore', windowsHide: true });
const exited = new Promise((r) => proc.on('exit', r));

// ICO：6 字节文件头 + 每尺寸 16 字节目录项 + 各 PNG 原样拼接（PNG 压缩条目，Vista 起的系统与现代浏览器都认）
function packIco(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(({ size, buf }, i) => {
    const o = 6 + i * 16, w = size >= 256 ? 0 : size; // 256 在目录项里记作 0
    head[o] = w; head[o + 1] = w; head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(buf.length, o + 8); head.writeUInt32LE(off, o + 12);
    off += buf.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.buf)]);
}

let ws;
try {
  let port = 0;
  for (let i = 0; i < 160 && !port; i++) {
    await sleep(250);
    try {
      const first = readFileSync(portFile, 'utf8').split('\n')[0].trim();
      if (/^\d+$/.test(first)) port = Number(first);
    } catch { /* 浏览器还没写出端口文件 */ }
  }
  if (!port) throw new Error('浏览器 40 秒内没有就绪（没写出调试端口文件）');

  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      page = list.find((t) => t.type === 'page' && String(t.url || '').startsWith('file:'));
    } catch { /* 端口还没开 */ }
    if (!page) await sleep(250);
  }
  if (!page) throw new Error('页面目标没有出现');

  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('调试连接失败')); });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq; pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const must = (m, what) => { if (m.error) throw new Error(`${what}：${m.error.message}`); return m.result; };

  must(await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }), '设置透明背景');

  const pngs = [];
  for (const n of SIZES) {
    must(await send('Emulation.setDeviceMetricsOverride', { width: n, height: n, deviceScaleFactor: 1, mobile: false }), `设置视口 ${n}`);
    await sleep(300);
    const shot = must(await send('Page.captureScreenshot', { format: 'png' }), `截图 ${n}`);
    const buf = Buffer.from(shot.data, 'base64');
    // PNG 第 16~24 字节是宽高，第 25 字节是颜色类型（6 = 带透明通道）：尺寸或透明丢了就别往下走
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), type = buf[24 + 1];
    if (w !== n || h !== n || type !== 6) throw new Error(`${n}px 渲染不对：${w}x${h} 颜色类型 ${type}（应为 ${n}x${n} 类型 6）`);
    pngs.push({ size: n, buf });
    console.log(`  ${n}x${n}  ${buf.length} 字节`);
  }

  const ico = packIco(pngs);
  writeFileSync(join(HERE, 'favicon.ico'), ico);
  writeFileSync(join(HERE, 'icon-256.png'), pngs[pngs.length - 1].buf);
  console.log(`favicon.ico（${SIZES.length} 个尺寸，${ico.length} 字节）与 icon-256.png 已写到 ${HERE}`);
  send('Browser.close').catch(() => {});
} finally {
  try { ws && ws.close(); } catch { /* 已关闭 */ }
  await Promise.race([exited, sleep(5000)]); // 让浏览器自己退出，超时才强杀
  try { proc.kill(); } catch { /* 已退出 */ }
  await sleep(400);
  try { rmSync(work, { recursive: true, force: true }); } catch { /* 临时目录，留给系统清理 */ }
}
