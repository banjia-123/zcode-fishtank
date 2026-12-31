// 偷梗图离线测试（2026-12-31）：全部使用临时目录、假 Buffer、mock vision/fetch/onebot，不联网不碰生产文件
import './test-setup.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isStealCommand, findStealMessage, sniffImageExt, parseStealMeta, runStealEmoji, buildStealNote, STEAL_NAME_RE } from './lib/steal-emoji.mjs';

let pass = 0, fail = 0;
const ok = (c, n, d = '') => { if (c) { pass++; console.log('  ✓', n); } else { fail++; console.log('  ✗', n, d); } };

// 真 PNG 最小魔数 + 填充字节（能通过 sniff 即可，测试不落真图库）
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 3)]);

const pond = mkdtempSync(join(tmpdir(), 'steal-test-'));
try {
  mkdirSync(join(pond, 'emojis'), { recursive: true });
  mkdirSync(join(pond, 'attachments', 'inbox'), { recursive: true });
  writeFileSync(join(pond, 'emojis', 'index.json'), JSON.stringify({ '旧图.png': '旧描述不动' }, null, 1));
  writeFileSync(join(pond, 'attachments', 'inbox', 'src1.png'), PNG);
  writeFileSync(join(pond, 'attachments', 'inbox', 'fake.jpg'), Buffer.from('<html>not image</html>'));

  ok(isStealCommand('把他表情包偷了') && isStealCommand('偷了这个表情') && isStealCommand('偷了这张图') && isStealCommand('把梗图偷走'), 'S1a 常见偷图指令都命中');
  ok(!isStealCommand('他把我奶茶偷了') && !isStealCommand('手机被偷了') && !isStealCommand('偷了这件事') , 'S1b 日常“偷奶茶/偷手机/偷了这件事”不误触发（短口令“偷了”归偷图）');
  ok(isStealCommand('这个也偷偷') && isStealCommand('再偷一个') && isStealCommand('给我偷了') && isStealCommand('偷了') && !isStealCommand('把这张偷了'), 'S1c1 短句口语“这个也偷偷/再偷一个/给我偷了/偷了”识别');
  ok(!isStealCommand('偷偷告诉你一件事') && !isStealCommand('把奶茶偷了') && !isStealCommand('悄悄偷了'), 'S1c2 “偷偷告诉你/把奶茶偷了”等日常口语不误触发');

  ok(findStealMessage({ ownerQQ: '123456' }, [{ userId: '123456', text: '把他表情包偷了' }])?.userId === '123456', 'S2a 主人本人触发命中');
  ok(findStealMessage({ ownerQQ: '123456' }, [{ userId: '99999', text: '把他表情包偷了' }]) === null, 'S2b 群友喊偷不触发（仅限主人）');
  ok(findStealMessage({ ownerQQ: '<你的QQ号>' }, [{ userId: '<你的QQ号>', text: '把他表情包偷了' }]) === null, 'S2c ownerQQ 占位未填不触发');
  ok(findStealMessage({ ownerQQ: '123456' }, [{ userId: '123456', text: '<group_message reply_to="群友: 把他表情包偷了">今天天气不错</group_message>' }]) === null,
    'S2d 触发词只出现在标签属性引用摘要里不算（剥标签只认正文）');

  ok(sniffImageExt(PNG) === '.png' && sniffImageExt(JPG) === '.jpg' && sniffImageExt(Buffer.from('GIF89a123456')) === '.gif', 'S3a 魔数识别 png/jpg/gif');
  ok(sniffImageExt(Buffer.from('<html>abc12345678</html>')) === null, 'S3b 非图片内容返回 null');

  ok(parseStealMeta('```json\n{"name":"傲娇 扭头！","desc":"被夸后嘴硬\\n装不在意时用"}\n```').name === '傲娇扭头' , 'S4a 模型 JSON 解析清洗文件名非法字符');
  ok(parseStealMeta('not json').name === '', 'S4b 非 JSON 走兜底不抛');

  // S5 端到端 A：本批自带本地图 + 视觉起名成功
  const cfg = { ownerQQ: '123456' };
  const msgA = findStealMessage(cfg, [{ userId: '123456', text: '<group_message>[图片: attachments/inbox/src1.png] 把他表情包偷了</group_message>' }]);
  const rA = await runStealEmoji({
    msg: msgA, fishpondDir: pond,
    visionCall: async ({ attachments }) => (attachments?.length === 1 && existsSync(attachments[0].localPath) ? '{"name":"得意叉腰","desc":"占上风或看对方吃瘪时得意地笑"}' : '{"name":"坏","desc":"坏"}'),
  });
  ok(rA.ok === true && rA.name === '得意叉腰.png' && existsSync(join(pond, 'emojis', '得意叉腰.png')), 'S5a 本地图偷库成功、文件名带扩展名且文件真实存在', JSON.stringify(rA));
  const idxA = JSON.parse(readFileSync(join(pond, 'emojis', 'index.json'), 'utf8'));
  ok(idxA['旧图.png'] === '旧描述不动' && idxA['得意叉腰.png'].includes('得意'), 'S5b index.json 保留旧键、写入新图场景描述');
  ok(STEAL_NAME_RE.test(rA.name), 'S5c 生成文件名符合控制台表情包命名白名单');
  ok(buildStealNote(rA).includes('得意叉腰.png') && buildStealNote(rA).includes('系统执行回执'), 'S5d 成功回执 prompt 注入含图名与系统标记');

  // S6 端到端 B：引用消息偷图（本批无图 → get_msg 拿图片 URL → fetch 下载 → 魔数识别扩展名）+ 视觉坏 JSON 兜底 + 同名加 -2
  writeFileSync(join(pond, 'emojis', '偷来的图.jpg'), JPG); // 预置同扩展名同名文件验证“不覆盖、自动 -2”
  const beforeOld = readFileSync(join(pond, 'emojis', '偷来的图.jpg'));
  const beforeIdx6 = readFileSync(join(pond, 'emojis', 'index.json'), 'utf8');
  const msgB = { userId: '123456', text: '把他表情包偷了', replyMessageId: '555' };
  const rB = await runStealEmoji({
    msg: msgB, fishpondDir: pond,
    onebot: { action: async (cmd) => (cmd === 'get_msg' ? { status: 'ok', data: { message: [{ type: 'image', data: { url: 'https://qq.example/img.jpg?x=1' } }] } } : null) },
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => JPG.buffer.slice(JPG.byteOffset, JPG.byteOffset + JPG.length) }),
    visionCall: async () => '模型没按格式回',
  });
  ok(rB.ok === true && rB.name === '偷来的图-2.jpg' && existsSync(join(pond, 'emojis', '偷来的图-2.jpg')), 'S6a 引用图偷库成功、扩展名按魔数定为 .jpg、同名冲突自动 -2', JSON.stringify(rB));
  ok(readFileSync(join(pond, 'emojis', '偷来的图.jpg')).equals(beforeOld), 'S6c 原有同名文件完好未被覆盖');
  ok(!readdirSync(pond).some((f) => f.startsWith('steal-tmp-')), 'S6d 引用下载的临时文件用完已清理，无残留');
  ok(readFileSync(join(pond, 'emojis', 'index.json'), 'utf8') !== beforeIdx6 && buildStealNote(rB).length > 20, 'S6e 新图写进索引且失败回执文案正常拼接');

  // S7 失败分支：伪图魔数拒绝、无图拒绝，库内文件数不增
  const countBefore = readdirSync(join(pond, 'emojis')).filter((f) => !f.endsWith('.json')).length;
  const rFake = await runStealEmoji({ msg: { text: '把图偷了' }, fishpondDir: pond });
  void rFake;
  // 直接放 fake.jpg 到附件并调用（含偷图指令）
  const msgFake = { userId: '123456', text: '[图片: attachments/inbox/fake.jpg] 把他表情包偷了' };
  const rF = await runStealEmoji({ msg: msgFake, fishpondDir: pond });
  const rNone = await runStealEmoji({ msg: { userId: '123456', text: '把他表情包偷了' }, fishpondDir: pond });
  const countAfter = readdirSync(join(pond, 'emojis')).filter((f) => !f.endsWith('.json')).length;
  ok(rF.ok === false && rNone.ok === false && rNone.reason === 'no-image' && countBefore === countAfter, 'S7 假图片魔数拒绝入库、无图返回 no-image，均不写脏库文件');
  ok(buildStealNote(rNone).includes('没偷成'), 'S7b 失败回执提示她让主人补图');

  // S8 GIF 走抽帧路径：模型收到 4 张 PNG 连续帧附件与连续帧 prompt，入库文件仍为原 GIF
  writeFileSync(join(pond, 'attachments', 'inbox', 'anim.gif'), Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64, 1)]));
  const msgGif = { userId: '123456', text: '[图片: attachments/inbox/anim.gif] 把他表情包偷了' };
  const fakePngs = [0, 1, 2, 3].map((i) => { const p = join(pond, `fake-frame-${i}.png`); writeFileSync(p, PNG); return p; });
  let seenAtts = 0, seenPrompt = '';
  const rG = await runStealEmoji({
    msg: msgGif, fishpondDir: pond,
    extractFrames: async (src, wd) => { return src.endsWith('anim.gif') && wd ? fakePngs : []; },
    visionCall: async ({ prompt, attachments }) => { seenAtts = attachments.length; seenPrompt = prompt; return '{"name":"托腮狐疑","desc":"托腮眯眼嫌弃地打量人时用"}'; },
  });
  ok(rG.ok && rG.name === '托腮狐疑.gif' && seenAtts === 4 && seenPrompt.includes('连续帧'), 'S8 GIF 抽帧后模型收到 4 张 PNG 帧且 prompt 说明连续帧，入库仍为 .gif 原动图', JSON.stringify(rG));

  // S9 抽帧失败：绝不调用 visionCall 盲猜场景，回保守兜底（不进吐槽等具体情绪桶）
  let blindCalls = 0;
  const msgGif2 = { userId: '123456', text: '[图片: attachments/inbox/anim.gif] 再偷这个表情' };
  const rG2 = await runStealEmoji({
    msg: msgGif2, fishpondDir: pond,
    extractFrames: async () => { throw new Error('模拟无 Pillow'); },
    visionCall: async () => { blindCalls++; return '{"name":"瞎编","desc":"吐槽嫌弃用"}'; },
  });
  ok(rG2.ok === true && rG2.name.startsWith('偷来的动图') && blindCalls === 0 && !/吐槽|嫌弃/.test(rG2.desc), 'S9 抽帧失败时零视觉盲调、用无情绪误导的保守动图描述兜底', JSON.stringify({ rG2, blindCalls }));
} finally {
  try { rmSync(pond, { recursive: true, force: true }); } catch { /* 清理 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
