#!/usr/bin/env node
// 轻方案安装器 · 第二步：初始化鱼缸（2026-11-29；2026-12-25 只有直连，不再配 ZCode 链路）
// 问答生成 config（直连密钥与供应商）→ 复制 fishpond 模板 → 写 guard 的 hook 注册配置
// （fishpond/.zcode/config.json，供人在 ZCode 里打开鱼缸目录时保护鱼缸）→ 生成守卫白名单 → 冒烟自检。
// 幂等：config.json/fishpond/ 任何一样已存在就跳过那步，不覆盖人工成果。
// 用法：双击 初始化鱼缸.cmd（或 node install/init.mjs）
import { writeFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { PKG, copyTree, ensureConfig, leftoverPlaceholders, portBusy } from './shared.mjs';

const fail = (m) => { console.error(`\n[初始化] 失败：${m}`); process.exit(1); };
let cfg;
try { ({ cfg } = await ensureConfig()); } catch (e) { fail(`config 生成/读取失败：${e.message}`); }

// ① 鱼的工作区（不存在才复制——她写过的东西绝不覆盖）。
// 用 copyTree 而不是 cpSync：杀软会把后者整个进程静默杀掉（见 shared.mjs 顶部注释）
const POND = join(PKG, 'fishpond');
if (!existsSync(POND)) {
  copyTree(join(PKG, 'fishpond-template'), POND);
  const RENAME = {
    'persona-template.md': 'persona.md',
    'learner-prompt-template.md': '.learner-prompt.md',
    'diary-prompt-template.md': '.diary-prompt.md',
  };
  for (const [from, to] of Object.entries(RENAME)) {
    const f = join(POND, from);
    if (existsSync(f)) renameSync(f, join(POND, to));
  }
  console.log('[初始化] 鱼的工作区已从模板创建：fishpond/ ✓（人格卡与两份说明模板已按约定名就位）');
} else {
  console.log('[初始化] fishpond/ 已存在，跳过（不覆盖你写过的内容）');
}

// ② guard 注册：hook 配置写进 fishpond/.zcode/config.json（只在 ZCode 会话里读写鱼缸时生效；鱼直连不经过它）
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

// ③ 守卫白名单
const allowPath = join(PKG, 'guard', 'allow-sessions.json');
if (!existsSync(allowPath)) {
  writeFileSync(allowPath, readFileSync(join(PKG, 'guard', 'allow-sessions.example.json')));
  console.log('[初始化] guard/allow-sessions.json 已生成（空名单）');
}

// ③b 表情索引：空对象就位
const emojisDir = join(POND, 'emojis');
if (!existsSync(emojisDir)) {
  mkdirSync(emojisDir, { recursive: true });
  writeFileSync(join(emojisDir, 'index.json'), '{}', 'utf8');
  console.log('[初始化] fishpond/emojis/index.json 已就位');
}

// ④ 冒烟自检：逐项列 ✓/⚠
console.log('\n—— 自检 ——');
let warn = 0;
// 没填密钥、patrol.enabled=false（只存档不唤醒）时，glmDirect.apiKey 允许为空/占位
const left = leftoverPlaceholders(cfg).filter((l) => !(cfg.patrol?.enabled === false && l.startsWith('glmDirect.apiKey')));
if (left.length) { warn++; console.log(`  ⚠ config 里还有没填的占位符（启动会被 fail-closed 拒绝）：\n${left.map((l) => `      ${l}`).join('\n')}`); }
else console.log('  ✓ config.json 无占位符残留');

if (existsSync(join(POND, 'persona.md'))) console.log('  ✓ 人格卡在位：fishpond/persona.md（模板初稿——她的灵魂，建议慢慢写）');
else { warn++; console.log('  ⚠ fishpond/persona.md 不存在'); }

if (process.versions.node && Number(process.versions.node.split('.')[0]) >= 20) console.log(`  ✓ Node ${process.versions.node}`);
else { warn++; console.log(`  ⚠ Node 版本 ${process.versions.node ?? '?'} 偏旧（本项目按 ≥20 开发）`); }

// 大脑：只走直连（glmDirect.enabled 必须为 true；patrol.enabled=false 是“只存档不唤醒”模式）
const directOn = cfg.glmDirect?.enabled === true && cfg.glmDirect?.apiKey && !/[<>]/.test(String(cfg.glmDirect.apiKey));
const provName = { zhipu: '智谱', deepseek: 'DeepSeek', kimi: 'Kimi 开放平台', 'kimi-code': 'Kimi Code 订阅' }[cfg.glmDirect?.provider] ?? '自定义（OpenAI 兼容）';
if (directOn && cfg.glmDirect?.model && cfg.patrol?.enabled === true) {
  console.log(`  ✓ 直连已就绪：${provName} / ${cfg.glmDirect.model}——她开口走这条`);
} else if (directOn && cfg.glmDirect?.model && cfg.patrol?.enabled === false) {
  console.log('  ✓ 直连密钥已配；当前为只存档不唤醒（patrol.enabled=false），想让她开口改成 true');
} else {
  warn++;
  console.log('  ⚠ 鱼现在还开不了口：直连密钥/模型未填齐（已先设 patrol.enabled=false 只存档不唤醒；填好密钥后把 config.patrol.enabled 改为 true 即可开口）');
}

if (existsSync(join(PKG, 'napcat', 'unpacked', 'napcat.bat'))) console.log('  ✓ NapCat 在位：napcat/unpacked/napcat.bat');
else { warn++; console.log('  ⚠ 还没装 NapCat——先双击 napcat/装NapCat.cmd'); }

for (const [port, who] of [[3000, 'NapCat HTTP'], [3001, 'NapCat WS'], [3200, '适配器'], [3201, '控制台']]) {
  if (await portBusy(port)) { warn++; console.log(`  ⚠ 端口 ${port} 已被占用（${who} 需要它）——netstat -ano | findstr :${port} 查是谁`); }
}

console.log('\n—— 初始化完成。接下来：');
console.log(`   0. 控制台口令（进 http://127.0.0.1:3201 页面时输入，与 config.json 的 console.token 相同）：${cfg.console?.token ?? '(见 config.json)'}`);
if (!directOn) console.log('   0.5 还没配大脑：控制台配置页「直连密钥」填 APIKey → 预览 → 应用，再把 config.patrol.enabled 改为 true 重启适配器');
console.log('   1. 编辑 fishpond/persona.md 写人格卡（她的灵魂，慢慢写——这步没有捷径）');
console.log('   2. 双击 napcat/鱼上线.cmd：全家桶拉起，第一次弹登录窗用鱼的小号扫码');
console.log('   3. 浏览器开 http://127.0.0.1:3201（控制台：配置/审阅/学习任务/表情包都在这）');
console.log('   4. 在群里 @ 鱼的名字——她开口了就通了');
if (warn) { console.log(`\n（${warn} 项 ⚠ 不阻塞安装，但上线前最好处理掉——每条上面都写了怎么处理）`); }
