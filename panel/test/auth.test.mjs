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
    assigned: [],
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
    assign(url) {
      page.assigned.push(url);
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

/*
 * Setting a panel up from a browser somewhere else: `&setup=1` beside the
 * panel's name. It has to reach the backend on the socket's address, because
 * that is where the backend decides whether this is the panel or somebody
 * setting it up — and it has to survive the reloads above.
 */

test('a browser setting a panel up says so on the socket, and a panel does not', async (t) => {
  const desk = await boot(t, 'https://panel.lan/?t=secret&panel=office&setup=1');
  assert.equal(desk.auth.isSetup(), true);
  assert.equal(desk.auth.getPanelId(), 'office');
  const socket = new URL(desk.auth.socketUrl());
  assert.equal(socket.searchParams.get('panel'), 'office');
  assert.equal(socket.searchParams.get('setup'), '1');
  assert.equal(desk.page.href, 'https://panel.lan/?panel=office&setup=1', 'only the token leaves the address');

  const wall = await boot(t, 'https://panel.lan/?t=secret&panel=office');
  assert.equal(wall.auth.isSetup(), false);
  assert.equal(new URL(wall.auth.socketUrl()).searchParams.has('setup'), false);

  // Only "1" means it: a stray value must not turn a wall panel into a
  // browser that records nothing and keeps its changes to itself.
  const odd = await boot(t, 'https://panel.lan/?t=secret&panel=office&setup=true');
  assert.equal(odd.auth.isSetup(), false);
});

test('the shared settings are set up with no panel named', async (t) => {
  const { auth } = await boot(t, 'https://panel.lan/?t=secret&setup=1');
  assert.equal(auth.isSetup(), true);
  assert.equal(auth.getPanelId(), null);
  const socket = new URL(auth.socketUrl());
  assert.equal(socket.searchParams.has('panel'), false);
  assert.equal(socket.searchParams.get('setup'), '1');
});

test('reloading while setting a panel up comes back to the same setup', async (t) => {
  const { auth, page, storage } = await boot(t, 'https://panel.lan/?t=secret&panel=office&setup=1');
  storage.clear();
  auth.reloadPanel();
  const next = new URL(page.replaced[0]);
  assert.equal(next.searchParams.get('t'), 'secret');
  assert.equal(next.searchParams.get('panel'), 'office');
  assert.equal(next.searchParams.get('setup'), '1');
});

test('setupUrl goes to a panel, to the shared settings, and back out', async (t) => {
  const { auth } = await boot(t, 'https://panel.lan/');
  const from = 'https://panel.lan/?panel=office&setup=1#x';

  const den = new URL(auth.setupUrl(from, 'secret', 'den'));
  assert.equal(den.searchParams.get('panel'), 'den');
  assert.equal(den.searchParams.get('setup'), '1');
  assert.equal(den.searchParams.get('t'), 'secret', 'the token is put back for the load');
  assert.equal(den.hash, '');

  const shared = new URL(auth.setupUrl(from, 'secret', null));
  assert.equal(shared.searchParams.has('panel'), false);
  assert.equal(shared.searchParams.get('setup'), '1');

  const out = new URL(auth.setupUrl(from, 'secret', undefined));
  assert.equal(out.searchParams.has('panel'), false, 'leaving does not leave this browser named as the panel');
  assert.equal(out.searchParams.has('setup'), false);
  assert.equal(out.searchParams.get('t'), 'secret');

  assert.equal(new URL(auth.setupUrl(from, null, 'den')).searchParams.has('t'), false);
  assert.equal(auth.setupUrl('not a url', 'secret', 'den'), 'not a url');
});

test('openSetup loads the setup address rather than editing this one', async (t) => {
  const { auth, page } = await boot(t, 'https://panel.lan/?t=secret');
  auth.openSetup('living');
  assert.equal(page.assigned.length, 1);
  const next = new URL(page.assigned[0]);
  assert.equal(next.searchParams.get('panel'), 'living');
  assert.equal(next.searchParams.get('setup'), '1');
  assert.equal(next.searchParams.get('t'), 'secret');
});

test('panelUrl is the address a device is given, and nothing of this page', async (t) => {
  const { auth } = await boot(t, 'https://panel.lan/');
  assert.equal(
    auth.panelUrl('https://panel.lan/?panel=office&setup=1&go=plex#x', 'secret', 'kitchen'),
    'https://panel.lan/?t=secret&panel=kitchen',
  );
  assert.equal(auth.panelUrl('http://10.0.0.5:8080/', null, 'kitchen'), 'http://10.0.0.5:8080/?panel=kitchen');
});
