import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/content/spa.js', import.meta.url), 'utf8');
const origin = 'chrome-extension://panel';

function load(hostname, ancestorOrigins = [origin]) {
  const events = new Map();
  const parent = {};
  let skipped = 0;
  const transition = {
    ready: Promise.resolve(),
    skipTransition() {
      skipped++;
    },
  };
  const document = {
    startViewTransition(update) {
      assert.equal(this, document);
      update();
      return transition;
    },
  };
  const start = document.startViewTransition;
  runInNewContext(source, {
    document,
    location: { hostname, ancestorOrigins },
    history: {},
    parent,
    addEventListener: (type, fn) => events.set(type, fn),
    removeEventListener: (type) => events.delete(type),
  });
  function prepare(sender = parent, from = origin) {
    events.get('message')?.({
      source: sender,
      origin: from,
      data: { __sidepanel: 1, type: 'skip-transitions' },
    });
  }
  return { document, prepare, start, transition, skipped: () => skipped };
}

test('YouTube in the panel skips only the animation, once per transition', () => {
  const page = load('www.youtube.com');
  page.prepare({});
  page.prepare(undefined, 'chrome-extension://another');
  assert.equal(page.document.startViewTransition, page.start);
  page.prepare();
  page.prepare();
  let updates = 0;
  const result = page.document.startViewTransition(() => updates++);
  assert.equal(result, page.transition);
  assert.equal(updates, 1);
  assert.equal(page.skipped(), 1);
});

test('ordinary tabs, nested frames and other sites keep native transitions', () => {
  for (const page of [
    load('www.youtube.com', []),
    load('www.youtube.com', ['https://example.org', origin]),
    load('www.youtube.com.example.org'),
    load('example.org'),
  ]) {
    page.prepare();
    assert.equal(page.document.startViewTransition, page.start);
  }
});
