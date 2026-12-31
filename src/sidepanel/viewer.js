import { setCacheBypass } from '../background/rules.js';
import { getLang, LANGS, setLang, t } from '../shared/i18n.js';
import { getLoginRecovery } from '../shared/login.js';
import {
  isMobileHost,
  layoutPatch,
  MAX_PINS,
  normalizeSettings,
  reorderPins,
  setSettings,
  writeLocal,
} from '../shared/store.js';
import { displayUrl, hostOf, matchPin } from '../shared/urls.js';
import { stepZoom, ZOOM_LEVELS, zoomFor, zoomPercent } from '../shared/zoom.js';
import { createAddressBar } from './address.js';
import { createCookieBridge } from './cookies.js';
import { createDock } from './dock.js';
import { watchPanelFrames } from './net.js';

// 強制再読み込みの間、パネルのリクエストに no-cache を付けておく時間。
// 読み込み後に遅れて取得するスクリプト（claude.ai の分割されたスクリプトなど）も対象にする
const CACHE_BYPASS_AFTER_LOAD = 8000;
const CACHE_BYPASS_MAX = 30000;
// 古い文書を外してから作り直すまでの間。0 だとメモリ上のスクリプトが使われた（100ms で取り直した）
const HARD_RELOAD_GAP = 500;
const IDLE_DELAY = 5 * 60 * 1000;
const RELOAD_TIMEOUT = 1500;

// 許可先を書かないと最初の src のオリジンだけに渡り、フレーム内で別のサイトへ移ると
// （chatgpt.com → auth.openai.com など）コピーなどが使えなくなる。* で移動先にも渡す
const ALLOW = [
  'autoplay',
  'clipboard-read',
  'clipboard-write',
  'encrypted-media',
  'fullscreen',
  'picture-in-picture',
  'microphone',
  'camera',
  'geolocation',
  'display-capture',
  'web-share',
  'screen-wake-lock',
  'storage-access',
  'publickey-credentials-get',
  'publickey-credentials-create',
]
  .map((feature) => `${feature} *`)
  .join('; ');

export function createViewer({
  settings: initialSettings,
  tabs,
  onListShown,
  onListHidden,
  onLanguageChange,
  onSearchEngineChange,
}) {
  const frames = document.getElementById('frames');
  const q = document.getElementById('q');
  const pin = document.getElementById('pin');
  const notice = document.getElementById('notice');
  const noticeText = document.getElementById('notice-text');
  const noticeOpen = document.getElementById('notice-open');
  const noticeDesktop = document.getElementById('notice-desktop');
  const noticeClose = document.getElementById('notice-close');
  const menu = document.getElementById('menu');
  const back = document.getElementById('back');
  const fwd = document.getElementById('fwd');
  const reload = document.getElementById('reload');
  const hardReload = document.getElementById('hard-reload');
  const popout = document.getElementById('popout');
  const moveToTab = document.getElementById('move-to-tab');
  const closeTab = document.getElementById('menu-close-page');
  const suspendOthers = document.getElementById('suspend-others');
  const suspendDialog = document.getElementById('suspend-dialog');
  const replaceDialog = document.getElementById('replace-dialog');
  const actionError = document.getElementById('action-error');
  const ua = document.getElementById('ua');
  const langButton = document.getElementById('lang');
  const langValue = document.getElementById('lang-value');
  const overflow = document.getElementById('overflow');
  const overflowMenu = document.getElementById('overflow-menu');
  const zoomOut = document.getElementById('zoom-out');
  const zoomIn = document.getElementById('zoom-in');
  const zoomReset = document.getElementById('zoom-reset');

  let settings = initialSettings;
  const pages = new Map();
  const cookieBridge = createCookieBridge({ getPages: () => pages.values() });
  let activeId = null;
  let nextId = 1;
  let clock = 0;
  let busyTimer;
  let bypassTimer;

  setLang(settings.lang ?? getLang());

  function active() {
    return pages.get(activeId) ?? null;
  }

  function isListOpen() {
    return document.body.classList.contains('list');
  }

  function setBusy(on) {
    clearTimeout(busyTimer);
    document.body.classList.toggle('busy', on);
    if (on) busyTimer = setTimeout(() => document.body.classList.remove('busy'), 15000);
    announce(on ? t('status.loading') : '');
  }

  function announce(message) {
    const status = document.getElementById('status');
    if (status) status.textContent = message;
  }

  function pageText(page) {
    return page.title || page.name || displayUrl(page.url) || t('page.untitled');
  }

  const address = createAddressBar({
    input: document.getElementById('address'),
    getSearchEngine: () => settings.searchEngine,
    onOpen: (url) => openUrl(url, '', { force: true }),
  });

  const dock = createDock({
    element: document.getElementById('dock'),
    onSelectPage: selectPage,
    onOpenPin: (item) => openUrl(item.url, item.name),
    onClosePage: closePage,
    onTogglePin: togglePin,
    onNewTab: () => showList(true),
    async onMovePin(from, to) {
      settings = await setSettings(({ pins }) => ({ pins: reorderPins(pins, from, to) }));
      updateDock();
    },
  });

  function updateAddress() {
    const page = active();
    address.update(page?.url ?? '');
    if (page) page.iframe.title = pageText(page) || t('app.name');
  }

  function updateDock() {
    suspendOthers.hidden = ![...pages.values()].some((page) => page !== active() && page.iframe);
    dock.render({
      pins: settings.pins,
      pages: [...pages.values()],
      current: isListOpen() ? null : active(),
      label: pageText,
    });
  }

  function isMobileLayout(page) {
    return isMobileHost(settings, hostOf(page.url));
  }

  function updateHistory(page) {
    back.disabled = !page?.canGoBack;
    fwd.disabled = !page?.canGoForward;
  }

  function updateToolbar() {
    address.updateLabels();
    const page = active();
    updateHistory(page);
    reload.disabled = !page;
    hardReload.disabled = !page;
    popout.disabled = !page;
    moveToTab.disabled = !page || page.moving;
    moveToTab.title = t(page?.edited ? 'tab.keepEdits' : 'tab.move');
    moveToTab.setAttribute('aria-label', moveToTab.title);
    closeTab.disabled = !page;
    // ボタンは押したときの表示（切り替え先）を示す
    ua.disabled = !page || !hostOf(page.url);
    const target = page && isMobileLayout(page) ? 'desktop' : 'mobile';
    ua.dataset.target = target;
    const uaLabel = t(`${target}.label`);
    ua.title = uaLabel;
    ua.setAttribute('aria-label', uaLabel);
    const pinned = Boolean(
      page && matchPin(settings.pins, page.loginRecovery?.returnUrl || page.url),
    );
    pin.disabled = !page || (!pinned && settings.pins.length >= MAX_PINS);
    pin.setAttribute('aria-pressed', String(pinned));
    pin.title = t(pinned ? 'pin.remove' : 'pin.add');
    pin.setAttribute('aria-label', pin.title);
    const listOpen = isListOpen();
    // 表示するページがなければ一覧は閉じられない
    menu.disabled = listOpen && !page;
    menu.setAttribute('aria-expanded', String(listOpen));
    menu.title = t(listOpen ? 'list.close' : 'list.open');
    menu.setAttribute('aria-label', menu.title);
    if (langValue.textContent !== getLang().toUpperCase())
      langValue.textContent = getLang().toUpperCase();
    langButton.setAttribute('aria-label', `${t('lang.label')}: ${getLang().toUpperCase()}`);
    updateZoomControls();
  }

  function pageZoom(page) {
    return zoomFor(hostOf(page.url), settings);
  }

  // iframe の CSS zoom はブラウザのズームと同じく、ページの表示幅と devicePixelRatio を変える
  function applyZoom(page) {
    if (!page.iframe) return;
    const level = pageZoom(page);
    page.iframe.style.zoom = level === 1 ? '' : String(level);
  }

  function updateZoomControls() {
    const page = active();
    const level = page ? pageZoom(page) : settings.zoom;
    if (zoomReset.textContent !== zoomPercent(level)) zoomReset.textContent = zoomPercent(level);
    zoomReset.title = t('zoom.reset', { percent: zoomPercent(settings.zoom) });
    zoomReset.setAttribute(
      'aria-label',
      `${t('zoom.label')} ${zoomPercent(level)}. ${zoomReset.title}`,
    );
    zoomReset.disabled = !page || level === settings.zoom;
    zoomOut.disabled = !page || level === ZOOM_LEVELS[0];
    zoomIn.disabled = !page || level === ZOOM_LEVELS.at(-1);
  }

  /** 表示中のサイトの倍率を変えて覚える。既定と同じならサイトごとの設定を消す */
  async function setSiteZoom(level) {
    const page = active();
    const host = page && hostOf(page.url);
    if (!host) return;
    const siteZoom = { ...settings.siteZoom };
    if (level === settings.zoom) delete siteZoom[host];
    else siteZoom[host] = level;
    settings = await setSettings({ siteZoom });
    for (const other of pages.values()) applyZoom(other);
    updateZoomControls();
    announce(`${t('zoom.label')} ${zoomPercent(level)}`);
  }

  function updateNotice() {
    const page = active();
    const kind = page?.notice;
    if (!kind) {
      notice.hidden = true;
      return;
    }
    notice.hidden = false;
    const params = kind === 'http' ? { status: page.httpStatus ?? '' } : {};
    // Cloudflare のチャレンジはモバイル UA では通らない（#17）。デスクトップ表示への切り替えを案内する
    const mobileChallenge = kind === 'challenge' && isMobileLayout(page);
    noticeText.textContent = t(
      mobileChallenge ? 'notice.challengeMobile' : `notice.${kind}`,
      params,
    );
    noticeDesktop.hidden = !mobileChallenge;
    noticeOpen.hidden = kind === 'unsupported';
  }

  function setNotice(page, kind, extra = {}) {
    page.notice = kind;
    page.httpStatus = extra.status;
    if (page === active()) updateNotice();
  }

  function clearNotice(page) {
    page.notice = null;
    if (page === active()) updateNotice();
  }

  function saveLast(page) {
    writeLocal('last', { url: page.loginRecovery?.returnUrl || page.url, name: page.name });
  }

  function cancelIdle(page) {
    clearTimeout(page.idleTimer);
    page.idleRequest = null;
  }

  function background(page) {
    clearTimeout(page.reloadTimer);
    page.iframe.hidden = true;
    if (page.edited) return;
    // 休止は表示を離れるたびに一度だけ照会する。無応答ならそのまま残す。
    page.idleTimer = setTimeout(() => {
      if (page === active() || !page.iframe || page.notice || page.pendingUrl) return;
      page.idleRequest = page.lastUsed;
      postToPage(page, { type: 'command', command: 'check-idle', request: page.idleRequest });
    }, IDLE_DELAY);
  }

  function releaseFrame(page) {
    cancelIdle(page);
    clearTimeout(page.reloadTimer);
    page.iframe?.remove();
    page.iframe = null;
    page.edited = false;
    page.pendingUrl = '';
    page.pendingKind = '';
    page.bypassingCache = false;
  }

  function setActive(page, rebuild = false) {
    actionError.hidden = true;
    cancelIdle(page);
    if (!page.iframe) {
      navigate(page, page.loginRecovery?.returnUrl || page.url, page.name);
      rebuild = true;
    }
    const previous = active();
    if (previous && previous !== page) background(previous);
    activeId = page.id;
    page.lastUsed = ++clock;
    if (page.iframe.hidden) page.iframe.hidden = false;
    updateAddress();
    updateToolbar();
    updateNotice();
    if (rebuild) updateDock();
    else dock.setCurrent(isListOpen() ? null : page);
    saveLast(page);
  }

  function selectPage(page, rebuild = false) {
    if (isListOpen()) {
      onListHidden();
      document.body.classList.remove('list');
    }
    setActive(page, rebuild);
    page.iframe.focus({ preventScroll: true });
  }

  function evict(page) {
    releaseFrame(page);
    pages.delete(page.id);
    if (page.id === activeId) activeId = null;
  }

  function closePage(page) {
    beforeReplace(page, 'tab.close', () => removePage(page));
  }

  function removePage(page) {
    actionError.hidden = true;
    const wasActive = page.id === activeId;
    evict(page);
    if (!wasActive) {
      updateDock();
      return;
    }
    const next = [...pages.values()]
      .filter((p) => p.iframe)
      .sort((a, b) => b.lastUsed - a.lastUsed)[0];
    if (next) {
      setActive(next, true);
      return;
    }
    writeLocal('last', null);
    setBusy(false);
    updateAddress();
    updateNotice();
    showList(true);
  }

  // 入力の保存状況は外から分からない。上限を下げても、入力を検知した文書は
  // 利用者が閉じるまで残す。現在のページを置き換えるのは上限 1 の場合だけ。
  function trimPages(limit) {
    const count = pages.size - limit;
    if (count <= 0) return true;
    const pool = [...pages.values()]
      .filter((page) => !page.edited && (page.id !== activeId || limit === 0))
      .sort((a, b) => Number(!!a.iframe) - Number(!!b.iframe) || a.lastUsed - b.lastUsed);
    if (pool.length < count) {
      showActionError('tab.limit');
      return false;
    }
    for (const page of pool.slice(0, count)) evict(page);
    return true;
  }

  function createFrame(page) {
    const iframe = document.createElement('iframe');
    iframe.allow = ALLOW;
    iframe.title = t('app.name');
    iframe.hidden = true;
    iframe.addEventListener('load', () => {
      if (page.iframe !== iframe) return;
      clearTimeout(page.reloadTimer);
      iframe.classList.add('loaded');
      if (page === active()) setBusy(false);
      if (page.bypassingCache) {
        page.bypassingCache = false;
        scheduleCacheBypassEnd(CACHE_BYPASS_AFTER_LOAD);
      }
    });
    return iframe;
  }

  function createPage() {
    if (!trimPages(settings.maxPages - 1)) return null;
    const page = {
      id: nextId++,
      iframe: null,
      url: '',
      name: '',
      title: '',
      canGoBack: false,
      canGoForward: false,
      lastUsed: 0,
      notice: null,
      httpStatus: null,
      failedUrl: '',
      pendingUrl: '',
      pendingKind: '',
      loginRecovery: null,
      bypassingCache: false,
    };
    pages.set(page.id, page);
    return page;
  }

  function reusablePage(url) {
    let target;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    for (const page of pages.values()) {
      let current;
      try {
        current = new URL(page.loginRecovery?.returnUrl || page.url);
      } catch {
        continue;
      }
      if (current.origin === target.origin) return page;
    }
    return null;
  }

  function shouldNavigate(page, url) {
    try {
      const target = new URL(url);
      const current = new URL(page.url);
      const normalize = (value) => value.replace(/\/$/, '') || '/';
      const targetPath = normalize(target.pathname);
      const currentPath = normalize(current.pathname);
      if (target.href.replace(/#.*$/, '') === current.href.replace(/#.*$/, '')) return false;
      if (targetPath === '/') return false;
      if (currentPath.startsWith(targetPath)) {
        return (
          targetPath === currentPath && Boolean(target.search) && target.search !== current.search
        );
      }
      return true;
    } catch {
      return true;
    }
  }

  function navigate(page, url, name = '') {
    clearTimeout(page.reloadTimer);
    page.iframe ??= createFrame(page);
    page.url = url;
    page.name = name;
    page.title = '';
    page.loginRecovery = getLoginRecovery(url);
    page.notice = page.loginRecovery ? 'login' : null;
    page.httpStatus = null;
    page.failedUrl = '';
    page.pendingUrl = '';
    page.pendingKind = '';
    page.canGoBack = false;
    page.canGoForward = false;
    page.iframe.classList.remove('loaded');
    applyZoom(page);
    page.iframe.src = url;
    page.iframe.title = t('app.name');
    // about:blank の読み込みを挟まないよう src を決めてから挿入する。
    if (!page.iframe.isConnected) frames.append(page.iframe);
    setBusy(true);
  }

  function beforeReplace(page, action, proceed) {
    if (!page.edited) return proceed();
    if (replaceDialog.open) return;
    const frame = page.iframe;
    const url = page.url;
    replaceDialog.querySelector('p').textContent = t('tab.discard', { name: pageText(page) });
    replaceDialog.querySelector('[value="replace"]').textContent = t(action);
    // close は次の確認を開いた後に届くことがある。操作はこのフォームの
    // submit で確定し、前のダイアログの返り値を次の操作には使わない。
    replaceDialog.onsubmit = (event) => {
      event.preventDefault();
      replaceDialog.close();
      replaceDialog.onsubmit = null;
      if (event.submitter?.value !== 'replace' || page.iframe !== frame || page.url !== url) return;
      page.edited = false;
      proceed();
    };
    replaceDialog.oncancel = () => {
      replaceDialog.onsubmit = null;
    };
    replaceDialog.showModal();
  }

  /** force は同じサイトでも指定されたパス・クエリ・ハッシュへ移動する。完全一致なら入力中の内容を残す。 */
  function openUrl(url, name = '', { force = false } = {}) {
    if (!/^https?:/i.test(url)) {
      if (/^javascript:/i.test(url)) {
        const page = active();
        if (page) {
          setNotice(page, 'unsupported');
        } else {
          notice.hidden = false;
          noticeText.textContent = t('notice.unsupported');
          noticeOpen.hidden = true;
        }
        return;
      }
      chrome.tabs.create({ url }).catch(() => {});
      return;
    }

    const page = reusablePage(url) ?? createPage();
    if (!page) return;
    const retry = force && (page.failedUrl || page.loginRecovery);
    const move = page.url !== url && (force || page.loginRecovery || shouldNavigate(page, url));
    if (!page.url || retry || move) {
      beforeReplace(page, 'tab.replace', () => {
        navigate(page, url, name);
        selectPage(page, true);
      });
      return;
    }
    if (name && name !== page.name) {
      page.name = name;
      dock.updateLabel(page, pageText(page));
    }
    selectPage(page);
  }

  function showList(on) {
    if (!active()) on = true;
    if (!on && isListOpen()) onListHidden();
    actionError.hidden = true;
    document.body.classList.toggle('list', on);
    updateToolbar();
    if (!active()) updateDock();
    else dock.setCurrent(on ? null : active());
    if (on) {
      q.focus();
      q.select();
      onListShown?.();
    } else {
      active()?.iframe.focus();
    }
  }

  function toggleList() {
    showList(!isListOpen());
  }

  function command(name) {
    const page = active();
    if (!page) return;
    postToPage(page, { type: 'command', command: name });
  }

  function scheduleCacheBypassEnd(delay) {
    clearTimeout(bypassTimer);
    bypassTimer = setTimeout(() => {
      for (const page of pages.values()) page.bypassingCache = false;
      setCacheBypass(false).catch(() => {});
    }, delay);
  }

  /**
   * Shift+再読み込みと同じく、キャッシュを使わずに読み直す。サイトの更新後に古いスクリプトが
   * 残って読み込めないとき用。同じ文書の再読み込みはメモリキャッシュから返るので、iframe を作り直す
   */
  async function hardReloadActive() {
    closeMenu();
    const page = active();
    if (!page) return;
    try {
      await setCacheBypass(true);
    } catch {
      reloadActive();
      return;
    }
    if (page !== active()) {
      scheduleCacheBypassEnd(0);
      return;
    }
    page.bypassingCache = true;
    clearTimeout(page.reloadTimer);
    scheduleCacheBypassEnd(CACHE_BYPASS_MAX);
    const url = page.loginRecovery?.returnUrl || page.url;
    // 古い文書が残っている間は、新しい文書も同じスクリプトをメモリから使ってしまう。
    // 先に空にして外し、少し待ってから作り直す
    const old = page.iframe;
    old.src = 'about:blank';
    setBusy(true);
    await new Promise((resolve) => setTimeout(resolve, HARD_RELOAD_GAP));
    if (pages.get(page.id) !== page || page.iframe !== old || old.src !== 'about:blank') return;
    // src を入れてから DOM に置く（先に置くと about:blank の load で no-cache を早く外してしまう）
    old.remove();
    page.iframe = null;
    navigate(page, url, page.name);
    if (page === active()) setActive(page, true);
    else updateDock();
    announce(t('reload.hard'));
  }

  function reloadActive() {
    const page = active();
    if (!page) return;
    if (page.loginRecovery) {
      navigate(page, page.loginRecovery.returnUrl, page.name);
      setActive(page, true);
    } else if (page.notice === 'http' || page.notice === 'error') {
      page.iframe.src = page.url;
      setBusy(true);
      clearNotice(page);
    } else {
      // クラッシュしたフレームでは postMessage が届かない。利用者が再読み込みを
      // 求めたときだけ、受信確認が来なければ最後に通知された URL で作り直す。
      clearTimeout(page.reloadTimer);
      page.reloadTimer = setTimeout(() => {
        if (active() !== page || page.loginRecovery) return;
        releaseFrame(page);
        setActive(page, true);
      }, RELOAD_TIMEOUT);
      command('reload');
    }
  }

  /**
   * ページが別のサイトへ移る遷移を、パネルから始め直す。iframe の中のページが始めた遷移では
   * SameSite=Lax / Strict の Cookie が送られず保存もされないが、パネルが始めた遷移では
   * リダイレクトの先まで通常のタブと同じく扱われる（tracker.js の handOff）。
   */
  function navigateFrame(page, url, { replace = false } = {}) {
    if (!/^https?:/i.test(url)) return;
    page.pendingUrl = url;
    page.pendingKind = '';
    try {
      const frameLocation = page.iframe.contentWindow.location;
      if (replace) frameLocation.replace(url);
      else frameLocation.href = url;
    } catch {
      page.iframe.src = url;
    }
  }

  function handlePage(page, data) {
    if (data.type === 'edited') {
      // 戻る操作で復元されたフォームには input が届かない。文書が変わっても
      // タブの入力フラグは、破棄を確認した時かフレームを外した時まで残す。
      page.edited = true;
      cancelIdle(page);
      if (page === active()) updateToolbar();
      return;
    }
    if (data.type === 'idle') {
      if (
        page !== active() &&
        page.idleRequest != null &&
        data.request === page.idleRequest &&
        data.url === page.url &&
        !page.notice &&
        !page.pendingUrl &&
        !page.moving
      ) {
        releaseFrame(page);
        updateDock();
      }
      return;
    }
    if (
      data.type === 'reloading' ||
      data.type === 'loading' ||
      data.type === 'navigating' ||
      data.type === 'open'
    ) {
      clearTimeout(page.reloadTimer);
      page.idleRequest = null;
    }
    if (data.type === 'navigating') {
      page.pendingUrl = data.url || '';
      page.pendingKind = data.kind || '';
      return;
    }
    if (data.type === 'open') {
      navigateFrame(page, String(data.url), { replace: Boolean(data.replace) });
      return;
    }
    if (data.type === 'page') {
      if (data.initial && hostOf(data.url) === 'www.youtube.com') {
        postToPage(page, { type: 'skip-transitions' });
      }
      page.pendingUrl = '';
      page.pendingKind = '';
      const url = data.url || page.url;
      const urlChanged = url !== page.url;
      const title = data.title || '';
      const titleChanged = title !== page.title;
      if (urlChanged) {
        page.loginRecovery = getLoginRecovery(url, page.loginRecovery || { returnUrl: page.url });
        page.url = url;
      }
      page.title = title;
      const historyChanged =
        page.canGoBack !== Boolean(data.canGoBack) ||
        page.canGoForward !== Boolean(data.canGoForward);
      page.canGoBack = Boolean(data.canGoBack);
      page.canGoForward = Boolean(data.canGoForward);
      const kind = page.loginRecovery ? 'login' : data.challenge ? 'challenge' : null;
      if (kind && page.notice !== kind) setNotice(page, kind);
      // 403 などのエラーページ自体が読み込まれた場合は表示を残す
      else if (!kind && page.notice && page.failedUrl !== page.url) clearNotice(page);
      if (urlChanged) {
        applyZoom(page);
        updateDock();
      } else if (titleChanged) {
        dock.updateLabel(page, pageText(page));
      }
      if (page !== active()) return;
      if (urlChanged) {
        updateAddress();
        updateToolbar();
        saveLast(page);
      } else {
        if (titleChanged) page.iframe.title = pageText(page);
        if (historyChanged) updateHistory(page);
      }
      return;
    }
    if (data.type === 'loading') {
      page.iframe.classList.remove('loaded');
      if (page === active()) setBusy(true);
      return;
    }
    if (data.type === 'loaded') {
      page.iframe.classList.add('loaded');
      if (page === active()) setBusy(false);
    }
  }

  addEventListener('message', (event) => {
    for (const page of pages.values()) {
      if (page.iframe && page.iframe.contentWindow === event.source) {
        const data = event.data;
        if (data?.__sidepanel !== 1) return;
        if (cookieBridge.handle(event, page)) return;
        handlePage(page, data);
        return;
      }
    }
  });

  function pageForUrl(url) {
    return (
      [...pages.values()].find(
        (page) =>
          page.iframe && (page.url === url || page.failedUrl === url || page.pendingUrl === url),
      ) ?? null
    );
  }

  function postToPage(page, message) {
    if (!page.iframe) return;
    try {
      page.iframe.contentWindow.postMessage({ __sidepanel: 1, ...message }, '*');
    } catch {
      // フレームがまだない
    }
  }

  watchPanelFrames({
    onRedirect(from, to) {
      const page = pageForUrl(from);
      if (page) handlePage(page, { type: 'page', url: to });
    },
    // 同じサイトのリンクから別のサイトへ 302 した遷移（Google → auth.openai.com など）は
    // tracker では止められないので、リダイレクト先をパネルから開き直す
    onCrossSiteRedirect(from, to) {
      const page = pageForUrl(from);
      if (!page || page.pendingKind === 'traverse') return false;
      const replace = page.pendingKind === 'replace' || page.pendingKind === 'reload';
      handlePage(page, { type: 'page', url: to });
      navigateFrame(page, to, { replace });
      return true;
    },
    onNestedBlocked(url) {
      for (const page of pages.values()) postToPage(page, { type: 'nested-blocked', url });
    },
    onHttpError(url, status) {
      const page = pageForUrl(url);
      if (!page) return;
      if (page.url !== url) handlePage(page, { type: 'page', url });
      page.failedUrl = url;
      page.url = url;
      setNotice(page, page.loginRecovery ? 'login' : 'http', { status });
      if (page === active()) setBusy(false);
    },
    onNetworkError(url) {
      const page = pageForUrl(url);
      if (!page) return;
      if (page.url !== url) handlePage(page, { type: 'page', url });
      page.failedUrl = url;
      setNotice(page, page.loginRecovery ? 'login' : 'error');
      if (page === active()) setBusy(false);
    },
  });

  menu.addEventListener('click', toggleList);

  async function togglePin(page, current) {
    if (!current && !page) return;
    const pin = current ?? { url: page.loginRecovery?.returnUrl || page.url, name: pageText(page) };
    settings = await setSettings(({ pins }) => {
      if (current) return { pins: pins.filter((item) => item.url !== pin.url) };
      if (pins.length >= MAX_PINS || matchPin(pins, pin.url)) return {};
      return { pins: [...pins, pin] };
    });
    updateToolbar();
    updateDock();
    if (current || matchPin(settings.pins, pin.url)) {
      announce(t(current ? 'pin.removed' : 'pin.added'));
    }
  }

  pin.addEventListener('click', () => {
    const page = active();
    if (page) togglePin(page, matchPin(settings.pins, page.loginRecovery?.returnUrl || page.url));
  });

  const openOptions = () => chrome.runtime.openOptionsPage().catch(() => {});
  document.getElementById('settings').addEventListener('click', openOptions);

  // ⋯ メニュー。項目を選んだら閉じる（ズームは続けて押せるよう開いたまま）
  const closeMenu = () => {
    if (overflowMenu.matches(':popover-open')) overflowMenu.hidePopover();
  };
  overflowMenu.addEventListener('toggle', (event) => {
    overflow.setAttribute('aria-expanded', String(event.newState === 'open'));
  });
  // パネル内のページを押すとフォーカスが iframe に移る。そのクリックは popover に届かない
  addEventListener('blur', closeMenu);
  document.getElementById('menu-settings').addEventListener('click', () => {
    closeMenu();
    openOptions();
  });
  zoomIn.addEventListener('click', () => {
    const page = active();
    if (page) setSiteZoom(stepZoom(pageZoom(page), 1));
  });
  zoomOut.addEventListener('click', () => {
    const page = active();
    if (page) setSiteZoom(stepZoom(pageZoom(page), -1));
  });
  zoomReset.addEventListener('click', () => setSiteZoom(settings.zoom));
  back.addEventListener('click', () => command('back'));
  fwd.addEventListener('click', () => command('forward'));
  function requestReload(hard) {
    closeMenu();
    const page = active();
    if (!page) return;
    beforeReplace(page, hard ? 'reload.hard' : 'reload.confirm', () => {
      if (page !== active()) return;
      if (hard) hardReloadActive();
      else reloadActive();
    });
  }
  reload.addEventListener('click', (event) => requestReload(event.shiftKey));
  hardReload.addEventListener('click', () => requestReload(true));
  function showActionError(key) {
    actionError.dataset.i18n = key;
    actionError.textContent = t(key);
    actionError.hidden = false;
  }
  q.addEventListener('input', () => {
    actionError.hidden = true;
  });

  async function openCurrentTab() {
    closeMenu();
    const tab = await tabs.current();
    if (tab) openUrl(tab.url, tab.title, { force: true });
    else showActionError('tab.unavailable');
  }
  document.getElementById('current-tab').addEventListener('click', openCurrentTab);
  document.getElementById('menu-current-tab').addEventListener('click', openCurrentTab);
  suspendOthers.addEventListener('click', () => {
    closeMenu();
    const names = [...pages.values()]
      .filter((page) => page !== active() && page.edited)
      .map((page) => pageText(page));
    const edits = document.getElementById('suspend-edits');
    edits.hidden = !names.length;
    edits.textContent = names.length ? t('tab.suspendEdits', { names: names.join(', ') }) : '';
    suspendDialog.returnValue = '';
    suspendDialog.showModal();
  });
  suspendDialog.addEventListener('close', () => {
    if (suspendDialog.returnValue !== 'suspend') return;
    for (const page of pages.values()) {
      if (page === active() || !page.iframe) continue;
      releaseFrame(page);
    }
    updateDock();
  });
  closeTab.addEventListener('click', () => {
    closeMenu();
    const page = active();
    if (page) closePage(page);
  });

  async function openInBrowser(move) {
    closeMenu();
    const page = active();
    if (!page || page.moving) return;
    const url = page.url;
    const tabUrl = page.loginRecovery?.tabUrl || url;
    actionError.hidden = true;
    if (move) {
      page.moving = true;
      updateToolbar();
    }
    try {
      await tabs.open(tabUrl);
      if (move && !page.edited && pages.has(page.id) && page.url === url) closePage(page);
    } catch {
      showActionError('tab.openFailed');
    } finally {
      if (move) {
        page.moving = false;
        updateToolbar();
      }
    }
  }
  moveToTab.addEventListener('click', () => openInBrowser(true));
  popout.addEventListener('click', () => openInBrowser(false));
  noticeOpen.addEventListener('click', () => openInBrowser(false));
  noticeClose.addEventListener('click', () => {
    const page = active();
    if (page) clearNotice(page);
  });

  async function setLayout(page, mobile) {
    const host = hostOf(page.url);
    if (!host || isMobileHost(settings, host) === mobile) return;
    settings = await setSettings((current) => layoutPatch(current, host, mobile));
    await chrome.runtime.sendMessage({ type: 'settings-changed' }).catch(() => {});
    updateToolbar();
    updateNotice();
    if (page === active() && hostOf(page.url) === host) reloadActive();
  }

  noticeDesktop.addEventListener('click', () => {
    const page = active();
    if (page) beforeReplace(page, 'tab.changeLayout', () => setLayout(page, false));
  });

  ua.addEventListener('click', () => {
    const page = active();
    if (page) beforeReplace(page, 'tab.changeLayout', () => setLayout(page, !isMobileLayout(page)));
  });

  // オプションページや別ウィンドウのパネルで変わった設定を反映する
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const previousEngine = settings.searchEngine;
    settings = normalizeSettings(changes.settings.newValue);
    if (settings.lang && settings.lang !== getLang()) {
      setLang(settings.lang);
      onLanguageChange?.();
    } else if (settings.searchEngine !== previousEngine) {
      onSearchEngineChange?.();
    }
    trimPages(settings.maxPages);
    for (const page of pages.values()) applyZoom(page);
    updateToolbar();
    updateNotice();
    updateDock();
  });

  langButton.addEventListener('click', async () => {
    closeMenu();
    const lang = setLang(LANGS[(LANGS.indexOf(getLang()) + 1) % LANGS.length]);
    settings = await setSettings({ lang });
    updateToolbar();
    updateNotice();
    onLanguageChange?.();
  });

  addEventListener('keydown', (event) => {
    if (suspendDialog.open || replaceDialog.open || event.isComposing) return;
    const key = event.key.toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    // ブラウザと同じく Ctrl+L / Alt+D でアドレス欄へ（パネルにフォーカスがあるとき）
    if ((mod && !event.altKey && key === 'l') || (event.altKey && !mod && key === 'd')) {
      event.preventDefault();
      address.focus();
      return;
    }
    // F5 / Ctrl+R はパネル自体ではなく表示中のページを読み直す。Shift を付けると強制再読み込み
    if ((event.key === 'F5' && !mod && !event.altKey) || (mod && !event.altKey && key === 'r')) {
      if (!active()) return;
      event.preventDefault();
      requestReload(event.shiftKey);
      return;
    }
    // ブラウザと同じ Ctrl + / Ctrl - / Ctrl 0 で、表示中のサイトの倍率を変える。
    // 日本語配列では + が ; のキーにあり、Chrome も Ctrl ; で拡大する
    const zoomKey = { '=': 1, '+': 1, ';': 1, '-': -1, 0: 0 }[event.key];
    if (mod && !event.altKey && active() && zoomKey !== undefined) {
      event.preventDefault();
      setSiteZoom(zoomKey ? stepZoom(pageZoom(active()), zoomKey) : settings.zoom);
      return;
    }
    // メニューが開いていれば、Esc はメニューを閉じるだけにする
    if (event.key !== 'Escape' || !isListOpen() || overflowMenu.matches(':popover-open')) return;
    if (q.value) {
      q.value = '';
      q.dispatchEvent(new Event('input'));
      q.focus();
    } else {
      showList(false);
    }
  });

  return {
    openUrl,
    showList,
    toggleList,
    isListOpen,
    updateLanguage() {
      updateAddress();
      updateToolbar();
      updateNotice();
      updateDock();
    },
    get settings() {
      return settings;
    },
  };
}
