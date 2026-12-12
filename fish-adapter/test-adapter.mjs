// D6/专项债补盲：adapter.mjs 主入口集成测试（此前零覆盖——lib/wake 层全测了，装配层裸奔）
// 覆盖：A4 配置形状 fail-fast（坏 config 拒绝启动）/ boot 后 /health /stats 契约 /
//       /outbound/test 鉴权闸。子进程跑真 adapter，无巡逻的最轻装配（不 spawn app-server），
//       WS 指向无人端口（重连日志无碍 boot——顺带锁定了这个容错事实）。
//       AD6 试聊台经 fake app-server；AD7 唤醒直连（glmDirect.enabled + fake 智谱端点，2026-12-12）。
// 跑法：node test-adapter.mjs，退出码 0 = 全过
import { STATE_ROOT } from './test-setup.mjs';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return spawn(process.execPath, [ADAPTER], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

// —— AD6 试聊台正常往返（patrol+fake 实例：3298 端口）+ 正式状态隔离断言 ——
{
  const PORT2 = 3298;
  const cfg6 = {
    ...mkCfg(),
    listen: { port: PORT2 },
    patrol: { enabled: true, cliPath: join(HERE, 'wake', 'fake-app-server.mjs'), batchWindowMs: 100, mustWindowMs: 50, minWakeIntervalMs: 0, maxDailyWakes: 1000, model: { providerId: 'fake', modelId: 'fake-model' }, silentHours: null, wakeTimeoutMs: 30_000 },
  };
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify(cfg6, null, 1));
  // persona 目录：fake 协议下 buildTestPrompt 读 personaDir（fishpondDir 回退包根 fishpond——测试环境无 → 降级空串不炸）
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
  ok(r6.status === 200 && j6.ok === true && j6.reply === 'OK' && j6.usage?.inputTokens === 1, 'AD6a 试聊往返：fake 模型回 OK+usage', `${r6.status} ${JSON.stringify(j6).slice(0, 100)}`);
  ok(j6.modelMs != null && j6.modelMs >= 0, 'AD6b 返回 modelMs');
  const wakeAfter = existsSync(join(STATE_ROOT, 'logs', 'wake.jsonl')) ? readFileSync(join(STATE_ROOT, 'logs', 'wake.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  ok(wakeAfter === wakeBefore, 'AD6c 隔离：试聊不写正式 wake.jsonl（绕过 safe 账本）', `before=${wakeBefore} after=${wakeAfter}`);
  const ctLog = existsSync(join(STATE_ROOT, 'logs', 'chat-test.jsonl')) ? readFileSync(join(STATE_ROOT, 'logs', 'chat-test.jsonl'), 'utf8').trim().split('\n').length : 0;
  ok(ctLog >= 1, 'AD6d 独立留痕 chat-test.jsonl 有记录', `lines=${ctLog}`);
  p6.kill();
  await sleep(200);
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
  ok(s0.patrol?.appServerAlive === null && s0.patrol?.selfCheckModel === null && s0.patrol?.toolsOk === true, 'AD7b /stats：直连下 appServerAlive / selfCheckModel 为 null，toolsOk 恒 true', JSON.stringify(s0.patrol));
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
    ok(code !== 0 && code !== 'timeout' && /patrol\.cliPath/.test(err), 'AD7j 直连未启用时 cliPath 仍必填（老行为一行不变）', `exit=${code} ${err.slice(0, 120)}`);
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

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
