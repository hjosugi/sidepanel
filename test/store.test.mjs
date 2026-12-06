import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_SETTINGS,
  isMobileHost,
  layoutPatch,
  MAX_PAGES,
  MAX_PINS,
  normalizeSettings,
  reorderPins,
} from '../src/shared/store.js';

test('defaults', () => {
  assert.deepEqual(normalizeSettings(), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings('broken'), DEFAULT_SETTINGS);
});

test('older settings use Google and an explicit Bing preference is retained', () => {
  const old = normalizeSettings({ lang: 'ja', maxPages: 4 });
  assert.equal(old.searchEngine, 'Google');
  assert.equal(old.maxPages, 4);
  assert.equal(old.lang, 'ja');
  assert.equal(normalizeSettings({ searchEngine: 'Bing' }).searchEngine, 'Bing');
  assert.equal(normalizeSettings({ searchEngine: 'https://other.example' }).searchEngine, 'Google');
});

test('pin reordering uses the saved URLs if another panel added or removed a pin', () => {
  const a = { url: 'https://a.example/' };
  const b = { url: 'https://b.example/' };
  const c = { url: 'https://c.example/' };
  const pins = [c, a, b];
  assert.deepEqual(reorderPins(pins, b.url, a.url), [c, b, a]);
  assert.deepEqual(reorderPins(pins, a.url, b.url), [c, b, a]);
  assert.deepEqual(reorderPins(pins, 'https://removed.example/', b.url), pins);
});

test('maxPages is clamped', () => {
  assert.equal(normalizeSettings({ maxPages: 0 }).maxPages, 1);
  assert.equal(normalizeSettings({ maxPages: 99 }).maxPages, MAX_PAGES);
  assert.equal(normalizeSettings({ maxPages: '2' }).maxPages, 2);
  assert.equal(normalizeSettings({ maxPages: 'x' }).maxPages, DEFAULT_SETTINGS.maxPages);
});

test('desktop hosts are cleaned', () => {
  assert.deepEqual(
    normalizeSettings({ desktopHosts: ['Reddit.com', 'reddit.com', '*://bad/*', ' x.com ', 42] })
      .desktopHosts,
    ['reddit.com', 'x.com'],
  );
});

test('other values are kept', () => {
  const settings = normalizeSettings({ lang: 'ja', layout: 'mobile' });
  assert.equal(settings.lang, 'ja');
  assert.equal(settings.layout, 'mobile');
});

test('desktop layout is the default, also for settings saved by 1.6 with mobileUA', () => {
  assert.equal(normalizeSettings().layout, 'desktop');
  const old = normalizeSettings({ mobileUA: true, desktopHosts: ['chatgpt.com'] });
  assert.equal(old.layout, 'desktop');
  assert.equal('mobileUA' in old, false);
  assert.deepEqual(old.desktopHosts, ['chatgpt.com']);
  assert.equal(normalizeSettings({ layout: 'tablet' }).layout, 'desktop');
});

test('a site uses the layout opposite to the default only when listed', () => {
  const desktop = normalizeSettings({ mobileHosts: ['x.com'], desktopHosts: ['a.com'] });
  assert.equal(isMobileHost(desktop, 'x.com'), true);
  assert.equal(isMobileHost(desktop, 'mobile.x.com'), true);
  assert.equal(isMobileHost(desktop, 'a.com'), false);
  assert.equal(isMobileHost(desktop, ''), false);
  const mobile = { ...desktop, layout: 'mobile' };
  assert.equal(isMobileHost(mobile, 'a.com'), false);
  assert.equal(isMobileHost(mobile, 'x.com'), true);
  assert.equal(isMobileHost(mobile, 'b.com'), true);
});

test('switching a site edits the list for the current default', () => {
  const desktop = normalizeSettings({ mobileHosts: ['x.com'] });
  assert.deepEqual(layoutPatch(desktop, 'a.com', true), { mobileHosts: ['x.com', 'a.com'] });
  assert.deepEqual(layoutPatch(desktop, 'm.x.com', false), { mobileHosts: [] });
  const mobile = normalizeSettings({ layout: 'mobile', desktopHosts: ['a.com'] });
  assert.deepEqual(layoutPatch(mobile, 'b.com', false), { desktopHosts: ['a.com', 'b.com'] });
  assert.deepEqual(layoutPatch(mobile, 'a.com', true), { desktopHosts: [] });
});

test('pins keep only unique http(s) URLs', () => {
  const pins = normalizeSettings({
    pins: [
      { url: 'https://a.com/', name: ' A ' },
      { url: 'https://a.com/', name: 'dup' },
      { url: 'javascript:alert(1)', name: 'bad' },
      { url: 'chrome://settings', name: 'chrome' },
      { url: 'http://b.com/x' },
      'broken',
      null,
    ],
  }).pins;
  assert.deepEqual(pins, [
    { url: 'https://a.com/', name: 'A' },
    { url: 'http://b.com/x', name: '' },
  ]);
  const many = Array.from({ length: MAX_PINS + 5 }, (_, i) => ({ url: `https://s${i}.com/` }));
  assert.equal(normalizeSettings({ pins: many }).pins.length, MAX_PINS);
});

test('startup falls back to the last page', () => {
  assert.equal(normalizeSettings({ startup: 'url' }).startup, 'url');
  assert.equal(normalizeSettings({ startup: 'nope' }).startup, 'last');
  assert.equal(normalizeSettings({ startUrl: 'https://a.com/x' }).startUrl, 'https://a.com/x');
  assert.equal(normalizeSettings({ startUrl: 'javascript:alert(1)' }).startUrl, '');
});

test('unframed hosts default to Claude but can be emptied', () => {
  assert.deepEqual(normalizeSettings().unframedHosts, ['claude.ai']);
  assert.deepEqual(normalizeSettings({ unframedHosts: [] }).unframedHosts, []);
  assert.deepEqual(
    normalizeSettings({ unframedHosts: ['Example.com', 'bad host'] }).unframedHosts,
    ['example.com'],
  );
});

test('zoom keeps only known levels and valid hosts', () => {
  assert.equal(normalizeSettings({ zoom: 1.25 }).zoom, 1.25);
  assert.equal(normalizeSettings({ zoom: 1.3 }).zoom, 1);
  assert.equal(normalizeSettings({ zoom: '1.25' }).zoom, 1);
  assert.deepEqual(
    normalizeSettings({ siteZoom: { 'a.com': 1.5, 'b.com': 3, 'bad host': 1.5, 'c.com': 'x' } })
      .siteZoom,
    { 'a.com': 1.5 },
  );
  assert.deepEqual(normalizeSettings({ siteZoom: ['a.com'] }).siteZoom, {});
});
