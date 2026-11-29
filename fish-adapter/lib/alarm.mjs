// NapCat 失联告警文件（2026-11-29 事故补强）：watchdog 与 NapCat 同时死亡时，适配器是
// 唯一活着的组件——它必须把"她聋了"这件事喊到用户眼前。告警写在包根（用户双击 cmd 的
// 地方，一眼可见），文件名用中文，恢复时自动删除。显眼是本文件的全部意义。
// 路径一律运行时计算（rootDir 参数），源码里不落本机路径。
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

export function alarmFilePath(rootDir) {
  return join(rootDir, '告警-NapCat失联.txt');
}

// watchdog 守护进程死活探测：node 进程命令行含"本包 napcat 目录下的 watchdog.mjs"即认为在跑。
// probe 可注入（单测传桩，不跑真 CIM）。默认实现在告警轮次才被调用（2 分钟一轮），开销可忽略
export function watchdogAlive(probe = defaultWatchdogProbe) {
  try { return probe(); } catch { return null; } // 探测失败 = 未知
}
function defaultWatchdogProbe() {
  const r = spawnSync('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { ([string]$_.CommandLine) -match 'napcat[/\\\\]watchdog\\.mjs' } | ForEach-Object { $_.ProcessId }",
  ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  return String(r.stdout ?? '').trim().length > 0;
}

// 写/刷新告警文件：每次失联轮次重写（持续分钟数递增）。watchdogAlive 三态：true=在跑
//（watchdog 会自愈，文件提示等它）/ false=不在（必须手动）/ null=探测失败（按未知写）
export function writeNapcatAlarm(rootDir, { sinceTs, fails, watchdogAlive: wd, now = Date.now() }) {
  const mins = Math.max(1, Math.round((now - sinceTs) / 60_000));
  // rootDir 是适配器目录（fish-adapter/），napcat 在包根（它的上一级）——2026-11-29 端到端实测
  // 抓到的文案 bug：写成了 fish-adapter\napcat\，用户照着会双击到不存在的文件
  const napcatDir = join(dirname(rootDir), 'napcat');
  const wdLine = wd === true
    ? 'watchdog 守护进程：在运行——它会在约 2 分钟内自动拉起 NapCat，稍等即可；若 10 分钟还没恢复，按下面第 2 步手动来'
    : wd === false
      ? 'watchdog 守护进程：不在运行 ⚠️（守护者也不在了，没人会自动拉起 NapCat——下面第 2 步必须手动做）'
      : 'watchdog 守护进程：状态未知（探测失败），按"不在运行"处理最稳妥';
  const body = [
    '⚠️ NapCat 失联告警（此文件由适配器自动维护，恢复后自动删除）',
    '',
    `鱼（NapCat）已持续约 ${mins} 分钟无响应（健康检查连续失败 ${fails} 轮）。`,
    '适配器还活着并在继续重试，但收不到任何群消息——她现在是"聋"的，群里说话她听不见。',
    '',
    wdLine,
    '',
    '建议：',
    '1. 若是你主动重启/关闭了 NapCat：忽略本告警，NapCat 恢复后本文件自动删除',
    `2. 双击 ${join(napcatDir, '鱼上线.cmd')} 拉起全家桶`,
    '3. 若拉起后又无声消失：检查杀软（火绒/360）是否拦截——它们会静默杀进程（无弹窗无日志），',
    `   把 ${napcatDir} 与适配器目录加入杀软信任区后再拉起`,
    '',
    `告警刷新时间：${new Date(now).toLocaleString('zh-CN', { hour12: false })}`,
  ].join('\n');
  writeFileSync(alarmFilePath(rootDir), body, 'utf8');
}

// 恢复时清除：文件存在并删除返回 true（调用方据此打一条"告警已撤"日志），本来就没有返回 false
export function clearNapcatAlarm(rootDir) {
  const p = alarmFilePath(rootDir);
  if (!existsSync(p)) return false;
  try { rmSync(p); return true; } catch { return false; }
}
