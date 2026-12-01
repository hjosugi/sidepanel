import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getLoginRecovery } from '../src/shared/login.js';

const home = 'https://chatgpt.com/';
const login = 'https://chatgpt.com/auth/login';
const source = 'https://app.example/workspace?view=1#inbox';

function checkRecovery(value, context, tabUrl, returnUrl = tabUrl) {
  const recovery = getLoginRecovery(value, context);
  assert.ok(recovery, value);
  assert.equal(recovery.tabUrl, tabUrl, value);
  assert.equal(recovery.returnUrl, returnUrl, value);
  return recovery;
}

test('ChatGPT and directly restored OpenAI errors start a fresh sign-in', () => {
  for (const url of [
    `${login}?state=expired`,
    'https://chatgpt.com/api/auth/callback/google?code=used&state=expired',
    'https://chat.openai.com/auth/error?error=invalid_state',
    'https://auth.openai.com/log-in?state=expired',
    'https://auth.openai.com/u/error?error=invalid_state',
    'https://auth0.openai.com/authorize?state=expired',
  ]) {
    checkRecovery(url, undefined, login, home);
  }
});

test('ChatGPT retains the conversation across identity providers and callbacks', () => {
  const conversation = 'https://chatgpt.com/c/conversation-id';
  let context = { returnUrl: conversation };
  for (const url of [
    'https://chatgpt.com/api/auth/signin',
    'https://auth.openai.com/log-in?state=old',
    'https://accounts.google.com/o/oauth2/auth?state=old',
    'https://auth.openai.com/u/error?error=invalid_state',
    'https://chatgpt.com/api/auth/callback/google?code=used&state=old',
  ]) {
    context = checkRecovery(url, context, login, conversation);
  }
  assert.equal(getLoginRecovery(conversation, context), null);
});

test('shared OpenAI authentication retains the originating product', () => {
  const platform = 'https://platform.openai.com/';
  checkRecovery('https://auth.openai.com/log-in?state=old', { returnUrl: platform }, platform);
  checkRecovery(login, { returnUrl: source }, login, home);
});

test('Google, Microsoft, Apple and AWS restart at their originating site', () => {
  for (const host of [
    'accounts.google.com',
    'login.microsoftonline.com',
    'login.live.com',
    'appleid.apple.com',
    'signin.aws.amazon.com',
  ]) {
    checkRecovery(`https://${host}/login?state=old`, { returnUrl: source }, source);
  }
});

test('common login routes work without a site-specific host list', () => {
  for (const url of [
    'https://claude.ai/login',
    'https://github.com/login/oauth/authorize?state=old',
    'https://app.example/sign-in',
    'https://app.example/users/sign_in',
    'https://app.example/accounts/login',
    'https://app.example/api/auth/callback/provider?code=used',
    'https://tenant.example/oauth2/v2.0/authorize',
    'https://tenant.example/saml/login',
    'https://tenant.example/sso',
  ]) {
    checkRecovery(url, { returnUrl: source }, source);
  }
});

test('OAuth and SAML parameters identify custom authentication endpoints', () => {
  for (const suffix of [
    '?client_id=app&redirect_uri=https%3A%2F%2Fapp.example%2Fcallback',
    '?client_id=app&response_type=code',
    '?code=used&state=expired',
    '?error=access_denied&state=expired',
    '?error_code=invalid_state',
    '?error=invalid_state',
    '?SAMLRequest=sample&RelayState=expired',
    '?SAMLResponse=sample',
    '#access_token=sample&state=expired',
    '#id_token=sample&state=expired',
  ]) {
    checkRecovery(`https://tenant.example/custom${suffix}`, { returnUrl: source }, source);
  }
});

test('provider error pages retain the source through a multi-provider round trip', () => {
  let context = { returnUrl: source };
  for (const url of [
    'https://tenant.example/oauth/authorize?client_id=app&response_type=code',
    'https://accounts.google.com/selectaccount',
    'https://tenant.example/provider-error',
    'https://app.example/custom-callback?code=used&state=expired',
  ]) {
    context = checkRecovery(url, context, source);
  }
  assert.equal(getLoginRecovery(source, context), null);
  assert.equal(getLoginRecovery('https://unrelated.example/article', context), null);
});

test('direct authentication URLs use a clean callback origin or site home', () => {
  checkRecovery(
    'https://tenant.example/authorize?client_id=app&redirect_uri=https%3A%2F%2Fapp.example%2Fcallback%3Fcode%3Dused',
    undefined,
    'https://app.example/',
  );
  checkRecovery('https://app.example/login?state=expired', undefined, 'https://app.example/');
  checkRecovery(
    'https://accounts.google.com/login?state=expired',
    undefined,
    'https://accounts.google.com/',
  );
  checkRecovery(
    'https://tenant.example/oauth/authorize?redirect_uri=javascript%3Aalert(1)',
    undefined,
    'https://tenant.example/',
  );
});

test('ordinary URLs, documentation and lookalike hosts do not become login pages', () => {
  for (const url of [
    home,
    source,
    'https://chatgpt.com/c/conversation-id',
    'https://example.com/docs/auth/login',
    'https://example.com/author',
    'https://example.com/?state=California',
    'https://example.com/?code=discount',
    'https://example.com/?next=https://auth.openai.com/',
    'https://auth.openai.com.example.com/',
    'https://accounts.google.com.example.com/',
    'https://auth.openai.com@example.com/',
    'ftp://auth.openai.com/',
    'javascript:alert(1)',
    'not a URL',
    '',
  ]) {
    assert.equal(getLoginRecovery(url, { returnUrl: source }), null, url);
  }
});

test('invalid, credential-bearing and transient source URLs are not reused', () => {
  for (const returnUrl of [
    'javascript:alert(1)',
    'https://user:password@example.com/',
    'https://auth.openai.com/log-in?state=old',
    'https://accounts.google.com/o/oauth2/auth?state=old',
    'https://example.com/callback?code=used&state=old',
  ]) {
    checkRecovery('https://auth.openai.com/u/error', { returnUrl }, login, home);
  }
});
