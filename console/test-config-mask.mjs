// 控制台配置接口的密钥打码测试（2026-12-12）：GET /api/config 是把整份 config 回给浏览器的唯一出口，
// 打码按路径硬编码（server.mjs 的 SECRET_PATHS）——config 新增任何 token/key/secret 字段都必须加进去，
// 否则密钥明文进响应体（2026-11-29 审计中危⑥的同类问题；glmDirect.apiKey 随唤醒直连加入）。
// 断言按通用规则：凡是字段名含 token/key/secret 的字符串值，出现在响应里只能是掩码——
// 下次新增密钥字段忘了打码会被这里抓住。
// 同一个文件还锁唤醒链路切换的落盘规则（控制台配置页的「唤醒链路」与「直连密钥」）：
//   · 开关、直连的模型与档位、密钥可以改；接口地址 baseUrl 不在白名单（403）
//   · 应用后的配置必须是适配器能启动的——切到直连要先有 key，切回经 ZCode 要有 patrol.cliPath
//   · 改了直连的密钥 / 模型 / 档位 / 开关，落盘前拿"应用后的"配置真调一次接口：应用后走直连的，不过就拒绝
// 做法：临时包根里放假 config，起一份真的 server.mjs（只听 127.0.0.1:3201），直连地址指向测试进程里起的
// 假端点（wake/fake-glm-server.mjs）——全程不出本机、不碰真密钥。3201 被占用（生产控制台在跑）时起不了
// 隔离实例，退而对现有实例只做 GET 通用断言，并明确标出隔离用例没跑。
// 跑法：node test-config-mask.mjs，退出码 0 = 全过
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { FAKE_KEY, startFakeGlm } from '../fish-adapter/wake/fake-glm-server.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = 'http://127.0.0.1:3201';
const MASK = '****';
const HDRS = { 'Content-Type': 'application/json', 'X-Fish-Console': '1' };

// 通用规则：config 对象里键名含 token/key/secret 的字符串值必须已是掩码（口径同出站的密钥值闸）
function leakedSecrets(obj, path = '', out = []) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const p = path ? `${path}.${k}` : k;
    if (v && typeof v === 'object') leakedSecrets(v, p, out);
    else if (typeof v === 'string' && v !== '' && /token|key|secret/i.test(k) && v !== MASK) out.push(p);
  }
  return out;
}
const portFree = () => new Promise((r) => {
  const s = net.createServer();
  s.once('error', () => r(false));
  s.listen(3201, '127.0.0.1', () => s.close(() => r(true)));
});
const getConfig = async () => {
  const r = await fetch(`${BASE}/api/config`);
  return (await r.json())?.data ?? null;
};
const call = async (path, method, body) => {
  const r = await fetch(`${BASE}/api${path}`, { method, headers: HDRS, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

if (!(await portFree())) {
  // 生产控制台在跑：只读 GET，不发任何写请求
  const res = await fetch(`${BASE}/api/config`).catch(() => null);
  const body = await res?.json().catch(() => null);
  const cfgNow = body?.data?.config ?? body?.config ?? null;
  ok(res?.status === 200 && !!cfgNow, 'CM0 现有控制台实例的 /api/config 可读', `status=${res?.status}`);
  if (cfgNow) ok(leakedSecrets(cfgNow).length === 0, 'CM1 通用规则：现有实例的响应里没有未打码的 token/key/secret 值', `泄露字段：${leakedSecrets(cfgNow).join(', ') || '无'}`);
  console.log('  － 隔离用例（CM2 起）没跑：3201 被占用，起不了隔离实例。要跑全套请先关控制台。');
} else {
  const root = mkdtempSync(join(tmpdir(), 'fish-console-mask-'));
  const CFG_FILE = join(root, 'fish-adapter', 'config.json');
  const S = { access: 'fake-access-token-AAAAAAAA1111', console: 'fake-console-token-BBBBBB2222' };
  const CLI = '/fake/zcode.cjs'; // 假路径：服务端只查有没有填，不去碰它
  const KEY2 = 'second-fake-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ1'; // 阶段 D 换密钥用
  const WRONG = 'wrong-key-0000000000000000000000'; // 阶段 D 填错的密钥
  const fake = await startFakeGlm({ acceptKeys: [FAKE_KEY, KEY2], models: ['GLM-5.3-Flash', 'GLM-5.3'] });
  const baseCfg = (over = {}) => ({
    botName: '测试鱼',
    onebot: { accessToken: S.access },
    console: { token: S.console },
    glmDirect: { enabled: true, baseUrl: fake.baseUrl, apiKey: FAKE_KEY, model: 'GLM-5.3-Flash', reasoningEffort: 'low' },
    patrol: { enabled: true, cliPath: CLI },
    ...over,
  });
  let child = null;
  let errText = '';
  // 写假 config → 起隔离实例 → 等 /api/config 可读
  const boot = async (cfg) => {
    writeFileSync(CFG_FILE, JSON.stringify(cfg), 'utf8');
    errText = '';
    child = spawn(process.execPath, [join(root, 'console', 'server.mjs')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.on('data', (d) => { errText += d.toString(); });
    let data = null;
    for (let i = 0; i < 30 && !data; i++) {
      await sleep(250);
      const r = await fetch(`${BASE}/api/config`, { signal: AbortSignal.timeout(800) }).catch(() => null);
      if (r?.status === 200) data = (await r.json().catch(() => null))?.data ?? null;
    }
    return data;
  };
  const stop = async () => {
    child?.kill();
    child = null;
    for (let i = 0; i < 20 && !(await portFree()); i++) await sleep(150);
  };
  // 隔离实例发出的实测请求：最后一条 + 条数
  const sent = () => fake.requests.length;
  const last = () => fake.requests[fake.requests.length - 1];
  const leak = (text, key) => String(text).includes(key);
  const brief = (r) => `${r.status} ${JSON.stringify(r.json).slice(0, 420)}`;
  try {
    mkdirSync(join(root, 'console'));
    mkdirSync(join(root, 'fish-adapter', 'lib'), { recursive: true });
    mkdirSync(join(root, 'fish-adapter', 'wake'), { recursive: true });
    for (const f of ['server.mjs', 'chat-slices.mjs', 'task-guard.mjs']) copyFileSync(join(HERE, f), join(root, 'console', f));
    // 控制台落盘前的实测复用适配器的直连客户端（与唤醒同一种请求）：隔离实例要带上它和它的依赖
    copyFileSync(join(HERE, '..', 'fish-adapter', 'lib', 'placeholder.mjs'), join(root, 'fish-adapter', 'lib', 'placeholder.mjs'));
    copyFileSync(join(HERE, '..', 'fish-adapter', 'lib', 'util.mjs'), join(root, 'fish-adapter', 'lib', 'util.mjs'));
    copyFileSync(join(HERE, '..', 'fish-adapter', 'wake', 'direct.mjs'), join(root, 'fish-adapter', 'wake', 'direct.mjs'));

    // ── 阶段 A：密钥与 cliPath 都齐，直连已启用 ──
    const data = await boot(baseCfg());
    const res = await fetch(`${BASE}/api/config`).catch(() => null);
    const raw = (await res?.text().catch(() => '')) ?? '';
    ok(res?.status === 200 && !!data?.config, 'CM2 隔离实例启动，/api/config 返回 200 与配置', `status=${res?.status} ${errText.slice(0, 200)}`);
    if (data?.config) {
      const c = data.config;
      ok(['onebot.accessToken', 'console.token', 'glmDirect.apiKey'].every((p) => (data.maskedPaths ?? []).includes(p)), 'CM3 maskedPaths 列出三个密钥路径（含直连的 glmDirect.apiKey）', JSON.stringify(data.maskedPaths));
      ok(c.onebot?.accessToken === MASK && c.console?.token === MASK && c.glmDirect?.apiKey === MASK, 'CM4 三个密钥字段在响应里都是掩码', JSON.stringify({ a: c.onebot?.accessToken, b: c.console?.token, g: c.glmDirect?.apiKey }));
      ok(!raw.includes(S.access) && !raw.includes(S.console) && !raw.includes(FAKE_KEY), 'CM5 响应全文不含任何一个密钥的值');
      ok(c.botName === '测试鱼' && c.glmDirect?.enabled === true && c.glmDirect?.model === 'GLM-5.3-Flash' && c.glmDirect?.baseUrl === fake.baseUrl, 'CM6 非密钥字段原样返回（直连开关、模型、地址）', JSON.stringify(c.glmDirect));
      ok(leakedSecrets(c).length === 0, 'CM7 通用规则：响应里没有未打码的 token/key/secret 值', `泄露字段：${leakedSecrets(c).join(', ') || '无'}`);

      // 接口地址：字段不在白名单 → 403，且文件没被写（密钥已改为可填，见阶段 D）
      for (const [name, field, val] of [['接口地址', 'glmDirect.baseUrl', 'https://attacker.invalid/v4']]) {
        const r = await call('/config', 'PATCH', { patch: { [field]: val }, baseVersion: data.baseVersion });
        ok(r.status === 403 && r.json.code === 'E_FORBIDDEN_POLICY', `CM8 通过控制台改直连${name} → 403（不在可编辑白名单）`, brief(r));
      }
      const after = (await getConfig())?.config;
      ok(after.glmDirect?.enabled === true && after.glmDirect?.apiKey === MASK && after.glmDirect?.baseUrl === fake.baseUrl, 'CM9 被拒的写请求没有改动配置文件', JSON.stringify(after.glmDirect));

      // 模型、档位、开关：可改，走和其它字段一样的两段式（应用后走直连 → 每次都先过实测）
      let n0 = sent();
      let r = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: (await getConfig()).baseVersion });
      const d10 = r.json.data?.diff ?? [];
      ok(r.status === 200 && sent() === n0 + 1 && d10.some((x) => x.path === 'glmDirect.model' && x.from === 'GLM-5.3-Flash' && x.to === 'GLM-5.3'), 'CM10 直连的模型可改：PATCH glmDirect.model → 200，diff 正确，发了一条实测', brief(r));
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'medium' }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 400 && r.json.code === 'E_BAD_PARAM', "CM11 直连档位不认 medium（只认 low / high / max）→ 400", brief(r));
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'max' }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 200 && (r.json.data?.warnings ?? []).some((w) => String(w).includes('max')), 'CM11 直连档位 max → 200，并带"更慢更贵"的警告', brief(r));

      // 切回经 ZCode：有 cliPath → 允许，并提醒要重启适配器（应用后不走直连，不发实测）
      n0 = sent();
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 200 && (r.json.data?.warnings ?? []).some((w) => String(w).includes('重启')) && sent() === n0, 'CM12 切回经 ZCode（cliPath 已填）→ 200，提醒重启适配器才切换，不发实测', brief(r));

      // 完整流程：预览 → 确认应用 → 文件值真的变了（预览本身不落盘）
      const pre = await getConfig();
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false, 'glmDirect.model': 'GLM-5.3' }, baseVersion: pre.baseVersion });
      const applied = await call('/config/apply', 'POST', { applyToken: r.json.data?.applyToken, patchHash: r.json.data?.patchHash });
      ok(applied.status === 200 && !!applied.json.data?.backupId, 'CM13 走完预览 → 应用：/api/config/apply 返回 200 与备份号', brief(applied));
      const onDisk = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(onDisk.glmDirect?.enabled === false && onDisk.glmDirect?.model === 'GLM-5.3' && onDisk.glmDirect?.apiKey === FAKE_KEY && onDisk.patrol?.cliPath === CLI, 'CM13 落盘的文件：开关切回、模型已改，密钥与 cliPath 原样', JSON.stringify(onDisk.glmDirect ?? onDisk));
    }
    await stop();

    // ── 阶段 B：密钥没填（空串 / 示例配置的占位符）→ 不许切到直连；格式不对的密钥在实测之前就被拒 ──
    // （写请求的限流桶每实例 10 个：每个阶段的写请求都控制在 10 个以内，撞上 429 是测试的问题不是功能的问题）
    for (const [name, keyVal] of [['空串', ''], ['占位符', '<智谱开放平台的APIKey>']]) {
      const d = await boot(baseCfg({ glmDirect: { enabled: false, baseUrl: fake.baseUrl, apiKey: keyVal, model: 'GLM-5.3-Flash', reasoningEffort: 'low' } }));
      const n0 = sent();
      let r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': true }, baseVersion: d?.baseVersion });
      ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && JSON.stringify(r.json).includes('glmDirect.apiKey'), `CM14 密钥是${name}时切到直连 → 400，点名 glmDirect.apiKey`, brief(r));
      ok(JSON.parse(readFileSync(CFG_FILE, 'utf8')).glmDirect?.enabled === false && sent() === n0, `CM14 密钥是${name}时被拒的切换没有改动文件，也没发实测`);
      if (name === '空串') {
        r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': '' }, baseVersion: d?.baseVersion });
        ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && String(r.json.message).includes('清空'), 'CM14 不允许用页面清空密钥 → 400', brief(r));
        for (const [shape, bad] of [['太短', 'short'], ['含空格', 'has space in it 00000000000000000000'], ['占位符', '<智谱开放平台的APIKey>']]) {
          r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': bad }, baseVersion: d?.baseVersion });
          ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && String(r.json.message).includes('格式') && !leak(JSON.stringify(r.json), bad), `CM14 ${shape}的密钥 → 400（格式不对），响应不回显它`, brief(r));
        }
        ok(sent() === n0, 'CM14 以上被拒的几次一条实测都没发', `sent ${sent() - n0}`);
      }
      await stop();
    }

    // ── 阶段 C：没有 patrol.cliPath → 不许切回经 ZCode；直连本身的模型照常可改 ──
    const dC = await boot(baseCfg({ patrol: { enabled: true } }));
    let rC = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: dC?.baseVersion });
    ok(rC.status === 400 && rC.json.code === 'E_BAD_PARAM' && JSON.stringify(rC.json).includes('patrol.cliPath'), 'CM15 没有 patrol.cliPath 时切回经 ZCode → 400，点名 patrol.cliPath', brief(rC));
    rC = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: dC?.baseVersion });
    ok(rC.status === 200, 'CM15 没有 patrol.cliPath 时改直连的模型 → 200（直连不需要 cliPath）', brief(rC));
    await stop();

    // ── 阶段 D：页面上填密钥 + 落盘前实测 ──
    const dD = await boot(baseCfg());
    ok(!!dD && Array.isArray(dD.glmModels) && dD.glmModels.some((m) => m.id === 'GLM-5.3-Flash' && Array.isArray(m.efforts) && m.efforts.includes('low')), 'CM16 /api/config 下发直连模型清单（含 GLM-5.3-Flash 与它支持的档位）', JSON.stringify(dD?.glmModels ?? null).slice(0, 150));
    // 不触直连字段的预览不发请求
    let n0 = sent();
    let r = await call('/config', 'PATCH', { patch: { botName: '测试鱼二号' }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && r.json.data?.probe === null && sent() === n0, 'CM17 没改直连字段的预览不发实测请求', brief(r));
    // 改档位：实测用的是"应用后"的配置
    n0 = sent();
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'high' }, baseVersion: dD.baseVersion });
    const L = last();
    ok(r.status === 200 && r.json.data?.probe?.ok === true && sent() === n0 + 1, 'CM18 改直连档位 → 实测通过，结果随预览返回', brief(r));
    ok(L?.auth === `Bearer ${FAKE_KEY}` && L?.body?.model === 'GLM-5.3-Flash' && L?.body?.reasoning_effort === 'high' && L?.body?.tools === undefined, 'CM18 实测请求 = 应用后的配置（密钥、模型、档位），并且不带工具', JSON.stringify({ authOk: L?.auth === `Bearer ${FAKE_KEY}`, model: L?.body?.model, effort: L?.body?.reasoning_effort }));
    ok(!leak(JSON.stringify(r.json), FAKE_KEY), 'CM18 预览响应全文不含密钥');
    // 填错的密钥：拒绝，文件不动，响应不带提交的密钥
    const fileBefore = readFileSync(CFG_FILE, 'utf8');
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': WRONG }, baseVersion: dD.baseVersion });
    ok(r.status === 400 && r.json.code === 'E_PROBE_FAILED' && String(r.json.message).includes('401') && String(r.json.message).includes('密钥'), 'CM19 填错的密钥 → 400，点名 401 与密钥无效', brief(r));
    ok(!leak(JSON.stringify(r.json), WRONG) && readFileSync(CFG_FILE, 'utf8') === fileBefore, 'CM19 被拒的预览：响应不带提交的密钥，配置文件一个字节没动');
    // 密钥框保持 **** = 不改（实测仍用已保存的密钥）。空串 / 太短 / 含空格的拒绝在阶段 B（那边的实例有富余的写请求额度）
    n0 = sent();
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': MASK, 'glmDirect.reasoningEffort': 'max' }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && !(r.json.data?.diff ?? []).some((x) => x.path === 'glmDirect.apiKey') && last()?.auth === `Bearer ${FAKE_KEY}` && sent() === n0 + 1, 'CM20 密钥框保持 **** → 不算修改，实测仍用已保存的密钥，只发了一条', brief(r));
    // 所选模型接口不认
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-Does-Not-Exist' }, baseVersion: dD.baseVersion });
    ok(r.status === 400 && r.json.code === 'E_PROBE_FAILED' && String(r.json.message).includes('模型'), 'CM22 选了接口不认的模型 → 400，点名模型', brief(r));
    // 换到标准档：提醒价格量级
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && r.json.data?.probe?.ok === true && (r.json.data?.warnings ?? []).some((w) => String(w).includes('Flash 档')), 'CM23 换到标准档模型 → 200，提醒输入价约为 Flash 档的 10 倍', brief(r));
    // 应用后仍经 ZCode：实测不过只警告，不拦
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false, 'glmDirect.apiKey': WRONG }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && r.json.data?.probe?.ok === false && (r.json.data?.warnings ?? []).some((w) => String(w).includes('没通过')) && last()?.auth === `Bearer ${WRONG}` && !leak(JSON.stringify(r.json), WRONG), 'CM24 应用后仍经 ZCode 时密钥实测不过 → 照常放行，只给警告；实测用的是提交的密钥', brief(r));
    // 换密钥的完整流程：预览（用新密钥实测）→ 应用 → 文件里是新密钥，读回来仍是掩码
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': KEY2 }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && r.json.data?.probe?.ok === true && last()?.auth === `Bearer ${KEY2}` && !leak(JSON.stringify(r.json), KEY2), 'CM25 换成另一把可用密钥 → 实测用的是新密钥并通过；响应不含新密钥', brief(r));
    const ap2 = await call('/config/apply', 'POST', { applyToken: r.json.data?.applyToken, patchHash: r.json.data?.patchHash });
    const disk2 = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
    const got2 = await getConfig();
    ok(ap2.status === 200 && disk2.glmDirect?.apiKey === KEY2 && disk2.glmDirect?.model === 'GLM-5.3-Flash' && disk2.glmDirect?.enabled === true, 'CM25 应用后：文件里是新密钥（明文，与手改等价），其余直连字段原样', JSON.stringify(disk2.glmDirect));
    ok(got2?.config?.glmDirect?.apiKey === MASK && !leak(JSON.stringify(got2), KEY2), 'CM25 应用后再读：密钥仍是掩码，新密钥没有出现在响应里');
    await stop();
  } finally {
    child?.kill();
    await fake.close().catch(() => {});
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
