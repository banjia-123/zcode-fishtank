// 控制台配置接口的密钥打码测试（2026-12-12）：GET /api/config 是把整份 config 回给浏览器的唯一出口，
// 打码按路径硬编码（server.mjs 的 SECRET_PATHS）——config 新增任何 token/key/secret 字段都必须加进去，
// 否则密钥明文进响应体（2026-11-29 审计中危⑥的同类问题；glmDirect.apiKey 随唤醒直连加入）。
// 断言按通用规则：凡是字段名含 token / key / secret 的字符串值，出现在响应里只能是掩码——
// 下次新增密钥字段忘了打码会被这里抓住。另外锁定 glmDirect.* 不在可编辑白名单（控制台改不了直连开关与 key）。
// 做法：临时包根里放假 config，起一份真的 server.mjs（只听 127.0.0.1:3201）。3201 被占用（生产控制台
// 在跑）时起不了隔离实例，退而对现有实例只做 GET 通用断言，并明确标出隔离用例没跑。
// 跑法：node test-config-mask.mjs，退出码 0 = 全过
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const S = { access: 'fake-access-token-AAAAAAAA1111', console: 'fake-console-token-BBBBBB2222', glm: 'fake-glm-direct-key-CCCCCCCC3333' };
  let child = null;
  try {
    mkdirSync(join(root, 'console'));
    mkdirSync(join(root, 'fish-adapter', 'lib'), { recursive: true });
    for (const f of ['server.mjs', 'chat-slices.mjs', 'task-guard.mjs']) copyFileSync(join(HERE, f), join(root, 'console', f));
    copyFileSync(join(HERE, '..', 'fish-adapter', 'lib', 'placeholder.mjs'), join(root, 'fish-adapter', 'lib', 'placeholder.mjs'));
    writeFileSync(join(root, 'fish-adapter', 'config.json'), JSON.stringify({
      botName: '测试鱼',
      onebot: { accessToken: S.access },
      console: { token: S.console },
      glmDirect: { enabled: true, baseUrl: 'https://example.invalid/v4', apiKey: S.glm, model: 'GLM-5.3-Flash', reasoningEffort: 'low' },
      patrol: { enabled: true },
    }), 'utf8');
    let errText = '';
    child = spawn(process.execPath, [join(root, 'console', 'server.mjs')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.on('data', (d) => { errText += d.toString(); });
    let res = null;
    for (let i = 0; i < 30 && !res; i++) {
      await sleep(250);
      res = await fetch(`${BASE}/api/config`, { signal: AbortSignal.timeout(800) }).catch(() => null);
    }
    const raw = res ? await res.text() : '';
    let data = null;
    try { data = JSON.parse(raw)?.data ?? null; } catch { /* 非 JSON 响应，下面按启动失败报 */ }
    ok(res?.status === 200 && !!data?.config, 'CM2 隔离实例启动，/api/config 返回 200 与配置', `status=${res?.status} ${errText.slice(0, 120)} ${raw.slice(0, 120)}`);
    if (data?.config) {
      const c = data.config;
      ok(['onebot.accessToken', 'console.token', 'glmDirect.apiKey'].every((p) => (data.maskedPaths ?? []).includes(p)), 'CM3 maskedPaths 列出三个密钥路径（含直连的 glmDirect.apiKey）', JSON.stringify(data.maskedPaths));
      ok(c.onebot?.accessToken === MASK && c.console?.token === MASK && c.glmDirect?.apiKey === MASK, 'CM4 三个密钥字段在响应里都是掩码', JSON.stringify({ a: c.onebot?.accessToken, b: c.console?.token, g: c.glmDirect?.apiKey }));
      ok(!raw.includes(S.access) && !raw.includes(S.console) && !raw.includes(S.glm), 'CM5 响应全文不含任何一个密钥的值');
      ok(c.botName === '测试鱼' && c.glmDirect?.enabled === true && c.glmDirect?.model === 'GLM-5.3-Flash' && c.glmDirect?.baseUrl === 'https://example.invalid/v4', 'CM6 非密钥字段原样返回（直连开关、模型、地址）', JSON.stringify(c.glmDirect));
      ok(leakedSecrets(c).length === 0, 'CM7 通用规则：响应里没有未打码的 token/key/secret 值', `泄露字段：${leakedSecrets(c).join(', ') || '无'}`);
      // 控制台不可改直连配置：字段不在白名单 → 403，且文件没被写
      for (const [name, field] of [['开关', 'glmDirect.enabled'], ['key', 'glmDirect.apiKey']]) {
        const r = await fetch(`${BASE}/api/config`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Fish-Console': '1' },
          body: JSON.stringify({ patch: { [field]: field.endsWith('enabled') ? false : 'attacker-key-0000000000' }, baseVersion: data.baseVersion }),
        });
        const j = await r.json().catch(() => ({}));
        ok(r.status === 403 && j.code === 'E_FORBIDDEN_POLICY', `CM8 通过控制台改直连${name} → 403（不在可编辑白名单）`, `${r.status} ${JSON.stringify(j).slice(0, 100)}`);
      }
      const after = JSON.parse(await (await fetch(`${BASE}/api/config`)).text()).data.config;
      ok(after.glmDirect?.enabled === true && after.glmDirect?.apiKey === MASK, 'CM9 被拒的写请求没有改动配置文件', JSON.stringify(after.glmDirect));
    }
  } finally {
    child?.kill();
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
