import assert from 'node:assert/strict';
import fs from 'node:fs';

const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));

assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.background.service_worker, 'background.js');
assert.equal(manifest.action.default_popup, 'popup.html');
assert.ok(manifest.host_permissions.includes('https://www.douyin.com/*'));
assert.ok(manifest.host_permissions.includes('https://open.feishu.cn/*'));
assert.ok(!manifest.host_permissions.some(origin => origin.includes('127.0.0.1')));
assert.ok(manifest.optional_host_permissions.includes('http://127.0.0.1:8765/*'));

console.log('manifest tests passed');
