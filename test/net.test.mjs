import './chrome-stub.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { losesSiteCookies } from '../src/sidepanel/net.js';

const panel = 'chrome-extension://abcdefghijklmnop';
const redirect = (initiator, redirectUrl, extra = {}) =>
  losesSiteCookies({ initiator, redirectUrl, method: 'GET', statusCode: 302, ...extra }, panel);

test('a page-initiated redirect to another site is restarted from the panel', () => {
  assert.equal(
    redirect('https://accounts.google.com', 'https://auth.openai.com/callback?code=1'),
    true,
  );
  assert.equal(
    redirect('https://auth.openai.com', 'https://chatgpt.com/api/auth/callback/openai'),
    true,
  );
});

test('redirects within the same origin are left alone', () => {
  assert.equal(redirect('https://chatgpt.com', 'https://chatgpt.com/'), false);
});

test('navigations the panel started already carry the cookies', () => {
  assert.equal(redirect(panel, 'https://accounts.google.com/'), false);
  assert.equal(redirect(undefined, 'https://accounts.google.com/'), false);
  assert.equal(redirect('null', 'https://accounts.google.com/'), false);
});

test('POST that stays POST cannot be repeated from the panel', () => {
  const post = { method: 'POST' };
  assert.equal(redirect('https://a.example', 'https://b.example/', post), true);
  assert.equal(
    redirect('https://a.example', 'https://b.example/', { ...post, statusCode: 307 }),
    false,
  );
  assert.equal(
    redirect('https://a.example', 'https://b.example/', { ...post, statusCode: 308 }),
    false,
  );
});

test('only web URLs are opened', () => {
  assert.equal(redirect('https://a.example', 'myapp://callback'), false);
  assert.equal(redirect('https://a.example', 'not a url'), false);
});
