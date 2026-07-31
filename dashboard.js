(function () {
  const DASHBOARD_ORIGIN = 'http://127.0.0.1:8765';
  const TOOL_ID = 'douyin-hot';
  const SECRET_CACHE_KEY = '_remoteAppSecret';

  function isDashboardEnabled(config) {
    return config?.localDashboard?.enabled === true;
  }

  async function dashboardRequest(path, options, config) {
    if (!isDashboardEnabled(config)) return null;
    try {
      const response = await fetch(`${DASHBOARD_ORIGIN}${path}`, options);
      return response.ok ? response : null;
    } catch (_) {
      return null;
    }
  }

  async function reportToDashboard(config, status, message, records = 0) {
    await dashboardRequest(`/api/extensions/${TOOL_ID}/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, message, records }),
    }, config);
  }

  async function sendDashboardHeartbeat(config) {
    if (!isDashboardEnabled(config)) return;
    const manifest = chrome.runtime.getManifest();
    await dashboardRequest(`/api/extensions/${TOOL_ID}/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dashboard_tool_id: TOOL_ID,
        name: manifest.name,
        description: manifest.description,
        browser: 'chrome',
        trigger_time: `${String(config.scheduleHour).padStart(2, '0')}:00`,
      }),
    }, config);
  }

  async function fetchDashboardAppSecret(config) {
    if (!isDashboardEnabled(config)) return null;
    const response = await dashboardRequest(`/api/extensions/${TOOL_ID}/config`, undefined, config);
    if (response) {
      try {
        const { app_secret: appSecret } = await response.json();
        if (appSecret) {
          await chrome.storage.local.set({ [SECRET_CACHE_KEY]: appSecret });
          return appSecret;
        }
      } catch (_) {}
    }
    const cached = await chrome.storage.local.get(SECRET_CACHE_KEY);
    return cached[SECRET_CACHE_KEY] || null;
  }

  globalThis.DOUYIN_HOT_DASHBOARD_ORIGIN = DASHBOARD_ORIGIN;
  globalThis.isDouyinHotDashboardEnabled = isDashboardEnabled;
  globalThis.reportToDashboard = reportToDashboard;
  globalThis.sendDashboardHeartbeat = sendDashboardHeartbeat;
  globalThis.fetchDashboardAppSecret = fetchDashboardAppSecret;
})();
