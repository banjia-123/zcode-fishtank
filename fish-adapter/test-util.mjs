// util.mjs plainText 单测：QQ 小黄豆 face 段输出 [小黄豆:名字]（2026-12-27 晚定版：与私藏图片 [表情:文件名.png] 分开），
// 并核对它与出口质量闸的标记剥离正则兼容（不干扰句长判定）。
import './test-setup.mjs';
import { plainText } from './lib/util.mjs';
import { stripFishMarks } from './wake/reply-guard.mjs';
import { FACE_NAMES } from './lib/qface-names.mjs';

let pass = 0, fail = 0;
function ok(cond, name, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`); }
}

ok(Object.keys(FACE_NAMES).length >= 250, 'UT1a 内置官方表情映射表就位（≥250 个编号）', String(Object.keys(FACE_NAMES).length));
ok(plainText({ message: [{ type: 'face', data: { id: '14' } }] }) === '[小黄豆:微笑]'
  && plainText({ message: [{ type: 'face', data: { id: 182 } }] }) === '[小黄豆:笑哭]',
  'UT1b face 段带名字：id 为字符串或数字都认（14 微笑 / 182 笑哭）', plainText({ message: [{ type: 'face', data: { id: '14' } }] }));

const mixed = plainText({
  message: [
    { type: 'text', data: { text: '你看他' } },
    { type: 'at', data: { qq: '123456' } },
    { type: 'face', data: { id: '178' } },
    { type: 'image', data: { url: 'https://example.com/a.png' } },
    { type: 'reply', data: { id: '999' } },
  ],
});
ok(mixed === '你看他@123456[小黄豆:斜眼笑][图片]', 'UT2 text/at/face/image/reply 段混排拼接规则不变', mixed);

ok(plainText({ message: [{ type: 'face', data: { id: '999999' } }] }) === '[小黄豆]'
  && plainText({ message: [{ type: 'face', data: {} }] }) === '[小黄豆]',
  'UT3a 查不到编号且无 name 时回退 [小黄豆]（非空占位语义不变）');
ok(plainText({ message: [{ type: 'face', data: { id: '999999', name: '自定义]坏\n名' } }] }) === '[小黄豆:自定义坏名]',
  'UT3b 兜底用段自带 name 时会剥掉方括号与换行，不会撑破标记括号');

ok(stripFishMarks('前[小黄豆:笑哭]后') === '前 后' && stripFishMarks('前[小黄豆:自定义坏名]后') === '前 后',
  'UT4a [小黄豆:名字] 能被质量闸标记剥离整段摘掉（不占句长）');
ok(stripFishMarks('前[小黄豆]后') === '前 后', 'UT4b 无名字的回退 [小黄豆] 也能被质量闸剥离');
const longClean = '一'.repeat(40) + '[小黄豆:笑哭]';
ok(!stripFishMarks(longClean).includes('小黄豆') && stripFishMarks(longClean).replace(/\s/g, '').length === 40,
  'UT4c 长句判定前剥掉小黄豆标记后只剩真实文字字数');

ok(plainText({ message: '[CQ:face,id=182]你在说什么[CQ:at,qq=123456]' }) === '[小黄豆:笑哭]你在说什么',
  'UT5a CQ 码字符串里的 face 也带名字，其它 CQ 码照旧清除');
ok(plainText({ message: '[CQ:face,id=999999]' }) === '[小黄豆]', 'UT5b 未知 CQ face 回退 [小黄豆]');
ok(plainText({}) === '' && plainText(null) === '' && plainText({ message: [] }) === '', 'UT6 空消息/缺字段不抛、返回空串');

// UT7 便签写入前剥内部标记（adapter noteText 同款处理 + sticky.mjs 的换行转空格/60 字截断）
{
  const noteText = (s) => stripFishMarks(String(s ?? '')).replace(/\s+/g, ' ').trim();
  const sticky = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60);
  const note = sticky(noteText('累了就去睡。\n别硬撑[小黄豆:撇嘴][表情: cat.png]'));
  ok(note === '累了就去睡。 别硬撑', 'UT7 记进便签的自己发言剥掉小黄豆与梗图标记、收敛空白，不留格式示范', note);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
