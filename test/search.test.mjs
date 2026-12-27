import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBookmarkSearch } from '../src/sidepanel/search.js';

test('reuse complete folder listings, but search inside closed or unavailable roots', async () => {
  const bookmark = { id: '1', title: 'Example', url: 'https://example.org/' };
  let reads = 0;
  const roots = [{ children: [bookmark] }];
  const bookmarks = createBookmarkSearch(
    {
      async getTree() {
        reads++;
        return [{ children: [bookmark] }];
      },
    },
    () => roots,
  );
  for (const [children, expectedReads] of [
    [[bookmark], 0],
    [[{ id: '2', title: 'folder' }], 1],
    [null, 2],
  ]) {
    roots[0].children = children;
    bookmarks.clear();
    assert.equal((await bookmarks.search('example'))[0].id, '1');
    assert.equal(reads, expectedReads);
  }
});

test('search reads the tree once, including nested folders and non-ASCII URLs', async () => {
  let reads = 0;
  const bookmarks = createBookmarkSearch({
    async getTree() {
      ++reads;
      return [
        {
          children: [
            { id: '1', title: 'Ｇｅｍｉｎｉ', url: 'https://example.com/%E6%A4%9C%E7%B4%A2' },
            {
              title: 'Gemini',
              children: [{ id: '2', title: 'GEMINI', url: 'https://example.org/%zz' }],
            },
          ],
        },
      ];
    },
  });
  assert.equal(reads, 0);
  const [both, first, second] = await Promise.all(
    ['gemini', '検索　GEMINI', 'example.org Gemi'].map(bookmarks.search),
  );
  assert.equal(reads, 1);
  assert.deepEqual(
    both.map((hit) => hit.id),
    ['1', '2'],
  );
  assert.deepEqual(
    first.map((hit) => hit.id),
    ['1'],
  );
  assert.deepEqual(
    second.map((hit) => hit.id),
    ['2'],
  );
  bookmarks.clear();
  await bookmarks.search('example');
  assert.equal(reads, 2);
});

test('the browser handles quoted phrases and searches if indexing is unavailable', async () => {
  let reads = 0;
  const bookmarks = createBookmarkSearch({
    async getTree() {
      ++reads;
      throw new Error('unavailable');
    },
    async search(query) {
      return [{ title: 'folder' }, { title: query, url: 'https://example.org/' }];
    },
  });
  assert.deepEqual(await bookmarks.search('"the phrase"'), [
    { title: '"the phrase"', url: 'https://example.org/' },
  ]);
  assert.equal(reads, 0);
  assert.equal((await bookmarks.search('foo'))[0].title, 'foo');
});
