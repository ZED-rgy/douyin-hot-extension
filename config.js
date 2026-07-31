(function () {
  const DEFAULT_CONFIG = {
    appId: '',
    appSecret: '',
    baseToken: '',
    tableId: '',
    scheduleHour: 7,
    localDashboard: {
      enabled: false,
    },
    keywordMode: {
      enabled: true,
      keywords: ['四六级备考', '四六级', '英语四级', '英语六级', '四级', '六级'],
      limitPerKeyword: 5,
      maxAgeDays: 30,
      track: '四六级',
      waitMs: 18000,
      onlyNew: false,
    },
    accountMode: {
      enabled: false,
      videosPerAccount: 20,
      track: '四六级',
      onlyNew: false,
      accounts: [],
    },
    searchMode: {
      enabled: false,
      keywords: ['四六级备考', '四六级', '英语四级'],
      videosPerKeyword: 10,
      track: '四六级',
      sortBy: 'hottest',
      onlyNew: true,
    },
  };

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function mergeDouyinHotConfig(base, override) {
    const result = { ...base };
    for (const key of Object.keys(override || {})) {
      if (!Object.prototype.hasOwnProperty.call(base, key) || override[key] == null) continue;
      if (
        typeof override[key] === 'object' &&
        !Array.isArray(override[key]) &&
        typeof base[key] === 'object' &&
        !Array.isArray(base[key])
      ) {
        result[key] = mergeDouyinHotConfig(base[key], override[key]);
      } else {
        result[key] = override[key];
      }
    }
    return result;
  }

  function uniqueNonEmpty(values) {
    const seen = new Set();
    const result = [];
    for (const value of values || []) {
      const text = String(value || '').trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      result.push(text);
    }
    return result;
  }

  function parseLines(value) {
    if (Array.isArray(value)) return uniqueNonEmpty(value);
    return uniqueNonEmpty(String(value || '').split(/\r?\n/));
  }

  function clampInteger(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isInteger(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  function extractSecUid(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const urlMatch = text.match(/\/user\/([^/?#\s]+)/);
    return decodeURIComponent(urlMatch ? urlMatch[1] : text).trim();
  }

  function normalizeAccounts(accounts) {
    if (!Array.isArray(accounts)) return [];
    const seen = new Set();
    const result = [];
    for (const account of accounts) {
      const name = String(account?.name || '').trim();
      const secUid = extractSecUid(account?.sec_uid || account?.secUid || account?.url || '');
      if (!name || !secUid || seen.has(secUid)) continue;
      seen.add(secUid);
      result.push({ name, sec_uid: secUid });
    }
    return result;
  }

  function normalizeDouyinHotConfig(input) {
    const config = mergeDouyinHotConfig(clone(DEFAULT_CONFIG), input || {});
    config.appId = String(config.appId || '').trim();
    config.appSecret = String(config.appSecret || '').trim();
    config.baseToken = String(config.baseToken || '').trim();
    config.tableId = String(config.tableId || '').trim();
    config.scheduleHour = clampInteger(config.scheduleHour, DEFAULT_CONFIG.scheduleHour, 0, 23);
    config.localDashboard.enabled = Boolean(config.localDashboard.enabled);

    config.keywordMode.enabled = Boolean(config.keywordMode.enabled);
    config.keywordMode.keywords = parseLines(config.keywordMode.keywords);
    config.keywordMode.limitPerKeyword = clampInteger(config.keywordMode.limitPerKeyword, 5, 1, 50);
    config.keywordMode.maxAgeDays = clampInteger(config.keywordMode.maxAgeDays, 30, 1, 365);
    config.keywordMode.waitMs = clampInteger(config.keywordMode.waitMs, 18000, 5000, 60000);
    config.keywordMode.track = String(config.keywordMode.track || '').trim();
    config.keywordMode.onlyNew = Boolean(config.keywordMode.onlyNew);

    config.accountMode.enabled = Boolean(config.accountMode.enabled);
    config.accountMode.videosPerAccount = clampInteger(config.accountMode.videosPerAccount, 20, 1, 100);
    config.accountMode.track = String(config.accountMode.track || '').trim();
    config.accountMode.onlyNew = Boolean(config.accountMode.onlyNew);
    config.accountMode.accounts = normalizeAccounts(config.accountMode.accounts);

    config.searchMode.enabled = Boolean(config.searchMode.enabled);
    config.searchMode.keywords = parseLines(config.searchMode.keywords);
    config.searchMode.videosPerKeyword = clampInteger(config.searchMode.videosPerKeyword, 10, 1, 50);
    config.searchMode.track = String(config.searchMode.track || '').trim();
    config.searchMode.sortBy = config.searchMode.sortBy === 'latest' ? 'latest' : 'hottest';
    config.searchMode.onlyNew = Boolean(config.searchMode.onlyNew);

    return config;
  }

  function validateDouyinHotConfig(input) {
    const config = normalizeDouyinHotConfig(input || {});
    const issues = [];
    const warnings = [];

    if (!config.appId) issues.push('缺少飞书 App ID');
    if (!config.appSecret) {
      if (config.localDashboard.enabled) {
        warnings.push('未填写 App Secret；运行时将尝试从本地管理台读取');
      } else {
        issues.push('缺少飞书 App Secret');
      }
    }
    if (!config.baseToken || !config.tableId) issues.push('缺少 Base Token 或 Table ID');

    const keywordReady = config.keywordMode.enabled && config.keywordMode.keywords.length > 0;
    const accountReady = config.accountMode.enabled && config.accountMode.accounts.length > 0;
    const searchReady = config.searchMode.enabled && config.searchMode.keywords.length > 0;
    if (!keywordReady && !accountReady && !searchReady) {
      issues.push('至少启用一种有内容的采集模式');
    }
    if (config.keywordMode.enabled && config.keywordMode.keywords.length === 0) {
      warnings.push('关键词模式已启用，但关键词为空');
    }
    if (config.accountMode.enabled && config.accountMode.accounts.length === 0) {
      warnings.push('对标账号模式已启用，但账号列表为空');
    }
    if (config.searchMode.enabled && config.searchMode.keywords.length === 0) {
      warnings.push('主站搜索模式已启用，但关键词为空');
    }

    return { ok: issues.length === 0, issues, warnings };
  }

  globalThis.DOUYIN_HOT_DEFAULT_CONFIG = DEFAULT_CONFIG;
  globalThis.mergeDouyinHotConfig = mergeDouyinHotConfig;
  globalThis.normalizeDouyinHotConfig = normalizeDouyinHotConfig;
  globalThis.validateDouyinHotConfig = validateDouyinHotConfig;
  globalThis.parseDouyinHotLines = parseLines;
  globalThis.extractDouyinSecUid = extractSecUid;
})();
