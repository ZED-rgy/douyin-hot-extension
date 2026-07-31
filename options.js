let currentConfig = null;

const el = id => document.getElementById(id);

function syncModeBody(checkboxId, bodyId) {
  const cb = el(checkboxId);
  const body = el(bodyId);
  body.classList.toggle('hidden', !cb.checked);
  cb.addEventListener('change', () => body.classList.toggle('hidden', !cb.checked));
}

function renderAccounts(accounts) {
  const list = el('accAccounts');
  list.innerHTML = '';
  const rows = accounts && accounts.length ? accounts : [{ name: '', sec_uid: '' }];
  for (const account of rows) {
    const row = document.createElement('div');
    row.className = 'account-row';
    row.innerHTML = `
      <input class="acc-name" type="text" placeholder="账号名">
      <input class="acc-sec" type="text" placeholder="主页链接或 sec_uid">
      <button class="remove-account" type="button" title="删除账号">×</button>
    `;
    row.querySelector('.acc-name').value = account.name || '';
    row.querySelector('.acc-sec').value = account.sec_uid || account.url || '';
    row.querySelector('.remove-account').addEventListener('click', () => {
      row.remove();
      if (!list.querySelector('.account-row')) renderAccounts([]);
    });
    list.appendChild(row);
  }
}

function readAccounts() {
  return Array.from(document.querySelectorAll('.account-row')).map(row => ({
    name: row.querySelector('.acc-name').value.trim(),
    sec_uid: extractDouyinSecUid(row.querySelector('.acc-sec').value.trim()),
  })).filter(account => account.name || account.sec_uid);
}

async function loadConfig() {
  const { hotConfig } = await chrome.storage.local.get('hotConfig');
  const c = normalizeDouyinHotConfig(hotConfig || {});
  currentConfig = c;

  el('appId').value = c.appId;
  el('appSecret').value = c.appSecret || '';
  el('dashboardEnabled').checked = c.localDashboard.enabled;
  el('baseToken').value = c.baseToken;
  el('tableId').value = c.tableId;
  el('scheduleHour').value = c.scheduleHour;

  el('kwEnabled').checked = c.keywordMode.enabled;
  el('kwKeywords').value = c.keywordMode.keywords.join('\n');
  el('kwLimit').value = c.keywordMode.limitPerKeyword;
  el('kwMaxAge').value = c.keywordMode.maxAgeDays;
  el('kwWaitMs').value = c.keywordMode.waitMs;
  el('kwTrack').value = c.keywordMode.track;
  el('kwOnlyNew').checked = c.keywordMode.onlyNew;

  el('accEnabled').checked = c.accountMode.enabled;
  renderAccounts(c.accountMode.accounts);
  el('accVideos').value = c.accountMode.videosPerAccount;
  el('accTrack').value = c.accountMode.track;
  el('accOnlyNew').checked = c.accountMode.onlyNew ?? false;

  el('srchEnabled').checked = c.searchMode.enabled;
  el('srchKeywords').value = c.searchMode.keywords.join('\n');
  el('srchVideos').value = c.searchMode.videosPerKeyword;
  el('srchSortBy').value = c.searchMode.sortBy;
  el('srchTrack').value = c.searchMode.track;
  el('srchOnlyNew').checked = c.searchMode.onlyNew;

  syncModeBody('kwEnabled', 'kwBody');
  syncModeBody('accEnabled', 'accBody');
  syncModeBody('srchEnabled', 'srchBody');
}

function numVal(id) {
  return Number(el(id).value);
}

function lines(id) {
  return parseDouyinHotLines(el(id).value);
}

function validateNumbers() {
  const checks = [
    ['scheduleHour', '采集时间必须是 0-23 的整数', value => Number.isInteger(value) && value >= 0 && value <= 23],
    ['kwLimit', '每个关键词保留条数必须 >= 1', value => Number.isInteger(value) && value >= 1],
    ['kwMaxAge', '只采集 N 天内的视频必须 >= 1', value => Number.isInteger(value) && value >= 1],
    ['kwWaitMs', '等待 API 超时必须 >= 5000ms', value => Number.isInteger(value) && value >= 5000],
    ['accVideos', '每账号采集作品数必须 >= 1', value => Number.isInteger(value) && value >= 1],
    ['srchVideos', '主站搜索每关键词采集条数必须 >= 1', value => Number.isInteger(value) && value >= 1],
  ];
  for (const [id, message, isValid] of checks) {
    if (!isValid(numVal(id))) return message;
  }
  return '';
}

async function syncDashboardPermission(enabled) {
  const request = { origins: [`${DOUYIN_HOT_DASHBOARD_ORIGIN}/*`] };
  if (enabled) return chrome.permissions.request(request);
  await chrome.permissions.remove(request);
  return true;
}

el('addAccountBtn').addEventListener('click', () => {
  const accounts = readAccounts();
  accounts.push({ name: '', sec_uid: '' });
  renderAccounts(accounts);
});

el('saveBtn').addEventListener('click', async () => {
  const errEl = el('errMsg');
  const savedEl = el('saved');
  errEl.style.display = 'none';
  savedEl.style.display = 'none';

  const numberError = validateNumbers();
  if (numberError) {
    errEl.textContent = numberError;
    errEl.style.display = 'inline';
    return;
  }

  const base = currentConfig || normalizeDouyinHotConfig({});
  const dashboardEnabled = el('dashboardEnabled').checked;
  const dashboardPermissionGranted = await syncDashboardPermission(dashboardEnabled);
  if (!dashboardPermissionGranted) {
    errEl.textContent = '未授予本地管理台访问权限，设置尚未保存';
    errEl.style.display = 'inline';
    return;
  }
  const config = normalizeDouyinHotConfig({
    ...base,
    appId: el('appId').value.trim(),
    appSecret: el('appSecret').value.trim(),
    baseToken: el('baseToken').value.trim(),
    tableId: el('tableId').value.trim(),
    scheduleHour: numVal('scheduleHour'),
    localDashboard: {
      enabled: dashboardEnabled,
    },
    keywordMode: {
      ...base.keywordMode,
      enabled: el('kwEnabled').checked,
      keywords: lines('kwKeywords'),
      limitPerKeyword: numVal('kwLimit'),
      maxAgeDays: numVal('kwMaxAge'),
      waitMs: numVal('kwWaitMs'),
      track: el('kwTrack').value.trim(),
      onlyNew: el('kwOnlyNew').checked,
    },
    accountMode: {
      ...base.accountMode,
      enabled: el('accEnabled').checked,
      videosPerAccount: numVal('accVideos'),
      track: el('accTrack').value.trim(),
      onlyNew: el('accOnlyNew').checked,
      accounts: readAccounts(),
    },
    searchMode: {
      ...base.searchMode,
      enabled: el('srchEnabled').checked,
      keywords: lines('srchKeywords'),
      videosPerKeyword: numVal('srchVideos'),
      sortBy: el('srchSortBy').value,
      track: el('srchTrack').value.trim(),
      onlyNew: el('srchOnlyNew').checked,
    },
  });

  const anyEnabled = config.keywordMode.enabled || config.accountMode.enabled || config.searchMode.enabled;
  if (!anyEnabled) {
    errEl.textContent = '提醒：三种模式都未启用，采集时不会有任何数据';
    errEl.style.display = 'inline';
  }

  currentConfig = config;
  await chrome.storage.local.set({ hotConfig: config });
  chrome.runtime.sendMessage({ type: 'SETUP_ALARM' });

  savedEl.style.display = 'inline';
  setTimeout(() => { savedEl.style.display = 'none'; }, 3000);
});

loadConfig();
