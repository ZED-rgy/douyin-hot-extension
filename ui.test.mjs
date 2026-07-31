import assert from 'node:assert/strict';
import fs from 'node:fs';

const popupHtml = fs.readFileSync(new URL('./popup.html', import.meta.url), 'utf8');
const popupJs = fs.readFileSync(new URL('./popup.js', import.meta.url), 'utf8');
const optionsHtml = fs.readFileSync(new URL('./options.html', import.meta.url), 'utf8');
const optionsJs = fs.readFileSync(new URL('./options.js', import.meta.url), 'utf8');

assert.match(popupHtml, /<script src="config\.js"><\/script>/);
assert.match(popupHtml, /id="saveRunBtn"/);
assert.match(popupHtml, /id="stopBtn"/);
assert.match(popupJs, /validateDouyinHotConfig\(config\)/);

assert.match(optionsHtml, /id="dashboardEnabled"/);
assert.match(optionsHtml, /<script src="dashboard\.js"><\/script>/);
assert.match(optionsJs, /chrome\.permissions\.request/);
assert.match(optionsJs, /localDashboard:\s*\{/);

console.log('UI wiring tests passed');
