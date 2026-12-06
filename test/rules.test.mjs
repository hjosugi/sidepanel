import './chrome-stub.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { buildRules, cacheBypassRule, RULE_IDS } = await import('../src/background/rules.js');

test('every rule only targets panel frames', () => {
  for (const rule of buildRules()) {
    assert.deepEqual(rule.condition.resourceTypes, ['sub_frame']);
    assert.deepEqual(rule.condition.tabIds, [-1]);
    assert.ok(RULE_IDS.includes(rule.id), `rule ${rule.id} is listed in RULE_IDS`);
  }
});

const mobileRule = (settings) => buildRules(settings).find((rule) => rule.id === 10);

test('desktop layout sends no mobile UA unless a site is switched to mobile', () => {
  assert.equal(mobileRule(), undefined);
  assert.equal(mobileRule({ layout: 'desktop', desktopHosts: ['a.com'] }), undefined);
  const rule = mobileRule({ layout: 'desktop', mobileHosts: ['x.com'] });
  assert.deepEqual(rule.condition.requestDomains, ['x.com']);
});

test('mobile layout sends the mobile UA except to desktop hosts', () => {
  const rule = mobileRule({ layout: 'mobile', desktopHosts: ['reddit.com'] });
  assert.equal(rule.condition.requestDomains, undefined);
  assert.ok(rule.condition.excludedRequestDomains.includes('reddit.com'));
});

test('Cloudflare challenge frames never get the mobile UA (#17)', () => {
  for (const settings of [
    { layout: 'mobile' },
    { layout: 'mobile', desktopHosts: ['chatgpt.com'] },
    { layout: 'desktop', mobileHosts: ['chatgpt.com'] },
  ]) {
    assert.ok(
      mobileRule(settings).condition.excludedRequestDomains.includes('challenges.cloudflare.com'),
    );
  }
});

test('hard reload asks every panel request to skip the cache', () => {
  const rule = cacheBypassRule();
  assert.ok(RULE_IDS.includes(rule.id));
  assert.ok(!buildRules({ layout: 'mobile' }).some((item) => item.id === rule.id));
  assert.deepEqual(rule.condition, { tabIds: [-1] });
  assert.deepEqual(
    rule.action.requestHeaders.map((header) => [header.header, header.value]),
    [
      ['cache-control', 'no-cache'],
      ['pragma', 'no-cache'],
    ],
  );
});

test('CSP is only removed when it contains frame-ancestors', () => {
  const rule = buildRules().find((item) => item.id === 2);
  assert.deepEqual(rule.condition.responseHeaders, [
    { header: 'content-security-policy', values: ['*frame-ancestors*'] },
  ]);
});
