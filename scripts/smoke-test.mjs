import {
  Cdp,
  closeTarget,
  extensionUrls,
  launchBrave,
  listTargets,
  newTab,
  waitFor,
} from './cdp.mjs';
import { startServer } from './server.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const server = await startServer();
// EXTENSION_DIR で展開済みの配布 zip を検証できる（CI はこちらを使う）
const brave = await launchBrave(
  process.env.EXTENSION_DIR ?? new URL('..', import.meta.url).pathname,
  { extraArgs: ['--host-resolver-rules=MAP www.google.com ~NOTFOUND, MAP www.bing.com ~NOTFOUND'] },
);
let panel;
let launcherPage;
const errors = [];

async function logs() {
  return (await fetch(`${server.base}/__log`)).json();
}

async function reset() {
  await fetch(`${server.base}/__reset`);
}

async function addBookmark(url, title) {
  await panel.evaluate(
    `chrome.bookmarks.create({ parentId: '1', title: ${JSON.stringify(title)}, url: ${JSON.stringify(url)} })`,
  );
  await sleep(250);
}

async function ensureList(open) {
  if ((await panel.evaluate('document.body.classList.contains("list")')) !== open) {
    await panel.evaluate('document.getElementById("menu").click()');
    await sleep(450);
  }
}

async function openBookmark(url) {
  await ensureList(true);
  const clicked = await panel.evaluate(`(() => {
    const a = [...document.querySelectorAll('.bm')].find((el) => el.href === ${JSON.stringify(url)});
    if (!a) return false;
    a.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`bookmark not found: ${url}`);
  await sleep(500);
}

/** 一覧の検索欄に入力する */
async function search(text) {
  await panel.evaluate(`(() => {
    const q = document.getElementById('q');
    q.value = ${JSON.stringify(text)};
    q.dispatchEvent(new Event('input'));
    q.focus();
  })()`);
}

async function submitAddress(text) {
  await panel.evaluate(`(() => {
    const address = document.getElementById('address');
    address.focus();
    address.value = ${JSON.stringify(text)};
    address.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
}

/** URL が prefix で始まるアイコンのバーの項目を押す */
async function clickDock(prefix) {
  const clicked = await panel.evaluate(`(() => {
    const item = [...document.querySelectorAll('#dock .dock-item')]
      .find((el) => el.dataset.url.startsWith(${JSON.stringify(prefix)}));
    item?.click();
    return Boolean(item);
  })()`);
  await sleep(300);
  return clicked;
}

async function tabAction(selector, action, keyboard = false) {
  return panel.evaluate(`(() => {
    const tab = document.querySelector(${JSON.stringify(selector)});
    if (!tab) return false;
    const event = ${keyboard}
      ? new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })
      : new MouseEvent('contextmenu', { bubbles: true, clientX: 30, clientY: 50 });
    tab.querySelector('.dock-open').dispatchEvent(event);
    const button = document.getElementById(${JSON.stringify(action)});
    if (!document.getElementById('dock-menu').matches(':popover-open') || button.disabled) return false;
    button.click();
    return true;
  })()`);
}

// 表示中のページのタイトル（iframe の title に入る）
async function title() {
  return panel.evaluate(`document.querySelector('#frames iframe:not([hidden])')?.title ?? ''`);
}

// 認証サービスへ接続せず、tracker が通知する複数サイトの URL 遷移を検証する。
async function reportPage(url) {
  await panel.evaluate(`dispatchEvent(new MessageEvent('message', {
    source: document.querySelector('#frames iframe:not([hidden])').contentWindow,
    data: { __sidepanel: 1, type: 'page', url: ${JSON.stringify(url)}, title: 'Sign in' },
  }))`);
}

async function openedUrls(buttonIds) {
  return panel.evaluate(`(async () => {
    const create = chrome.tabs.create;
    const urls = [];
    chrome.tabs.create = async ({ url }) => { urls.push(url); };
    try {
      for (const id of ${JSON.stringify(buttonIds)}) {
        document.getElementById(id).click();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      return urls;
    } finally {
      chrome.tabs.create = create;
    }
  })()`);
}

async function settingsValue(key) {
  return panel.evaluate(
    `chrome.storage.local.get('settings').then(({ settings }) => settings?.[${JSON.stringify(key)}])`,
  );
}

async function patchSettings(patch) {
  await panel.evaluate(`(async () => {
    const { settings = {} } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, ...${JSON.stringify(patch)} } });
    await chrome.runtime.sendMessage({ type: 'settings-changed' });
  })()`);
  await sleep(200);
}

try {
  const urls = await extensionUrls(brave.port);
  const launcher = await newTab(brave.port, urls.panel);
  const launcherTarget = await waitFor(async () => {
    const target = (await listTargets(brave.port)).find((item) => item.id === launcher.id);
    return target?.url.startsWith('chrome-extension://') && target.webSocketDebuggerUrl
      ? target
      : null;
  });
  launcherPage = await Cdp.connect(launcherTarget.webSocketDebuggerUrl);
  await waitFor(() => launcherPage.evaluate('Boolean(chrome.windows)'), { timeout: 5000 });
  await launcherPage.evaluate(
    '(async () => { const w = await chrome.windows.getCurrent(); await chrome.sidePanel.open({ windowId: w.id }); return w.id; })()',
  );

  const panelTarget = await waitFor(async () => {
    const list = await listTargets(brave.port);
    return list.find((target) => target.url === urls.panel && target.id !== launcher.id) ?? null;
  });
  panel = await Cdp.connect(panelTarget.webSocketDebuggerUrl);
  await panel.send('Runtime.enable');
  panel.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  panel.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type === 'error') errors.push(args.map((arg) => arg.value ?? arg.description).join(' '));
  });
  await waitFor(() => panel.evaluate('Boolean(document.getElementById("menu")?.title)'));
  await closeTarget(brave.port, launcher.id);
  launcherPage.close();
  launcherPage = null;
  await sleep(400);

  check('side panel opens', true);
  check(
    'default language is English',
    (await panel.evaluate('document.documentElement.lang')) === 'en',
  );
  check(
    'toolbar buttons have accessible names',
    await panel.evaluate(
      `(() => ['menu','back','fwd','reload','pin','address','popout','move-to-tab'].every((id) => document.getElementById(id).getAttribute('aria-label')))()`,
    ),
  );

  // The first root can be empty while a later root has bookmarks.
  const otherBookmark = await panel.evaluate(`(async () => {
    const [, other] = await chrome.bookmarks.getChildren('0');
    return chrome.bookmarks.create({ parentId: other.id, title: 'Other root', url: ${JSON.stringify(server.base)} });
  })()`);
  await waitFor(() =>
    panel.evaluate(`(() => {
      const folder = document.querySelector('#tree details[data-id="${otherBookmark.parentId}"]');
      if (!folder) return false;
      folder.open = true;
      return true;
    })()`),
  );
  check(
    'expanding a later root shows its own bookmarks',
    await waitFor(() =>
      panel.evaluate(`Boolean(document.querySelector('#tree .bm[data-id="${otherBookmark.id}"]'))`),
    ),
  );
  await panel.evaluate(`chrome.bookmarks.remove(${JSON.stringify(otherBookmark.id)})`);

  // #1 Sec-Fetch-Dest rewrite
  await reset();
  await addBookmark(`${server.base}/secfetch`, 'SecFetch');
  await openBookmark(`${server.base}/secfetch`);
  await waitFor(async () => (await title()) === 'SecFetch OK', { timeout: 5000 }).catch(() => {});
  const secfetchLogs = (await logs()).logs.filter((entry) => entry.path === '/secfetch');
  check(
    '#1 panel request succeeds with Sec-Fetch-Dest rewrite',
    (await title()) === 'SecFetch OK',
    `title=${await title()}`,
  );
  check(
    '#6 iframe allow includes microphone/camera/passkeys',
    await panel.evaluate(`(() => {
      const frame = document.querySelector('#frames iframe');
      return ['microphone', 'camera', 'publickey-credentials-get', 'publickey-credentials-create', 'storage-access']
        .every((name) => frame.allow.includes(name));
    })()`),
  );
  check(
    '#1 server sees Sec-Fetch-Dest: document and Sec-Fetch-Site: none',
    secfetchLogs.length > 0 &&
      secfetchLogs.at(-1).headers['sec-fetch-dest'] === 'document' &&
      secfetchLogs.at(-1).headers['sec-fetch-site'] === 'none',
    JSON.stringify(secfetchLogs.at(-1)?.headers),
  );

  // X-Frame-Options / frame-ancestors removal
  await addBookmark(`${server.base}/xfo`, 'XFO');
  await openBookmark(`${server.base}/xfo`);
  await waitFor(async () => (await title()) === 'XFO Page', { timeout: 5000 }).catch(() => {});
  check(
    '#1 X-Frame-Options page renders',
    (await title()) === 'XFO Page',
    `title=${await title()}`,
  );

  // #3 SPA URL/title tracking
  await addBookmark(`${server.base}/spa`, 'SPA');
  await openBookmark(`${server.base}/spa`);
  await waitFor(async () => (await title()) === 'SPA Next', { timeout: 5000 }).catch(() => {});
  check('#3 SPA title follows pushState', (await title()) === 'SPA Next', `title=${await title()}`);
  check(
    '#3 back button enabled after pushState',
    (await panel.evaluate('!document.getElementById("back").disabled')) === true,
  );

  await reset();
  await panel.evaluate('document.getElementById("reload").click()');
  await waitFor(async () => (await logs()).logs.some((entry) => entry.path === '/spa/next'), {
    timeout: 5000,
  }).catch(() => {});
  const reloaded = (await logs()).logs.some((entry) => entry.path === '/spa/next');
  check('#3/#15 reload uses the current SPA URL', reloaded);

  // 既定はデスクトップ表示。ツールバーのボタンでこのサイトだけモバイル表示にする
  await reset();
  await addBookmark(`${server.base}/ua-report`, 'UA');
  await openBookmark(`${server.base}/ua-report`);
  await waitFor(async () => (await logs()).reports.length > 0, { timeout: 5000 }).catch(() => {});
  const desktopUaLog = (await logs()).logs.filter((entry) => entry.path === '/ua-report').at(-1);
  check(
    'desktop layout is the default',
    Boolean(desktopUaLog) &&
      !desktopUaLog.headers['user-agent']?.includes('Android') &&
      !(await logs()).reports.at(-1)?.ua?.includes('Android'),
    desktopUaLog?.headers['user-agent'],
  );
  check(
    'layout button names the switch to mobile layout',
    await panel.evaluate(
      `(() => { const ua = document.getElementById('ua'); return !ua.disabled && ua.dataset.target === 'mobile' && ua.getAttribute('aria-label') === 'Switch this site to mobile layout'; })()`,
    ),
  );

  // #2 mobile UA / Client Hints
  await reset();
  await panel.evaluate('document.getElementById("ua").click()');
  await waitFor(async () => (await logs()).reports.length > 0, { timeout: 5000 }).catch(() => {});
  const uaLog = (await logs()).logs.filter((entry) => entry.path === '/ua-report').at(-1);
  const report = (await logs()).reports.at(-1);
  check(
    'layout button switches only this site to mobile layout',
    JSON.stringify(await settingsValue('mobileHosts')) === '["127.0.0.1"]' &&
      (await panel.evaluate('document.getElementById("ua").dataset.target')) === 'desktop',
    JSON.stringify(await settingsValue('mobileHosts')),
  );
  check(
    '#2 request headers use a mobile UA',
    uaLog?.headers['user-agent']?.includes('Android') &&
      uaLog?.headers['sec-ch-ua-mobile'] === '?1',
    uaLog?.headers['user-agent'],
  );
  check(
    '#2 navigator.userAgent / userAgentData are mobile',
    report?.ua?.includes('Android') && report?.mobile === 'true',
    JSON.stringify(report),
  );

  // #8 fallback on HTTP error
  await addBookmark(`${server.base}/error403`, 'Error');
  await openBookmark(`${server.base}/error403`);
  await sleep(1000);
  check(
    '#8 HTTP error shows fallback notice',
    await panel.evaluate(
      `!document.getElementById('notice').hidden && document.getElementById('notice-text').textContent.includes('403')`,
    ),
    await panel.evaluate('document.getElementById("notice-text").textContent'),
  );

  // #5 Cloudflare challenge fallback
  await addBookmark(`${server.base}/challenge`, 'Challenge');
  await openBookmark(`${server.base}/challenge`);
  await sleep(800);
  check(
    '#5 Cloudflare challenge shows fallback notice',
    await panel.evaluate(
      `!document.getElementById('notice').hidden && document.getElementById('notice-text').textContent.includes('Cloudflare')`,
    ),
    await panel.evaluate('document.getElementById("notice-text").textContent'),
  );

  // #17 challenges never pass with the mobile UA, so the notice offers desktop layout
  check(
    '#17 challenge in mobile layout offers desktop layout',
    await panel.evaluate('!document.getElementById("notice-desktop").hidden'),
  );
  await reset();
  await panel.evaluate('document.getElementById("notice-desktop").click()');
  await waitFor(async () => (await logs()).logs.some((entry) => entry.path === '/challenge'), {
    timeout: 5000,
  }).catch(() => {});
  const desktopLog = (await logs()).logs.filter((entry) => entry.path === '/challenge').at(-1);
  const mobileHosts = (await settingsValue('mobileHosts')) ?? [];
  check(
    '#17 desktop layout button reloads the page with a desktop UA',
    !mobileHosts.includes('127.0.0.1') &&
      Boolean(desktopLog) &&
      !desktopLog.headers['user-agent']?.includes('Android'),
    `${JSON.stringify(mobileHosts)} ${desktopLog?.headers['user-agent']}`,
  );
  await sleep(500);
  check(
    '#17 desktop layout hides the switch',
    await panel.evaluate('document.getElementById("notice-desktop").hidden'),
  );
  await panel.evaluate('document.getElementById("ua").click()');
  await sleep(800);

  // #17 the 403 challenge response is not an HTTP error, so the notice clears once it passes
  await addBookmark(`${server.base}/challenge?pass=1`, 'Challenge pass');
  await openBookmark(`${server.base}/challenge?pass=1`);
  await waitFor(async () => (await title()) === 'Passed', { timeout: 5000 }).catch(() => {});
  await sleep(300);
  check(
    '#17 notice clears after the challenge passes',
    (await title()) === 'Passed' &&
      (await panel.evaluate('document.getElementById("notice").hidden')),
    `title=${await title()}`,
  );

  // #7 nested iframe observation
  await reset();
  await addBookmark(`${server.base}/nested`, 'Nested');
  await openBookmark(`${server.base}/nested`);
  await sleep(1500);
  await sleep(1200);
  const frameTree = await panel.send('Page.getFrameTree');
  const frameUrls = [];
  (function walk(node) {
    frameUrls.push(node.frame.url);
    for (const child of node.childFrames ?? []) walk(child);
  })(frameTree.frameTree);
  check(
    '#7 nested frame that would be blocked is removed',
    !frameUrls.some((url) => url.includes('/xfo')),
    frameUrls.join(' | '),
  );

  // normal tab isolation
  await reset();
  const tab = await newTab(brave.port, `${server.base}/nested?tab=1`);
  await sleep(1500);
  await closeTarget(brave.port, tab.id);
  const tabLog = (await logs()).logs.find((entry) => entry.url === '/xfo?tab=1');
  check(
    'normal tab requests are not rewritten',
    tabLog?.headers['sec-fetch-dest'] === 'iframe',
    JSON.stringify(tabLog?.headers),
  );

  // #11 keep multiple origins alive
  const base2 = server.base.replace('127.0.0.1', '127.0.0.2');
  await reset();
  await addBookmark(`${server.base}/page-a`, 'A');
  await addBookmark(`${base2}/page-b`, 'B');
  await openBookmark(`${server.base}/page-a`);
  await sleep(800);
  await openBookmark(`${base2}/page-b`);
  await sleep(800);
  await openBookmark(`${server.base}/page-a`);
  await sleep(800);
  const pageALogs = (await logs()).logs.filter((entry) => entry.path === '/page-a');
  check(
    '#11 reopening the same page does not reload it',
    pageALogs.length === 1,
    `requests=${pageALogs.length}`,
  );
  const tabCount = await panel.evaluate("document.querySelectorAll('#dock .dock-item').length");
  check('#11 dock lists the open pages', tabCount >= 2, `pages=${tabCount}`);
  await panel.evaluate(
    "window.savedTabs = [...document.querySelectorAll('#dock .dock-item')]; true",
  );
  const switched = await clickDock(base2);
  check(
    '#11 dock switches pages without reloading',
    switched && (await logs()).logs.filter((entry) => entry.path === '/page-b').length === 1,
  );
  await submitAddress(`${base2}/page-b`);
  await sleep(350);
  check(
    'reselecting the exact URL keeps the document and switching reuses tab controls',
    (await logs()).logs.filter((entry) => entry.path === '/page-b').length === 1 &&
      (await panel.evaluate(
        "savedTabs.every(item => item.isConnected) && document.querySelectorAll('#dock [aria-current]').length === 1",
      )),
  );
  const suspend = async (choice) => {
    await panel.evaluate(`(() => {
      document.getElementById('overflow').click();
      document.getElementById('suspend-others').click();
      document.querySelector('#suspend-dialog button[value="${choice}"]').click();
    })()`);
    await waitFor(() => panel.evaluate("!document.getElementById('suspend-dialog').open"));
  };
  await suspend('cancel');
  check(
    'cancelling suspension keeps every document',
    await panel.evaluate(`document.querySelectorAll('#frames iframe').length === ${tabCount}`),
  );
  await suspend('suspend');
  await waitFor(() => panel.evaluate("document.querySelectorAll('#frames iframe').length === 1"));
  check(
    'suspending background tabs keeps the active document and tab shortcuts',
    (await title()) === '/page-b' &&
      (await panel.evaluate(`document.querySelectorAll('#dock [data-suspended]').length === ${tabCount - 1} &&
        document.getElementById('suspend-others').hidden && savedTabs.every(item => item.isConnected)`)),
  );
  await clickDock(server.base);
  await waitFor(async () => (await title()) === '/page-a');
  check(
    'selecting a suspended tab reloads just that page',
    (await logs()).logs.filter((entry) => entry.path === '/page-a').length === 2 &&
      (await logs()).logs.filter((entry) => entry.path === '/page-b').length === 1 &&
      (await panel.evaluate(
        "!!document.querySelector('#dock .current[data-alive]:not([data-suspended])')",
      )),
  );
  await panel.evaluate('delete window.savedTabs');

  // #11 back moves the visible page. history.back() walks the panel's joint session
  // history, so it would undo B's later pushState and leave the visible page A unchanged.
  await openBookmark(`${server.base}/spa`);
  await waitFor(async () => (await title()) === 'SPA Next', { timeout: 5000 }).catch(() => {});
  await addBookmark(`${base2}/spa`, 'SPA 2');
  await openBookmark(`${base2}/spa`);
  await waitFor(async () => (await title()) === 'SPA Next', { timeout: 5000 }).catch(() => {});
  await clickDock(server.base);
  await panel.evaluate('document.getElementById("back").click()');
  await waitFor(
    async () =>
      new URL(await panel.evaluate('document.getElementById("address").title')).pathname === '/spa',
    { timeout: 3000 },
  ).catch(() => {});
  const visibleAfterBack = await panel.evaluate('document.getElementById("address").title');
  check(
    '#11 back moves the visible page',
    new URL(visibleAfterBack).pathname === '/spa',
    visibleAfterBack,
  );

  // pins: the pin button adds the page to the dock, and the pin reopens it
  await clickDock(base2);
  await panel.evaluate('document.getElementById("pin").click()');
  await sleep(300);
  const pins = await settingsValue('pins');
  check(
    'pin button pins the current page',
    pins?.length === 1 &&
      pins[0].url.startsWith(base2) &&
      (await panel.evaluate('document.getElementById("pin").getAttribute("aria-pressed")')) ===
        'true',
    JSON.stringify(pins),
  );
  check(
    'pinned page shows as an icon in the dock',
    await panel.evaluate(`(() => {
      const item = document.querySelector('#dock .dock-item[data-pin="0"]');
      return Boolean(item?.querySelector('img')?.src.includes('/_favicon/')) && item.hasAttribute('data-alive');
    })()`),
  );
  await clickDock(server.base);
  await panel.evaluate('document.querySelector(\'#dock .dock-item[data-pin="0"]\').click()');
  await sleep(300);
  check(
    'clicking a pin shows its page',
    (await panel.evaluate('document.getElementById("address").title')).startsWith(base2),
  );
  await panel.evaluate('document.getElementById("pin").click()');
  await sleep(300);
  check('pin button unpins the page', (await settingsValue('pins'))?.length === 0);

  // Target the background tab and a closed pin without changing the visible page.
  const tabB = `#dock .dock-item[data-url^="${base2}"]`;
  await clickDock(server.base);
  const pinnedBackground = await tabAction(tabB, 'dock-toggle-pin');
  await waitFor(() => panel.evaluate("Boolean(document.querySelector('#dock .pin[data-alive]'))"));
  check(
    'right-click pins a background tab without selecting it',
    pinnedBackground &&
      (await panel.evaluate("document.getElementById('address').title")).startsWith(server.base),
  );
  const closedPin = await tabAction(tabB, 'dock-close-page', true);
  check(
    'keyboard tab menu closes a pinned page and keeps its shortcut',
    closedPin &&
      (await panel.evaluate("Boolean(document.querySelector('#dock .pin:not([data-alive])'))")),
  );
  await clickDock(base2);
  check(
    'a closed pin reopens the page',
    await panel.evaluate("Boolean(document.querySelector('#dock .pin.current[data-alive]'))"),
  );
  await tabAction(tabB, 'dock-close-page');
  await tabAction(tabB, 'dock-toggle-pin');
  await waitFor(async () => (await settingsValue('pins')).length === 0);
  check(
    'an unloaded pin can be removed without reopening it',
    !(await panel.evaluate(`Boolean(document.querySelector(${JSON.stringify(tabB)}))`)),
  );
  await openBookmark(`${base2}/page-b`);

  // options page: page limit applies to the open panel
  const optionsTab = await newTab(brave.port, urls.options);
  const optionsTarget = await waitFor(async () => {
    const target = (await listTargets(brave.port)).find((item) => item.id === optionsTab.id);
    return target?.webSocketDebuggerUrl ? target : null;
  });
  const options = await Cdp.connect(optionsTarget.webSocketDebuggerUrl);
  await waitFor(() => options.evaluate('document.getElementById("pages").options.length === 5'));
  check(
    'Google is the default in settings',
    (await options.evaluate("document.getElementById('search-engine').value")) === 'Google',
  );
  await options.evaluate(`(() => {
    const pages = document.getElementById('pages');
    pages.value = '1';
    pages.dispatchEvent(new Event('change'));
  })()`);
  await sleep(500);
  check(
    'options: lowering the page limit closes older pages',
    (await panel.evaluate("document.querySelectorAll('#frames iframe').length")) === 1 &&
      (await panel.evaluate("document.querySelectorAll('#dock .dock-item').length")) === 1,
  );
  await options.evaluate(`(() => {
    const pages = document.getElementById('pages');
    pages.value = '3';
    pages.dispatchEvent(new Event('change'));
  })()`);
  await sleep(300);
  const selectEngine = (name) =>
    options.evaluate(`(() => {
    const select = document.getElementById('search-engine');
    select.value = ${JSON.stringify(name)};
    select.dispatchEvent(new Event('change'));
  })()`);
  await ensureList(true);
  await search('tab & 日本語');
  await selectEngine('Bing');
  await waitFor(() =>
    panel.evaluate(
      "document.getElementById('web-search').textContent.includes('Bing') && document.getElementById('address').placeholder.includes('Bing')",
    ),
  );
  check(
    'changing the search engine saves the preference and updates the open panel',
    (await settingsValue('searchEngine')) === 'Bing',
  );
  const panelSearchUrl = () =>
    panel.evaluate("document.querySelector('#frames iframe:not([hidden])')?.src");
  await panel.evaluate("document.getElementById('web-search').click()");
  const bingResult = new URL(await panelSearchUrl());
  check(
    'the bookmark search button uses the selected engine',
    bingResult.origin === 'https://www.bing.com' &&
      bingResult.searchParams.get('q') === 'tab & 日本語',
  );
  await submitAddress('another query');
  check(
    'the address bar uses the selected engine',
    (await panelSearchUrl()) === 'https://www.bing.com/search?q=another+query',
  );
  await selectEngine('Google');
  await waitFor(() =>
    panel.evaluate(
      "document.getElementById('address').getAttribute('aria-label').includes('Google')",
    ),
  );
  await search('');
  options.close();
  await closeTarget(brave.port, optionsTab.id);

  // #16 cookie shim
  const cookieTab = await newTab(brave.port, `${server.base}/cookie-set`);
  await sleep(700);
  await closeTarget(brave.port, cookieTab.id);
  await reset();
  await addBookmark(`${server.base}/cookie-check`, 'Cookies');
  await openBookmark(`${server.base}/cookie-check`);
  await waitFor(async () => (await logs()).reports.some((entry) => entry.phase === 'after'), {
    timeout: 6000,
  }).catch(() => {});
  let cookieReports = (await logs()).reports;
  const before = cookieReports.find((entry) => entry.phase === 'before');
  const after = cookieReports.find((entry) => entry.phase === 'after');
  check(
    '#16 document.cookie exposes Lax/Strict cookies to the page',
    before?.read?.includes('lax=1') && before?.read?.includes('strict=1'),
    before?.read,
  );
  check('#16 HttpOnly cookies are not exposed', before?.httponly === 'false', before?.read);
  check(
    '#16 JS cookie writes reach the cookie store',
    after?.read?.includes('written=1') &&
      (await panel.evaluate(
        `chrome.cookies.get({ url: ${JSON.stringify(`${server.base}/`)}, name: 'written' }).then((c) => c?.value)`,
      )) === '1',
    after?.read,
  );

  await reset();
  await addBookmark(`${server.base}/cookie-immediate`, 'Cookies immediate');
  await openBookmark(`${server.base}/cookie-immediate`);
  await waitFor(async () => (await logs()).reports.length > 0, { timeout: 4000 }).catch(() => {});
  cookieReports = (await logs()).reports;
  check(
    '#16 cached jar is available synchronously on the next load',
    cookieReports[0]?.read?.includes('written=1') && cookieReports[0]?.read?.includes('lax=1'),
    cookieReports[0]?.read,
  );

  // invalid_state: 外部の認証 URL を再利用せず、各サイトからログインをやり直す。
  const loginSource = `${server.base}/login-source`;
  await addBookmark(loginSource, 'Login source');
  await openBookmark(loginSource);
  const conversation = 'https://chatgpt.com/c/smoke-conversation';
  await reportPage(conversation);
  for (const authUrl of [
    'https://chatgpt.com/auth/login?state=expired',
    'https://auth.openai.com/log-in?state=expired',
    'https://accounts.google.com/o/oauth2/auth?state=expired',
    'https://auth.openai.com/u/error?error=invalid_state',
  ]) {
    await reportPage(authUrl);
    const noticeShown = await panel.evaluate(
      `!document.getElementById('notice').hidden && document.getElementById('notice-text').textContent.includes('sign in from the start')`,
    );
    const urls = await openedUrls(['notice-open', 'popout']);
    const saved = await panel.evaluate("JSON.parse(localStorage.getItem('last')).url");
    check(
      `login recovery restarts ChatGPT from ${new URL(authUrl).hostname}${new URL(authUrl).pathname}`,
      noticeShown &&
        urls.length === 2 &&
        urls.every((url) => url === 'https://chatgpt.com/auth/login') &&
        saved === conversation,
    );
  }
  await panel.evaluate('document.getElementById("pin").click()');
  await waitFor(async () => (await settingsValue('pins')).some((pin) => pin.url === conversation));
  check(
    'pinning during sign-in saves the original page and retains its dock item',
    await panel.evaluate(`document.getElementById('pin').getAttribute('aria-pressed') === 'true' &&
      Boolean(document.querySelector('#dock .pin[data-alive][data-url="${conversation}"]'))`),
  );
  await panel.evaluate('document.getElementById("pin").click()');
  await waitFor(async () => !(await settingsValue('pins')).some((pin) => pin.url === conversation));
  await panel.evaluate('document.getElementById("notice-close").click()');
  check(
    'dismissing the notice still opens a fresh login from the menu',
    (await openedUrls(['popout']))[0] === 'https://chatgpt.com/auth/login',
  );

  for (const [site, authUrl] of [
    ['https://claude.ai/', 'https://claude.ai/login'],
    ['https://keep.google.com/', 'https://accounts.google.com/signin?state=old'],
    [
      'https://outlook.office.com/mail/',
      'https://login.microsoftonline.com/tenant/oauth2/authorize',
    ],
    ['https://github.com/notifications', 'https://github.com/login?return_to=%2Fnotifications'],
    [
      'https://app.example/workspace',
      'https://tenant.example/authorize?client_id=app&response_type=code',
    ],
  ]) {
    await reportPage(site);
    await reportPage(authUrl);
    const urls = await openedUrls(['notice-open', 'popout']);
    const saved = await panel.evaluate("JSON.parse(localStorage.getItem('last')).url");
    check(
      `login recovery retains ${new URL(site).hostname}`,
      urls.every((url) => url === site) && saved === site,
    );
  }
  await reportPage(loginSource);
  check(
    'ordinary pages still open the current URL',
    (await openedUrls(['popout']))[0] === loginSource,
  );
  await reportPage('https://accounts.google.com/login?state=expired');
  await reset();
  await panel.evaluate('document.getElementById("reload").click()');
  await waitFor(async () => (await title()) === '/login-source');
  check(
    'reload returns to the originating site',
    (await logs()).logs.some((entry) => entry.path === '/login-source') &&
      (await panel.evaluate('document.getElementById("notice").hidden')),
  );
  const framesBeforeLogin = await panel.evaluate(
    "document.querySelectorAll('#frames iframe').length",
  );
  await reportPage('https://accounts.google.com/login?state=expired');
  await openBookmark(loginSource);
  check(
    'reopening a bookmark restores the existing page from sign-in',
    (await title()) === '/login-source' &&
      (await panel.evaluate("document.querySelectorAll('#frames iframe').length")) ===
        framesBeforeLogin,
  );
  await reportPage('https://accounts.google.com/login?state=expired');
  check(
    'moving a sign-in page opens its originating site and closes the panel page',
    (await openedUrls(['move-to-tab']))[0] === loginSource &&
      (await panel.evaluate("document.querySelectorAll('#frames iframe').length")) ===
        framesBeforeLogin - 1,
  );

  // 実際の 302 → 別オリジン → 400。中間ページには tracker が入らない。
  const loginFlow = `${server.base}/login-flow`;
  await addBookmark(loginFlow, 'Login redirects');
  await openBookmark(loginFlow);
  await waitFor(async () => (await title()) === 'Session expired');
  check(
    'HTTP redirects and provider errors keep the original sign-in context',
    (await openedUrls(['notice-open']))[0] === loginFlow &&
      (await panel.evaluate("JSON.parse(localStorage.getItem('last')).url")) === loginFlow &&
      (await panel.evaluate("document.getElementById('notice-text').textContent")).includes(
        'sign in from the start',
      ),
  );
  await openBookmark(loginSource);
  const loginFrame = await waitFor(async () =>
    (await listTargets(brave.port)).find(
      (target) => target.type === 'iframe' && target.url === loginSource,
    ),
  );
  const loginPage = await Cdp.connect(loginFrame.webSocketDebuggerUrl);
  await loginPage.evaluate("setTimeout(() => document.getElementById('sign-in').click(), 0)");
  loginPage.close();
  await waitFor(async () => (await title()) === 'Session expired');
  check(
    'a sign-in link with HTTP redirects retains the page that contained the link',
    (await openedUrls(['notice-open']))[0] === loginSource &&
      (await panel.evaluate("JSON.parse(localStorage.getItem('last')).url")) === loginSource,
  );
  const completedLogin = await newTab(brave.port, `${server.base}/login-complete`);
  await waitFor(async () => (await logs()).logs.some((entry) => entry.path === '/login-complete'));
  await closeTarget(brave.port, completedLogin.id);
  await panel.evaluate('document.getElementById("reload").click()');
  await waitFor(async () => (await title()) === 'Signed in');
  check(
    'after sign-in in a normal tab, reload returns to the app and clears the notice',
    await panel.evaluate("document.getElementById('notice').hidden"),
  );

  // ChatGPT と同じく、ログインの state を各サイトの SameSite=Lax Cookie に置くサイトを
  // パネルの中で最後まで通す。別サイトへの JS の遷移と、同じオリジンから別サイトへの 302 を含む
  await reset();
  const stateLogin = `${server.base}/state`;
  await addBookmark(stateLogin, 'State login');
  await openBookmark(stateLogin);
  const stateTitle = await waitFor(
    async () => {
      const value = await title();
      return /^SSO (signed in|no state|invalid_state)$/.test(value) ? value : null;
    },
    { timeout: 10000 },
  ).catch(async () => title());
  const statePaths = (await logs()).logs
    .filter((entry) => entry.path.startsWith('/state'))
    .map((entry) => `${new URL(`http://${entry.headers.host}`).hostname}${entry.path}`);
  check(
    'sign-in that keeps its state in SameSite=Lax cookies completes inside the panel',
    stateTitle === 'SSO signed in',
    `${stateTitle}: ${statePaths.join(' → ')}`,
  );
  check(
    'cookies set during the sign-in are stored for each site',
    (await panel.evaluate(`Promise.all([
      chrome.cookies.get({ url: 'http://127.0.0.2:${new URL(server.base).port}/', name: 'login_session' }),
      chrome.cookies.get({ url: '${server.base}/', name: 'app_state' }),
    ]).then((list) => list.every(Boolean))`)) === true,
  );
  check(
    'the restarted navigation does not report an error',
    (await panel.evaluate("document.getElementById('notice').hidden")) === true,
    await panel.evaluate("document.getElementById('notice-text').textContent"),
  );

  // #9/#10 large folder: differential updates, scroll retention, content-visibility
  const largeFolderId = await panel.evaluate(`(async () => {
    const folder = await chrome.bookmarks.create({ parentId: '1', title: 'Large' });
    for (let start = 0; start < 600; start += 50) {
      await Promise.all(Array.from({ length: Math.min(50, 600 - start) }, (_, i) =>
        chrome.bookmarks.create({
          parentId: folder.id,
          title: 'large-item ' + (start + i),
          url: ${JSON.stringify(`${server.base}/large/`)} + (start + i),
        })));
    }
    return folder.id;
  })()`);
  await sleep(800);
  await ensureList(true);
  await panel.evaluate(`(() => {
    const d = document.querySelector('details[data-id="' + ${JSON.stringify(largeFolderId)} + '"]');
    if (d && !d.open) d.querySelector('summary').click();
  })()`);
  await waitFor(
    () => panel.evaluate(`!!document.querySelector('details[data-id="${largeFolderId}"] .bm')`),
    { timeout: 10000 },
  );
  const marked = await panel.evaluate(`(() => {
    const first = document.querySelector('details[data-id="${largeFolderId}"] .bm');
    if (!first) return false;
    first.dataset.smokeMark = 'keep';
    document.getElementById('tree').scrollTop = 500;
    return true;
  })()`);
  const extra = await panel.evaluate(
    `chrome.bookmarks.create({ parentId: '1', title: 'outside', url: ${JSON.stringify(`${server.base}/outside`)} })`,
  );
  await sleep(600);
  check(
    '#9 unrelated bookmark change keeps the large folder DOM and scroll',
    marked &&
      (await panel.evaluate(
        `Boolean(document.querySelector('details[data-id="${largeFolderId}"] .bm[data-smoke-mark="keep"]')) && Math.abs(document.getElementById('tree').scrollTop - 500) < 8`,
      )),
    `scroll=${await panel.evaluate('document.getElementById("tree").scrollTop')}`,
  );
  check(
    '#10 large rows use content-visibility',
    (await panel.evaluate(
      `getComputedStyle(document.querySelector('details[data-id="${largeFolderId}"] .bm')).contentVisibility`,
    )) === 'auto',
  );
  const large = `details[data-id="${largeFolderId}"]`;
  const visibleRows = await panel.evaluate(`document.querySelectorAll('${large} .bm').length`);
  check(
    'only nearby rows of a large folder are mounted',
    visibleRows > 0 && visibleRows < 200,
    `mounted=${visibleRows}/600`,
  );
  const scrolled = await panel.evaluate(`(() => {
    const tree = document.getElementById('tree');
    const folder = tree.querySelector('${large}');
    folder.lastElementChild.scrollIntoView({block:'end'});
    return tree.scrollHeight;
  })()`);
  await waitFor(() => panel.evaluate(`!!document.querySelector('${large} [href$="/large/599"]')`));
  check(
    'the last row scrolls into view without changing the tree height',
    await panel.evaluate(`
    document.getElementById('tree').scrollHeight === ${scrolled} &&
    !document.querySelector('${large} [href$="/large/0"]')`),
  );
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  check(
    'keyboard navigation can enter an unmounted group',
    await panel.evaluate(`(() => {
    const folder = document.querySelector('${large}');
    const summary = folder.firstElementChild;
    summary.focus();
    summary.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight',bubbles:true}));
    return document.activeElement.href?.endsWith('/large/0');
  })()`),
  );
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await panel.evaluate("document.getElementById('tree').scrollTop = 5000");
  await search('large-item');
  await waitFor(() => panel.evaluate("Boolean(document.getElementById('more'))"));
  const moreCount = await panel.evaluate(`document.getElementById('more')?.textContent ?? ''`);
  check(
    '#10 search results offer Show more beyond 200',
    moreCount.includes('400') || moreCount.includes('さらに表示'),
    moreCount,
  );
  const pagination = await panel.evaluate(`(() => {
    const tree = document.getElementById('tree');
    const first = tree.querySelector('.bm');
    document.getElementById('more').click();
    const secondPageCount = tree.querySelectorAll('.bm').length;
    document.getElementById('more').click();
    const rows = tree.querySelectorAll('.bm');
    return {
      secondPageCount,
      unique: new Set([...rows].map(row => row.dataset.id)).size,
      total: rows.length,
      keptFirst: rows[0] === first,
      finished: !document.getElementById('more'),
    };
  })()`);
  check(
    '#10 Show more appends each page once and keeps existing rows',
    pagination.secondPageCount === 400 &&
      pagination.total === 600 &&
      pagination.unique === 600 &&
      pagination.keptFirst &&
      pagination.finished,
    JSON.stringify(pagination),
  );
  await panel.evaluate(
    `chrome.bookmarks.update(${JSON.stringify(extra.id)}, {title:'large-item renamed'})`,
  );
  check(
    'a bookmark edit updates the current search without retyping',
    await waitFor(() =>
      panel.evaluate("document.getElementById('more')?.textContent.includes('401')"),
    ).catch(() => false),
  );
  await search('');
  check(
    'clearing search restores the scroll position inside an expanded folder',
    await waitFor(
      () =>
        panel.evaluate(`Boolean(document.querySelector('${large} .bm')) &&
        Math.abs(document.getElementById('tree').scrollTop - 5000) < 8`),
      { timeout: 4000 },
    ).catch(() => false),
  );
  await panel.evaluate(`document.querySelector('${large}').open = false`);
  await waitFor(() => panel.evaluate(`document.querySelector('${large}').childElementCount === 1`));
  await panel.evaluate(`document.querySelector('${large}').open = true`);
  await waitFor(() => panel.evaluate(`!!document.querySelector('${large} .row-group')`));
  check(
    'closing a folder releases rows and reopening restores one copy of every group',
    await panel.evaluate(
      `document.querySelectorAll('${large} .row-group').length === Math.ceil(600 / 48)`,
    ),
  );
  await panel.evaluate(`Promise.all([
    chrome.bookmarks.removeTree(${JSON.stringify(largeFolderId)}),
    chrome.bookmarks.remove(${JSON.stringify(extra.id)}),
  ])`);
  await sleep(500);

  // #14 keyboard navigation
  await ensureList(true);
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const keyboard = await panel.evaluate(`(() => {
    const tree = document.getElementById('tree');
    const rows = [...tree.querySelectorAll('summary, .bm')].filter((el) => el.getClientRects().length);
    const first = rows[0];
    if (!first) return null;
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    return {
      moved: document.activeElement === rows[1],
      role: tree.getAttribute('role'),
      stops: tree.querySelectorAll('[tabindex="0"]').length,
      tabIndex: document.activeElement.tabIndex,
    };
  })()`);
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  check(
    '#14 arrow keys move focus inside the tree',
    keyboard && keyboard.role === 'tree' && keyboard.moved,
    JSON.stringify(keyboard),
  );
  check(
    '#14 only the active row has a roving tabindex',
    keyboard?.tabIndex === 0 && keyboard.stops === 1,
  );

  // #15 Esc clears the search, then closes the list
  await search('large-item');
  await sleep(300);
  await panel.evaluate(
    "dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
  );
  await sleep(200);
  const afterFirstEscape = await panel.evaluate(`({
    value: document.getElementById('q').value,
    list: document.body.classList.contains('list'),
  })`);
  check(
    '#15 first Esc clears the search and keeps the list open',
    afterFirstEscape.value === '' && afterFirstEscape.list,
    JSON.stringify(afterFirstEscape),
  );
  await panel.evaluate(
    "dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
  );
  await sleep(200);
  check(
    '#15 second Esc closes the list',
    (await panel.evaluate('document.body.classList.contains("list")')) === false,
  );

  // the menu button turns into a close button while the list is open
  await ensureList(true);
  const menuOpen = await panel.evaluate(`(() => {
    const menu = document.getElementById('menu');
    return {
      expanded: menu.getAttribute('aria-expanded'),
      close: getComputedStyle(menu.querySelector('.close')).display,
      open: getComputedStyle(menu.querySelector('.open')).display,
    };
  })()`);
  await ensureList(false);
  const menuClosed = await panel.evaluate(`(() => {
    const menu = document.getElementById('menu');
    return {
      expanded: menu.getAttribute('aria-expanded'),
      close: getComputedStyle(menu.querySelector('.close')).display,
      open: getComputedStyle(menu.querySelector('.open')).display,
    };
  })()`);
  check(
    'menu shows a close icon while the list is open',
    menuOpen.expanded === 'true' &&
      menuOpen.close !== 'none' &&
      menuOpen.open === 'none' &&
      menuClosed.expanded === 'false' &&
      menuClosed.close === 'none' &&
      menuClosed.open !== 'none',
    JSON.stringify({ menuOpen, menuClosed }),
  );

  // Use the real panel navigation with both search hosts blocked for this offline suite.
  await reset();
  const typed = `${server.base}/typed?x=1`;
  await submitAddress(typed.replace(/^http:\/\//, ''));
  await waitFor(async () => (await title()) === '/typed', { timeout: 5000 }).catch(() => {});
  check(
    'address bar opens a typed address',
    (await title()) === '/typed' &&
      (await panel.evaluate('document.getElementById("address").title')) === typed &&
      !(await panel.evaluate('document.body.classList.contains("list")')),
    `title=${await title()}`,
  );
  await submitAddress('SecFetch');
  check(
    'address bar opens Google search results in the panel',
    await panel.evaluate(
      `!document.body.classList.contains('list') &&
        document.querySelector('#frames iframe:not([hidden])').src === 'https://www.google.com/search?q=SecFetch'`,
    ),
  );
  await ensureList(true);
  await search('tab & 日本語');
  check(
    'the bookmark list identifies Google before submitting the query',
    await panel.evaluate("document.getElementById('web-search').textContent.includes('Google')"),
  );
  await panel.evaluate("document.getElementById('web-search').click()");
  check(
    'the bookmark list opens the same query on Google',
    await panel.evaluate(
      `!document.body.classList.contains('list') &&
      new URL(document.querySelector('#frames iframe:not([hidden])').src).origin === 'https://www.google.com' &&
      new URL(document.querySelector('#frames iframe:not([hidden])').src).searchParams.get('q') === 'tab & 日本語'`,
    ),
  );
  await ensureList(true);
  await search('');
  await sleep(300);

  // open browser tabs are listed and open in the panel
  const tabUrl = `${server.base}/tab-source`;
  const browserTab = await newTab(brave.port, tabUrl);
  const listedTab = () =>
    panel.evaluate(
      `[...document.querySelectorAll('#tree .bm.tab')].some((a) => a.href === ${JSON.stringify(tabUrl)} && a.textContent === '/tab-source')`,
    );
  check(
    'list shows open browser tabs',
    await waitFor(listedTab, { timeout: 5000 }).catch(() => false),
  );
  await search('tab-source');
  await sleep(500);
  check(
    'search finds open browser tabs',
    await panel.evaluate(
      `[...document.querySelectorAll('#tree details.tabs .bm.tab')].some((a) => a.href === ${JSON.stringify(tabUrl)})`,
    ),
  );
  await panel.evaluate(
    `[...document.querySelectorAll('#tree .bm.tab')].find((a) => a.href === ${JSON.stringify(tabUrl)}).click()`,
  );
  await waitFor(async () => (await title()) === '/tab-source', { timeout: 5000 }).catch(() => {});
  check('clicking a tab opens it in the panel', (await title()) === '/tab-source');

  await closeTarget(brave.port, browserTab.id);
  await search('');

  // sites in unframedHosts see themselves as the top frame; other sites still see the frame
  const hasFrameCheckResult = async () =>
    /^(top|framed)\|(top|framed)\|(ok|broken)$/.test(await title());
  await patchSettings({ unframedHosts: ['127.0.0.1'] });
  await addBookmark(`${server.base}/frame-check`, 'Frame check');
  await openBookmark(`${server.base}/frame-check`);
  await waitFor(hasFrameCheckResult, { timeout: 5000 }).catch(() => {});
  const unframedTitle = await title();
  await addBookmark(`${base2}/frame-check`, 'Frame check 2');
  await openBookmark(`${base2}/frame-check`);
  await waitFor(hasFrameCheckResult, { timeout: 5000 }).catch(() => {});
  const framedTitle = await title();
  check(
    'unframed site sees itself as the top frame, self still works',
    unframedTitle === 'top|top|ok',
    unframedTitle,
  );
  check('other sites still see the frame', framedTitle === 'framed|framed|ok', framedTitle);
  await patchSettings({ unframedHosts: ['claude.ai'] });

  // startup: a specific page opens when the panel opens
  await patchSettings({ startup: 'url', startUrl: `${server.base}/start` });
  const startTab = await newTab(brave.port, urls.panel);
  const startTarget = await waitFor(async () => {
    const target = (await listTargets(brave.port)).find((item) => item.id === startTab.id);
    return target?.webSocketDebuggerUrl ? target : null;
  });
  const startPage = await Cdp.connect(startTarget.webSocketDebuggerUrl);
  const startSrc = await waitFor(
    () => startPage.evaluate("document.querySelector('#frames iframe')?.src ?? null"),
    { timeout: 5000 },
  ).catch(() => null);
  check(
    'page startup defers the bookmark tree until the list opens',
    await startPage.evaluate("document.getElementById('tree').childElementCount === 0"),
  );
  await startPage.evaluate("document.getElementById('menu').click()");
  await waitFor(() => startPage.evaluate("Boolean(document.querySelector('#tree .bm'))"));
  startPage.close();
  await closeTarget(brave.port, startTab.id);
  check('startup opens the chosen page', startSrc === `${server.base}/start`, String(startSrc));
  await patchSettings({ startup: 'last', startUrl: '' });

  // tab strip: the close button closes a page, + opens the list
  await openBookmark(`${base2}/page-b`);
  await sleep(500);
  const framesBefore = await panel.evaluate("document.querySelectorAll('#frames iframe').length");
  const closed = await panel.evaluate(`(() => {
    const tab = [...document.querySelectorAll('#dock .dock-item.tab')]
      .find((el) => el.dataset.url.startsWith(${JSON.stringify(base2)}));
    tab?.querySelector('.dock-close').click();
    return Boolean(tab);
  })()`);
  await sleep(300);
  check(
    'tab close button closes the page',
    closed &&
      (await panel.evaluate("document.querySelectorAll('#frames iframe').length")) ===
        framesBefore - 1 &&
      !(await panel.evaluate('document.getElementById("address").title')).startsWith(base2),
    `before=${framesBefore}`,
  );
  await ensureList(false);
  await panel.evaluate("document.querySelector('#dock .dock-new').click()");
  await sleep(300);
  check(
    'new tab button opens the list',
    await panel.evaluate(
      "document.body.classList.contains('list') && document.activeElement === document.getElementById('q')",
    ),
  );

  // zoom: the ⋯ menu and Ctrl + / - / 0 change the zoom of the visible site and remember it
  await openBookmark(`${server.base}/page-a`);
  const host = new URL(server.base).hostname;
  const frameZoom = () =>
    panel.evaluate("document.querySelector('#frames iframe:not([hidden])').style.zoom");
  const siteZoom = async () => (await settingsValue('siteZoom'))?.[host];
  await panel.evaluate('document.getElementById("overflow").click()');
  await sleep(200);
  check(
    '⋯ button opens the menu',
    await panel.evaluate(
      `document.getElementById('overflow-menu').matches(':popover-open') &&
        document.getElementById('overflow').getAttribute('aria-expanded') === 'true'`,
    ),
  );
  await panel.evaluate('document.getElementById("zoom-in").click()');
  await sleep(300);
  check(
    'zoom in enlarges the visible site and remembers it',
    (await frameZoom()) === '1.1' &&
      (await siteZoom()) === 1.1 &&
      (await panel.evaluate('document.getElementById("zoom-reset").textContent')) === '110%',
    `zoom=${await frameZoom()} saved=${await siteZoom()}`,
  );
  const ctrl = (key) =>
    panel.evaluate(
      `dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: true, bubbles: true }))`,
    );
  await ctrl('-');
  await sleep(200);
  await ctrl('-');
  await sleep(300);
  check(
    'Ctrl - zooms out',
    (await frameZoom()) === '0.9' && (await siteZoom()) === 0.9,
    `zoom=${await frameZoom()}`,
  );
  await ctrl('0');
  await sleep(300);
  check(
    'Ctrl 0 resets to the default and forgets the site',
    (await frameZoom()) === '' && (await siteZoom()) === undefined,
  );
  await panel.evaluate("document.getElementById('overflow-menu').hidePopover()");
  await patchSettings({ zoom: 1.25 });
  check('default zoom applies to open pages', (await frameZoom()) === '1.25');
  await reset();
  await openBookmark(`${server.base}/zoom-report`).catch(async () => {
    await addBookmark(`${server.base}/zoom-report`, 'Zoom report');
    await openBookmark(`${server.base}/zoom-report`);
  });
  // The page may first see the unzoomed view and get the zoom as a resize right after,
  // so wait for the report that has the zoom, not for any report.
  const zoomed = (entry) => Number(entry.dpr) === 1.25;
  await waitFor(async () => (await logs()).reports.some(zoomed), { timeout: 5000 }).catch(() => {});
  const zoomReports = (await logs()).reports;
  check(
    'the page sees the zoom like browser zoom',
    zoomReports.some(zoomed),
    `want a report with dpr 1.25, reports seen: ${JSON.stringify(zoomReports)}`,
  );
  await patchSettings({ zoom: 1, siteZoom: {} });

  // 強制再読み込み: HTTP キャッシュにあるファイルもサーバーから取り直し、終わったらルールを外す
  await reset();
  await addBookmark(`${server.base}/cached`, 'Cached');
  await openBookmark(`${server.base}/cached`);
  await waitFor(async () => (await title()) === 'Cached', { timeout: 5000 }).catch(() => {});
  const cachedFetches = async () =>
    (await logs()).logs.filter((entry) => entry.path === '/cached.json');
  await panel.evaluate('document.getElementById("reload").click()');
  await sleep(800);
  const afterReload = (await cachedFetches()).length;
  await panel.evaluate(
    `document.getElementById("reload").dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }))`,
  );
  await waitFor(async () => (await cachedFetches()).length > afterReload, {
    timeout: 5000,
  }).catch(() => {});
  const hardFetch = (await cachedFetches()).at(-1);
  const hardDocument = (await logs()).logs.filter((entry) => entry.path === '/cached').at(-1);
  check(
    'Shift+reload fetches cached files again',
    afterReload === 1 &&
      (await cachedFetches()).length === 2 &&
      hardFetch?.headers['cache-control'] === 'no-cache' &&
      hardDocument?.headers['cache-control'] === 'no-cache',
    `fetches=${(await cachedFetches()).length} after normal reload=${afterReload}`,
  );
  const bypassRule = () =>
    panel.evaluate(
      'chrome.declarativeNetRequest.getSessionRules().then((rules) => rules.some((rule) => rule.id === 20))',
    );
  check('hard reload keeps the no-cache rule while loading', await bypassRule());
  await waitFor(async () => !(await bypassRule()), { timeout: 15000 }).catch(() => {});
  check('hard reload removes the no-cache rule afterwards', !(await bypassRule()));

  // 許可を * で渡すので、別のオリジンへ移ったフレームでもコピーできる
  await reset();
  await addBookmark(`${server.base}/policy-hop`, 'Policy');
  await openBookmark(`${server.base}/policy-hop`);
  await waitFor(async () => (await logs()).reports.some((entry) => entry.clipboard), {
    timeout: 5000,
  }).catch(() => {});
  const policy = (await logs()).reports.find((entry) => entry.clipboard);
  check(
    'clipboard stays allowed after the frame moves to another site',
    policy?.clipboard === 'true',
    JSON.stringify(policy),
  );

  // language switch
  await panel.evaluate('document.getElementById("lang").click()');
  await sleep(300);
  check(
    'language switches to Japanese',
    (await panel.evaluate('document.documentElement.lang')) === 'ja' &&
      (await panel.evaluate('document.getElementById("q").placeholder')).includes('ブックマーク'),
  );
  check(
    'language choice is saved',
    (await panel.evaluate(
      `chrome.storage.local.get('settings').then(({ settings }) => settings?.lang)`,
    )) === 'ja',
  );
  await panel.evaluate('document.getElementById("lang").click()');
  await sleep(300);
  check(
    'language switches back to English',
    (await panel.evaluate('document.documentElement.lang')) === 'en',
  );

  // The active browser tab belongs to this panel's window even if another window has focus.
  const exactUrl = `${tabUrl}?view=2#section`;
  const source = await panel.evaluate(
    `chrome.tabs.create({ active: true, url: ${JSON.stringify(exactUrl)} })`,
  );
  await waitFor(() =>
    panel.evaluate(
      `chrome.tabs.get(${source.id}).then(tab => tab.url === ${JSON.stringify(exactUrl)})`,
    ),
  );
  const otherWindow = await panel.evaluate(
    `chrome.windows.create({ url: ${JSON.stringify(`${base2}/other-window`)}, focused: true })`,
  );
  await ensureList(true);
  await panel.evaluate("document.getElementById('current-tab').click()");
  await waitFor(() =>
    panel.evaluate(
      `document.getElementById('address').title === ${JSON.stringify(exactUrl)} && !document.body.classList.contains('list')`,
    ),
  );
  check(
    'current tab opens at the exact URL and the source tab stays open',
    await panel.evaluate(
      `chrome.tabs.get(${source.id}).then(tab => tab.url === ${JSON.stringify(exactUrl)} && tab.active)`,
    ),
  );

  const blankTab = await panel.evaluate(
    `chrome.tabs.create({ windowId: ${source.windowId}, active: true, url: 'about:blank' })`,
  );
  await panel.evaluate(
    "document.getElementById('overflow').click(); document.getElementById('menu-current-tab').click()",
  );
  await waitFor(() => panel.evaluate("!document.getElementById('action-error').hidden"));
  check(
    'a restricted browser tab leaves the panel page available',
    (await panel.evaluate("document.getElementById('address').title")) === exactUrl,
  );
  await panel.evaluate(`chrome.tabs.remove(${blankTab.id})`);

  await submitAddress(`${server.base}/spa`);
  await waitFor(async () => (await title()) === 'SPA Next');
  const movedUrl = `${server.base}/spa/next`;
  const browserCopies = () =>
    panel.evaluate(`chrome.tabs.query({ windowId: ${source.windowId} })
    .then(tabs => tabs.filter(tab => tab.url === ${JSON.stringify(movedUrl)}))`);
  await panel.evaluate(
    "document.getElementById('overflow').click(); document.getElementById('popout').click()",
  );
  await waitFor(async () => (await browserCopies()).length === 1);
  check(
    'opening a copy keeps the tracked panel page',
    (await panel.evaluate("document.getElementById('address').title")) === movedUrl,
  );
  const keptOnError = await panel.evaluate(`(async () => {
    const create = chrome.tabs.create;
    try {
      chrome.tabs.create = async () => { throw new Error('Test window closed'); };
      document.getElementById('move-to-tab').click();
      await new Promise(resolve => setTimeout(resolve, 0));
      return !document.getElementById('action-error').hidden &&
        !document.getElementById('move-to-tab').disabled &&
        document.getElementById('address').title === ${JSON.stringify(movedUrl)};
    } finally {
      chrome.tabs.create = create;
    }
  })()`);
  check('failed move keeps the panel page and allows a retry', keptOnError);
  await patchSettings({ maxPages: 1 });
  await panel.evaluate(
    "document.getElementById('move-to-tab').click(); document.getElementById('move-to-tab').click()",
  );
  await waitFor(async () => (await browserCopies()).length === 2);
  check(
    'move opens the latest panel URL once in a new foreground tab of the same window',
    (await browserCopies()).some((tab) => tab.active) &&
      !(await panel.evaluate(
        `Boolean(document.querySelector('#dock [data-url="${movedUrl}"][data-alive]'))`,
      )),
  );
  const createdTabs = (await browserCopies()).map((tab) => tab.id);
  await panel.evaluate(`chrome.tabs.remove(${JSON.stringify([...createdTabs, source.id])})`);
  await panel.evaluate(`chrome.windows.remove(${otherWindow.id})`);
  check(
    'moving the last page returns to the list',
    await panel.evaluate(
      "document.body.classList.contains('list') && document.getElementById('move-to-tab').disabled && !document.querySelector('#frames iframe')",
    ),
  );

  // One-shot idle checks use the real frame and tracker. Advance only the 5 min panel timer.
  await patchSettings({ maxPages: 3 });
  const draftUrl = `${server.base}/draft`;
  const idleUrl = `${base2}/unused`;
  const currentUrl = `${server.base.replace('127.0.0.1', '127.0.0.3')}/current`;
  await panel.evaluate(`window.idleChecks = [];
    window.realTimeout = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => {
      if (delay !== 300000) return realTimeout(fn, delay, ...args);
      idleChecks.push(fn);
      return realTimeout(fn, delay);
    }; true`);
  await submitAddress(draftUrl);
  await waitFor(async () => (await title()) === '/draft');
  const draftTarget = await waitFor(async () =>
    (await listTargets(brave.port)).find(
      (target) => target.type === 'iframe' && target.url === draftUrl,
    ),
  );
  const draft = await Cdp.connect(draftTarget.webSocketDebuggerUrl);
  try {
    await panel.evaluate(`window.countReports = ({ data }) => {
      if (data?.__sidepanel === 1 && ['page', 'navigating'].includes(data.type)) ++window.reports;
    };
    window.reports = 0;
    addEventListener('message', countReports);
    window.moveLabel = document.getElementById('move-to-tab').title;`);
    await draft.evaluate(`for (let i = 0; i < 100; ++i) {
      history.replaceState({}, '', i === 99 ? '/draft' : '/draft?i=' + i);
      document.title = 'change ' + i;
    }`);
    await waitFor(async () => (await title()) === 'change 99');
    check(
      'a burst of SPA updates delivers the final URL and title in one report',
      await panel.evaluate(`removeEventListener('message', countReports);
        reports === 1 && document.getElementById('address').title === '${draftUrl}'`),
    );
    await draft.evaluate("document.title = '/draft'");
    await waitFor(async () => (await title()) === '/draft');
    await draft.evaluate("document.getElementById('input').focus()");
    await draft.evaluate("document.execCommand('insertText', false, 'unfinished')");
    await waitFor(
      () => panel.evaluate("document.getElementById('move-to-tab').title !== moveLabel"),
      { timeout: 2000 },
    );
    await panel.evaluate("document.getElementById('ua').click()");
    await waitFor(() => panel.evaluate("document.getElementById('replace-dialog').open"));
    await panel.evaluate("document.querySelector('#replace-dialog [value=cancel]').click()");
    const opened = await openedUrls(['move-to-tab']);
    check(
      'cancelling layout change and opening the URL in a browser tab keep the draft',
      opened[0] === draftUrl &&
        (await title()) === '/draft' &&
        (await draft.evaluate("document.getElementById('input').value")) === 'unfinished',
    );
    await draft.evaluate("document.querySelector('a').click()");
    await waitFor(async () => (await title()) === '/next');
    await panel.evaluate("document.getElementById('back').click()");
    await waitFor(async () => (await title()) === '/draft');
    check(
      'back preserves the edit guard when the browser restores a form without an input event',
      (await panel.evaluate("document.getElementById('move-to-tab').title !== moveLabel")) &&
        (await draft.evaluate("document.getElementById('input').value")) === 'unfinished',
    );
    await submitAddress(idleUrl);
    await waitFor(async () => (await title()) === '/unused');
    await submitAddress(currentUrl);
    await waitFor(async () => (await title()) === '/current');
    await panel.evaluate(
      'window.setTimeout = realTimeout; idleChecks.splice(0).forEach(fn => fn())',
    );
    await waitFor(() => panel.evaluate("!!document.querySelector('#dock [data-suspended]')"), {
      timeout: 5000,
    });
    check(
      'idle suspension releases the untouched frame and keeps the draft and active page',
      (await panel.evaluate(`document.querySelectorAll('#frames iframe').length === 2 &&
        document.querySelector('#dock [data-suspended]').dataset.url === '${idleUrl}'`)) &&
        (await title()) === '/current' &&
        (await draft.evaluate("document.getElementById('input').value")) === 'unfinished',
    );
    await panel.evaluate("document.querySelector('#dock .current .dock-close').click()");
    check(
      'closing the active page never wakes a suspended tab',
      (await title()) === '/draft' &&
        (await panel.evaluate("document.querySelectorAll('#frames iframe').length === 1")),
    );
    await clickDock(base2);
    await waitFor(async () => (await title()) === '/unused');
    await patchSettings({ maxPages: 2 });
    await submitAddress(currentUrl);
    check(
      'the tab limit cannot silently discard the only background draft',
      (await panel.evaluate(
        "!document.getElementById('action-error').hidden && document.querySelectorAll('#frames iframe').length === 2",
      )) &&
        (await title()) === '/unused' &&
        (await draft.evaluate("document.getElementById('input').value")) === 'unfinished',
    );
    await panel.evaluate(
      `document.querySelector('#dock [data-url="${draftUrl}"] .dock-close').click()`,
    );
    await panel.evaluate("document.querySelector('#replace-dialog [value=cancel]').click()");
    await clickDock(server.base);
    await panel.evaluate("document.getElementById('reload').click()");
    await waitFor(() => panel.evaluate("document.getElementById('replace-dialog').open"));
    await panel.evaluate("document.querySelector('#replace-dialog [value=cancel]').click()");
    check(
      'close and reload both allow cancelling before losing edits',
      (await draft.evaluate("document.getElementById('input').value")) === 'unfinished',
    );
    await panel.evaluate("document.getElementById('menu-close-page').click()");
    await waitFor(() => panel.evaluate("document.getElementById('replace-dialog').open"));
    await panel.evaluate("document.querySelector('#replace-dialog [value=replace]').click()");
    await waitFor(async () => (await title()) === '/unused');
  } finally {
    draft.close();
  }
  await submitAddress(currentUrl);
  await waitFor(async () => (await title()) === '/current');
  check(
    'closing a tab makes room for a retry',
    await panel.evaluate("document.getElementById('action-error').hidden"),
  );
  // Emulate a renderer with no listener. No tracker receives the reload message.
  await panel.evaluate(`new Promise(resolve => {
    window.lost = document.querySelector('#frames iframe:not([hidden])');
    lost.addEventListener('load', () => resolve(true), { once: true });
    lost.src = 'about:blank';
  })`);
  await panel.evaluate("document.getElementById('reload').click()");
  await waitFor(() => panel.evaluate('!lost.isConnected'), { timeout: 5000 });
  await waitFor(async () => (await title()) === '/current');
  check(
    'reload recreates an unresponsive frame exactly once without losing other tabs',
    (await logs()).logs.filter((entry) => entry.path === '/current').length === 3 &&
      (await panel.evaluate("document.querySelectorAll('#frames iframe').length === 2")),
  );

  check('no uncaught errors in the side panel', errors.length === 0, errors.join(' | '));

  // #7 rules and content scripts only exist while a panel is open
  const worker = (await listTargets(brave.port)).find(
    (target) => target.type === 'service_worker' && target.url === urls.background,
  );
  const sw = await Cdp.connect(worker.webSocketDebuggerUrl);
  const panelState = () =>
    sw.evaluate(`Promise.all([
      chrome.declarativeNetRequest.getSessionRules(),
      chrome.scripting.getRegisteredContentScripts(),
    ]).then(([rules, scripts]) => ({ rules: rules.length, scripts: scripts.length }))`);
  const whileOpen = await panelState();
  panel.close();
  panel = null;
  await closeTarget(brave.port, panelTarget.id);
  await waitFor(
    async () => {
      const state = await panelState();
      return state.rules === 0 && state.scripts === 0;
    },
    { timeout: 5000 },
  ).catch(() => {});
  const afterClose = await panelState();
  check(
    '#7 rules and content scripts are removed when the panel closes',
    whileOpen.rules > 0 &&
      whileOpen.scripts > 0 &&
      afterClose.rules === 0 &&
      afterClose.scripts === 0,
    JSON.stringify({ whileOpen, afterClose }),
  );
  sw.close();
} catch (error) {
  console.error('TEST ERROR', error);
  const targets = await listTargets(brave.port).catch(() => []);
  console.error(targets.map((target) => `${target.type} ${target.url}`).join('\n'));
  console.error(brave.output().slice(-2000));
  results.push({ name: 'harness', ok: false });
} finally {
  panel?.close();
  launcherPage?.close();
  await brave.close();
  await server.close();
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
