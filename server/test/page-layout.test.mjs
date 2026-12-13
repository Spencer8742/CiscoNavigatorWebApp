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

/* ── Keys added in the editor ─────────────────────────────────────────────*/

const BOX = { x: 0, y: 0, w: 10, h: 10 };
const LAPTOP = { id: 'added-1', action: '@tv:office_lg:input:HDMI_2', name: 'Laptop', icon: 'input' };

test('added keys are saved with the layout their boxes are in, per panel, and survive a restart', async () => {
  await withStore(async (dir, open) => {
    const store = open();
    assert.deepEqual(store.for('office').pageButtons, {}, 'none by default');

    const problem = store.setPageLayout('controls:desk', { 'added-1': BOX }, 'office', [LAPTOP]);
    assert.equal(problem, null);
    assert.deepEqual(store.for('office').pageButtons, { 'controls:desk': [LAPTOP] });
    assert.deepEqual(store.for('kitchen').pageButtons, {}, 'another panel is not touched');

    assert.deepEqual(open().for('office').pageButtons, { 'controls:desk': [LAPTOP] });
    const file = JSON.parse(await readFile(join(dir, 'panel-prefs.json'), 'utf8'));
    assert.deepEqual(file.panels.office.pageButtons['controls:desk'], [LAPTOP]);
  });
});

test('a save without keys leaves them alone; an empty list or a reset removes them', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    store.setPageLayout('controls:desk', { 'added-1': BOX }, 'office', [LAPTOP]);

    // An older panel, or a page that takes no keys, sends none at all.
    store.setPageLayout('controls:desk', { 'added-1': { ...BOX, x: 5 } }, 'office');
    assert.deepEqual(store.for('office').pageButtons['controls:desk'], [LAPTOP]);

    store.setPageLayout('controls:desk', { a: BOX }, 'office', []);
    assert.equal('controls:desk' in store.for('office').pageButtons, false, 'the last key was removed');

    store.setPageLayout('controls:desk', { 'added-1': BOX }, 'office', [LAPTOP]);
    assert.equal(store.setPageLayout('controls:desk', null, 'office'), null);
    assert.deepEqual(store.for('office').pageButtons, {}, 'Reset page takes the added keys with it');
    assert.deepEqual(store.for('office').pageLayouts, {});
  });
});

test('added keys are bounded and junk is dropped, not saved', async () => {
  await withStore(async (_dir, open) => {
    const store = open();
    assert.equal(
      store.setPageLayout('controls:desk', { a: BOX }, 'office', 'not a list'),
      'Invalid page buttons',
    );

    store.setPageLayout('controls:desk', { a: BOX }, 'office', [
      LAPTOP,
      { ...LAPTOP, name: 'Duplicate id' },
      { id: 'bad id!', action: '@x', name: 'x', icon: 'input' },
      { id: '__proto__', action: '@x', name: 'x', icon: 'input' },
      { id: 'no-action', action: '   ', name: 'x', icon: 'input' },
      { id: 'long-action', action: 'a'.repeat(201), name: 'x', icon: 'input' },
      { id: 'ctrl', action: '@tv:x\nrm -rf', name: 'x', icon: 'input' },
      { id: 'odd', action: '@ha:scene.movie', name: `  ${'N'.repeat(60)}\u0007 `, icon: '<svg onload=x>' },
      { id: 'unnamed', action: 'desk.sleep', icon: 'moon' },
      7,
      null,
    ]);
    assert.deepEqual(store.for('office').pageButtons['controls:desk'], [
      LAPTOP,
      // Cut to length rather than refused, and an icon that is not a name falls back.
      { id: 'odd', action: '@ha:scene.movie', name: 'N'.repeat(40), icon: 'grid' },
      // A missing name is kept empty: the panel draws the action's own name.
      { id: 'unnamed', action: 'desk.sleep', name: '', icon: 'moon' },
    ]);

    const many = Array.from({ length: 60 }, (_, i) => ({ ...LAPTOP, id: `added-${i}` }));
    store.setPageLayout('controls:desk', { a: BOX }, 'office', many);
    assert.equal(store.for('office').pageButtons['controls:desk'].length, 48, 'capped per page');
  });
});

test('a hand-edited prefs file with broken added keys still loads', async () => {
  await withStore(async (dir, open) => {
    await writeFile(
      join(dir, 'panel-prefs.json'),
      JSON.stringify({
        version: 3,
        default: {},
        panels: {
          office: {
            pageButtons: {
              'controls:desk': [LAPTOP, { id: 'x' }, 'nope'],
              'controls:empty': [{ id: 'y' }],
              'bad key!': [LAPTOP],
              'controls:junk': 'nope',
            },
          },
        },
      }),
    );
    assert.deepEqual(open().for('office').pageButtons, { 'controls:desk': [LAPTOP] });
  });
});
