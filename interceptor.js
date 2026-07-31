// 注入到 creator.douyin.com 指数搜索页（MAIN world，document_start）
// 同时 patch fetch 和 XMLHttpRequest，确保捕获 itemQuery API 响应
// creator.douyin.com 使用 Axios（基于 XHR），非 window.fetch
(function () {
  if (window.__DOUYIN_HOT_PATCHED__) return;
  window.__DOUYIN_HOT_PATCHED__ = true;
  window.__DOUYIN_HOT_CAPTURED__ = [];

  function tryCapture(url, getJson) {
    if (!String(url || '').includes('itemQuery')) return;
    getJson().then(function (data) {
      if (data) window.__DOUYIN_HOT_CAPTURED__.push({ url: String(url), data: data, ts: Date.now() });
    }).catch(function () {});
  }

  // ── Patch fetch ──
  var _origFetch = window.fetch;
  window.fetch = async function (input, init) {
    var resp = await _origFetch.call(this, input, init);
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    tryCapture(url, function () { return resp.clone().json(); });
    return resp;
  };

  // ── Patch XMLHttpRequest（Axios 默认使用 XHR）──
  var _origOpen = XMLHttpRequest.prototype.open;
  var _origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__captureUrl = url;
    return _origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    var url = xhr.__captureUrl;
    if (String(url || '').includes('itemQuery')) {
      xhr.addEventListener('load', function () {
        tryCapture(url, function () {
          return new Promise(function (resolve, reject) {
            try { resolve(JSON.parse(xhr.responseText)); }
            catch (e) { reject(e); }
          });
        });
      });
    }
    return _origSend.apply(this, arguments);
  };
})();
