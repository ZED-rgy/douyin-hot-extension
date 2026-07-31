let currentConfig = null;

const el = id => document.getElementById(id);

function sendMessage(message) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response || { ok: true });
      }
    });
  });
}

function setMessage(text, kind = '') {
  const node = el('message');
  node.textContent = text || '';
  node.className = `message ${kind}`.trim();
}

function linesFromTextarea(id) {
  return parseDouyinHotLines(el(id).value);
}

function setTextareaLines(id, values) {
  el(id).value = (values || []).join('\n');
}

function renderAccounts(accounts) {
  const list = el('accountList');
  list.innerHTML = '';
  const rows = accounts && accounts.length ? accounts : [{ name: '', sec_uid: '' }];
  for (const account of rows) {
    const row = document.createElement('div');
    row.className = 'account-row';
    row.innerHTML = `
      <input class="account-name" type="text" placeholder="账号名">
      <input class="account-sec" type="text" placeholder="主页链接或 sec_uid">
      <button class="icon-btn remove-account" type="button" title="删除账号">×</button>
    `;
    row.querySelector('.account-name').value = account.name || '';
    row.querySelector('.account-sec').value = account.sec_uid || account.url || '';
    row.querySelector('.remove-account').addEventListener('click', () => {
      row.remove();
      if (!list.querySelector('.account-row')) renderAccounts([]);
    });
    list.appendChild(row);
  }
}

function readAccounts() {
  return Array.from(document.querySelectorAll('.account-row')).map(row => ({
    name: row.querySelector('.account-name').value.trim(),
    sec_uid: extractDouyinSecUid(row.querySelector('.account-sec').value.trim()),
  })).filter(account => account.name || account.sec_uid);
}

function fillForm(config) {
  currentConfig = normalizeDouyinHotConfig(config);
  el('appId').value = currentConfig.appId;
  el('appSecret').value = currentConfig.appSecret || '';
  el('baseToken').value = currentConfig.baseToken;
  el('tableId').value = currentConfig.tableId;

  el('kwEnabled').checked = currentConfig.keywordMode.enabled;
  el('accEnabled').checked = currentConfig.accountMode.enabled;
  el('srchEnabled').checked = currentConfig.searchMode.enabled;
  el('onlyNew').checked = Boolean(
    currentConfig.keywordMode.onlyNew &&
    currentConfig.accountMode.onlyNew &&
    currentConfig.searchMode.onlyNew
  );

  el('track').value =
    currentConfig.searchMode.track ||
    currentConfig.accountMode.track ||
    currentConfig.keywordMode.track;
  el('scheduleHour').value = currentConfig.scheduleHour;
  el('limitCount').value = currentConfig.keywordMode.limitPerKeyword;
  el('sortBy').value = currentConfig.searchMode.sortBy;
  setTextareaLines('keywords', currentConfig.keywordMode.keywords.length
    ? currentConfig.keywordMode.keywords
    : currentConfig.searchMode.keywords);
  renderAccounts(currentConfig.accountMode.accounts);
}

function readForm() {
  const previous = currentConfig || normalizeDouyinHotConfig({});
  const keywords = linesFromTextarea('keywords');
  const track = el('track').value.trim();
  const limit = Number(el('limitCount').value);
  const onlyNew = el('onlyNew').checked;

  return normalizeDouyinHotConfig({
    ...previous,
    appId: el('appId').value.trim(),
    appSecret: el('appSecret').value.trim(),
    baseToken: el('baseToken').value.trim(),
    tableId: el('tableId').value.trim(),
    scheduleHour: Number(el('scheduleHour').value),
    keywordMode: {
      ...previous.keywordMode,
      enabled: el('kwEnabled').checked,
      keywords,
      limitPerKeyword: limit,
      track,
      onlyNew,
    },
    accountMode: {
      ...previous.accountMode,
      enabled: el('accEnabled').checked,
      videosPerAccount: limit,
      track,
      onlyNew,
      accounts: readAccounts(),
    },
    searchMode: {
      ...previous.searchMode,
      enabled: el('srchEnabled').checked,
      keywords,
      videosPerKeyword: limit,
      sortBy: el('sortBy').value,
      track,
      onlyNew,
    },
  });
}

async function saveConfig() {
  const config = readForm();
  currentConfig = config;
  const response = await sendMessage({ type: 'SAVE_CONFIG', config });
  if (!response.ok) {
    await chrome.storage.local.set({ hotConfig: config });
    await sendMessage({ type: 'SETUP_ALARM' });
  }
  return config;
}

function localHealth(config) {
  return validateDouyinHotConfig(config);
}

function renderHealth(health) {
  const list = el('healthList');
  list.innerHTML = '';
  const rows = [];
  if (health.ok) rows.push({ kind: 'ok', text: '基础配置已就绪，可以采集' });
  for (const issue of health.issues || []) rows.push({ kind: 'bad', text: issue });
  for (const warning of health.warnings || []) rows.push({ kind: 'warn', text: warning });
  if (!rows.length) rows.push({ kind: 'ok', text: '未发现配置问题' });
  for (const row of rows) {
    const node = document.createElement('div');
    node.className = `health-row ${row.kind}`;
    node.innerHTML = `<span class="dot"></span><span></span>`;
    node.querySelector('span:last-child').textContent = row.text;
    list.appendChild(node);
  }

  const pill = el('readyPill');
  pill.className = 'pill ' + (health.ok ? (health.warnings?.length ? 'warn' : 'ok') : 'bad');
  pill.textContent = health.ok ? (health.warnings?.length ? '可运行，有提醒' : '已就绪') : '需补配置';
}

function renderStatus(hotStatus) {
  const box = el('statusBox');
  const msg = el('statusMsg');
  const meta = el('statusMeta');
  const count = el('statusCount');
  const fill = el('progressFill');

  if (!hotStatus) {
    box.className = 'status';
    msg.textContent = '尚未运行';
    meta.textContent = '保存配置后可立即采集，也可以等每日定时任务自动运行。';
    count.textContent = '';
    fill.style.width = '0%';
    return;
  }

  box.className = `status ${hotStatus.state || ''}`.trim();
  msg.textContent = hotStatus.message || '状态未知';
  const progress = hotStatus.progress || {};
  const total = Number(progress.total || 0);
  const current = Number(progress.current || 0);
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  fill.style.width = hotStatus.state === 'done' ? '100%' : `${percent}%`;
  count.textContent = total > 0 ? `${current}/${total}` : '';

  const pieces = [];
  if (progress.mode) pieces.push(progress.mode);
  if (progress.collected != null) pieces.push(`已采 ${progress.collected} 条`);
  if (hotStatus.lastRun) pieces.push(`上次运行 ${new Date(hotStatus.lastRun).toLocaleString('zh-CN')}`);
  if (hotStatus.errors?.length) pieces.push(`错误：${hotStatus.errors.slice(0, 2).join('；')}`);
  meta.textContent = pieces.join(' · ');
}

async function refresh() {
  const { hotConfig, hotStatus } = await chrome.storage.local.get(['hotConfig', 'hotStatus']);
  if (!currentConfig) fillForm(hotConfig || {});
  renderStatus(hotStatus);

  const response = await sendMessage({ type: 'GET_HEALTH', config: readForm() });
  const health = response.ok ? response.health : localHealth(readForm());
  renderHealth(health);

  const running = hotStatus?.state === 'running';
  el('saveRunBtn').style.display = running ? 'none' : 'block';
  el('stopBtn').style.display = running ? 'block' : 'none';
}

async function autoResetStuck() {
  const { hotStatus } = await chrome.storage.local.get('hotStatus');
  if (hotStatus?.state === 'running') {
    const age = Date.now() - new Date(hotStatus.updatedAt || 0).getTime();
    if (age > 90 * 60 * 1000) {
      await chrome.storage.local.set({
        hotStatus: { state: 'error', message: '上次采集超时，已自动重置', lastRun: hotStatus.lastRun },
      });
    }
  }
}

el('addAccountBtn').addEventListener('click', () => {
  const accounts = readAccounts();
  accounts.push({ name: '', sec_uid: '' });
  renderAccounts(accounts);
});

el('saveBtn').addEventListener('click', async () => {
  await saveConfig();
  setMessage('配置已保存，定时任务已更新。', 'ok');
  await refresh();
});

el('saveRunBtn').addEventListener('click', async () => {
  const config = await saveConfig();
  const health = localHealth(config);
  if (!health.ok) {
    renderHealth(health);
    setMessage('还有必填配置未完成，先补齐后再采集。', 'bad');
    return;
  }
  setMessage('已启动采集，弹窗会持续刷新进度。', 'ok');
  await sendMessage({ type: 'RUN_NOW' });
  await refresh();
});

el('testBtn').addEventListener('click', async () => {
  const config = await saveConfig();
  setMessage('正在测试飞书连接...', '');
  const response = await sendMessage({ type: 'TEST_FEISHU', config });
  if (response.ok) {
    setMessage(`飞书连接正常，已读取 ${response.fieldCount || 0} 个字段。`, 'ok');
  } else {
    setMessage(response.error || '飞书连接测试失败。', 'bad');
  }
  await refresh();
});

el('stopBtn').addEventListener('click', async () => {
  const { hotCollectTabId } = await chrome.storage.local.get('hotCollectTabId');
  await chrome.storage.local.set({
    hotStatus: { state: 'error', message: '已手动停止', lastRun: new Date().toISOString() },
  });
  if (hotCollectTabId) chrome.tabs.remove(hotCollectTabId).catch(() => {});
  setMessage('已发送停止指令。', 'bad');
  await refresh();
});

el('optBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

autoResetStuck().then(refresh);
setInterval(refresh, 2000);
