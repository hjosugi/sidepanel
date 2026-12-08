import { blocksEmbedding } from './embedding.js';

// サイドパネル内のフレームはタブに属さない（tabId = -1）。読み取り専用で監視する。
const PANEL_FRAMES = {
  urls: ['<all_urls>'],
  types: ['sub_frame'],
  tabId: chrome.tabs.TAB_ID_NONE,
};

function isChallenge(headers = []) {
  return headers.some(
    (header) => header.name.toLowerCase() === 'cf-mitigated' && header.value === 'challenge',
  );
}

/**
 * ページ自身が始めた遷移（initiator がパネル以外）が、別のオリジンへリダイレクトするか。
 * iframe の中では、遷移を始めたページと別のサイトへ移るリクエストに SameSite=Lax / Strict の
 * Cookie が付かず、応答の Set-Cookie も保存されない。パネルから開き直せば通常のタブと同じになる。
 * 公開サフィックスの一覧は使えないので、同じサイトの別オリジンも対象にする（取り直すだけで害はない）。
 * POST のまま続く 307 / 308 は開き直せないので対象外。
 */
export function losesSiteCookies(details, panelOrigin) {
  const { initiator, redirectUrl, method, statusCode } = details;
  if (!initiator || initiator === 'null' || initiator === panelOrigin) return false;
  const nextMethod = statusCode === 307 || statusCode === 308 ? method : 'GET';
  if (nextMethod !== 'GET') return false;
  let target;
  try {
    target = new URL(redirectUrl);
  } catch {
    return false;
  }
  return /^https?:$/.test(target.protocol) && target.origin !== initiator;
}

/**
 * parentFrameId === 0 はパネル直下のフレーム（表示中のページ本体）、
 * それ以外はページの中に入れ子になったフレーム。
 */
export function watchPanelFrames({
  onNestedBlocked,
  onHttpError,
  onNetworkError,
  onRedirect,
  onCrossSiteRedirect,
}) {
  const panelOrigin = location.origin;
  // パネルから開き直したリクエスト。止めた側の中断やエラーはページに知らせない
  const restarted = new Set();
  const skip = (details) => restarted.has(details.requestId);

  // 302 の中間ページには tracker が入らないため、認証の遷移先をここで追跡する。
  chrome.webRequest.onBeforeRedirect.addListener((details) => {
    if (details.parentFrameId !== 0 || skip(details)) return;
    // 開き直した（true を返した）ときだけ、元のリクエストのその後を無視する
    if (
      losesSiteCookies(details, panelOrigin) &&
      onCrossSiteRedirect?.(details.url, details.redirectUrl)
    ) {
      restarted.add(details.requestId);
      return;
    }
    onRedirect?.(details.url, details.redirectUrl);
  }, PANEL_FRAMES);

  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.parentFrameId !== 0 && blocksEmbedding(details)) onNestedBlocked(details.url);
    },
    PANEL_FRAMES,
    ['responseHeaders'],
  );

  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (restarted.delete(details.requestId)) return;
      if (details.parentFrameId !== 0 || details.statusCode < 400) return;
      // Cloudflare のチャレンジは 403 で返るが、tracker がチャレンジとして知らせる。
      // HTTP エラーにすると、通過後に同じ URL が読み込まれても案内が消えない（#17）。
      if (isChallenge(details.responseHeaders)) return;
      onHttpError(details.url, details.statusCode);
    },
    PANEL_FRAMES,
    ['responseHeaders'],
  );

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    if (details.parentFrameId !== 0) return;
    if (restarted.delete(details.requestId)) return;
    onNetworkError(details.url);
  }, PANEL_FRAMES);
}
