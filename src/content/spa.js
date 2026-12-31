// MAIN world で history.pushState / replaceState を監視し、SPA の URL 変更を
// ISOLATED world の tracker.js に知らせる。
(() => {
  const ancestors = location.ancestorOrigins;
  if (ancestors.length !== 1 || !ancestors[0].startsWith('chrome-extension://')) return;

  // Brave 159 の YouTube で View Transition の描画中に Compositor が停止した疑い。
  // このパネル内だけ、描画用のスナップショットを作る前にアニメーションを
  // 省く。DOM 更新、戻り値、finished の完了・失敗はブラウザーに任せる。
  const start = document.startViewTransition;
  if (location.hostname === 'www.youtube.com' && typeof start === 'function') {
    // MAIN world からは拡張 ID が分からない。他の拡張が開いたフレームは変更しない。
    addEventListener('message', function prepare(event) {
      if (event.source !== parent || event.origin !== ancestors[0]) return;
      if (event.data?.__sidepanel !== 1 || event.data.type !== 'skip-transitions') return;
      removeEventListener('message', prepare);
      document.startViewTransition = function (...args) {
        const transition = start.apply(this, args);
        transition.ready.catch(() => {}); // skipTransition で AbortError になる
        transition.skipTransition();
        return transition;
      };
    });
  }

  const notify = () => window.dispatchEvent(new Event('__sidepanel-location'));

  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    if (typeof original !== 'function') continue;
    history[method] = function patched(...args) {
      const result = original.apply(this, args);
      notify();
      return result;
    };
  }

  addEventListener('popstate', notify);
  addEventListener('hashchange', notify);
})();
