import { t } from '../shared/i18n.js';
import { readLocal, writeLocal } from '../shared/store.js';
import { iconSources, toUrl, webSearchUrl } from '../shared/urls.js';
import { createRowGroups, MAX_INLINE_ROWS } from './row-groups.js';
import { createBookmarkSearch } from './search.js';
import { createTreeNavigation } from './tree-navigation.js';

const SEARCH_PAGE = 200;
// 開いているタブのフォルダ。ブックマークの ID は数字なので重ならない
const TABS_ID = 'tabs';

export function createBookmarks({ tabs, onOpen, getSearchEngine }) {
  const q = document.getElementById('q');
  const webSearch = document.getElementById('web-search');
  const tree = document.getElementById('tree');
  const empty = document.getElementById('empty');
  const status = document.getElementById('status');
  const bmTemplate = document.getElementById('bm-template');
  const folderTemplate = document.getElementById('folder-template');
  const groups = createRowGroups(tree);
  const bookmarks = createBookmarkSearch(chrome.bookmarks, () => rootCache);
  const navigation = createTreeNavigation(tree, q, groups);

  const expanded = new Set((readLocal('open', ['1']) ?? ['1']).map(String));
  let dirty = true;
  let renderSeq = 0;
  let folderSeq = 0;
  let renderedQuery = '';
  let rootCache;
  let listScroll = 0;
  let tabsDirty = false;
  let timer;
  let tabsTimer;
  let releaseTimer;
  let tabsOpen = readLocal('tabsOpen', true) !== false;
  tabs.onChange(scheduleTabsRender);

  const visible = () => document.body.classList.contains('list');

  function announce(message) {
    status.textContent = message;
  }

  function persistExpanded() {
    writeLocal('open', [...expanded]);
  }

  function item(node) {
    if (node.url) {
      const a = bmTemplate.content.firstElementChild.cloneNode(true);
      a.dataset.id = node.id;
      updateBookmarkElement(a, node);
      return a;
    }

    const d = folderTemplate.content.firstElementChild.cloneNode(true);
    d.dataset.id = node.id;
    d.open = expanded.has(node.id);
    const summary = d.firstElementChild;
    summary.querySelector('span').textContent = node.title || t('bookmark.folder');
    summary.setAttribute('aria-expanded', String(d.open));
    return d;
  }

  function byId(id) {
    return tree.querySelector(`[data-id="${CSS.escape(String(id))}"]`);
  }

  function folderEl(id) {
    const el = byId(id);
    return el?.tagName === 'DETAILS' ? el : null;
  }

  function folderChildren(container) {
    return [...container.children].filter((el) => el.tagName !== 'SUMMARY');
  }

  function updateBookmarkElement(el, node) {
    el.querySelector('span').textContent = node.title || node.url;
    if (/^javascript:/i.test(node.url)) {
      el.removeAttribute('href');
      el.classList.add('unsupported');
      el.setAttribute('aria-disabled', 'true');
      el.title = `${node.title}\n${t('bookmark.unsupported')}`;
    } else {
      el.href = node.url;
      el.classList.remove('unsupported');
      el.removeAttribute('aria-disabled');
      el.title = `${node.title}\n${node.url}`;
    }
    Object.assign(el.querySelector('img'), iconSources(node.url));
  }

  function tabItem(tab) {
    const a = bmTemplate.content.firstElementChild.cloneNode(true);
    a.classList.add('tab');
    a.dataset.tabId = String(tab.id);
    a.href = tab.url;
    a.title = `${tab.title}\n${tab.url}`;
    a.querySelector('span').textContent = tab.title || tab.url;
    Object.assign(a.querySelector('img'), iconSources(tab.url));
    return a;
  }

  function fillTabsFolder(d, list) {
    groups.forget(d);
    for (const el of folderChildren(d)) el.remove();
    d.querySelector(':scope > summary .count').textContent = String(list.length);
    if (d.open) groups.append(d, list, tabItem);
  }

  /** 検索中は常に開く。開閉の状態は検索していないときだけ覚える */
  function tabsFolder(list, open = tabsOpen) {
    const d = folderTemplate.content.firstElementChild.cloneNode(true);
    d.dataset.id = TABS_ID;
    d.dataset.loaded = '1';
    d.classList.add('tabs');
    d.open = open;
    const summary = d.firstElementChild;
    summary.querySelector('span').textContent = t('tabs.folder');
    const count = document.createElement('span');
    count.className = 'count';
    summary.append(count);
    summary.setAttribute('aria-expanded', String(d.open));
    fillTabsFolder(d, list);
    return d;
  }

  function updateEmpty() {
    const hasRows = Boolean(tree.querySelector('summary, .bm'));
    tree.hidden = !hasRows;
    empty.hidden = hasRows;
    empty.textContent = q.value.trim() ? t('empty.search') : t('empty.none');
  }

  async function loadFolder(d, cached) {
    if (d.dataset.loaded) return;
    // 閉じて開き直すと、前の取得結果が後から届くことがある。
    const request = String(++folderSeq);
    d.dataset.loaded = request;
    const id = d.dataset.id;
    let children;
    try {
      children = cached ?? (await chrome.bookmarks.getChildren(id));
    } catch {
      if (!d.isConnected || d.dataset.loaded !== request) return;
      delete d.dataset.loaded;
      expanded.delete(id);
      persistExpanded();
      d.open = false;
      return;
    }
    if (!d.isConnected || !d.open || d.dataset.loaded !== request) return;
    groups.append(d, children, item);
    navigation.reset();
    updateEmpty();
    return loadOpenFolders(d);
  }

  function loadOpenFolders(root) {
    const open = root.querySelectorAll('details[open]:not([data-loaded])');
    return Promise.all(Array.from(open, (d) => loadFolder(d)));
  }

  function renderSearch(hits, tabHits) {
    let shown = Math.min(hits.length, SEARCH_PAGE);
    groups.forget(tree);
    tree.replaceChildren(
      ...(tabHits.length ? [tabsFolder(tabHits, true)] : []),
      ...hits.slice(0, shown).map(item),
    );
    if (shown === hits.length) return;

    const more = document.createElement('button');
    more.id = 'more';
    more.type = 'button';
    function updateCount() {
      more.textContent = t('search.more', { count: hits.length - shown });
    }
    more.addEventListener('click', () => {
      const next = hits.slice(shown, shown + SEARCH_PAGE).map(item);
      more.before(...next);
      shown += next.length;
      if (shown < hits.length) updateCount();
      else {
        if (document.activeElement === more) {
          next.find((el) => !el.classList.contains('unsupported'))?.focus();
        }
        more.remove();
      }
      navigation.reset();
    });
    updateCount();
    tree.append(more);
  }

  async function getRootFolders() {
    const roots = await chrome.bookmarks.getChildren('0').catch(() => []);
    return Promise.all(
      roots.map(async (root) => ({
        root,
        children: await chrome.bookmarks.getChildren(root.id).catch(() => null),
      })),
    );
  }

  async function render() {
    const seq = ++renderSeq;
    const query = q.value.trim();
    if (!renderedQuery && visible() && tree.childElementCount) listScroll = tree.scrollTop;
    tabsDirty = false;

    if (query) {
      const [hits, tabHits] = await Promise.all([bookmarks.search(query), tabs.search(query)]);
      if (seq !== renderSeq || query !== q.value.trim()) return;
      renderSearch(hits, tabHits);
      announce(t('search.count', { count: hits.length + tabHits.length }));
    } else {
      rootCache ??= getRootFolders();
      const [folders, openTabs] = await Promise.all([rootCache, tabs.list()]);
      if (seq !== renderSeq || q.value.trim()) return;
      const nonempty = folders.filter(({ children }) => children?.length);
      const shown = nonempty.map(({ root }) => item(root));
      groups.forget(tree);
      tree.replaceChildren(...(openTabs.length ? [tabsFolder(openTabs)] : []), ...shown);
      // 検索解除で元の位置へ戻すときは、開いた子フォルダの高さも必要になる。
      await Promise.all(shown.map((d, i) => d.open && loadFolder(d, nonempty[i].children)));
      if (seq !== renderSeq || q.value.trim()) return;
    }

    renderedQuery = query;
    updateEmpty();
    tree.scrollTop = query ? 0 : listScroll;
    navigation.reset();
  }

  function scheduleRender(delay = 150) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!visible()) {
        dirty = true;
        return;
      }
      render();
    }, delay);
  }

  // タブはよく変わるので、検索していなければタブのフォルダだけ作り直す
  function scheduleTabsRender() {
    clearTimeout(tabsTimer);
    tabsDirty = true;
    if (!visible()) return;
    tabsTimer = setTimeout(() => {
      if (!visible() || !tabsDirty) return;
      if (q.value.trim()) render();
      else renderTabs();
    }, 150);
  }

  async function renderTabs() {
    tabsDirty = false;
    const seq = renderSeq;
    const openTabs = await tabs.list();
    if (seq !== renderSeq || q.value.trim()) return;
    const d = tree.querySelector(`:scope > details[data-id="${TABS_ID}"]`);
    if (!openTabs.length && d) {
      groups.forget(d);
      d.remove();
    } else if (d) fillTabsFolder(d, openTabs);
    else if (openTabs.length) tree.prepend(tabsFolder(openTabs));
    navigation.reset();
    updateEmpty();
  }

  function invalidateFolder(id) {
    const d = folderEl(id);
    if (!d) return;
    delete d.dataset.loaded;
    groups.forget(d);
    for (const el of folderChildren(d)) el.remove();
  }

  // 大量追加や並べ替えの連続通知でフォルダ全体を何度も取得しない。
  const refreshTimers = new Map();
  function refreshFolder(id) {
    clearTimeout(refreshTimers.get(id));
    refreshTimers.set(
      id,
      setTimeout(() => {
        refreshTimers.delete(id);
        if (!visible()) dirty = true;
        else if (!q.value.trim() && !renderedQuery) reloadFolder(id);
      }, 50),
    );
  }

  async function reloadFolder(id) {
    if (id === '0' || id === undefined) {
      scheduleRender();
      return;
    }
    const d = folderEl(id);
    if (!d) return;
    if (!d.open) {
      invalidateFolder(id);
      return;
    }
    const request = d.dataset.loaded;
    if (!request) return;
    const seq = renderSeq;
    let children;
    try {
      children = await chrome.bookmarks.getChildren(id);
    } catch {
      if (!d.isConnected || d.dataset.loaded !== request) return;
      expanded.delete(id);
      persistExpanded();
      d.open = false;
      return;
    }
    if (
      seq !== renderSeq ||
      !d.isConnected ||
      !d.open ||
      d.dataset.loaded !== request ||
      refreshTimers.has(id)
    )
      return;
    groups.forget(d);
    for (const el of folderChildren(d)) el.remove();
    groups.append(d, children, item);
    loadOpenFolders(d);
    navigation.reset();
    updateEmpty();
  }

  function invalidateBookmarks() {
    rootCache = null;
    bookmarks.clear();
    if (!visible()) dirty = true;
    else if (q.value.trim() || renderedQuery) {
      ++renderSeq;
      scheduleRender();
    } else {
      return false;
    }
    return true;
  }

  chrome.bookmarks.onCreated.addListener((_id, node) => {
    if (invalidateBookmarks()) return;
    if (node.parentId === '0' || node.parentId === undefined) {
      scheduleRender();
      return;
    }
    const d = folderEl(node.parentId);
    if (!d) {
      scheduleRender();
      return;
    }
    if (!d.open) {
      invalidateFolder(node.parentId);
      return;
    }
    if (!d.dataset.loaded) {
      loadFolder(d);
      return;
    }
    if (
      typeof node.index !== 'number' ||
      d.childElementCount > MAX_INLINE_ROWS ||
      d.querySelector(':scope > .row-group')
    ) {
      refreshFolder(node.parentId);
      return;
    }
    const children = folderChildren(d);
    d.insertBefore(item(node), children[node.index] ?? null);
    navigation.reset();
    updateEmpty();
  });

  chrome.bookmarks.onRemoved.addListener((id, info) => {
    const removed = byId(id);
    if (removed) {
      for (const nested of removed.querySelectorAll('[data-id]'))
        expanded.delete(nested.dataset.id);
    }
    if (expanded.delete(String(id)) || removed?.tagName === 'DETAILS') persistExpanded();
    if (invalidateBookmarks()) return;
    if (folderEl(info.parentId)?.querySelector(':scope > .row-group')) {
      refreshFolder(info.parentId);
      return;
    }
    if (!removed) return;
    const root = removed.closest('#tree > details');
    groups.forget(removed);
    removed.remove();
    if (root && !root.querySelector('.bm, details, .row-group')) root.remove();
    navigation.reset();
    updateEmpty();
  });

  chrome.bookmarks.onChanged.addListener(async (id) => {
    if (invalidateBookmarks()) return;
    const seq = renderSeq;
    let node;
    try {
      [node] = await chrome.bookmarks.get(id);
    } catch {
      return;
    }
    if (seq !== renderSeq || !node) return;
    if (folderEl(node.parentId)?.querySelector(':scope > .row-group')) {
      refreshFolder(node.parentId);
      return;
    }
    const el = byId(id);
    if (!el) return;
    if (el.tagName === 'DETAILS') {
      el.querySelector('summary span').textContent = node.title || t('bookmark.folder');
    } else {
      updateBookmarkElement(el, node);
      navigation.reset();
    }
  });

  chrome.bookmarks.onMoved.addListener((_id, info) => {
    if (invalidateBookmarks()) return;
    refreshFolder(info.parentId);
    if (info.oldParentId !== info.parentId) refreshFolder(info.oldParentId);
  });

  chrome.bookmarks.onChildrenReordered.addListener((id) => {
    if (invalidateBookmarks()) return;
    refreshFolder(id);
  });

  chrome.bookmarks.onImportEnded.addListener(() => {
    rootCache = null;
    bookmarks.clear();
    dirty = false;
    if (visible()) render();
    else dirty = true;
  });

  tree.addEventListener(
    'toggle',
    (event) => {
      const d = event.target;
      if (d.tagName !== 'DETAILS') return;
      const id = d.dataset.id;
      const summary = d.querySelector(':scope > summary');
      summary?.setAttribute('aria-expanded', String(d.open));
      if (id === TABS_ID) {
        if (!q.value.trim()) {
          tabsOpen = d.open;
          writeLocal('tabsOpen', tabsOpen);
        }
        if (!d.open) invalidateFolder(id);
        else if (d.childElementCount === 1) {
          if (q.value.trim()) render();
          else renderTabs();
        }
        return;
      }
      if (d.open) expanded.add(id);
      else expanded.delete(id);
      persistExpanded();
      if (d.open) loadFolder(d);
      else invalidateFolder(id);
    },
    true,
  );

  tree.addEventListener(
    'click',
    (event) => {
      const more = event.target.closest('#more');
      if (more) return;
      const a = event.target.closest('.bm');
      if (!a || a.classList.contains('unsupported')) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        // タブは新しいタブで開き直さず、そのタブに切り替える
        if (a.dataset.tabId) {
          event.preventDefault();
          tabs.activate(Number(a.dataset.tabId));
        }
        return;
      }
      event.preventDefault();
      onOpen(a.href, a.querySelector('span').textContent, { force: Boolean(a.dataset.tabId) });
    },
    true,
  );

  tree.addEventListener('auxclick', (event) => {
    const a = event.target.closest('.bm.tab');
    if (!a || event.button !== 1) return;
    event.preventDefault();
    tabs.activate(Number(a.dataset.tabId));
  });

  function updateWebSearch() {
    const query = q.value.trim();
    webSearch.hidden = !query;
    webSearch.querySelector('span').textContent = t('search.web', {
      engine: getSearchEngine(),
      query,
    });
  }

  webSearch.addEventListener('click', () => {
    const query = q.value.trim();
    if (query) onOpen(webSearchUrl(query, getSearchEngine()), '', { force: true });
  });
  q.addEventListener('input', (event) => {
    updateWebSearch();
    if (!event.isComposing) scheduleRender(0);
  });
  q.addEventListener('compositionend', () => scheduleRender(0));
  q.addEventListener('keydown', async (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (renderedQuery !== q.value.trim()) {
        clearTimeout(timer);
        await render();
        if (!visible() || renderedQuery !== q.value.trim()) return;
      }
      navigation.firstRow()?.focus();
    } else if (event.key === 'Enter') {
      const query = q.value.trim();
      if (!query) return;
      event.preventDefault();
      if (renderedQuery !== query) {
        clearTimeout(timer);
        await render();
      }
      if (!visible() || q.value.trim() !== query || renderedQuery !== query) return;
      const first = tree.querySelector('.bm:not(.unsupported)');
      // 一致するものがなく、URL として読めるならそのページを開く
      const url = first ? null : toUrl(query);
      if (first) {
        first.click();
      } else if (url) {
        onOpen(url, '', { force: true });
      }
    }
  });

  return {
    updateWebSearch,
    onListShown() {
      clearTimeout(releaseTimer);
      if (dirty || renderedQuery !== q.value.trim() || (tabsDirty && renderedQuery)) {
        dirty = false;
        render();
      } else if (tabsDirty) {
        renderTabs();
      } else {
        navigation.reset();
      }
    },
    onListHidden() {
      // ページを使い続けている間は、一覧や検索用データを保持し続けない。
      if (!renderedQuery) listScroll = tree.scrollTop;
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        if (visible()) return;
        ++renderSeq;
        dirty = true;
        rootCache = null;
        bookmarks.clear();
        tabs.clear();
        groups.forget(tree);
        tree.replaceChildren();
        navigation.reset();
      }, 5000);
    },
    updateLanguage() {
      updateWebSearch();
      if (visible()) render();
      else dirty = true;
    },
  };
}
