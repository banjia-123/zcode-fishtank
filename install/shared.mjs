// 安装器共享模块（轻方案 2026-11-29）：包根推导、锁版本常量、问答、config.json 生成。
// 设计：config.json 是安装状态的单源——两个安装脚本谁先跑都先确保它存在（幂等），
// token 只在这里生成一次，NapCat 的 OneBot 配置与它天然同源。
// FISH_INSTALL_ROOT：测试注入（探针把包根指到一次性临时目录）；生产不设，按布局推导。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PKG = process.env.FISH_INSTALL_ROOT ? resolve(process.env.FISH_INSTALL_ROOT) : dirname(HERE);

// ⚠️ 本目录禁止使用 fs.cpSync（2026-11-29 实锤）：火绒的行为引擎对原生批量复制
// （CopyFileW 链）静默 TerminateProcess——进程硬杀、无弹窗、无杀软日志、process.on('exit')
// 都不触发；JS 层逐文件读写完全存活。安装器一律走 copyTree / readFileSync+writeFileSync
export function copyTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dest, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else writeFileSync(d, readFileSync(s)); // Buffer 进出，二进制安全（NapCat 的 dll 也走这）
  }
}

// NapCat 锁版本（2026-11-29 施工时点；OneBot 配置格式随大版本变，别追最新——
// 升级 = 改这里 + 重跑 装NapCat.cmd + 跑一遍冒烟自检）
export const NAPCAT_TAG = 'v4.18.38';
export const NAPCAT_URL = `https://github.com/NapNeko/NapCatQQ/releases/download/${NAPCAT_TAG}/NapCat.Shell.zip`;

// 下载源依次尝试：直连 + 社区 gh 镜像（前缀拼完整 URL）。**国内直连 GitHub 大概率不通**，
// 社区镜像随时可能失效——全挂时的兜底是本地包：浏览器/任何工具下载 zip 放到
// napcat/NapCat.Shell.zip，安装器检测到就直接用（不联网）。
// FISH_INSTALL_MIRRORS：测试注入（'|' 分隔，空段=直连）
export const DOWNLOAD_URLS = () =>
  (process.env.FISH_INSTALL_MIRRORS ?? '|https://gh-proxy.com/|https://ghfast.top/')
    .split('|').map((p) => p + NAPCAT_URL);

// ZCode CLI 探测顺序（patrol.cliPath 是必填键，缺了适配器拒绝启动）：
// FISH_INSTALL_ZCODE_PROBE 测试注入优先；真实机器按常见安装位置逐个 existsSync
export const ZCODE_PROBE_PATHS = () => [
  process.env.FISH_INSTALL_ZCODE_PROBE,
  'C:/Program Files (x86)/ZCode/resources/glm/zcode.cjs',
  'D:/Program Files (x86)/ZCode/resources/glm/zcode.cjs',
  'C:/Program Files/ZCode/resources/glm/zcode.cjs',
  'D:/Program Files/ZCode/resources/glm/zcode.cjs',
].filter(Boolean);

// —— 问答：TTY 下走 readline（prompt 即时显示）；管道/自动化下（探针喂答案）一次性读入
// stdin 按行排队——readline/promises 在输入 EOF 时立刻 close，第二个 question 会永远挂起
//（2026-11-29 探针实锤），所以管道模式绝不碰 readline
let rlInstance = null;
let pipedLines = null; // null=还没判定输入形态；数组=管道模式待消费的行
async function nextLine(prompt) {
  if (pipedLines === null && process.stdin.isTTY) {
    rlInstance ??= readline.createInterface({ input, output });
    return rlInstance.question(prompt);
  }
  if (pipedLines === null) {
    const chunks = [];
    for await (const c of input) chunks.push(c);
    pipedLines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    if (pipedLines.length && pipedLines.at(-1) === '') pipedLines.pop();
  }
  process.stdout.write(prompt);
  return pipedLines.shift() ?? '';
}
export const ask = async (q, def = '') => (await nextLine(q)).trim() || def;
export const askQQ = async (q, def = '') => {
  for (;;) {
    const a = await ask(q, def);
    if (/^\d{5,12}$/.test(a)) return a;
    console.log('  ✗ QQ 号是 5~12 位纯数字，再来一次');
  }
};
export const askName = async (q, def = '') => {
  for (;;) {
    const a = await ask(q, def);
    if (a && a.length <= 20) return a;
    console.log('  ✗ 1~20 个字，再来一次');
  }
};
export const genToken = () => randomBytes(20).toString('hex');

export function findZcodeCli() {
  for (const p of ZCODE_PROBE_PATHS()) { try { if (existsSync(p)) return p; } catch { /* 不可读 = 没装 */ } }
  return null;
}

// config.example.json 里的全部占位符（顺序：先长后短，防止 <自生成强随机token> 抢先吃掉
// 控制台 token 那个更长的占位符的前半）
function fillPlaceholders(text, { fishQQ, ownerQQ, group, name, shortName, token }) {
  return text
    .replace('<自生成强随机token-控制台用，可与上同>', token)
    .replace('<自生成强随机token>', token)
    .replaceAll('<鱼QQ号>', fishQQ)
    .replaceAll('<你的QQ号>', ownerQQ)
    .replaceAll('<测试群号>', group)
    .replaceAll('<鱼名简称>', shortName)
    .replaceAll('<鱼名>', name);
}

// config.json 幂等生成：已存在 → 读回（fresh:false，问都不问）；不存在 → 问答 → 从 example
// 填充 → 探测/询问 ZCode CLI → 落盘（fresh:true）。token 与控制台 token 同源同值
export async function ensureConfig() {
  const cfgPath = join(PKG, 'fish-adapter', 'config.json');
  if (existsSync(cfgPath)) {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return { cfg, cfgPath, fresh: false };
  }
  console.log('—— 先答 4 个问题（写进 fish-adapter/config.json，之后随时手改）——');
  const fishQQ = await askQQ('1/5 鱼（小号）的 QQ 号：');
  const ownerQQ = await askQQ('2/5 你（主人）的 QQ 号：');
  const group = await askQQ('3/5 先放鱼的群号（以后可在 config 的 allow.groups 里加）：');
  const name = await askName('4/5 鱼的名字（如 伊丽莎白）：');
  const shortName = await askName('5/5 鱼的简称（回车默认与全名相同）：', name);
  let cliPath = findZcodeCli();
  if (cliPath) {
    console.log(`  ✓ 已探测到 ZCode CLI：${cliPath}`);
  } else {
    // 必填键（缺失时适配器拒绝启动，鱼全程哑）——空回答不允许，重问
    for (;;) {
      cliPath = await ask('探测不到 ZCode CLI——zcode.cjs 的绝对路径（必填，例如 C:/Program Files (x86)/ZCode/resources/glm/zcode.cjs）：');
      if (cliPath) break;
      console.log('  ✗ 这一项不能空：它是鱼的大脑入口，留空鱼开不了口。装好 ZCode 后填它的 resources/glm/zcode.cjs');
    }
  }
  const token = genToken();
  const example = readFileSync(join(PKG, 'fish-adapter', 'config.example.json'), 'utf8');
  const cfg = JSON.parse(fillPlaceholders(example, { fishQQ, ownerQQ, group, name, shortName, token }));
  cfg.patrol.cliPath = cliPath.replace(/\\/g, '/');
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  console.log(`  ✓ config.json 已生成（token 自动生成，NapCat 配置会与它同源）`);
  return { cfg, cfgPath, fresh: true };
}

// config 里还有没有没填的占位符（<xxx> 形态）——fail-closed 启动会拦，这里提前指认
export function leftoverPlaceholders(cfg) {
  const hits = [];
  const walk = (obj, path) => {
    for (const [k, v] of Object.entries(obj)) {
      const p = path ? `${path}.${k}` : k;
      if (typeof v === 'string') { const m = /<[^<>]{2,30}>/.exec(v); if (m) hits.push(`${p} = ${v.slice(0, 40)}`); }
      else if (Array.isArray(v)) v.forEach((x, i) => { if (typeof x === 'string') { const m = /<[^<>]{2,30}>/.exec(x); if (m) hits.push(`${p}[${i}] = ${x.slice(0, 40)}`); } });
      else if (v && typeof v === 'object') walk(v, p);
    }
  };
  walk(cfg, '');
  return hits;
}

// TCP 探测（同迁移自检模式）：端口有监听返回 true
export function portBusy(port, timeout = 1200) {
  return new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port, timeout });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(false); });
  });
}
