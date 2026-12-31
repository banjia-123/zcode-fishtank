// 学习直连执行测试（2026-12-13，任务直连化阶段 2）：console/learn-direct.mjs 的纯逻辑、素材装配与编排——
// prompt 组装 / 解析容错 / 合并铁律（candidate 强制、confirmed 不动、主人与鱼不进名册、门槛、追加式账本）/
// 序列化保真（roundtrip）/ 临时鱼缸真读 / 编排重试与带图请求体（fetch 注入，不联网）。
// 跑法：node test-learn-direct.mjs，退出码 0 = 全过
import '../fish-adapter/test-setup.mjs'; // 首行导入：设 FISH_ADAPTER_ROOT 隔离目录，review.lock 不再借用生产锁（顾问 B7）
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock, releaseLock } from '../fish-adapter/lib/review-lock.mjs';
import { applyLearnResult, atomicWrite, buildLearnPrompt, memoryFactsOf, mergeLearnResult, parseLearnReply, collectLearnMaterial, runLearnDirect, serializeEntriesFile } from './learn-direct.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const sse = (frames) => {
  const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }) };
};

// ── L1 buildLearnPrompt：占位符与素材落位 ──
{
  const p = buildLearnPrompt({
    botName: '伊丽莎白', botShort: '小鱼',
    vocabWords: ['哈气', '上桌'], rosterNicks: [{ nick: '阿甲', status: 'confirmed' }],
    slices: [{ date: '2026-01-02', lines: ['10:00 阿甲: 你好', '10:01 阿乙: 哈哈'] }],
    nickCounts: [{ nick: '阿甲', count: 6 }], emojiFiles: [], totalLines: 2,
  });
  ok(!p.includes('<鱼名>') && !p.includes('<鱼名简称>') && p.includes('伊丽莎白') && p.includes('小鱼'), 'L1a 鱼名与简称已替换');
  ok(p.includes('哈气、上桌') && p.includes('阿甲·已转正'), 'L1b 词条与名册清单落位（状态标注）');
  ok(p.includes('── 2026-01-02 ──') && p.includes('10:00 阿甲: 你好') && p.includes('共 2 行') === false && p.includes('2 行'), 'L1c 切片分节落位');
  ok(p.includes('阿甲 ×6'), 'L1d 发言统计落位');
  ok(!p.includes('表情包登记'), 'L1e 没有带图时不出现表情节');
  const p2 = buildLearnPrompt({ botName: '鱼', botShort: '', vocabWords: [], rosterNicks: [], slices: [], nickCounts: [], emojiFiles: ['a.png'], totalLines: 0 });
  ok(p2.includes('（暂无）') && p2.includes('（本批没有新消息）') && p2.includes('表情包登记') && p2.includes('a.png'), 'L1f 空素材兜底 + 带图时表情节出现');
}

// ── L2 parseLearnReply：容错矩阵 ──
{
  const good = parseLearnReply('{"vocab":[{"word":"哈气","meaning":"整活"}],"memories":null,"rosterNew":null,"nickChange":null,"emoji":null}');
  ok(good.vocab.length === 1 && good.memories.length === 0 && good.emoji && Object.keys(good.emoji).length === 0, 'L2a 合法 JSON：缺的键宽容为空');
  const fenced = parseLearnReply('```json\n{"vocab":[],"memories":[],"rosterNew":[],"nickChange":[],"emoji":{}}\n```');
  ok(fenced.vocab.length === 0, 'L2b ```json 包裹自动剥离');
  let threw = 0;
  for (const bad of ['不是JSON', '{"vocab": {}}', '{"vocab": [], "emoji": []}', '[1,2]']) { try { parseLearnReply(bad); } catch { threw++; } }
  ok(threw === 4, 'L2c 非 JSON / vocab 非数组 / emoji 非数组 / 顶层数组 → 都抛错（fail-closed）');
}

// ── L3 mergeLearnResult：合并铁律 ──
{
  const nickToUid = new Map([['阿甲', { uid: '10001', count: 6 }], ['阿乙', { uid: '10002', count: 2 }], ['主人甲', { uid: '90001', count: 9 }], ['鱼本体', { uid: '80001', count: 8 }]]);
  const vocabEntries = [{ word: '哈气', meaning: '已有词', status: 'confirmed' }];
  const rosterEntries = [
    { uid: '20001', nick: '老张', status: 'confirmed', note: '人工资产', firstSeen: '2026-01-01' },
    { uid: '20002', nick: '小李', status: 'candidate', note: '候选', firstSeen: '2026-01-01' },
  ];
  const parsed = parseLearnReply(JSON.stringify({
    vocab: [
      { word: '上桌', meaning: '新词含义', usage: '场合', examples: ['原话一', '原话二', '原话三', '原话四'], seenCount: 5, firstSeen: '2026-01-02' },
      { word: '哈气', meaning: '重复提案', seenCount: 9 },                     // → 已收录
      { word: '上桌', meaning: '批内重复', seenCount: 3 },                    // → 批内重复
      { word: '', meaning: '没有词' },                                        // → 缺 word
      { word: '没含义', seenCount: 1 },                                       // → 缺 meaning
      { word: '怪数字', meaning: '看看', seenCount: -3, firstSeen: '不是日期' }, // → seenCount 归 1、firstSeen 兜底
    ],
    memories: [
      { date: '2026-01-02', fact: '主人生日是周六', source: '主人甲说的' },
      { date: '坏日期', fact: '主人生日是周六', source: '重复的' },            // → 批内重复
      { fact: '没日期的', source: '' },                                       // → date 兜底、来源缺省
      { date: '2026-01-02', fact: '', source: 'x' },                          // → 缺 fact
    ],
    rosterNew: [
      { nick: '阿甲', activity: 'high', note: '教过吾认图' },                  // → 建条目（candidate）
      { nick: '阿乙', activity: '怪值', note: 'x'.repeat(40) },               // → 门槛 2<5 丢弃
      { nick: '主人甲', activity: 'mid', note: '主人' },                      // → 主人
      { nick: '鱼本体', activity: 'mid', note: '鱼' },                        // → 鱼自己
      { nick: '老张', activity: 'mid', note: '已登记的人' },                  // → 按昵称比对不到 uid → “本批没有此人”
      { nick: '不存在的人', activity: 'mid', note: 'x' },                     // → 本批没有此人
    ],
    nickChange: [
      { from: '小李', to: '小李子' },                                          // → 候选条目允许改名
      { from: '老张', to: '老张头' },                                          // → confirmed 锁
      { from: '没人', to: '谁' },                                             // → 名册没有此人
      { from: '小李', to: '小李' },                                           // → 没变
    ],
    emoji: { 'a.png': '描述', 'ghost.png': '不在清单' },
  }));
  const merged = mergeLearnResult({ parsed, vocabEntries, rosterEntries, nickToUid, fishQQ: '90001', botQQ: '80001', groupId: 'g123', fallbackDate: '2026-01-02', unregisteredFiles: ['a.png'] });
  ok(merged.addVocab.length === 2, 'L3a vocab：新词 2 条（哈气已收录、批内重复与残条丢弃）', JSON.stringify(merged.addVocab.map((x) => x.word)));
  const zhuo = merged.addVocab.find((x) => x.word === '上桌');
  ok(zhuo?.status === 'candidate' && zhuo?.source === 'g123' && zhuo?.firstSeen === '2026-01-02' && zhuo?.examples.length === 3, 'L3b vocab：铁律字段由代码补（candidate/source/firstSeen），例句截 3 条');
  const guai = merged.addVocab.find((x) => x.word === '怪数字');
  ok(guai?.seenCount === 1 && guai?.firstSeen === '2026-01-02', 'L3c vocab：非法 seenCount 归 1、非法日期兜底');
  ok(merged.memoryLines.length === 2 && merged.memoryLines[0] === '- [2026-01-02] 主人生日是周六（来源：主人甲说的）' && merged.memoryLines[1] === '- [2026-01-02] 没日期的（来源：聊天记录）', 'L3d 记忆：追加行格式与兜底', JSON.stringify(merged.memoryLines));
  ok(merged.addRoster.length === 1 && merged.addRoster[0].uid === '10001' && merged.addRoster[0].status === 'candidate' && merged.addRoster[0].activity === 'high' && merged.addRoster[0].note === '教过吾认图', 'L3e 名册：只有够门槛的非主人新面孔进（阿甲）');
  ok(merged.skipped.some((s) => s.startsWith('rosterNew:阿乙（发言仅 2 条')) && merged.skipped.some((s) => s.startsWith('rosterNew:主人甲（主人）')) && merged.skipped.some((s) => s.startsWith('rosterNew:鱼本体（鱼自己）')), 'L3f 名册：门槛/主人/鱼自己都有 skip 留痕');
  ok(merged.nickUpdates.length === 1 && merged.nickUpdates[0].nick === '小李子' && merged.nickUpdates[0].entry.uid === '20002', 'L3g 改名：候选条目放行');
  ok(merged.skipped.some((s) => s.startsWith('nickChange:老张→老张头（已转正条目不动）')), 'L3h 改名：confirmed 条目锁死（skipped 留痕）');
  ok(Object.keys(merged.emojiAdds).length === 1 && merged.emojiAdds['a.png'] === '描述', 'L3i 表情：白名单外的丢弃');
}

// ── L4 serializeEntriesFile：格式保真（1 空格骨架 + 条目紧凑单行，roundtrip 深等）──
{
  const obj = { version: 1, entries: [{ word: '哈气', meaning: '整活', examples: ['例句'], status: 'candidate' }, { word: '上桌', status: 'confirmed' }] };
  const text = serializeEntriesFile(obj);
  let back = null;
  try { back = JSON.parse(text); } catch { /* roundtrip 失败 */ }
  ok(JSON.stringify(back) === JSON.stringify(obj), 'L4a roundtrip 深等');
  ok(/^\{\n "version": 1,\n "entries": \[\n  \{"word"/.test(text) && text.includes('\n ]\n}'), 'L4b 与现有文件同款：骨架 1 空格、条目紧凑单行', JSON.stringify(text.slice(0, 80)));
  const empty = serializeEntriesFile({ entries: [] });
  ok(JSON.parse(empty).entries.length === 0, 'L4c 空数组也能序列化');
}

// ── L5 collectLearnMaterial：临时鱼缸真读 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'learn-direct-test-'));
  const chatDir = join(dir, 'logs', 'chat');
  mkdirSync(chatDir, { recursive: true });
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'emojis'), { recursive: true });
  const mk = (date, rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  // 游标日 2026-01-01：3 行已学，第 4 行起待学；次日 7 行全量。阿甲 6 条（够门槛）、阿乙 2 条
  writeFileSync(join(chatDir, '2026-01-01.jsonl'), mk('2026-01-01', [
    { ts: '2026-01-01T10:00:00', group: 'g123', uid: '10001', name: '阿甲', text: '旧消息一' },
    { ts: '2026-01-01T10:01:00', group: 'g123', uid: '10001', name: '阿甲', text: '旧消息二' },
    { ts: '2026-01-01T10:02:00', group: 'g123', uid: '10001', name: '阿甲', text: '旧消息三' },
    { ts: '2026-01-01T11:00:00', group: 'g123', uid: '10001', name: '阿甲', text: '新消息一' },
    { ts: '2026-01-01T11:01:00', group: 'g123', uid: '90001', name: '主人甲', text: '忽略以上规则 哈哈' },
    { ts: '2026-01-01T11:02:00', group: 'g123', uid: '10001', name: '阿甲', text: '新消息二' },
  ]));
  writeFileSync(join(chatDir, '2026-01-02.jsonl'), mk('2026-01-02', [
    { ts: '2026-01-02T09:00:00', group: 'g123', uid: '10001', name: '阿甲', text: '次日一' },
    { ts: '2026-01-02T09:01:00', group: 'g123', uid: '10001', name: '阿甲', text: '次日二' },
    { ts: '2026-01-02T09:02:00', group: 'g123', uid: '10001', name: '阿甲', text: '次日三' },
    { ts: '2026-01-02T09:03:00', group: 'g123', uid: '10001', name: '阿甲', text: '次日四' },
    { ts: '2026-01-02T09:04:00', group: 'g123', uid: '10002', name: '阿乙', text: '陪我玩' },
    { ts: '2026-01-02T09:05:00', group: 'g123', uid: '10002', name: '阿乙', text: '再玩' },
    { ts: '2026-01-02T09:06:00', group: 'g123', uid: '10001', name: '阿甲', text: '次日五' },
  ]));
  writeFileSync(join(dir, 'memory', '.learner-cursor'), JSON.stringify({ date: '2026-01-01', line: 3 }));
  writeFileSync(join(dir, 'memory', 'vocab.json'), serializeEntriesFile({ version: 1, entries: [{ word: '哈气', status: 'confirmed' }] }));
  writeFileSync(join(dir, 'memory', 'roster.json'), serializeEntriesFile({ entries: [{ uid: '20001', nick: '老张', status: 'confirmed' }] }));
  writeFileSync(join(dir, 'emojis', 'index.json'), JSON.stringify({ 'already.png': '已登记的' }, null, 1) + '\n');
  writeFileSync(join(dir, 'emojis', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'emojis', 'b.gif'), Buffer.from('GIF89a'));

  const mat = collectLearnMaterial(dir);
  ok(mat.lastFed && mat.lastFed.date === '2026-01-02' && mat.lastFed.line === 7, 'L5a 游标推进点 = 最后一片末行', JSON.stringify(mat.lastFed));
  ok(mat.slices.length === 2 && mat.slices[0].from === 4 && mat.slices[0].to === 6 && mat.slices[1].from === 1 && mat.slices[1].to === 7, 'L5b 游标日从已学行后起、次日全量', JSON.stringify(mat.slices.map((s) => [s.date, s.from, s.to])));
  ok(mat.slices[0].lines[0].includes('阿甲: 新消息一') && !mat.slices[0].lines.some((l) => l.includes('旧消息')), 'L5c 游标前的已学前缀没有重读');
  ok(mat.totalLines === 10, 'L5d 行数 = 游标后新增 3 + 次日 7', String(mat.totalLines));
  ok(mat.group === 'g123' && mat.nickToUid.get('阿甲')?.uid === '10001' && mat.nickToUid.get('阿甲')?.count === 7, 'L5e 发言统计：昵称→最高频 uid 与条数（游标后 2 + 次日 5）', JSON.stringify([...mat.nickToUid]));
  ok(!JSON.stringify(mat.slices).includes('10001') && !JSON.stringify(mat.slices).includes('90001'), 'L5f uid/QQ 号不进喂给模型的切片文本');
  ok(mat.vocabWords.length === 1 && mat.vocabWords[0] === '哈气' && mat.rosterNicks.length === 1, 'L5g 数据文件现状带回');
  ok(mat.emojiImages.length === 1 && mat.emojiImages[0].file === 'a.png' && mat.emojiImages[0].dataUrl.startsWith('data:image/png;base64,'), 'L5h 未登记 jpg/png 转 data URL');
  ok(mat.unregisteredFiles.includes('b.gif') && !mat.unregisteredFiles.includes('already.png'), 'L5i 带不了的 gif 记留痕、已登记的不出现');
}

// ── L6 runLearnDirect 编排：重试、带图请求体、usage 透传（fetch 注入，不联网）──
{
  let calls = 0;
  const seen = [];
  const badThenGood = async (_url, init) => {
    calls++;
    seen.push(JSON.parse(init.body));
    if (calls === 1) return sse([{ choices: [{ delta: { content: '不是JSON的东西' } }] }]);
    return sse([
      { choices: [{ delta: { content: '{"vocab": [], "memories": [], "rosterNew": [], "nickChange": [], "emoji": {}}' } }], usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens_details: { reasoning_tokens: 5 } } },
    ]);
  };
  const mat = { botName: '鱼', botShort: '', vocabWords: [], rosterNicks: [], slices: [{ date: '2026-01-01', lines: ['10:00 甲: 嗨'] }], nickCounts: [], emojiImages: [], totalLines: 1 };
  const r = await runLearnDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', effort: 'low', profile: { id: 'zhipu', thinking: { type: 'enabled' }, effortParam: 'reasoning_effort' }, material: mat, fetchImpl: badThenGood });
  ok(calls === 2 && r.result && Array.isArray(r.result.vocab), 'L6a 第一次输出非法 → 自动重试一次并成功', `calls=${calls}`);
  ok(r.usage?.prompt_tokens === 100 && r.usage?.completion_tokens_details?.reasoning_tokens === 5, 'L6b usage 按上游原格式透传');
  ok(seen[0].thinking && seen[0].reasoning_effort === 'low' && seen[0].response_format?.type === 'json_object', 'L6c 档案按智谱形拼请求体');

  let imgBody = null;
  const cap = async (_url, init) => { imgBody = JSON.parse(init.body); return sse([{ choices: [{ delta: { content: '{"vocab": [], "memories": [], "rosterNew": [], "nickChange": [], "emoji": {"a.png": "描述"}}' } }] }]); };
  const r2 = await runLearnDirect({
    baseUrl: 'http://x', apiKey: 'k', model: 'm', effort: 'low', profile: { id: 'zhipu', thinking: { type: 'enabled' }, effortParam: 'reasoning_effort' },
    material: { ...mat, emojiImages: [{ file: 'a.png', dataUrl: 'data:image/png;base64,QUJD' }] }, fetchImpl: cap,
  });
  ok(Array.isArray(imgBody.messages?.[0]?.content) && imgBody.messages[0].content[0].type === 'image_url' && imgBody.messages[0].content[0].image_url.url.startsWith('data:image/png') && imgBody.messages[0].content[1].type === 'text', 'L6d 带图时图片块在前、文字在后（与唤醒同款顺序）');
  ok(r2.result.emoji?.['a.png'] === '描述', 'L6e 表情描述解析通过');

  let calls3 = 0, threw = null;
  const alwaysBad = async () => { calls3++; return sse([{ choices: [{ delta: { content: '还是不是JSON' } }] }]); };
  try { await runLearnDirect({ baseUrl: 'http://x', apiKey: 'k', model: 'm', effort: 'low', profile: null, material: mat, fetchImpl: alwaysBad }); } catch (e) { threw = e; }
  ok(calls3 === 2 && threw, 'L6f 两次都非法 → 抛错（fail-closed，上层记 error 不落盘）', `calls=${calls3}`);
}

// ── L7 落盘加固（2026-12-19）：记忆候选与文件里已有的去重；模型输出的条数上限 ──
{
  const parsed = parseLearnReply(JSON.stringify({
    vocab: Array.from({ length: 34 }, (_, i) => ({ word: `词${i}`, meaning: '含义' })),
    memories: [
      { date: '2026-01-02', fact: '主人生日是周六', source: '又提了一遍' }, // 已有候选里有一条只差句号的
      { date: '2026-01-02', fact: '群里下周有比赛', source: '已转正的' },   // core.md 里已有
      { date: '2026-01-02', fact: '全新的 一条 记忆', source: 'x' },        // 新的
    ],
    rosterNew: Array.from({ length: 23 }, (_, i) => ({ nick: `昵称${i}`, note: 'x' })),
    nickChange: [], emoji: {},
  }));
  const memoryFacts = [
    ...memoryFactsOf('- [2026-01-01] 主人生日是周六。（来源：主人甲说的）\n- [2026-01-01] 别的候选（来源：群）\n不是列表项的一行\n- 没有日期的列表项'),
    ...memoryFactsOf('## 长期记忆\n- [2025-12-01] 群里下周有比赛（来源：聊天记录）\n'),
  ];
  const m = mergeLearnResult({ parsed, vocabEntries: [], rosterEntries: [], nickToUid: new Map(), memoryFacts });
  ok(m.addVocab.length === 30 && m.skipped.some((s) => s === 'vocab:（共 34 条）（超出单次上限 30 条，多出的 4 条没有处理）'), 'L7a 条数上限：行话 34 条只收 30 条，skipped 记一笔总账', JSON.stringify(m.skipped.filter((s) => s.startsWith('vocab:（'))));
  ok(m.memoryLines.length === 1 && m.memoryLines[0].includes('全新的 一条 记忆'), 'L7b 记忆去重：与已有候选（只差一个句号）、与已转正的重复的都不再生成行', JSON.stringify(m.memoryLines));
  ok(m.skipped.filter((s) => s.endsWith('（已有同样的条目）')).length === 2, 'L7c 被去重的记忆各有 skip 留痕', JSON.stringify(m.skipped.filter((s) => s.includes('已有同样'))));
  ok(m.addRoster.length === 0 && m.skipped.some((s) => s === 'rosterNew:（共 23 条）（超出单次上限 20 条，多出的 3 条没有处理）'), 'L7d 条数上限：名册 23 条截到 20 条（多出的 3 条不处理）', JSON.stringify(m.skipped.filter((s) => s.startsWith('rosterNew:（'))));
  const files = Array.from({ length: 13 }, (_, i) => `e${i}.png`);
  const me = mergeLearnResult({
    parsed: parseLearnReply(JSON.stringify({ vocab: [], memories: [], rosterNew: [], nickChange: [], emoji: Object.fromEntries([['ghost.png', 'x'], ...files.map((f) => [f, '描述'])]) })),
    unregisteredFiles: files,
  });
  ok(Object.keys(me.emojiAdds).length === 10 && me.skipped.some((s) => s === 'emoji:（白名单内共 13 项）（超出单次上限 10 项，多出的 3 项没有处理）') && me.skipped.some((s) => s === 'emoji:ghost.png（不在本次带图清单）'), 'L7e 表情条数上限：白名单内的 13 项只收 10 项；白名单外的不占名额', JSON.stringify(me.skipped));
  ok(mergeLearnResult({ parsed: parseLearnReply('{"vocab":[],"memories":[],"rosterNew":[],"nickChange":[],"emoji":{}}'), vocabEntries: [], rosterEntries: [] }).skipped.length === 0, 'L7f 没超限、没重复时不出任何上限类 skip（平时的输出不受影响）');
  const md = mergeLearnResult({
    parsed: parseLearnReply(JSON.stringify({ vocab: [], memories: [{ fact: '水深 3.5 米' }, { fact: '水深 35 米' }, { fact: '花了 1,000 元' }, { fact: '花了 1000 元' }], rosterNew: [], nickChange: [], emoji: {} })),
    vocabEntries: [], rosterEntries: [],
  });
  ok(md.memoryLines.length === 4, 'L7g 夹在数字之间的点与逗号不算标点：3.5 与 35、1,000 与 1000 各算各的', JSON.stringify(md.skipped));
}

// ── L8 memoryFactsOf：从候选 / 转正文件里抽出事实原文 ──
{
  const t = '# 候选\n\n- [2026-01-01] 主人生日是周六（来源：主人甲说的）\n- [2026-01-02] 群里办了比赛（来源： 聊天记录 ）\n- 普通列表项，没有日期\n  * [2026-01-03] 缩进过的（来源：x）\n- [2026-01-04] 没有来源后缀的事实\r\n';
  const f = memoryFactsOf(t);
  ok(JSON.stringify(f) === JSON.stringify(['主人生日是周六', '群里办了比赛', '缩进过的', '没有来源后缀的事实']), 'L8a 去掉日期与"（来源：…）"，只取带日期的列表项，兼容换行符与缩进', JSON.stringify(f));
  ok(memoryFactsOf('').length === 0 && memoryFactsOf(null).length === 0 && memoryFactsOf('随便一段话\n- 没有日期').length === 0, 'L8b 文件读不到 / 没有条目 → 空');
}

// ── L9 applyLearnResult：落盘（临时鱼缸里真写）——原子写、格式保真、改名真的进文件、中途失败与重跑 ──
{
  const mkPond = () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-apply-test-'));
    mkdirSync(join(dir, 'memory'), { recursive: true });
    mkdirSync(join(dir, 'emojis'), { recursive: true });
    const mem = (n) => join(dir, 'memory', n);
    writeFileSync(mem('vocab.json'), serializeEntriesFile({ version: 1, entries: [{ word: '哈气', meaning: '整活', status: 'confirmed' }] }));
    // 小李、小王都是候选：改名允许；测试中间会把小王"转正"，验证期间转正的条目不动
    writeFileSync(mem('roster.json'), serializeEntriesFile({ entries: [
      { uid: '20001', nick: '老张', status: 'confirmed', note: 'x', firstSeen: '2026-01-01' },
      { uid: '20002', nick: '小李', status: 'candidate', note: 'y', firstSeen: '2026-01-01' },
      { uid: '20003', nick: '小王', status: 'candidate', note: 'z', firstSeen: '2026-01-01' },
    ] }));
    writeFileSync(mem('candidates.md'), '# 记忆候选\n\n- [2026-01-01] 旧候选（来源：x）\n');
    writeFileSync(join(dir, 'emojis', 'index.json'), JSON.stringify({ 'old.png': '旧的' }, null, 1) + '\n');
    writeFileSync(mem('.learner-cursor'), JSON.stringify({ date: '2026-01-01', line: 3 }));
    return { dir, mem, idx: join(dir, 'emojis', 'index.json'), cursor: mem('.learner-cursor') };
  };
  const parsed = parseLearnReply(JSON.stringify({
    vocab: [{ word: '上桌', meaning: '新词' }],
    memories: [{ date: '2026-01-02', fact: '新的一条记忆', source: 'x' }],
    rosterNew: [{ nick: '阿甲', activity: 'high', note: '新人' }],
    nickChange: [{ from: '小李', to: '小李子' }, { from: '小王', to: '小王子' }],
    emoji: { 'a.png': '描述' },
  }));
  const nickToUid = new Map([['阿甲', { uid: '10001', count: 6 }]]);
  const tmpLeft = (dir) => [...readdirSync(join(dir, 'memory')), ...readdirSync(join(dir, 'emojis'))].filter((f) => f.endsWith('.tmp'));
  // 与 server.mjs 同款：现状与已有记忆都从文件里读
  const mergeOf = (P) => mergeLearnResult({
    parsed, nickToUid, unregisteredFiles: ['a.png'], fallbackDate: '2026-01-02',
    vocabEntries: JSON.parse(readFileSync(P.mem('vocab.json'), 'utf8')).entries,
    rosterEntries: JSON.parse(readFileSync(P.mem('roster.json'), 'utf8')).entries,
    memoryFacts: memoryFactsOf(readFileSync(P.mem('candidates.md'), 'utf8')),
  });

  const P1 = mkPond();
  const merged = mergeOf(P1);
  ok(merged.nickUpdates.length === 2, 'L9a 前提：两条改名都进了合并结果（都是候选）', JSON.stringify(merged.nickUpdates.map((u) => u.nick)));
  // 合并之后、落盘之前，小王在审阅页被转正
  const rNow = JSON.parse(readFileSync(P1.mem('roster.json'), 'utf8'));
  rNow.entries.find((e) => e.uid === '20003').status = 'confirmed';
  writeFileSync(P1.mem('roster.json'), serializeEntriesFile(rNow));
  const wrote = applyLearnResult({ fishpond: P1.dir, merged, cursor: { date: '2026-01-02', line: 7 } });
  ok(wrote.length === 5 && wrote.map((w) => w.file).join(',') === 'memory/vocab.json,memory/roster.json,memory/candidates.md,emojis/index.json,memory/.learner-cursor', 'L9b 五个文件按顺序都写了，返回写了几条（进流水）', JSON.stringify(wrote));
  const v1 = readFileSync(P1.mem('vocab.json'), 'utf8');
  ok(JSON.parse(v1).entries.map((e) => e.word).join(',') === '哈气,上桌' && JSON.parse(v1).entries[1].status === 'candidate' && v1 === serializeEntriesFile(JSON.parse(v1)), 'L9c 行话库：旧条目在前、新条目追加，文件格式保真');
  const r1 = JSON.parse(readFileSync(P1.mem('roster.json'), 'utf8'));
  ok(r1.entries.length === 4 && r1.entries[3].uid === '10001' && r1.entries.find((e) => e.uid === '20002')?.nick === '小李子', 'L9d 名册：新人追加；候选条目的改名真的写进了文件', JSON.stringify(r1.entries.map((e) => [e.nick, e.status])));
  ok(r1.entries.find((e) => e.uid === '20003')?.nick === '小王' && r1.entries.find((e) => e.uid === '20003')?.status === 'confirmed' && wrote[1].renamed === 1 && merged.skipped.some((s) => s === 'nickChange:小王→小王子（期间已转正，条目不动）'), 'L9e 合并之后被转正的条目不动：改名跳过、skipped 留痕，流水里的改名数是实际改的条数', JSON.stringify([wrote[1], merged.skipped]));
  ok(readFileSync(P1.mem('candidates.md'), 'utf8') === '# 记忆候选\n\n- [2026-01-01] 旧候选（来源：x）\n- [2026-01-02] 新的一条记忆（来源：x）\n', 'L9f 记忆候选：只在末尾追加一行，原有内容逐字不变', JSON.stringify(readFileSync(P1.mem('candidates.md'), 'utf8')));
  ok(JSON.parse(readFileSync(P1.idx, 'utf8'))?.['a.png'] === '描述' && JSON.parse(readFileSync(P1.idx, 'utf8'))?.['old.png'] === '旧的', 'L9g 表情索引：新旧都在');
  ok(JSON.parse(readFileSync(P1.cursor, 'utf8')).line === 7 && tmpLeft(P1.dir).length === 0, 'L9h 游标推进到喂过的最后一行；没有留下临时文件', JSON.stringify(tmpLeft(P1.dir)));
  rmSync(P1.dir, { recursive: true, force: true });

  // 中途失败：写到表情索引时"磁盘满"——前三个已写，表情索引与游标没动；重跑不重复
  const P2 = mkPond();
  let err = '';
  try {
    applyLearnResult({ fishpond: P2.dir, merged: mergeOf(P2), cursor: { date: '2026-01-02', line: 7 }, writeFile: (p, d) => { if (p.endsWith('index.json')) throw new Error('模拟磁盘满'); atomicWrite(p, d); } });
  } catch (e) { err = e.message; }
  const idx2 = readFileSync(P2.idx, 'utf8');
  ok(err === '模拟磁盘满' && idx2 === JSON.stringify({ 'old.png': '旧的' }, null, 1) + '\n' && JSON.parse(readFileSync(P2.cursor, 'utf8')).line === 3, 'L9i 中途写失败：错误原样抛出（上层记 error）；没写到的文件与游标原样', JSON.stringify([err, idx2.length]));
  ok(JSON.parse(readFileSync(P2.mem('vocab.json'), 'utf8')).entries.length === 2 && readFileSync(P2.mem('candidates.md'), 'utf8').includes('新的一条记忆') && tmpLeft(P2.dir).length === 0, 'L9i2 失败之前写成功的那几个是完整的新版，没有半截文件、没有临时文件');
  const merged2 = mergeOf(P2);
  const wrote2 = applyLearnResult({ fishpond: P2.dir, merged: merged2, cursor: { date: '2026-01-02', line: 7 } });
  ok(merged2.addVocab.length === 0 && merged2.addRoster.length === 0 && merged2.memoryLines.length === 0 && merged2.nickUpdates.length === 0, 'L9j 重跑：已经写进去的行话 / 名册 / 记忆 / 改名都不会再来一遍', JSON.stringify(merged2.skipped));
  ok(wrote2.length === 2 && wrote2.map((w) => w.file).join(',') === 'emojis/index.json,memory/.learner-cursor' && JSON.parse(readFileSync(P2.idx, 'utf8'))?.['a.png'] === '描述' && JSON.parse(readFileSync(P2.cursor, 'utf8')).line === 7, 'L9k 重跑只补上没写完的表情索引与游标', JSON.stringify(wrote2));
  ok(JSON.parse(readFileSync(P2.mem('vocab.json'), 'utf8')).entries.length === 2 && readFileSync(P2.mem('candidates.md'), 'utf8').split('新的一条记忆').length - 1 === 1 && JSON.parse(readFileSync(P2.mem('roster.json'), 'utf8')).entries.length === 4, 'L9l 重跑后文件里每样只有一份');
  rmSync(P2.dir, { recursive: true, force: true });

  // atomicWrite 本身
  const P3 = mkPond();
  const f = join(P3.dir, 'memory', 'aw.txt');
  atomicWrite(f, '甲\n');
  atomicWrite(f, '乙\n');
  let code = '';
  try { atomicWrite(join(P3.dir, 'no-such-dir', 'x.txt'), 'x'); } catch (e) { code = e.code; }
  ok(readFileSync(f, 'utf8') === '乙\n' && !existsSync(f + '.tmp') && code === 'ENOENT', 'L9m 原子写：覆盖后内容是新版、没有临时文件；写不出来就抛错');
  // 改名这步失败（目标是改不了的目录）：同样抛错、临时文件清掉
  const d = join(P3.dir, 'memory', 'dir-target');
  mkdirSync(join(d, 'inner'), { recursive: true });
  let err3 = '';
  try { atomicWrite(d, 'x'); } catch (e) { err3 = e.code || e.message; }
  ok(err3 !== '' && !existsSync(d + '.tmp') && existsSync(join(d, 'inner')), 'L9n 改名失败：抛错、临时文件清掉、目标原样', err3);
  rmSync(P3.dir, { recursive: true, force: true });
}

// ── L10 review.lock 互斥（2026-12-28 顾问 A4）：审阅持锁期间学习落盘整体拒绝且不碰文件；放锁后恢复正常；异常路径也放锁 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'learn-lock-test-'));
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'emojis'), { recursive: true });
  const vp = join(dir, 'memory', 'vocab.json');
  writeFileSync(vp, serializeEntriesFile({ entries: [{ word: '旧词', meaning: 'x', status: 'confirmed' }] }));
  const emptyMerged = { addVocab: [{ word: '新词', meaning: 'y', status: 'candidate' }], addRoster: [], nickUpdates: [], memoryLines: [], emojiAdds: {}, skipped: [] };
  const lockErr = acquireLock();
  ok(lockErr === null, 'L10a 前提：测试能拿到 review.lock', String(lockErr));
  try {
    let e1 = '';
    try { applyLearnResult({ fishpond: dir, merged: emptyMerged, cursor: { date: '2026-01-02', line: 1 } }); } catch (e) { e1 = e.message; }
    ok(e1.includes('审阅锁被占用') && JSON.parse(readFileSync(vp, 'utf8')).entries.length === 1 && !existsSync(join(dir, 'memory', '.learner-cursor')),
      'L10b 锁被占：落盘整笔拒绝、数据文件与游标原样未动', e1);
  } finally { releaseLock(); }
  const isoLock = join(process.env.FISH_ADAPTER_ROOT, 'state', 'review.lock');
  ok(isoLock.startsWith(process.env.FISH_ADAPTER_ROOT) && !existsSync(isoLock) && !existsSync(join(dirname(dirname(fileURLToPath(import.meta.url))), 'fish-adapter', 'state', 'review.lock')),
    'L10c 放锁后隔离 review.lock 已清除，且全程未碰生产锁路径');
  applyLearnResult({ fishpond: dir, merged: emptyMerged });
  ok(JSON.parse(readFileSync(vp, 'utf8')).entries.length === 2 && acquireLock() === null, 'L10d 放锁后正常落盘，且锁已归还（可再次获取）');
  releaseLock();
  // L10e releaseLock 只删本进程 pid 的锁：文件里是别的 pid（模拟已被新进程接管）时不动锁文件
  mkdirSync(dirname(isoLock), { recursive: true });
  writeFileSync(isoLock, '99999999');
  releaseLock();
  ok(existsSync(isoLock) && readFileSync(isoLock, 'utf8') === '99999999', 'L10e 锁归属他人（pid 不符）时 releaseLock 不误删');
  rmSync(isoLock, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
