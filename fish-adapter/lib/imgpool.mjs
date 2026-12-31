// 图片复核池（2026-11-26 按需复核）：入站图下载成功时入池（per-peer、新挤旧、上限 2 张），
// 唤醒组装附件时若本批是图话题（消息文本含"图/photo/pic"）或被 @/喊名追问（must），把池内 TTL 内的旧图重新附带——
// 修复两类失明：①图与话被攒批窗切开（图先发、话后到的那批无图）②首轮消费后无法复核
// （群友纠错"再对一遍"时她看不到已随首批消失的图）。2026-12-31 补 must：图先发 20s 后@她问"这个角色"不含"图"字。
// 纯内存：重启即清（TTL 仅 5 分钟，可接受）；无消费标记——话题驱动，聊图就带、离题自停。
const pool = new Map(); // chatKey -> [{ rel, ts }]
const PER_PEER_MAX = 2;
const TTL_MS = 300_000;

export function recordImg(chatKey, rel, ts = Date.now()) {
  if (!chatKey || !rel) return;
  const arr = (pool.get(chatKey) ?? []).filter((x) => x.rel !== rel);
  arr.push({ rel, ts });
  while (arr.length > PER_PEER_MAX) arr.shift(); // 新挤旧：复核场景只关心最近的图
  pool.set(chatKey, arr);
}

/** 取该 peer TTL 内的图（顺带清过期）。返回相对路径数组。 */
export function pickImgs(chatKey, { ttlMs = TTL_MS } = {}) {
  const arr = (pool.get(chatKey) ?? []).filter((x) => Date.now() - x.ts <= ttlMs);
  pool.set(chatKey, arr);
  return arr.map((x) => x.rel);
}

/**
 * 图话题或追问判定 + 池图追加名单（纯逻辑，可单测）：
 * 本批命中图话题粗判（含"图/photo/pic"）或含 must（@她/喊她名追问——图与话隔窗拆开时追问句常不带"图"字）时，
 * 返回池内 TTL 内、未在 existingFilenames 里的图（filename 已含 msgid，天然跨批不重）。
 * 误触发无害（看得到但可无视）；非 must 且不含图字的普通闲聊仍不附（防无关指代把旧图拉回来串台）。
 */
export function poolExtrasFor(batch, chatKey, existingFilenames) {
  // must 补图只限群聊（2026-12-31 顾问审计 B3）：私聊 must 恒为 true（inbound 规则），若认 must 会让私聊
  // 发一张图后 5 分钟内每一轮都重附旧图、白耗 vision token；私聊图话同批或主人重发即可。群聊人多隔窗拆批才需补。
  const groupMust = String(chatKey ?? '').startsWith('g:') && (batch ?? []).some((m) => m?.must === true);
  const isImgTopic = groupMust || (batch ?? []).some((m) => /图|photo|pic/i.test(String(m.text ?? '')));
  if (!isImgTopic) return [];
  const known = new Set(existingFilenames ?? []);
  return pickImgs(chatKey)
    .map((rel) => rel.split('/').pop())
    .filter((f) => !known.has(f));
}

/**
 * 附件统一排序（2026-11-26 串台修复）：按文件名时间戳前缀**从新到旧**（稳定排序）。
 * 此前批内新图先、纯复核轮池图按入池序（旧前新后）——两种场景"第一张"语义相反，
 * 模型把新图的题答成旧图的角色（她自己承认"图序反了"）。统一后任何场景
 * "第一张 = 刚收到的"，与 prompt 指引的顺序约定配套。
 */
export function sortByNewest(attachments) {
  const tsOf = (a) => Number(String(a?.filename ?? '').split('-')[0]) || 0;
  return [...(attachments ?? [])].sort((a, b) => tsOf(b) - tsOf(a));
}
