// 出口质量闸离线测试（2026-12-22）：wake/reply-guard.mjs
// 覆盖：切句 / 各默认规则的命中与不命中 / 频率规则（长句上限）/ 软规则的 attempt 语义 /
//       占位标记豁免（[表情: …] / [SILENT] / [x.png]）/ 排除词 / 规则表校验 /
//       reply-rules.json 覆盖内置表与坏文件回落 / enabled 开关 / 留痕文件 / judgeReply 永不抛错
// 跑法：node test-reply-guard.mjs，退出码 0 = 全过
import { STATE_ROOT, cleanOnExit } from './test-setup.mjs';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitSentences, compileRules, evaluateRuleTable, stripFishMarks, stripInboundEcho, validateRule, validateRules, DEFAULT_RULES, judgeReply, guardedText, guardStats, fitLineBudget, renderRuleLine, RULES_HEAD, RULES_FOOTER, localDayKey } from './wake/reply-guard.mjs';

let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}
const compiled = compileRules(DEFAULT_RULES);
const judge = (text, attempt = 0) => evaluateRuleTable(stripFishMarks(text), compiled, { attempt });
const hitIds = (text, attempt = 0) => judge(text, attempt).hits.map((h) => h.id);

// ── RG1 切句 ──
console.log('RG1 切句');
{
  const s = splitSentences('累了就睡，醒了接着累。');
  ok(s.length === 1 && s[0].text === '累了就睡，醒了接着累' && s[0].tail === '。', 'RG1a 句号收尾：正文不含句号、标点进 tail', JSON.stringify(s));
  const two = splitSentences('行。好啊~');
  ok(two.length === 2 && two[0].text === '行' && two[1].text === '好啊', 'RG1b 两句');
  const bang = splitSentences('真的！！');
  ok(bang.length === 1 && bang[0].tail === '！！', 'RG1c 连续结束标志合并成一个 tail');
  const ver = splitSentences('版本 2.5。好的');
  ok(ver.length === 2 && ver[0].text.includes('2.5'), 'RG1d ASCII 句点后面没空白不切开（版本号）');
  const nl = splitSentences('第一行\n第二行');
  ok(nl.length === 2, 'RG1e 换行切句');
  ok(splitSentences('   ').length === 0, 'RG1f 空白正文零句');
}

// ── RG2 各默认规则 ──
console.log('RG2 默认规则的命中');
{
  ok(hitIds('辛苦啦，注意休息！').includes('persona-taboo'), 'RG2a 人设雷点：命中"辛苦啦"');
  ok(!hitIds('累了就睡，醒了接着累。').includes('persona-taboo'), 'RG2b 人设负例那句话不命中');
  ok(hitIds('这也太绝绝子了').includes('banned-memes'), 'RG2c 烂梗：命中"绝绝子"');
  ok(!hitIds('面包的味道确实不错').includes('banned-memes'), 'RG2d 排除词放过："面包"');
  ok(!hitIds('你背包的拉链开了').includes('banned-memes'), 'RG2e 排除词放过："背包"');
  ok(hitIds('看这个 https://example.com/a').includes('no-link'), 'RG2f 链接：https 命中');
  ok(hitIds('http://x.y 也行').includes('no-link'), 'RG2g 链接：http 命中');
  ok(hitIds('作为一个AI，我认为').includes('self-id'), 'RG2h 自报身份命中');
  ok(hitIds('作为一个 AI 试试').includes('self-id'), 'RG2i 自报身份（带空格）命中');
  ok(!hitIds('作为你的老朋友').includes('self-id'), 'RG2j 自报身份不误伤"作为"的一般用法');
  ok(hitIds('温馨提示：记得喝水').includes('warm-tip'), 'RG2k 客套提醒命中');
  ok(hitIds('各有千秋吧').includes('hedge'), 'RG2l 端水命中');
  ok(hitIds('总的来说还行').includes('conclude'), 'RG2m 总结腔命中');
  ok(hitIds('这不是偷懒而是策略').includes('not-but'), 'RG2n 不是A而是B命中');
  ok(!hitIds('不是吧').includes('not-but'), 'RG2o 没有"而是"就不命中');
  ok(hitIds('@所有人 来开会').includes('group-manager'), 'RG2p @所有人命中');
  ok(!hitIds('@某人 你看这个').includes('group-manager'), 'RG2q @单个群友不命中');
}

// ── RG3 长句频率 ──
console.log('RG3 长句上限（频率规则）');
{
  const long = (n) => '甲'.repeat(n) + '。';
  ok(!judge('短句。' + long(36)).dirty, 'RG3a 一句长句不判脏（上限 1 句）');
  const two = judge('开头。' + long(36) + '再来一句垫底。' + long(40));
  ok(two.dirty && two.hits.find((h) => h.id === 'long-sentence')?.count === 2, 'RG3b 两句长句判脏', JSON.stringify(two.hits.map((h) => [h.id, h.count])));
  ok(!judge('开头。' + long(30) + '再来。' + long(30)).dirty, 'RG3c 两句 30 字不算长句（阈值 35）');
  ok(judge(long(36)).sentences === 1 && !judge(long(36)).dirty, 'RG3d 整条回复只有一句长句时放过');
  const retried = judge('开头。' + long(36) + '再来一句垫底。' + long(40), 1);
  ok(!retried.dirty && retried.hits.find((h) => h.id === 'long-sentence')?.advisory === true, 'RG3e attempt≥1：长句软规则降为提醒、不再判脏');
}

// ── RG4 软规则 attempt 语义 ──
console.log('RG4 软硬规则的改稿语义');
{
  const softOnly = judge('各有千秋吧', 1);
  ok(!softOnly.dirty && softOnly.hits[0]?.advisory === true, 'RG4a attempt≥1：软规则不再判脏');
  const hard = judge('作为一个AI哦', 1);
  ok(hard.dirty && hard.hits.find((h) => h.id === 'self-id')?.must === true, 'RG4b attempt≥1：硬规则仍然必须改');
}

// ── RG5 占位标记豁免 ──
console.log('RG5 占位标记豁免');
{
  ok(hitIds('[表情: 欸嘿嘿.jpg]辛苦啦').includes('persona-taboo'), 'RG5a 标记在句首：正文照判');
  ok(!hitIds('[表情: 辛苦啦.jpg]').includes('persona-taboo'), 'RG5b 标记内部的话不算她说的');
  ok(!hitIds('先看这个[SILENT]再说').includes('persona-taboo'), 'RG5c SILENT 标记摘除');
  ok(!hitIds('一个[无语.png]而已').includes('persona-taboo'), 'RG5d 表情文件名标记摘除');
  ok(hitIds('参考[1]的说法，作为一个AI认为').includes('self-id'), 'RG5e 普通方括号注记不摘（[1] 保留不影响判定）');
  ok(stripFishMarks('【注意】这是全角') === '【注意】这是全角', 'RG5f 全角【】不受影响');
}

// ── RG6 校验与文案 ──
console.log('RG6 规则表校验与文案');
{
  ok(validateRules(DEFAULT_RULES).ok, 'RG6a 内置 10 条校验通过');
  ok(validateRules(DEFAULT_RULES).errors.length === 0, 'RG6b 校验无任何告警');
  const badWordlist = { id: 'x', tag: 't', severity: 'red', hint: '', expr: { type: 'term', setting: { direction: 'include', position: 'anywhere', items: [{ kind: 'wordlist', words: [], label: '' }] } } };
  ok(validateRule(badWordlist).length > 0, 'RG6c 空词表报错');
  const dup = [...DEFAULT_RULES, DEFAULT_RULES[0]];
  ok(validateRules(dup).errors.some((e) => e.errors.join().includes('重复')), 'RG6d id 重复报错');
  const bare = { id: 't', tag: 't', severity: 'red', hint: '', expr: { type: 'term', setting: { direction: 'include', position: 'anywhere', items: [{ kind: 'wildcard', min: 5, max: 999 }] } } };
  ok(validateRule(bare).length === 0, 'RG6e 长句判据（单通配符 + 全句）是合法写法');
  ok(renderRuleLine(DEFAULT_RULES.find((r) => r.id === 'self-id')).includes('**自报身份**'), 'RG6f renderRuleLine 带标签');
  ok(RULES_FOOTER.includes('banned[') && RULES_FOOTER.includes('按句分行'), 'RG6g 页脚含转义写法与排版约定');
  ok(RULES_HEAD.includes('省略号'), 'RG6h 头部解释省略号');
}

// ── RG7 judgeReply：留痕 / 开关 / 规则文件覆盖 / 坏文件回落 ──
console.log('RG7 judgeReply（真实读写，STATE_ROOT 隔离）');
{
  const logPath = join(STATE_ROOT, 'logs', 'reply-guard.jsonl');
  const lines = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : []);
  judgeReply('辛苦啦，注意休息！', { chatId: 'g:123456', source: 'patrol' });
  ok(lines().length === 1, 'RG7a 判定写日志');
  const first = JSON.parse(lines()[0]);
  ok(first.dirty === true && first.hits[0]?.id === 'persona-taboo' && first.chat === 'g:123456' && first.source === 'patrol', 'RG7b 日志行结构（命中 id / 聊天 / 来源）', lines()[0].slice(0, 120));
  judgeReply('行。');
  ok(lines().length === 2 && JSON.parse(lines()[1]).dirty === false, 'RG7c 干净回复也留痕（观察期要的就是全量）');

  const cfgPath = join(STATE_ROOT, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ replyGuard: { enabled: false } }));
  judgeReply('辛苦啦');
  ok(lines().length === 2, 'RG7d enabled=false 不判定不写日志');
  writeFileSync(cfgPath, JSON.stringify({ replyGuard: { enabled: true } }));
  judgeReply('辛苦啦');
  ok(lines().length === 3, 'RG7e 改回 true 恢复判定');

  const rulesPath = join(STATE_ROOT, 'reply-rules.json');
  writeFileSync(rulesPath, JSON.stringify({ rules: [{ id: 'test-rule', tag: '测试', severity: 'red', hint: '', expr: { type: 'term', setting: { direction: 'include', position: 'anywhere', items: [{ kind: 'wordlist', words: ['摸鱼'], label: '' }] } } }] }));
  judgeReply('一起摸鱼呀');
  const override = JSON.parse(lines().at(-1));
  ok(override.hits[0]?.id === 'test-rule', 'RG7f reply-rules.json 整表覆盖内置默认', lines().at(-1).slice(0, 120));
  rmSync(rulesPath);
  judgeReply('辛苦啦');
  ok(JSON.parse(lines().at(-1)).hits[0]?.id === 'persona-taboo', 'RG7g 删掉文件回落内置表');
  writeFileSync(rulesPath, '{oops');
  let threw = false;
  try { judgeReply('辛苦啦'); } catch { threw = true; }
  ok(!threw && JSON.parse(lines().at(-1)).hits[0]?.id === 'persona-taboo', 'RG7h 规则文件坏 JSON：不抛错、回落内置表');
  rmSync(rulesPath);
}

// ── RG8 包装形态（adapter.mjs 的出站包装模式）──
console.log('RG8 出站包装');
{
  let sent = [];
  const fakeOutbound = async (text) => { sent.push(text); return { action: 'sent' }; };
  const guardProcess = (baseMeta) => (text, extra) => {
    const meta = extra ? { ...baseMeta, ...extra } : baseMeta;
    judgeReply(text, meta);
    return fakeOutbound(text);
  };
  const process = guardProcess({ chatId: 'g:1', source: 'patrol' });
  await process('辛苦啦', { chatId: 'g:2' });
  ok(sent.length === 1 && sent[0] === '辛苦啦', 'RG8a 判定后照常出站（logOnly 不拦）');
  ok(JSON.parse(readFileSync(join(STATE_ROOT, 'logs', 'reply-guard.jsonl'), 'utf8').split('\n').filter(Boolean).at(-1)).chat === 'g:2', 'RG8b extra 合并进留痕的 chat');
}

// ── RG9 入站占位回声剥除（12-22 泄漏事故回归）──
console.log('RG9 入站占位回声剥除');
{
  const leaked = '[图片: 下载失败]\n\n图都加载不出来，让吾对着黑屏品鉴是吧🍉\n\n主人重发一张。';
  const clean = stripInboundEcho(leaked);
  ok(!clean.includes('图片') || !clean.includes('[图片'), 'RG9a 泄漏事故原文：标记剥掉', JSON.stringify(clean.slice(0, 60)));
  ok(clean.startsWith('图都加载不出来'), 'RG9b 剥后从正文开头起（不留空行）', JSON.stringify(clean.slice(0, 30)));
  ok(stripInboundEcho('看这个[图片： attachments/inbox/a.png]如何') === '看这个如何', 'RG9c 全角冒号与带路径的都剥');
  ok(stripInboundEcho('[语音: 12]听听看') === '听听看', 'RG9d 语音占位也剥（出站只认纯数字 id，文本形式一律回声）');
  ok(stripInboundEcho('[表情: 欸嘿嘿.jpg]来了').includes('[表情: 欸嘿嘿.jpg]'), 'RG9e 出站发图通道 [表情: …] 不剥');
  ok(stripInboundEcho('笔记[1]与【全角】都在') === '笔记[1]与【全角】都在', 'RG9f 普通方括号与【】不受影响');
  const judged = judge(leaked);
  ok(!judged.hits.length, 'RG9g 剥后的泄漏原文过规则表全干净（无副作用误伤）');
}

// ── RG10 旁路改稿（12-23 第 5 天；开关默认关，本组显式打开；模型端点是测试假体，不出本机）──
console.log('RG10 旁路改稿');
{
  const cfg = { glmDirect: { provider: 'zhipu', apiKey: 'sk-test-guard', model: 'glm-test', reasoningEffort: 'low' } };
  const cfgPath = join(STATE_ROOT, 'config.json');
  const setCfg = (rewrite) => writeFileSync(cfgPath, JSON.stringify({ replyGuard: { enabled: true, rewrite } }));
  const dayPath = join(STATE_ROOT, 'state', 'reply-guard-day.json');
  const mkFetch = (bodies) => {
    const calls = [];
    const impl = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.Authorization });
      const content = bodies[Math.min(calls.length - 1, bodies.length - 1)];
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: { total_tokens: 50 } }), text: async () => '' };
    };
    impl.calls = calls;
    return impl;
  };
  const lastLine = () => JSON.parse(readFileSync(join(STATE_ROOT, 'logs', 'reply-guard.jsonl'), 'utf8').split('\n').filter(Boolean).at(-1));

  setCfg({ enabled: true });
  {
    const fetchImpl = mkFetch(['累了就睡。']);
    const g = await guardedText({ text: '辛苦啦，注意休息！', meta: { chatId: 'g:777', source: 'patrol' }, cfg, fetchImpl });
    ok(g.text === '累了就睡。', 'RG10a 触发改稿：发出的是改稿版', JSON.stringify(g).slice(0, 120));
    ok(fetchImpl.calls.length === 1, 'RG10b 一次改稿请求');
    const body = fetchImpl.calls[0].body;
    ok(fetchImpl.calls[0].url.includes('chat/completions') && body.model === 'glm-test' && body.messages[0].content.includes('人设雷点') && body.messages[0].content.includes('待改的原稿'), 'RG10c 请求：档案端点 + 命中说明 + 待改原稿');
    ok(fetchImpl.calls[0].auth === 'Bearer sk-test-guard', 'RG10d 密钥走请求头（假体拦在本地）');
    ok(body.stream === false && body.response_format === undefined, 'RG10e 非流式纯文本（不带任务链路的 JSON 约定）');
    const line = lastLine();
    ok(line.phase === 'rewrite' && line.attempt === 1 && line.dirty === false && line.usage?.total_tokens === 50, 'RG10f 改稿留痕：attempt / 重判结果 / usage', JSON.stringify(line).slice(0, 160));
    ok(line.before === '辛苦啦，注意休息！' && line.after === '累了就睡。', 'RG10f2 改稿留痕带正文：首稿（before）与改稿版（after）——看改得对不对要对着原文看', JSON.stringify([line.before, line.after]));
  }
  {
    const fetchImpl = mkFetch(['还是辛苦啦。', '累了就睡。']);
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl });
    ok(fetchImpl.calls.length === 2 && g.text === '累了就睡。', 'RG10g 第一遍仍脏：第二遍改干净', JSON.stringify(g.rewrite));
    const l2 = lastLine();
    ok(l2.attempt === 2 && l2.before === undefined && l2.after === '累了就睡。', 'RG10h 第二遍留痕：只带这一遍的改稿版，首稿不重复记', JSON.stringify([l2.attempt, l2.before, l2.after]));
  }
  {
    const fetchImpl = mkFetch(['还是辛苦啦。', '仍然辛苦啦。']);
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl });
    ok(fetchImpl.calls.length === 2 && g.text === '仍然辛苦啦。', 'RG10i 两遍上限：发最后一版（fail-open）');
  }
  {
    const boom = async () => { throw new Error('超时'); };
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl: boom });
    ok(g.text === '辛苦啦' && g.rewrite[0]?.error, 'RG10j 改稿请求失败：fail-open 发首稿', JSON.stringify(g.rewrite));
    ok(lastLine().phase === 'rewrite-error', 'RG10k 失败留痕');
  }
  {
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl: mkFetch(['   ']) });
    ok(g.text === '辛苦啦', 'RG10l 改稿返回空正文：fail-open');
  }
  {
    setCfg(undefined);
    let called = 0;
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl: async () => { called++; return { ok: true, json: async () => ({ choices: [{ message: { content: 'x' } }] }) }; } });
    ok(called === 0 && g.text === '辛苦啦', 'RG10m 改稿开关缺省关：不调模型');
    setCfg({ enabled: true, maxAttempts: 99 });
    const fetchImpl = mkFetch(['还是辛苦啦。', '仍旧辛苦啦。', '依旧辛苦啦。']);
    const g2 = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl });
    ok(fetchImpl.calls.length === 3, 'RG10n maxAttempts 钳到 3：三遍后停');
  }
  {
    const fetchImpl = mkFetch(['各有千秋吧。']);
    const g = await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl });
    ok(g.text === '各有千秋吧。' && !g.report.dirty, 'RG10o 改稿版只剩软命中：attempt≥1 不判脏，就此停住');
  }
  {
    mkdirSync(join(STATE_ROOT, 'state'), { recursive: true });
    writeFileSync(dayPath, JSON.stringify({ day: localDayKey(), n: 50 }));
    let called = 0;
    await guardedText({ text: '辛苦啦', meta: {}, cfg, fetchImpl: async () => { called++; return { ok: true, json: async () => ({ choices: [{ message: { content: 'x' } }] }) }; } });
    ok(called === 0, 'RG10p 当日改稿次数满：不再请求（保险）');
    ok(lastLine().phase === 'rewrite-skip', 'RG10q 跳过留痕');
    rmSync(dayPath);
  }
  {
    let called = 0;
    const g = await guardedText({ text: '[图片: 下载失败]图都加载不出来', meta: {}, cfg, fetchImpl: async () => { called++; return { ok: true, json: async () => ({ choices: [{ message: { content: 'x' } }] }) }; } });
    ok(called === 0 && !g.text.includes('[图片'), 'RG10r 占位先剥再判：干净的剥后文本不触发改稿');
  }
  // 12-24 真实事故回归：首稿 3 行，改稿拆成 5 行，第 5 行被出站 maxSegments 截掉。提示词不许再催"按句分行"，且机械上压回行数预算
  {
    setCfg({ enabled: true, maxAttempts: 1 });
    const clean = '甲'.repeat(40) + '。\n' + '乙'.repeat(40) + '。\n定位快和省，复杂任务别指望它碰瓷别人。';
    const five = '甲短了。\n乙也短了。\n定位快和省，\n复杂任务别指望它碰瓷别人。';
    const fetchImpl = mkFetch([five]);
    const g = await guardedText({ text: clean, meta: {}, cfg: { ...cfg, limits: { maxSegments: 4 } }, fetchImpl });
    const gotLines = g.text.split('\n');
    ok(gotLines.length <= 3 && g.text.includes('复杂任务别指望它碰瓷别人'), 'RG10s 改稿把 3 行拆成更多行 → 压回原稿行数预算，尾句不丢', JSON.stringify(g.text));
    const prompt = fetchImpl.calls[0].body.messages[0].content;
    ok(prompt.includes('最多输出 3 行') && !prompt.includes('按句分行，短即正义'), 'RG10t 改稿提示词写明最多 3 行且不催"按句分行"', prompt.slice(0, 160));
    ok(fitLineBudget('一\n二\n三\n四', 2) === '一\n二 三 四', 'RG10u fitLineBudget：超出上限的行并入最后一行，内容不丢');
  }
  setCfg(undefined);
  rmSync(cfgPath);
}

// ── RG11 运行态（12-23：控制台配置页「出口质量闸」卡靠 /stats 里的它显示适配器此刻认的开关）──
console.log('RG11 运行态 guardStats');
{
  const cfgPath = join(STATE_ROOT, 'config.json');
  mkdirSync(join(STATE_ROOT, 'state'), { recursive: true });
  const dayPath = join(STATE_ROOT, 'state', 'reply-guard-day.json');
  rmSync(dayPath, { force: true }); // 前面 RG10 的改稿已写过当日计数：本组从"没有计数文件"起步，自包含
  const d = guardStats();
  ok(d.enabled === true && d.rewrite.enabled === false && d.rewrite.maxAttempts === 2 && d.rewrite.maxPerDay === 50 && d.todayRewrites === 0, 'RG11a 没有配置：缺省是判定开、改稿关、2 遍、每日 50；今日 0 次', JSON.stringify(d));
  writeFileSync(cfgPath, JSON.stringify({ replyGuard: { enabled: false, rewrite: { enabled: true, maxAttempts: 9 } } }));
  const d2 = guardStats();
  ok(d2.enabled === false && d2.rewrite.enabled === true && d2.rewrite.maxAttempts === 3 && d2.rewrite.maxPerDay === 50, 'RG11b 配置写了什么就报什么；遍数与改稿流程同一口径钳到 3', JSON.stringify(d2));
  writeFileSync(dayPath, JSON.stringify({ day: localDayKey(), n: 7 }));
  ok(guardStats().todayRewrites === 7, 'RG11c 当日的改稿计数照报');
  writeFileSync(dayPath, JSON.stringify({ day: '2000-01-01', n: 7 }));
  ok(guardStats().todayRewrites === 0, 'RG11d 别的日子的计数不算今天');
  writeFileSync(dayPath, '{oops');
  ok(guardStats().todayRewrites === 0, 'RG11e 计数文件坏了按 0 算，不抛');
  writeFileSync(cfgPath, '{oops');
  let threw = false;
  let d3 = null;
  try { d3 = guardStats(); } catch { threw = true; }
  ok(!threw && d3?.enabled === true && d3.rewrite.enabled === false && d3.rewrite.maxAttempts === 2, 'RG11f 配置是坏 JSON：不抛，回落缺省', JSON.stringify(d3));
  // 按本地日切（2026-12-27 起，原先按 UTC 会在北京时间早 8 点换日）：
  // 本地 12-27 00:30 对应 UTC 12-26 16:30——若退回 toISOString 日期会得到 12-26，本断言即失败
  ok(localDayKey(new Date(2026, 11, 27, 0, 30)) === '2026-12-27', 'RG11g localDayKey 按本地年月日：本地凌晨 0:30 仍算当天（不随 UTC 提前到早 8 点换日）', localDayKey(new Date(2026, 11, 27, 0, 30)));
  ok(localDayKey(new Date(2026, 11, 27, 7, 59)) === '2026-12-27' && localDayKey(new Date(2026, 11, 27, 23, 59)) === '2026-12-27', 'RG11h localDayKey 早 8 点前与午夜前都算同一个本地日');
  rmSync(cfgPath);
  rmSync(dayPath);
}

// RG12 长文轮跳过 long-sentence：多句超 35 字的长文不再判 dirty，普通轮照旧命中（防开改稿时长文被误改/脏率虚高）
{
  const s = '今天我在群里看到一件事觉得特别有意思所以想跟你们详细讲一讲这个事的来龙去脉和其中细节';
  const txt = s + '。' + s + '。';
  const norm = judgeReply(txt, {});
  const lf = judgeReply(txt, { longForm: true });
  ok(norm && norm.report.hits.some((h) => h.id === 'long-sentence') && norm.dirty === true, 'RG12a 对照：普通轮多句超 35 字仍命中 long-sentence 判 dirty');
  ok(lf && !lf.report.hits.some((h) => h.id === 'long-sentence') && lf.dirty === false, 'RG12b 长文轮 judgeReply 跳过 long-sentence 且不判 dirty');
}

console.log(`\n${fail ? '✗' : '✓'} test-reply-guard：${pass} 过 / ${fail} 挂`);
process.exit(fail ? 1 : 0);
