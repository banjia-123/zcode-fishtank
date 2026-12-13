#!/usr/bin/env node
// 轻方案安装器 · 第二步：初始化鱼缸（2026-11-29；2026-12-13 直连优先）
// 问答生成 config（直连密钥是第 6 问；ZCode CLI 是可选项——只影响回退链路与学习/日记任务）→
// 复制 fishpond 模板 → 写 guard 的 hook 注册配置（fishpond/.zcode/config.json）→
// 生成守卫白名单文件 → 冒烟自检（占位符残留/人格卡/大脑按模式检查/端口占用）→ 打印接下来。
// 幂等：config.json/fishpond/ 任何一样已存在就跳过那步，不覆盖人工成果。
// 用法：双击 初始化鱼缸.cmd（或 node install/init.mjs）
import { writeFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { PKG, copyTree, ensureConfig, leftoverPlaceholders, portBusy } from './shared.mjs';

const fail = (m) => { console.error(`\n[初始化] 失败：${m}`); process.exit(1); };
let cfg;
try { ({ cfg } = await ensureConfig()); } catch (e) { fail(`config 生成/读取失败：${e.message}`); }

// ① 鱼的工作区（不存在才复制——她写过的东西绝不覆盖）。
// 用 copyTree 而不是 cpSync：火绒会把后者整个进程静默杀掉（见 shared.mjs 顶部注释）
const POND = join(PKG, 'fishpond');
if (!existsSync(POND)) {
  copyTree(join(PKG, 'fishpond-template'), POND);
  // 模板名 → 运行名映射（部署约定，守卫的 PROTECTED_WRITE 与控制台真源认的都是右边的名字）：
  // 人格卡、两份任务书模板去掉 -template / 换隐藏名——过去靠手工改名，安装器代劳
  const RENAME = {
    'persona-template.md': 'persona.md',
    'learner-prompt-template.md': '.learner-prompt.md',
    'diary-prompt-template.md': '.diary-prompt.md',
  };
  for (const [from, to] of Object.entries(RENAME)) {
    const f = join(POND, from);
    if (existsSync(f)) renameSync(f, join(POND, to));
  }
  console.log('[初始化] 鱼的工作区已从模板创建：fishpond/ ✓（人格卡与任务书已按运行名就位）');
} else {
  console.log('[初始化] fishpond/ 已存在，跳过（不覆盖你写过的内容）');
}

// ② guard 注册：hook 配置写进 fishpond/.zcode/config.json（守卫脚本本体在包根 guard/，
// 鱼缸外——鱼能写缸内文件，守卫本体放缸内等于给她递改守卫的笔）
const zcodeDir = join(POND, '.zcode');
const hookCfgPath = join(zcodeDir, 'config.json');
if (!existsSync(hookCfgPath)) {
  const guardPath = join(PKG, 'guard', 'fish-guard.mjs').replace(/\\/g, '/');
  mkdirSync(zcodeDir, { recursive: true });
  writeFileSync(hookCfgPath, JSON.stringify({
    hooks: {
      enabled: true,
      events: { PreToolUse: [{ hooks: [{ type: 'process', command: 'node', args: [guardPath], timeoutMs: 5000 }] }] },
    },
  }, null, 2), 'utf8');
  console.log(`[初始化] 守卫已注册进 fishpond/.zcode/config.json（指向 ${guardPath}）`);
  console.log('         首次在 ZCode 里打开鱼缸工作区时会提示信任 hook——选择信任');
} else {
  console.log('[初始化] fishpond/.zcode/config.json 已存在，保留不动');
}

// ③ 守卫白名单（施工期把自己会话 ID 加进去；正式运行清空——本安装器生成空名单）
const allowPath = join(PKG, 'guard', 'allow-sessions.json');
if (!existsSync(allowPath)) {
  writeFileSync(allowPath, readFileSync(join(PKG, 'guard', 'allow-sessions.example.json')));
  console.log('[初始化] guard/allow-sessions.json 已生成（空名单：只有你的施工会话放行过自己）');
}

  // ③b 表情索引：空对象就位——learner 的登记步骤用 Edit 写它（文件不存在 Edit 会失败），
  // emojiGate 也不会因缺文件每轮 WARN
  const emojisDir = join(POND, 'emojis');
  if (!existsSync(emojisDir)) {
    mkdirSync(emojisDir, { recursive: true });
    writeFileSync(join(emojisDir, 'index.json'), '{}', 'utf8');
    console.log('[初始化] fishpond/emojis/index.json 已就位（往 emojis/ 放图后 learner 会自动写图说）');
  }

  // ④ 冒烟自检：逐项列 ✓/⚠，全部通过才算完
console.log('\n—— 自检 ——');
let warn = 0;
// 直连没启用时，glmDirect 里密钥的占位符不影响启动（适配器只在启用直连时才查它）——不算残留，
// 否则刚装完就报一条"启动会被拒绝"的假警告。要用直连时，在控制台配置页填密钥即可
const left = leftoverPlaceholders(cfg).filter((l) => !(cfg.glmDirect?.enabled !== true && l.startsWith('glmDirect.')));
if (left.length) { warn++; console.log(`  ⚠ config 里还有没填的占位符（启动会被 fail-closed 拒绝）：\n${left.map((l) => `      ${l}`).join('\n')}`); }
else console.log('  ✓ config.json 无占位符残留');

if (existsSync(join(POND, 'persona.md'))) console.log('  ✓ 人格卡在位：fishpond/persona.md（模板初稿——她的灵魂，建议慢慢写）');
else { warn++; console.log('  ⚠ fishpond/persona.md 不存在'); }

if (cfg.patrol?.cliPath && existsSync(cfg.patrol.cliPath)) console.log(`  ✓ ZCode CLI：${cfg.patrol.cliPath}`);
else { warn++; console.log(`  ⚠ patrol.cliPath（${cfg.patrol?.cliPath ?? '缺'}）不存在——装好 ZCode 后改 fish-adapter/config.json，鱼才能开口`); }

if (process.versions.node && Number(process.versions.node.split('.')[0]) >= 20) console.log(`  ✓ Node ${process.versions.node}`);
else { warn++; console.log(`  ⚠ Node 版本 ${process.versions.node ?? '?'} 偏旧（本项目按 ≥20 开发）`); }

// 大脑（鱼开口需要直连 / ZCode 链路二者其一）——按所选模式检查
const directOn = cfg.glmDirect?.enabled === true && cfg.glmDirect?.apiKey && !/[<>]/.test(String(cfg.glmDirect.apiKey));
const provName = { zhipu: '智谱', deepseek: 'DeepSeek' }[cfg.glmDirect?.provider] ?? '自定义（OpenAI 兼容）';
const cliPath = String(cfg.patrol?.cliPath ?? '');
if (directOn) {
  console.log(`  ✓ 直连已启用：${provName} / ${cfg.glmDirect.model ?? '(模型未填)'}——她开口走这条，不需要 ZCode`);
} else if (cliPath && existsSync(cliPath)) {
  console.log('  ✓ 唤醒走经 ZCode 链路（patrol.cliPath 在位）——直连密钥随时可在控制台配置页补，补好启用即为主链路');
} else {
  warn++;
  console.log('  ⚠ 鱼现在还开不了口：直连密钥和 ZCode CLI 路径都还没有。推荐去控制台配置页「直连密钥」填好并启用（纯直连就能跑，不需要 ZCode），或手改 config 填 patrol.cliPath');
}
if (cliPath && !existsSync(cliPath)) {
  warn++;
  console.log(`  ⚠ patrol.cliPath 指的文件不存在：${cliPath}——ZCode 回退链路与学习/日记任务用不了它（纯直连不受影响）。装好 ZCode 后改 config，或把这个值清空`);
}

if (existsSync(join(PKG, 'napcat', 'unpacked', 'napcat.bat'))) console.log('  ✓ NapCat 在位：napcat/unpacked/napcat.bat');
else { warn++; console.log('  ⚠ 还没装 NapCat——先双击 napcat/装NapCat.cmd'); }

for (const [port, who] of [[3000, 'NapCat HTTP'], [3001, 'NapCat WS'], [3200, '适配器'], [3201, '控制台']]) {
  if (await portBusy(port)) { warn++; console.log(`  ⚠ 端口 ${port} 已被占用（${who} 需要它）——netstat -ano | findstr :${port} 查是谁`); }
}

console.log('\n—— 初始化完成。接下来：');
console.log(`   0. 控制台口令（进 http://127.0.0.1:3201 页面时输入，与 config.json 的 console.token 相同）：${cfg.console?.token ?? '(见 config.json)'}`);
if (!directOn) console.log('   0.5 还没配大脑：控制台配置页「直连密钥」填 APIKey 并启用直连（纯直连就能跑，不需要 ZCode）→ 预览 → 应用');
console.log('   1. 编辑 fishpond/persona.md 写人格卡（她的灵魂，慢慢写——这步没有捷径）');
console.log('   2. 双击 napcat/鱼上线.cmd：全家桶拉起，第一次弹登录窗用鱼的小号扫码');
console.log('   3. 浏览器开 http://127.0.0.1:3201（控制台：配置/审阅/学习任务/表情包都在这）');
console.log('   4. 在群里 @ 鱼的名字——她开口了就通了');
if (warn) { console.log(`\n（${warn} 项 ⚠ 不阻塞安装，但上线前最好处理掉——每条上面都写了怎么处理）`); }
