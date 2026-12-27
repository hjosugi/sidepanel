// 検索を始めるまでツリー全体は要求しない。検索に必要なフィールドだけを
// パネル内に持ち、ブックマークの変更時にまとめて破棄する。
function normalize(text) {
  return text.normalize('NFKC').toLowerCase();
}

function index(nodes, rows = []) {
  for (const { id, title, url, children } of nodes) {
    if (children) index(children, rows);
    if (!url) continue;
    let text = `${title}\n${url}`;
    if (url.includes('%')) {
      try {
        text += `\n${decodeURI(url)}`;
      } catch {
        // 不完全なエスケープを含む URL は元の表記で検索する
      }
    }
    rows.push({ id, title, url, text: normalize(text) });
  }
  return rows;
}

export function createBookmarkSearch(bookmarks, getRoots = () => null) {
  let pending;

  async function buildIndex() {
    // すべて直下のブックマークなら、一覧で読んだデータだけで足りる。
    // 閉じた子フォルダや取得できなかったルートがあれば全体を要求する。
    const roots = await getRoots();
    if (roots?.length && roots.every(({ children }) => children?.every((node) => node.url))) {
      return index(roots);
    }
    return index(await bookmarks.getTree());
  }

  async function search(query) {
    // 引用符を使った検索はブラウザの解釈に任せる。
    if (!query.includes('"')) {
      pending ??= buildIndex().catch(() => null);
      const rows = await pending;
      if (rows) {
        const words = normalize(query).split(/\s+/u).filter(Boolean);
        return rows.filter(({ text }) => words.every((word) => text.includes(word)));
      }
    }
    return bookmarks
      .search(query)
      .then((nodes) => nodes.filter((node) => node.url))
      .catch(() => []);
  }

  return {
    search,
    clear() {
      pending = null;
    },
  };
}
