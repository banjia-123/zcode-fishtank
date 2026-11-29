#!/usr/bin/env node
// 轻方案安装器 · 第一步：装 NapCat（2026-11-29）
// 下载锁版本的 NapCat Shell zip → 解压到 napcat/unpacked/（自动找 napcat.bat 所在层级，
// 兼容 zip 带不带包装目录）→ 按 config.json 的 token/QQ 生成 onebot11_<QQ>.json（同源，
// 与部署区实测可用的配置同结构）。幂等：已安装则提示退出；config.json 已存在则不再问答。
// 用法：双击 napcat/装NapCat.cmd（或 node install/install-napcat.mjs）
import { writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, createWriteStream, unlinkSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { NAPCAT_TAG, NAPCAT_URL, DOWNLOAD_URLS, PKG, copyTree, ensureConfig } from './shared.mjs';

const fail = (m) => { console.error(`\n[装NapCat] 失败：${m}`); process.exit(1); };

let cfg;
try { ({ cfg } = await ensureConfig()); } catch (e) { fail(`config 生成/读取失败：${e.message}`); }
if (!cfg.onebot?.selfId || !cfg.onebot?.accessToken) fail('config.json 缺 onebot.selfId / accessToken——手改配置后重跑');

const UNPACKED = join(PKG, 'napcat', 'unpacked');
if (existsSync(join(UNPACKED, 'napcat.bat'))) {
  console.log('[装NapCat] napcat/unpacked/ 已有 NapCat（napcat.bat 存在），跳过下载。');
  console.log('           想重装：删掉 napcat/unpacked/ 目录再跑一次（OneBot 配置会按 config.json 重新生成）。');
  process.exit(0);
}

// 拿包的顺序：本地包（napcat/NapCat.Shell.zip，用户任何方式提前放好）→ 逐源下载。
// 下载段：fetch 流式落盘，进度每 10MB 一行
const LOCAL_ZIP = join(PKG, 'napcat', 'NapCat.Shell.zip');
let zipPath = null;
let usedSource = '';
if (existsSync(LOCAL_ZIP)) {
  zipPath = LOCAL_ZIP;
  usedSource = '本地包 napcat/NapCat.Shell.zip';
  console.log(`[装NapCat] 检测到本地包，跳过下载直接安装 ✓`);
} else {
  console.log(`[装NapCat] 下载 NapCat Shell ${NAPCAT_TAG}（约 60~90MB，一次就好）…`);
  zipPath = join(tmpdir(), `fish-install-NapCat.Shell-${NAPCAT_TAG}.zip`);
  const urls = DOWNLOAD_URLS();
  for (const url of urls) {
    try {
      console.log(`           试 ${url === NAPCAT_URL ? 'GitHub 直连' : decodeURIComponent(url.split(NAPCAT_URL)[0]) || 'GitHub 直连'} …`);
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
      if (!res.ok || !res.body) { console.log(`           ✗ HTTP ${res.status}`); continue; }
      let got = 0, lastLog = 0;
      const ws = createWriteStream(zipPath);
      for await (const chunk of res.body) {
        got += chunk.length;
        ws.write(chunk);
        if (got - lastLog > 10 * 1024 * 1024) { lastLog = got; console.log(`           已下载 ${(got / 1024 / 1024).toFixed(0)} MB…`); }
      }
      await new Promise((r) => ws.end(r));
      if (got < 1024 * 1024) { console.log(`           ✗ 只拿到 ${(got / 1024).toFixed(0)} KB——不是完整包，换下一个源`); continue; }
      usedSource = url;
      console.log(`           下载完成（${(got / 1024 / 1024).toFixed(1)} MB）`);
      break;
    } catch (e) {
      console.log(`           ✗ ${e.message === 'This operation was aborted' ? '超时' : e.message}`);
    }
  }
  if (!usedSource) {
    fail(`所有下载源都失败了（${urls.length} 个）。兜底：用浏览器/任何工具下载\n` +
         `           ${NAPCAT_URL}\n` +
         `           把 zip 放到 napcat/NapCat.Shell.zip（不用改名别的），再跑一次本脚本——会跳过下载直接安装`);
  }
}

// 解压到临时目录再定位 napcat.bat：Shell zip 的内部布局随版本可能带/不带一层包装目录
console.log('[装NapCat] 解压…');
const extractDir = join(tmpdir(), `fish-install-extract-${NAPCAT_TAG}`);
rmSync(extractDir, { recursive: true, force: true });
mkdirSync(extractDir, { recursive: true });
// tar 必须用 Windows 自带的 bsdtar（System32\tar.exe，支持 zip 格式）：装了 Git 的机器上
// PATH 里的 tar 是 GNU tar 1.35——不支持 zip，且 -f 的盘符路径会被当 "C:" 远程主机
//（2026-11-29 探针实锤）。-f 用纯文件名（cwd 切到 zip 目录），-C 的绝对路径 bsdtar 内部
// chdir 已实测没问题。bsdtar 失败再试 Expand-Archive
const TAR = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'tar.exe')
  : join('C:', String.fromCharCode(92), 'Windows', 'System32', 'tar.exe');
const tar = spawnSync(TAR, ['-xf', basename(zipPath), '-C', extractDir], { shell: false, cwd: dirname(zipPath) });
if (tar.status !== 0) {
  const ps = spawnSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extractDir}' -Force`], { shell: false });
  if (ps.status !== 0) fail(`解压失败（tar 与 Expand-Archive 都不行）——手动把 zip 解压后把 napcat.bat 所在层级的全部内容放进 napcat/unpacked/`);
}
function findLayer(dir) {
  if (existsSync(join(dir, 'napcat.bat'))) return dir;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { const hit = findLayer(join(dir, e.name)); if (hit) return hit; }
  }
  return null;
}
const layer = findLayer(extractDir);
if (!layer) fail('zip 里找不到 napcat.bat——NapCat 包结构变了？在 GitHub 提 issue 附上这个版本的包结构');
try { unlinkSync(zipPath); } catch { /* 留着也无妨 */ }

rmSync(UNPACKED, { recursive: true, force: true });
mkdirSync(UNPACKED, { recursive: true });
copyTree(layer, UNPACKED); // JS 层逐文件复制——cpSync 会被火绒静默杀进程（shared.mjs 顶部注释）
rmSync(extractDir, { recursive: true, force: true });
console.log('[装NapCat] 已解压到 napcat/unpacked/ ✓');

// OneBot11 配置：与 config.json 同 token 同 QQ（文件名按 NapCat 约定 onebot11_<QQ>.json），
// 结构与实测可用版本逐字段一致（httpServers + websocketServers 数组形态）
const qq = String(cfg.onebot.selfId);
const onebotCfg = {
  network: {
    httpServers: [{ name: 'zcode-fish-http', enable: true, host: '127.0.0.1', port: 3000, enableCors: false, enableWebsocket: false, messagePostFormat: 'array', token: cfg.onebot.accessToken, debug: false }],
    httpSseServers: [],
    httpClients: [],
    websocketServers: [{ name: 'zcode-fish-ws', enable: true, host: '127.0.0.1', port: 3001, enableForcePushEvent: true, messagePostFormat: 'array', reportSelfMessage: false, token: cfg.onebot.accessToken, debug: false }],
    websocketClients: [],
    plugins: [],
  },
  musicSignUrl: '',
  enableLocalFile2Url: false,
  parseMultMsg: false,
  imageDownloadProxy: '',
  timeout: { baseTimeout: 10000, uploadSpeedKBps: 256, downloadSpeedKBps: 256, maxTimeout: 1800000 },
};
const napcatCfgDir = join(UNPACKED, 'napcat', 'config');
mkdirSync(napcatCfgDir, { recursive: true });
writeFileSync(join(napcatCfgDir, `onebot11_${qq}.json`), JSON.stringify(onebotCfg, null, 2), 'utf8');
writeFileSync(join(UNPACKED, '.fish-install.json'), JSON.stringify({ tag: NAPCAT_TAG, installedAt: new Date().toISOString() }), 'utf8');
console.log(`[装NapCat] OneBot 配置已生成：napcat/unpacked/napcat/config/onebot11_${qq}.json（HTTP:3000 + WS:3001，token 与 config.json 同源）`);
console.log('');
console.log('—— 装 NapCat 完成。接下来：');
console.log('   1. 双击「初始化鱼缸.cmd」（生成鱼的工作区和守卫配置）');
console.log('   2. 双击 napcat/鱼上线.cmd——第一次会弹出登录窗口，用鱼的小号扫码');
