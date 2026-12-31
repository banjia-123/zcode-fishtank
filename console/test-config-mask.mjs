// 控制台配置接口的密钥打码测试（2026-12-12）：GET /api/config 是把整份 config 回给浏览器的唯一出口，
// 打码按路径硬编码（server.mjs 的 SECRET_PATHS）——config 新增任何 token/key/secret 字段都必须加进去，
// 否则密钥明文进响应体（2026-11-29 审计中危⑥的同类问题；glmDirect.apiKey 随唤醒直连加入）。
// 断言按通用规则：凡是字段名含 token/key/secret 的字符串值，出现在响应里只能是掩码——
// 下次新增密钥字段忘了打码会被这里抓住。
// 同一个文件还锁直连配置的落盘规则（控制台配置页的「直连供应商」「直连密钥」）：
//   · 直连供应商、接口地址、模型与档位、密钥可以改；glmDirect.enabled 只能为 true（2026-12-25 旧链路已移除）
//   · 应用后的配置必须是适配器能启动的——直连要先有 key / 地址 / 模型
//   · 改了直连的任何字段（供应商 / 地址 / 密钥 / 模型 / 档位 / 开关），落盘前拿"应用后的"配置真调一次接口：
//     应用后走直连的，不过就拒绝
//   · 换预置供应商时地址自动落成它档案里的默认；按所选供应商的档案校验档位；「拉取模型列表」接口不回保密钥
// 阶段 H（2026-12-19）锁联网搜索配置：开关 / 引擎 / 额度进白名单、接口地址不进；引擎按供应商校验；环境不满足只警告；
// 改搜索字段不触发直连实测；唤醒记录与统计透传搜索字段
// 阶段 I（2026-12-19 晚）锁搜索与对话分家：search.provider / search.apiKey 进白名单、密钥打码、换家保护（上一家的密钥
// 不能发给新供应商）、引擎收尾（修一个现存缺陷）、动了搜索服务商或密钥时落盘前真搜一次
// 阶段 J（2026-12-23）锁出口质量闸的开关：判定 / 旁路改稿 / 改稿遍数进白名单，应用后即时生效（提示"不用重启"、
// 不发任何实测）；改稿开着时说清计费，判定关着时提醒改稿不会跑；只写改的那一项，不把缺省值补进文件
// 做法：临时包根里放假 config，起一份真的 server.mjs（只听 127.0.0.1:3201），直连地址指向测试进程里起的
// 假端点（wake/fake-glm-server.mjs）——全程不出本机、不碰真密钥；供应商档案副本里预置的默认地址也换成假端点，
// 否则"切到 DeepSeek 不带地址"这一步会打到真实供应商。3201 被占用（生产控制台在跑）时起不了隔离实例，
// 退而对现有实例只做 GET 通用断言，并明确标出隔离用例没跑。
// 跑法：node test-config-mask.mjs，退出码 0 = 全过
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const KEY2 = 'second-fake-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ1'; // 阶段 D / E 换密钥用
  const WRONG = 'wrong-key-0000000000000000000000'; // 阶段 D 填错的密钥
  const DS_KEY = 'sk-fake-deepseek-0123456789abcdef0123456789'; // 阶段 E 的 DeepSeek 密钥（假值，长得像而已）
  const SEARCH_KEY = 'fake-search-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ'; // 阶段 I：搜索专用的密钥（假值）
  const SEARCH_KEY2 = 'another-search-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  // 三个假端点：智谱风格的用量字段；DeepSeek 风格（用量字段名不同、模型名单不同）；"拒绝陌生参数"的严格端点
  //（自定义档案必须只发 model / stream / messages）。密钥各自只认各自的——拿错家的密钥发过去就是 401。
  // 前两个同时充当搜索端点：搜索密钥 SEARCH_KEY / SEARCH_KEY2 也认，阶段 I 的搜索实测才打得通
  const fake = await startFakeGlm({ acceptKeys: [FAKE_KEY, KEY2, SEARCH_KEY], models: ['GLM-5.3-Flash', 'GLM-5.3'] });
  const fakeDS = await startFakeGlm({ acceptKeys: [DS_KEY, SEARCH_KEY, SEARCH_KEY2], models: ['deepseek-flash', 'deepseek-v4-pro'], usageStyle: 'deepseek' });
  const fakeStrict = await startFakeGlm({ acceptKeys: [FAKE_KEY], rejectFields: ['thinking', 'reasoning_effort', 'stream_options'] });
  // 阶段 K（2026-12-24）：Kimi 的两条线各起一个假端点、各认各的密钥——订阅密钥误发到按量端点会被假端点 401 当场抓出来
  const KIMI_SUB_KEY = 'fake-kimi-sub-KEY-QxVnZrLmBq';
  const KIMI_OPEN_KEY = 'fake-kimi-open-KEY-WjHyTsKdPc';
  const fakeKimiSub = await startFakeGlm({ acceptKeys: [KIMI_SUB_KEY], models: ['k3.2-flash', 'k3.1-pro'] });
  const fakeKimiOpen = await startFakeGlm({ acceptKeys: [KIMI_OPEN_KEY], models: ['kimi-k3.1-pro', 'kimi-k3'] });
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
    // server.mjs 的本地依赖按文件名整个带上（同目录 + 适配器的 lib / wake），不手写清单——手写清单漏过一次：
    // 学习 / 日记直连化后 server.mjs 多了两个本地导入，隔离实例起不来；而 3201 被生产控制台占着时这个分支
    // 根本不跑，一直没被发现（2026-12-19）。控制台落盘前的实测复用适配器的直连客户端，所以它和它的依赖也要在
    const copyModules = (srcDir, dstDir) => {
      for (const f of readdirSync(srcDir)) {
        if (f.endsWith('.mjs') && !f.startsWith('test-') && !f.startsWith('fake-')) copyFileSync(join(srcDir, f), join(dstDir, f));
      }
    };
    copyModules(HERE, join(root, 'console'));
    copyModules(join(HERE, '..', 'fish-adapter', 'lib'), join(root, 'fish-adapter', 'lib'));
    copyModules(join(HERE, '..', 'fish-adapter', 'wake'), join(root, 'fish-adapter', 'wake'));
    // 供应商档案副本：预置的默认地址换成测试进程里的假端点。"切到 DeepSeek 不带地址"时服务端会把地址落成
    // 档案默认——不换的话这一步会拿着密钥打到真实供应商。替换是否生效由 CM16b 把关（没换掉就不往下跑）。
    // 搜索档案里的三个官方地址同理（2026-12-19 晚）：阶段 I 的搜索实测不带地址，走的就是档案默认
    const zhipuOrigin = fake.baseUrl.replace(/\/v4$/, '');
    const dsOrigin = fakeDS.baseUrl.replace(/\/v4$/, '');
    const provSrc = readFileSync(join(HERE, '..', 'fish-adapter', 'wake', 'providers.mjs'), 'utf8')
      .split("'https://open.bigmodel.cn/api/paas/v4'").join(JSON.stringify(fake.baseUrl))
      .split("'https://api.deepseek.com'").join(JSON.stringify(fakeDS.baseUrl))
      .split("'https://open.bigmodel.cn/api/paas/v4/web_search'").join(JSON.stringify(zhipuOrigin + '/web_search'))
      .split("'https://api.deepseek.com/v1/tools/search'").join(JSON.stringify(dsOrigin + '/tools/search'))
      .split("'https://open.bigmodel.cn/api/mcp-broker/proxy/web-search/mcp'").join(JSON.stringify(zhipuOrigin + '/mcp'))
      // Kimi（2026-12-24）：订阅对话 / 按量对话 / 按量搜索三个官方地址都换成各自的假端点，测试绝不出本机
      .split("'https://api.kimi.com/coding/v1'").join(JSON.stringify(fakeKimiSub.baseUrl))
      .split("'https://api.moonshot.cn/v1/tools/search'").join(JSON.stringify(fakeKimiOpen.baseUrl.replace(/\/v4$/, '') + '/tools/search'))
      .split("'https://api.moonshot.cn/v1'").join(JSON.stringify(fakeKimiOpen.baseUrl));
    writeFileSync(join(root, 'fish-adapter', 'wake', 'providers.mjs'), provSrc, 'utf8');

    // ── 阶段 A：密钥与 cliPath 都齐，直连已启用 ──
    const data = await boot(baseCfg({ search: { apiKey: SEARCH_KEY } })); // 带一把搜索密钥：它和另外三把一样必须被打码
    const res = await fetch(`${BASE}/api/config`).catch(() => null);
    const raw = (await res?.text().catch(() => '')) ?? '';
    ok(res?.status === 200 && !!data?.config, 'CM2 隔离实例启动，/api/config 返回 200 与配置', `status=${res?.status} ${errText.slice(0, 200)}`);
    if (data?.config) {
      const c = data.config;
      ok(['onebot.accessToken', 'console.token', 'glmDirect.apiKey', 'search.apiKey'].every((p) => (data.maskedPaths ?? []).includes(p)), 'CM3 maskedPaths 列出四个密钥路径（含直连的 glmDirect.apiKey、搜索的 search.apiKey）', JSON.stringify(data.maskedPaths));
      ok(c.onebot?.accessToken === MASK && c.console?.token === MASK && c.glmDirect?.apiKey === MASK && c.search?.apiKey === MASK, 'CM4 四个密钥字段在响应里都是掩码', JSON.stringify({ a: c.onebot?.accessToken, b: c.console?.token, g: c.glmDirect?.apiKey, s: c.search?.apiKey }));
      ok(!raw.includes(S.access) && !raw.includes(S.console) && !raw.includes(FAKE_KEY) && !raw.includes(SEARCH_KEY), 'CM5 响应全文不含任何一个密钥的值');
      ok(c.botName === '测试鱼' && c.glmDirect?.enabled === true && c.glmDirect?.model === 'GLM-5.3-Flash' && c.glmDirect?.baseUrl === fake.baseUrl, 'CM6 非密钥字段原样返回（直连开关、模型、地址）', JSON.stringify(c.glmDirect));
      ok(leakedSecrets(c).length === 0, 'CM7 通用规则：响应里没有未打码的 token/key/secret 值', `泄露字段：${leakedSecrets(c).join(', ') || '无'}`);

      // 接口地址：进了白名单，但按规则校验——只认 https（本机地址可以 http）、不带账号密码 / 查询参数。
      // 合法的地址能过校验，随后落盘前的实测会真的发往它（这里是本机一个没人听的端口 → 连不上 → 拒绝）
      let r0 = await call('/config', 'PATCH', { patch: { 'glmDirect.baseUrl': 'http://127.0.0.1:1/v4' }, baseVersion: data.baseVersion });
      ok(r0.status === 400 && r0.json.code === 'E_PROBE_FAILED', 'CM8 接口地址可改：合法地址过了校验，实测连不上 → 400，没有应用', brief(r0));
      for (const [name, val] of [['非 https 的外机地址', 'http://attacker.invalid/v4'], ['不是地址', 'not a url']]) {
        const r1 = await call('/config', 'PATCH', { patch: { 'glmDirect.baseUrl': val }, baseVersion: data.baseVersion });
        ok(r1.status === 400 && r1.json.code === 'E_BAD_PARAM' && String(r1.json.message).includes('glmDirect.baseUrl'), `CM8 接口地址是${name} → 400，点名 glmDirect.baseUrl`, brief(r1));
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

      // 旧链路已移除（2026-12-25）：glmDirect.enabled=false 一律拒绝，不再允许切回经 ZCode
      n0 = sent();
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: (await getConfig()).baseVersion });
      ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && String(r.json.message).includes('glmDirect.enabled') && sent() === n0, 'CM12 试图把 glmDirect.enabled 改回 false → 400（旧链路已移除），不发实测、不落盘', brief(r));

      // 完整流程：预览 → 确认应用 → 文件值真的变了（预览本身不落盘）
      const pre = await getConfig();
      r = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: pre.baseVersion });
      const applied = await call('/config/apply', 'POST', { applyToken: r.json.data?.applyToken, patchHash: r.json.data?.patchHash });
      ok(applied.status === 200 && !!applied.json.data?.backupId, 'CM13 走完预览 → 应用：/api/config/apply 返回 200 与备份号', brief(applied));
      const onDisk = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(onDisk.glmDirect?.enabled === true && onDisk.glmDirect?.model === 'GLM-5.3' && onDisk.glmDirect?.apiKey === FAKE_KEY, 'CM13 落盘的文件：模型已改，直连开关仍为 true，密钥原样', JSON.stringify(onDisk.glmDirect ?? onDisk));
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
        for (const [shape, bad] of [['含空格', 'has space in it 00000000000000000000'], ['带尖括号的占位符', '<智谱开放平台的APIKey>']]) {
          r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': bad }, baseVersion: d?.baseVersion });
          ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && String(r.json.message).includes('格式') && !leak(JSON.stringify(r.json), bad), `CM14 ${shape}的密钥 → 400（格式不对），响应不回显它`, brief(r));
        }
        // 拉取模型列表：没有可用的密钥 → 400，一个请求都不发
        const nL = fake.requests.length + fakeDS.requests.length;
        r = await call('/config/models', 'POST', { provider: 'zhipu' });
        ok(r.status === 400 && r.json.code === 'E_BAD_PARAM' && String(r.json.message).includes('密钥') && fake.requests.length + fakeDS.requests.length === nL, 'CM14 没有可用密钥时拉取模型列表 → 400，点名密钥，没向接口发请求', brief(r));
        ok(sent() === nL, 'CM14 以上被拒的几次一条实测都没发', `sent ${sent() - n0}`);
        // 各家密钥长相不同（中转站有很短的令牌）：短的只要没空白就放行到实测——真伪由那一关说了算
        r = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': true, 'glmDirect.apiKey': 'k' }, baseVersion: d?.baseVersion });
        ok(r.status === 400 && r.json.code === 'E_PROBE_FAILED' && last()?.auth === 'Bearer k' && sent() === nL + 1, 'CM14 很短的密钥不被形态校验拦，交给实测判（同时切回直连 → 实测 401 未通过才拒绝，而不是形态 400）', brief(r));
      }
      await stop();
    }

    // ── 阶段 C：旧链路移除后即使配置残留 cliPath 也不能切回；直连本身的模型照常可改 ──
    const dC = await boot(baseCfg({ patrol: { enabled: true } }));
    let rC = await call('/config', 'PATCH', { patch: { 'glmDirect.enabled': false }, baseVersion: dC?.baseVersion });
    ok(rC.status === 400 && rC.json.code === 'E_BAD_PARAM' && JSON.stringify(rC.json).includes('glmDirect.enabled'), 'CM15 改 glmDirect.enabled=false → 400，点名 glmDirect.enabled', brief(rC));
    rC = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'GLM-5.3' }, baseVersion: dC?.baseVersion });
    ok(rC.status === 200, 'CM15 没有 patrol.cliPath 时改直连的模型 → 200（直连不需要 cliPath）', brief(rC));
    // 地址规则的后两条放在这个实例（它的写请求额度有富余）：带账号密码 / 带查询参数都在实测之前被拒
    for (const [name, val] of [['带账号密码', 'https://u:p@x.invalid/v4'], ['带查询参数', 'https://x.invalid/v4?a=1']]) {
      rC = await call('/config', 'PATCH', { patch: { 'glmDirect.baseUrl': val }, baseVersion: dC?.baseVersion });
      ok(rC.status === 400 && rC.json.code === 'E_BAD_PARAM' && String(rC.json.message).includes('glmDirect.baseUrl'), `CM15 接口地址${name} → 400，点名 glmDirect.baseUrl`, brief(rC));
    }
    await stop();

    // ── 阶段 D：页面上填密钥 + 落盘前实测 ──
    const dD = await boot(baseCfg());
    const PV = dD?.directProviders ?? {};
    ok(['zhipu', 'deepseek', 'custom'].every((id) => PV[id]?.id === id && Array.isArray(PV[id]?.models)) && PV.zhipu?.models?.some((m) => m.id === 'GLM-5.3-Flash' && Array.isArray(m.efforts) && m.efforts.includes('low')), 'CM16 /api/config 下发供应商档案（智谱 / DeepSeek / 自定义，各带模型清单与档位）', JSON.stringify(Object.keys(PV)));
    // 档案副本里的预置默认地址必须已被换成假端点——否则后面"切到 DeepSeek 不带地址"会打到真实供应商。
    // 搜索档案里的地址同理（阶段 I 的搜索实测不带地址，走档案默认）
    if (!(String(PV.deepseek?.baseUrl ?? '').startsWith('http://127.0.0.1:') && String(PV.zhipu?.baseUrl ?? '').startsWith('http://127.0.0.1:'))) {
      throw new Error(`CM16b 档案里的默认地址没有被替换成假端点，停止：zhipu=${PV.zhipu?.baseUrl} deepseek=${PV.deepseek?.baseUrl}`);
    }
    if (!(String(PV.zhipu?.search?.url ?? '').startsWith(zhipuOrigin) && String(PV.deepseek?.search?.url ?? '').startsWith(dsOrigin))) {
      throw new Error(`CM16b 搜索档案里的地址没有被替换成假端点，停止：zhipu=${PV.zhipu?.search?.url} deepseek=${PV.deepseek?.search?.url}`);
    }
    console.log('  ✓ CM16b 档案副本里的预置默认地址（对话与搜索的）已换成假端点（后面的用例不会出本机）');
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
    // 直连是唯一链路：填错密钥实测不过 → 拒绝应用，错误里不回显密钥
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': WRONG }, baseVersion: dD.baseVersion });
    ok(r.status === 400 && r.json.code === 'E_PROBE_FAILED' && last()?.auth === `Bearer ${WRONG}` && !leak(JSON.stringify(r.json), WRONG), 'CM24 填错密钥实测不过 → 拒绝应用（E_PROBE_FAILED），实测用的是提交的密钥，错误不回显密钥', brief(r));
    // 换密钥的完整流程：预览（用新密钥实测）→ 应用 → 文件里是新密钥，读回来仍是掩码
    r = await call('/config', 'PATCH', { patch: { 'glmDirect.apiKey': KEY2 }, baseVersion: dD.baseVersion });
    ok(r.status === 200 && r.json.data?.probe?.ok === true && last()?.auth === `Bearer ${KEY2}` && !leak(JSON.stringify(r.json), KEY2), 'CM25 换成另一把可用密钥 → 实测用的是新密钥并通过；响应不含新密钥', brief(r));
    const ap2 = await call('/config/apply', 'POST', { applyToken: r.json.data?.applyToken, patchHash: r.json.data?.patchHash });
    const disk2 = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
    const got2 = await getConfig();
    ok(ap2.status === 200 && disk2.glmDirect?.apiKey === KEY2 && disk2.glmDirect?.model === 'GLM-5.3-Flash' && disk2.glmDirect?.enabled === true, 'CM25 应用后：文件里是新密钥（明文，与手改等价），其余直连字段原样', JSON.stringify(disk2.glmDirect));
    ok(got2?.config?.glmDirect?.apiKey === MASK && !leak(JSON.stringify(got2), KEY2), 'CM25 应用后再读：密钥仍是掩码，新密钥没有出现在响应里');
    await stop();

    // ── 阶段 E：换预置供应商（智谱 → DeepSeek）。不带地址时服务端把地址落成新档案的默认——不这么做，地址会
    // 残留成上一家的，新密钥被发到旧供应商 ──
    const dE = await boot(baseCfg());
    const zN0 = fake.requests.length;
    let rE = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'deepseek', 'glmDirect.apiKey': DS_KEY, 'glmDirect.model': 'deepseek-flash' }, baseVersion: dE.baseVersion });
    const dE1 = rE.json.data?.diff ?? [];
    ok(rE.status === 200 && dE1.some((x) => x.path === 'glmDirect.provider' && x.to === 'deepseek') && dE1.some((x) => x.path === 'glmDirect.baseUrl' && x.from === fake.baseUrl && x.to === fakeDS.baseUrl), 'CM30 只换供应商（不带地址）：地址自动落成 DeepSeek 档案的默认，diff 里看得见', brief(rE));
    const Lds = fakeDS.requests[fakeDS.requests.length - 1];
    ok(rE.json.data?.probe?.ok === true && rE.json.data?.provider === 'deepseek' && Lds?.auth === `Bearer ${DS_KEY}` && Lds?.body?.model === 'deepseek-flash', 'CM30 实测发往新地址、带新密钥与新模型并通过；预览返回 provider', JSON.stringify({ authOk: Lds?.auth === `Bearer ${DS_KEY}`, model: Lds?.body?.model }));
    ok(Lds?.body?.thinking?.type === 'enabled' && Lds?.body?.reasoning_effort === 'low' && Lds?.body?.stream_options?.include_usage === true && Lds?.body?.tools === undefined, 'CM30 DeepSeek 档的请求体：思考开、档位、带 stream_options.include_usage（要用量）、不带工具', JSON.stringify(Object.keys(Lds?.body ?? {})));
    ok(rE.json.data?.probe?.inputTokens === 12, 'CM30 DeepSeek 风格的用量字段名也映射成输入 token 数', JSON.stringify(rE.json.data?.probe));
    ok(fake.requests.length === zN0 && !leak(JSON.stringify(rE.json), DS_KEY), 'CM30 智谱那边的端点一条都没收到；响应全文不含新密钥', `zhipu 端点收到 ${fake.requests.length - zN0} 条`);
    ok((rE.json.data?.warnings ?? []).some((w) => String(w).includes('DeepSeek') && String(w).includes('重启')), 'CM30 提醒：供应商换成 DeepSeek、重启适配器后生效', JSON.stringify(rE.json.data?.warnings));
    const apE = await call('/config/apply', 'POST', { applyToken: rE.json.data?.applyToken, patchHash: rE.json.data?.patchHash });
    const diskE = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
    ok(apE.status === 200 && diskE.glmDirect?.provider === 'deepseek' && diskE.glmDirect?.baseUrl === fakeDS.baseUrl && diskE.glmDirect?.model === 'deepseek-flash' && diskE.glmDirect?.apiKey === DS_KEY && diskE.glmDirect?.enabled === true, 'CM31 应用后：文件里的供应商、地址、模型、密钥都是 DeepSeek 档的', JSON.stringify(diskE.glmDirect));
    const gotE = await getConfig();
    ok(gotE?.config?.glmDirect?.provider === 'deepseek' && gotE.config.glmDirect.apiKey === MASK && !leak(JSON.stringify(gotE), DS_KEY), 'CM32 应用后再读：供应商是 deepseek，密钥仍是掩码');
    // 换回智谱但没换密钥：在发出之前就拒绝——配置里只有一把密钥，是上一家（DeepSeek）的，不能发给智谱。
    // 一个请求都不发（被 401 拦下也已经晚了：密钥已经发过去了），文件不动
    const zN1 = fake.requests.length;
    const dsN1 = fakeDS.requests.length;
    const fileE = readFileSync(CFG_FILE, 'utf8');
    rE = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'zhipu', 'glmDirect.model': 'GLM-5.3' }, baseVersion: gotE.baseVersion });
    ok(rE.status === 400 && rE.json.code === 'E_BAD_PARAM' && String(rE.json.message).includes('上一家') && String(rE.json.message).includes('glmDirect.apiKey'), 'CM33 换回智谱但没换密钥 → 400，点名"上一家保存的密钥不能发给新供应商"', brief(rE));
    ok(fake.requests.length === zN1 && fakeDS.requests.length === dsN1 && readFileSync(CFG_FILE, 'utf8') === fileE, 'CM33 被拒的这一单没有把任何密钥发给任何一家，文件一个字节没动', `zhipu +${fake.requests.length - zN1} deepseek +${fakeDS.requests.length - dsN1}`);
    await stop();

    // ── 阶段 F：自定义（OpenAI 兼容）端点。对接的是"拒绝陌生参数"的严格端点：自定义档案只能发 OpenAI 标准里
    // 最稳的 model / stream / messages，思考开关与档位各家写法不同，一概不传 ──
    const dF = await boot(baseCfg({ glmDirect: { enabled: true, provider: 'custom', baseUrl: fakeStrict.baseUrl, apiKey: FAKE_KEY, model: 'whatever-model', reasoningEffort: 'low' } }));
    ok(dF?.config?.glmDirect?.provider === 'custom', 'CM40 配置里写自定义供应商：接口原样返回 provider', JSON.stringify(dF?.config?.glmDirect));
    const shape = () => { const b = fakeStrict.requests[fakeStrict.requests.length - 1]?.body ?? {}; return Object.keys(b).sort().join(','); };
    let rF = await call('/config', 'PATCH', { patch: { 'glmDirect.model': 'another-model' }, baseVersion: dF.baseVersion });
    ok(rF.status === 200 && shape() === 'messages,model,stream' && rF.json.data?.provider === 'custom' && rF.json.data?.probe?.ok === true, 'CM41 自定义档的实测请求只带 model / stream / messages（严格端点不拒绝），模型名随便填', `${brief(rF)} | 请求体键：${shape()}`);
    rF = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'medium' }, baseVersion: dF.baseVersion });
    ok(rF.status === 200 && shape() === 'messages,model,stream', 'CM42 自定义档不校验档位（medium 也放行——请求里根本不带它）', `${brief(rF)} | 请求体键：${shape()}`);
    for (const [name, val] of [['带账号密码', 'https://u:p@x.invalid/v4'], ['带查询参数', 'https://x.invalid/v4?a=1'], ['空串', '']]) {
      rF = await call('/config', 'PATCH', { patch: { 'glmDirect.baseUrl': val }, baseVersion: dF.baseVersion });
      ok(rF.status === 400 && rF.json.code === 'E_BAD_PARAM' && String(rF.json.message).includes('glmDirect.baseUrl'), `CM43 自定义档的接口地址是${name} → 400，点名 glmDirect.baseUrl`, brief(rF));
    }
    rF = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'nope' }, baseVersion: dF.baseVersion });
    ok(rF.status === 400 && rF.json.code === 'E_BAD_PARAM', 'CM44 供应商写了清单里没有的 → 400', brief(rF));
    rF = await call('/config', 'PATCH', { patch: { 'glmDirect.baseUrl': `${fakeStrict.baseUrl}/` }, baseVersion: dF.baseVersion });
    ok(rF.status === 200 && rF.json.data?.probe?.ok === true && /\/v4\/chat\/completions$/.test(fakeStrict.requests[fakeStrict.requests.length - 1]?.path ?? ''), 'CM45 本机的 http 地址放行（末尾多一个斜杠也能用）', brief(rF));
    await stop();

    // ── 阶段 G：拉取模型列表（配置页「拉取模型列表」按钮背后的接口）──
    const dG = await boot(baseCfg());
    let rG = await call('/config/models', 'POST', { provider: 'zhipu' });
    const Lg = fake.requests[fake.requests.length - 1];
    ok(rG.status === 200 && Array.isArray(rG.json.data?.models) && rG.json.data.models.includes('GLM-5.3-Flash') && Lg?.method === 'GET' && /\/models$/.test(Lg?.path ?? '') && Lg?.auth === `Bearer ${FAKE_KEY}`, 'CM50 拉取模型列表：用已保存的密钥向配置里的地址发 GET /models，返回模型名', brief(rG));
    ok(!leak(JSON.stringify(rG.json), FAKE_KEY) && rG.json.data?.count === rG.json.data?.models?.length, 'CM50 响应不含密钥，count 与清单长度一致', JSON.stringify(rG.json.data));
    rG = await call('/config/models', 'POST', { provider: 'zhipu', apiKey: WRONG });
    ok(rG.status === 502 && rG.json.code === 'E_UPSTREAM' && String(rG.json.message).includes('401') && !leak(JSON.stringify(rG.json), WRONG), 'CM51 密钥不对 → 502，点名 401，不回显密钥', brief(rG));
    const gN = fake.requests.length + fakeDS.requests.length + fakeStrict.requests.length;
    rG = await call('/config/models', 'POST', { provider: 'custom', baseUrl: 'http://x.invalid/v4', apiKey: FAKE_KEY });
    ok(rG.status === 400 && String(rG.json.message).includes('https') && rG.json.code === 'E_BAD_PARAM', 'CM52 地址不合规 → 400，一个请求都不发', brief(rG));
    rG = await call('/config/models', 'POST', { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v4', apiKey: FAKE_KEY });
    ok(rG.status === 502 && String(rG.json.message).includes('连不上') && String(rG.json.message).includes('手填'), 'CM53 连不上的地址 → 502，提示可以手填模型名', brief(rG));
    ok(fake.requests.length + fakeDS.requests.length + fakeStrict.requests.length === gN, 'CM52~53 以上被拒 / 失败的拉取没有把密钥发到任何一个假端点上');
    const dsN = fakeDS.requests.length;
    // 换了供应商、没带新密钥：已保存的是上一家的，不能拿来去问新供应商——在发出之前就拒绝
    rG = await call('/config/models', 'POST', { provider: 'deepseek' });
    ok(rG.status === 400 && rG.json.code === 'E_BAD_PARAM' && String(rG.json.message).includes('上一家') && fakeDS.requests.length === dsN && !leak(JSON.stringify(rG.json), FAKE_KEY), 'CM55 换了供应商却没填这家的密钥就拉取 → 400，没有把已保存的密钥发给新供应商', brief(rG));
    rG = await call('/config/models', 'POST', { provider: 'deepseek', apiKey: DS_KEY });
    ok(rG.status === 200 && rG.json.data?.models?.includes('deepseek-flash') && fakeDS.requests.length === dsN + 1 && fakeDS.requests[dsN]?.method === 'GET' && fakeDS.requests[dsN]?.auth === `Bearer ${DS_KEY}`, 'CM54 换一家拉取：地址用这家的档案默认，密钥用请求里新给的', brief(rG));
    await stop();

    // ── 阶段 H：联网搜索配置（2026-12-19 主人专属）——开关 / 引擎 / 额度进白名单，接口地址不进（它决定密钥发往
    // 哪里，只能手改 config，适配器启动时校验）；取值非法当场拦；环境不满足（经 ZCode / 供应商没有搜索接口 / 没填主人）
    // 只警告不拦，与适配器"警告并禁用"同口径；改搜索字段不触发直连实测（没碰直连的任何字段）──
    const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const fakeReqs = () => fake.requests.length + fakeDS.requests.length + fakeStrict.requests.length;
    const noBlockWarn = (ws) => !ws.some((w) => /经 ZCode|没有搜索接口|ownerQQ/.test(String(w)));
    {
      mkdirSync(join(root, 'fish-adapter', 'logs'), { recursive: true });
      // 预置三行假唤醒记录（假群号）：一行普通、一行授予并搜了 1 次、一行授予但出错没搜成
      const mkWake = (over) => JSON.stringify({ ts: new Date().toISOString(), batchId: 'b-' + Math.random().toString(36).slice(2, 8), chatKey: 'g:40004', msgs: 1, result: 'sent', waitMs: 1, modelMs: 100, lines: 1, usage: { inputTokens: 12, outputTokens: 7 }, ...over });
      writeFileSync(join(root, 'fish-adapter', 'logs', 'wake.jsonl'), [
        mkWake({}),
        mkWake({ searchGranted: true, search: 1 }),
        mkWake({ result: 'error', searchGranted: true, dropped: true, error: 'direct-unexpected-toolcall: x', lines: undefined }),
      ].join('\n') + '\n');
      const dH = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: false, maxPerDay: 20 } }));
      const PVH = dH?.directProviders ?? {};
      ok(Array.isArray(PVH.zhipu?.search?.engines) && PVH.zhipu.search.engines.includes('search_std') && PVH.zhipu.search.engineDefault === 'search_std'
        && Array.isArray(PVH.deepseek?.search?.engines) && PVH.deepseek.search.engines.length === 0 && PVH.custom?.search === undefined, 'CM60 /api/config 下发搜索子档案：智谱带引擎清单，DeepSeek 没有引擎选项，自定义端点没有搜索接口', JSON.stringify({ z: PVH.zhipu?.search?.engines, d: PVH.deepseek?.search?.engines, c: PVH.custom?.search }));
      ok(['search.enabled', 'search.engine', 'search.maxPerDay', 'search.maxPerWake', 'search.maxResults', 'search.provider', 'search.apiKey'].every((k) => (dH?.schemaKeys ?? []).includes(k)) && !(dH?.schemaKeys ?? []).includes('search.baseUrl'), 'CM61 白名单：搜索的开关 / 走哪家 / 密钥 / 引擎 / 额度可改，接口地址不在表里', JSON.stringify((dH?.schemaKeys ?? []).filter((k) => k.startsWith('search.'))));
      // 唤醒记录与统计透传搜索字段
      const rowsH = (await (await fetch(`${BASE}/api/wakes?date=${today()}`)).json())?.data?.wake?.rows ?? [];
      ok(rowsH.length === 3 && rowsH.filter((x) => x.searchGranted === true).length === 2 && rowsH.some((x) => x.searchGranted === false && x.search === 0) && rowsH.some((x) => x.search === 1) && rowsH.every((x) => typeof x.chat?.display === 'string'), 'CM62 唤醒列表透传搜索字段：授予 / 搜了几次；没授予的行是 false 与 0', JSON.stringify(rowsH.map((x) => [x.result, x.searchGranted, x.search])));
      const sH = (await (await fetch(`${BASE}/api/wakes/stats?date=${today()}`)).json())?.data?.wake?.search;
      ok(sH?.granted === 2 && sH?.searches === 1, 'CM63 当日统计：授予 2 轮、搜了 1 次', JSON.stringify(sH));
      const nH = fakeReqs();
      let rH = await call('/config', 'PATCH', { patch: { 'search.maxPerDay': 0 }, baseVersion: dH.baseVersion });
      ok(rH.status === 400 && rH.json.code === 'E_BAD_PARAM' && String(rH.json.message).includes('search.maxPerDay'), 'CM64 每日上限越界 → 400，点名 search.maxPerDay', brief(rH));
      rH = await call('/config', 'PATCH', { patch: { 'search.enabled': true, 'search.engine': 'search_pro_bing' }, baseVersion: dH.baseVersion });
      ok(rH.status === 400 && rH.json.code === 'E_BAD_PARAM' && String(rH.json.message).includes('search.engine'), 'CM65 打开搜索时引擎不在智谱的清单里 → 400，点名 search.engine（开关关着时不校验引擎，与适配器同口径）', brief(rH));
      rH = await call('/config', 'PATCH', { patch: { 'search.baseUrl': 'https://x.invalid/web_search' }, baseVersion: dH.baseVersion });
      ok(rH.status === 403 && rH.json.code === 'E_FORBIDDEN_POLICY', 'CM66 搜索接口地址不在白名单 → 403（只能手改 config）', brief(rH));
      rH = await call('/config', 'PATCH', { patch: { 'search.enabled': true }, baseVersion: dH.baseVersion });
      ok(rH.status === 200 && (rH.json.data?.diff ?? []).some((x) => x.path === 'search.enabled' && x.from === false && x.to === true)
        && (rH.json.data?.warnings ?? []).some((w) => String(w).includes('重启')) && noBlockWarn(rH.json.data?.warnings ?? [])
        && rH.json.data?.probe === null && fakeReqs() === nH, 'CM67 打开搜索（直连智谱、主人已填）→ 200，提醒重启适配器，不出"不会启用"的警告；不触发直连实测、一个请求都不发', brief(rH));
      const apH = await call('/config/apply', 'POST', { applyToken: rH.json.data?.applyToken, patchHash: rH.json.data?.patchHash });
      const diskH = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(apH.status === 200 && diskH.search?.enabled === true && diskH.search?.maxPerDay === 20, 'CM68 应用后：文件里的搜索开关已打开，其余搜索字段原样', JSON.stringify(diskH.search));
      await stop();
    }
    {
      // 环境不满足：三种都放行、都说明为什么不会启用
      const d1 = await boot(baseCfg({ ownerQQ: '10001', glmDirect: { enabled: false, baseUrl: fake.baseUrl, apiKey: FAKE_KEY, model: 'GLM-5.3-Flash', reasoningEffort: 'low' } }));
      const n1 = fakeReqs();
      const r1 = await call('/config', 'PATCH', { patch: { 'search.enabled': true }, baseVersion: d1.baseVersion });
      ok(r1.status === 400 && String(r1.json.message).includes('glmDirect.enabled') && fakeReqs() === n1, 'CM70 配置里残留 glmDirect.enabled=false 时改搜索 → 400（旧链路已移除），不发实测', brief(r1));
      await stop();
      const d2 = await boot(baseCfg({ ownerQQ: '', search: { enabled: false } }));
      const r2 = await call('/config', 'PATCH', { patch: { 'search.enabled': true }, baseVersion: d2.baseVersion });
      ok(r2.status === 200 && (r2.json.data?.warnings ?? []).some((w) => String(w).includes('ownerQQ')), 'CM71 没填主人 QQ 时打开搜索 → 放行，但提醒没有可授权的人', brief(r2));
      await stop();
      const d3 = await boot(baseCfg({ ownerQQ: '10001', glmDirect: { enabled: true, provider: 'custom', baseUrl: fakeStrict.baseUrl, apiKey: FAKE_KEY, model: 'whatever-model', reasoningEffort: 'low' }, search: { enabled: false } }));
      const r3 = await call('/config', 'PATCH', { patch: { 'search.enabled': true }, baseVersion: d3.baseVersion });
      ok(r3.status === 200 && (r3.json.data?.warnings ?? []).some((w) => String(w).includes('没有搜索接口')), 'CM72 自定义供应商下打开搜索 → 放行，但提醒这家没有搜索接口', brief(r3));
      await stop();
      // DeepSeek：没有引擎选项——配了智谱的引擎名当场拦；只打开开关则放行
      const d4 = await boot(baseCfg({ ownerQQ: '10001', glmDirect: { enabled: true, provider: 'deepseek', baseUrl: fakeDS.baseUrl, apiKey: DS_KEY, model: 'deepseek-flash', reasoningEffort: 'low' }, search: { enabled: false } }));
      const n4 = fakeReqs();
      let r4 = await call('/config', 'PATCH', { patch: { 'search.enabled': true, 'search.engine': 'search_std' }, baseVersion: d4.baseVersion });
      ok(r4.status === 400 && r4.json.code === 'E_BAD_PARAM' && String(r4.json.message).includes('search.engine'), 'CM73 DeepSeek 没有引擎选项：配了智谱的引擎名 → 400，点名 search.engine', brief(r4));
      r4 = await call('/config', 'PATCH', { patch: { 'search.enabled': true }, baseVersion: d4.baseVersion });
      ok(r4.status === 200 && noBlockWarn(r4.json.data?.warnings ?? []) && fakeReqs() === n4, 'CM73 DeepSeek 下只打开开关 → 200，没有"不会启用"的警告，不发实测', brief(r4));
      await stop();
    }

    // ── 阶段 I：搜索与对话分家（2026-12-19 晚）——走哪家、用哪把密钥各自配置 ──
    // search.provider / search.apiKey 进白名单；密钥回显掩码、掩码 = 不改、空串 = 清空；换到密钥归属不同的一家却没带
    // 新密钥 → 400（上一家的密钥不能发给新供应商）；换了家把残留的旧引擎名换成新家的默认值（修一个现存缺陷）；
    // 动了搜索服务商或密钥时落盘前真搜一次——开关开着而实测不过就拒绝，关着只警告。搜索地址都不填，走档案副本里
    // 已换成假端点的默认地址（CM16b 把关）──
    {
      const restSearchReqs = () => fake.requests.filter((q) => /\/(?:web_search|tools\/search)$/.test(q.path));
      const dsSearchReqs = () => fakeDS.requests.filter((q) => q.path.endsWith('/tools/search'));
      const mcpReqs = () => fake.requests.filter((q) => q.path.endsWith('/mcp'));
      const chatReqsI = () => fake.requests.filter((q) => q.path.endsWith('/chat/completions'));
      // 对话智谱、搜索 DeepSeek、已存一把搜索密钥
      const dI = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: true, provider: 'deepseek', apiKey: SEARCH_KEY } }));
      const SPI = dI?.searchProviders ?? {};
      ok(['zhipu', 'zhipu-mcp', 'deepseek'].every((id) => SPI[id]?.id === id) && SPI.zhipu?.kind === 'rest' && SPI['zhipu-mcp']?.kind === 'mcp'
        && SPI['zhipu-mcp']?.engines?.length === 6 && SPI['zhipu-mcp']?.engineDefault === 'webSearchStd' && SPI.deepseek?.engines?.length === 0
        && JSON.stringify(SPI.zhipu?.keyFrom) === '["zhipu"]' && JSON.stringify(SPI.deepseek?.keyFrom) === '["deepseek"]', 'CM74 /api/config 下发搜索供应商档案：三家、协议类型、引擎清单、密钥归属', JSON.stringify(Object.fromEntries(Object.entries(SPI).map(([k, v]) => [k, [v.kind, v.engines?.length, v.keyFrom]]))));
      ok(!/buildBody|buildArgs|parseText|"parse"/.test(JSON.stringify(SPI)) && ['search.provider', 'search.apiKey'].every((k) => (dI?.schemaKeys ?? []).includes(k)), 'CM75 档案里不带函数；白名单多了 search.provider 与 search.apiKey', JSON.stringify((dI?.schemaKeys ?? []).filter((k) => k.startsWith('search.'))));
      ok(dI?.config?.search?.apiKey === MASK && dI?.config?.search?.provider === 'deepseek' && (dI?.maskedPaths ?? []).includes('search.apiKey'), 'CM76 已存的搜索密钥在响应里是掩码；服务商原样返回', JSON.stringify(dI?.config?.search));
      const nI = fakeReqs();
      const chatBefore = chatReqsI().length; // 前面的阶段做过直连实测，这里只能比"没有新增"
      let rI = await call('/config', 'PATCH', { patch: { 'search.apiKey': SEARCH_KEY2 }, baseVersion: dI.baseVersion });
      ok(rI.status === 200 && rI.json.data?.searchProbe?.ok === true && rI.json.data?.searchProbe?.provider === 'deepseek'
        && dsSearchReqs().length === 1 && dsSearchReqs()[0]?.auth === `Bearer ${SEARCH_KEY2}` && dsSearchReqs()[0]?.body?.query === '今日新闻' && dsSearchReqs()[0]?.body?.need_content === false, 'CM77 换搜索密钥：预览时真搜一次——请求发往 DeepSeek 形态的端点，带的是新密钥', brief(rI));
      ok((rI.json.data?.diff ?? []).some((x) => x.path === 'search.apiKey' && x.from === MASK && x.to === MASK) && !leak(JSON.stringify(rI.json), SEARCH_KEY) && !leak(JSON.stringify(rI.json), SEARCH_KEY2)
        && rI.json.data?.probe === null && chatReqsI().length === chatBefore, 'CM78 diff 里搜索密钥前后都是掩码，响应全文不含新旧密钥；不触发直连实测（对话请求没有新增）', JSON.stringify(rI.json.data?.diff));
      rI = await call('/config', 'PATCH', { patch: { 'search.apiKey': MASK, 'search.maxPerDay': 30 }, baseVersion: dI.baseVersion });
      ok(rI.status === 200 && !(rI.json.data?.diff ?? []).some((x) => x.path === 'search.apiKey') && (rI.json.data?.diff ?? []).some((x) => x.path === 'search.maxPerDay') && rI.json.data?.searchProbe === null && fakeReqs() === nI + 1, 'CM79 提交掩码 = 不改密钥；只改额度不发搜索实测', brief(rI));
      rI = await call('/config', 'PATCH', { patch: { 'search.apiKey': 'has space in it' }, baseVersion: dI.baseVersion });
      ok(rI.status === 400 && rI.json.code === 'E_BAD_PARAM' && String(rI.json.message).includes('search.apiKey') && !leak(JSON.stringify(rI.json), 'has space'), 'CM80 搜索密钥格式不对 → 400，点名 search.apiKey，不回显提交值', brief(rI));
      rI = await call('/config', 'PATCH', { patch: { 'search.apiKey': '' }, baseVersion: dI.baseVersion });
      ok(rI.status === 200 && (rI.json.data?.diff ?? []).some((x) => x.path === 'search.apiKey' && x.from === MASK && x.to === '')
        && (rI.json.data?.warnings ?? []).some((w) => String(w).includes('没填它的密钥')) && rI.json.data?.searchProbe === null && fakeReqs() === nI + 1, 'CM81 清空搜索密钥：合法（对话智谱、搜索 DeepSeek → 没有可用密钥）→ 放行，但警告重启后不会启用；没有密钥就不发实测', brief(rI));
      rI = await call('/config', 'PATCH', { patch: { 'search.provider': 'nope' }, baseVersion: dI.baseVersion });
      ok(rI.status === 400 && rI.json.code === 'E_BAD_PARAM', 'CM82 search.provider 写了清单外的值 → 400', brief(rI));
      rI = await call('/config', 'PATCH', { patch: { 'search.provider': 'zhipu' }, baseVersion: dI.baseVersion });
      ok(rI.status === 400 && rI.json.code === 'E_BAD_PARAM' && String(rI.json.message).includes('上一家') && fakeReqs() === nI + 1, 'CM83 换到密钥归属不同的搜索服务商却没带新密钥 → 400，没有把已存的密钥发给新供应商', brief(rI));
      const restBefore = restSearchReqs().length;
      rI = await call('/config', 'PATCH', { patch: { 'search.provider': 'zhipu', 'search.apiKey': '' }, baseVersion: dI.baseVersion });
      ok(rI.status === 200 && rI.json.data?.searchProbe?.ok === true && rI.json.data?.searchProbe?.provider === 'zhipu' && restSearchReqs().length === restBefore + 1
        && restSearchReqs().at(-1)?.path === '/web_search' && restSearchReqs().at(-1)?.auth === `Bearer ${FAKE_KEY}` && noBlockWarn(rI.json.data?.warnings ?? []), 'CM84 连密钥一起清空 → 放行：回落到对话密钥，实测发往智谱形态的端点、带的是对话密钥', brief(rI));
      await stop();
      // 智谱普通接口 → 编码套餐：同一种密钥，换家不带密钥也放行；实测走 MCP 的握手、通知、调用三步
      const dJ = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: true, provider: 'zhipu', apiKey: SEARCH_KEY } }));
      const nJ = fakeReqs();
      const rJ = await call('/config', 'PATCH', { patch: { 'search.provider': 'zhipu-mcp' }, baseVersion: dJ.baseVersion });
      ok(rJ.status === 200 && rJ.json.data?.searchProbe?.ok === true && mcpReqs().length === 3 && mcpReqs().every((q) => q.auth === `Bearer ${SEARCH_KEY}`)
        && !(rJ.json.data?.diff ?? []).some((x) => x.path === 'search.apiKey') && noBlockWarn(rJ.json.data?.warnings ?? []) && fakeReqs() === nJ + 3, 'CM85 智谱普通接口 → 编码套餐：同一种密钥，不带密钥也放行；实测走 MCP 三步', brief(rJ));
      await stop();
      // 实测没通过：编码套餐网关回"账户已欠费"（HTTP 500 + 纯文本）。开关开着 → 拒绝应用、不落盘；开关关着 → 只警告
      const fakeNoBal = await startFakeGlm({ acceptKeys: [SEARCH_KEY, SEARCH_KEY2], searchScene: 'NOBALANCE' });
      const noBalUrl = fakeNoBal.baseUrl.replace(/\/v4$/, '') + '/mcp';
      const dK = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: true, provider: 'zhipu-mcp', apiKey: SEARCH_KEY, baseUrl: noBalUrl } }));
      const rK = await call('/config', 'PATCH', { patch: { 'search.apiKey': SEARCH_KEY2 }, baseVersion: dK.baseVersion });
      ok(rK.status === 400 && rK.json.code === 'E_PROBE_FAILED' && String(rK.json.message).includes('搜索实测没通过') && /500/.test(String(rK.json.message)) && !leak(JSON.stringify(rK.json), SEARCH_KEY2), 'CM86 搜索实测没通过且开关开着 → 拒绝应用，原因翻成人话，不带密钥', brief(rK));
      ok(JSON.parse(readFileSync(CFG_FILE, 'utf8')).search?.apiKey === SEARCH_KEY, 'CM87 被拒绝的那一单没有落盘：文件里的搜索密钥还是原来那把');
      await stop();
      const dL = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: false, provider: 'zhipu-mcp', apiKey: SEARCH_KEY, baseUrl: noBalUrl } }));
      const rL = await call('/config', 'PATCH', { patch: { 'search.apiKey': SEARCH_KEY2 }, baseVersion: dL.baseVersion });
      ok(rL.status === 200 && (rL.json.data?.warnings ?? []).some((w) => String(w).includes('实测没通过') && String(w).includes('开关是关的')), 'CM88 同样没通过，但搜索开关是关的 → 放行，只警告', brief(rL));
      await stop();
      await fakeNoBal.close().catch(() => {});
      // 引擎收尾（修一个现存缺陷）：配置里残留着智谱的引擎名（显式存过的 search_pro），换到编码套餐 → 自动换成编码套餐的
      // 默认值并记进 diff，应用后文件里就是新值
      const dM = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: true, engine: 'search_pro' } }));
      const rM = await call('/config', 'PATCH', { patch: { 'search.provider': 'zhipu-mcp' }, baseVersion: dM.baseVersion });
      ok(rM.status === 200 && (rM.json.data?.diff ?? []).some((x) => x.path === 'search.engine' && x.from === 'search_pro' && x.to === 'webSearchStd'), 'CM89 换到编码套餐：残留的智谱引擎名自动换成编码套餐的默认值，记进 diff', JSON.stringify(rM.json.data?.diff));
      const aM = await call('/config/apply', 'POST', { applyToken: rM.json.data?.applyToken, patchHash: rM.json.data?.patchHash });
      const diskM = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(aM.status === 200 && diskM.search?.provider === 'zhipu-mcp' && diskM.search?.engine === 'webSearchStd', 'CM90 应用后：文件里的服务商与引擎都是编码套餐的', JSON.stringify(diskM.search));
      await stop();
      // 同一个缺陷的另一头：对话供应商从智谱换成 DeepSeek（搜索跟随），残留的智谱引擎名以前不拦也不收尾，重启后适配器
      // 会拒绝启动。现在 DeepSeek 没有引擎可选，残留值不使用——放行，也不产生搜索字段的无谓改动
      const dN = await boot(baseCfg({ ownerQQ: '10001', search: { enabled: true, engine: 'search_pro' } }));
      const rN = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'deepseek', 'glmDirect.apiKey': DS_KEY, 'glmDirect.model': 'deepseek-flash' }, baseVersion: dN.baseVersion });
      ok(rN.status === 200 && rN.json.data?.probe?.ok === true && !(rN.json.data?.diff ?? []).some((x) => x.path.startsWith('search.')) && rN.json.data?.searchProbe === null && noBlockWarn(rN.json.data?.warnings ?? []), 'CM91 对话从智谱换成 DeepSeek（搜索跟随、残留智谱引擎名）→ 放行：残留值不使用，不产生搜索字段的无谓改动', brief(rN));
      await stop();
    }

    // ── 阶段 J：出口质量闸的开关（2026-12-23）——判定 / 旁路改稿 / 改稿遍数进白名单，应用后即时生效 ──
    // 这三项是适配器现读 config 的，与其余字段的"重启后生效"不同：预览要提醒"不用重启"、不发任何实测（直连实测与
    // 搜索实测都不触）；改稿开着时把计费说清楚，判定关着时提醒改稿不会跑。老配置没有 replyGuard 段是常态——只写改的
    // 那一项，不凭空把缺省值补进文件。适配器的 /stats 运行态在这里起不了真适配器（3200 上是生产的那只），只能静态看接线 ──
    {
      const nReq0 = fakeReqs();
      const dP = await boot(baseCfg()); // 没有 replyGuard 段
      ok(['replyGuard.enabled', 'replyGuard.rewrite.enabled', 'replyGuard.rewrite.maxAttempts'].every((k) => (dP?.schemaKeys ?? []).includes(k)) && dP?.config?.replyGuard === undefined, 'CM100 白名单多了三个质量闸字段；老配置没有 replyGuard 段时，/api/config 不凭空造出一段', JSON.stringify({ keys: (dP?.schemaKeys ?? []).filter((k) => k.startsWith('replyGuard.')), rg: dP?.config?.replyGuard }));
      let rP = await call('/config', 'PATCH', { patch: { 'replyGuard.rewrite.enabled': true }, baseVersion: dP.baseVersion });
      ok(rP.status === 200 && JSON.stringify(rP.json.data?.diff) === JSON.stringify([{ path: 'replyGuard.rewrite.enabled', to: true }]) && rP.json.data?.probe === null && rP.json.data?.searchProbe === null && fakeReqs() === nReq0, 'CM101 打开旁路改稿：放行，diff 只记这一条；不发直连实测、不发搜索实测', brief(rP));
      const wP = rP.json.data?.warnings ?? [];
      ok(wP.some((w) => String(w).includes('不用重启适配器')) && wP.some((w) => String(w).includes('按量计费') && String(w).includes('最多改 2 遍')) && !wP.some((w) => String(w).includes('重启适配器后生效')), 'CM102 提示：应用后即时生效、不用重启；改稿用她自己的内胆、按量计费、默认最多 2 遍', JSON.stringify(wP));
      for (const [name, val] of [['4（上限 3）', 4], ['0', 0], ['2.5', 2.5], ['字母', 'abc']]) {
        rP = await call('/config', 'PATCH', { patch: { 'replyGuard.rewrite.maxAttempts': val }, baseVersion: dP.baseVersion });
        ok(rP.status === 400 && rP.json.code === 'E_BAD_PARAM' && String(rP.json.message).includes('replyGuard.rewrite.maxAttempts'), `CM103 改稿遍数是${name} → 400，点名 replyGuard.rewrite.maxAttempts`, brief(rP));
      }
      rP = await call('/config', 'PATCH', { patch: { 'replyGuard.rewrite.enabled': 'yes' }, baseVersion: dP.baseVersion });
      ok(rP.status === 400 && rP.json.code === 'E_BAD_PARAM' && String(rP.json.message).includes('replyGuard.rewrite.enabled'), 'CM104 改稿开关不是布尔值 → 400，点名 replyGuard.rewrite.enabled', brief(rP));
      rP = await call('/config', 'PATCH', { patch: { 'replyGuard.rewrite.enabled': true, 'replyGuard.rewrite.maxAttempts': 3 }, baseVersion: dP.baseVersion });
      ok(rP.status === 200 && (rP.json.data?.warnings ?? []).some((w) => String(w).includes('最多改 3 遍')), 'CM105 改稿开关与遍数 3 一起提交：放行，提示里按 3 遍说', brief(rP));
      const aP = await call('/config/apply', 'POST', { applyToken: rP.json.data?.applyToken, patchHash: rP.json.data?.patchHash });
      const diskP = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(aP.status === 200 && diskP.replyGuard?.rewrite?.enabled === true && diskP.replyGuard?.rewrite?.maxAttempts === 3
        && Object.keys(diskP.replyGuard ?? {}).length === 1 && diskP.replyGuard?.enabled === undefined && diskP.glmDirect?.apiKey === FAKE_KEY && diskP.botName === '测试鱼', 'CM106 应用后：文件里只长出改动的两项（没把判定的缺省值补进去），其它配置原样', JSON.stringify(diskP.replyGuard ?? null));
      await stop();
      // 配置里已经写了整段（判定开、改稿关、2 遍）：原样返回；提交全是现值 → 没有变更；关判定 / 判定关着开改稿 → 放行并提醒
      const dQ = await boot(baseCfg({ replyGuard: { enabled: true, rewrite: { enabled: false, maxAttempts: 2 } } }));
      ok(dQ?.config?.replyGuard?.enabled === true && dQ?.config?.replyGuard?.rewrite?.enabled === false && dQ?.config?.replyGuard?.rewrite?.maxAttempts === 2, 'CM107 已有的 replyGuard 段原样返回（三项都不是密钥）', JSON.stringify(dQ?.config?.replyGuard));
      let rQ = await call('/config', 'PATCH', { patch: { 'replyGuard.enabled': true, 'replyGuard.rewrite.enabled': false, 'replyGuard.rewrite.maxAttempts': 2 }, baseVersion: dQ.baseVersion });
      ok(rQ.status === 400 && String(rQ.json.message).includes('没有任何实际变更'), 'CM108 提交的三项都是现值 → 400，没有实际变更', brief(rQ));
      rQ = await call('/config', 'PATCH', { patch: { 'replyGuard.enabled': false }, baseVersion: dQ.baseVersion });
      const wQ = rQ.json.data?.warnings ?? [];
      ok(rQ.status === 200 && wQ.some((w) => String(w).includes('不用重启适配器')) && !wQ.some((w) => String(w).includes('按量计费')), 'CM109 关判定：放行，提醒即时生效；改稿没开就不提计费', JSON.stringify(wQ));
      rQ = await call('/config', 'PATCH', { patch: { 'replyGuard.enabled': false, 'replyGuard.rewrite.enabled': true }, baseVersion: dQ.baseVersion });
      ok(rQ.status === 200 && (rQ.json.data?.warnings ?? []).some((w) => String(w).includes('判定留痕') && String(w).includes('不会改稿')), 'CM110 判定关着还开改稿：放行，但提醒这样开着也不会改稿', brief(rQ));
      // 混着需重启的字段：两条都进 diff，质量闸那条"不用重启"的提示照给
      rQ = await call('/config', 'PATCH', { patch: { 'replyGuard.rewrite.enabled': true, 'patrol.maxDailyWakes': 77 }, baseVersion: dQ.baseVersion });
      ok(rQ.status === 200 && (rQ.json.data?.diff ?? []).length === 2 && (rQ.json.data?.diff ?? []).some((x) => x.path === 'patrol.maxDailyWakes' && x.to === 77) && (rQ.json.data?.warnings ?? []).some((w) => String(w).includes('不用重启适配器')), 'CM111 质量闸开关与需重启的字段一起提交：都进 diff，"不用重启"的提示只给质量闸', brief(rQ));
      // 视频抽帧开关（2026-12-31）：进白名单、布尔校验、热读免重启提示、不触发任何模型实测
      const badV = await call('/config', 'PATCH', { patch: { 'video.enabled': 'yes' }, baseVersion: (await getConfig()).baseVersion });
      ok(badV.status === 400, 'CM111b 看视频开关非布尔值被拒绝（400）', brief(badV));
      const sBeforeV = sent();
      const rV = await call('/config', 'PATCH', { patch: { 'video.enabled': false }, baseVersion: (await getConfig()).baseVersion });
      ok(rV.status === 200 && (rV.json.data?.diff ?? []).some((x) => x.path === 'video.enabled' && x.to === false) && (rV.json.data?.warnings ?? []).some((w) => String(w).includes('即时生效') && String(w).includes('不用重启')) && sent() === sBeforeV, 'CM111c 看视频开关进白名单、提示免重启即时生效、不触发模型实测', brief(rV));
      const hk = (await getConfig())?.hotConfigKeys;
      ok(Array.isArray(hk) && ['video.enabled', 'replyGuard.enabled'].every((k) => hk.includes(k)) && hk.length === 4, 'CM111d /api/config 下发单源热读键清单 hotConfigKeys（4 个键）', JSON.stringify(hk));
      await stop();
      // 接线（静态）：适配器 /stats 带 replyGuard、控制台原样转发、页面有第七张卡并按运行态显示"适配器当前"。
      // 运行态本身的口径由 test-reply-guard.mjs 的 RG11 锁
      const srcAdapter = readFileSync(join(HERE, '..', 'fish-adapter', 'adapter.mjs'), 'utf8');
      const srcServer = readFileSync(join(HERE, 'server.mjs'), 'utf8');
      const srcApp = readFileSync(join(HERE, 'app.js'), 'utf8');
      ok(/replyGuard:\s*guardStats\(\)/.test(srcAdapter) && /import\s*\{[^}]*guardStats[^}]*\}\s*from\s*'\.\/wake\/reply-guard\.mjs'/.test(srcAdapter), 'CM112 适配器 /stats 带上 replyGuard 运行态（静态：接线在）');
      ok(/patrol:\s*d\.patrol,[\s\S]{0,400}replyGuard:\s*d\.replyGuard/.test(srcServer), 'CM113 控制台 /api/health 把运行态原样转发给页面（静态）');
      ok(srcApp.includes("'出口质量闸'") && ['replyGuard.enabled', 'replyGuard.rewrite.enabled', 'replyGuard.rewrite.maxAttempts'].every((k) => srcApp.includes(`path: '${k}'`))
        && /adapter\?\.replyGuard/.test(srcApp) && /hotConfigKeys/.test(srcApp), 'CM114 页面有第七张卡、三个字段都在、运行态取自 /api/health、应用后的横幅按下发 hotConfigKeys 认热读字段（静态）');
    }

    // ── 阶段 K：Kimi 的两条线路（2026-12-24）——订阅套餐（Kimi Code）与开放平台按量是两家，密钥互不通用 ──
    // 直连档案多两家（kimi / kimi-code），搜索档案多一家（kimi = 开放平台 Basic 搜索）。换到 Kimi Code 要用订阅密钥、模型名 k3.2-flash、
    // 档位只认 low / high / max（不收 medium）、请求不带 thinking；搜索选 Kimi·开放平台要用开放平台密钥，订阅密钥绝不被误发过去
    //（假端点各自只认自己的密钥，发错直接 401）。预览实测仍只打本机假端点
    {
      const dK = await boot(baseCfg());
      const P = dK?.directProviders ?? {};
      const S = dK?.searchProviders ?? {};
      const subReqs = () => fakeKimiSub.requests.filter((q) => q.path.endsWith('/chat/completions'));
      const subSearches = () => fakeKimiSub.requests.filter((q) => /tools\/search$/.test(q.path));
      const openSearches = () => fakeKimiOpen.requests.filter((q) => /tools\/search$/.test(q.path));
      const openChats = () => fakeKimiOpen.requests.filter((q) => q.path.endsWith('/chat/completions'));
      ok(Boolean(P.kimi && P['kimi-code'] && S.kimi) && P['kimi-code'].baseUrl === fakeKimiSub.baseUrl && P.kimi.baseUrl === fakeKimiOpen.baseUrl
        && !('search' in P['kimi-code']) && !P.kimi.models.some((m) => m.id === 'kimi-k3.2-flash') && P['kimi-code'].models.some((m) => m.id === 'k3.2-flash'), 'CM115 /api/config 下发两家 Kimi 档案（订阅无 search、模型分开；开放平台不含未上线的 k3.2-flash）', JSON.stringify(Object.keys(P)));
      let rK = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'kimi-code' }, baseVersion: dK.baseVersion });
      ok(rK.status === 400 && String(rK.json.message).includes('上一家'), 'CM116 切到 Kimi Code 订阅却不带订阅密钥 → 400（上一家的密钥不发新供应商）', brief(rK));
      rK = await call('/config', 'PATCH', { patch: { 'glmDirect.provider': 'kimi-code', 'glmDirect.model': 'k3.2-flash', 'glmDirect.apiKey': KIMI_SUB_KEY }, baseVersion: dK.baseVersion });
      const kPrev = rK.json.data;
      const kLast = subReqs().at(-1)?.body;
      ok(rK.status === 200 && kPrev?.probe?.ok === true && kLast?.model === 'k3.2-flash' && !('thinking' in (kLast ?? {})) && kLast?.reasoning_effort === 'low'
        && subSearches().length === 0 && (kPrev?.warnings ?? []).some((w) => String(w).includes('重启')), 'CM117 切到 Kimi Code + 订阅密钥 + k3.2-flash：放行，实测发订阅请求（不带 thinking），不碰搜索', brief(rK));
      rK = await call('/config', 'PATCH', { patch: { 'glmDirect.reasoningEffort': 'medium' }, baseVersion: dK.baseVersion });
      ok(rK.status === 400 && String(rK.json.message).includes('glmDirect.reasoningEffort'), 'CM118 Kimi 的档位里写 medium → 400（只认 low / high / max），点名 reasoningEffort', brief(rK));
      // medium 被 400 拒、没落盘也没消耗 token：用上面 CM117 的 token 落盘对话配置
      const aK = await call('/config/apply', 'POST', { applyToken: kPrev?.applyToken, patchHash: kPrev?.patchHash });
      const diskK = JSON.parse(readFileSync(CFG_FILE, 'utf8'));
      ok(aK.status === 200 && diskK.glmDirect?.provider === 'kimi-code' && diskK.glmDirect?.model === 'k3.2-flash' && diskK.glmDirect?.baseUrl === fakeKimiSub.baseUrl && diskK.glmDirect?.apiKey === KIMI_SUB_KEY, 'CM119 应用后：落盘的是 Kimi Code 订阅配置（供应商 / 默认地址 / 模型 / 密钥一起落）', JSON.stringify(diskK.glmDirect));
      await stop();
      // 另起一个配置写全的实例（隔离限流桶）：对话是 Kimi Code 订阅，搜索开着、选了 Kimi·开放平台但没填密钥
      const dK2 = await boot(baseCfg({ glmDirect: { enabled: true, provider: 'kimi-code', baseUrl: fakeKimiSub.baseUrl, apiKey: KIMI_SUB_KEY, model: 'k3.2-flash', reasoningEffort: 'low' }, search: { enabled: true, provider: 'kimi' } }));
      const nOpenBefore = openSearches().length;
      let rK2 = await call('/config', 'PATCH', { patch: { 'search.maxPerDay': 25 }, baseVersion: dK2.baseVersion }); // 不碰密钥，预览不发搜索实测
      ok(rK2.status === 200 && rK2.json.data?.searchProbe === null && (rK2.json.data?.warnings ?? []).some((w) => String(w).includes('没填它的密钥')), 'CM120 对话订阅、搜索选开放平台却没填密钥：提醒不会启用，不发搜索实测', brief(rK2));
      rK2 = await call('/config', 'PATCH', { patch: { 'search.apiKey': KIMI_OPEN_KEY }, baseVersion: dK2.baseVersion });
      const oq = openSearches().at(-1);
      ok(rK2.status === 200 && rK2.json.data?.searchProbe?.ok === true && oq?.auth === `Bearer ${KIMI_OPEN_KEY}` && oq?.body?.text_query === '今日新闻'
        && openChats().length === 0 && !JSON.stringify(rK2.json).includes(KIMI_OPEN_KEY) && !JSON.stringify(rK2.json).includes(KIMI_SUB_KEY) && (rK2.json.data?.diff ?? []).find((x) => x.path === 'search.apiKey')?.to === MASK, 'CM121 填开放平台搜索密钥：实测真搜一次（带开放平台密钥，订阅密钥没发过去），响应打码', brief(rK2));
      // 换家保护对 Kimi 同样生效：配置里已存开放平台的搜索密钥，换到 DeepSeek 搜索而不带新密钥 → 400
      const dK3 = await boot(baseCfg({ search: { enabled: true, provider: 'kimi', apiKey: KIMI_OPEN_KEY } }));
      rK2 = await call('/config', 'PATCH', { patch: { 'search.provider': 'deepseek' }, baseVersion: dK3.baseVersion });
      ok(rK2.status === 400 && String(rK2.json.message).includes('上一家'), 'CM122 已存 Kimi 搜索密钥后换 DeepSeek 搜索不带密钥 → 400 换家保护', brief(rK2));
      await stop();
    }

    // ── 阶段 L：旧链路拆除的契约（2026-12-25）——旧配置键出白名单、死接口 404、任务不读隐藏任务书 ──
    {
      const dL = await boot(baseCfg());
      const keys = dL?.schemaKeys ?? [];
      ok(!keys.some((k) => k.startsWith('patrol.model.') || k.startsWith('tasks.') || k.startsWith('maintenance.')), 'CM123 白名单不再含 patrol.model / tasks.* / maintenance.* 旧键', JSON.stringify(keys.filter((k) => !k.includes('.'))));
      const r404 = [];
      for (const [p, m] of [['/api/models', 'GET'], ['/api/automations', 'GET'], ['/api/tasks/remove', 'POST'], ['/api/actions/prune', 'GET']]) {
        const rr = await call(p.replace(/^\/api/, ''), m, m === 'POST' ? { id: 'x', confirm: 'REMOVE' } : undefined);
        r404.push(rr.status);
      }
      ok(r404.every((s) => s === 404), 'CM124 旧接口 /api/models、/api/automations、/api/tasks/remove、/api/actions/prune 全部 404', JSON.stringify(r404));
      // POST /api/config/models（直连拉模型列表）必须还在（只测鉴权/参数入口，不真拉）
      const srcServer = readFileSync(join(root, 'console', 'server.mjs'), 'utf8');
      ok(srcServer.includes("url === '/api/config/models'") && !srcServer.includes('TASK_PROMPTS') && !srcServer.includes('prepareTaskRun') && !srcServer.includes('app-server') && !srcServer.includes('childSpawn(process.execPath, [cliPath') && !srcServer.includes('TASK_DENY'), 'CM125 服务端保留直连拉模型列表；不再含隐藏任务书前置 / ZCode 会话 spawn / TASK_DENY（源码静态断言）');
      await stop();
    }
  } finally {
    child?.kill();
    await fake.close().catch(() => {});
    await fakeDS.close().catch(() => {});
    await fakeStrict.close().catch(() => {});
    await fakeKimiSub.close().catch(() => {});
    await fakeKimiOpen.close().catch(() => {});
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
