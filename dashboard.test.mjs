import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./dashboard.js', import.meta.url), 'utf8');
const requests = [];
const storage = {};
const context = {
  fetch: async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      async json() {
        return { app_secret: 'secret-from-local-dashboard' };
      },
    };
  },
  chrome: {
    runtime: {
      getManifest() {
        return { name: 'Example extension', description: 'Example description' };
      },
    },
    storage: {
      local: {
        async set(values) {
          Object.assign(storage, values);
        },
        async get(key) {
          return { [key]: storage[key] };
        },
      },
    },
  },
};
vm.runInNewContext(source, context);

const disabled = { scheduleHour: 7, localDashboard: { enabled: false } };
await context.sendDashboardHeartbeat(disabled);
assert.equal(await context.fetchDashboardAppSecret(disabled), null);
assert.equal(requests.length, 0);

const enabled = { scheduleHour: 9, localDashboard: { enabled: true } };
await context.sendDashboardHeartbeat(enabled);
const secret = await context.fetchDashboardAppSecret(enabled);
assert.equal(secret, 'secret-from-local-dashboard');
assert.equal(storage._remoteAppSecret, 'secret-from-local-dashboard');
assert.equal(requests.length, 2);

const heartbeatBody = JSON.parse(requests[0].options.body);
assert.equal(heartbeatBody.trigger_time, '09:00');
assert.equal(heartbeatBody.app_id, undefined);
assert.equal(heartbeatBody.extension_path, undefined);

console.log('dashboard adapter tests passed');
