// 一時プロファイルとローカルの 2 サイトでパネルの操作を計測する。
// EXTENSION_DIR=/path/to/unpacked node scripts/bench.mjs で別の版とも比較できる。

import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Cdp,
  closeTarget,
  extensionUrls,
  launchBrave,
  listTargets,
  newTab,
  waitFor,
} from './cdp.mjs';

const brave = await launchBrave(
  process.argv[2] ?? process.env.EXTENSION_DIR ?? new URL('..', import.meta.url).pathname,
);
let launcher;
let panel;
const sites = [];
let requests = 0;
try {
  const urls = await extensionUrls(brave.port);
  const tab = await newTab(brave.port, urls.options);
  launcher = await Cdp.connect(tab.webSocketDebuggerUrl);
  await waitFor(() => launcher.evaluate('Boolean(chrome.windows)'));
  const count = 3000;
  for (const name of ['one', 'two']) {
    const site = createServer((req, res) => {
      if (req.url === '/') requests++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>${name}</title><textarea></textarea>`);
    });
    sites.push(site);
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
  }
  const pages = sites.map((site) => `http://127.0.0.1:${site.address().port}/`);
  await launcher.evaluate(`(async () => {
    const pins = Array.from({length: 12}, (_, i) => ({url: 'https://pin'+i+'.example/',name:'Pin '+i}));
    await chrome.storage.local.set({settings:{startup:'list',pins}});
    for (let i = 0; i < ${count}; i+=100) {
      await Promise.all(Array.from({length:100}, (_, j) => chrome.bookmarks.create({
        parentId: '1', url: 'https://example.org/'+(i+j), title: 'bookmark '+(i+j)+' word'+j
      })));
    }
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({windowId:w.id});
  })()`);
  const target = await waitFor(async () =>
    (await listTargets(brave.port)).find((t) => t.url === urls.panel),
  );
  panel = await Cdp.connect(target.webSocketDebuggerUrl);
  await waitFor(() => panel.evaluate("!!document.querySelector('#tree details .bm')"));
  await closeTarget(brave.port, tab.id);
  await delay(500);

  const list = await panel.evaluate(`(${measureList})()`);
  for (const [i, url] of pages.entries()) {
    await panel.evaluate(`(()=>{
      const input=document.getElementById('address');
      input.focus();
      input.value=${JSON.stringify(url)};
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    })()`);
    await waitFor(() =>
      panel.evaluate(
        `document.querySelector('iframe:not([hidden])')?.title==='${i === 0 ? 'one' : 'two'}'`,
      ),
    );
  }
  await delay(300);
  const viewer = await panel.evaluate(`(${measureViewer})()`);
  await delay(500);
  const results = { bookmarks: count, ...list, ...viewer, repeatLoads: requests - 2 };
  if (process.env.VERBOSE) console.log(results);
  for (const [key, value] of Object.entries(results)) {
    if (!Array.isArray(value)) continue;
    value.sort((a, b) => a - b);
    results[`${key}MedianMs`] = Number(value[Math.floor(value.length / 2)].toFixed(2));
    delete results[key];
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  launcher?.close();
  panel?.close();
  for (const site of sites) site.close();
  await brave.close();
}

// 次の 2 関数はパネル内で実行する。入力やクリックからレイアウトが確定するまでを測る。
async function measureList() {
  const tree = document.getElementById('tree');
  const q = document.getElementById('q');
  const result = { mounted: tree.querySelectorAll('.bm').length, search: [], clear: [] };
  const measure = (text) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Tree update timed out')), 5000);
      const observe = new MutationObserver(() => {
        const row = tree.querySelector(text ? ':scope > .bm' : 'details .bm');
        if (!row || (text && !row.textContent.includes(text))) return;
        row.getBoundingClientRect();
        observe.disconnect();
        clearTimeout(timeout);
        resolve(performance.now() - start);
      });
      observe.observe(tree, { childList: true, subtree: true });
      const start = performance.now();
      q.value = text;
      q.dispatchEvent(new Event('input'));
    });
  for (let i = 0; i < 7; i++) {
    await new Promise((r) => setTimeout(r, 100));
    result.search.push(await measure(`word${i + 10}`));
    await new Promise((r) => setTimeout(r, 100));
    result.clear.push(await measure(''));
  }
  result.firstSearchMs = Math.round(result.search[0]);
  return result;
}

async function measureViewer() {
  const dock = document.getElementById('dock');
  const result = { switchPage: [], addedNodes: 0, reports: [] };
  const observer = new MutationObserver((records) => {
    for (const record of records) result.addedNodes += record.addedNodes.length;
  });
  observer.observe(dock, { childList: true });
  for (let i = 0; i < 50; i++) {
    await new Promise(requestAnimationFrame);
    const item = dock.querySelectorAll('.tab')[i % 2];
    const start = performance.now();
    const pageId = item.dataset.pageId;
    item.querySelector('.dock-open').click();
    dock.getBoundingClientRect();
    result.switchPage.push(performance.now() - start);
    if (dock.querySelector('.current')?.dataset.pageId !== pageId)
      throw new Error('Tab switch failed');
  }
  await Promise.resolve();
  observer.disconnect();
  const frame = document.querySelector('iframe:not([hidden])');
  for (let i = 0; i < 7; i++) {
    await new Promise(requestAnimationFrame);
    const start = performance.now();
    for (let j = 0; j < 50; j++) {
      dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          data: {
            __sidepanel: 1,
            type: 'page',
            url: frame.src,
            title: `Chat ${Math.floor(j / 2)}`,
          },
        }),
      );
    }
    dock.getBoundingClientRect();
    result.reports.push(performance.now() - start);
  }
  const input = document.getElementById('address');
  input.focus();
  input.value = frame.src;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return result;
}
