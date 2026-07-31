import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./background.js', import.meta.url), 'utf8');
const start = source.indexOf('function extractAuthorNicknameFn(awemeId, pageTitle)');
const end = source.indexOf('function extractVideoDetailFn()', start);
assert.ok(start >= 0 && end > start, 'extractAuthorNicknameFn source not found');
const functionSource = source.slice(start, end);
const SAMPLE_SEC_UID = 'sample-sec-uid-0000000000';


function element({ text = '', attrs = {}, queries = {} } = {}) {
  return {
    innerText: text,
    href: attrs.href || '',
    getAttribute(name) { return attrs[name] ?? null; },
    querySelector(selector) { return queries[selector] ?? null; },
  };
}

function run({ scripts = [], containers = {}, semantic = {}, awemeId = '123', pageTitle = '' }) {
  const context = {
    URL,
    location: { href: 'https://www.douyin.com/video/123' },
    document: {
      querySelectorAll(selector) {
        return selector === 'script' ? scripts : [];
      },
      querySelector(selector) {
        return containers[selector] ?? semantic[selector] ?? null;
      },
    },
  };
  vm.runInNewContext(
    `${functionSource}; result = extractAuthorNicknameFn(${JSON.stringify(awemeId)}, ${JSON.stringify(pageTitle)});`,
    context,
  );
  return context.result;
}

const authorName = element({ text: '碎碎念念的English-corner' });
const topic = element({ text: '#四六级 #英语学习' });
const authorLink = element({
  text: '#四六级\n碎碎念念的English-corner',
  attrs: { href: `https://www.douyin.com/user/${SAMPLE_SEC_UID}` },
  queries: {
    '[data-e2e="user-info-name"]': authorName,
    'h1, h2, strong': topic,
    'h2, [class*="name"], [class*="Name"], span': topic,
  },
});

// 旧兜底会直接取链接中的第一个通用 span，因此在这个 DOM 中得到话题。
const legacyName = authorLink.querySelector('h2, [class*="name"], [class*="Name"], span')?.innerText || '';
assert.equal(legacyName, '#四六级 #英语学习');
const authorContainer = element();
authorContainer.querySelectorAll = () => [authorLink];
assert.equal(run({
  containers: { '[data-e2e="video-author"]': authorContainer },
}), '碎碎念念的English-corner');

const topicOnlyLink = element({
  text: '#高效学习',
  attrs: { href: `https://www.douyin.com/user/${SAMPLE_SEC_UID}` },
});
const descriptionContainer = element();
descriptionContainer.querySelectorAll = () => [topicOnlyLink];
assert.equal(run({ containers: { '[data-e2e="video-desc"]': descriptionContainer } }), '');

assert.equal(run({
  semantic: {
    '[data-e2e="author-name"]': element({ text: '@DOU+上热门' }),
  },
  pageTitle: '四级备考攻略 @DOU+上热门 @抖音小助手',
}), '');

assert.equal(run({
  semantic: {
    '[data-e2e="author-name"]': element({ text: '#四六级备考' }),
  },
}), '');

const structuredScript = element({
  text: JSON.stringify({
    aweme_detail: {
      aweme_id: '123',
      desc: '四级备考攻略 @DOU+上热门',
      author: { nickname: '真实英语老师', sec_uid: SAMPLE_SEC_UID },
    },
  }),
});
structuredScript.textContent = structuredScript.innerText;
structuredScript.id = '__INITIAL_STATE__';
assert.equal(run({
  scripts: [structuredScript],
  pageTitle: '四级备考攻略 @DOU+上热门',
}), '真实英语老师');

console.log('background nickname extraction tests passed');

const sanitizeStart = source.indexOf("function sanitizeNickname(value, title = '', verified = false)");
const sanitizeEnd = source.indexOf('function toFeishuFields(', sanitizeStart);
assert.ok(sanitizeStart >= 0 && sanitizeEnd > sanitizeStart, 'sanitizeNickname source not found');
const sanitizeContext = {};
const sanitizeSource = source.slice(sanitizeStart, sanitizeEnd);
vm.runInNewContext(`${sanitizeSource}; sanitize = sanitizeNickname;`, sanitizeContext);
assert.equal(
  sanitizeContext.sanitize('@DOU+上热门', '四级备考攻略 @DOU+上热门 @抖音小助手'),
  '',
);
assert.equal(
  sanitizeContext.sanitize('@抖音小助手', '四级备考攻略'),
  '',
);
assert.equal(
  sanitizeContext.sanitize('#四六级备考', '四级备考攻略'),
  '',
);
assert.equal(
  sanitizeContext.sanitize('@真实英语老师', '四级备考攻略 #四六级'),
  '@真实英语老师',
);
assert.equal(
  sanitizeContext.sanitize('真实英语老师', '四级备考攻略 @真实英语老师'),
  '',
);
assert.equal(
  sanitizeContext.sanitize('真实英语老师', '四级备考攻略 @真实英语老师', true),
  '真实英语老师',
);

console.log('background final nickname guard tests passed');

const apiStart = source.indexOf('async function fetchAwemeDetailFn(awemeId)');
const apiEnd = source.indexOf('function extractVideoDetailFn()', apiStart);
assert.ok(apiStart >= 0 && apiEnd > apiStart, 'fetchAwemeDetailFn source not found');
const apiSource = source.slice(apiStart, apiEnd);

const apiContext = {
  performance: {
    getEntriesByType() {
      return [{
        name: 'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=123&msToken=signed',
      }];
    },
  },
  fetch: async () => ({
    ok: true,
    json: async () => ({
      aweme_detail: {
        aweme_id: '123',
        desc: '四级备考攻略 @DOU+上热门',
        create_time: 1780680000,
        author: {
          nickname: '真实英语老师',
          sec_uid: SAMPLE_SEC_UID,
        },
        statistics: {
          digg_count: 100,
          comment_count: 20,
          collect_count: 30,
          share_count: 40,
        },
        video: { duration: 65000 },
      },
    }),
  }),
};
vm.runInNewContext(`${apiSource}; fetchDetail = fetchAwemeDetailFn;`, apiContext);
const apiResult = await apiContext.fetchDetail('123');
assert.equal(apiResult.nickname, '真实英语老师');
assert.equal(apiResult.sec_uid, SAMPLE_SEC_UID);
assert.equal(apiResult.duration, 65);

console.log('background official detail API tests passed');
