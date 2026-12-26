// 入站留档与存档滚动清理。本文件原名"文件桥"：曾经是 .inbox/.outbox ⇄ ZCode 会话的信箱通道——
// ZCode 定时会话照 .inbox\.index.json 列出的待处理文件读消息、把回复写进 .outbox，适配器逐秒轮询发件箱发出去。
// 那条链路的两端如今都不在了：信箱任务 2026-11-20 退役，发件箱轮询自那天起停用；信箱回滚路径
//（发件箱轮询 + 待处理索引 + 溢出丢弃留痕）于 2026-12-26 移除，要翻旧实现看 git 历史。
// 现在只剩两件事，都是 patrol 秒回链路的配套设施：
//   ① inbox 留档：QQ 消息 → 适配器入站链路 → 写 fishpond\.inbox\<ts>-<msgid>.json
//      （只存档，没有任何消费者；排障与失败复盘用，7 天滚动清理）
//   ② 存档滚动清理：inbox 留档与表情回收站按文件名里的 ts 超龄即删
// 文件名与函数名沿用"bridge"：cfg.bridge.fishpondDir 这个配置键还在用，改名牵动面大、不值得
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './util.mjs';

// 包根推导：lib/ → fish-adapter/ → 包根（发布包与本机同构：fish-adapter 与 fishpond 同级）
const PKG_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function bridgeDirs(cfg) {
  const base = cfg.bridge?.fishpondDir ?? join(PKG_ROOT, 'fishpond');
  return { inbox: join(base, '.inbox'), base };
}

export function ensureBridgeDirs(cfg) {
  const dirs = bridgeDirs(cfg);
  mkdirSync(dirs.inbox, { recursive: true });
  return dirs;
}

// 入站留档：把组装好的报文写进 inbox（文件名带 ts + messageId 保证唯一/可去重）。
// patrol 开着与关着都只留档——文件没有任何消费者，留着做排障与失败复盘
export function writeInboxFile(cfg, payload) {
  const { inbox } = ensureBridgeDirs(cfg);
  const ts = Date.now();
  const name = `${ts}-${payload.messageId ?? 'noid'}.json`;
  writeFileSync(join(inbox, name), JSON.stringify(payload, null, 1), 'utf8');
  log('bridge', `inbound → ${name} (${payload.chatType} ${payload.chatId ?? payload.userId}${payload.must ? ' must' : ''} archive)`);
  return name;
}

// —— S4·存档滚动清理（通用）：目录内 <ts>-xxx 命名文件的 ts 超过 maxAgeMs 即删 ——
// 只写适配器日志。怪名/子目录跳过（保守）
export function sweepTsFiles(dir, maxAgeMs, label) {
  let removed = 0;
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const ts = Number(f.name.split('-')[0]);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (ts < cutoff) { try { unlinkSync(join(dir, f.name)); removed++; } catch { /* 已消失 */ } }
    }
  } catch (e) { log('bridge', `${label} sweep error: ${e.message}`); }
  if (removed) log('bridge', `${label}滚动清理：删除 ${removed} 个超龄存底（>${Math.round(maxAgeMs / 86_400_000)} 天）`);
  return removed;
}

// inbox 留档（排障档，消息本身已被秒回链路消费）：7 天滚动
export function sweepInboxArchive(cfg, maxAgeMs = 7 * 24 * 3600_000) {
  return sweepTsFiles(join(bridgeDirs(cfg).base, '.inbox'), maxAgeMs, 'inbox 留档');
}

// 表情回收站（emojis/.trash，文件名 <ts>-<原名>）：7 天反悔窗口，过期自动清释放空间
export function sweepEmojiTrash(cfg, maxAgeMs = 7 * 24 * 3600_000) {
  return sweepTsFiles(join(bridgeDirs(cfg).base, 'emojis', '.trash'), maxAgeMs, '表情回收站');
}
