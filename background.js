// ===== 共享模块 =====
if (typeof importScripts === 'function') {
  if (!globalThis.DOUYIN_HOT_DEFAULT_CONFIG) importScripts('config.js');
  if (!globalThis.reportToDashboard) importScripts('dashboard.js');
}

const FEISHU_API = 'https://open.feishu.cn/open-apis';
let _collecting = false;

// ===== 工具函数 =====

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getConfig() {
  const { hotConfig } = await chrome.storage.local.get('hotConfig');
  const cfg = normalizeDouyinHotConfig(hotConfig || {});
  if (!cfg.localDashboard.enabled) {
    await chrome.storage.local.remove('_remoteAppSecret');
  } else if (!cfg.appSecret) {
    const remoteSecret = await fetchDashboardAppSecret(cfg);
    if (remoteSecret) cfg.appSecret = remoteSecret;
  }
  return cfg;
}

async function setStatus(status) {
  await chrome.storage.local.set({
    hotStatus: { ...status, updatedAt: new Date().toISOString() },
  });
}

function progress(mode, current = 0, total = 0, collected = null) {
  const data = { mode, current, total };
  if (collected != null) data.collected = collected;
  return data;
}

function validateConfig(config) {
  return validateDouyinHotConfig(config || {});
}

async function testFeishuConnection(config) {
  const cfg = normalizeDouyinHotConfig(config || await getConfig());
  const health = validateConfig(cfg);
  if (health.issues.length) throw new Error(health.issues.join('；'));
  if (!cfg.appSecret) throw new Error('缺少飞书 App Secret，且当前未从本地管理台取得凭证');
  _cachedTableFieldMap = null;
  const fields = await getTableFields(cfg);
  if (!fields || fields.size === 0) throw new Error('已连接飞书，但没有读取到表格字段，请检查 Table ID');
  return { fieldCount: fields.size };
}

// ===== 飞书鉴权 =====

let _tokenCache = null;
let _tokenExpiry = 0;

async function getFeishuToken(config) {
  if (_tokenCache && Date.now() < _tokenExpiry) return _tokenCache;
  const resp = await fetch(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
  });
  const data = await resp.json();
  if (data.code !== 0) throw new Error(`飞书鉴权失败: ${data.msg}`);
  _tokenCache = data.tenant_access_token;
  _tokenExpiry = Date.now() + (data.expire - 300) * 1000;
  return _tokenCache;
}

async function feishuRequest(method, path, body, config) {
  const token = await getFeishuToken(config);
  const headers = { Authorization: `Bearer ${token}` };
  if (body != null) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`${FEISHU_API}${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  // 先读文本，再解析 JSON，确保出错时能显示响应内容
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    // 飞书返回了非 JSON 内容（常见原因：Base Token / Table ID 填错导致 404，或网络异常）
    throw new Error(`飞书 API 返回了非 JSON 响应（HTTP ${resp.status}），请检查 Base Token 和 Table ID 是否正确。响应内容：${text.slice(0, 300)}`);
  }
  if (data.code !== 0) throw new Error(`飞书 API 错误 ${data.code}: ${data.msg} [${method} ${path}]`);
  return data.data;
}

// ===== 飞书多维表格操作 =====

async function listFeishuRecords(config) {
  const records = [];
  let pageToken = '';
  do {
    const qs = `page_size=500${pageToken ? `&page_token=${pageToken}` : ''}`;
    const data = await feishuRequest(
      'GET',
      `/bitable/v1/apps/${config.baseToken}/tables/${config.tableId}/records?${qs}`,
      null,
      config,
    );
    records.push(...(data.items || []));
    pageToken = data.has_more ? data.page_token : '';
  } while (pageToken);
  return records;
}

async function batchCreateRecords(rows, config) {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await feishuRequest(
      'POST',
      `/bitable/v1/apps/${config.baseToken}/tables/${config.tableId}/records/batch_create`,
      { records: chunk.map(fields => ({ fields })) },
      config,
    );
  }
}

async function batchUpdateRecords(updates, config) {
  if (updates.length === 0) return;
  for (let i = 0; i < updates.length; i += 500) {
    const chunk = updates.slice(i, i + 500);
    await feishuRequest(
      'POST',
      `/bitable/v1/apps/${config.baseToken}/tables/${config.tableId}/records/batch_update`,
      { records: chunk.map(({ recordId, fields }) => ({ record_id: recordId, fields })) },
      config,
    );
  }
}

// ===== Tab 操作 =====

// 等待 tab 加载完成
// 先注册 listener，再做即时状态检查，彻底消除竞态：
//   - 快速页面（about:blank、缓存命中）：即时检查触发 resolve
//   - 慢速页面：listener 捕获 complete 事件
async function waitTabLoad(tabId, timeoutMs = 12000) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (!done) { done = true; chrome.tabs.onUpdated.removeListener(onUpdated); resolve(); }
    };
    const timer = setTimeout(finish, timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        finish();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);

    // 即时检查：about:blank 等快速页面在 addListener 之前就已 complete
    chrome.tabs.get(tabId)
      .then(tab => { if (tab.status === 'complete') { clearTimeout(timer); finish(); } })
      .catch(() => { clearTimeout(timer); finish(); }); // tab 已关闭
  });
}

async function navigateTab(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  // 等导航状态从 complete→loading 切换，防止即时检查拿到旧页面的 complete 状态
  // about:blank 约 50ms 即完成，200ms 后 get 到的已是最终状态
  await sleep(200);
  await waitTabLoad(tabId);
}

// MV3 service worker 在无活动 5 分钟后会被浏览器静默终止
// 在长循环中定期调用，用 storage 操作维持活跃状态
async function keepAlive() {
  await chrome.storage.local.get('hotStatus');
}

// ISOLATED world（默认），用于 DOM 操作
async function exec(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return results[0]?.result;
}

// MAIN world，用于读写页面全局变量（如 window.__DOUYIN_HOT_CAPTURED__）
async function execMain(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func,
    args,
  });
  return results[0]?.result;
}

// ===== 数据处理工具函数 =====

function numberValue(raw) {
  if (typeof raw === 'number') return raw;
  if (!raw) return 0;
  const text = String(raw).replace(/,/g, '');
  const wan = text.match(/([\d.]+)\s*万/);
  if (wan) return Math.round(Number(wan[1]) * 10000);
  const yi = text.match(/([\d.]+)\s*亿/);
  if (yi) return Math.round(Number(yi[1]) * 100000000);
  const m = text.match(/[\d.]+/);
  return m ? Number(m[0]) : 0;
}

function extractTags(title) {
  return [...new Set(String(title || '').match(/#[^#@\s]+/g) || [])].slice(0, 8);
}

function videoType(title) {
  const text = String(title || '');
  if (/关注|主页|博主|涨粉|粉丝群|陪伴|打卡/.test(text)) return '涨粉型视频';
  if (/资料|网课|救命|保命|规划|攻略|方法|技巧|真题|预测|核心词|模板|速通|上岸|必过|领取|清单/.test(text)) return '线索型视频';
  return '高播放视频';
}

// 关键词模式：基于抖音指数值
function hotLevelByIndex(index) {
  if (index >= 100000) return '爆款（100W+）';
  if (index >= 50000) return '中热（50W-100W）';
  if (index >= 10000) return '小爆（10W-50W）';
  return '正常（1w+）';
}

// 对标账号模式：基于点赞数（没有指数值）
function hotLevelByLikes(likes) {
  if (likes >= 100000) return '爆款（10W+赞）';
  if (likes >= 50000) return '高热（5W-10W赞）';
  if (likes >= 10000) return '中热（1W-5W赞）';
  return '普通（<1W赞）';
}

function isFreshEnough(createTime, maxAgeDays) {
  if (!maxAgeDays || maxAgeDays <= 0) return true;
  if (!createTime) return true;
  // 用正则替换所有空格为 T，再补 +08:00 强制北京时区解析
  const ts = Date.parse(String(createTime).replace(/\s+/g, 'T') + '+08:00');
  if (!Number.isFinite(ts)) return true;
  return (Date.now() - ts) / 86400000 <= maxAgeDays;
}

function scoreIndexItem(item) {
  let score = item.index || 0;
  if (item.isLowFansButHot) score += 12000;
  if (item.isHighLikeRate) score += 8000;
  if (item.isHighPlayOverRate) score += 6000;
  if (item.isHighFansRiseRate) score += 6000;
  const title = String(item.title || '');
  if (/备考|攻略|方法|技巧|资料|速通|上岸|必过|单词|阅读|听力|翻译|作文|真题|预测|模板|计划/.test(title)) {
    score += 18000;
  }
  if (isFreshEnough(item.createTime, 7)) score += 10000;
  else if (isFreshEnough(item.createTime, 14)) score += 3000;
  return score;
}

function badges(item) {
  return [
    item.isLowFansButHot ? '低粉爆款' : '',
    item.isHighLikeRate ? '高点赞率' : '',
    item.isHighPlayOverRate ? '高完播率' : '',
    item.isHighFansRiseRate ? '高涨粉率' : '',
  ].filter(Boolean);
}

// ===== 时间处理 =====

function parseDouyinTime(value) {
  const text = String(value || '').trim().replace(/\//g, '-');
  if (!text) return null;
  const m = text.match(/^(20\d{2})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}))?/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime();
}

// ===== 关键词模式：API 数据规格化 =====

function normalizeIndexItem(raw, keyword) {
  const title = String(raw.title || '').trim();
  const index = numberValue(raw.index);
  const likes = numberValue(raw.likes);
  const url = raw.url || (raw.itemId ? `https://www.douyin.com/video/${raw.itemId}` : '');
  const marks = badges(raw);
  return {
    source: 'keyword',
    keyword,
    itemId: String(raw.itemId || ''),
    url,
    title,
    nickname: String(raw.nickname || '').trim(),
    createTime: String(raw.createTime || '').trim(),
    likes,
    fans: numberValue(raw.fans),
    index,
    duration: raw.duration || null,
    tags: extractTags(title),
    badges: marks,
    hotLevel: hotLevelByIndex(index),
    videoType: videoType(title),
    score: scoreIndexItem({ ...raw, index, title }),
    // 详情页补充（初始为 null，enrichDetail 后填入）
    comments: null,
    collects: null,
    shares: null,
    publishMs: parseDouyinTime(raw.createTime),
  };
}

function buildKeywordCopy(item) {
  const tags = item.tags.length ? item.tags.join(' ') : `#${item.keyword}`;
  const marks = item.badges.length ? item.badges.join('、') : '指数榜单命中';
  return [
    `抖音指数搜索「${item.keyword}」采集。`,
    `指数：${item.index}；点赞：${item.likes}；评论：${item.comments ?? '—'}；收藏：${item.collects ?? '—'}；分享：${item.shares ?? '—'}；粉丝：${item.fans}；标签：${marks}。`,
    `标题：${item.title}`,
  ].join('');
}

// ===== 对标账号模式：DOM 提取函数 =====

// 关闭登录弹窗
function dismissPopupFn() {
  const sels = [
    '[data-e2e="close-login-dialog"]',
    '.login-guide-dialog .semi-icon-close',
    '.semi-modal-close',
    '.login-panel .icon-close',
    'button[aria-label="关闭"]',
    '[class*="closeBtn"]',
    '[class*="close-btn"]',
    '[class*="CloseBtn"]',
    '[class*="modal"] [class*="close"]',
    '[class*="dialog"] [class*="close"]',
  ];
  for (const sel of sels) {
    const btn = document.querySelector(sel);
    if (btn) { btn.click(); return 'clicked:' + sel; }
  }
  return 'not-found';
}

// 从账号主页提取视频列表
function extractAccountVideosFn(limit) {
  const gridSels = [
    '[class*="video-list"]', '[class*="videoList"]',
    '[class*="works-list"]', '[class*="worksList"]',
    '[class*="tab-content"] ul', 'ul[class*="video"]', 'ul[class*="work"]',
  ];
  let container = null;
  for (const sel of gridSels) {
    const el = document.querySelector(sel);
    if (el && el.querySelectorAll('a[href*="/video/"]').length > 0) { container = el; break; }
  }
  const root = container || document.body;
  const anchors = Array.from(root.querySelectorAll('a[href*="/video/"], a[href*="/note/"]'));
  const videos = [];
  const seen = new Set();
  for (const a of anchors) {
    const m = (a.href || '').match(/\/(video|note)\/(\d+)/);
    if (!m || seen.has(m[2])) continue;
    const card = a.closest('li, div, section, article') || a;
    const img = card.querySelector('img');
    const title = String(
      a.getAttribute('aria-label') || a.title || img?.alt || card.innerText || ''
    ).replace(/\s+/g, ' ').trim().slice(0, 200);
    seen.add(m[2]);
    videos.push({ aweme_id: m[2], type: m[1], title });
    if (videos.length >= limit) break;
  }
  const captcha = /验证码|安全验证|滑块|captcha/i.test(document.title + document.body.innerText.slice(0, 500));
  return { videos, captcha, count: videos.length };
}

// 从主站搜索结果提取视频列表，并尽量保留卡片中的作者昵称作为详情页兜底。
function extractSearchVideosFn(limit) {
  function clean(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
  function validNickname(v) {
    const t = clean(v).replace(/^作者[：:]\s*/, '');
    return t &&
      t.length < 50 &&
      !t.startsWith('#') &&
      !t.includes('#') &&
      !/^@?(DOU\+|抖音小助手|抖音作者助手|抖音创作灵感|抖音热点|抖加)/i.test(t) &&
      !/^(点赞|评论|收藏|分享|关注|已关注|发布时间|抖音号|搜索)$/.test(t);
  }
  function firstValid(values) {
    for (const value of values) {
      for (const line of String(value || '').split(/\r?\n/)) {
        if (validNickname(line)) return clean(line).replace(/^作者[：:]\s*/, '');
      }
    }
    return '';
  }

  const anchors = Array.from(document.querySelectorAll('a[href*="/video/"], a[href*="/note/"]'));
  const videos = [];
  const seen = new Set();
  for (const a of anchors) {
    const m = (a.href || '').match(/\/(video|note)\/(\d+)/);
    if (!m || seen.has(m[2])) continue;

    const card = a.closest('li, article, section, [data-e2e*="search"], div') || a;
    const img = card.querySelector('img');
    const title = clean(
      a.getAttribute('aria-label') || a.title || img?.alt || card.innerText || ''
    ).slice(0, 200);

    let nickname = '';
    const authorLink = card.querySelector('a[href*="/user/"]');
    if (authorLink) {
      const candidates = [
        authorLink.getAttribute('aria-label'),
        authorLink.getAttribute('title'),
        authorLink.querySelector('[data-e2e="user-info-name"]')?.innerText,
        authorLink.querySelector('[class*="name"], [class*="Name"], h2, strong')?.innerText,
        authorLink.innerText,
      ];
      nickname = firstValid(candidates);
    }

    seen.add(m[2]);
    videos.push({ aweme_id: m[2], type: m[1], title, nickname });
    if (videos.length >= limit) break;
  }
  const captcha = /验证码|安全验证|滑块|captcha/i.test(document.title + document.body.innerText.slice(0, 500));
  return { videos, captcha, count: videos.length };
}

// 详情页作者昵称提取。结构化作品数据优先，DOM 只接受明确作者区域。
function extractAuthorNicknameFn(awemeId, pageTitle) {
  function clean(v) {
    return String(v || '')
      .replace(/\u200b/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^作者[：:]\s*/, '');
  }

  const INVALID_EXACT = new Set([
    '我的', '关注', '已关注', '精选', '推荐', '直播', '放映厅', '短剧', '小游戏',
    '朋友', 'AI搜索', 'AI 搜索', '搜索', '点赞', '评论', '收藏', '分享',
    '发布时间', '展开', '举报', '抖音号',
  ]);
  const titleText = clean(pageTitle);
  const titleMentions = new Set(
    (titleText.match(/@[^@#\s，。；、]+/g) || []).map(clean)
  );

  function isValid(v) {
    const t = clean(v);
    if (!t || t.length >= 50 || INVALID_EXACT.has(t)) return false;
    if (t.startsWith('#') || t.includes('#')) return false;
    if (titleMentions.has(t) || titleMentions.has(`@${t.replace(/^@/, '')}`)) return false;
    if (/^@?(DOU\+|抖音小助手|抖音作者助手|抖音创作灵感|抖音热点|抖加)/i.test(t)) return false;
    if (/^(发布时间|点赞|评论|收藏|分享|抖音号)[：:]/.test(t)) return false;
    if (/^\d+(?:\.\d+)?(?:万|亿)?$/.test(t)) return false;
    return true;
  }

  function firstValid(values) {
    for (const value of values) {
      const lines = String(value || '').split(/\r?\n/);
      for (const line of lines) {
        const candidate = clean(line);
        if (isValid(candidate)) return candidate;
      }
    }
    return '';
  }

  // 从页面内嵌 JSON 找当前作品的 author.nickname，避免依赖易变的 CSS 类名。
  function findAuthorInData(root) {
    const seen = new Set();
    const stack = [root];
    let fallback = '';
    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);

      const id = String(value.aweme_id || value.awemeId || value.itemId || value.id || '');
      const author = value.author || value.authorInfo || value.user;
      const nickname = clean(author?.nickname || author?.name || '');
      if (nickname && isValid(nickname)) {
        if (id === String(awemeId)) return nickname;
        if (!fallback && (value.desc || value.title || value.video)) fallback = nickname;
      }
      for (const child of Object.values(value)) {
        if (child && typeof child === 'object') stack.push(child);
      }
    }
    return fallback;
  }

  for (const script of document.querySelectorAll('script')) {
    const raw = script.textContent?.trim();
    if (!raw || raw.length < 20 || raw.length > 8_000_000) continue;
    const candidates = [raw];
    if (script.id === 'RENDER_DATA') {
      try { candidates.unshift(decodeURIComponent(raw)); } catch (_) {}
    }
    for (const candidate of candidates) {
      if (!candidate.includes('nickname') && !candidate.includes('author')) continue;
      try {
        const nickname = findAuthorInData(JSON.parse(candidate));
        if (nickname) return nickname;
      } catch (_) {}
    }
  }

  const authorContainers = [
    '[data-e2e="video-author"]',
    '[data-e2e="video-author-info"]',
    '[data-e2e="author-info"]',
    '[class*="authorInfo"]',
    '[class*="AuthorInfo"]',
    '[class*="author-info"]',
  ];

  // 只检查明确作者容器中的主页链接。描述区的 @提及不再参与候选。
  for (const containerSel of authorContainers) {
    const container = document.querySelector(containerSel);
    if (!container) continue;
    const links = Array.from(container.querySelectorAll('a[href*="/user/"]'));
    for (const link of links) {
      let pathname = '';
      try { pathname = new URL(link.href, location.href).pathname; } catch (_) {}
      const match = pathname.match(/^\/user\/([^/?#]+)\/?$/);
      if (!match || match[1].length < 20) continue;

      const nickname = firstValid([
        link.getAttribute('aria-label'),
        link.getAttribute('title'),
        link.querySelector('[data-e2e="user-info-name"]')?.innerText,
        link.querySelector('[data-e2e="author-name"]')?.innerText,
        link.querySelector('[class*="authorName"], [class*="AuthorName"], [class*="author-name"]')?.innerText,
        link.querySelector('h1, h2, strong')?.innerText,
        link.innerText,
      ]);
      if (nickname) return nickname;
    }
  }

  // 官方作者语义节点可作为最后兜底，但仍执行标题提及和推广账号过滤。
  const semanticSels = [
    '[data-e2e="video-author-uniqueid"]',
    '[data-e2e="user-info-name"]',
    '[data-e2e="author-name"]',
  ];
  for (const sel of semanticSels) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const inDescription = el.closest?.(
      '[data-e2e="video-desc"], [data-e2e="video-title"], [class*="desc"], [class*="title"]'
    );
    if (inDescription) continue;

    const nickname = firstValid([
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('title'),
      el.innerText,
    ]);
    if (nickname) return nickname;
  }

  return '';
}

// 复用详情页已经发出的官方接口请求，获取当前作品的结构化作者数据。
// URL 中包含动态签名参数，不能自行拼接，因此从 Performance Resource Timing 中读取后重放。
async function fetchAwemeDetailFn(awemeId) {
  const id = String(awemeId || '');
  const urls = performance.getEntriesByType('resource')
    .map(entry => entry.name)
    .filter(url =>
      url.includes('/aweme/v1/web/aweme/detail/') &&
      (url.includes(`aweme_id=${id}`) || url.includes(encodeURIComponent(id)))
    )
    .reverse();

  for (const url of urls) {
    try {
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) continue;
      const data = await response.json();
      const aweme = data?.aweme_detail || data?.aweme || null;
      if (!aweme || String(aweme.aweme_id || '') !== id) continue;

      return {
        aweme_id: String(aweme.aweme_id || ''),
        nickname: String(aweme.author?.nickname || '').trim(),
        sec_uid: String(aweme.author?.sec_uid || '').trim(),
        title: String(aweme.desc || '').trim(),
        create_time: Number(aweme.create_time || 0),
        digg_count: Number(aweme.statistics?.digg_count ?? 0),
        comment_count: Number(aweme.statistics?.comment_count ?? 0),
        collect_count: Number(aweme.statistics?.collect_count ?? 0),
        share_count: Number(aweme.statistics?.share_count ?? 0),
        duration: aweme.video?.duration ? Math.round(Number(aweme.video.duration) / 1000) : null,
      };
    } catch (_) {}
  }
  return null;
}

// 从视频/图文详情页提取互动数据（复用自 douyin-collector-extension）
function extractVideoDetailFn() {
  function clean(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }
  function isCount(v) { return /^(\d+(\.\d+)?)(万|亿)?$/.test(clean(v)); }
  function toNum(v) {
    const t = clean(v);
    const m = t.match(/^(\d+(?:\.\d+)?)(万|亿)?$/);
    if (!m) return null;
    const n = Number(m[1]);
    if (m[2] === '亿') return Math.round(n * 1e8);
    if (m[2] === '万') return Math.round(n * 1e4);
    return Math.round(n);
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const texts = [];
  let node;
  while ((node = walker.nextNode())) {
    const t = clean(node.textContent);
    if (t) texts.push(t);
  }
  const pubIdx = texts.findIndex(t =>
    t === '发布时间：' || t.startsWith('发布时间：') || t === '发布时间' || /^发布时间\s*\d{4}/.test(t)
  );
  let publishTime = '';
  if (pubIdx >= 0) {
    const raw = texts[pubIdx];
    publishTime = raw.replace(/^发布时间[：:]?/, '').trim() || clean(texts[pubIdx + 1] || '');
    if (!/\d{4}/.test(publishTime) && pubIdx + 1 < texts.length) publishTime = clean(texts[pubIdx + 1]);
  }
  let digg = null, comment = null, collect = null, share = null;
  const before = pubIdx >= 0 ? texts.slice(Math.max(0, pubIdx - 40), pubIdx) : texts.slice(0, 180);
  const expandIdx = before.lastIndexOf('展开');
  const reportIdx = before.lastIndexOf('举报');
  const shareIdx = before.lastIndexOf('分享');
  const end = reportIdx >= 0 ? reportIdx : (shareIdx > Math.max(expandIdx, -1) ? shareIdx + 1 : -1);
  if (end > 0 && end > expandIdx) {
    let i = end - 1;
    if (before[i] === '分享') { share = 0; i--; }
    else if (isCount(before[i])) { share = toNum(before[i]); i--; }
    else { share = 0; }
    while (i > expandIdx && !isCount(before[i])) i--;
    if (i > expandIdx) { collect = toNum(before[i]); i--; }
    while (i > expandIdx && !isCount(before[i]) && before[i] !== '抢首评') i--;
    if (before[i] === '抢首评') { comment = 0; i--; }
    else if (i > expandIdx) { comment = toNum(before[i]); i--; }
    while (i > expandIdx && !isCount(before[i])) i--;
    if (i > expandIdx) digg = toNum(before[i]);
  }
  if (digg == null) {
    const ci = texts.findIndex(t => t === '抢首评');
    if (ci >= 0) {
      comment = 0;
      for (let i = ci - 1; i >= Math.max(0, ci - 6); i--) {
        if (isCount(texts[i])) { digg = toNum(texts[i]); break; }
      }
      for (let i = ci + 1; i <= Math.min(texts.length - 1, ci + 6); i++) {
        if (isCount(texts[i])) { collect = toNum(texts[i]); break; }
      }
      share = 0;
    }
  }
  if (digg == null) {
    const si = texts.lastIndexOf('分享');
    if (si >= 0) {
      share = 0;
      let i = si - 1;
      while (i >= Math.max(0, si - 3) && !isCount(texts[i])) i--;
      if (i >= 0 && isCount(texts[i])) { collect = toNum(texts[i]); i--; }
      while (i >= Math.max(0, si - 6) && !isCount(texts[i]) && texts[i] !== '抢首评') i--;
      if (texts[i] === '抢首评') { comment = 0; i--; }
      else if (i >= 0 && isCount(texts[i])) { comment = toNum(texts[i]); i--; }
      while (i >= Math.max(0, si - 9) && !isCount(texts[i])) i--;
      if (i >= 0 && isCount(texts[i])) digg = toNum(texts[i]);
    }
  }
  const video = document.querySelector('video');
  const duration = (video && Number.isFinite(video.duration) && video.duration > 0)
    ? Math.round(video.duration) : null;

  // 提取视频标题（比列表页 DOM 采集更可靠，避免混入点赞数/作者名等杂文本）
  const titleSels = [
    'h1[data-e2e="video-title"]',
    '[data-e2e="video-desc"]',
    'h1[class*="title"]',
    '[class*="videoTitle"]',
    '[class*="video-title"]',
    'meta[property="og:title"]',
  ];
  let pageTitle = '';
  for (const sel of titleSels) {
    const el = document.querySelector(sel);
    if (el) {
      const t = (el.content || el.innerText || '').replace(/\s+/g, ' ').trim();
      if (t && t.length > 1 && t.length < 300) { pageTitle = t; break; }
    }
  }

  return {
    publish_time: publishTime,
    page_title: pageTitle,   // 详情页标题，比列表页 DOM 提取更准确
    digg_count: digg,
    comment_count: comment,
    collect_count: collect,
    share_count: share,
    duration,
    valid: digg != null && comment != null && collect != null,
  };
}

// ===== 详情页采集（两种模式共用）=====

async function collectVideoDetail(tabId, awemeId, type = 'video') {
  const path = type === 'note' ? 'note' : 'video';
  await navigateTab(tabId, `https://www.douyin.com/${path}/${awemeId}`);
  await sleep(2000);
  await exec(tabId, dismissPopupFn);
  const deadline = Date.now() + 15000;
  let detail = {};
  while (Date.now() < deadline) {
    detail = await exec(tabId, extractVideoDetailFn) || {};
    if (detail.valid) break;
    await sleep(1500);
  }

  // 官方详情接口是作者名的主数据源。页面加载时已发出带签名的请求，这里重放该 URL。
  const apiDetail = await execMain(tabId, fetchAwemeDetailFn, [awemeId]) || null;
  if (apiDetail?.nickname && apiDetail?.sec_uid) {
    detail.nickname = apiDetail.nickname;
    detail.authorVerified = true;
    detail.authorSecUid = apiDetail.sec_uid;
    detail.page_title = apiDetail.title || detail.page_title || '';
    detail.publish_time = apiDetail.create_time
      ? new Date(apiDetail.create_time * 1000).toLocaleString('zh-CN', { hour12: false })
      : detail.publish_time;
    detail.digg_count = apiDetail.digg_count ?? detail.digg_count;
    detail.comment_count = apiDetail.comment_count ?? detail.comment_count;
    detail.collect_count = apiDetail.collect_count ?? detail.collect_count;
    detail.share_count = apiDetail.share_count ?? detail.share_count;
    detail.duration = apiDetail.duration ?? detail.duration;
  } else {
    detail.nickname = await exec(
      tabId,
      extractAuthorNicknameFn,
      [awemeId, detail.page_title || ''],
    ) || '';
    detail.authorVerified = false;
  }
  return detail;
}

// ===== 关键词模式采集 =====

// 关键词模式：搜索 creator.douyin.com 指数页，拦截 itemQuery API 响应
// existingUrls: 飞书已有记录的 URL 集合，onlyNew 模式下跳过这些视频
async function collectKeywords(config, tabId, existingUrls = new Set()) {
  const { keywordMode } = config;
  // onlyNew 模式：把已有 URL 预置到 seen，后续命中则跳过
  const seen = new Set(keywordMode.onlyNew ? existingUrls : []);
  const candidates = [];
  let loginFailCount = 0;

  for (let keywordIndex = 0; keywordIndex < keywordMode.keywords.length; keywordIndex++) {
    const keyword = keywordMode.keywords[keywordIndex];
    if (await shouldStop()) break;
    await keepAlive();
    await setStatus({
      state: 'running',
      message: `关键词采集：「${keyword}」`,
      progress: progress('关键词', keywordIndex + 1, keywordMode.keywords.length, candidates.length),
    });

    // 先去 about:blank，确保下次跳转是跨文档的完整重载（防止 SPA 复用导致 content script 不重新注入）
    await navigateTab(tabId, 'about:blank');

    const searchUrl = `https://creator.douyin.com/creator-micro/creator-count/arithmetic-index/videosearch?query=${encodeURIComponent(keyword)}&source=creator`;
    await navigateTab(tabId, searchUrl);

    // 检测是否被重定向到登录页
    const currentHref = await exec(tabId, () => location.href) || '';
    if (!currentHref.includes('creator.douyin.com/creator-micro/creator-count')) {
      loginFailCount++;
      console.warn(`[爆款采集] 关键词「${keyword}」：疑似未登录（当前 URL: ${currentHref}）`);
      if (loginFailCount >= 2) throw new Error('creator.douyin.com 未登录或被重定向，请先手动打开并登录后再采集');
      continue;
    }

    // 页面已完整加载，content script 已注入并 patch 了 fetch。
    // 此时页面在加载过程中已发出 itemQuery 请求，数据存入 __DOUYIN_HOT_CAPTURED__。
    // 直接 poll 读取，不能 clear（否则丢失已捕获数据）。
    let captured = [];
    const deadline = Date.now() + keywordMode.waitMs;
    while (Date.now() < deadline) {
      captured = await execMain(tabId, () => window.__DOUYIN_HOT_CAPTURED__ || []);
      if (captured && captured.length > 0) break;
      await sleep(1200);
    }

    // 兜底：拦截器未捕获时，从页面 MAIN world 直接调用 itemQuery API
    // （利用页面现有的 session cookies，不需要额外鉴权）
    if (!captured || captured.length === 0) {
      console.warn(`[爆款采集] 关键词「${keyword}」interceptor 未捕获（可能用 XHR），尝试直接调用 API`);
      const directResult = await execMain(tabId, (kw) => {
        const candidates = [
          '/api/v2/index/itemQuery?query=' + encodeURIComponent(kw) + '&source=creator',
          '/creator-micro/creator-count/arithmetic-index/api/v2/index/itemQuery?query=' + encodeURIComponent(kw) + '&source=creator',
        ];
        return Promise.any(
          candidates.map(u =>
            fetch(u, { credentials: 'include' })
              .then(function(r) { return r.ok ? r.json() : Promise.reject(); })
          )
        ).catch(function() { return null; });
      }, [keyword]);

      if (directResult) {
        captured = [{ url: 'direct', data: directResult, ts: Date.now() }];
        console.log(`[爆款采集] 关键词「${keyword}」直接调用 API 成功`);
      } else {
        console.warn(`[爆款采集] 关键词「${keyword}」直接调用也失败，跳过`);
        continue;
      }
    }

    // 解析 API 数据
    let kwCount = 0;
    for (const entry of captured) {
      const items = entry.data?.data?.data || [];
      for (const raw of items) {
        if (!raw.itemId) continue;
        const url = raw.url || `https://www.douyin.com/video/${raw.itemId}`;
        if (seen.has(url)) continue;
        if (!isFreshEnough(raw.createTime, keywordMode.maxAgeDays)) continue;
        seen.add(url);
        candidates.push(normalizeIndexItem(raw, keyword));
        kwCount++;
      }
    }
    console.log(`[爆款采集] 关键词「${keyword}」：原始 ${captured[0]?.data?.data?.data?.length ?? 0} 条，过滤后新增 ${kwCount} 条`);
  }

  // 按初始 score 排序，取 2× limit 作为详情采集池（详情后再精排）
  // 用 2× 而不是 3× 控制详情页访问数量，防止单次采集耗时过长
  candidates.sort((a, b) => b.score - a.score);
  const limit = keywordMode.keywords.length * keywordMode.limitPerKeyword;
  const pool = candidates.slice(0, Math.min(limit * 2, candidates.length));

  // 补充详情页数据（点赞、评论、收藏、分享）
  const enriched = [];
  for (let i = 0; i < pool.length; i++) {
    const item = pool[i];
    if (await shouldStop()) break;
    await keepAlive();
    await setStatus({
      state: 'running',
      message: `关键词采集：补充详情 ${i + 1}/${pool.length}`,
      progress: progress('关键词详情', i + 1, pool.length, enriched.length),
    });
    try {
      const type = item.url.includes('/note/') ? 'note' : 'video';
      const detail = await collectVideoDetail(tabId, item.itemId, type);
      enriched.push({
        ...item,
        likes: detail.digg_count ?? item.likes,
        comments: detail.comment_count ?? null,
        collects: detail.collect_count ?? null,
        shares: detail.share_count ?? null,
        publishMs: parseDouyinTime(detail.publish_time) || item.publishMs,
      });
    } catch (e) {
      // 详情失败时保留原始数据，不丢弃
      enriched.push(item);
      console.warn(`[爆款采集] 详情采集失败 ${item.itemId}: ${e.message}`);
    }
  }

  // 详情补充后重新排序：综合 index 分 + 互动数加权，评论权重最高（引流信号强）
  enriched.sort((a, b) => {
    const sa = a.score + (a.comments || 0) * 10 + (a.collects || 0) * 5 + (a.shares || 0) * 3;
    const sb = b.score + (b.comments || 0) * 10 + (b.collects || 0) * 5 + (b.shares || 0) * 3;
    return sb - sa;
  });

  return enriched.slice(0, limit);
}

// ===== 对标账号模式采集 =====

async function collectAccounts(config, tabId, existingUrls = new Set()) {
  const { accountMode } = config;
  const records = [];

  for (let accountIndex = 0; accountIndex < accountMode.accounts.length; accountIndex++) {
    const account = accountMode.accounts[accountIndex];
    if (await shouldStop()) break;
    await keepAlive();
    await setStatus({
      state: 'running',
      message: `对标账号采集：${account.name}`,
      progress: progress('对标账号', accountIndex + 1, accountMode.accounts.length, records.length),
    });

    const url = `https://www.douyin.com/user/${account.sec_uid}`;
    await navigateTab(tabId, url);
    await sleep(3000);
    await exec(tabId, dismissPopupFn);
    await sleep(1000);

    // 滚动加载视频列表
    let listResult = null;
    for (let i = 0; i <= 6; i++) {
      listResult = await exec(tabId, extractAccountVideosFn, [accountMode.videosPerAccount]);
      if (listResult?.captcha) {
        console.warn(`[爆款采集] 账号 ${account.name} 遇到验证码，跳过`);
        listResult = null;
        break;
      }
      if ((listResult?.count || 0) >= accountMode.videosPerAccount) break;
      if (i < 6) {
        await exec(tabId, () => window.scrollBy(0, document.body.scrollHeight));
        await sleep(2000);
      }
    }

    if (!listResult || listResult.videos.length === 0) continue;

    for (let vi = 0; vi < listResult.videos.length; vi++) {
      const video = listResult.videos[vi];
      if (await shouldStop()) break;
      await keepAlive();

      // onlyNew 模式：跳过飞书已有记录，节省详情页访问
      const videoUrl = `https://www.douyin.com/${video.type === 'note' ? 'note' : 'video'}/${video.aweme_id}`;
      if (accountMode.onlyNew && existingUrls.has(videoUrl)) continue;

      await setStatus({
        state: 'running',
        message: `${account.name}：详情 ${vi + 1}/${listResult.videos.length}`,
        progress: progress('账号详情', vi + 1, listResult.videos.length, records.length),
      });
      try {
        const detail = await collectVideoDetail(tabId, video.aweme_id, video.type);
        // 优先使用详情页标题，比列表页 DOM 提取更准确
        const title = detail.page_title || video.title || '';
        const tags = extractTags(title);
        const likes = detail.digg_count ?? 0;
        records.push({
          source: 'account',
          accountName: account.name,
          itemId: video.aweme_id,
          url: videoUrl,
          title,
          tags,
          likes,
          comments: detail.comment_count ?? null,
          collects: detail.collect_count ?? null,
          shares: detail.share_count ?? null,
          duration: detail.duration ?? null,
          publishMs: parseDouyinTime(detail.publish_time),
          hotLevel: hotLevelByLikes(likes),
          videoType: videoType(title),
        });
      } catch (e) {
        console.warn(`[爆款采集] 账号 ${account.name} 视频 ${video.aweme_id} 失败: ${e.message}`);
      }
    }
  }

  return records;
}

// ===== 模式三：抖音主站关键词搜索 =====

async function collectSearch(config, tabId, existingUrls = new Set()) {
  const { searchMode } = config;
  const records = [];

  for (let keywordIndex = 0; keywordIndex < searchMode.keywords.length; keywordIndex++) {
    const keyword = searchMode.keywords[keywordIndex];
    if (await shouldStop()) break;
    await keepAlive();
    await setStatus({
      state: 'running',
      message: `主站搜索采集：「${keyword}」`,
      progress: progress('主站搜索', keywordIndex + 1, searchMode.keywords.length, records.length),
    });

    // sortBy: 'hottest'（默认热门）| 'latest'（最新发布）
    const sortParam = searchMode.sortBy === 'latest' ? '&publish_time=1' : '';
    const searchUrl = `https://www.douyin.com/search/${encodeURIComponent(keyword)}?source=normal_search&type=video${sortParam}`;

    await navigateTab(tabId, 'about:blank');
    await navigateTab(tabId, searchUrl);
    await sleep(3000);
    await exec(tabId, dismissPopupFn);
    await sleep(1000);

    // 滚动加载更多视频
    let listResult = null;
    for (let i = 0; i <= 4; i++) {
      listResult = await exec(tabId, extractSearchVideosFn, [searchMode.videosPerKeyword]);
      if (listResult?.captcha) {
        console.warn(`[爆款采集] 主站搜索「${keyword}」遇到验证码，跳过`);
        listResult = null;
        break;
      }
      if ((listResult?.count || 0) >= searchMode.videosPerKeyword) break;
      if (i < 4) {
        await exec(tabId, () => window.scrollBy(0, document.body.scrollHeight));
        await sleep(2000);
      }
    }

    if (!listResult || listResult.videos.length === 0) continue;

    for (let vi = 0; vi < listResult.videos.length; vi++) {
      const video = listResult.videos[vi];
      if (await shouldStop()) break;
      await keepAlive();

      const videoUrl = `https://www.douyin.com/${video.type === 'note' ? 'note' : 'video'}/${video.aweme_id}`;
      // onlyNew 模式：跳过已在库中的视频
      if (searchMode.onlyNew && existingUrls.has(videoUrl)) continue;

      await setStatus({
        state: 'running',
        message: `主站搜索「${keyword}」：详情 ${vi + 1}/${listResult.videos.length}`,
        progress: progress('搜索详情', vi + 1, listResult.videos.length, records.length),
      });
      try {
        const detail = await collectVideoDetail(tabId, video.aweme_id, video.type);
        // 优先使用详情页标题，比列表页 DOM 提取更准确
        const title = detail.page_title || video.title || '';
        const likes = detail.digg_count ?? 0;
        records.push({
          source: 'search',
          searchKeyword: keyword,
          itemId: video.aweme_id,
          url: videoUrl,
          title,
          nickname: detail.nickname || video.nickname || '',
          authorVerified: detail.authorVerified === true,
          tags: extractTags(title),
          likes,
          comments: detail.comment_count ?? null,
          collects: detail.collect_count ?? null,
          shares: detail.share_count ?? null,
          duration: detail.duration ?? null,
          publishMs: parseDouyinTime(detail.publish_time),
          hotLevel: hotLevelByLikes(likes),
          videoType: videoType(title),
        });
      } catch (e) {
        console.warn(`[爆款采集] 主站搜索「${keyword}」视频 ${video.aweme_id} 失败: ${e.message}`);
      }
    }
  }

  return records;
}

// ===== 转换为飞书记录字段 =====

// 写入前的最终防线：即使页面 DOM 改版，也不允许话题或标题 @提及进入账号字段。
function sanitizeNickname(value, title = '', verified = false) {
  const nickname = String(value || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
  if (!nickname || nickname.length >= 50) return '';
  if (nickname.startsWith('#') || nickname.includes('#')) return '';
  if (/^@?(DOU\+|抖音小助手|抖音作者助手|抖音创作灵感|抖音热点|抖加)/i.test(nickname)) return '';

  // 官方详情接口返回的 author.nickname 可以信任；标题提及过滤只针对 DOM 猜测值。
  if (!verified) {
    const mentions = String(title || '').match(/@[^@#\s，。；、]+/g) || [];
    const comparable = nickname.replace(/^@/, '');
    if (mentions.some(mention => mention.replace(/^@/, '') === comparable)) return '';
  }
  return nickname;
}

function toFeishuFields(item, config) {
  let track, copy, nickname;

  if (item.source === 'account') {
    track = config.accountMode.track;
    nickname = item.accountName;
    copy = `对标账号「${item.accountName}」作品采集。点赞：${item.likes ?? '—'}；评论：${item.comments ?? '—'}；收藏：${item.collects ?? '—'}；分享：${item.shares ?? '—'}。标题：${item.title}`;
  } else if (item.source === 'search') {
    track = config.searchMode?.track || config.keywordMode.track;
    nickname = sanitizeNickname(item.nickname, item.title, item.authorVerified === true);
    copy = `抖音主站搜索「${item.searchKeyword}」采集。点赞：${item.likes ?? '—'}；评论：${item.comments ?? '—'}；收藏：${item.collects ?? '—'}；分享：${item.shares ?? '—'}。标题：${item.title}`;
  } else {
    track = config.keywordMode.track;
    nickname = sanitizeNickname(item.nickname, item.title, item.authorVerified === true);
    copy = buildKeywordCopy(item);
  }

  const tags = item.tags; // 三种模式均在采集阶段设置，始终是数组

  // 每个值都按飞书字段的实际类型给出正确格式，避免 TextFieldConvFail
  const urlObj = { link: item.url, text: item.url };   // URL 类型字段的格式
  const collectTimeStr = new Date().toLocaleString('zh-CN'); // 文本类型的采集时间

  return {
    // —— URL 类型字段（需要 {link, text} 对象）——
    '作品链接':     urlObj,
    '视频播放地址': urlObj,

    // —— 文本类型字段（需要字符串）——
    '账号昵称':     nickname,
    '对标账号':     nickname,       // 兼容旧命名
    '对标账号昵称': nickname,       // 兼容旧命名
    '标题':         item.title || '',
    '平台':         '抖音',
    '爆款等级（播放量）': item.hotLevel || '',
    '文案':         copy,
    '赛道':         track,
    '视频类型':     item.videoType || '',
    '标签':         tags.join(' '),
    '采集时间':     collectTimeStr,
    '时间范围':     '',             // 暂不填写，留给用户手动维护

    // —— 日期类型字段（需要毫秒时间戳）——
    '发布时间': item.publishMs || null,

    // —— 数字类型字段（需要 number）——
    '时长秒':  item.duration  ?? null,
    '点赞数':  item.likes     ?? null,
    '点赞量':  item.likes     ?? null,  // 兼容旧命名
    '评论数':  item.comments  ?? null,
    '评论量':  item.comments  ?? null,
    '收藏数':  item.collects  ?? null,
    '收藏量':  item.collects  ?? null,
    '分享数':  item.shares    ?? null,
    '分享量':  item.shares    ?? null,
  };
}

// ===== 飞书去重同步 =====

function extractUrlString(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val[0]?.link) return val[0].link;
  if (typeof val === 'object' && val.link) return val.link;
  return String(val);
}

// 飞书 Bitable 字段类型常量
// 1=文本 2=数字 5=日期 15=超链接（URL）; 其他只读/特殊类型
const FEISHU_TYPE_TEXT     = 1;
const FEISHU_TYPE_NUMBER   = 2;
const FEISHU_TYPE_DATETIME = 5;
const FEISHU_TYPE_URL      = 15;
const FEISHU_READONLY_TYPES = new Set([19, 20, 1001, 1002, 1003, 1004, 1005]);

// 拉取表格字段列表（名称 + 类型），缓存供本次采集复用
let _cachedTableFieldMap = null; // Map<fieldName, fieldType(number)>
async function getTableFields(config) {
  if (_cachedTableFieldMap) return _cachedTableFieldMap;
  try {
    const data = await feishuRequest(
      'GET',
      `/bitable/v1/apps/${config.baseToken}/tables/${config.tableId}/fields?page_size=100`,
      null, config
    );
    _cachedTableFieldMap = new Map((data.items || []).map(f => [f.field_name, f.type]));
    console.log('[爆款采集] 飞书表格字段：',
      [..._cachedTableFieldMap.entries()].map(([n, t]) => `${n}(type=${t})`).join(', '));
  } catch (e) {
    console.warn('[爆款采集] 获取表格字段失败，跳过字段过滤:', e.message);
    _cachedTableFieldMap = null;
  }
  return _cachedTableFieldMap;
}

/**
 * 根据飞书字段类型，将我们的原始值转换成正确格式，
 * 同时过滤掉表格中不存在的字段，避免 FieldNameNotFound / TextFieldConvFail。
 */
function adaptFields(rawFields, fieldMap) {
  if (!fieldMap) return rawFields; // 拿不到字段信息时原样返回
  const result = {};
  const skipped = [];
  for (const [name, value] of Object.entries(rawFields)) {
    if (!fieldMap.has(name)) { skipped.push(name); continue; }
    const type = fieldMap.get(name);
    if (FEISHU_READONLY_TYPES.has(type)) continue; // 只读字段跳过
    if (value === null || value === undefined) { result[name] = null; continue; }

    // 按字段类型转换值
    if (type === FEISHU_TYPE_URL) {
      // 超链接字段：需要 {link, text} 对象
      if (typeof value === 'string') result[name] = { link: value, text: value };
      else if (value && typeof value === 'object' && value.link) result[name] = value;
      else result[name] = { link: String(value), text: String(value) };
    } else if (type === FEISHU_TYPE_DATETIME) {
      // 日期字段：需要毫秒时间戳（整数）
      result[name] = typeof value === 'number' ? value : Number(value) || null;
    } else if (type === FEISHU_TYPE_NUMBER) {
      // 数字字段：需要 number
      result[name] = typeof value === 'number' ? value : Number(value) || null;
    } else {
      // 文本等其他字段：必须是字符串，不能传数字或对象（否则 TextFieldConvFail）
      if (typeof value === 'object') {
        result[name] = value.text || value.link || JSON.stringify(value);
      } else if (typeof value === 'number') {
        // 如果是时间戳，格式化为可读日期；否则直接转字符串
        if (value > 1_000_000_000_000) {
          result[name] = new Date(value).toLocaleString('zh-CN');
        } else {
          result[name] = String(value);
        }
      } else {
        result[name] = value;
      }
    }
  }
  if (skipped.length) console.warn('[爆款采集] 字段不存在，已跳过:', skipped.join(', '));
  return result;
}

// existingRecords: 可选，传入已预加载的飞书记录，避免重复拉取
async function syncToFeishu(items, config, existingRecords = null) {
  // allItems 内部去重：三种模式可能采到同一视频，按 URL 保留第一条
  const seenItemUrls = new Set();
  items = items.filter(item => {
    if (!item.url || seenItemUrls.has(item.url)) return false;
    seenItemUrls.add(item.url);
    return true;
  });

  // 获取表格实际字段，用于后续过滤
  const tableFields = await getTableFields(config);

  const existing = existingRecords ?? await listFeishuRecords(config);
  const byUrl = new Map();
  for (const rec of existing) {
    const raw = extractUrlString(rec.fields['作品链接']);
    const url = raw.match(/https:\/\/www\.douyin\.com\/(video|note)\/\d+/)?.[0];
    if (url) byUrl.set(url, rec.record_id);
  }

  const toCreate = [];
  const toUpdate = [];
  for (const item of items) {
    const rawFields = toFeishuFields(item, config);
    const fields = adaptFields(rawFields, tableFields);
    const urlKey = item.url;
    const recordId = byUrl.get(urlKey);
    if (recordId) toUpdate.push({ recordId, fields });
    else toCreate.push(fields);
  }

  await batchCreateRecords(toCreate, config);
  await batchUpdateRecords(toUpdate, config);
  return { created: toCreate.length, updated: toUpdate.length };
}

// ===== 停止信号 =====

async function shouldStop() {
  const { hotStatus } = await chrome.storage.local.get('hotStatus');
  return hotStatus?.state !== 'running';
}

// ===== 主采集流程 =====

async function collectAll() {
  if (_collecting) {
    await setStatus({ state: 'running', message: '采集已在进行中，请等待当前任务完成' });
    return;
  }
  _collecting = true;
  const config = await getConfig();
  await sendDashboardHeartbeat(config);

  const health = validateConfig(config);
  if (!health.ok) {
    await setStatus({ state: 'error', message: health.issues.join('；'), errors: health.issues });
    _collecting = false;
    return;
  }

  await setStatus({ state: 'running', message: '准备采集...', progress: progress('准备', 0, 0, 0) });

  let tabId = null;
  const allItems = [];
  const errors = [];

  try {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    tabId = tab.id;
    // 记录采集用的 tabId，供停止按钮精准关闭（避免误关用户手动打开的抖音页面）
    await chrome.storage.local.set({ hotCollectTabId: tabId });
    await waitTabLoad(tabId);

    // 预加载飞书已有记录（供 onlyNew 过滤 + 后续 syncToFeishu 复用，避免二次拉取）
    let existingUrls = new Set();
    let preloadedRecords = null;  // 传给 syncToFeishu，避免重复拉取
    await setStatus({ state: 'running', message: '加载飞书已有记录...', progress: progress('飞书记录', 0, 0, 0) });
    try {
      preloadedRecords = await listFeishuRecords(config);
      for (const rec of preloadedRecords) {
        const raw = extractUrlString(rec.fields['作品链接']);
        const url = raw.match(/https:\/\/www\.douyin\.com\/(video|note)\/\d+/)?.[0];
        if (url) existingUrls.add(url);
      }
      console.log(`[爆款采集] 已加载 ${existingUrls.size} 条已有记录 URL`);
    } catch (e) {
      console.warn('[爆款采集] 加载已有记录失败（将不做新旧过滤）:', e.message);
      preloadedRecords = null;
    }

    // === 模式一：关键词搜索 ===
    if (config.keywordMode.enabled && config.keywordMode.keywords.length > 0) {
      if (await shouldStop()) throw new Error('用户中止');
      try {
        const items = await collectKeywords(config, tabId, existingUrls);
        allItems.push(...items);
        console.log(`[爆款采集] 关键词模式完成，采集 ${items.length} 条`);
      } catch (e) {
        errors.push(`关键词模式: ${e.message}`);
        console.error('[爆款采集] 关键词模式失败:', e);
      }
    }

    // === 模式二：对标账号 ===
    if (config.accountMode.enabled && config.accountMode.accounts.length > 0) {
      if (await shouldStop()) throw new Error('用户中止');
      try {
        const items = await collectAccounts(config, tabId, existingUrls);
        allItems.push(...items);
        console.log(`[爆款采集] 对标账号模式完成，采集 ${items.length} 条`);
      } catch (e) {
        errors.push(`对标账号模式: ${e.message}`);
        console.error('[爆款采集] 对标账号模式失败:', e);
      }
    }

    // === 模式三：抖音主站关键词搜索 ===
    if (config.searchMode && config.searchMode.enabled && config.searchMode.keywords?.length > 0) {
      if (await shouldStop()) throw new Error('用户中止');
      try {
        const items = await collectSearch(config, tabId, existingUrls);
        allItems.push(...items);
        console.log(`[爆款采集] 主站搜索模式完成，采集 ${items.length} 条`);
      } catch (e) {
        errors.push(`主站搜索模式: ${e.message}`);
        console.error('[爆款采集] 主站搜索模式失败:', e);
      }
    }

    // === 同步到飞书 ===
    let syncResult = { created: 0, updated: 0 };
    if (allItems.length > 0) {
        await setStatus({
          state: 'running',
          message: `写入飞书（${allItems.length} 条）...`,
          progress: progress('写入飞书', 0, allItems.length, allItems.length),
        });
      try {
        syncResult = await syncToFeishu(allItems, config, preloadedRecords);
      } catch (e) {
        errors.push(`写入飞书失败: ${e.message}`);
        console.error('[爆款采集] 写入飞书失败:', e);
      }
    }

    const msg = `完成：采集 ${allItems.length} 条，新增 ${syncResult.created}，更新 ${syncResult.updated}${errors.length ? `，${errors.length} 个错误` : ''}`;
    await setStatus({
      state: 'done',
      message: msg,
      errors,
      lastRun: new Date().toISOString(),
      progress: {
        mode: '完成',
        current: allItems.length,
        total: allItems.length,
        collected: allItems.length,
        created: syncResult.created,
        updated: syncResult.updated,
      },
    });
    reportToDashboard(config, 'success', msg, allItems.length).catch(() => {});
    console.log('[爆款采集]', msg);

  } catch (e) {
    await setStatus({ state: 'error', message: e.message, errors, lastRun: new Date().toISOString() });
    reportToDashboard(config, 'error', e.message).catch(() => {});
    console.error('[爆款采集] 致命错误:', e);
  } finally {
    _collecting = false;
    if (tabId) await chrome.tabs.remove(tabId).catch(() => {});
    await chrome.storage.local.remove('hotCollectTabId');
  }
}

// ===== 定时任务 =====

async function setupAlarm() {
  const config = await getConfig();
  await chrome.alarms.clearAll();
  const now = new Date();
  const next = new Date();
  next.setHours(config.scheduleHour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delayMinutes = (next - now) / 60000;
  await chrome.alarms.create('hotDailyCollect', {
    delayInMinutes: delayMinutes,
    periodInMinutes: 24 * 60,
  });
  console.log(`[爆款采集] 下次采集: ${next.toLocaleString('zh-CN')}`);
}

// ===== 事件监听 =====

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'hotDailyCollect') collectAll();
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[爆款采集] 扩展已安装，设置定时任务');
  getConfig().then(sendDashboardHeartbeat).catch(() => {});
  setupAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  console.log('[爆款采集] 浏览器启动，重置定时任务');
  getConfig().then(sendDashboardHeartbeat).catch(() => {});
  setupAlarm();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'RUN_NOW') {
    collectAll().catch(e => {
      setStatus({ state: 'error', message: e.message, lastRun: new Date().toISOString() });
    });
    sendResponse({ ok: true, started: true });
    return false;
  }
  if (msg.type === 'SAVE_CONFIG') {
    const config = normalizeDouyinHotConfig(msg.config || {});
    chrome.storage.local.set({ hotConfig: config }).then(() => {
      _tokenCache = null;
      _tokenExpiry = 0;
      _cachedTableFieldMap = null;
      return setupAlarm();
    }).then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'GET_HEALTH') {
    const config = normalizeDouyinHotConfig(msg.config || {});
    sendResponse({ ok: true, health: validateConfig(config) });
    return false;
  }
  if (msg.type === 'TEST_FEISHU') {
    (async () => {
      const config = normalizeDouyinHotConfig(msg.config || {});
      if (!config.appSecret && config.localDashboard.enabled) {
        const remoteSecret = await fetchDashboardAppSecret(config);
        if (remoteSecret) config.appSecret = remoteSecret;
      }
      const result = await testFeishuConnection(config);
      sendResponse({ ok: true, ...result });
    })().catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'SETUP_ALARM') {
    setupAlarm()
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});
