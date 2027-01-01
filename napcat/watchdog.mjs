// NapCat 看门狗 v3：修复清场自杀
// v2 缺陷：killNapCat 用 CommandLine -match 'napcat' 过滤，watchdog 自身命令行
//   （node ...napcat\watchdog.mjs）同样命中 → 清场时把自己杀了，拉起从未执行。
//   这就是"watchdog + NapCat 集体死亡且日志停在确认死亡"的根因。
// v3 修复：特征串拆开拼接（命令行文本里不出现完整特征词）+ 只杀 node/QQ 进程，
//   watchdog 与适配器的命令行不再命中。
// v3.2（2026-11-29 审计高危②③）：单实例锁改为比对"本目录下的 watchdog.mjs"完整路径（裸
//   'watchdog.mjs' 会把别的程序的同名脚本当成自己人，鱼缸 watchdog 静默退位、NapCat 缺岗）；
//   端口补刀杀前先验身份——监听 3000/3001 的不是 NapCat 就放过并留日志，谁占端口杀谁的时代结束。
// v3.3（2027-01-01 防控制台失联·环 1）：控制台（3201）纳入守护——2026-12-31 控制台进程两次被外部终止后无人
//   拉起，页面只剩"控制台连不上"。规则与适配器守护同款（TCP 探测、双轮确认、NapCat 在线才拉、15s 冷却），外加
//   一道"主人手动关闭不复活"闸：运维页「关闭控制台」按钮会写 fish-adapter/state/console-manual-stop 标记
//   （server.mjs apiShutdown），看到标记就不拉；桌面「鱼缸控制台」图标走 start-console.mjs，启动时删标记恢复守护。
//   为了能单测（fish-adapter/test-port-guard.mjs），探测与端口守护改成导出的纯函数：导入本模块不再有任何副作用，
//   只有直接执行（node watchdog.mjs）才读配置、抢锁、进 60s 循环。
// v3.4（2027-01-01）：NapCat 鉴权失败（401/403——token 配错，NapCat 本身活着）时控制台照拉。控制台不依赖 OneBot
//   token，token 配错时主人恰恰最需要这块面板（看配置、改 token、翻日志）；v3.3 沿用适配器守护的"鉴权失败也不拉"，
//   等于主人最需要它的时候没人救。适配器守护不变（拉起来也连不上 NapCat，只会刷鉴权失败日志）。手动关闭标记仍优先。
// 配置：从 ../fish-adapter/config.json 读 accessToken 与 selfId（单一配置源）；
//   约定目录布局：本脚本在 <包根>/napcat/ 下，NapCat 解压在 <包根>/napcat/unpacked/。
// 启动：node watchdog.mjs（日志 watchdog.log 同目录）
import { spawn, execSync, execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConnection } from 'node:net';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG = join(HERE, 'watchdog.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { appendFileSync(LOG, line + '\n'); } catch { /* */ }
}

// ── 可单测部分（导入无副作用）──
// 探一次 TCP 端口（默认 1.5s 超时）：连上即活；超时 / 拒绝 / 出错都算死
export function tcpAliveOnce(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port, timeout: timeoutMs });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}

// 端口守护（适配器 3200 / 控制台 3201 共用一套规则，2026-11-21 适配器守护的原样泛化）：
//   探 TCP → 连续 2 轮不通才算死（忙时偶发超时是常态，不能单次定罪）→ 再确认 NapCat 在线才拉
//   （NapCat 不在线或鉴权失败 = 整机不可用，走 NapCat 拉起流程，别在这里拉）→ 拉起 → 冷却期（15s）内不再探。
// manualStopPath：标记文件存在 = 主人手动关的，不复活（控制台独有；适配器传 null）。
//   只在第一次看到时记一条日志，不然主人关着控制台的每一分钟都要刷一条。
// pullOnAuthFail（v3.4；控制台传 true，适配器默认 false）：NapCat 鉴权失败时照拉——控制台不依赖 OneBot token，
//   适配器拉起来也连不上。NapCat 不在线时两者都不拉（整机下线走 NapCat 拉起流程）。手动关闭标记仍排在它前面。
export function createPortGuard({ name, port, napcatAlive, spawnIt, manualStopPath = null, pullOnAuthFail = false, cooldownMs = 15_000, log = () => {} }) {
  let failStreak = 0;      // 连续失败轮数
  let starting = false;    // 冷却期内
  let manualNoted = false; // 手动关闭标记已提示过
  async function check() {
    if (starting) return;
    if (await tcpAliveOnce(port)) {
      if (failStreak > 0) log(`${name}恢复在线`);
      failStreak = 0;
      manualNoted = false;
      return;
    }
    failStreak += 1;
    log(`${name}端口 ${port} 无响应（连续第 ${failStreak} 轮）`);
    if (failStreak < 2) return; // 防抖一轮
    if (manualStopPath && existsSync(manualStopPath)) {
      if (!manualNoted) {
        manualNoted = true;
        log(`${name}已关且留有手动关闭标记——不拉起（桌面打开「鱼缸控制台」即恢复守护）`);
      }
      return;
    }
    // NapCat 不在线（或鉴权失败——此时适配器 WS 同样连不上）不拉——整机下线场景走 NapCat 拉起流程。
    // 例外（v3.4）：pullOnAuthFail 的守护（控制台）在"仅鉴权失败"时照拉——它不依赖 OneBot token
    const verdict = await napcatAlive();
    if (verdict !== 'alive' && !(verdict === 'auth-fail' && pullOnAuthFail)) {
      log(`${name}无响应且 NapCat 不在线或鉴权失败——判定整机不可用，不拉`);
      return;
    }
    if (verdict === 'auth-fail') log(`${name}无响应，NapCat 鉴权失败——${name}不依赖 NapCat 鉴权，照拉`);
    starting = true;
    log(`确认${name}死亡，拉起…`);
    try { spawnIt(); } catch (e) { log(`${name}拉起失败: ${e.message}`); }
    setTimeout(() => { starting = false; failStreak = 0; log(`${name}恢复检查`); }, cooldownMs);
  }
  return { check, state: () => ({ failStreak, starting, manualNoted }) };
}

async function main() {
  const CONFIG = join(HERE, '..', 'fish-adapter', 'config.json');
  const MANUAL_STOP = join(HERE, '..', 'fish-adapter', 'state', 'console-manual-stop'); // 控制台手动关闭标记（server.mjs 写 / start-console.mjs 删）
  let TOKEN = '';
  let QQ = '';
  try {
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    TOKEN = String(cfg.onebot?.accessToken ?? '');
    QQ = String(cfg.onebot?.selfId ?? '');
  } catch (e) { /* 下方 fail-closed */ }
  if (!TOKEN || !QQ) {
    console.error(`[watchdog] 无法从 ${CONFIG} 读取 onebot.accessToken / onebot.selfId，退出`);
    process.exit(1);
  }
  const NODE = process.execPath; // 不硬编码 node 路径（换机/node 装他处时全家拉不起）
  const BAT = join(HERE, 'unpacked', 'napcat.bat');

  // 跑一段 PowerShell：脚本作为单个参数直传，不经 cmd.exe（少一层引号解析，路径含空格或中文也稳）。
  // 返回 stdout 文本；PowerShell 侧只输出 ASCII（5.1 的管道编码是 GBK，中文到这边会乱码），
  // 非零退出也不丢输出（Stop-Process 碰上刚退出的进程就会报错，但前面的输出仍然有效）
  function runPs(script, timeout = 15_000) {
    try {
      return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout });
    } catch (e) { return String(e.stdout ?? ''); }
  }
  // PowerShell 单引号字面量（内部单引号写成两个）；路径等动态文本一律经它进脚本，不手拼引号
  const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

  // 探测一次，返回 alive / dead / auth-fail。2026-11-29 审计中危④：NapCat 鉴权失败实测是
  // HTTP 403 + {"message":"token verify failed!"}（带不带鉴权头都一样）——它是活体，token 配错
  // 而已。旧版任何非匹配响应都算死 → 清场重拉 NapCat：NapCat 本身没坏，重拉只是表演，还可能
  // 撞"控频防风控"红线。auth-fail 只告警不杀
  async function aliveOnce() {
    try {
      const res = await fetch('http://127.0.0.1:3000/get_login_info', {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 401 || res.status === 403) return 'auth-fail';
      const j = await res.json();
      return j?.data?.user_id === Number(QQ) ? 'alive' : 'dead';
    } catch {
      return 'dead'; // 连不上/超时/响应非 JSON——才是真死亡
    }
  }

  // 两次探测都 dead 才算死（NapCat 忙时偶发超时是常态，不能单次定罪）；
  // auth-fail 是稳定的配置错，重试也一样，直接上报不等第二轮
  async function alive() {
    const a = await aliveOnce();
    if (a !== 'dead') return a;
    await new Promise((r) => setTimeout(r, 8000));
    return aliveOnce();
  }

  // 端口补刀脚本（killNapCat 第二刀）。只输出 ASCII（killed/spared + PID + 进程名），文案由调用方拼。
  // 每条自带语句结尾、空格连接成一行（-Command 的参数里不放换行：CRT 解析会把它当空白，
  // 而 PowerShell 的语句分隔只认换行或分号）
  const PORT_SWEEP_PS = [
    "$ports = @(3000,3001);",
    "$pat = ($ports | ForEach-Object { ':' + $_ + '\\s' }) -join '|';",
    "$ids = @(netstat -ano | Select-String -Pattern $pat | Select-String -Pattern 'LISTENING' | ForEach-Object { ($_ -split '\\s+')[-1] } | Sort-Object -Unique | Where-Object { $_ -ne '0' });",
    "if ($ids.Count -gt 0) {",
    "$all = Get-CimInstance Win32_Process;",
    "foreach ($id in $ids) {",
    "$p = $all | Where-Object { [string]$_.ProcessId -eq $id } | Select-Object -First 1;",
    "if (-not $p) { continue };",
    "if ($p.Name -in @('node.exe','QQ.exe') -and (([string]$p.CommandLine) + ' ' + ([string]$p.ExecutablePath)) -match ('un' + 'packed')) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ('killed ' + $p.ProcessId + ' ' + $p.Name) } else { Write-Output ('spared ' + $p.ProcessId + ' ' + $p.Name) }",
    "}",
    "}",
  ].join(' ');

  function killNapCat() {
    // 特征串全部拆开拼接：本函数的完整文本会出现在 PowerShell 自身命令行里，
    // 拆开后 PowerShell / watchdog / 适配器都不会命中，只有真正的 NapCat 进程命中。
    // NapCat node:  node.exe ...\unpacked\index.js -q <鱼号>
    // NapCat 底座:  QQ.exe（可执行路径/命令行含 unpacked 目录）
    try {
      execSync(
        "powershell -NoProfile -Command \"Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','QQ.exe') -and (([string]$_.CommandLine) + ' ' + ([string]$_.ExecutablePath)) -match ('un'+'packed') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }\"",
        { timeout: 15000, shell: 'cmd.exe' }
      );
    } catch { /* 无进程 */ }
    // 补一刀端口定位：监听 3000/3001 的进程必是 NapCat 活体（含假在线残留）。
    // 2026-11-29 审计高危③：旧版对监听 PID 无差别 Stop-Process——谁占了端口就杀谁。现在先验身份：
    // 进程名 node/QQ 且命令行或可执行路径含 unpacked 才算 NapCat，不是的一律放过（spared 行 → 留日志）。
    // 端口列表只在 $ports 一处：验证"放过"分支时换成空闲端口即可，不必动真端口
    const out = runPs(PORT_SWEEP_PS);
    for (const line of out.split(/\r?\n/)) {
      const s = line.trim();
      if (s.startsWith('spared ')) log(`端口 3000/3001 的监听者 ${s.slice(7)} 不是 NapCat（命令行与路径无 unpacked 特征），未处置——端口被占 NapCat 拉不起，请人工排查`);
    }
  }

  // —— 单实例锁（C6）：重复双击"鱼上线"会并存多个 watchdog，各自 60s 周期清场重拉
  // NapCat 互相打架。枚举 node 进程里"本目录下的 watchdog.mjs"的其他实例，有则让位退出。
  // 2026-11-29 审计高危②：旧匹配是裸 'watchdog.mjs'——别的程序只要也有个叫这名字的脚本在跑
  //（实锤：鲸鱼挂件的 fox-widget\watchdog.mjs），鱼缸 watchdog 就静默退位、NapCat 缺岗无人守护。
  // 现在比的是本文件所在目录的完整路径：两侧都规范成正斜杠 + 小写，两种分隔符、任意大小写的启动
  // 写法都认；特征词仍拆开拼接，PowerShell 自身命令行里不出现完整特征。
  // 局限：锁认的是绝对路径启动（上线脚本的写法）；在目录里 `node watchdog.mjs` 相对启动不互斥。
  // 枚举失败放行——锁是尽力而为，别因锁挡住唯一守护（代价是多守护互相清场，不是无人守护）
  const SELF_DIR = HERE.replace(/\\/g, '/').toLowerCase();
  const LOCK_PS = [
    `$d = (${psq(SELF_DIR + '/')} + 'wat' + 'chdog.mjs');`,
    "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { $_.ProcessId -ne " + process.pid + " -and (([string]$_.CommandLine) -replace '\\\\', '/').ToLower().Contains($d) } | ForEach-Object { $_.ProcessId }",
  ].join(' ');
  {
    const out = runPs(LOCK_PS, 10_000).trim();
    if (out) {
      console.error(`[watchdog] 已有实例在跑（PID ${out.split(/\s+/).join(',')}），本实例退出`);
      process.exit(0);
    }
  }

  // —— 登录宽限窗（C7）：NapCat 快速登录 60~90s、慢登录（风控/换号）更长；原先 boot 后
  // 最短 ~68s 即判死，会把刚拉起还没登录完的 NapCat 反复杀掉（自愈型竞态撞"控频防风控"红线）。
  // boot 后 3 分钟内只观察不判死——已登录场景第一轮 alive 即通过，宽限无副作用。
  const BOOT_AT = Date.now();
  const LOGIN_GRACE_MS = 180_000;

  // —— 适配器守护（2026-11-21 补缺口）：适配器单进程崩 = 鱼静默下线无人拉——
  // 探 TCP 3200，NapCat 在线 && 适配器死（双轮确认）→ 直接拉起 node adapter.mjs。
  // —— 控制台守护（v3.3）：探 TCP 3201，同款规则 → 拉起 start-console.mjs（它负责幂等探活、日志重定向、删手动关闭标记）。
  //    v3.4 的差别只有一处：NapCat 仅鉴权失败（token 配错）时控制台也拉——它不依赖 token，适配器则不拉。
  // 两个守护都与鱼下线无冲突：下线脚本连 watchdog 一起关，不会出现"下线后被复活"。
  // 拉起时挂一个 error 监听：spawn 的失败是异步事件，没人接就是 uncaughtException 把 watchdog 自己带走。
  const launch = (args, opts, label) => {
    const child = spawn(NODE, args, { detached: true, stdio: 'ignore', ...opts });
    child.on('error', (e) => log(`${label}拉起失败: ${e.message}`));
    child.unref();
  };
  const adapterGuard = createPortGuard({
    name: '适配器', port: 3200, log, napcatAlive: aliveOnce,
    spawnIt: () => launch([join(HERE, '..', 'fish-adapter', 'adapter.mjs')], { cwd: join(HERE, '..', 'fish-adapter') }, '适配器'),
  });
  const consoleGuard = createPortGuard({
    name: '控制台', port: 3201, log, napcatAlive: aliveOnce, manualStopPath: MANUAL_STOP, pullOnAuthFail: true,
    spawnIt: () => launch([join(HERE, '..', 'console', 'start-console.mjs')], { cwd: join(HERE, '..', 'console'), windowsHide: true }, '控制台'),
  });

  let restarting = false;
  let failStreak = 0;      // 连续失败轮数（NapCat）
  let authWarnAt = 0;      // 上次鉴权失败告警时间（节流）

  async function check() {
    if (restarting) return;
    const verdict = await alive();
    if (verdict === 'alive') {
      if (failStreak > 0) log('恢复在线');
      failStreak = 0;
      await adapterGuard.check(); // NapCat 在线的前提下检查适配器
      await consoleGuard.check(); // ……和控制台
      return;
    }
    if (verdict === 'auth-fail') {
      // NapCat 活着、只是 token 对不上：不清场不重拉（重拉是表演，还可能撞控频防风控红线）。
      // 节流告警 5 分钟一条；两个端口守护照常探（探的是 TCP，不受 OneBot token 影响）——
      // 但拉不拉分家：适配器不拉（连不上），控制台照拉（v3.4，不依赖 token）
      if (failStreak > 0) { failStreak = 0; log('在线但鉴权失败，重新计数'); }
      if (Date.now() - authWarnAt > 5 * 60_000) {
        authWarnAt = Date.now();
        log('NapCat 在线但鉴权失败（401/403）——config 的 onebot.accessToken 与 NapCat 不一致？不判死不重拉，请人工核对');
      }
      await adapterGuard.check();
      await consoleGuard.check();
      return;
    }
    failStreak += 1;
    log(`离线（连续第 ${failStreak} 轮）`);
    if (failStreak < 2) return; // 单轮失败再观察一轮，防抖
    // 登录宽限：boot 后初期只观察不杀拉（见 LOGIN_GRACE_MS 注释）
    if (Date.now() - BOOT_AT < LOGIN_GRACE_MS) {
      log('登录宽限窗内，继续观察不判死');
      return;
    }

    restarting = true;
    log('确认死亡，清场并拉起…');
    killNapCat();
    await new Promise((r) => setTimeout(r, 3000));
    try {
      spawn('cmd.exe', ['/c', 'start', '', BAT, '-q', QQ], {
        cwd: join(HERE, 'unpacked'),
        detached: true,
        stdio: 'ignore',
      }).unref();
    } catch (e) {
      log(`拉起失败: ${e.message}`);
    }
    // 等 70 秒完成登录再恢复检查；重置失败计数（给新实例干净的开始）
    setTimeout(() => { restarting = false; failStreak = 0; log('恢复检查'); }, 70_000);
  }
  // 每一轮都兜住异常：check 里任何一处抛错不能变成 unhandledRejection 把 watchdog 自己带走
  //（Node 15 起未处理的 rejection 默认直接退出进程——守护进程自己先死，比不守护更糟）
  const safeCheck = () => check().catch((e) => log(`检查轮次异常：${e?.message ?? e}`));

  log('watchdog v3.4 启动（60 秒周期，双轮确认才拉起；含适配器 3200 与控制台 3201 的 TCP 守护，控制台手动关闭不复活、NapCat 鉴权失败时也拉；单实例锁按本目录路径，端口补刀验身份）');
  await safeCheck();
  setInterval(safeCheck, 60_000);
}

// 只有直接执行才启动；被测试 import 时模块求值到此为止（不读 config、不抢锁、不起循环）
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(); } catch (e) {
    log(`watchdog 异常退出：${e?.stack ?? e}`);
    process.exit(1);
  }
}
