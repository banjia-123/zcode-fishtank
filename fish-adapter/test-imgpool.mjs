// 按需复核（2026-11-26）离线用例：imgpool 入池/TTL/上限挤旧/peer 隔离 + poolExtrasFor 触发判定/去重
// 跑法：node test-imgpool.mjs，退出码 0 = 全过
import './test-setup.mjs';
import { recordImg, pickImgs, poolExtrasFor, sortByNewest } from './lib/imgpool.mjs';

let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}

// I1 入池与取出
recordImg('g:1', 'attachments/inbox/a-1-img1.jpg');
recordImg('g:1', 'attachments/inbox/b-2-img1.jpg');
ok(JSON.stringify(pickImgs('g:1')) === JSON.stringify(['attachments/inbox/a-1-img1.jpg', 'attachments/inbox/b-2-img1.jpg']), 'I1a 两图入池可取');

// I2 上限 2 张、新挤旧
recordImg('g:1', 'attachments/inbox/c-3-img1.jpg');
ok(pickImgs('g:1').length === 2 && pickImgs('g:1')[0] === 'attachments/inbox/b-2-img1.jpg', 'I2a 第 3 张挤掉最老的');

// I3 peer 隔离
recordImg('p:9', 'attachments/inbox/x-9-img1.png');
ok(pickImgs('p:9').length === 1 && pickImgs('g:1').length === 2, 'I3a 各池互不串');

// I4 TTL 过期
recordImg('g:2', 'attachments/inbox/old-img1.jpg', Date.now() - 400_000);
ok(pickImgs('g:2').length === 0, 'I4a 过期图不取');

// I5 图话题触发判定
const mk = (text) => ({ text });
recordImg('g:3', 'attachments/inbox/y-1-img1.jpg');
ok(poolExtrasFor([mk('这图里画的是谁')], 'g:3', new Set()).length === 1, 'I5a 消息含"图"字触发附带');
ok(poolExtrasFor([mk('晚饭吃什么')], 'g:3', new Set()).length === 0, 'I5b 无图话题不带（语义错位防护）');
ok(poolExtrasFor([mk('那个 photo 真好看'), mk('嗯')], 'g:3', new Set()).length === 1, 'I5c 批内任一条命中即触发');
ok(poolExtrasFor([mk('看图')], 'g:none', new Set()).length === 0, 'I5d 池空不附带');

// I6 与批内已有附件去重（同文件名不重附）
ok(poolExtrasFor([mk('看图')], 'g:3', new Set(['y-1-img1.jpg'])).length === 0, 'I6a 批内已有的图不重复附带');

// I6b 图与话隔窗拆开（2026-12-31 实战）：图先发一轮消费，20s 后@她追问"这个角色"不含"图"字也带池图
recordImg('g:must1', 'attachments/inbox/m-1-img1.jpg');
ok(poolExtrasFor([{ text: '这个角色是谁', must: true }], 'g:must1', new Set()).length === 1, 'I6b1 must 追问无"图"字也附带池内近图');
ok(poolExtrasFor([{ text: '这个角色是谁', must: false }], 'g:must1', new Set()).length === 0, 'I6b2 非 must 无图字仍不附带（不误拉旧图）');
recordImg('g:must2', 'attachments/inbox/old-m-img1.jpg', Date.now() - 400_000);
ok(poolExtrasFor([{ text: '这个角色是谁', must: true }], 'g:must2', new Set()).length === 0, 'I6b3 must 但池图已过 5 分钟 TTL 不带');
recordImg('p:must9', 'attachments/inbox/pm-1-img1.jpg');
ok(poolExtrasFor([{ text: '这个角色是谁', must: true }], 'p:must9', new Set()).length === 0, 'I6b4 私聊 must 恒真也不自动补池图（防 5 分钟内每轮重附旧图）');

// I7 串台修复：附件按文件名 ts 前缀从新到旧（稳定）——纯复核轮池图"旧前新后"与批内轮"新前旧后"语义统一
{
  const A = (filename) => ({ filename });
  const out = sortByNewest([A('1795693887206-old-msg-img1.jpg'), A('1795693996546-new-msg-img1.jpg')]);
  ok(out[0].filename.startsWith('1795693996546') && out[1].filename.startsWith('1795693887206'), 'I7a 时间戳大的（新图）排第一');
  const same = sortByNewest([A('1795694000000-a-img1.jpg'), A('1795694000000-b-img1.jpg')]);
  ok(same[0].filename.startsWith('1795694000000-a'), 'I7b 同时间戳保持原相对序（稳定排序）');
  ok(sortByNewest([A('无时间戳.jpg')]).length === 1, 'I7c 无 ts 前缀的文件名不炸（按 0 参与排序）');
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
