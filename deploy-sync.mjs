// 部署同步小工具（只同步代码 + 跑测试，绝不重启进程、绝不 git commit/push、绝不碰 config.json/数据文件）
// 用途：替代手工 cp 多文件到不同子目录（今天实战踩过把 wake/prompt.mjs 拷到根目录的坑）。
// 流程（任一前置不过就立即停下、不写任何文件）：
//   ① 文件白名单与路径防穿越校验（只允许 fish-adapter/ 与 console/ 下代码文件）
//   ② 全量基线核对：部署区旧文件必须与 git HEAD 逐字节一致（新文件则要求部署区尚无该文件）——不一致整批拒绝
//   ③ 按相对路径一对一镜像 copyFileSync 拷贝（自动建子目录，绝不拷错目录）→ ④ 跑 sync-check.mjs → ⑤ 串行跑部署区全套 test-*.mjs
// 用法：
//   node deploy-sync.mjs <仓库相对路径...> [--deploy <部署根>] [--dry-run] [--no-test]
//   node deploy-sync.mjs --from-git [--deploy <部署根>] [--no-test]   # 自动取 git 工作区本次改动文件（过滤非代码白名单）
// 运行位置：仓库根目录运行（脚本只在仓库，不复制进部署区）。默认部署根 = 仓库上级目录（<workspace>/zcode-fishtank 同级布局）。
import { readFileSync, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve, sep, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CODE_EXTS = new Set(['.mjs', '.js', '.py', '.html', '.css']);
const FORBIDDEN_SEGS = new Set(['state', 'logs', 'backups', 'node_modules', '.git', 'attachments', '.trash', 'inbox', 'backups']);

export function isAllowedRel(rel) {
  const r = String(rel ?? '').replace(/\\/g, '/');
  if (!r || r.startsWith('/') || /^[A-Za-z]:/.test(r)) return false;
  if (posix.normalize(r) !== r || r.startsWith('..') || r.includes('/../')) return false;
  if (!r.startsWith('fish-adapter/') && !r.startsWith('console/')) return false;
  const segs = r.split('/');
  if (segs.some((s) => FORBIDDEN_SEGS.has(s))) return false;
  if (r === 'fish-adapter/config.example.json') return true;
  if (/(^|\/)config\.json$/i.test(r) || /\.(bak|tmp)$/i.test(r)) return false;
  const dot = r.lastIndexOf('.');
  return dot > 0 && CODE_EXTS.has(r.slice(dot).toLowerCase());
}

export function parseArgs(argv) {
  const files = [];
  let deploy = resolve(ROOT, '..'), root = ROOT;
  let dryRun = false, noTest = false, fromGit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deploy') { deploy = resolve(argv[++i]); }
    else if (a === '--repo') { root = resolve(argv[++i]); }
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--no-test') noTest = true;
    else if (a === '--from-git') fromGit = true;
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else files.push(a);
  }
  if (fromGit) {
    const out = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const p = line.slice(3).trim().split(' -> ').pop().replace(/^"|"$/g, '');
      files.push(p.replace(/\\/g, '/'));
    }
  }
  return { files: [...new Set(files)].sort(), deploy, root, dryRun, noTest };
}

// 全量基线核对：返回 { ok, reasons[], items:[{rel, kind:'modify'|'new', src, dest}] }；不修改任何文件
export function checkBaseline({ files, deploy, root = ROOT }) {
  const reasons = [], items = [];
  const deployAbs = resolve(deploy);
  for (const rawRel of files) {
    const rel = String(rawRel).replace(/\\/g, '/');
    if (!isAllowedRel(rel)) { reasons.push(`白名单拒绝（非受管代码文件或路径含禁用段）：${rel}`); continue; }
    const src = resolve(root, rel);
    const dest = resolve(deployAbs, rel);
    if (!dest.startsWith(deployAbs + sep)) { reasons.push(`目标路径越界：${rel}`); continue; }
    if (!existsSync(src)) { reasons.push(`仓库里找不到源文件：${rel}`); continue; }
    let headBuf = null, isNew = false;
    try { headBuf = execFileSync('git', ['show', `HEAD:${rel}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { isNew = true; }
    const newBuf = readFileSync(src);
    if (isNew) {
      if (existsSync(dest)) {
        if (readFileSync(dest).equals(newBuf)) items.push({ rel, kind: 'skip', src, dest }); // 已同步过的同名新文件：幂等跳过
        else reasons.push(`新文件在部署区已存在同名异内容文件（需人工确认，不覆盖）：${rel}`);
      } else items.push({ rel, kind: 'new', src, dest });
    } else {
      if (!existsSync(dest)) reasons.push(`部署区缺少既有文件（应先核实为何缺失）：${rel}`);
      else {
        const depBuf = readFileSync(dest);
        if (depBuf.equals(newBuf)) items.push({ rel, kind: 'skip', src, dest }); // 幂等：已等于仓库新内容则跳过，支持断点重跑
        else if (headBuf.equals(depBuf)) items.push({ rel, kind: 'modify', src, dest });
        else reasons.push(`部署区当前文件既非 HEAD 基线也非本次新内容（疑似被第三方外部改过，不覆盖）：${rel}`);
      }
    }
  }
  return { ok: reasons.length === 0, reasons, items: items.filter((x) => x.kind !== 'skip'), skippedCount: items.filter((x) => x.kind === 'skip').length };
}

export function mirrorCopy(items) {
  for (const it of items) {
    mkdirSync(dirname(it.dest), { recursive: true });
    copyFileSync(it.src, it.dest); // 逐文件复制，目标路径按仓库相对路径精确镜像
  }
}

export function runSuites({ deploy }) {
  const results = [];
  for (const sub of ['fish-adapter', 'console']) {
    const dir = join(deploy, sub);
    if (!existsSync(dir)) continue;
    const tests = readdirSync(dir).filter((f) => /^test-.*\.mjs$/.test(f) && f !== 'test-setup.mjs').sort();
    for (const t of tests) {
      const r = spawnSync(process.execPath, [t], { cwd: dir, encoding: 'utf8', timeout: 180_000 });
      const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      const tail = lines[lines.length - 1] ?? '(无输出)';
      results.push({ name: `${sub}/${t}`, ok: r.status === 0, tail });
    }
  }
  return results;
}

function main() {
  const { files, deploy, root, dryRun, noTest } = parseArgs(process.argv.slice(2));
  console.log('== 部署同步（只同步代码+测试；不重启进程、不 commit/push、不碰 config.json） ==');
  if (!files.length) { console.log('没有需要同步的文件（可传相对路径列表或 --from-git）'); return; }
  const chk = checkBaseline({ files, deploy, root });
  if (!chk.ok) {
    console.error('基线核对未通过，未写入任何文件：\n  ' + chk.reasons.join('\n  '));
    process.exit(1);
  }
  // 提示白名单外被跳过项（如 README/docs 不入部署同步属正常）
  const skipped = files.filter((f) => !isAllowedRel(String(f).replace(/\\/g, '/')));
  if (skipped.length) console.log('已跳过非代码白名单文件（无需同步部署区）：' + skipped.join(', '));
  console.log(`基线核对通过：待写入 ${chk.items.length} 个文件（新增 ${chk.items.filter((x) => x.kind === 'new').length}，更新 ${chk.items.filter((x) => x.kind === 'modify').length}，已同步跳过 ${chk.skippedCount} 个）`);
  if (dryRun) { console.log('[dry-run] 计划写入目标：\n  ' + chk.items.map((x) => x.rel).join('\n  ') + '\n[dry-run] 未拷贝、未跑测试'); return; }
  mirrorCopy(chk.items);
  console.log('镜像拷贝完成，运行 sync-check...');
  execFileSync(process.execPath, [join(root, 'sync-check.mjs'), '--deploy', deploy], { cwd: root, stdio: 'inherit' });
  if (noTest) { console.log('已按 --no-test 跳过测试'); return; }
  console.log('开始串行运行部署区全套测试...');
  const results = runSuites({ deploy });
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ->  ${r.tail}`);
  const fail = results.filter((r) => !r.ok);
  console.log(`\n测试汇总：${results.length - fail.length} 过 / ${fail.length} 挂`);
  if (fail.length) process.exit(1);
  console.log('同步与全套测试完成（未重启任何进程；如需生效请单独按纪律重启）');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); } catch (e) { console.error('部署同步失败：' + String(e?.message ?? e).slice(0, 300)); process.exit(1); }
}
