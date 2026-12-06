import { DEFAULT_SEARCH_ENGINE, SEARCH_ENGINES } from './urls.js';
import { DEFAULT_ZOOM, isZoomLevel } from './zoom.js';

// 設定はバックグラウンドと共有するため chrome.storage.local、
// パネル内の一時状態は localStorage に保存する。
// 壊れた JSON で起動が止まらないよう、読み込みはすべて失敗時に既定値へ落とす。

const LOCAL = typeof localStorage !== 'undefined' ? localStorage : null;

export const DEFAULT_SETTINGS = {
  searchEngine: DEFAULT_SEARCH_ENGINE,
  // パネルの既定の表示。サイトごとの例外は、既定と逆の側のリストに入れる
  layout: 'desktop',
  desktopHosts: [],
  mobileHosts: [],
  // フレームの中かどうかで表示を変えるサイト。unframe.js を入れる
  unframedHosts: ['claude.ai'],
  maxPages: 3,
  pins: [],
  startup: 'last',
  startUrl: '',
  // パネル内のページの倍率。siteZoom はホスト名 → 倍率（既定と違うサイトだけ）
  zoom: DEFAULT_ZOOM,
  siteZoom: {},
};
export const MAX_PAGES = 5;
export const MAX_PINS = 40;
export const MAX_SITE_ZOOM = 200;
export const LAYOUTS = ['desktop', 'mobile'];
/** パネルを開いたときに表示するもの: 前回のページ / 一覧 / startUrl */
export const STARTUPS = ['last', 'list', 'url'];

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

function cleanHosts(value) {
  const hosts = Array.isArray(value) ? value : [];
  return [
    ...new Set(
      hosts
        .filter((host) => typeof host === 'string')
        .map((host) => host.trim().toLowerCase())
        .filter((host) => HOST.test(host)),
    ),
  ];
}

function httpUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function cleanPins(value) {
  const pins = [];
  const seen = new Set();
  for (const pin of Array.isArray(value) ? value : []) {
    const url = httpUrl(pin?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    pins.push({ url, name: typeof pin.name === 'string' ? pin.name.trim().slice(0, 200) : '' });
    if (pins.length === MAX_PINS) break;
  }
  return pins;
}

function cleanSiteZoom(value) {
  const entries = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(
    Object.entries(entries)
      .filter(([host, level]) => HOST.test(host) && isZoomLevel(level))
      .slice(-MAX_SITE_ZOOM),
  );
}

/** 保存値が壊れていても、使える形に揃えて返す。 */
export function normalizeSettings(raw) {
  // mobileUA は 1.6 までの既定（モバイル表示）の設定。既定をデスクトップ表示に変えたので読まない
  const { mobileUA: _legacy, ...saved } = raw && typeof raw === 'object' ? raw : {};
  const maxPages = Number.parseInt(saved.maxPages, 10);
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    searchEngine: SEARCH_ENGINES.has(saved.searchEngine)
      ? saved.searchEngine
      : DEFAULT_SEARCH_ENGINE,
    layout: LAYOUTS.includes(saved.layout) ? saved.layout : DEFAULT_SETTINGS.layout,
    desktopHosts: cleanHosts(saved.desktopHosts),
    mobileHosts: cleanHosts(saved.mobileHosts),
    // 一度も保存していなければ既定のサイトを使う。空にした場合は空のまま
    unframedHosts: cleanHosts(
      Array.isArray(saved.unframedHosts) ? saved.unframedHosts : DEFAULT_SETTINGS.unframedHosts,
    ),
    maxPages: Number.isFinite(maxPages)
      ? Math.min(MAX_PAGES, Math.max(1, maxPages))
      : DEFAULT_SETTINGS.maxPages,
    pins: cleanPins(saved.pins),
    startup: STARTUPS.includes(saved.startup) ? saved.startup : DEFAULT_SETTINGS.startup,
    startUrl: httpUrl(saved.startUrl),
    zoom: isZoomLevel(saved.zoom) ? saved.zoom : DEFAULT_ZOOM,
    siteZoom: cleanSiteZoom(saved.siteZoom),
  };
}

function listed(hosts, host) {
  return hosts.some((saved) => host === saved || host.endsWith(`.${saved}`));
}

/** このサイトをモバイル表示にするか。既定の表示と、既定と逆にするサイトのリストで決まる */
export function isMobileHost(settings, host) {
  if (!host) return false;
  return settings.layout === 'mobile'
    ? !listed(settings.desktopHosts, host)
    : listed(settings.mobileHosts, host);
}

/** サイトの表示を切り替える設定の差分。既定と同じ表示に戻すときはリストから外す */
export function layoutPatch(settings, host, mobile) {
  const key = settings.layout === 'mobile' ? 'desktopHosts' : 'mobileHosts';
  const exception = mobile !== (settings.layout === 'mobile');
  const rest = settings[key].filter((saved) => host !== saved && !host.endsWith(`.${saved}`));
  return { [key]: exception ? [...rest, host] : rest };
}

export async function getSettings() {
  try {
    const { settings } = await chrome.storage.local.get('settings');
    return normalizeSettings(settings);
  } catch {
    return normalizeSettings();
  }
}

export function setSettings(patch) {
  // 別のウィンドウのパネルや設定画面も同じ設定オブジェクトを更新する。
  return navigator.locks.request('sidepanel-settings', async () => {
    const current = await getSettings();
    const changes = typeof patch === 'function' ? patch(current) : patch;
    const next = normalizeSettings({ ...current, ...changes });
    try {
      await chrome.storage.local.set({ settings: next });
    } catch {
      // 保存できなくても表示だけは続ける
    }
    return next;
  });
}

export function reorderPins(pins, sourceUrl, targetUrl) {
  const from = pins.findIndex((pin) => pin.url === sourceUrl);
  const to = pins.findIndex((pin) => pin.url === targetUrl);
  if (from < 0 || to < 0 || from === to) return pins;
  const next = [...pins];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function readLocal(key, fallback) {
  if (!LOCAL) return fallback;
  try {
    const raw = LOCAL.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeLocal(key, value) {
  if (!LOCAL) return;
  try {
    LOCAL.setItem(key, JSON.stringify(value));
  } catch {
    // ストレージが満杯・無効でも動作は続ける
  }
}
