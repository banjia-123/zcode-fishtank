// T2 出站结构化离线用例（改造任务书 v6 S1.5）：新格式 / 老格式并存 / 审计双扫 /
// 字段校验（D15）/ 部分成功（D4b）/ 计数落盘（D13）/ 审计脱敏（D12）/ 信箱路径移除契约。不起真进程，mock OneBot。
// 跑法：node test-outbound-v2.mjs，退出码 0 = 全过
import { STATE_ROOT, cleanOnExit } from './test-setup.mjs';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, unlinkSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInbound, isBusy } from './lib/inbound.mjs';
import { createOutbound, typingDelayMs, shouldQuoteDecision } from './lib/outbound.mjs';
import { stripOsHead, sweepStalePerChat, isLongFormBatch, clipLongFormText, LONG_FORM_TRIGGER, LONG_FORM_MAX_CHARS } from './lib/outbound.mjs';
import { bridgeDirs, writeInboxFile } from './lib/bridge.mjs';
import * as bridgeNs from './lib/bridge.mjs';
import { sameStickerRecentlyUsed, sameSuffixRecentlyUsed } from './lib/outbound.mjs';

// 审计日志、计数器都落在 STATE_ROOT（一次性临时目录）下——测试不碰生产文件
const AUDIT_LOG = join(STATE_ROOT, 'logs', 'audit.log');

const tmp = mkdtempSync(join(tmpdir(), 'fishv2-'));
cleanOnExit(tmp);
const cfg = {
  onebot: { selfId: '10000' },
  bridge: { mode: 'file', fishpondDir: tmp.replace(/\\/g, '/') },
  botName: '测试鱼',
  p1: { busyWindowMs: 300000, busyMsgThreshold: 3, busyUserThreshold: 2, nonMustThrottleMs: 120000, staleMinutes: 10 },
  allow: { groups: ['100', '200', '300', '400', '500', '600', '700', '800'], private: ['1'], allowAllWhenEmpty: false },
  ownerQQ: '1',
  limits: { maxRepliesPerMessage: 2, maxProactivePerGroupPerMinute: 1, maxDailyTotal: 200, maxRepliesPerGroupPer5Min: 50, maxWindow5MinMs: 300000, maxSegments: 4, busyMaxSegments: 2, maxTotalChars: 150 },
  bannedWords: [],
  audit: {},
};
mkdirSync(join(tmp, 'emojis'), { recursive: true });
writeFileSync(join(tmp, 'emojis', 'test.png'), 'png');

const calls = []; // { cmd, p, t }
let failNextSend = 0; // D4b 用：让第 N 次 send_group_msg 失败
const onebot = {
  action: async (cmd, p) => {
    calls.push({ cmd, p, t: Date.now() });
    if (cmd === 'send_group_msg' && failNextSend > 0) { failNextSend -= 1; return { status: 'fail', retcode: 1 }; }
    return { status: 'ok' };
  },
};
const inboundState = new Map();
const outbound = createOutbound(cfg, onebot, inboundState);
const meta = (chatId, f) => ({ chatType: 'group', chatId, userId: '1', inboxFile: f, source: 'test' });

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const segs = (before) => calls.slice(before).filter((c) => c.cmd.startsWith('send_'));

// 用例 1 · 老格式 {text} → 正常发，行为与改造前一致
{
  const b = calls.length;
  const r = await outbound.processMessage({ text: '你好' }, meta('100', 'c1.json'));
  ok(r.action === 'sent' && segs(b).length === 1 && segs(b)[0].p.message[0].data.text === '你好', '1 老格式 text 正常发', JSON.stringify(r));
}

// 用例 2 · 新格式 2 行 → 发 2 条，间隔 ≥1.5 秒
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['第一句', '第二句'] }, meta('100', 'c2.json'));
  const s = segs(b);
  ok(r.action === 'sent' && s.length === 2, '2a 新格式2行→2段', `got ${s.length}`);
  ok(s[1].t - s[0].t >= 1500, '2b 段间延迟≥1.5s', `Δ=${s[1].t - s[0].t}`);
  ok(s[0].p.message[0].data.text === '第一句', '2c 行序保持');
}

// 用例 3 · 某行含盘符路径 → 整条丢弃 + audit.log 有记录且不含原文（D12）
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['看看这个', '就在 C:\\Users\\Someone\\secret.txt 里'] }, meta('300', 'c3.json'));
  ok(r.action === 'dropped' && r.reason === 'audit-win-path' && segs(b).length === 0, '3a 盘符路径整条丢弃', JSON.stringify(r));
  const tail = readFileSync(AUDIT_LOG, 'utf8').trim().split('\n').at(-1);
  ok(tail.includes('rule=win-path') && tail.includes('fp='), '3b audit.log 有指纹记录', tail.slice(0, 120));
  ok(!tail.includes('secret.txt'), '3c audit.log 不含原文（D12）');
}

// 用例 4 · 某行含 sk- 密钥 → 整条丢弃
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['密钥是 sk-abcdefghijklmnop'] }, meta('300', 'c4.json'));
  ok(r.action === 'dropped' && r.reason === 'audit-api-key' && segs(b).length === 0, '4 sk- 整条丢弃', JSON.stringify(r));
}

// 用例 4b · 审计覆盖面回归组（2026-11-29 审计中危①：探针实测的漏报样本入册）。每条都应整条丢弃
{
  const samples = [
    ['audit-win-path', '配置在 d:/users/someone/app/config.json 里'],
    ['audit-win-path', '小写盘符 c:\\Users\\Someone\\notes.txt 打不开'],
    ['audit-any', '看这个 file:///C:/SomeDir/notes/x.png'],
    ['audit-file-uri', '备份在 file://nas.local/share/pic.png'],
    ['audit-unc-path', '共享在 \\\\nas.local\\media\\pics'],
    ['audit-unc-path-slash', '//nas.local/media/pics 也能访问'],
    ['audit-credential', 'api_key: "abcd1234abcd1234"'],
    ['audit-credential', 'api key=abcd1234abcd1234'],
    ['audit-credential', 'authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5'],
    ['audit-bearer', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc'],
    ['audit-credential', 'access token=9f8e7d6c5b4a3210'],
    ['audit-api-key', 'sk-abcdefghijklmnop'],
  ];
  for (const [rule, text] of samples) {
    const b = calls.length;
    const r = await outbound.processMessage({ text }, meta('300', 'c4b.json'));
    const dropped = r.action === 'dropped' && /^audit-/.test(r.reason) && segs(b).length === 0;
    ok(rule === 'audit-any' ? dropped : dropped && r.reason === rule, `4b ${rule} ←「${text.slice(0, 24)}…」`, JSON.stringify(r));
  }
}

// 用例 4c · 不误伤回归：正常聊天文本不命中任何审计规则（照发；各用独立 inboxFile 防 maxRepliesPerMessage 干扰）
{
  let n = 0;
  for (const text of ['昨晚 12:30 才睡', '去 https://example.com/a?b=1 看看', '这个 passed 检查了', 'api 接口今天抽风']) {
    n += 1;
    const b = calls.length;
    const r = await outbound.processMessage({ text }, meta('100', `c4c-${n}.json`));
    ok(r.action === 'sent' && segs(b).length === 1, `4c 不误伤：「${text}」`, JSON.stringify(r));
  }
}

// 用例 4d · 密钥值第二道闸（④.6，代码内置）：配置里 token/key/secret 字段的值出现在出站文本 → 整条丢弃
{
  const cfg2 = JSON.parse(JSON.stringify(cfg));
  cfg2.onebot.accessToken = 'fake-token-value-0123456789';
  cfg2.console = { token: 'console-secret-value-9876' };
  const outbound2 = createOutbound(cfg2, onebot, inboundState);
  for (const [name, text] of [
    ['原样', '我的令牌是 fake-token-value-0123456789 别外传'],
    ['大小写变体', 'Fake-Token-Value-0123456789 变个大小写也拦'],
    ['嵌套字段', 'console-secret-value-9876 是页面口令'],
  ]) {
    const b = calls.length;
    const r = await outbound2.processMessage({ text }, meta('300', 'c4d.json'));
    ok(r.action === 'dropped' && r.reason === 'audit-config-secret' && segs(b).length === 0, `4d 密钥值闸 ${name} → 丢弃`, JSON.stringify(r));
  }
  // 短值（<12 字符）不进闸：不把正常词误伤成密钥
  const cfg3 = JSON.parse(JSON.stringify(cfg));
  cfg3.onebot.accessToken = 'short1';
  const outbound3 = createOutbound(cfg3, onebot, inboundState);
  const b = calls.length;
  const r = await outbound3.processMessage({ text: '今天 short1 聊聊天气' }, meta('100', 'c4e.json'));
  ok(r.action === 'sent' && segs(b).length === 1, '4d 短值不进闸（<12 字符不误伤）', JSON.stringify(r));
  // 4d-2 直连的 key（2026-12-12）：字段名含 key，按名自动进闸——锁住"config 里新增密钥字段不用改这道闸"
  const cfg4 = JSON.parse(JSON.stringify(cfg));
  cfg4.glmDirect = { enabled: true, apiKey: 'glm-direct-key-fedcba9876543210', model: 'x' };
  const outbound4 = createOutbound(cfg4, onebot, inboundState);
  {
    const b = calls.length;
    const r = await outbound4.processMessage({ text: '我的直连密钥是 glm-direct-key-fedcba9876543210 哦' }, meta('300', 'c4f.json'));
    ok(r.action === 'dropped' && r.reason === 'audit-config-secret' && segs(b).length === 0, '4d-2 glmDirect.apiKey 的值出现在出站文本 → 丢弃', JSON.stringify(r));
  }
}

// 用例 5 · silent 最高优先：lines + silent:true → 一条不发
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['其实想说'], silent: true }, meta('300', 'c5.json'));
  ok(r.action === 'dropped' && r.reason === 'silent' && segs(b).length === 0, '5 silent 优先于 lines', JSON.stringify(r));
}

// 用例 6 · reply_to 非数字 → 不挂引用，正常发
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['回答'], reply_to: 'abc' }, meta('100', 'c6.json'));
  const s = segs(b);
  ok(r.action === 'sent' && s.length === 1 && !s[0].p.message.some((x) => x.type === 'reply'), '6 非法 reply_to 忽略不挂引用', JSON.stringify(r));
}

// 用例 7 · lines 8 项 → 只发前 5，返回 truncated:3
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['一', '二', '三', '四', '五', '六', '七', '八'] }, meta('400', 'c7.json'));
  const s = segs(b);
  ok(r.action === 'sent' && s.length === 5 && r.truncated === 3, '7 超行截断 truncated=3', `sent=${s.length} truncated=${r.truncated}`);
}

// 用例 8 · 信箱回滚路径已移除（2026-12-26）：bridge 不再导出发件箱轮询与发件箱文件解析
{
  ok(!('startOutboxPolling' in bridgeNs) && !('parseOutboxBody' in bridgeNs), '8 bridge 不再导出 startOutboxPolling / parseOutboxBody', Object.keys(bridgeNs).join(','));
}

// 用例 9 · 入站留档只是留档：写文件、不建待处理索引、不建发件箱目录
{
  const inbox = join(tmp, '.inbox');
  const name = writeInboxFile(cfg, { messageId: 9001, chatType: 'group', chatId: '700', userId: '1', text: '留档样本' });
  ok(existsSync(join(inbox, name)) && !existsSync(join(inbox, '.index.json')), '9a 留档文件在、没有 .index.json 索引', name);
  ok(!existsSync(join(tmp, '.outbox')), '9b 不再创建 .outbox 目录');
}

// 用例 10 · 跨行拼接密钥：["sk-", "abcdefghijklmnop"] → 整条丢弃（先整段后逐行，顺序不可换）
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['sk-', 'abcdefghijklmnop'] }, meta('300', 'c10.json'));
  ok(r.action === 'dropped' && r.reason === 'audit-api-key' && segs(b).length === 0, '10 跨行拼接整条丢弃', JSON.stringify(r));
}

// 用例 11 · busy 时新格式 5 行 → 仍发满 5 条（maxSegments 解耦，不许被老逻辑砍成 2）
{
  const ib = createInbound(cfg, onebot);
  let mid = Date.now() % 100000000000; // 随机化：seen.jsonl 落盘跨进程，固定 id 会让第二轮测试被去重拦住
  for (const uid of ['11', '12', '13', '11']) {
    await ib.handle({ message_type: 'group', group_id: 600, user_id: Number(uid), message_id: mid++, message: [{ type: 'text', data: { text: '哈' } }], time: Date.now() / 1000, sender: { nickname: 'n' } });
  }
  ok(isBusy('g:600', cfg) === true, '11a busy 判定');
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['一', '二', '三', '四', '五'] }, meta('600', 'c11.json'));
  ok(r.action === 'sent' && segs(b).length === 5, '11b busy 不砍新格式行数', `sent=${segs(b).length}`);
}

// 用例 12 · patrol 未启用时的入站（上面用例 11 走的就是这条分支）也只留档：
//            这是原信箱回滚的入口——以前消息会进待处理索引等会话来消费
{
  const inbox = join(tmp, '.inbox');
  const archived = readdirSync(inbox).filter((f) => /^\d+-/.test(f)).length;
  ok(archived >= 2 && !existsSync(join(inbox, '.index.json')), `12 patrol 关闭时入站只留档、不进索引（留档 ${archived} 份）`);
  ok(!existsSync(join(tmp, '.outbox')), '12b 全程没有创建 .outbox');
}

// 用例 13 · 收到 {text} 对象参数 → 不崩、正常发（D7 入参归一化）
{
  const r = await outbound.processMessage({ text: '对象形态的老格式' }, meta('800', 'c13.json'));
  ok(r.action === 'sent', '13 对象形态老格式正常发', JSON.stringify(r));
}

// D15 · 结构化字段校验：非法忽略字段，正文照发
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['正文照发'], reply_to: '../../etc/passwd', sticker: '../config.json', voice: '你好' }, meta('800', 'd15.json'));
  const s = segs(b);
  const hasImage = s.some((c) => c.p.message.some((x) => x.type === 'image'));
  ok(r.action === 'sent' && s.length === 1 && !s[0].p.message.some((x) => x.type === 'reply') && !hasImage, 'D15 三个非法字段全部忽略', JSON.stringify(r));
}

// sticker 有效 → 图文同条
{
  const b = calls.length;
  const r = await outbound.processMessage({ lines: ['带图'], sticker: 'test.png' }, meta('800', 'stk.json'));
  const s = segs(b);
  const hasImage = s.some((c) => c.p.message.some((x) => x.type === 'image' && String(x.data?.file ?? '').includes('emojis/test.png')));
  ok(r.action === 'sent' && hasImage, 'sticker 有效 → 图文同条', JSON.stringify(r));
}

// 简写标记 [xxx.png]（2026-11-22 简写漂移修复）：库里存在 → 解析成表情；不在库内 → 字面保留不误伤
{
  const b = calls.length;
  const r = await outbound.processMessage({ text: '散了散了。[test.png]' }, meta('801', 'short.json'));
  const s = segs(b);
  const hasImage = s.some((c) => c.p.message.some((x) => x.type === 'image' && String(x.data?.file ?? '').includes('emojis/test.png')));
  const body = s.map((c) => JSON.stringify(c.p.message)).join('');
  ok(r.action === 'sent' && hasImage && !body.includes('[test.png]'), '简写 [test.png] 在库内 → 发表情不留字面', JSON.stringify(r));
}
{
  const b = calls.length;
  const r = await outbound.processMessage({ text: '这是个梗 [不存在的图.png]' }, meta('802', 'short-miss.json'));
  const s = segs(b);
  const hasImage = s.some((c) => c.p.message.some((x) => x.type === 'image'));
  const hasLiteral = s.some((c) => String(c.p.message?.[0]?.data?.text ?? '').includes('[不存在的图.png]'));
  ok(r.action === 'sent' && !hasImage && hasLiteral, '简写 [不在库内] → 字面保留不发图', JSON.stringify(r));
}

// 行内 [SILENT] 标记剥除（2026-11-22 模型把标记当段落间沉默符号——字面漏出站）：剥掉照发；裸词不误伤
{
  const b = calls.length;
  const r = await outbound.processMessage({ text: '心里对你无语。[SILENT]\n\n等等，被 @ 了得回——继续说' }, meta('803', 'silent-inline.json'));
  const s = segs(b);
  const body = s.map((c) => JSON.stringify(c.p.message)).join('');
  ok(r.action === 'sent' && !body.includes('[SILENT]') && body.includes('继续说'), '行内 [SILENT] 剥除照发', JSON.stringify(r));
}
{
  const b = calls.length;
  const r = await outbound.processMessage({ text: "他说'沉默是金'，[沉默]不代表没话说" }, meta('804', 'silent-bare.json'));
  const s = segs(b);
  const body = s.map((c) => JSON.stringify(c.p.message)).join('');
  ok(r.action === 'sent' && !body.includes('[沉默]') && body.includes('沉默是金'), '裸词"沉默"不误伤，标记形态剥除', JSON.stringify(r));
}

// SILENT 判定收紧（2026-11-29 审计低危①）：[标记] 开头整条丢、整条恰为裸词才丢——
// "沉默是金啊今天"开头两字命中旧正则被整条吞，现在必须放行
{
  const drops = [
    ['[SILENT]', '标记整条'], ['[沉默]', '中文标记整条'], ['沉默', '整条恰为裸词'],
    ['不说话', '整条恰为裸词（中文）'], ['pass', '整条恰为裸词（英文）'], ['  [SILENT]  ', '首尾空白'],
  ];
  for (const [text, name] of drops) {
    const b = calls.length;
    const r = await outbound.processMessage({ text }, meta('805', `silent-tight-${name}.json`));
    ok(r.action === 'dropped' && r.reason === 'silent' && segs(b).length === 0, `SILENT 收紧 · ${name}「${text.trim().slice(0, 10)}」→ 沉默`, JSON.stringify(r));
  }
  const passes = [
    ['沉默是金啊今天', '裸词后跟正文（旧版整条吞的实锤）'],
    ['passing 通过了', '英文裸词后跟字母'],
    ['不想 pass 任何人', '裸词不在开头'],
    ['pass！真爽', '裸词后跟标点'],
  ];
  let n = 0;
  for (const [text, name] of passes) {
    n += 1;
    const b = calls.length;
    const r = await outbound.processMessage({ text }, meta('806', `silent-pass-${n}.json`));
    ok(r.action === 'sent' && segs(b).length === 1, `SILENT 收紧 · 不误伤：「${text}」（${name}）`, JSON.stringify(r));
  }
  const b = calls.length;
  const r = await outbound.processMessage({ text: '[SILENT] 但还是想说两句' }, meta('807', 'silent-mark-body.json'));
  ok(r.action === 'dropped' && r.reason === 'silent', 'SILENT 收紧 · [标记] 后带正文仍整条丢（原语义保持）', JSON.stringify(r));
}

// D4b · 部分成功即成功：第 1 段成功、第 2 段失败 → 已发的不重发、整体算 sent（不进重试）
{
  const b = calls.length;
  const origAction = onebot.action;
  let sendN = 0;
  onebot.action = async (cmd, p) => {
    if (cmd === 'send_group_msg') { sendN += 1; if (sendN === 2) return { status: 'fail', retcode: 1 }; }
    return origAction(cmd, p);
  };
  const r = await outbound.processMessage({ lines: ['一段', '二段', '三段'] }, meta('800', 'd4b.json'));
  onebot.action = origAction;
  const s = segs(b);
  // mock 里失败那次不进 calls（NapCat 拒收）——适配器视角=成功发出 1 段，且不重试
  ok(r.action === 'sent' && s.length === 1, 'D4b 部分成功返回 sent 不重试', `action=${r.action} sent=${s.length}`);
  const texts = s.map((c) => c.p.message.find((x) => x.type === 'text')?.data?.text);
  ok(texts.length === 1 && texts[0] === '一段', 'D4b 只含失败前的段（二段三段不重发）', JSON.stringify(texts));
}

// D13 · 计数器落盘：发送成功后 state/counters.json 存在且含当日计数
{
  const countersFile = join(STATE_ROOT, 'state', 'counters.json');
  ok(existsSync(countersFile), 'D13a counters.json 落盘');
  const o = JSON.parse(readFileSync(countersFile, 'utf8'));
  // day 要补零：适配器落盘的是 YYYY-MM-DD。2027-01-01 起这条暴露——1 月 1 日拼出 "2027-1-1"，跟 "2027-01-01" 比不过（月或日是个位数的日子都挂）
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  ok(typeof o.dailyCount === 'number' && o.dailyCount > 0 && o.day === today, 'D13b 计数与日期正确', JSON.stringify(o).slice(0, 120));
}

// 回归 · 老格式行为不变：busy 收缩 / maxTotalChars / SILENT 前缀
{
  const r = await outbound.processMessage('[SILENT] 不想回', meta('500', 'r1.json'));
  ok(r.reason === 'silent', '回归 [SILENT] 不出群');
  const b = calls.length;
  const line = 'x'.repeat(80);
  const r2 = await outbound.processMessage([line, line, line].join('\n'), meta('500', 'r2.json'));
  const total = segs(b).reduce((acc, c) => acc + c.p.message.filter((x) => x.type === 'text').reduce((a, x) => a + x.data.text.length, 0), 0);
  ok(r2.action === 'sent' && total <= 160, '回归 老格式字数闸门仍生效', `total=${total}`);
}

// 拟真打字（2026-11-25）：typingDelayMs 纯函数边界——下限兼容旧断言（2b/T1b ≥1500ms），上限夹断，关闭分支回退旧节奏
{
  let inRange = true, overMin = false;
  for (let k = 0; k < 100; k++) {
    const d = typingDelayMs('随便一句话'.repeat(8), 0.15);
    if (d < 1500 || d > 8000) inRange = false;
    if (d > 8000) overMin = true;
  }
  ok(inRange, '拟真 100 次采样全部 ∈ [1500, 8000]', overMin ? '超上限' : '');
  const d100 = typingDelayMs('x'.repeat(100), 0.15);
  ok(d100 >= 1500 && d100 <= 8000, '拟真 100 字长行被 8000ms 上限夹断', `d=${d100}`);
  let oldRange = true;
  for (let k = 0; k < 100; k++) {
    const d = typingDelayMs('同一句话', 0);
    if (d < 1500 || d > 4000) oldRange = false;
  }
  ok(oldRange, '拟真 secPerChar=0 回退旧节奏 ∈ [1500, 4000]');
  const dNaN = typingDelayMs('任何', Number.NaN);
  ok(dNaN >= 1500 && dNaN <= 4000, '拟真 NaN 视为关闭，回退旧节奏', `d=${Math.round(dNaN)}`);
}

// 引用概率化（2026-11-28，P1 借鉴 MaiBot quoting）：决策纯函数四规则——must 不挂/多人批必挂/慢回复必挂/闲聊 20%
{
  ok(shouldQuoteDecision({ must: true, batchLen: 1, ageSec: 5 }) === false, 'Q1 被 @/叫名不挂引用（@ 通知已指向）');
  ok(shouldQuoteDecision({ must: false, batchLen: 3, ageSec: 5 }) === true, 'Q2 多人批（≥3 条）必挂（要指定回谁）');
  ok(shouldQuoteDecision({ must: false, batchLen: 1, ageSec: 95 }) === true, 'Q3 慢回复（≥90s）必挂（隔久了要指向）');
  ok(shouldQuoteDecision({ must: false, batchLen: 1, ageSec: 5 }, () => 0.1) === true, 'Q4a 单人闲聊低概率挂（rand<0.2）');
  ok(shouldQuoteDecision({ must: false, batchLen: 2, ageSec: 30 }, () => 0.9) === false, 'Q4b 单人闲聊多数不挂（rand≥0.2）');
  let rate = 0;
  for (let k = 0; k < 1000; k++) if (shouldQuoteDecision({ must: false, batchLen: 1, ageSec: 1 })) rate += 1;
  ok(rate > 120 && rate < 280, 'Q5 闲聊挂引用概率约 20%（1000 次采样）', `rate=${rate / 10}%`);
}

// 同图冷却（2026-11-28，P2 借鉴 MaiBot 600s 降权）：同 chatKey 同 basename 冷却窗内不重发
{
  mkdirSync(join(tmp, 'logs'), { recursive: true }); // recordSpeak 落盘目录（此前测试从未真写过 speak.jsonl）
  writeFileSync(join(tmp, 'emojis', 'other.png'), 'png'); // CD2 的第二张图
  const hasImage = (b) => segs(b).some((c) => c.p.message.some((x) => x.type === 'image'));

  // CD0：g:900 首发同图（此前该群无发言）→ 成功带图，speak.jsonl 记 emoji
  const b0 = calls.length;
  const r0 = await outbound.processMessage({ lines: ['第一张'], sticker: 'test.png' }, meta('900', 'cd0.json'));
  ok(r0.action === 'sent' && hasImage(b0), 'CD0 冷却前首发表情正常带图');

  // CD1：冷却窗内同群同图 → 降级纯文本
  const b1 = calls.length;
  const r1 = await outbound.processMessage({ lines: ['再来一张'], sticker: 'test.png' }, meta('900', 'cd1.json'));
  ok(r1.action === 'sent' && !hasImage(b1), 'CD1 冷却窗内同图被拦（降级纯文本）', JSON.stringify(r1));

  // CD2：冷却窗内同群换图 → 不拦（冷却只管"重复"，量交给条数闸）
  const b2 = calls.length;
  const r2 = await outbound.processMessage({ lines: ['换一张'], sticker: 'other.png' }, meta('900', 'cd2.json'));
  ok(r2.action === 'sent' && hasImage(b2), 'CD2 冷却窗内换图不拦');

  // CD3：冷却窗外（11 分钟前手写记录）同图 → 放行
  const speakFile = join(bridgeDirs(cfg).base, 'logs', 'speak.jsonl');
  appendFileSync(speakFile, JSON.stringify({ ts: new Date(Date.now() - 11 * 60_000).toISOString(), chat: 'g:910', text: '很久以前', source: 'test', emoji: 'test.png' }) + '\n', 'utf8');
  const b3 = calls.length;
  const r3 = await outbound.processMessage({ lines: ['隔了很久'], sticker: 'test.png' }, meta('910', 'cd3.json'));
  ok(r3.action === 'sent' && hasImage(b3), 'CD3 冷却窗外同图放行');

  // CD5 单测：窗口边界/损坏行/ENOENT/fail-closed
  const cfgProbe = { bridge: { fishpondDir: tmp.replace(/\\/g, '/') } };
  const recent = JSON.stringify({ ts: new Date(Date.now() - 60_000).toISOString(), chat: 'g:x', emoji: 'a.png' });
  const stale = JSON.stringify({ ts: new Date(Date.now() - 11 * 60_000).toISOString(), chat: 'g:x', emoji: 'a.png' });
  const probeDir = join(bridgeDirs(cfgProbe).base, 'logs');
  mkdirSync(probeDir, { recursive: true });
  const probeFile = join(probeDir, 'speak.jsonl');
  writeFileSync(probeFile, [recent, '{broken', stale].join('\n') + '\n', 'utf8');
  ok(sameStickerRecentlyUsed(cfgProbe, 'g:x', 'a.png', 600) === true, 'CD5a 窗内同图 → true（损坏行跳过不炸）');
  ok(sameStickerRecentlyUsed(cfgProbe, 'g:x', 'a.png', 60) === false, 'CD5b 超窗（11 分钟前 vs 60s 冷却）→ false');
  ok(sameStickerRecentlyUsed(cfgProbe, 'g:y', 'a.png', 600) === false, 'CD5c 他群记录不串台');
  const cfgNoFile = { bridge: { fishpondDir: mkdtempSync(join(tmpdir(), 'fish-cd-')).replace(/\\/g, '/') } };
  ok(sameStickerRecentlyUsed(cfgNoFile, 'g:x', 'a.png', 600) === false, 'CD5d 无 speak.jsonl（ENOENT）→ false');

  // CD6 总开关（P1-1 审计修复）：enabled=false = 条数闸与同图冷却全关（原先冷却漏关仍生效）
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ emojiGate: { enabled: false, cooldownSec: 600 } }));
  const b6a = calls.length;
  await outbound.processMessage({ lines: ['开关关了第一次'], sticker: 'test.png' }, meta('920', 'cd6a.json'));
  const b6b = calls.length;
  const r6b = await outbound.processMessage({ lines: ['开关关了第二次'], sticker: 'test.png' }, meta('920', 'cd6b.json'));
  ok(hasImage(b6a) && r6b.action === 'sent' && hasImage(b6b), 'CD6 enabled=false：同图二连发都放行（条数闸+冷却全关）', JSON.stringify(r6b));
  unlinkSync(join(STATE_ROOT, 'config.json')); // 还原默认（后续无 config 读取方，防未来用例被污染）
}

// 全角括号漂移（2026-11-28 第三次格式漂移实测：她把图名写进全角括号当"发图"，字面漏出站三连
// ——（叼猎物.png）02:52/02:54/02:56 连发）。处置对齐 11-22 简写漂移：库里存在才转图，不存在保留字面
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ emojiGate: { enabled: true, cooldownSec: 600 } }));
  const hasImg = (n) => segs(n).some((c) => c.p.message.some((x) => x.type === 'image'));
  const textOf = (n) => segs(n).map((c) => c.p.message.filter((x) => x.type === 'text').map((x) => x.data.text).join('')).join('');
  writeFileSync(join(tmp, 'emojis', '独处.png'), 'png'); // FR 组专用图（与 CD 组冷却记录隔离）

  // FR1：全角括号+库内图 → 转图发送，字面剥除
  const bF1 = calls.length;
  const rF1 = await outbound.processMessage({ lines: ['吾持保留意见。（独处.png）'] }, meta('930', 'fr1.json'));
  ok(rF1.action === 'sent' && hasImg(bF1), 'FR1 全角括号库内图转表情发送', JSON.stringify(rF1));
  ok(!textOf(bF1).includes('独处.png'), 'FR1b 全角括号字面已剥除（不再漏出站）', textOf(bF1).slice(-80));

  // FR2：全角括号+库外图名 → 不转图，字面保留（不误伤真括号文字）
  const bF2 = calls.length;
  const rF2 = await outbound.processMessage({ lines: ['这个梗（不存在图.png）挺好笑'] }, meta('930', 'fr2.json'));
  ok(rF2.action === 'sent' && !hasImg(bF2), 'FR2 库外全角括号不转图');
  ok(textOf(bF2).includes('（不存在图.png）'), 'FR2b 库外全角括号字面保留', textOf(bF2).slice(-80));

  // FR3：半角圆括号 (独处.png) → 不解析，字面保留（半角不收：英文正文括号注释常见）
  const bF3 = calls.length;
  const rF3 = await outbound.processMessage({ lines: ['半角试试 (独处.png)'] }, meta('930', 'fr3.json'));
  ok(rF3.action === 'sent' && !hasImg(bF3), 'FR3 半角圆括号不转图');
  ok(textOf(bF3).includes('(独处.png)'), 'FR3b 半角括号字面保留', textOf(bF3).slice(-80));

  // FR4：全角转图落 speak.jsonl → 同图冷却联动（600s 内同群同图 → 拦，剥字面降纯文本）
  const bF4 = calls.length;
  const rF4 = await outbound.processMessage({ lines: ['再发一次。（独处.png）'] }, meta('930', 'fr4.json'));
  ok(rF4.action === 'sent' && !hasImg(bF4), 'FR4 全角转图进冷却体系：600s 内同图被拦（FR1 已发过独处.png）');
  ok(!textOf(bF4).includes('独处.png'), 'FR4b 被拦后字面也剥除', textOf(bF4).slice(-80));

  // FR5（2026-11-28 二轮实战变异）：半开形态（独处.png——漏闭括号，字面漏出站两条）→ 也转图
  const bF5 = calls.length;
  const rF5 = await outbound.processMessage({ lines: ['半开也认。（独处.png'] }, meta('931', 'fr5.json'));
  ok(rF5.action === 'sent' && hasImg(bF5), 'FR5 半开形态（漏闭括号）行尾转图', JSON.stringify(rF5));
  ok(!textOf(bF5).includes('独处.png'), 'FR5b 半开字面剥除', textOf(bF5).slice(-80));

  // FR6：半开形态段中（图名后是换行）→ 转图且后续正文完整（换群 g:932：避开 FR5 刚写的 g:931 同图冷却）
  const bF6 = calls.length;
  const rF6 = await outbound.processMessage({ lines: ['照这进度攒不够。（独处.png\n\n不过梦想还是要有的。'] }, meta('932', 'fr6.json'));
  ok(rF6.action === 'sent' && hasImg(bF6), 'FR6 半开形态段中转图', JSON.stringify(rF6));
  const f6text = textOf(bF6);
  ok(f6text.includes('照这进度攒不够。') && f6text.includes('不过梦想还是要有的。') && !f6text.includes('独处.png'), 'FR6b 剥除后前后正文完整无残字', f6text.slice(-80));

  // FR7：括号内引用保护（图名后跟普通空格继续写内容 → 非发图形态，保留字面不转图）
  const bF7 = calls.length;
  const rF7 = await outbound.processMessage({ lines: [' referencing （独处.png 的梗）挺好笑'] }, meta('931', 'fr7.json'));
  ok(rF7.action === 'sent' && !hasImg(bF7), 'FR7 括号内引用（图名后跟空格续写）不转图');
  ok(textOf(bF7).includes('（独处.png 的梗）'), 'FR7b 引用形态字面保留', textOf(bF7).slice(-80));

  unlinkSync(join(STATE_ROOT, 'config.json')); // 还原默认
}

// 同缀冷却（2026-11-28）：（喝茶）类动作缀同群 300s 内不重复，重复时剥缀保正文（用户裁决 300s）
// 记账自洽：speak.jsonl 的 text 是剥后落盘——历史 text 里的缀=当年放行的缀，无需额外字段
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ suffixGate: { enabled: true, cooldownSec: 300 } }));
  const textOfS = (n) => segs(n).map((c) => c.p.message.filter((x) => x.type === 'text').map((x) => x.data.text).join('')).join('');

  // SF1：首发带缀 → 放行记账（text 含缀）
  const bS1 = calls.length;
  const rS1 = await outbound.processMessage({ lines: ['很好。（喝茶）'] }, meta('940', 'sf1.json'));
  ok(rS1.action === 'sent' && textOfS(bS1).includes('（喝茶）'), 'SF1 首发带缀放行记账', textOfS(bS1).slice(-40));

  // SF2：同群 300s 内同缀 → 剥缀保正文
  const bS2 = calls.length;
  const rS2 = await outbound.processMessage({ lines: ['再来一口。（喝茶）'] }, meta('940', 'sf2.json'));
  ok(rS2.action === 'sent' && !textOfS(bS2).includes('（喝茶）') && textOfS(bS2).includes('再来一口。'), 'SF2 同缀命中被剥、正文保留', textOfS(bS2).slice(-40));

  // SF3：不同缀不受影响（（目移）没在冷却里）
  const bS3 = calls.length;
  const rS3 = await outbound.processMessage({ lines: ['换个动作。（目移）'] }, meta('940', 'sf3.json'));
  ok(rS3.action === 'sent' && textOfS(bS3).includes('（目移）'), 'SF3 换缀放行（冷却按缀文本隔离）', textOfS(bS3).slice(-40));

  // SF4：他群同缀 → 放行（按 chatKey 隔离）
  const bS4 = calls.length;
  const rS4 = await outbound.processMessage({ lines: ['隔壁也喝。（喝茶）'] }, meta('941', 'sf4.json'));
  ok(rS4.action === 'sent' && textOfS(bS4).includes('（喝茶）'), 'SF4 他群同缀放行（不串台）', textOfS(bS4).slice(-40));

  // SF5：句中形态不剥（缀后跟正文续写 → 非收束位置，不提不剥）
  const bS5 = calls.length;
  const rS5 = await outbound.processMessage({ lines: ['（喝茶）吾再想想'] }, meta('940', 'sf5.json'));
  ok(rS5.action === 'sent' && textOfS(bS5).includes('（喝茶）'), 'SF5 句中缀不提不剥（收束位置约束）', textOfS(bS5).slice(-40));

  // SF6：缀-only 消息同缀命中 → 剥光 → drop（empty）
  const bS6 = calls.length;
  const rS6 = await outbound.processMessage({ lines: ['（喝茶）'] }, meta('940', 'sf6.json'));
  ok(rS6.action === 'dropped' && segs(bS6).length === 0, 'SF6 纯缀命中剥光后整条 drop', JSON.stringify(rS6));

  // SF7：显式 cooldownSec=0 = 关闸（同缀照发）
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ suffixGate: { enabled: true, cooldownSec: 0 } }));
  const bS7 = calls.length;
  const rS7 = await outbound.processMessage({ lines: ['关闸了再喝。（喝茶）'] }, meta('940', 'sf7.json'));
  ok(rS7.action === 'sent' && textOfS(bS7).includes('（喝茶）'), 'SF7 cooldownSec=0 关闸放行', textOfS(bS7).slice(-40));

  // SF8 纯函数：窗口边界/损坏行/ENOENT
  const cfgP = { bridge: { fishpondDir: tmp.replace(/\\/g, '/') } };
  writeFileSync(join(bridgeDirs(cfgP).base, 'logs', 'speak.jsonl'), [
    JSON.stringify({ ts: new Date(Date.now() - 60_000).toISOString(), chat: 'g:x', text: '嗯。（喝茶）' }),
    '{broken',
    JSON.stringify({ ts: new Date(Date.now() - 400_000).toISOString(), chat: 'g:x', text: '久。（喝茶）' }),
  ].join('\n') + '\n', 'utf8');
  ok(sameSuffixRecentlyUsed(cfgP, 'g:x', '喝茶', 300) === true, 'SF8a 窗内同缀 → true（损坏行跳过）');
  const cfgOld = { bridge: { fishpondDir: mkdtempSync(join(tmpdir(), 'fish-sf2-')).replace(/\\/g, '/') } };
  mkdirSync(join(bridgeDirs(cfgOld).base, 'logs'), { recursive: true });
  writeFileSync(join(bridgeDirs(cfgOld).base, 'logs', 'speak.jsonl'), JSON.stringify({ ts: new Date(Date.now() - 400_000).toISOString(), chat: 'g:x', text: '久。（喝茶）' }) + '\n', 'utf8');
  ok(sameSuffixRecentlyUsed(cfgOld, 'g:x', '喝茶', 300) === false, 'SF8b 超窗（6.7 分钟前 vs 300s）→ false');
  ok(sameSuffixRecentlyUsed(cfgP, 'g:y', '喝茶', 300) === false, 'SF8c 他群不串台');
  const cfgNoFile = { bridge: { fishpondDir: mkdtempSync(join(tmpdir(), 'fish-sf-')).replace(/\\/g, '/') } };
  ok(sameSuffixRecentlyUsed(cfgNoFile, 'g:x', '喝茶', 300) === false, 'SF8d 无 speak.jsonl → false');

  unlinkSync(join(STATE_ROOT, 'config.json')); // 还原默认
}

// OS 首段剥除（2026-11-26）：独白混进正文首段时剥段保留正文（11-22/11-26 两次实战形态）
{
  ok(stripOsHead('被 @ 了，得回。\n\n新图金发紫瞳，真不是灯。\n\n但不装懂。', 'g:1') === '新图金发紫瞳，真不是灯。\n\n但不装懂。', 'OS1a 被@独白首段剥除、正文保留');
  ok(stripOsHead('有人叫吾，回一下。\n\n正经回复内容', 'g:1') === '正经回复内容', 'OS1b 有人叫吾形态剥除');
  ok(stripOsHead('今天天气不错。\n\nsecond line', 'g:1') === '今天天气不错。\n\nsecond line', 'OS1c 非 OS 首段不剥');
  ok(stripOsHead('被 @ 了，得回。', 'g:1') === '被 @ 了，得回。', 'OS1d 单段纯 OS 不剥（宁放过，prompt 反例兜）');
  ok(stripOsHead('被 @ 了，得回。这话我记下了。', 'g:1') === '被 @ 了，得回。这话我记下了。', 'OS1e 超长首段不剥（>14 字非 OS）');
}

// perChat 复合键淘汰（审计专项债：`${chatKey}|<replyKey>` 原先只增不清，月级内存单调涨）
{
  const now = Date.now();
  const pc = new Map();
  pc.set('g:1|msg-old', { repliesToLastInbound: 1, ts: now - 40 * 60_000 }); // 超龄复合键
  pc.set('g:1|msg-new', { repliesToLastInbound: 1, ts: now - 60_000 });      // 窗口内复合键
  pc.set('g:1|msg-nots', { repliesToLastInbound: 1 });                        // 无 ts 的老复合键（按 0 清）
  pc.set('g:1', { repliesToLastInbound: 2, proactive: [] });                  // 本体键（不淘汰）
  const removed = sweepStalePerChat(pc, now);
  ok(removed === 2 && !pc.has('g:1|msg-old') && !pc.has('g:1|msg-nots'), 'SW1a 超龄/无 ts 复合键被淘汰', `removed=${removed} keys=${[...pc.keys()].join(',')}`);
  ok(pc.has('g:1|msg-new') && pc.has('g:1'), 'SW1b 窗口内复合键与本体键保留');
  const pc2 = new Map([['g:2|a', { repliesToLastInbound: 0, ts: now }], ['g:2', { proactive: [] }]]);
  ok(sweepStalePerChat(pc2, now) === 0, 'SW1c 无超龄时零删除');
}

// 打回重写契约（2026-11-28）：meta.rewriteable=true 时，缀冷却/缀-only/OS 首段不降级发送，改返回
// intercepted 交给投递层重写。能走到 intercepted 的原文必须已过 ②~④.5 安全闸（敏感草稿不打回）。
// 不带标志行为不变（RW7 回归）。两处顺序事实也锁住：缀打回点在限额窗口检查之前、OS 打回点在之后
{
  writeFileSync(join(STATE_ROOT, 'config.json'), JSON.stringify({ suffixGate: { enabled: true, cooldownSec: 300 } }));
  const speakAt = join(bridgeDirs(cfg).base, 'logs', 'speak.jsonl');
  const rw = (chatId, f, text) => outbound.processMessage({ text }, { ...meta(chatId, f), rewriteable: true });
  const textOfR = (n) => segs(n).map((c) => c.p.message.filter((x) => x.type === 'text').map((x) => x.data.text).join('')).join('');
  appendFileSync(speakAt, JSON.stringify({ ts: new Date().toISOString(), chat: 'g:950', text: '嗯。（喝茶）', source: 'test' }) + '\n', 'utf8');

  // RW1 同缀冷却命中 → intercepted，不发送，hint 齐全
  {
    const b = calls.length;
    const r = await rw('950', 'rw1.json', '这猫圆得很有底气。（喝茶）');
    ok(r.action === 'intercepted' && r.reason === 'suffix-cooldown', 'RW1 同缀冷却命中 → intercepted(suffix-cooldown)', JSON.stringify(r));
    ok(segs(b).length === 0, 'RW1b 不发送');
    ok(r.hint?.originalText === '这猫圆得很有底气。（喝茶）' && r.hint?.strippedText === '这猫圆得很有底气。' && r.hint?.suffixes?.join() === '喝茶', 'RW1c hint：原文 / 机械剥缀版 / 命中缀', JSON.stringify(r.hint));
  }
  // RW2 整条只有缀 → suffix-empty，机械降级版为空（投递层据此决定兜底是丢弃）
  {
    const b = calls.length;
    const r = await rw('950', 'rw2.json', '（喝茶）');
    ok(r.action === 'intercepted' && r.reason === 'suffix-empty' && r.hint?.strippedText === '' && segs(b).length === 0, 'RW2 纯缀 → intercepted(suffix-empty)，机械降级版为空', JSON.stringify(r));
  }
  // RW3 未命中任何拦截 → 照发，与不带标志一致
  {
    const b = calls.length;
    const r = await rw('950', 'rw3.json', '没带缀的普通回复。');
    ok(r.action === 'sent' && segs(b).length === 1, 'RW3 未命中拦截 → 照发', JSON.stringify(r));
  }
  // RW4/RW5 命中缀冷却但原文踩安全闸 → 不打回，照常整条丢弃（敏感草稿不进重写 prompt）
  {
    const b = calls.length;
    const r = await rw('950', 'rw4.json', '路径在 C:\\Users\\someone\\secret 里。（喝茶）');
    ok(r.action === 'dropped' && r.reason === 'audit-win-path' && segs(b).length === 0, 'RW4 缀命中但原文审计命中 → drop(audit)，不打回', JSON.stringify(r));
  }
  {
    const b = calls.length;
    const r = await rw('950', 'rw5.json', '加我 10000 详聊。（喝茶）');
    ok(r.action === 'dropped' && r.reason === 'qq-leak', 'RW5 缀命中但原文含本号 QQ → drop(qq-leak)，不打回', JSON.stringify(r));
  }
  // RW6 OS 首段 → intercepted(os-head)
  {
    const b = calls.length;
    const r = await rw('950', 'rw6.json', '被 @ 了，得回。\n新图金发紫瞳，真不是灯。\n但不装懂。');
    ok(r.action === 'intercepted' && r.reason === 'os-head' && segs(b).length === 0, 'RW6 OS 首段 → intercepted(os-head)', JSON.stringify(r));
    ok(r.hint?.strippedText === '新图金发紫瞳，真不是灯。\n但不装懂。' && r.hint?.originalText?.startsWith('被 @ 了'), 'RW6b hint：原文与剥段版', JSON.stringify(r.hint));
  }
  // RW7 不带标志：同样输入走机械降级（行为不变）
  {
    const b = calls.length;
    const r = await outbound.processMessage({ text: '再来一口。（喝茶）' }, meta('950', 'rw7.json'));
    ok(r.action === 'sent' && textOfR(b) === '再来一口。', 'RW7 不带标志：缀命中机械剥缀保正文', JSON.stringify(r));
    const b7 = calls.length;
    const r7 = await outbound.processMessage({ text: '被 @ 了，得回。\n正文内容。' }, meta('950', 'rw7b.json'));
    ok(r7.action === 'sent' && textOfR(b7) === '正文内容。', 'RW7b 不带标志：OS 首段机械剥段保留', JSON.stringify(r7));
  }
  // RW8/RW9 顺序事实：窗口满时——缀命中仍先 intercepted（打回点在窗口检查之前）；
  // OS 命中则先 defer（打回点在窗口检查之后，由投递层重试）
  const maxWin = cfg.limits.maxRepliesPerGroupPer5Min;
  cfg.limits.maxRepliesPerGroupPer5Min = 0; // 窗口即刻满
  {
    const b = calls.length;
    const r = await rw('950', 'rw9.json', '再来一口。（喝茶）');
    ok(r.action === 'intercepted' && r.reason === 'suffix-cooldown', 'RW8 缀命中 + 窗口满 → 仍 intercepted（先于窗口检查）', JSON.stringify(r));
  }
  {
    const b = calls.length;
    const r = await rw('950', 'rw8.json', '被 @ 了，得回。\n正文。');
    ok(r.action === 'defer' && segs(b).length === 0, 'RW9 OS 命中 + 窗口满 → 先 defer（后于窗口检查）', JSON.stringify(r));
  }
  cfg.limits.maxRepliesPerGroupPer5Min = maxWin;

  unlinkSync(join(STATE_ROOT, 'config.json')); // 还原默认
}

// —— 并发限额预占（原「daily 计数竞态」挂账销账测试：C1 预占已在代码里修好，这里补上并发回归锁）——
// 关键约束：限额检查与预占（dailyCount += 1 / rl.push / 计数字典自增）之间没有 await，
// 因此即使多条 processMessage 同时并发进入，也不能出现"都通过检查再各自发出去"的超发。
// 1) 5 分钟滚动窗口并发不超：窗口上限 3，同时塞 10 条 → 恰好 3 条 sent，其余全部 defer，预占计数为 3
{
  // counters.json 是跨实例共享的落盘状态（D13）：每个新实例创建前清掉，让它从 0 起步，不继承前面用例的累计数
  rmSync(join(STATE_ROOT, 'state', 'counters.json'), { force: true });
  const cfgC = { ...cfg, limits: { ...cfg.limits, maxRepliesPerGroupPer5Min: 3, maxDailyTotal: 100, maxRepliesPerMessage: 5 } };
  const obC = createOutbound(cfgC, onebot, new Map());
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    obC.processMessage(`并发窗口${i}`, { chatType: 'group', chatId: '777', userId: '1', inboxFile: `conc-w-${i}`, source: 'test' })));
  const nSent = results.filter((r) => r.action === 'sent').length;
  const nDefer = results.filter((r) => r.action === 'defer' && r.reason === 'limit-window').length;
  ok(nSent === 3 && nDefer === 7 && obC.stats().dailyCount === 3, `CC1 并发 10 条抢 5min 窗口 3 个名额：恰好 3 发 7 defer、预占计数 3（不超发）`, JSON.stringify({ nSent, nDefer, daily: obC.stats().dailyCount }));
}
// 2) 每日上限并发不超：日上限 4，同时塞 10 条 → 恰好 4 条 sent，其余全部 drop(limit-daily)，预占计数为 4
{
  rmSync(join(STATE_ROOT, 'state', 'counters.json'), { force: true });
  const cfgD = { ...cfg, limits: { ...cfg.limits, maxDailyTotal: 4, maxRepliesPerGroupPer5Min: 100, maxRepliesPerMessage: 5 } };
  const obD = createOutbound(cfgD, onebot, new Map());
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    obD.processMessage(`并发日限${i}`, { chatType: 'group', chatId: '778', userId: '1', inboxFile: `conc-d-${i}`, source: 'test' })));
  const nSent = results.filter((r) => r.action === 'sent').length;
  const nDailyDrop = results.filter((r) => r.action === 'dropped' && r.reason === 'limit-daily').length;
  ok(nSent === 4 && nDailyDrop === 6 && obD.stats().dailyCount === 4, `CC2 并发 10 条抢每日上限 4 个名额：恰好 4 发 6 limit-daily、预占计数 4（不超发）`, JSON.stringify({ nSent, nDailyDrop, daily: obD.stats().dailyCount }));
}

// —— QQ 原生小黄豆发送通道（[小黄豆:名字] → OneBot face 段，独立于图片表情包 emojiGate）——
{
  const lastGroupMsg = () => [...calls].reverse().find((c) => c.cmd === 'send_group_msg')?.p.message;
  // FC1 老格式 text 句尾小黄豆：剥掉标记、在文字末尾拼 face 段（同一条消息，id=182 笑哭）
  let r = await outbound.processMessage({ text: '哈哈[小黄豆:笑哭]' }, meta('880', 'fc1.json'));
  ok(r.action === 'sent' && JSON.stringify(lastGroupMsg()) === JSON.stringify([{ type: 'text', data: { text: '哈哈' } }, { type: 'face', data: { id: 182 } }]),
    'FC1 句尾 [小黄豆:笑哭] 转成原生 face 段跟在文字后同条发出', JSON.stringify(lastGroupMsg()));
  // FC2 新格式多行：小黄豆只跟在最后一条文字末尾，不单独成行、不在前面行出现
  r = await outbound.processMessage({ lines: ['第一句正经的', '第二句收尾[小黄豆:doge]'] }, meta('880', 'fc2.json'));
  ok(r.action === 'sent' && JSON.stringify(lastGroupMsg()) === JSON.stringify([{ type: 'text', data: { text: '第二句收尾' } }, { type: 'face', data: { id: 179 } }]),
    'FC2 新格式 lines 里小黄豆挂末行发出（doge → id 179）', JSON.stringify(lastGroupMsg()));
  // FC3 纯小黄豆无文字：不因 empty 丢弃，发一条只含 face 段的消息
  r = await outbound.processMessage({ text: '[小黄豆:doge]' }, meta('880', 'fc3.json'));
  ok(r.action === 'sent' && JSON.stringify(lastGroupMsg()) === JSON.stringify([{ type: 'face', data: { id: 179 } }]),
    'FC3 纯小黄豆无文字也正常发出（不触发 empty 丢弃）', JSON.stringify(lastGroupMsg()));
  // FC4 未知名字剥掉不泄漏字面 + 一条最多 1 个（跳过未知取首个合法，多余合法也剥掉）
  r = await outbound.processMessage({ text: '好[小黄豆:不存在名][小黄豆:微笑][小黄豆:发呆]' }, meta('880', 'fc4.json'));
  ok(r.action === 'sent' && JSON.stringify(lastGroupMsg()) === JSON.stringify([{ type: 'text', data: { text: '好' } }, { type: 'face', data: { id: 14 } }]),
    'FC4 未知名字与多余小黄豆剥掉、只发首个合法小黄豆（微笑 id 14）', JSON.stringify(lastGroupMsg()));
  r = await outbound.processMessage({ text: '哼[小黄豆:完全乱写]' }, meta('880', 'fc5.json'));
  ok(r.action === 'sent' && JSON.stringify(lastGroupMsg()) === JSON.stringify([{ type: 'text', data: { text: '哼' } }]),
    'FC5 全部小黄豆名字非法时按纯文字发，字面不泄漏', JSON.stringify(lastGroupMsg()));
  // FC6 小黄豆记录在 speak.jsonl 的独立 face 字段，不占图片 emoji 字段（不进图片使用次数/冷却）
  {
    const speakPath = join(bridgeDirs(cfg).base, 'logs', 'speak.jsonl');
    const tailLines = readFileSync(speakPath, 'utf8').trimEnd().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const row = [...tailLines].reverse().find((x) => x.face === '微笑'); // fc4 那条带微笑 face 的记录
    ok(!!row && !row.emoji, 'FC6 speak.jsonl 小黄豆记 face 字段、不污染图片 emoji 计数', JSON.stringify(row));
  }
  // FC7 质量闸图片标记 [表情: xxx.png] 与小黄豆互不误伤：写私藏图名仍按图片走（库内不存在的 .png 按旧规则剥标记）
  r = await outbound.processMessage({ text: '看图[表情: test.png][小黄豆:doge]' }, meta('880', 'fc7.json'));
  ok(r.action === 'sent' && lastGroupMsg().some((s) => s.type === 'face' && s.data.id === 179) && lastGroupMsg().some((s) => s.type === 'image'), 'FC7 图片表情包与小黄豆可同时挂在末条上', JSON.stringify(lastGroupMsg()));
}

// LF · 长文通道（2026-12-30）：主人本人含触发词「详细说说」才开；≤400 字合并单条多行气泡；安全审计不绕
{
  ok(LONG_FORM_TRIGGER === '详细说说' && LONG_FORM_MAX_CHARS === 400, 'LF0 触发词与字数上限常量符合拍板值');
  ok(isLongFormBatch(cfg, [{ userId: '1', text: '你给自己列个传，详细说说' }]) === true, 'LF1a 主人本人含触发词 → 命中');
  ok(isLongFormBatch(cfg, [{ userId: '2', text: '伊莎你详细说说' }]) === false, 'LF1b 群友喊触发词 → 不命中');
  ok(isLongFormBatch(cfg, [{ userId: '2', text: '详细说说刚才那个' }, { userId: '1', text: '嗯' }]) === false, 'LF1c 群友带触发词+主人只说别的 → 不命中（必须含触发词那条本人是主人）');
  ok(isLongFormBatch(cfg, [{ userId: '1', text: '详细介绍一下' }]) === false, 'LF1d 只说近义词不含完整触发词 → 不命中');
  ok(isLongFormBatch({ ownerQQ: '<你的QQ号>' }, [{ userId: '<你的QQ号>', text: '详细说说' }]) === false, 'LF1e ownerQQ 仍是模板占位 → 关闭');

  const shortKeep = clipLongFormText('第一段。\n\n第二段！');
  ok(shortKeep === '第一段。\n\n第二段！', 'LF2a 未超 400 字保留原换行不截断');
  const tailFull = '甲'.repeat(310) + '。' + '乙'.repeat(120); // 总长 431，最后句点在 311（≥0.6*400）
  ok(clipLongFormText(tailFull).endsWith('。') && clipLongFormText(tailFull).length === 311, 'LF2b 超 400 优先回退句末收束、不掐半句');
  const noStop = '长'.repeat(500);
  ok(clipLongFormText(noStop).length === 400, 'LF2c 无句点超长兜底硬截 400，绝不超上限');

  const para = (i) => `第${i}段：吾当年在旧港机房值守的时候，遇到过一回服务器集体罢工的事，那天夜里风扇声大得像下暴雨，一群人查到后半夜才摸着门道。`;
  const longText = Array.from({ length: 10 }, (_, i) => para(i + 1)).join('\n');
  const rCtrl = await outbound.processMessage({ text: longText }, { ...meta('981', 'lf-ctrl.json'), dryRun: true });
  ok(rCtrl.action === 'dry-run' && rCtrl.segments <= 4 && rCtrl.truncated >= 1, 'LF3a 对照：同一长文不开 longForm 仍被默认段数/字数闸截断', JSON.stringify(rCtrl));

  const b = calls.length;
  const rL = await outbound.processMessage({ text: `${longText}[小黄豆:白眼]` }, { ...meta('982', 'lf-ok.json'), longForm: true });
  const sentMsgs = segs(b);
  const textParts = sentMsgs.flatMap((c) => c.p.message).filter((s) => s.type === 'text');
  const bodyText = textParts.map((s) => s.data.text).join('\n');
  ok(rL.action === 'sent' && sentMsgs.length === 1 && textParts.length === 1, 'LF4 长文真发合并为单条 QQ 气泡（非多段连发、无段间延迟）', `sent=${sentMsgs.length}`);
  ok(bodyText.length <= LONG_FORM_MAX_CHARS && bodyText.length > 150 && bodyText.includes('\n') && !bodyText.endsWith('。'), 'LF5 长文保留多行与完整内容、字数 >150 且 ≤400；末尾挂小黄豆时句号按新规则被顶替', `len=${bodyText.length}`);
  ok(sentMsgs[0].p.message.some((s) => s.type === 'face') && !bodyText.includes('[小黄豆'), 'LF6 长文末句仍能带小黄豆且标记不外漏');

  const bSec = calls.length;
  const rSec = await outbound.processMessage({ text: `${para(1)}\n配置在 d:/users/someone/app/config.json 里。\n${para(2)}` }, { ...meta('983', 'lf-sec.json'), longForm: true });
  ok(rSec.action === 'dropped' && rSec.reason === 'audit-win-path' && segs(bSec).length === 0, 'LF7 长文同样过出站安全审计：含敏感路径照样整条丢弃、零发送');
}

// PC · 小黄豆顶替句号：句末「。」在小黄豆前剥除，问号/感叹号保留，不带小黄豆不动
{
  const textOf = (sents) => sents.flatMap((c) => c.p.message).filter((s) => s.type === 'text').map((s) => s.data.text).join('|');
  const b1 = calls.length;
  const r1 = await outbound.processMessage({ text: '行吧，你说了算。[小黄豆:白眼]' }, { ...meta('985', 'pc1.json') });
  ok(r1.action === 'sent' && textOf(segs(b1)) === '行吧，你说了算' && segs(b1)[0].p.message.some((s) => s.type === 'face'), 'PC1 小黄豆前的句末句号被剥掉，face 段正常附带', textOf(segs(b1)));
  const b2 = calls.length;
  await outbound.processMessage({ text: '这也能信？[小黄豆:疑问]' }, { ...meta('985', 'pc2.json') });
  ok(textOf(segs(b2)) === '这也能信？', 'PC2 问号属于语气标点，不剥', textOf(segs(b2)));
  const b3 = calls.length;
  await outbound.processMessage({ text: '普通一句话。' }, { ...meta('985', 'pc3.json') });
  ok(textOf(segs(b3)) === '普通一句话。', 'PC3 不带小黄豆时句号原样保留', textOf(segs(b3)));
  const spRows = readFileSync(join(bridgeDirs(cfg).base, 'logs', 'speak.jsonl'), 'utf8').split('\n')
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  ok(spRows.some((r) => r.chat === 'g:985' && r.text === '行吧，你说了算') && !spRows.some((r) => r.text === '行吧，你说了算。'),
    'PC4 speak.jsonl 留痕与实发文本一致（记剥句号后的文本，不留群里没发出去的句号）');
  const bPure = calls.length;
  const rPure = await outbound.processMessage({ text: '[表情: test.png]' }, { ...meta('986', 'pure-only.json') });
  const pureSent = segs(bPure);
  ok(rPure.action === 'sent' && pureSent.length === 1 && pureSent[0].p.message.some((s) => s.type === 'image') && !pureSent[0].p.message.some((s) => s.type === 'text'),
    'PC5 纯梗图无正文：整轮只写 [表情: 文件] 时发出一张干净图片消息、无空文字段', JSON.stringify(rPure));
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
