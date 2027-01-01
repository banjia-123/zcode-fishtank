// 控制台生命周期测试（2027-01-01 防控制台失联·环 2 / 环 3）：启动器的日志重定向与轮转、手动关闭标记，
// server.mjs 的诊断日志与关闭流程，前端断连横幅的接线。全程假值 + 隔离临时目录，不碰生产 3201：
// server.mjs 副本里的端口（含 Host 校验正则）统一换成临时端口——仓库里的 3201 硬编码安全约束一个字不动。
// 跑法：node test-console-lifecycle.mjs，退出码 0 = 全过
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync, writeSync, readSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { HERE as SC_HERE, openLogFile, clearManualStop, LOG_MAX_BYTES, CONSOLE_LOG, MANUAL_STOP } from './start-console.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'fish-console-life-'));
const HDRS = { 'Content-Type': 'application/json', 'X-Fish-Console': '1' };
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

try {
  // ───────── 阶段 A：启动器的纯函数 ─────────
  {
    const dir = join(root, 'launcher');
    const log = join(dir, 'fish-adapter', 'logs', 'console.log');
    ok(SC_HERE === HERE, 'CL0 start-console.mjs 被测试 import 时只有导出可用（没有去探活、没有起进程）', SC_HERE);
    ok(CONSOLE_LOG.endsWith(join('fish-adapter', 'logs', 'console.log')) && MANUAL_STOP.endsWith(join('fish-adapter', 'state', 'console-manual-stop')),
      'CL0b 默认路径：日志在 fish-adapter/logs/console.log，标记在 fish-adapter/state/console-manual-stop');
    ok(LOG_MAX_BYTES === 2 * 1024 * 1024, 'CL0c 轮转阈值 2MB', String(LOG_MAX_BYTES));

    const fd = openLogFile(log, 1000);
    ok(fd != null && existsSync(log), 'CL1a 日志目录不存在时自动建，返回可写 fd');
    writeSync(fd, 'AAA\n'); closeSync(fd);
    ok(readFileSync(log, 'utf8') === 'AAA\n', 'CL1b 内容写入成功');

    const fd2 = openLogFile(log, 1000);
    writeSync(fd2, 'BBB\n'); closeSync(fd2);
    ok(readFileSync(log, 'utf8') === 'AAA\nBBB\n', 'CL1c 再次打开是 append（既有内容保留、新内容接在后面）');

    // 恰好等于阈值：不轮转（> 才转）
    writeFileSync(log, 'x'.repeat(1000));
    const fd3 = openLogFile(log, 1000); closeSync(fd3);
    ok(!existsSync(log + '.1') && statSync(log).size === 1000, 'CL2a 大小恰好等于阈值不轮转');

    // 超过阈值：轮转成 .1，旧 .1 被覆盖
    writeFileSync(log + '.1', 'OLD');
    writeFileSync(log, 'y'.repeat(1001));
    const fd4 = openLogFile(log, 1000);
    closeSync(fd4);
    ok(readFileSync(log + '.1', 'utf8') === 'y'.repeat(1001) && statSync(log).size === 0, 'CL2b 超过阈值 → 当前文件轮转为 .1（覆盖上一份 .1），新文件从空开始');

    // 日志开不了（父路径是个普通文件，建不了目录）→ 返回 null（不抛、不挡启动）
    writeFileSync(join(dir, 'a-file'), 'x');
    ok(openLogFile(join(dir, 'a-file', 'console.log'), 1000) === null, 'CL3 日志开不了 → 返回 null 而不是抛错');

    // 继承句柄端到端：子进程的 stdout 与 stderr 都落进同一个文件、接在既有内容后
    const fd5 = openLogFile(log, 10 ** 9);
    const child = spawn(process.execPath, ['-e', "process.stdout.write('OUT\\n');process.stderr.write('ERR\\n');console.log('LOG')"], { stdio: ['ignore', fd5, fd5], windowsHide: true });
    closeSync(fd5);
    await new Promise((r) => child.on('exit', r));
    const after = readFileSync(log, 'utf8');
    ok(after.includes('OUT') && after.includes('ERR') && after.includes('LOG') && after.indexOf('OUT') < after.indexOf('LOG'), 'CL4 子进程 stdout / stderr / console.log 都写进日志文件且顺序正确', JSON.stringify(after));

    const marker = join(dir, 'state', 'console-manual-stop');
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, '{}');
    ok(clearManualStop(marker) === true && !existsSync(marker), 'CL5a clearManualStop 删掉标记');
    ok(clearManualStop(marker) === true, 'CL5b 标记不存在时也不抛、返回 true');

    // 静态：删标记只在真要拉起的路径上（幂等返回之后），stdio 用日志 fd
    const src = readFileSync(join(HERE, 'start-console.mjs'), 'utf8');
    ok(src.indexOf('clearManualStop();') > src.indexOf('noop: true') && src.indexOf('clearManualStop();') < src.indexOf('spawn(process.execPath'),
      'CL6 源码顺序：幂等返回 → 删标记 → spawn（已在跑的路径不删标记）');
    ok(src.includes("stdio: logFd == null ? 'ignore' : ['ignore', logFd, logFd]") && src.includes('closeSync(logFd)'), 'CL7 源码：stdout/stderr 都指向日志 fd，spawn 后父进程关掉自己那份');
  }

  // ───────── 阶段 B：真 server.mjs 副本（临时端口）─────────
  {
    const PORT = await freePort();
    const BASE = `http://127.0.0.1:${PORT}`;
    // 隔离副本：server.mjs 的端口与 Host 正则一起换成临时端口；依赖模块按文件名带上；静态文件也带（环 3 的页面要用）
    mkdirSync(join(root, 'pkg', 'console'), { recursive: true });
    mkdirSync(join(root, 'pkg', 'fish-adapter', 'lib'), { recursive: true });
    mkdirSync(join(root, 'pkg', 'fish-adapter', 'wake'), { recursive: true });
    const copyModules = (srcDir, dstDir) => {
      for (const f of readdirSync(srcDir)) {
        if (f.endsWith('.mjs') && !f.startsWith('test-') && !f.startsWith('fake-')) copyFileSync(join(srcDir, f), join(dstDir, f));
      }
    };
    const cDir = join(root, 'pkg', 'console');
    copyModules(HERE, cDir);
    copyModules(join(HERE, '..', 'fish-adapter', 'lib'), join(root, 'pkg', 'fish-adapter', 'lib'));
    copyModules(join(HERE, '..', 'fish-adapter', 'wake'), join(root, 'pkg', 'fish-adapter', 'wake'));
    for (const f of ['index.html', 'app.js', 'style.css', 'fx.js']) copyFileSync(join(HERE, f), join(cDir, f));
    const orig = readFileSync(join(cDir, 'server.mjs'), 'utf8');
    if (!orig.includes(':3201$/')) throw new Error('server.mjs 副本里没找到 Host 校验正则，放弃（避免误改）');
    writeFileSync(join(cDir, 'server.mjs'), orig.split('3201').join(String(PORT)), 'utf8');
    writeFileSync(join(root, 'pkg', 'fish-adapter', 'config.json'), JSON.stringify({
      botName: '测试鱼', onebot: { accessToken: 'fake-access-token-AAAAAAAA1111' }, console: { token: 'fake-console-token-BBBBBB2222' },
      glmDirect: { enabled: true, baseUrl: 'http://127.0.0.1:9/v4', apiKey: 'fake-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ', model: 'GLM-X' },
      patrol: { enabled: true }, allow: { groups: [], private: [] },
    }), 'utf8');
    const LOG = join(root, 'pkg', 'fish-adapter', 'logs', 'console.log');
    const MARK = join(root, 'pkg', 'fish-adapter', 'state', 'console-manual-stop');
    const logText = () => { try { return readFileSync(LOG, 'utf8'); } catch { return ''; } };
    const portFree = () => new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(PORT, '127.0.0.1', () => s.close(() => r(true))); });
    const get = async (path) => { const r = await fetch(`${BASE}${path}`, { headers: { 'X-Fish-Console': '1' }, signal: AbortSignal.timeout(3000) }).catch(() => null); return r ? { status: r.status, json: await r.json().catch(() => ({})) } : null; };
    const start = async (extraArgs = []) => {
      const child = spawn(process.execPath, [...extraArgs, join(cDir, 'server.mjs')], { cwd: cDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let err = '';
      child.stderr.on('data', (d) => { err += d.toString(); });
      for (let i = 0; i < 40; i++) { await sleep(250); const r = await get('/api/health'); if (r?.status === 200) return { child, err: () => err }; }
      return { child, err: () => err, dead: true };
    };
    const waitExit = async (child, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms && child.exitCode == null) await sleep(100); return child.exitCode; };

    // B1：正常启动 → 日志有 boot 与 listening；页面与 app.js 能取到（横幅接线在页面里）
    {
      rmSync(LOG, { force: true });
      const { child, err, dead } = await start();
      const log = logText();
      ok(!dead && / boot node v[\d.]+ root=/.test(log) && / listening http:\/\/127\.0\.0\.1:PORT/.test(log.replace(String(PORT), 'PORT')),
        'LB1 启动即落日志：boot（含 node 版本）与 listening 两行', JSON.stringify({ log: log.slice(0, 300), err: err().slice(0, 200) }));
      const idx = await fetch(`${BASE}/`, { headers: { 'X-Fish-Console': '1' } }).catch(() => null);
      const html = idx ? await idx.text() : '';
      const app = await fetch(`${BASE}/app.js`, { headers: { 'X-Fish-Console': '1' } }).catch(() => null);
      const js = app ? await app.text() : '';
      const css = await fetch(`${BASE}/style.css`, { headers: { 'X-Fish-Console': '1' } }).catch(() => null);
      const cssText = css ? await css.text() : '';
      ok(idx?.status === 200 && html.includes('id="linkBanner"') && html.includes('id="linkBannerBtn"') && html.includes('id="linkBannerText"'),
        'LB2 index.html 带断连横幅三件：横幅容器、文案位、「刷新对齐」按钮');
      ok(app?.status === 200 && js.includes('function renderLinkState()') && js.includes('if (healthFails >= 3) {') && js.includes('healthFails += 1;') && js.includes('healthFails = 0;') && js.includes('控制台失联'),
        'LB3 app.js：renderLinkState 存在、挂在 health 轮询上、失联文案就位');
      const btnHandler = js.slice(js.indexOf("$('#linkBannerBtn').addEventListener('click'"));
      ok(btnHandler.includes('renderHealth();') && btnHandler.includes('renderOverview();') && !btnHandler.slice(0, 400).includes('location.reload') && !js.includes('location.reload'),
        'LB4 app.js：「刷新对齐」只重拉健康与总览，全文没有 location.reload（不自动刷新页面）');
      ok(js.includes("if (linkDown) { cls = 'err'; text = '控制台失联'; }") && js.includes("'失联 · 状态未知'"), 'LB5 app.js：失联时缸况灯转红写「控制台失联」、上下线开关写「失联 · 状态未知」');
      ok(css?.status === 200 && cssText.includes('.link-banner') && cssText.includes('.link-banner.back') && cssText.includes('.mode-switch.link-down'),
        'LB6 style.css：横幅失联 / 已重连两态与开关置灰样式');
      ok(/\/style\.css\?v=[\w-]+/.test(html) && /\/app\.js\?v=[\w-]+/.test(html) && /\/fx\.js\?v=[\w-]+/.test(html), 'LB7 三个静态资源都带版本号（改完刷新即生效、浏览器不会用旧缓存）');
      // 关闭按钮：写标记 + 日志 + 退出
      const r = await fetch(`${BASE}/api/actions/shutdown`, { method: 'POST', headers: HDRS, body: JSON.stringify({ confirm: 'SHUTDOWN' }) }).then((x) => x.json()).catch(() => null);
      ok(r?.data?.shuttingDown === true && r?.data?.fishOffline === false, 'LB8 「关闭控制台」接口返回 shuttingDown（不动鱼）', JSON.stringify(r));
      ok(existsSync(MARK) && JSON.parse(readFileSync(MARK, 'utf8')).actor === 'console' && JSON.parse(readFileSync(MARK, 'utf8')).fishOffline === false,
        'LB9 关闭时写手动关闭标记（actor=console, fishOffline=false）');
      const code = await waitExit(child);
      const log2 = logText();
      ok(code === 0 && / shutdown fishOffline=false manualStop=true/.test(log2) && / exit code=0/.test(log2) && !(await (async () => { const x = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(800) }).catch(() => null); return x && x.status === 200; })()),
        'LB10 正常退出：日志有 shutdown 与 exit code=0 两行，端口释放', JSON.stringify({ code, log: log2.slice(-300) }));
      ok(MARK && existsSync(MARK) && clearManualStop(MARK) && !existsSync(MARK), 'LB11 标记随后由启动器删掉（主人重新打开 = 恢复守护）');
    }

    // B2：未捕获异常 / 未处理 rejection：落日志、进程不退出（原行为不变）
    {
      rmSync(LOG, { force: true });
      const thrower = join(root, 'thrower.mjs');
      writeFileSync(thrower, "setTimeout(() => { setTimeout(() => { throw new Error('fake-uncaught-for-test'); }, 0); }, 1200);\nsetTimeout(() => { Promise.reject(new Error('fake-unhandled-for-test')); }, 1800);\n", 'utf8');
      const { child, err, dead } = await start(['--import', pathToFileURL(thrower).href]); // --import 只认 URL
      await sleep(2600);
      const log = logText();
      const h = await get('/api/health');
      ok(!dead && log.includes(' uncaught ') && log.includes('Error: fake-uncaught-for-test'), 'LB12 未捕获异常落日志（带栈）', JSON.stringify({ log: log.slice(0, 400), err: err().slice(0, 200) }));
      ok(log.includes(' unhandled ') && log.includes('fake-unhandled-for-test'), 'LB13 未处理的 rejection 落日志');
      ok(h?.status === 200 && child.exitCode == null, 'LB14 两种异常之后控制台仍在线（处理策略不变：记下来、不退出）', `health=${h?.status} exit=${child.exitCode}`);
      child.kill();
      await waitExit(child, 2000);
      const log2 = logText();
      const lastBoot = log2.lastIndexOf(' boot ');
      ok(lastBoot >= 0 && log2.slice(lastBoot).includes(' listening ') && !log2.slice(lastBoot).includes(' exit '), 'LB15 被外部强杀（TerminateProcess）的特征：最后一段有 boot 没 exit——这就是判断"怎么没的"的依据', JSON.stringify(log2.slice(lastBoot)));
    }

    // B3：端口被占：第二个实例记 exit EADDRINUSE 后以 1 退出，第一个实例不受影响
    {
      rmSync(LOG, { force: true });
      const a = await start();
      const b = await start();
      const codeB = await waitExit(b.child, 6000);
      const log = logText();
      ok(codeB === 1 && log.includes(' exit EADDRINUSE'), 'LB16 端口被占：第二个实例记 exit EADDRINUSE 并以 1 退出', JSON.stringify({ codeB, log: log.slice(-300) }));
      const h = await get('/api/health');
      ok(h?.status === 200 && a.child.exitCode == null, 'LB17 第一个实例照常在线');
      a.child.kill();
      await waitExit(a.child, 2000);
    }

    // 仓库里的 server.mjs 原件一个 3201 都没少（安全约束没被测试顺手改掉）
    const repoServer = readFileSync(join(HERE, 'server.mjs'), 'utf8');
    ok((repoServer.match(/3201/g) || []).length === 3 && repoServer.includes('const PORT = 3201;') && repoServer.includes('):3201$/'), 'LB18 仓库 server.mjs 仍只认 3201（端口与 Host 校验原样）');
    ok(repoServer.includes("process.on('exit', (code) => diag('exit', `code=${code}`))") && repoServer.includes("const marked = writeManualStop({ fishOffline });"), 'LB19 仓库 server.mjs：exit 钩子与关闭写标记的接线在位');

    // ── UI 第 3 项（2027-01-01）：额度卡水位刻度 / 图表柔化 / 空状态水泡线稿 / 超窄窗口 ──
    const css = readFileSync(join(HERE, 'style.css'), 'utf8');
    const app = readFileSync(join(HERE, 'app.js'), 'utf8');
    ok(css.includes('.gauge{') && css.includes('.gauge.warm i{') && css.includes('repeating-linear-gradient(90deg,transparent 0 calc(10% - 1px)') && css.includes('left:80%;width:1px'),
      'LB20 样式：额度水位条（细条、每 10% 一道刻度、80% 亮线、暖色变体）在位');
    ok(css.includes('.kpi.quota::before') && css.includes('.kpi.quota .kpi-label::before'), 'LB21 样式：额度卡的水线与小水珠（与统计卡视觉分组）');
    ok(css.includes('.chart .bar i{display:block;width:100%;background:linear-gradient(180deg,#c9ecff 0%,#7ccbff 22%,#3a93e0);border-radius:3px 3px 0 0') && css.includes('.chart .night{position:absolute;top:0;bottom:0;border-radius:3px;background:linear-gradient(') && !css.includes('border-left:1px solid rgba(127,176,230,.2)'),
      'LB22 样式：柱子圆顶水色、静默块改软渐隐（硬边线已去掉）');
    ok(css.includes('.side-col > .card:last-child{flex:1 1 auto}') && css.includes('.side-col{display:grid;grid-template-columns:1fr 1fr}'), 'LB23 样式：右栏末卡吃掉富余高度（右下空位收紧），窄屏两张侧卡并排');
    ok(css.includes('.na-box::after{content:"";position:absolute;right:12px;bottom:8px;width:84px;height:56px;background:url("data:image/svg+xml,') && css.includes('.wempty:not(:has(.na-box))::after'),
      'LB24 样式：空状态右下角水泡线稿（na-box）与纯文字空状态背后的线稿（wempty）');
    const mq900 = css.indexOf('@media (max-width:900px){'), mq700 = css.indexOf('@media (max-width:700px){'), baseFrow = css.indexOf('.frow{display:grid;grid-template-columns:170px 1fr');
    ok(mq900 > baseFrow && mq700 > mq900 && css.slice(mq900, mq700).includes('.frow{grid-template-columns:130px 1fr}') && css.slice(mq700).includes(':root{--nav-w:72px}') && css.slice(mq700).includes('.frow{grid-template-columns:1fr;gap:5px}') && css.slice(mq700).includes('.kpis{grid-template-columns:1fr}') && css.slice(mq700).includes('.nav-foot{display:none}'),
      'LB25 样式：超窄窗口两级断点（≤900 标签列 130px；≤700 侧栏 72px、标签堆叠、KPI 单列、侧栏脚注隐藏），且都排在基础规则之后');
    ok((app.match(/quota: true/g) || []).length === 3 && app.includes('const cards = [...quotaCards, ...statCards]') && app.indexOf("label: '今日唤醒'") < app.indexOf("label: '沉默次数'") && app.indexOf("label: '私聊额度'") < app.indexOf("label: '沉默次数'"),
      'LB26 app.js：三张额度卡带 quota 标记并排在统计卡之前');
    ok(app.includes("rounded >= 80 ? ' warm' : ''") && app.includes('aria-valuenow="${rounded}"') && app.includes("<span class=\"pct\">${rounded}%</span>"), 'LB27 app.js：水位条 ≥80% 转暖、带 role=meter 与百分比');
    ok(app.includes(": '2px';") && app.includes("label: '未送达'"), 'LB28 app.js：没数据的小时留 2px 淡桩（底线连起来）');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
