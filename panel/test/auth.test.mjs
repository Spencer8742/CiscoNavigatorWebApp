import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The token must survive every reload the panel can do to itself.
 *
 * It arrives in the provisioned URL and is stripped from the address once
 * cached. If the cache write failed, or RoomOS wipes storage while the panel
 * runs (daily, by default), a plain `location.reload()` of the stripped
 * address comes back with no token, and nothing on the panel can fix that.
 */

const bundle = await build({
  entryPoints: [new URL('../src/net/auth.ts', import.meta.url).pathname],
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});

let moduleId = 0;

/**
 * A fresh copy of the module on a page at `href`, with storage that behaves
 * as `storage` says: 'ok', 'throws', or 'silent' (accepts and keeps nothing).
 */
async function boot(t, href, storage = 'ok') {
  const saved = { window: globalThis.window, localStorage: globalThis.localStorage };
  const page = {
    href,
    replaced: [],
    reloads: 0,
  };
  const location = {
    get href() {
      return page.href;
    },
    get search() {
      return new URL(page.href).search;
    },
    get protocol() {
      return new URL(page.href).protocol;
    },
    get host() {
      return new URL(page.href).host;
    },
    replace(url) {
      page.replaced.push(url);
    },
    reload() {
      page.reloads += 1;
    },
  };
  globalThis.window = {
    location,
    history: {
      replaceState(_state, _title, url) {
        page.href = new URL(url, page.href).href;
      },
    },
  };
  const items = new Map();
  globalThis.localStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem(key, value) {
      if (storage === 'throws') throw new Error('QuotaExceededError');
      if (storage === 'ok') items.set(key, String(value));
    },
    clear: () => items.clear(),
  };
  t.after(() => {
    globalThis.window = saved.window;
    globalThis.localStorage = saved.localStorage;
  });

  const auth = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#${++moduleId}`
  );
  auth.initAuth();
  return { auth, page, storage: globalThis.localStorage };
}

test('the token is stripped from the address once it is safely cached', async (t) => {
  const { auth, page } = await boot(t, 'https://panel.lan/?t=secret&panel=office');
  assert.equal(auth.getToken(), 'secret');
  assert.equal(page.href, 'https://panel.lan/?panel=office');
});

test('a cache write that throws leaves the token in the address', async (t) => {
  const { auth, page } = await boot(t, 'https://panel.lan/?t=secret&panel=office', 'throws');
  assert.equal(auth.getToken(), 'secret');
  assert.equal(page.href, 'https://panel.lan/?t=secret&panel=office');
});

test('a cache write that silently keeps nothing leaves the token in the address', async (t) => {
  const { page } = await boot(t, 'https://panel.lan/?t=secret', 'silent');
  assert.equal(page.href, 'https://panel.lan/?t=secret');
});

test('reloading after storage is wiped comes back with the token and the panel id', async (t) => {
  const { auth, page, storage } = await boot(t, 'https://panel.lan/?t=secret&panel=office#x');
  assert.equal(page.href, 'https://panel.lan/?panel=office#x');

  storage.clear(); // RoomOS's daily cleanup, while the panel runs
  auth.reloadPanel();

  assert.equal(page.reloads, 0, 'a plain reload would load the stripped address');
  assert.equal(page.replaced.length, 1);
  const next = new URL(page.replaced[0]);
  assert.equal(next.searchParams.get('t'), 'secret');
  assert.equal(next.searchParams.get('panel'), 'office');
  assert.equal(next.hash, '', 'a fragment-only change would scroll, not load');
});

test('an address that still has the token is simply reloaded', async (t) => {
  const { auth, page } = await boot(t, 'https://panel.lan/?t=secret', 'throws');
  auth.reloadPanel();
  assert.equal(page.reloads, 1);
  assert.deepEqual(page.replaced, []);
});

test('reloadUrl leaves an address alone when there is no token to restore', async (t) => {
  const { auth } = await boot(t, 'https://panel.lan/');
  assert.equal(auth.reloadUrl('https://panel.lan/?panel=hall', null), 'https://panel.lan/?panel=hall');
  assert.equal(auth.reloadUrl('not a url', 'secret'), 'not a url');
});
