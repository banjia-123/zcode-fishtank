// 双目录一致性自检（只读，绝不复制/修改任何文件）：比对仓库副本与部署区的受管代码文件
// 用法：
//   node sync-check.mjs                     # 默认部署根 = 仓库上级目录（同级布局 <dir>/zcode-fishtank 与 <dir>/fish-adapter）
//   node sync-check.mjs --deploy <部署根>    # 显式指定含 fish-adapter/ 与 console/ 的部署根目录
//   node sync-check.mjs --json              # 机器可读输出
// 退出码：0 = 仓库受管文件在部署区全部存在且逐字节一致；1 = 有缺失或内容不一致（部署区多出的本地脚本只提示、不计失败）
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const JSON_MODE = args.includes('--json');
const di = args.indexOf('--deploy');
const DEPLOY = di >= 0 && args[di + 1] ? args[di + 1] : join(ROOT, '..');

const SKIP_DIRS = new Set(['node_modules', 'state', 'logs', 'backups', '.git', 'tmp']);
// 只比代码与页面文件：不碰 config.json（部署区私有密钥，仓库只有 config.example.json）、不碰数据与文档
const KEEP_EXT = new Set(['.mjs', '.js', '.html', '.py', '.css']);

function collect(base, subRoot) {
  const out = new Map(); // 相对 subRoot 的正斜杠路径 → 绝对路径
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (KEEP_EXT.has(e.name.slice(e.name.lastIndexOf('.')))) {
        const rel = relative(subRoot, p).split(sep).join('/');
        out.set(rel, p);
      }
    }
  };
  walk(base);
  return out;
}

const missing = [];
const different = [];
const extra = [];
let checked = 0;
const targets = [['fish-adapter', join(DEPLOY, 'fish-adapter')], ['console', join(DEPLOY, 'console')]];

if (!existsSync(join(DEPLOY, 'fish-adapter')) || !existsSync(join(DEPLOY, 'console'))) {
  const msg = `部署根下找不到 fish-adapter/ 与 console/：${DEPLOY}（用 --deploy 指定部署根）`;
  if (JSON_MODE) process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  else console.error(msg);
  process.exit(2);
}

for (const [name, depDir] of targets) {
  const repoFiles = collect(join(ROOT, name), join(ROOT, name));
  const depFiles = collect(depDir, depDir);
  for (const [rel, rp] of repoFiles) {
    checked++;
    const dp = join(depDir, rel);
    if (!existsSync(dp)) missing.push(`${name}/${rel}`);
    else if (!readFileSync(rp).equals(readFileSync(dp))) different.push(`${name}/${rel}`);
  }
  for (const rel of depFiles.keys()) {
    if (!repoFiles.has(rel)) extra.push(`${name}/${rel}`);
  }
}

const ok = missing.length === 0 && different.length === 0;
if (JSON_MODE) {
  process.stdout.write(JSON.stringify({ ok, checked, missing, different, extra }) + '\n');
} else if (ok) {
  console.log(`OK：${checked} 个代码文件仓库与部署区逐字节一致`);
  if (extra.length) console.log(`提示：部署区另有 ${extra.length} 个仓库没有的脚本/页面（仅提示，不处理）：\n  ${extra.join('\n  ')}`);
} else {
  console.log(`不一致：检查 ${checked} 个文件，缺失 ${missing.length}、内容不同 ${different.length}`);
  if (missing.length) console.log(`  部署区缺失：\n    ${missing.join('\n    ')}`);
  if (different.length) console.log(`  内容不同：\n    ${different.join('\n    ')}`);
  if (extra.length) console.log(`  部署区多出的脚本/页面（仅提示）：${extra.join(', ')}`);
}
process.exit(ok ? 0 : 1);
