// 直连供应商档案（2026-12-12）：唤醒链路直连时"这一家长什么样"——接口地址、思考参数怎么传、有哪些档位、
// 模型清单、收哪些图片格式。direct.mjs 按档案拼请求，控制台按档案渲染配置页并在落盘前实测；两边读同一份，
// 不各写一套。
// 范围：OpenAI 兼容的 chat/completions（Bearer 认证、SSE 流式）。协议不同的供应商不在此列，要另写客户端。
// 纪律：档案只写"文档上有依据"的事实，出处写在各条注释里；没查证的不要写成事实。价格只用来在界面上
// 提醒量级，以官网为准。每换一家、每加一个字段，先读那家的接口文档，再用控制台的实测验一遍。

// —— 搜索供应商档案（2026-12-19 晚，搜索与对话分家）——
// 搜索走哪家、用哪家的密钥，与对话供应商各自配置（config.search.provider / config.search.apiKey）。同一条纪律：
// 只写文档上有依据或实测过的事实，出处写在注释里。
// 两种协议形态：kind 'rest'（一次 POST 拿 JSON，buildBody 拼请求体、parse 取条目）与 'mcp'（JSON-RPC over HTTP，
// 响应是 SSE 流，buildArgs 拼工具参数、parseText 把工具返回的文本解成条目）。请求怎么发在 wake/search.mjs。
// 字段：id / label（控制台下拉与日志用）/ kind / keyFrom（这家的搜索用哪家的密钥——search.apiKey 留空时，对话供应商
// 在这个清单里才能回落到对话密钥）/ url（写死官方域名，不跟 glmDirect.baseUrl 走——那个可能是中转站，搜索请求与
// 密钥不必发往它）/ engines + engineDefault（空数组 = 没有引擎可选）/ priceNote（界面提醒量级）/ note（界面一句话）
// 编码套餐 MCP 的六个工具（2026-12-19 实测 tools/list）：count = 条数参数的上限（0 = 这个工具没有条数参数，
// 'steps' = 只认 10 的倍数）；summary = 认不认 content_size
const MCP_TOOLS = {
  webSearchStd: { label: '标准版', count: 50, summary: true },
  webSearchPro: { label: '高阶版', count: 50, summary: true },
  webSearchBaidu: { label: '百度', count: 50, summary: false },
  webSearchSogou: { label: '搜狗', count: 'steps', summary: false },
  webSearchQuark: { label: '夸克', count: 0, summary: true },
  webSearchGlobal: { label: '全球版', count: 10, summary: false },
};
export const SEARCH_PROVIDERS = {
  zhipu: {
    id: 'zhipu', label: '智谱·普通接口', kind: 'rest', keyFrom: ['zhipu'],
    url: 'https://open.bigmodel.cn/api/paas/v4/web_search',
    // 字段依据官方接口页「网络搜索」：search_engine / search_query / search_intent 必填，search_query 最大 70 字符，
    // count 1~50，content_size medium=摘要。响应 search_result 每项的 title / content / link / media / publish_date
    engines: ['search_std', 'search_pro', 'search_pro_sogou', 'search_pro_quark'], engineDefault: 'search_std',
    priceNote: '基础版 0.01 元/次、高阶版 0.03 元/次，搜狗 / 夸克 0.05 元/次（以官网为准）',
    note: '按次计费，要账户余额或搜索资源包——编码套餐的积分不覆盖这条通道',
    buildBody: ({ query, count, engine }) => ({ search_engine: engine, search_query: query, search_intent: false, count, content_size: 'medium' }),
    // 只取要用的四个字段；link / icon 在这一步就丢——模型看不到地址，回答里无从贴链接
    parse: (j) => (Array.isArray(j?.search_result) ? j.search_result : []).map((r) => ({ title: r?.title, summary: r?.content, site: r?.media, date: r?.publish_date })),
  },
  'zhipu-mcp': {
    id: 'zhipu-mcp', label: '智谱·编码套餐', kind: 'mcp', keyFrom: ['zhipu'],
    // 编码套餐自带的联网搜索（官方 Coding Plan 概览页：套餐包含联网搜索 MCP，每次扣 1.2 积分）。端点地址来自官方
    // 联网搜索文档页的 MCP 配置；下面这些是 2026-12-19 用真实密钥握手 + tools/list 实测到的，二手资料里的工具名
    // （webSearchPrime）是错的：
    //   鉴权    Authorization: Bearer <key>（放请求头，不进地址）；响应是 SSE 流；握手回会话头 Mcp-Session-Id
    //   工具    六个 = 六个引擎。参数 search_query（必填，建议 ≤70 字符）、count、search_recency_filter、
    //          search_domain_filter、content_size（medium 400~600 字 / high 2500 字），各工具认的不一样，见上面的 MCP_TOOLS
    //   报错    反常：缺鉴权回 HTTP 200 + {"code":1001,"msg":…,"success":false}；账户欠费回 HTTP 500 + 纯文本
    //   未实测  成功返回的结果格式（当时账户欠费，没看到过一次成功返回）。parseText 按二手资料写并做了宽容，
    //          解不出来就当失败，不把原文喂给模型
    url: 'https://open.bigmodel.cn/api/mcp-broker/proxy/web-search/mcp',
    engines: Object.keys(MCP_TOOLS), engineDefault: 'webSearchStd',
    priceNote: '编码套餐自带，每次扣 1.2 积分（以官网为准）',
    note: '走 MCP 协议。套餐额度只管这条通道，普通接口要另外有余额',
    tools: MCP_TOOLS,
    buildArgs: ({ query, count, engine }) => {
      const t = MCP_TOOLS[engine];
      const args = { search_query: query };
      if (t?.count === 'steps') args.count = 10; // 搜狗的条数只认 10 的倍数：固定要 10 条，取几条由这边裁
      else if (t?.count) args.count = Math.min(count, t.count);
      if (t?.summary) args.content_size = 'medium';
      return args;
    },
    // 工具返回的文本 → 条目数组；解不出结构化结果返回 null（调用方按失败处理）。只取要用的四个字段，
    // link / url / icon / refer 这些在这一步就丢
    parseText: (text) => {
      let j;
      try { j = JSON.parse(String(text ?? '')); } catch { return null; }
      const list = Array.isArray(j) ? j : [j?.results, j?.search_result, j?.data].find(Array.isArray);
      if (!Array.isArray(list)) return null;
      return list.map((r) => ({
        title: r?.title ?? r?.name,
        summary: r?.content ?? r?.summary ?? r?.snippet,
        site: r?.media ?? r?.siteName ?? r?.site_name,
        date: r?.publish_date ?? r?.datePublished ?? r?.date,
      }));
    },
  },
  deepseek: {
    id: 'deepseek', label: 'DeepSeek', kind: 'rest', keyFrom: ['deepseek'],
    // 依据官方「Search API」参考页：query（必填）、count（1~50，默认 10）、need_content（默认 false = 不返回网页正文）。
    // 没有引擎可选。响应 results 每项的 title / url / snippet（短摘要）/ summary（长摘要）/ site_name / date。
    // 不用对话里内置的 deepseek_web_search：那个由服务端执行，查了什么、搜了几次这边看不到，也不能与自定义函数工具同时声明
    url: 'https://api.deepseek.com/v1/tools/search',
    engines: [], engineDefault: null,
    priceNote: '每千次成功请求 5 元，失败或无结果不计费（以官网为准）',
    note: '要用 DeepSeek 账户的余额；对话走别家时得单独填一把 DeepSeek 密钥',
    buildBody: ({ query, count }) => ({ query, count, need_content: false }),
    parse: (j) => (Array.isArray(j?.results) ? j.results : []).map((r) => ({ title: r?.title, summary: r?.summary || r?.snippet, site: r?.site_name, date: r?.date })),
  },
  kimi: {
    id: 'kimi', label: 'Kimi·开放平台', kind: 'rest', keyFrom: ['kimi'],
    // 依据官方「联网搜索 Basic」接口页（2026-12-24 核对 https://platform.kimi.com/docs/api/tools-search）：
    // POST /v1/tools/search：text_query（必填）、limit（1~20）、timeout_seconds（1~60）。响应 search_results[]，
    // 每项 title / snippet（摘要）/ site_name / date / url（链接在这一步丢掉）。不传 include_content（默认不返回网页正文）。
    // 计费：HTTP 200 且 search_results 非空才计一次，失败或无结果不计费（官方定价页说明）。
    // 这是「开放平台按量」的接口：要开放平台的密钥与余额。Kimi Code 订阅套餐没有这个接口（订阅套餐的联网搜索只内置于它自家的 CLI）——
    // 所以 keyFrom 只认直连档案的 kimi（开放平台），对话用 kimi-code（订阅）时不把订阅密钥发到这里（测试 S15 锁着）。
    // Pro 版（/v1/tools/search_pro）地址不同、多正文片段 chunks，本档案只接 Basic——摘要够用，也避免正文混进来
    url: 'https://api.moonshot.cn/v1/tools/search',
    engines: [], engineDefault: null, // 接口本身没有引擎参数；Basic 固定走这一个地址
    priceNote: '按次计费：HTTP 200 且搜到结果才计一次，失败或无结果不计费（单价以官网「联网搜索定价」页为准）',
    note: '走开放平台密钥与余额，订阅套餐不含这条。对话用 Kimi 订阅时，这里要另填一把开放平台的密钥',
    buildBody: ({ query, count }) => ({ text_query: query, limit: Math.min(20, Math.max(1, count)), timeout_seconds: 8 }), // 客户端 10 秒超时，服务端 8 秒先回
    parse: (j) => (Array.isArray(j?.search_results) ? j.search_results : []).map((r) => ({ title: r?.title, summary: r?.snippet, site: r?.site_name, date: r?.date })),
  },
};

export const DIRECT_PROVIDERS = {
  zhipu: {
    id: 'zhipu', label: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    // GLM-5.3 系列的写法（官方接口页）：思考始终开启；reasoning_effort 只认 low / high / max，别的值拒绝
    thinking: { type: 'enabled' }, effortParam: 'reasoning_effort', efforts: ['low', 'high', 'max'], effortDefault: 'low',
    imageMimes: ['image/jpeg', 'image/png'], // 官方接口页列出的格式；gif / webp 不内联
    dearNote: '输入价约为 Flash 档的 10 倍',
    // 按量刊例价（元/百万 token，输入 / 输出）：GLM-5.3-Flash 0.8 / 2.8（缓存命中 0.23）；GLM-5.3 与 GLM-5.4 约 8 / 28
    models: [
      { id: 'GLM-5.3-Flash', tier: 'Flash 档', note: '最便宜：输入约 0.8 元/百万 token；官方说明可原生看图', efforts: ['low', 'high', 'max'] },
      { id: 'GLM-5.3', tier: '标准档', note: '输入约 8 元/百万 token，是 Flash 档的 10 倍', efforts: ['low', 'high', 'max'] },
      // 5.4 的档位按 5.3 同系列推定，没单独查证——选了不支持的档位会被保存前的实测拦下
      { id: 'GLM-5.4', tier: '标准档', note: '最新旗舰，价同 GLM-5.3：输入约 8 元/百万 token，是 Flash 档的 10 倍', efforts: ['low', 'high', 'max'] },
    ],
    // search.provider 没填（= 跟随对话供应商）时，这家的搜索用这个档案
    search: SEARCH_PROVIDERS.zhipu,
  },
  deepseek: {
    id: 'deepseek', label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    // 与智谱同形的写法（官方"思考模式"与接口页）：thinking.type = enabled / disabled；reasoning_effort 取
    // low / high / max（minimal→low、medium / xhigh→high）。注意它默认开思考、默认档位 high——显式传档位才有意义
    thinking: { type: 'enabled' }, effortParam: 'reasoning_effort', efforts: ['low', 'high', 'max'], effortDefault: 'low',
    // 流式时带用量（官方接口页：须与 stream:true 一起用）。智谱那边的参数名不同，所以按档案带，不写死在客户端里
    streamOptions: { include_usage: true },
    imageMimes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], // 官方接口页列出的格式；只有 deepseek-flash 收图
    dearNote: '价格高于 Flash 档（以官网为准）',
    // 官方"列出模型"接口的示例响应：两个模型，档位都是 low / high / max；flash 支持图片输入，v4-pro 仅文本
    models: [
      { id: 'deepseek-flash', tier: 'Flash 档', note: '官方说明支持看图；这家默认档位是 high，这里显式用你选的档位', efforts: ['low', 'high', 'max'] },
      { id: 'deepseek-v4-pro', tier: '旗舰', note: '仅文本，不看图', efforts: ['low', 'high', 'max'] },
    ],
    search: SEARCH_PROVIDERS.deepseek, // search.provider 没填（= 跟随对话供应商）时，这家的搜索用这个档案
  },
  kimi: {
    id: 'kimi', label: 'Kimi（开放平台·按量）',
    baseUrl: 'https://api.moonshot.cn/v1',
    // 依据官方接口页与「模型参数参考」（2026-12-24 核对 https://platform.kimi.com/docs/api/models-overview）：
    // K3 系列 thinking 参数不支持（传了报错）；reasoning_effort 认 low / high / max（k3.2-flash 另有 medium / xhigh），默认 max——
    // 官方快速开始页建议日常显式用 low；temperature / top_p 固定不可显式传（我们本来就不传）。流式用量须带 stream_options.include_usage
    thinking: null, effortParam: 'reasoning_effort', efforts: ['low', 'high', 'max'], effortDefault: 'low',
    streamOptions: { include_usage: true },
    imageMimes: ['image/jpeg', 'image/png'], // 官方接口页 image_url 支持 base64 图片；webp / gif 不内联
    dearNote: 'K3 系列按量单价高于 Flash 档（以官网价格页为准）',
    // kimi-k3.2-flash 在开放平台尚未上线（官方定价页与快速开始页原文「暂未上线 API 开放平台」），所以不列进下拉——列了实测必失败。
    // 开放平台 K3 档位都是 low / high / max
    models: [
      { id: 'kimi-k3.1-pro', tier: '旗舰', note: '开放平台主力模型，支持看图与 JSON 输出；档位 low / high / max（这里默认 low 更快省，官方默认 max）', efforts: ['low', 'high', 'max'] },
      { id: 'kimi-k3', tier: '标准档', note: 'K3 初代旗舰，支持看图；档位 low / high / max', efforts: ['low', 'high', 'max'] },
    ],
    search: SEARCH_PROVIDERS.kimi, // 对话在开放平台、搜索跟随 = 同一家密钥（keyFrom 含 'kimi'）
  },
  'kimi-code': {
    id: 'kimi-code', label: 'Kimi Code（订阅套餐）',
    baseUrl: 'https://api.kimi.com/coding/v1',
    // 依据官方 Kimi Code 文档（2026-12-24 核对 https://www.kimi.com/code/docs/ 与 …/kimi-code/models.html）：
    // OpenAI 兼容 chat/completions；思考强度用顶层 reasoning_effort（low / high / max，官方默认 high、不能关闭思考），
    // 不用 thinking 参数（关思考的请求会被拒）。模型名不带 kimi- 前缀（k3.2-flash 等），与开放平台的模型名不通用。
    // 订阅密钥在 kimi.com/code/console 领取，与开放平台的密钥不通用。切到这里聊天用的是订阅额度，按量计费不适用。
    // effortDefault 给 low（闲聊快、省套餐额度；想要更深思考在页面上选 high）
    thinking: null, effortParam: 'reasoning_effort', efforts: ['low', 'high', 'max'], effortDefault: 'low',
    streamOptions: { include_usage: true },
    imageMimes: ['image/jpeg', 'image/png'],
    // 不列 k3 / k3-256k（官方标注即将下线）与 kimi-for-coding 系（档位规则不同：kimi-for-coding-highspeed 不能调档位）。
    // 会员门槛写在 note 里：买错模型会被服务端拒，页面预览实测会拦下
    models: [
      { id: 'k3.2-flash', tier: 'Flash 档', note: '日常首选：原生看图，low / high / max；新套餐 Plus / 老套餐 Andante 及以上可用；这里默认 low 快省，官方默认 high', efforts: ['low', 'high', 'max'] },
      { id: 'k3.1-pro', tier: '旗舰', note: '更难的任务再切过来；Plus / Moderato 及以上可用（1M 上下文门槛看套餐）；仅思考模式，不能关闭', efforts: ['low', 'high', 'max'] },
      { id: 'k3.1-pro-highspeed', tier: '旗舰', note: 'K3.1 Pro 高速版（快约 2~3 倍、额度消耗约 2 倍）；Pro / Allegretto 及以上可用', efforts: ['low', 'high', 'max'] },
    ],
    // 故意不给 search：Kimi Code 订阅套餐没有对外开放的搜索接口（它的联网搜索只内置于自家 CLI），跟随对话时控制台
    // 会如实显示「Kimi Code，没有搜索接口」并让你另选一家（Kimi 开放平台 / DeepSeek / 智谱）
  },
  custom: {
    id: 'custom', label: '自定义（OpenAI 兼容）',
    // 什么都不知道的端点：只发 OpenAI 标准里最稳的部分（model / stream / messages）。思考开关与档位各家写法
    // 不同，传错有的直接拒绝——所以不传，跟随服务端默认。模型名手填；能不能"拉取模型列表"取决于对方
    baseUrl: '',
    thinking: null, effortParam: null, efforts: [], effortDefault: '',
    imageMimes: ['image/jpeg', 'image/png'],
    models: [],
    // 没有 search：跟随对话供应商时这家没有搜索接口（要搜索得显式选一家）
  },
};

// 这份配置对应哪个档案。没写 provider = 智谱（老配置的缺省）；写了不认识的按自定义处理——不猜是哪一家
export function directProviderOf(cfg) {
  const id = String(cfg?.glmDirect?.provider ?? 'zhipu');
  return DIRECT_PROVIDERS[id] ?? DIRECT_PROVIDERS.custom;
}

// 实际生效的接口地址：配置里写了就用配置的（保留"手改地址就能换端点"，比如走中转）；没写才用档案里的默认地址。
// 页面上切换供应商时由控制台把地址一起写成新档案的默认（console/server.mjs），所以不存在地址残留成上一家的；
// 手改配置换了 provider 记得连地址一起看一眼——适配器启动时地址与档案默认不一致会记一条告警
export function directBaseUrlOf(cfg, P = directProviderOf(cfg)) {
  const own = String(cfg?.glmDirect?.baseUrl ?? '').trim().replace(/\/+$/, '');
  return own || P.baseUrl;
}

// search.provider 的全部合法取值：'chat'（没填 = 跟随对话供应商）加上各搜索档案
export const SEARCH_PROVIDER_IDS = ['chat', ...Object.keys(SEARCH_PROVIDERS)];
export const SEARCH_FOLLOW = 'chat';

// 这份配置的搜索走哪家、用哪把密钥。适配器启动段与控制台保存前共用——两边判得不一样的话，页面放行的配置适配器会拒。
// 返回 { id, SP, keySource }：id = 'chat' 或档案 id；SP = 搜索档案（没有搜索接口时为 undefined）；
// keySource = 'search'（config.search.apiKey）| 'chat'（回落到对话密钥：这家搜索与对话是同一家）| 'none'（不同家又没填）。
// provider 写了不认识的值 → { bad }：不猜是哪一家，适配器拒绝启动
export function resolveSearchProvider(cfg) {
  const raw = String(cfg?.search?.provider ?? '').trim();
  const id = raw || SEARCH_FOLLOW;
  if (!SEARCH_PROVIDER_IDS.includes(id)) return { bad: `config.search.provider 取值非法（只认 ${SEARCH_PROVIDER_IDS.join(' / ')}）：${[...id].slice(0, 40).join('')}` };
  const chatP = directProviderOf(cfg);
  const SP = id === SEARCH_FOLLOW ? chatP.search : SEARCH_PROVIDERS[id];
  const own = String(cfg?.search?.apiKey ?? '').trim();
  const keySource = own ? 'search' : SP?.keyFrom?.includes(chatP.id) ? 'chat' : 'none';
  return { id, SP, keySource };
}
