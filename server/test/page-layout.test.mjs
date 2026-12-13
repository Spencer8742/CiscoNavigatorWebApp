import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PrefsStore } from '../dist/testkit.js';

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'page-layout-'));
  try {
    await fn(dir, () => new PrefsStore(join(dir, 'dashboard.yaml')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('layout editing is off and no page is free-placed by default', async () => {
  await withStore(async (_dir, open) => {
    const prefs = open().for('office');
    assert.equal(prefs.layoutEditing, false);
    assert.deepEqual(prefs.pageLayouts, {});
  });
});

test('a saved page layout belongs to the panel that saved it and survives a restart', async () => {
  await withStore(async (dir, open) => {
    const store = open();
    const layout = { 'home.time': { x: 5, y: 5, w: 40, h: 20 }, 'home.scenes': { x: 0, y: 60, w: 50, h: 30, hidden: true } };
    assert.equal(store.setPageLayout('home', layout, 'office'), null);

    assert.deepEqual(store.for('office').pageLayouts.home, layout);
    assert.deepEqual(store.for('kitchen').pageLayouts, {});

    const again = open();
    assert.deepEqual(again.for('office').pageLayouts.home, layout);
    const file = JSON.parse(await readFile(join(dir, 'panel-prefs.json'), 'utf8'));
    assert.deepEqual(file.panels.office.pageLayouts.home, layout);
  });
});

test('saving one page keeps the others, and null puts a page back to its default', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    store.setPageLayout('home', { a: { x: 0, y: 0, w: 10, h: 10 } }, 'office');
    store.setPageLayout('controls:lights', { b: { x: 1, y: 1, w: 10, h: 10 } }, 'office');
    assert.deepEqual(Object.keys(store.for('office').pageLayouts).sort(), ['controls:lights', 'home']);

    assert.equal(store.setPageLayout('home', null, 'office'), null);
    assert.deepEqual(Object.keys(store.for('office').pageLayouts), ['controls:lights']);
  });
});

test('boxes are clamped onto the page and junk is dropped, not saved', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    const problem = store.setPageLayout(
      'home',
      {
        off: { x: 95, y: -10, w: 30, h: 0.5 },
        bad: { x: 'left', y: 0, w: 10, h: 10 },
        // An own `__proto__` key, as JSON.parse produces from a socket frame.
        ...JSON.parse('{"__proto__": {"x": 0, "y": 0, "w": 10, "h": 10}}'),
        'not ok': { x: 0, y: 0, w: 10, h: 10 },
      },
      'office',
    );
    assert.equal(problem, null);
    assert.deepEqual(store.for('office').pageLayouts.home, { off: { x: 70, y: 0, w: 30, h: 2 } });
  });
});

test('bad keys and non-objects are refused', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    assert.equal(store.setPageLayout('../etc', {}, 'office'), 'Invalid layout key');
    assert.equal(store.setPageLayout('__proto__', {}, 'office'), 'Invalid layout key');
    assert.equal(store.setPageLayout('home', [1, 2], 'office'), 'Invalid page layout');
    assert.equal(store.setPageLayout('home', 'x', 'office'), 'Invalid page layout');
  });
});

test('panels saved before Hermes existed see its page once', async () => {
  await withStore(async (dir, open) => {
    await writeFile(
      join(dir, 'panel-prefs.json'),
      JSON.stringify({ version: 3, default: {}, panels: { office: { visiblePages: ['home', 'plex'] } } }),
    );
    assert.deepEqual(open().for('office').visiblePages, ['home', 'plex', 'hermes']);
  });
});

test('a hand-edited prefs file with a broken layout still loads', async () => {
  await withStore(async (dir, open) => {
    await writeFile(
      join(dir, 'panel-prefs.json'),
      JSON.stringify({
        version: 3,
        default: {},
        panels: { office: { pageLayouts: { home: { ok: { x: 1, y: 2, w: 3, h: 4 }, nope: 7 }, 'bad key!': {} } } },
      }),
    );
    assert.deepEqual(open().for('office').pageLayouts, { home: { ok: { x: 1, y: 2, w: 3, h: 4 } } });
  });
});

test('a natural size is kept when both halves are sane, and dropped otherwise', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    store.setPageLayout(
      'home',
      {
        ok: { x: 0, y: 0, w: 10, h: 10, bw: 12.345, bh: 6 },
        half: { x: 0, y: 0, w: 10, h: 10, bw: 12 },
        huge: { x: 0, y: 0, w: 10, h: 10, bw: 1e9, bh: 6 },
        text: { x: 0, y: 0, w: 10, h: 10, bw: '12', bh: 6 },
      },
      'office',
    );
    assert.deepEqual(store.for('office').pageLayouts.home, {
      ok: { x: 0, y: 0, w: 10, h: 10, bw: 12.35, bh: 6 },
      half: { x: 0, y: 0, w: 10, h: 10 },
      huge: { x: 0, y: 0, w: 10, h: 10 },
      text: { x: 0, y: 0, w: 10, h: 10 },
    });
  });
});
