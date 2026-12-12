// 控制台配置接口的密钥打码测试（2026-12-12）：GET /api/config 是把整份 config 回给浏览器的唯一出口，
// 打码按路径硬编码（server.mjs 的 SECRET_PATHS）——config 新增任何 token/key/secret 字段都必须加进去，
// 否则密钥明文进响应体（2026-11-29 审计中危⑥的同类问题；glmDirect.apiKey 随唤醒直连加入）。
// 断言按通用规则：凡是字段名含 token/key/secret 的字符串值，出现在响应里只能是掩码——
// 下次新增密钥字段忘了打码会被这里抓住。
// 同一个文件还锁唤醒链路切换的落盘规则（控制台配置页的「唤醒链路」）：开关、直连的模型与档位可以改，
// key 与接口地址不在白名单（403）；并且应用后的配置必须是适配器能启动的——切到直连要先有 key，
// 切回经 ZCode 要有 patrol.cliPath，否则 400、文件不动。
// 做法：临时包根里放假 config，起一份真的 server.mjs（只听 127.0.0.1:3201）。3201 被占用（生产控制台
// 在跑）时起不了隔离实例，退而对现有实例只做 GET 通用断言，并明确标出隔离用例没跑。
// 跑法：node test-config-mask.mjs，退出码 0 = 全过
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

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
  const S = { access: 'fake-access-token-AAAAAAAA1111', console: 'fake-console-token-BBBBBB2222', glm: 'fake-glm-direct-key-CCCCCCCC3333' };
  const CLI = '/fake/zcode.cjs'; // 假路径：服务端只查有没有填，不去碰它
  const baseCfg = (over = {}) => ({
    botName: '测试鱼',
    onebot: { accessToken: S.access },
    console: { token: S.console },
    glmDirect: { enabled: true, baseUrl: 'https://example.invalid/v4', apiKey: S.glm, model: 'GLM-5.3-Flash', reasoningEffort: 'low' },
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
  try {
    mkdirSync(join(root, 'console'));
    mkdirSync(join(root, 'fish-adapter', 'lib'), { recursive: true });
    for (const f of ['server.mjs', 'chat-slices.mjs', 'task-guard.mjs']) copyFileSync(join(HERE, f), join(root, 'console', f));
    copyFileSync(join(HERE, '..', 'fish-adapter', 'lib', 'placeholder.mjs'), join(root, 'fish-adapter', 'lib', 'placeholder.mjs'));

    // ── 阶段 A：密钥与 cliPath 都齐，直连已启用 ──
    const data = await boot(baseCfg());
    const res = await fetch(`${BASE}/api/config`).catch(() => null);
    const raw = (await res?.text().catch(() => '')) ?? '';
    ok(res?.status === 200 && !!data?.config, 'CM2 隔离实例启动，/api/config 返回 200 与配置', `status=${res?.status} ${errText.slice(0, 120)}`);
    if (data?.config) {
      const c = data.config;
      ok(['onebot.accessToken', 'console.token', 'glmDirect.apiKey'].every((p) => (data.maskedPaths ?? []).includes(p)), 'CM3 maskedPaths 列出三个密钥路径（含直连的 glmDirect.apiKey）', JSON.stringify(data.maskedPaths));
      ok(c.onebot?.accessToken === MASK && c.console?.token === MASK && c.glmDirect?.apiKey === MASK, 'CM4 三个密钥字段在响应里都是掩码', JSON.stringify({ a: c.onebot?.accessToken, b: c.console?.token, g: c.glmDirect?.apiKey }));
      ok(!raw.includes(S.access) && !raw.includes(S.console) && !raw.includes(S.glm), 'CM5 响应全文不含任何一个密钥的值');
      ok(c.botName === '测试鱼' && c.glmDirect?.enabled === true && c.glmDirect?.model === 'GLM-5.3-Flash' && c.glmDirect?.baseUrl === 'https://example.invalid/v4', 'CM6 非密钥字段原样返回（直连开关、模型、地址）', JSON.stringify(c.glmDirect));
      ok(leakedSecrets(c).length === 0, 'CM7 通用规则：响应里没有未打码的 token/key/secret 值', `泄露字段：${leakedSecrets(c).join(', ') || '无'}`);

      // key 与接口地址：字段不在白名单 → 403，且文件没被写
      for (const [name, field, val] of [['key', 'glmDirect.apiKey', 'attacker-key-0000000000'], ['接口地址', 'glmDirect.baseUrl', 'https://attacker.invalid/v4']]) {
        const r = await call('/config', 'PATCH', { patch: { [field]: val }, baseVersion: data.baseVersion });
        ok(r.status === 403 && r.json.code === 'E_FORBIDDEN_POLICY', `CM8 通过控制台改直连${name} → 403（不在可编辑白名单）`, `${r.status} ${JSON.stringify(r.json).slice(0, 100)}`);
      }
      const after = (await getConfig())?.config;
      ok(after.glmDirect?.enabled === true && after.glmDirect?.apiKey === MASK && after.glmDirect?.baseUrl === 'https://example.invalid/v4', 'CM9 被拒的写请求没有改动配置文件', JSON.stringify(after.glmDirect));

      // 开关、模型、档位：可改，走和其它字段一样的两段式
      let r = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: (await getConfig()).baseVersion });
      const d10 = r.json.data?.diff ?? [];
      ok(r.status === 200 && d10.some((x) => x.path === 'glmDirect.model' && x.from === 'GLM-5.3-Flash' && x.to === 'GLM-5.3'), 'CM10 直连的模型可改：PATCH glmDirect.model → 200，diff 正确', `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'medium' }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 400 && r.json.code === 'E_BAD_PARAM', "CM11 直连档位不认 medium（只认 low / high / max）→ 400", `${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'max' }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 200 && (r.json.data?.warnings ?? []).some((w) => String(w).includes('max')), 'CM11 直连档位 max → 200，并带"更慢更贵"的警告', `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);

      // 切回经 ZCode：有 cliPath → 允许，并提醒要重启适配器
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 200 && (r.json.data?.warnings ?? []).some((w) => String(w).includes('重启')), 'CM12 切回经 ZCode（cliPath 已填）→ 200，并提醒重启适配器才切换', `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);

      // 完整流程：预览 → 确认应用 → 文件值真的变了（预览本身不落盘）
      const pre = await getConfig();
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false, 'glmDirect.model': 'GLM-5.3' }, baseVersion: pre.baseVersion });
      const applied = await call('/config/apply', 'POST', { applyToken: r.json.data?.applyToken, patchHash: r.json.data?.patchHash });
      ok(applied.status === 200 && !!applied.json.data?.backupId, 'CM13 走完预览 → 应用：/api/config/apply 返回 200 与备份号', `${applied.status} ${JSON.stringify(applied.json).slice(0, 160)}`);
      const onDisk = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(onDisk.glmDirect?.enabled === false && onDisk.glmDirect?.model === 'GLM-5.3' && onDisk.glmDirect?.apiKey === S.glm && onDisk.patrol?.cliPath === CLI, 'CM13 落盘的文件：开关切回、模型已改，key 与 cliPath 原样', JSON.stringify(onDisk.glmDirect ?? onDisk));
    }
    await stop();

    // ── 阶段 B：key 没填（空串 / 示例配置的占位符）→ 不许切到直连 ──
    for (const [name, keyVal] of [['空串', ''], ['占位符', '<智谱开放平台的APIKey>']]) {
      const d = await boot(baseCfg({ glmDirect: { enabled: false, baseUrl: 'https://example.invalid/v4', apiKey: keyVal, model: 'GLM-5.3-Flash', reasoningEffort: 'low' } }));
      const r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': true }, baseVersion: d?.baseVersion });
      ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && JSON.stringify(r.json).includes('glmDirect.apiKey'), `CM14 key 是${name}时切到直连 → 400，点名 glmDirect.apiKey`, `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
      ok(JSON.parse(readFileSync(CFG_FILE, 'utf8')).glmDirect?.enabled === false, `CM14 key 是${name}时被拒的切换没有改动文件`);
      await stop();
    }

    // ── 阶段 C：没有 patrol.cliPath → 不许切回经 ZCode；直连本身的模型照常可改 ──
    const dC = await boot(baseCfg({ patrol: { enabled: true } }));
    let rC = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: dC?.baseVersion });
    ok(rC.status === 400 && rC.json.code === 'E_BAD_PARAM' && JSON.stringify(rC.json).includes('patrol.cliPath'), 'CM15 没有 patrol.cliPath 时切回经 ZCode → 400，点名 patrol.cliPath', `${rC.status} ${JSON.stringify(rC.json).slice(0, 160)}`);
    rC = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: dC?.baseVersion });
    ok(rC.status === 200, 'CM15 没有 patrol.cliPath 时改直连的模型 → 200（直连不需要 cliPath）', `${rC.status} ${JSON.stringify(rC.json).slice(0, 160)}`);
  } finally {
    child?.kill();
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
