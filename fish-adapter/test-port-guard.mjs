// 看门狗端口守护单测（2027-01-01 防控制台失联·环 1）：napcat/watchdog.mjs 的 tcpAliveOnce / createPortGuard。
// 守护规则：TCP 探测、连续 2 轮不通才算死、NapCat 不在线不拉、「手动关闭标记」在就不复活（只提示一次）、
// 拉起后冷却期内不探、恢复在线时记一条并清零。全部用临时端口（listen 0 取空闲端口）+ 假的拉起函数，
// 不碰 3000/3001/3200/3201 真端口，不读部署区 config.json——导入 watchdog.mjs 本身必须没有副作用
//（有副作用的话：仓库里没有 config.json 会被它 process.exit(1)，部署区里会真的起一个守护循环——PG8 抓这个）。
// v3.4（同日晚）：NapCat 仅鉴权失败（token 配错）时，pullOnAuthFail 的守护（控制台）照拉，适配器默认仍不拉；
//   NapCat 不在线时都不拉；手动关闭标记排在"鉴权失败也拉"前面（PG4c~e）。
import './test-setup.mjs';
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tcpAliveOnce, createPortGuard } from '../napcat/watchdog.mjs';

let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listenOn = (port) => new Promise((res, rej) => {
  const srv = net.createServer((s) => s.destroy());
  srv.once('error', rej);
  srv.listen(port, '127.0.0.1', () => res({ port: srv.address().port, close: () => new Promise((r) => srv.close(() => r())) }));
});

// 造一个守护：日志进数组、拉起只计数、冷却期缩到 80ms。返回的 t.server 起初在监听（= 进程活着），close() 后 = 进程死了
async function make(over = {}) {
  const logs = [];
  let spawned = 0;
  const server = await listenOn(0);
  const guard = createPortGuard({
    name: '测试台', port: server.port, napcatAlive: async () => 'alive', cooldownMs: 80,
    log: (m) => logs.push(m),
    spawnIt: () => { spawned += 1; },
    ...over,
  });
  return { guard, logs, port: server.port, spawned: () => spawned, server, close: () => server.close() };
}

const tmp = mkdtempSync(join(tmpdir(), 'fish-port-guard-'));
try {
  // ── tcpAliveOnce ──
  const live = await listenOn(0);
  ok(await tcpAliveOnce(live.port) === true, 'PG1a 有人监听的端口探活为 true');
  await live.close();
  ok(await tcpAliveOnce(live.port) === false, 'PG1b 刚关掉的端口探活为 false');
  ok(await tcpAliveOnce(1) === false, 'PG1c 连接被拒（系统端口 1）为 false，不抛错');

  // 在线：不记日志不拉起
  {
    const t = await make();
    await t.guard.check();
    ok(t.spawned() === 0 && t.logs.length === 0 && t.guard.state().failStreak === 0, 'PG2 端口活着：不拉起、不记日志');
    await t.close();
  }

  // 死亡：第一轮防抖不拉；第二轮 NapCat 在线才拉；冷却期内不再探；冷却后复位
  {
    const t = await make();
    await t.close();
    await t.guard.check();
    ok(t.spawned() === 0 && t.guard.state().failStreak === 1 && t.logs.includes(`测试台端口 ${t.port} 无响应（连续第 1 轮）`),
      'PG3a 第一轮不通只计数、不拉起（防抖）', JSON.stringify(t.logs));
    await t.guard.check();
    ok(t.spawned() === 1 && t.logs.includes('确认测试台死亡，拉起…') && t.guard.state().starting === true,
      'PG3b 第二轮仍不通且 NapCat 在线 → 拉起一次，进入冷却', JSON.stringify(t.logs));
    await t.guard.check();
    ok(t.spawned() === 1 && t.logs.filter((l) => l.includes('无响应')).length === 2, 'PG3c 冷却期内再探不拉起、不重复计数');
    await sleep(140);
    ok(t.logs.includes('测试台恢复检查') && t.guard.state().starting === false && t.guard.state().failStreak === 0,
      'PG3d 冷却结束记「恢复检查」并复位计数', JSON.stringify(t.logs));
  }

  // NapCat 不在线 / 鉴权失败：整机不可用，不拉
  for (const [verdict, tag] of [['dead', 'PG4a'], ['auth-fail', 'PG4b']]) {
    const t = await make({ napcatAlive: async () => verdict });
    await t.close();
    await t.guard.check();
    await t.guard.check();
    await t.guard.check();
    ok(t.spawned() === 0 && t.logs.includes('测试台无响应且 NapCat 不在线或鉴权失败——判定整机不可用，不拉'),
      `${tag} NapCat ${verdict} 时不拉起`, JSON.stringify(t.logs));
  }

  // v3.4：pullOnAuthFail（控制台传 true）在 NapCat 仅鉴权失败时照拉——日志先写明一句，再走正常拉起流程；第一轮照旧只防抖
  {
    const t = await make({ name: '控制台', napcatAlive: async () => 'auth-fail', pullOnAuthFail: true });
    await t.close();
    await t.guard.check();
    ok(t.spawned() === 0 && !t.logs.some((l) => l.includes('照拉')), 'PG4c 鉴权失败：第一轮仍只防抖计数，不拉起', JSON.stringify(t.logs));
    await t.guard.check();
    ok(t.spawned() === 1 && t.logs.includes('控制台无响应，NapCat 鉴权失败——控制台不依赖 NapCat 鉴权，照拉')
      && t.logs.includes('确认控制台死亡，拉起…') && !t.logs.includes('整机不可用，不拉'),
      'PG4c NapCat 鉴权失败 + pullOnAuthFail → 拉起一次；日志写明「照拉」，不写「整机不可用」', JSON.stringify(t.logs));
    await sleep(140);
  }

  // NapCat 不在线：pullOnAuthFail 也不拉（整机下线走 NapCat 流程），文案与旧版逐字一致
  {
    const t = await make({ name: '控制台', napcatAlive: async () => 'dead', pullOnAuthFail: true });
    await t.close();
    await t.guard.check();
    await t.guard.check();
    await t.guard.check();
    ok(t.spawned() === 0 && t.logs.includes('控制台无响应且 NapCat 不在线或鉴权失败——判定整机不可用，不拉')
      && !t.logs.some((l) => l.includes('照拉')), 'PG4d NapCat 不在线时 pullOnAuthFail 也不拉，文案与旧版逐字一致', JSON.stringify(t.logs));
  }

  // 手动关闭标记排在「鉴权失败也拉」前面：主人亲手关的控制台，token 配错也不复活
  {
    const marker = join(tmp, 'console-manual-stop-auth');
    writeFileSync(marker, '{"ts":"fake"}');
    const t = await make({ name: '控制台', napcatAlive: async () => 'auth-fail', pullOnAuthFail: true, manualStopPath: marker });
    await t.close();
    await t.guard.check();
    await t.guard.check();
    await t.guard.check();
    ok(t.spawned() === 0 && !t.logs.some((l) => l.includes('照拉')) && t.logs.filter((l) => l.includes('手动关闭标记——不拉起')).length === 1,
      'PG4e 手动关闭标记优先于「鉴权失败也拉」：不复活、只提示一次', JSON.stringify(t.logs));
  }

  // 手动关闭标记：不复活、只提示一次；标记删掉后下一轮就拉；恢复在线后再出现标记会再提示一次
  {
    const marker = join(tmp, 'console-manual-stop');
    const t = await make({ manualStopPath: marker });
    await t.close();
    writeFileSync(marker, '{"ts":"fake"}');
    await t.guard.check();
    await t.guard.check();
    await t.guard.check();
    const noted = t.logs.filter((l) => l.includes('手动关闭标记——不拉起')).length;
    ok(t.spawned() === 0 && noted === 1 && !t.logs.includes('确认测试台死亡，拉起…'),
      'PG5a 有「手动关闭标记」时不拉起，且只提示一次（不每轮刷）', JSON.stringify(t.logs));
    rmSync(marker, { force: true });
    await t.guard.check();
    ok(t.spawned() === 1, 'PG5b 标记删除（主人重新打开了）→ 下一轮按死亡流程拉起', String(t.spawned()));
    await sleep(140);
    // 端口恢复在线 → 清"已提示"与计数（拉起过的恢复不另记「恢复在线」——与旧版适配器守护一致，冷却末尾那句「恢复检查」就是收尾）；
    // 再次死亡 + 标记 → 再提示一次（新一轮关闭）
    const srv2 = await listenOn(t.port);
    await t.guard.check();
    ok(t.guard.state().failStreak === 0 && t.guard.state().manualNoted === false && !t.logs.includes('测试台恢复在线'),
      'PG5c 端口恢复在线 → 清零（拉起过的恢复不重复记「恢复在线」，与旧版一致）', JSON.stringify(t.logs));
    await srv2.close();
    writeFileSync(marker, '{"ts":"fake-2"}');
    await t.guard.check();
    await t.guard.check();
    const noted2 = t.logs.filter((l) => l.includes('手动关闭标记——不拉起')).length;
    ok(noted2 === 2 && t.spawned() === 1, 'PG5d 再次关闭（标记重现）→ 再提示一次，仍不拉起', JSON.stringify(t.logs));
  }

  // 瞬时抖动（一轮不通就恢复）：记「恢复在线」并清零，从头到尾不拉起
  {
    const t = await make();
    await t.close();
    await t.guard.check();
    const srv2 = await listenOn(t.port);
    await t.guard.check();
    ok(t.spawned() === 0 && t.logs.includes('测试台恢复在线') && t.guard.state().failStreak === 0, 'PG5e 一轮不通后恢复 → 记「恢复在线」、不拉起', JSON.stringify(t.logs));
    await srv2.close();
  }

  // 拉起函数抛错：记日志、照常进入冷却（不会把 watchdog 自己炸掉）
  {
    const t = await make({ spawnIt: () => { throw new Error('spawn ENOENT 假'); } });
    await t.close();
    await t.guard.check();
    await t.guard.check();
    ok(t.logs.includes('测试台拉起失败: spawn ENOENT 假') && t.guard.state().starting === true, 'PG6 拉起抛错被兜住并记日志', JSON.stringify(t.logs));
    await sleep(140);
  }

  // 日志文案与 2026-11-21 版适配器守护逐字一致（watchdog.log 里按这些句子 grep 的习惯不变；端口号是临时的）
  {
    const t = await make({ name: '适配器' });
    await t.close();
    await t.guard.check();
    const srv2 = await listenOn(t.port);
    await t.guard.check();
    await srv2.close();
    await t.guard.check();
    await t.guard.check();
    await sleep(140);
    const want = [`适配器端口 ${t.port} 无响应（连续第 1 轮）`, '适配器恢复在线', `适配器端口 ${t.port} 无响应（连续第 2 轮）`,
      '确认适配器死亡，拉起…', '适配器恢复检查'];
    // 「整机不可用，不拉」来自 NapCat 不在线的场景，这里 NapCat 一直在线不会出现——单独补一个场景核它
    ok(want.every((w) => t.logs.includes(w)), 'PG7 适配器守护的日志文案与旧版逐字一致（防抖 / 恢复在线 / 死亡拉起 / 恢复检查）', JSON.stringify(t.logs));
    const t2 = await make({ name: '适配器', napcatAlive: async () => 'dead' });
    await t2.close();
    await t2.guard.check();
    await t2.guard.check();
    ok(t2.logs.includes('适配器无响应且 NapCat 不在线或鉴权失败——判定整机不可用，不拉'), 'PG7b 「整机不可用，不拉」一句与旧版逐字一致', JSON.stringify(t2.logs));
  }

  // 导入无副作用的直接证据：所有冷却定时器都已触发完毕，此刻不该还有任何定时器活着——
  // 有则说明 watchdog.mjs 在导入时就起了 60s 守护循环
  {
    const timers = process.getActiveResourcesInfo().filter((k) => k === 'Timeout');
    ok(timers.length === 0, 'PG8 导入 watchdog.mjs 不产生后台定时器（守护循环只在直接执行时启动）', `活跃 Timeout 数=${timers.length}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
