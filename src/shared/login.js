const OPENAI_LOGIN_HOSTS = ['auth.openai.com', 'auth0.openai.com'];
const LOGIN_HOSTS = [
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'signin.aws.amazon.com',
  ...OPENAI_LOGIN_HOSTS,
];
const CHATGPT_HOSTS = ['chatgpt.com', 'chat.openai.com'];
const CHATGPT_HOME = 'https://chatgpt.com/';
const CHATGPT_LOGIN = 'https://chatgpt.com/auth/login';
// サービス固有のホスト一覧だけに頼らず、一般的なログインと OAuth / SAML の入口を扱う。
// /docs/auth や /author など、通常のページの一部には一致させない。
const LOGIN_PATH =
  /^\/(?:(?:api|account|accounts|user|users|session|sessions|u)\/)?(?:auth|login|log-in|sign[-_]?in|oauth2?|oidc|saml2?|sso)(?:\/|$)/i;

function webUrl(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function authParams(params) {
  return (
    (params.has('client_id') && (params.has('redirect_uri') || params.has('response_type'))) ||
    (params.has('state') &&
      ['code', 'error', 'access_token', 'id_token'].some((key) => params.has(key))) ||
    params.get('error') === 'invalid_state' ||
    params.get('error_code') === 'invalid_state' ||
    params.has('SAMLRequest') ||
    params.has('SAMLResponse')
  );
}

function isLogin(url) {
  return (
    LOGIN_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)) ||
    LOGIN_PATH.test(url.pathname) ||
    authParams(url.searchParams) ||
    authParams(new URLSearchParams(url.hash.slice(1)))
  );
}

/**
 * 認証途中の URL を別タブへ移すと、state と Cookie が対応しないことがある。
 * 元のサイトから始め直す URL と、ログイン後にパネルで戻る URL を保持する。
 * context には前回の戻り値、通常ページからの遷移では { returnUrl: page.url } を渡す。
 */
export function getLoginRecovery(value, context = {}) {
  const url = webUrl(value);
  if (!url) return null;
  const previous = webUrl(context.returnUrl);
  // 認証サーバーの /error なども追跡する。元のサイトへ戻ったら通常のページに戻す。
  const continuing =
    previous && url.origin !== previous.origin && context.authOrigins?.includes(url.origin);
  if (!isLogin(url) && !continuing) return null;

  let site = previous && !isLogin(previous) ? previous : null;
  if (CHATGPT_HOSTS.includes(url.hostname) && !CHATGPT_HOSTS.includes(site?.hostname)) {
    site = webUrl(CHATGPT_HOME);
  }
  if (!site) {
    // 認証 URL を直接開いた場合は、callback の origin のみを使う。code/state は渡さない。
    const callback = webUrl(url.searchParams.get('redirect_uri'));
    const root = callback && webUrl(`${callback.origin}/`);
    if (root && !isLogin(root)) site = root;
  }
  if (!site) {
    site = webUrl(OPENAI_LOGIN_HOSTS.includes(url.hostname) ? CHATGPT_HOME : `${url.origin}/`);
  }
  return {
    tabUrl: CHATGPT_HOSTS.includes(site.hostname) ? CHATGPT_LOGIN : site.href,
    returnUrl: site.href,
    authOrigins: [...new Set([...(context.authOrigins ?? []), url.origin])],
  };
}
