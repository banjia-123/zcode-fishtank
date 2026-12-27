// util.mjs plainText 单测：重点是 QQ 小黄豆 face 段输出带名字的 [表情:名字]（2026-12-27 起），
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
ok(plainText({ message: [{ type: 'face', data: { id: '14' } }] }) === '[表情:微笑]'
  && plainText({ message: [{ type: 'face', data: { id: 182 } }] }) === '[表情:笑哭]',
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
ok(mixed === '你看他@123456[表情:斜眼笑][图片]', 'UT2 text/at/face/image/reply 段混排拼接规则不变', mixed);

ok(plainText({ message: [{ type: 'face', data: { id: '999999' } }] }) === '[表情]'
  && plainText({ message: [{ type: 'face', data: {} }] }) === '[表情]',
  'UT3a 查不到编号且无 name 时回退 [表情]（非空占位语义不变）');
ok(plainText({ message: [{ type: 'face', data: { id: '999999', name: '自定义]坏\n名' } }] }) === '[表情:自定义坏名]',
  'UT3b 兜底用段自带 name 时会剥掉方括号与换行，不会撑破标记括号');

ok(stripFishMarks('前[表情:笑哭]后') === '前 后' && stripFishMarks('前[表情:自定义坏名]后') === '前 后',
  'UT4a [表情:名字] 能被质量闸标记剥离整段摘掉（不占句长）');
const longClean = '一'.repeat(40) + '[表情:笑哭]';
ok(!stripFishMarks(longClean).includes('表情') && stripFishMarks(longClean).replace(/\s/g, '').length === 40,
  'UT4b 长句判定前剥掉表情标记后只剩真实文字字数');

ok(plainText({ message: '[CQ:face,id=182]你在说什么[CQ:at,qq=123456]' }) === '[表情:笑哭]你在说什么',
  'UT5a CQ 码字符串里的 face 也带名字，其它 CQ 码照旧清除');
ok(plainText({ message: '[CQ:face,id=999999]' }) === '[表情]', 'UT5b 未知 CQ face 回退 [表情]');
ok(plainText({}) === '' && plainText(null) === '' && plainText({ message: [] }) === '', 'UT6 空消息/缺字段不抛、返回空串');

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
