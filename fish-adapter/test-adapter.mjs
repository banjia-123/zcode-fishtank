// D6/专项债补盲：adapter.mjs 主入口集成测试（此前零覆盖——lib/wake 层全测了，装配层裸奔）
// 覆盖：A4 配置形状 fail-fast（坏 config 拒绝启动）/ boot 后 /health /stats 契约 /
//       /outbound/test 鉴权闸。子进程跑真 adapter，无巡逻的最轻装配（无外部模型子进程），
//       WS 指向无人端口（重连日志无碍 boot——顺带锁定了这个容错事实）。
//       AD6 试聊台经假模型端点（2026-12-25 起只走直连）；AD7 唤醒直连（glmDirect.enabled + fake 智谱端点）；
//       AD8 主人专属联网搜索（2026-12-19）：真消息走 入口 → 攒批 → 唤醒 全链路（fake-napcat.mjs 当 NapCat），
//       验证"哪一轮的请求带工具"，另测启动判定与 /stats.patrol.search。
// 跑法：node test-adapter.mjs，退出码 0 = 全过
import { STATE_ROOT } from './test-setup.mjs';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get as httpGet } from 'node:http';

let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HERE = dirname(fileURLToPath(import.meta.url));
const ADAPTER = join(HERE, 'adapter.mjs');
const PORT = 3299; // 专用端口，避开生产 3200 与并行测试

const mkCfg = (over = {}) => ({
  onebot: { selfId: '10000', wsUrl: 'ws://127.0.0.1:39999', httpUrl: 'http://127.0.0.1:39999', accessToken: 't' },
  botName: '测试鱼',
  allow: { groups: ['100'], private: ['1'], allowAllWhenEmpty: false },
  ownerQQ: '1',
  listen: { port: PORT },
  console: { token: 'console-tok' },
  limits: { maxRepliesPerMessage: 2, maxProactivePerGroupPerMinute: 1, maxDailyTotal: 200 },
  ...over,
});

const spawnAdapter = (cfg) => {
  const env = { ...process.env, FISH_ADAPTER_ROOT: STATE_ROOT };
  // 带 --test-adapter-child 标记：restart-adapter.mjs 杀进程按 -notmatch 'test-adapter' 过滤，子串命中后测试子进程不被误杀（B6）
  return spawn(process.execPath, [ADAPTER, '--test-adapter-child'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
};

// —— AD1 配置形状 fail-fast（A4）：groups 缺失 → 拒绝启动，非零退出 ——
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), allow: { private: ['1'], allowAllWhenEmpty: false } }, null, 1));
  const p = spawnAdapter();
  let err = '';
  p.stderr.on('data', (d) => { err += d.toString(); });
  const code = await new Promise((r) => { p.on('exit', (c) => r(c)); setTimeout(() => r('timeout'), 8000); });
  ok(code !== 0 && code !== 'timeout', 'AD1a 坏 config（缺 allow.groups）拒绝启动（非零退出）', `exit=${code}`);
  ok(/必须为数组/.test(err), 'AD1b 报错点名白名单形状（fail-fast 提示）', err.slice(0, 120));
  p.kill();
}

// —— AD1b 限额形状 fail-fast（2026-11-29 审计中危②）：limits 缺失/坏值 → 拒绝启动 ——
{
  const cases = [
    [{ limits: undefined }, /limits\.maxRepliesPerMessage/, 'AD1c 整个 limits 缺失 → 拒绝启动（否则限额比较恒 false = fail-open）'],
    [{ limits: { maxRepliesPerMessage: 2, maxProactivePerGroupPerMinute: 1, maxDailyTotal: '400' } }, /maxDailyTotal/, 'AD1d maxDailyTotal 是字符串 → 拒绝启动'],
    [{ limits: { maxRepliesPerMessage: 2, maxProactivePerGroupPerMinute: 1, maxDailyTotal: 0 } }, /maxDailyTotal/, 'AD1e maxDailyTotal=0 → 拒绝启动（≥1）'],
    [{ limits: { maxRepliesPerMessage: 2, maxProactivePerGroupPerMinute: 1, maxDailyTotal: 400, maxSegments: 1.5 } }, /maxSegments/, 'AD1f 可选字段给了小数 → 拒绝启动'],
  ];
  for (const [over, re, name] of cases) {
    writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), ...over }, null, 1));
    const p = spawnAdapter();
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    const code = await new Promise((r) => { p.on('exit', (c) => r(c)); setTimeout(() => r('timeout'), 8000); });
    ok(code !== 0 && code !== 'timeout' && re.test(err), name, `exit=${code} err=${err.slice(0, 120)}`);
    p.kill();
  }
}

// —— AD1g 全量 limits（与部署区 config 同形，typingSecPerChar 是 0.15 这类小数）→ 合法 boot ——
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), limits: { ...mkCfg().limits, maxRepliesPerGroupPer5Min: 8, maxWindow5MinMs: 300000, maxSegments: 4, busyMaxSegments: 2, maxTotalChars: 150, typingSecPerChar: 0.15 } }, null, 1));
  const p = spawnAdapter();
  let bootErr = '';
  p.stderr.on('data', (d) => { bootErr += d.toString(); });
  const healthy = await (async () => {
    for (let i = 0; i < 33; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(500) });
        if (r.status === 200 && (await r.text()).trim() === 'ok') return true;
      } catch { /* 未起 */ }
      await sleep(300);
    }
    return false;
  })();
  ok(healthy, 'AD1g 全量 limits（含小数 typingSecPerChar）合法 boot', bootErr.slice(0, 120));
  p.kill();
}

// —— AD2-AD4 合法 boot + 端点契约 ——
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify(mkCfg(), null, 1));
  const p = spawnAdapter();
  let bootErr = '';
  p.stderr.on('data', (d) => { bootErr += d.toString(); });
  p.stdout.on('data', () => { /* boot 日志流（不关心内容） */ });

  // /health 轮询至就绪（WS 连不上只打日志不挡 boot——顺带锁定该容错）
  const healthy = await (async () => {
    for (let i = 0; i < 33; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(500) });
        if (r.status === 200 && (await r.text()).trim() === 'ok') return true;
      } catch { /* 未起 */ }
      await sleep(300);
    }
    return false;
  })();
  ok(healthy, 'AD2 合法 config boot 就绪（/health=ok，WS 无人端口不挡 boot）', bootErr.slice(0, 100));

  if (healthy) {
    // /stats 契约：控制台只读端点的结构
    const r3 = await fetch(`http://127.0.0.1:${PORT}/stats`);
    const j3 = await r3.json();
    ok(j3.ok === true && j3.pid > 0 && j3.mode === 'file-bridge' && j3.patrol?.enabled === false, 'AD3 /stats 结构（pid/mode/patrol.enabled）', JSON.stringify(j3).slice(0, 120));
    // 无巡逻链路 → quotas.wakes 为 null（合理降级）；says（出站额度）任何模式都有
    ok(j3.quotas?.says != null && j3.quotas?.wakes === null, 'AD3b /stats 额度快照：says 恒有、wakes 在无巡逻模式降级为 null', JSON.stringify(j3.quotas ?? null).slice(0, 100));

    // AD3c Host 头校验（防 DNS rebinding 读群号）：自定义 Host: evil.example.com → /stats 与 /health 都 403；Host: localhost:<port> 放行
    const httpGetHost = (p, hostHeader) => new Promise((resolve) => {
      const rq = httpGet({ host: '127.0.0.1', port: PORT, path: p, headers: { Host: hostHeader }, timeout: 2000 }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      rq.on('error', () => resolve(0));
    });
    const [evilStats, evilHealth, localStats] = await Promise.all([
      httpGetHost('/stats', 'evil.example.com'), httpGetHost('/health', 'evil.example.com:3200'), httpGetHost('/stats', `localhost:${PORT}`),
    ]);
    ok(evilStats === 403 && evilHealth === 403 && localStats === 200, 'AD3c /stats 与 /health 拒绝非环回 Host（403），放行 localhost', JSON.stringify({ evilStats, evilHealth, localStats }));

    // /outbound/test 鉴权闸：无 token → 403 E_TOKEN（不进出站链）
    const r4 = await fetch(`http://127.0.0.1:${PORT}/outbound/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j4 = await r4.json().catch(() => ({}));
    ok(r4.status === 403 && j4.code === 'E_TOKEN', 'AD4 /outbound/test 无 token 拒绝（403 E_TOKEN）', `${r4.status} ${JSON.stringify(j4).slice(0, 60)}`);
    // /chat-test 鉴权闸（试聊台）：无 token → 403；无巡逻时带 token → 409 E_NO_PATROL
    const r5 = await fetch(`http://127.0.0.1:${PORT}/chat-test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"message":"hi"}' });
    const j5 = await r5.json().catch(() => ({}));
    ok(r5.status === 403 && j5.code === 'E_TOKEN', 'AD5 /chat-test 无 token 拒绝（403 E_TOKEN）', `${r5.status}`);
    const r5b = await fetch(`http://127.0.0.1:${PORT}/chat-test`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-console-token': 'console-tok' }, body: '{"message":"hi"}' });
    const j5b = await r5b.json().catch(() => ({}));
    ok(r5b.status === 409 && j5b.code === 'E_NO_PATROL', 'AD5b 无巡逻（未启用 patrol）→ 409 E_NO_PATROL', `${r5b.status} ${JSON.stringify(j5b).slice(0, 80)}`);
  }
  p.kill();
  await sleep(200);
}

// —— AD6 试聊台正常往返（patrol + 假模型端点实例：3298 端口）+ 正式状态隔离断言 ——
{
  const { startFakeGlm, FAKE_KEY } = await import('./wake/fake-glm-server.mjs');
  const glm6 = await startFakeGlm();
  const PORT2 = 3298;
  const cfg6 = {
    ...mkCfg(),
    listen: { port: PORT2 },
    patrol: { enabled: true, batchWindowMs: 100, mustWindowMs: 50, minWakeIntervalMs: 0, maxDailyWakes: 1000, silentHours: null, wakeTimeoutMs: 30_000 },
    glmDirect: { enabled: true, baseUrl: glm6.baseUrl, apiKey: FAKE_KEY, model: 'GLM-5.3-Flash', reasoningEffort: 'low' },
  };
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify(cfg6, null, 1));
  const p6 = spawnAdapter();
  await (async () => {
    for (let i = 0; i < 33; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT2}/health`, { signal: AbortSignal.timeout(500) }); if (r.ok) return true; } catch { /* 未起 */ }
      await sleep(300);
    }
    return false;
  })();
  const wakeBefore = existsSync(join(STATE_ROOT, 'logs', 'wake.jsonl')) ? readFileSync(join(STATE_ROOT, 'logs', 'wake.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  const r6 = await fetch(`http://127.0.0.1:${PORT2}/chat-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-console-token': 'console-tok' },
    body: JSON.stringify({ history: [{ role: 'user', text: '在吗' }], message: 'FAKE:OK' }),
  });
  const j6 = await r6.json().catch(() => ({}));
  ok(r6.status === 200 && j6.ok === true && j6.reply === '好的' && j6.usage?.inputTokens === 12, 'AD6a 试聊往返：假模型端点回正文+usage', `${r6.status} ${JSON.stringify(j6).slice(0, 100)}`);
  ok(j6.modelMs != null && j6.modelMs >= 0, 'AD6b 返回 modelMs');
  const wakeAfter = existsSync(join(STATE_ROOT, 'logs', 'wake.jsonl')) ? readFileSync(join(STATE_ROOT, 'logs', 'wake.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  ok(wakeAfter === wakeBefore, 'AD6c 隔离：试聊不写正式 wake.jsonl（绕过 safe 账本）', `before=${wakeBefore} after=${wakeAfter}`);
  const ctLog = existsSync(join(STATE_ROOT, 'logs', 'chat-test.jsonl')) ? readFileSync(join(STATE_ROOT, 'logs', 'chat-test.jsonl'), 'utf8').trim().split('\n').length : 0;
  ok(ctLog >= 1, 'AD6d 独立留痕 chat-test.jsonl 有记录', `lines=${ctLog}`);
  p6.kill();
  await sleep(200);
  await glm6.close();
}

// —— AD7 直连（2026-12-12，智谱档）：glmDirect.enabled=true + fake 智谱端点（3297 端口实例）——
// 覆盖装配分支：传输层标识 / 试聊台走直连 / 探针通过且 usage 落隔离目录 / 日志不含 key /
// 启动校验 fail-closed（占位符 key、缺模型、非法档位）/ 未启用直连时 cliPath 仍必填（老行为不变）
{
  const PORT3 = 3297;
  const { startFakeGlm, FAKE_KEY } = await import('./wake/fake-glm-server.mjs');
  const glm = await startFakeGlm();
  const pat7 = { enabled: true, batchWindowMs: 100, mustWindowMs: 50, minWakeIntervalMs: 0, maxDailyWakes: 1000, silentHours: null, wakeTimeoutMs: 30_000 };
  const glm7 = { enabled: true, baseUrl: glm.baseUrl, apiKey: FAKE_KEY, model: 'GLM-5.3-Flash', reasoningEffort: 'low' };
  // 这个实例故意不给 patrol.cliPath——直连下它不再是适配器的必填项
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), listen: { port: PORT3 }, patrol: pat7, glmDirect: glm7 }, null, 1));
  const p7 = spawn(process.execPath, [ADAPTER], { env: { ...process.env, FISH_ADAPTER_ROOT: STATE_ROOT, FISH_SELFCHECK_DELAY_MS: '500' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out7 = '';
  p7.stdout.on('data', (d) => { out7 += d.toString(); });
  p7.stderr.on('data', (d) => { out7 += d.toString(); });
  await (async () => {
    for (let i = 0; i < 33; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT3}/health`, { signal: AbortSignal.timeout(500) }); if (r.ok) return true; } catch { /* 未起 */ }
      await sleep(300);
    }
    return false;
  })();
  const st7 = async () => (await fetch(`http://127.0.0.1:${PORT3}/stats`)).json();
  const s0 = await st7();
  ok(s0.patrol?.enabled === true && s0.patrol?.transport === 'direct', 'AD7a /stats：transport=direct（判断直连是否真生效看它，不看配置文件）', JSON.stringify(s0.patrol).slice(0, 160));
  ok(!('appServerAlive' in (s0.patrol ?? {})) && !('selfCheckModel' in (s0.patrol ?? {})) && !('toolsOk' in (s0.patrol ?? {})), 'AD7b /stats：旧链路的 appServerAlive / selfCheckModel / toolsOk 字段已移除', JSON.stringify(s0.patrol));
  const r7 = await fetch(`http://127.0.0.1:${PORT3}/chat-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-console-token': 'console-tok' },
    body: JSON.stringify({ message: 'FAKE:OK' }),
  });
  const j7 = await r7.json().catch(() => ({}));
  ok(r7.status === 200 && j7.ok === true && j7.reply === '好的' && j7.usage?.inputTokens === 12, 'AD7c 试聊台走直连：回正文 + 映射后的 usage', `${r7.status} ${JSON.stringify(j7).slice(0, 120)}`);
  // 探针启动 0.5s 后首跑：等它把结果写进 /stats
  let s1 = s0;
  for (let i = 0; i < 20; i++) { s1 = await st7(); if (s1.patrol?.direct?.ok != null) break; await sleep(300); }
  ok(s1.patrol?.direct?.ok === true && s1.patrol?.direct?.lastInputTokens === 12, 'AD7d 直连探针通过，输入 token 数进 /stats（直连后固定开销的直接量度）', JSON.stringify(s1.patrol?.direct));
  const tuPath = join(STATE_ROOT, 'state', 'task-usage.jsonl');
  const tu = existsSync(tuPath) ? readFileSync(tuPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  ok(tu.at(-1)?.kind === 'selfcheck' && tu.at(-1)?.usage?.inputTokens === 12, 'AD7e 探针 usage 落 task-usage.jsonl（kind 沿用 selfcheck），且落在隔离目录而不是源码目录', JSON.stringify(tu.at(-1)));
  ok(!out7.includes(FAKE_KEY), 'AD7f 启动与探针日志全文不含 key', `bytes=${out7.length}`);
  p7.kill();
  await sleep(200);
  await glm.close();

  // 启动校验（fail-closed）：每种坏配置都应非零退出、点名对应字段，且日志里不出现 key 的值
  const boot7 = async (over) => {
    writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), listen: { port: PORT3 }, patrol: pat7, ...over }, null, 1));
    const p = spawnAdapter();
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.stdout.on('data', (d) => { err += d.toString(); });
    const code = await new Promise((r) => { p.on('exit', (c) => r(c)); setTimeout(() => r('timeout'), 8000); });
    p.kill();
    return { code, err };
  };
  const SECRET7 = 'placeholder-key-should-not-print';
  {
    const { code, err } = await boot7({ glmDirect: { ...glm7, apiKey: '<智谱开放平台的APIKey>' } });
    ok(code !== 0 && code !== 'timeout' && /glmDirect\.apiKey/.test(err), 'AD7g key 是占位符 → 拒绝启动并点名 glmDirect.apiKey', `exit=${code} ${err.slice(0, 120)}`);
  }
  {
    const { code, err } = await boot7({ glmDirect: { ...glm7, model: '', apiKey: SECRET7 } });
    ok(code !== 0 && code !== 'timeout' && /glmDirect\.model/.test(err) && !err.includes(SECRET7), 'AD7h 缺 model → 拒绝启动，且报错不打印 key 的值', `exit=${code} ${err.slice(0, 120)}`);
  }
  {
    const { code, err } = await boot7({ glmDirect: { ...glm7, reasoningEffort: 'medium' } });
    ok(code !== 0 && code !== 'timeout' && /reasoningEffort/.test(err), 'AD7i 档位不在 low/high/max → 拒绝启动（拼错只会悄悄改风格，这里挡住）', `exit=${code} ${err.slice(0, 120)}`);
  }
  {
    const { code, err } = await boot7({ glmDirect: { ...glm7, enabled: false } });
    ok(code !== 0 && code !== 'timeout' && /glmDirect\.enabled/.test(err) && /旧链路/.test(err), 'AD7j glmDirect.enabled=false（旧链路残留）→ fail-closed 拒绝启动并点名', `exit=${code} ${err.slice(0, 120)}`);
  }

  // —— 多供应商（2026-12-12）：没写 provider 上报智谱；自定义档能启动并上报 custom，请求体只带最稳的三个字段
  //（对接的是"拒绝陌生参数"的严格端点）；自定义档不校验档位；它没有默认地址，不填就拒绝启动 ——
  ok(s0.patrol?.provider === 'zhipu', 'AD7k 配置里没写 provider → /stats 上报 zhipu（老配置的缺省）', JSON.stringify(s0.patrol).slice(0, 160));
  const glm2 = await startFakeGlm({ rejectFields: ['thinking', 'reasoning_effort', 'stream_options'] });
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...mkCfg(), listen: { port: PORT3 }, patrol: pat7, glmDirect: { ...glm7, baseUrl: glm2.baseUrl, provider: 'custom', model: 'any-model', reasoningEffort: 'whatever' } }, null, 1));
  const p8 = spawn(process.execPath, [ADAPTER], { env: { ...process.env, FISH_ADAPTER_ROOT: STATE_ROOT, FISH_SELFCHECK_DELAY_MS: '500' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let s2 = null;
  for (let i = 0; i < 30; i++) {
    try { s2 = await (await fetch(`http://127.0.0.1:${PORT3}/stats`, { signal: AbortSignal.timeout(600) })).json(); if (s2?.patrol?.direct?.ok != null) break; } catch { /* 未起 */ }
    await sleep(300);
  }
  ok(s2?.patrol?.transport === 'direct' && s2?.patrol?.provider === 'custom', 'AD7k 自定义档启动：/stats 上报 provider=custom', JSON.stringify(s2?.patrol).slice(0, 160));
  ok(s2?.patrol?.direct?.ok === true && Object.keys(glm2.requests.at(-1)?.body ?? {}).sort().join(',') === 'messages,model,stream', 'AD7k 自定义档探针通过：请求体只有 model / stream / messages（严格端点没有拒绝）', `${JSON.stringify(s2?.patrol?.direct)} keys=${Object.keys(glm2.requests.at(-1)?.body ?? {}).join(',')}`);
  p8.kill();
  await sleep(200);
  {
    // 档位存的是随便写的值：自定义档不传档位，不影响启动（boot7 等不到退出 = 启动成功）
    const { code, err: e2 } = await boot7({ glmDirect: { ...glm7, baseUrl: glm2.baseUrl, provider: 'custom', reasoningEffort: 'medium' } });
    ok(code === 'timeout', 'AD7l 自定义档不校验档位（不传档位，存什么都不影响启动）', `exit=${code} ${e2.slice(0, 120)}`);
  }
  await glm2.close();
  {
    const { code, err: e2 } = await boot7({ glmDirect: { ...glm7, baseUrl: '', provider: 'custom' } });
    ok(code !== 0 && code !== 'timeout' && /glmDirect\.baseUrl/.test(e2), 'AD7m 自定义档没有默认地址：不填 baseUrl → 拒绝启动并点名', `exit=${code} ${e2.slice(0, 120)}`);
  }
}

// —— AD8 主人专属联网搜索（2026-12-19）：真消息走 入口 → 攒批 → 唤醒 全链路（fake-napcat.mjs 当 NapCat）——
// 验证的是"哪一轮的请求带工具"：主人独发的批次带，群友的不带，主人 @ 她但同批夹着群友的话也不带；
// 没授予的轮次即使供应商回了工具调用，搜索也一次都不会发出。另测启动判定（环境不满足 → 禁用并说明原因；
// 取值非法 → 拒绝启动）与 /stats.patrol.search。号全是 5 位假号
{
  const PORT4 = 3296;
  const { startFakeGlm, FAKE_KEY, FAKE_SEARCH_KEY } = await import('./wake/fake-glm-server.mjs');
  const { startFakeNapcat } = await import('./fake-napcat.mjs');
  // 假端点认两把密钥：对话的 FAKE_KEY、搜索专用的 FAKE_SEARCH_KEY（搜索与对话分家的用例要分清请求头带的是哪一把）
  const glm = await startFakeGlm({ acceptKeys: [FAKE_KEY, FAKE_SEARCH_KEY] });
  const ncat = await startFakeNapcat();
  const SELF = '30003', OWNER = '10001', OTHER = '20002', GROUP = '40004';
  const pond = join(STATE_ROOT, 'pond8');
  mkdirSync(pond, { recursive: true });
  // 窗口放宽到 400ms：两条接连推入的消息稳定落进同一批（AD8k 验证的就是同批）
  const pat8 = { enabled: true, batchWindowMs: 500, mustWindowMs: 400, minWakeIntervalMs: 0, maxDailyWakes: 1000, silentHours: null, wakeTimeoutMs: 30_000 };
  const glm8 = { enabled: true, baseUrl: glm.baseUrl, apiKey: FAKE_KEY, model: 'GLM-5.3-Flash', reasoningEffort: 'low' };
  const search8 = { enabled: true, baseUrl: glm.baseUrl.replace(/\/v4$/, '') + '/web_search', maxPerDay: 5, maxPerWake: 1 };
  const base8 = {
    ...mkCfg(),
    listen: { port: PORT4 },
    onebot: { selfId: SELF, wsUrl: ncat.wsUrl, httpUrl: ncat.baseUrl, accessToken: 't' },
    allow: { groups: [GROUP], private: [OWNER, OTHER], allowAllWhenEmpty: false },
    ownerQQ: OWNER,
    bridge: { mode: 'file', fishpondDir: pond.replace(/\\/g, '/') },
    patrol: pat8,
    glmDirect: glm8,
    search: search8,
  };
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify(base8, null, 1));
  // 探针推迟到 60s 后：它不带工具，混进来会让"这一轮的请求体"的断言对不上号
  const p9 = spawn(process.execPath, [ADAPTER], { env: { ...process.env, FISH_ADAPTER_ROOT: STATE_ROOT, FISH_SELFCHECK_DELAY_MS: '60000' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out9 = '';
  p9.stdout.on('data', (d) => { out9 += d.toString(); });
  p9.stderr.on('data', (d) => { out9 += d.toString(); });
  let s = null;
  for (let i = 0; i < 40; i++) {
    try { s = await (await fetch(`http://127.0.0.1:${PORT4}/stats`, { signal: AbortSignal.timeout(600) })).json(); if (s?.patrol?.napcatConnected) break; } catch { /* 未起 */ }
    await sleep(250);
  }
  ok(s?.patrol?.transport === 'direct' && s?.patrol?.napcatConnected === true, 'AD8a 适配器连上假 NapCat（消息入口就绪）', JSON.stringify(s?.patrol && { t: s.patrol.transport, c: s.patrol.napcatConnected }));
  ok(s?.patrol?.search?.enabled === true && s?.patrol?.search?.usable === true && s?.patrol?.search?.reason === null && s?.patrol?.search?.today === 0, 'AD8b /stats.patrol.search：已启用、可用、今日 0 次', JSON.stringify(s?.patrol?.search));

  const WAKE = join(STATE_ROOT, 'logs', 'wake.jsonl');
  const TRACE = join(STATE_ROOT, 'logs', 'wake-trace.jsonl');
  const jsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const waitWake = async (n, ms = 12000) => { for (let i = 0; i < ms / 200; i++) { if (jsonl(WAKE).length >= n) return jsonl(WAKE); await sleep(200); } return jsonl(WAKE); };
  const searchReqs = () => glm.requests.filter((q) => q.path.endsWith('/web_search'));
  const chatReqs = () => glm.requests.filter((q) => q.path.endsWith('/chat/completions'));
  const noTools = (q) => !('tools' in q.body) && !('tool_choice' in q.body);

  let n0 = jsonl(WAKE).length;
  let c0 = chatReqs().length;
  ncat.groupMsg(OTHER, GROUP, 'FAKE:OK 在吗', SELF);
  let rows = await waitWake(n0 + 1);
  ok(rows[n0]?.result === 'sent' && !('searchGranted' in rows[n0]) && !('search' in rows[n0]), 'AD8c 群友 @ 她：唤醒记录没有"已授予"与搜索字段', JSON.stringify(rows[n0]));
  ok(chatReqs().length === c0 + 1 && noTools(chatReqs().at(-1)), 'AD8d 群友的轮次：请求体里没有工具（模型想搜也搜不了）', JSON.stringify(Object.keys(chatReqs().at(-1)?.body ?? {})));

  n0 = jsonl(WAKE).length;
  let sBefore = searchReqs().length;
  ncat.groupMsg(OTHER, GROUP, 'FAKE:TOOLCALL 帮我搜一下', SELF);
  rows = await waitWake(n0 + 1);
  ok(rows[n0]?.result === 'error' && /unexpected-toolcall/.test(rows[n0]?.error ?? '') && searchReqs().length === sBefore, 'AD8e 群友的轮次即使供应商回了工具调用：搜索一次都不发，这一轮按异常报错', JSON.stringify(rows[n0] && { r: rows[n0].result, e: rows[n0].error }));

  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  sBefore = searchReqs().length;
  ncat.groupMsg(OWNER, GROUP, 'FAKE:TOOLCALL 帮我查', SELF);
  rows = await waitWake(n0 + 1);
  const reqs = chatReqs().slice(c0);
  ok(rows[n0]?.result === 'sent' && rows[n0]?.searchGranted === true && rows[n0]?.search === 1, 'AD8f 主人 @ 她：唤醒记录标"已授予"，搜了 1 次', JSON.stringify(rows[n0] && { r: rows[n0].result, g: rows[n0].searchGranted, s: rows[n0].search }));
  ok(reqs.length === 2 && reqs[0]?.body?.tools?.[0]?.function?.name === 'web_search' && !('tool_choice' in reqs[0].body) && noTools(reqs[1]), 'AD8g 主人的轮次：第一段请求带 web_search 工具，第二段不带', JSON.stringify(reqs.map((q) => Object.keys(q.body))));
  const sq = searchReqs().at(-1);
  ok(searchReqs().length === sBefore + 1 && sq?.auth === `Bearer ${FAKE_KEY}` && sq?.body?.search_query === 'FAKE:OK 今天的新闻', 'AD8h 搜索请求真的发出去了：查询词是模型申请的那一个，带对话的同一把密钥', JSON.stringify(sq?.body));
  const tr = jsonl(TRACE).at(-1);
  ok(tr?.searchMeta?.[0]?.query === 'FAKE:OK 今天的新闻' && tr?.searchMeta?.[0]?.n === 2, 'AD8i trace 里留下查了什么、搜到几条（本机留痕，供事后核对）', JSON.stringify(tr?.searchMeta));
  ok(ncat.sends.some((x) => x.action === 'send_group_msg'), 'AD8j 她的回答照常经出站链路发进群', JSON.stringify(ncat.sends.map((x) => x.action)));

  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  sBefore = searchReqs().length;
  ncat.groupMsg(OTHER, GROUP, 'FAKE:OK 顺便说一句', SELF);
  ncat.groupMsg(OWNER, GROUP, 'FAKE:OK 帮我查', SELF);
  rows = await waitWake(n0 + 1);
  await sleep(600); // 给"万一分成两批"留出时间——分了就会多出一行，下面的断言会抓住
  rows = jsonl(WAKE);
  const mixedRows = rows.slice(n0);
  ok(mixedRows.length === 1 && mixedRows[0]?.msgs === 2 && !('searchGranted' in mixedRows[0]) && chatReqs().slice(c0).length === 1 && noTools(chatReqs().at(-1)) && searchReqs().length === sBefore, 'AD8k 主人 @ 她、但同批夹着群友的话：这轮不授予（严格口径），请求体没有工具', JSON.stringify(mixedRows.map((x) => [x.msgs, x.result, x.searchGranted])));

  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  sBefore = searchReqs().length;
  ncat.privateMsg(OWNER, 'FAKE:TOOLCALL 私聊查', SELF);
  rows = await waitWake(n0 + 1);
  ok(rows[n0]?.searchGranted === true && rows[n0]?.search === 1 && searchReqs().length === sBefore + 1 && chatReqs().slice(c0)[0]?.body?.tools?.[0]?.function?.name === 'web_search', 'AD8l 私聊里主人问她：授予，搜了 1 次', JSON.stringify(rows[n0] && [rows[n0].result, rows[n0].search]));

  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  sBefore = searchReqs().length;
  ncat.privateMsg(OTHER, 'FAKE:TOOLCALL 我也要搜', SELF);
  rows = await waitWake(n0 + 1);
  ok(rows[n0]?.result === 'error' && !('searchGranted' in rows[n0]) && searchReqs().length === sBefore && chatReqs().slice(c0).every(noTools), 'AD8m 私聊白名单里的别人让她搜：请求里没有工具，搜索一次都不发', JSON.stringify(rows[n0] && [rows[n0].result, rows[n0].error]));

  s = await (await fetch(`http://127.0.0.1:${PORT4}/stats`)).json();
  ok(s?.patrol?.search?.today === 2 && s?.patrol?.search?.lastError === null, 'AD8n /stats.patrol.search.today 报今日已搜 2 次', JSON.stringify(s?.patrol?.search));

  // —— 搜索接口回"余额不足"（2026-12-19 第一次真用就撞上）：她拿到能转述的原因；额度不扣；之后暂停，
  // 下一轮主人消息退化成普通轮次（不带工具、一次请求）——
  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  sBefore = searchReqs().length;
  ncat.groupMsg(OWNER, GROUP, 'FAKE:TOOLCALL_NOBAL 帮我查', SELF);
  rows = await waitWake(n0 + 1);
  const trN = jsonl(TRACE).at(-1);
  ok(rows[n0]?.searchGranted === true && rows[n0]?.search === undefined && trN?.searchMeta?.[0]?.category === 'account' && trN?.searchMeta?.[0]?.reason === 'error' && searchReqs().length === sBefore + 1, 'AD8x 搜索接口回余额不足：这一轮照常授予、真的去搜了；供应商没受理，唤醒记录不带搜索次数（额度没扣）', JSON.stringify(trN?.searchMeta));
  const toolMsgN = chatReqs().slice(c0)[1]?.body?.messages?.find((m) => m.role === 'tool');
  ok(chatReqs().slice(c0).length === 2 && typeof toolMsgN?.content === 'string' && toolMsgN.content.includes('余额不足') && !toolMsgN.content.includes('429') && toolMsgN.content.includes('不要编造'), 'AD8x 她拿到的是"没搜成 + 余额不足要充值"，不是接口状态码，并且被叮嘱不要编造', String(toolMsgN?.content).slice(0, 60));
  s = await (await fetch(`http://127.0.0.1:${PORT4}/stats`)).json();
  ok(s?.patrol?.search?.paused === true && s?.patrol?.search?.lastKind === 'account' && s?.patrol?.search?.today === 2 && /暂停到/.test(s?.patrol?.search?.pauseReason ?? '') && /余额不足/.test(s?.patrol?.search?.pauseReason ?? ''), 'AD8y /stats.patrol.search：已暂停、写明到几点与原因、今日仍是 2 次', JSON.stringify(s?.patrol?.search));
  n0 = jsonl(WAKE).length;
  c0 = chatReqs().length;
  ncat.groupMsg(OWNER, GROUP, 'FAKE:OK 再查一次', SELF);
  rows = await waitWake(n0 + 1);
  ok(rows[n0]?.result === 'sent' && !('searchGranted' in rows[n0]) && chatReqs().slice(c0).length === 1 && noTools(chatReqs().at(-1)) && searchReqs().length === sBefore + 1, 'AD8z 暂停期主人再让她查：退化成普通轮次——不带工具、只发一次请求、搜索接口零请求', JSON.stringify([rows[n0]?.result, chatReqs().slice(c0).length]));

  // —— 设定回声（2026-12-19，搜索第一轮出的）：回复里原样出现人格要求句 → 打回重写；发进群的话里没有它 ——
  writeFileSync(join(pond, 'persona.md'), '你是测试鱼。\n\n- 极简，结论甩最前；按句分行，短即正义。\n', 'utf8');
  n0 = jsonl(WAKE).length;
  const sentBefore = ncat.sends.length;
  ncat.groupMsg(OWNER, GROUP, 'FAKE:ECHO 说说', SELF);
  await waitWake(n0 + 2); // 首调 + 打回重写各一行
  await sleep(600);
  rows = jsonl(WAKE).slice(n0);
  const sentTexts = ncat.sends.slice(sentBefore).map((x) => JSON.stringify(x.params?.message ?? x.params ?? ''));
  ok(rows.length === 2 && rows.some((x) => String(x.batchId ?? '').endsWith('-rw')) && sentTexts.length >= 1 && sentTexts.every((t) => !t.includes('短即正义')) && sentTexts.some((t) => t.includes('改好的那一句话')), 'AD8w 回复里带着人格要求句：被打回重写，发进群的只有改好的那句', JSON.stringify({ rows: rows.map((x) => [String(x.batchId), x.result]), sent: sentTexts }));
  const auditPath = join(STATE_ROOT, 'logs', 'audit.log');
  const auditTail = existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').at(-1) : '';
  ok(/\[echo\] rule=rule-echo/.test(auditTail) && !auditTail.includes('短即正义') && !auditTail.includes('要说的话'), 'AD8w 审计留了 rule-echo 的规则名与指纹，不含原文', auditTail.slice(0, 80));
  ok(!out9.includes(FAKE_KEY), 'AD8o 启动与唤醒日志全文不含 key', `bytes=${out9.length}`);
  p9.kill();
  await sleep(300);

  // —— 搜索与对话分家（2026-12-19 晚）：换一份搜索配置再起一个长驻进程，推真实消息走全程 ——
  const live8 = async (over) => {
    writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...base8, ...over }, null, 1));
    const p = spawn(process.execPath, [ADAPTER], { env: { ...process.env, FISH_ADAPTER_ROOT: STATE_ROOT, FISH_SELFCHECK_DELAY_MS: '60000' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    p.stdout.on('data', (d) => { buf += d.toString(); });
    p.stderr.on('data', (d) => { buf += d.toString(); });
    let st = null;
    for (let i = 0; i < 40; i++) {
      try { st = await (await fetch(`http://127.0.0.1:${PORT4}/stats`, { signal: AbortSignal.timeout(600) })).json(); if (st?.patrol?.napcatConnected) break; } catch { /* 未起 */ }
      await sleep(250);
    }
    return { st, text: () => buf, stats: async () => (await fetch(`http://127.0.0.1:${PORT4}/stats`)).json(), stop: async () => { p.kill(); await sleep(300); } };
  };
  const dsUrl8 = glm.baseUrl.replace(/\/v4$/, '') + '/tools/search';
  const mcpUrl8 = glm.baseUrl.replace(/\/v4$/, '') + '/mcp';
  const dsReqs = () => glm.requests.filter((q) => q.path.endsWith('/tools/search'));
  const mcpReqs = () => glm.requests.filter((q) => q.path.endsWith('/mcp'));
  {
    // 对话智谱、搜索 DeepSeek、单独一把搜索密钥
    const live = await live8({ search: { enabled: true, provider: 'deepseek', apiKey: FAKE_SEARCH_KEY, baseUrl: dsUrl8, maxPerDay: 50, maxPerWake: 1 } });
    ok(live.st?.patrol?.search?.usable === true && live.st?.patrol?.search?.provider === 'deepseek' && live.st?.patrol?.search?.keySource === 'search', 'AD8aa 对话智谱 + 搜索 DeepSeek + 独立密钥：启动即启用，/stats 报走 DeepSeek、密钥是独立配的', JSON.stringify(live.st?.patrol?.search));
    n0 = jsonl(WAKE).length;
    const cB = chatReqs().length;
    const sB = dsReqs().length;
    ncat.groupMsg(OWNER, GROUP, 'FAKE:TOOLCALL 帮我查', SELF);
    rows = await waitWake(n0 + 1);
    const chats = chatReqs().slice(cB);
    const dsq = dsReqs().at(-1);
    ok(rows[n0]?.result === 'sent' && rows[n0]?.search === 1 && chats.length === 2 && chats.every((q) => q.auth === `Bearer ${FAKE_KEY}`), 'AD8bb 对话的两段请求带的仍是对话密钥', JSON.stringify(chats.map((q) => q.auth === `Bearer ${FAKE_KEY}`)));
    ok(dsReqs().length === sB + 1 && dsq?.auth === `Bearer ${FAKE_SEARCH_KEY}` && dsq?.body?.query === 'FAKE:OK 今天的新闻' && dsq?.body?.need_content === false && dsq?.body?.count === 5, 'AD8cc 搜索请求发往 DeepSeek 形态的端点，带的是搜索密钥', JSON.stringify(dsq?.body));
    ok(!live.text().includes(FAKE_SEARCH_KEY) && !live.text().includes(FAKE_KEY), 'AD8dd 日志全文不含两把密钥中的任何一把', `bytes=${live.text().length}`);
    await live.stop();
  }
  {
    // 编码套餐（MCP）：没填独立密钥，对话也是智谱 → 沿用对话密钥
    const live = await live8({ search: { enabled: true, provider: 'zhipu-mcp', baseUrl: mcpUrl8, maxPerDay: 50, maxPerWake: 1 } });
    ok(live.st?.patrol?.search?.usable === true && live.st?.patrol?.search?.provider === 'zhipu-mcp' && live.st?.patrol?.search?.keySource === 'chat', 'AD8ee 选编码套餐（没填独立密钥，对话也是智谱）：启用，密钥沿用对话的', JSON.stringify(live.st?.patrol?.search));
    n0 = jsonl(WAKE).length;
    let mB = mcpReqs().length;
    ncat.groupMsg(OWNER, GROUP, 'FAKE:TOOLCALL 帮我查', SELF);
    rows = await waitWake(n0 + 1);
    const m1 = mcpReqs().slice(mB);
    ok(rows[n0]?.result === 'sent' && rows[n0]?.search === 1 && m1.length === 3 && m1.map((q) => q.body?.method).join(',') === 'initialize,notifications/initialized,tools/call' && m1.every((q) => q.auth === `Bearer ${FAKE_KEY}`), 'AD8ff 她申请一次搜索：适配器走完握手、通知、调用三步，带的都是对话密钥', JSON.stringify(m1.map((q) => q.body?.method)));
    ok(m1[1]?.session != null && m1[2]?.session === m1[1]?.session && m1[2]?.body?.params?.name === 'webSearchStd', 'AD8gg 会话头带回，调的是默认的标准版', JSON.stringify(m1.map((q) => [q.session != null, q.body?.params?.name])));
    // 编码套餐网关回"账户已欠费"（HTTP 500 + 纯文本）：归账户类，额度不扣，搜索暂停。
    // 计数文件是本组几个适配器进程共用的，今日已搜是累计值——断言"欠费前后不变"，不写死数字
    mB = mcpReqs().length;
    n0 = jsonl(WAKE).length;
    const todayBefore = (await live.stats())?.patrol?.search?.today;
    ncat.groupMsg(OWNER, GROUP, 'FAKE:TOOLCALL_NOBAL 帮我查', SELF);
    rows = await waitWake(n0 + 1);
    const st2 = await live.stats();
    ok(rows[n0]?.searchGranted === true && rows[n0]?.search === undefined && mcpReqs().length === mB + 3 && st2?.patrol?.search?.paused === true && st2?.patrol?.search?.lastKind === 'account' && /余额不足/.test(st2?.patrol?.search?.pauseReason ?? '') && st2?.patrol?.search?.today === todayBefore, 'AD8hh 编码套餐回"账户已欠费"：归账户类，额度不扣（今日计数不变），搜索暂停', JSON.stringify([rows[n0]?.searchGranted, st2?.patrol?.search?.lastKind, todayBefore, st2?.patrol?.search?.today, st2?.patrol?.search?.pauseReason]));
    ok(!live.text().includes(FAKE_KEY), 'AD8ii 日志全文不含密钥', `bytes=${live.text().length}`);
    await live.stop();
  }

  // —— 启动判定：环境不满足 → 不拒绝启动，搜索禁用并在 /stats 说明原因 ——
  const up8 = async (over) => {
    writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...base8, ...over }, null, 1));
    const p = spawnAdapter();
    let st = null;
    for (let i = 0; i < 40; i++) {
      try { st = await (await fetch(`http://127.0.0.1:${PORT4}/stats`, { signal: AbortSignal.timeout(600) })).json(); if (st?.ok) break; } catch { /* 未起 */ }
      await sleep(250);
    }
    p.kill();
    await sleep(300);
    return st;
  };
  let st = await up8({ glmDirect: { ...glm8, provider: 'custom' } });
  ok(st?.patrol?.transport === 'direct' && st?.patrol?.search?.enabled === true && st?.patrol?.search?.usable === false && /没有搜索接口/.test(st?.patrol?.search?.reason ?? ''), 'AD8p 自定义供应商没有搜索接口：不拒绝启动，搜索禁用并说明原因', JSON.stringify(st?.patrol?.search));
  st = await up8({ ownerQQ: '' });
  ok(st?.patrol?.search?.usable === false && /ownerQQ/.test(st?.patrol?.search?.reason ?? ''), 'AD8q 没填主人 QQ：搜索禁用并说明原因', JSON.stringify(st?.patrol?.search));
  st = await up8({ search: { enabled: false } });
  ok(st?.patrol?.search?.enabled === false && st?.patrol?.search?.usable === false, 'AD8r 没开搜索：/stats 如实报未启用', JSON.stringify(st?.patrol?.search));
  st = await up8({ search: undefined });
  ok(st?.patrol?.search?.enabled === false && st?.patrol?.search?.usable === false, 'AD8s 配置里没有 search 段：同未启用（老配置不受影响）', JSON.stringify(st?.patrol?.search));

  // —— 取值非法 → 拒绝启动（与档位校验同款）——
  const boot8 = async (over, re, name) => {
    writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ ...base8, ...over }, null, 1));
    const p = spawnAdapter();
    let err = '';
    p.stdout.on('data', (d) => { err += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    const code = await new Promise((r) => { p.on('exit', (c) => r(c)); setTimeout(() => r('timeout'), 8000); });
    p.kill();
    ok(code !== 0 && code !== 'timeout' && re.test(err) && !err.includes(FAKE_KEY) && !err.includes(FAKE_SEARCH_KEY), name, `exit=${code} ${err.slice(0, 120)}`);
  };
  await boot8({ search: { ...search8, maxPerDay: 0 } }, /search\.maxPerDay/, 'AD8t 每日上限越界 → 拒绝启动并点名');
  await boot8({ search: { ...search8, engine: 'search_pro_bing' } }, /search\.engine/, 'AD8u 引擎取值非法 → 拒绝启动并点名');
  await boot8({ search: { ...search8, baseUrl: 'http://example.com/web_search' } }, /search\.baseUrl/, 'AD8v 搜索地址不是 https 也不是本机 → 拒绝启动（密钥会发往这里）');
  // —— 搜索与对话分家：密钥来源与取值 ——
  st = await up8({ search: { ...search8, provider: 'deepseek', baseUrl: dsUrl8 } });
  ok(st?.patrol?.search?.usable === false && /search\.apiKey/.test(st?.patrol?.search?.reason ?? '') && st?.patrol?.search?.provider === 'deepseek', 'AD8jj 搜索选了 DeepSeek、对话是智谱、没填搜索密钥：不拒绝启动，搜索禁用并点名 search.apiKey；没生效时 /stats 也带着选的是哪家', JSON.stringify(st?.patrol?.search));
  st = await up8({ search: { ...search8, provider: 'deepseek', apiKey: FAKE_SEARCH_KEY, baseUrl: dsUrl8, engine: 'search_std' } });
  ok(st?.patrol?.search?.usable === true && st?.patrol?.search?.keySource === 'search', 'AD8kk 同上但填了密钥：启用；残留的智谱引擎名对没有引擎选项的 DeepSeek 搜索无害（不校验、不使用）', JSON.stringify(st?.patrol?.search));
  st = await up8({ search: { ...search8, provider: 'zhipu-mcp', baseUrl: mcpUrl8, engine: 'webSearchPro' } });
  ok(st?.patrol?.search?.usable === true && st?.patrol?.search?.provider === 'zhipu-mcp' && st?.patrol?.search?.keySource === 'chat', 'AD8ll 选编码套餐并选高阶版：启用，密钥沿用对话的', JSON.stringify(st?.patrol?.search));
  await boot8({ search: { ...search8, provider: 'nope' } }, /search\.provider/, 'AD8mm 搜索服务商写了不认识的值 → 拒绝启动并点名');
  await boot8({ search: { ...search8, provider: 'zhipu-mcp', baseUrl: mcpUrl8, engine: 'search_std' } }, /search\.engine/, 'AD8nn 编码套餐不认智谱普通接口的引擎名 → 拒绝启动并点名');
  await boot8({ search: { ...search8, provider: 'zhipu-mcp', baseUrl: mcpUrl8, engine: 'webSearchNope' } }, /search\.engine/, 'AD8oo 编码套餐的引擎名写错 → 拒绝启动并点名');
  await ncat.close();
  await glm.close();
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
