import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./config.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(source, context);

const defaults = context.normalizeDouyinHotConfig({});
assert.equal(defaults.appId, '');
assert.equal(defaults.appSecret, '');
assert.equal(defaults.localDashboard.enabled, false);
assert.equal(defaults.scheduleHour, 7);

const normalized = context.normalizeDouyinHotConfig({
  scheduleHour: 99,
  unexpectedSetting: 'ignored',
  localDashboard: null,
  keywordMode: {
    keywords: [' 英语学习 ', '英语学习', ''],
    limitPerKeyword: 0,
  },
  accountMode: {
    accounts: [
      { name: '示例账号', url: 'https://www.douyin.com/user/sample-sec-uid' },
      { name: '重复账号', sec_uid: 'sample-sec-uid' },
    ],
  },
});
assert.equal(normalized.scheduleHour, 23);
assert.equal(normalized.unexpectedSetting, undefined);
assert.equal(normalized.localDashboard.enabled, false);
assert.deepEqual(Array.from(normalized.keywordMode.keywords), ['英语学习']);
assert.equal(normalized.keywordMode.limitPerKeyword, 1);
assert.equal(normalized.accountMode.accounts.length, 1);
assert.equal(normalized.accountMode.accounts[0].sec_uid, 'sample-sec-uid');

const missingCredentials = context.validateDouyinHotConfig(normalized);
assert.equal(missingCredentials.ok, false);
assert.ok(missingCredentials.issues.includes('缺少飞书 App ID'));
assert.ok(missingCredentials.issues.includes('缺少飞书 App Secret'));

const dashboardFallback = context.validateDouyinHotConfig({
  ...normalized,
  appId: 'example-app-id',
  baseToken: 'example-base-token',
  tableId: 'example-table-id',
  localDashboard: { enabled: true },
});
assert.equal(dashboardFallback.ok, true);
assert.ok(dashboardFallback.warnings.some(message => message.includes('本地管理台')));

console.log('config tests passed');
