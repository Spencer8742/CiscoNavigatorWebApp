import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * A screen for each playback device, and which of them a panel shows.
 *
 * The whole feature is arithmetic on two preferences — the page list, and
 * the list of devices — and it is arithmetic that fails quietly: a panel set
 * up for the living room that still shows the office's television, a device
 * switched back on that never reappears because the page it lives on is
 * still off, a navigation bar that hides itself while there are three
 * screens to choose between. None of those is an error anywhere.
 *
 * Only `~/net/socket.ts` is stubbed, to record what would be sent. The
 * signals, `visibleRoutes`, `navItems` and the defaults are the real modules.
 */

const bundle = await build({
  stdin: {
    contents: `export {
        activeDevice, deviceScreens, deviceScreensAfter, deviceShown, health, kiosk, navHidden, navItems,
        openDevice, playbackDevices, prefs, route, visibleRoutes,
      } from './state/ui.ts';
      export { appleTvs, iinaPlayers, selectedAppleTv } from './state/controls.ts';
      export { deviceMonogram } from './components/Nav.tsx';
      export { startPlaceMemory, resetPlaceMemory } from './state/place.ts';
      export { ready, socketState } from './state/ui.ts';
      export { writes } from '~/net/socket.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { __APP_VERSION__: '"test"' },
  plugins: [{
    name: 'socket-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^~\/net\/socket\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: `export const writes = [];
          export function setPref(key, value) { writes.push({ key, value }); return true; }
          export function assist() {}
          export function control() { return true; }`,
        loader: 'js',
      }));
    },
  }],
});

const saved = globalThis.window;
globalThis.window = undefined;
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = saved;

const TVS = [
  { id: 'living-room', name: 'Living Room', reachable: true },
  { id: 'office', name: 'Office', reachable: false },
];
const MACS = [{ id: 'studio', name: 'Mac Studio', active: true }];
const ALL = ['living-room', 'office', 'iina:studio'];
const EVERY_PAGE = ['home', 'rooms', 'controls', 'apple-tv', 'plex', 'media', 'photos'];

function reset({ pages = EVERY_PAGE, screens = null, tvs = TVS, macs = MACS, selected = null, settings = true } = {}) {
  mod.appleTvs.value = tvs;
  mod.iinaPlayers.value = macs;
  mod.selectedAppleTv.value = selected;
  mod.route.value = 'home';
  mod.prefs.value = { ...mod.prefs.value, visiblePages: pages, deviceScreens: screens, showSettings: settings };
}

const keys = (devices) => devices.map((device) => device.key);

test('every Apple TV and every Mac is a playback device, in that order', () => {
  reset();
  assert.deepEqual(mod.playbackDevices.value, [
    { key: 'living-room', name: 'Living Room', kind: 'apple-tv', live: true },
    { key: 'office', name: 'Office', kind: 'apple-tv', live: false },
    { key: 'iina:studio', name: 'Mac Studio', kind: 'mac', live: true },
  ]);
});

test('a panel nobody set up has a screen for every device', () => {
  reset();
  assert.deepEqual(keys(mod.deviceScreens.value), ALL);
  // One navigation item each, where the single page used to be.
  assert.deepEqual(
    mod.navItems.value.map((item) => item.device?.name ?? item.route),
    ['home', 'rooms', 'controls', 'Living Room', 'Office', 'Mac Studio', 'media', 'photos', 'settings'],
  );
});

test('a panel given one device shows that one and nothing else', () => {
  reset({ screens: ['living-room'] });
  assert.deepEqual(keys(mod.deviceScreens.value), ['living-room']);
  assert.equal(mod.deviceShown('office'), false);
  assert.deepEqual(
    mod.navItems.value.filter((item) => item.device).map((item) => item.device.name),
    ['Living Room'],
  );
  // And it is where the device page opens, whatever was last looked at elsewhere.
  mod.selectedAppleTv.value = 'office';
  assert.equal(mod.activeDevice.value?.key, 'living-room');
});

test('a device that has left the config is not a screen, and the order is the config\'s', () => {
  reset({ screens: ['iina:studio', 'bedroom', 'living-room'] });
  assert.deepEqual(keys(mod.deviceScreens.value), ['living-room', 'iina:studio']);
});

test('with every device off the page leaves the navigation', () => {
  reset({ screens: [] });
  assert.deepEqual(keys(mod.deviceScreens.value), []);
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), false);
  assert.equal(mod.activeDevice.value, null);
  // The page switch does the same for all of them at once.
  reset({ pages: EVERY_PAGE.filter((page) => page !== 'apple-tv') });
  assert.deepEqual(keys(mod.deviceScreens.value), []);
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), false);
});

test('with no device in the config the page stays, to say what to add', () => {
  reset({ tvs: [], macs: [] });
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), true);
  assert.deepEqual(mod.navItems.value.filter((item) => item.route === 'apple-tv'), [{ route: 'apple-tv', device: null }]);
});

test('the bar stays while there is more than one screen to choose between', () => {
  // One page, three devices: three destinations, so the bar is needed.
  reset({ pages: ['apple-tv'], settings: false });
  assert.equal(mod.visibleRoutes.value.length, 1);
  assert.equal(mod.navItems.value.length, 3);
  assert.equal(mod.navHidden.value, false);
  // One page, one device: nowhere else to go, and the screen gets the space.
  reset({ pages: ['apple-tv'], screens: ['office'], settings: false });
  assert.equal(mod.navHidden.value, true);
});

test('opening a device goes to its screen', () => {
  reset();
  mod.openDevice('office');
  assert.equal(mod.route.value, 'apple-tv');
  assert.equal(mod.activeDevice.value?.key, 'office');
  mod.openDevice('iina:studio');
  assert.equal(mod.activeDevice.value?.kind, 'mac');
});

test('switching a device off stores the ones left', () => {
  const prefs = { visiblePages: EVERY_PAGE, deviceScreens: null };
  assert.deepEqual(mod.deviceScreensAfter(prefs, ALL, 'office'), {
    visiblePages: EVERY_PAGE,
    deviceScreens: ['living-room', 'iina:studio'],
  });
  // Down to none is an empty list — not "no list", which would be all of them.
  assert.deepEqual(
    mod.deviceScreensAfter({ visiblePages: EVERY_PAGE, deviceScreens: ['office'] }, ALL, 'office').deviceScreens,
    [],
  );
});

test('switching the last one back on stores "all", so a new device arrives switched on', () => {
  const next = mod.deviceScreensAfter({ visiblePages: EVERY_PAGE, deviceScreens: ['living-room', 'iina:studio'] }, ALL, 'office');
  assert.equal(next.deviceScreens, null);
});

test('switching a device on turns its page back on with it', () => {
  const without = EVERY_PAGE.filter((page) => page !== 'apple-tv');
  // The page is off, so nothing is showing whatever the list says: this one
  // device comes on, alone, and the page with it — in its usual place.
  const next = mod.deviceScreensAfter({ visiblePages: without, deviceScreens: null }, ALL, 'office');
  assert.deepEqual(next.deviceScreens, ['office']);
  assert.deepEqual(next.visiblePages, EVERY_PAGE);
});

test('a stale id drops out of the list the next time it is changed', () => {
  const next = mod.deviceScreensAfter({ visiblePages: EVERY_PAGE, deviceScreens: ['bedroom', 'living-room'] }, ALL, 'office');
  assert.deepEqual(next.deviceScreens, ['living-room', 'office']);
});

test('a device\'s initials tell it from the next one in the dock', () => {
  assert.equal(mod.deviceMonogram('Living Room'), 'LR');
  assert.equal(mod.deviceMonogram('Office'), 'Of');
  assert.equal(mod.deviceMonogram('Mac Studio'), 'MS');
  assert.equal(mod.deviceMonogram('living_room-tv'), 'LR');
  assert.equal(mod.deviceMonogram('  den '), 'De');
  assert.equal(mod.deviceMonogram('X'), 'X');
  assert.equal(mod.deviceMonogram(''), '');
});

test('the device a panel was on is remembered, and restored with the page', async () => {
  reset();
  mod.writes.length = 0;
  mod.startPlaceMemory();
  mod.prefs.value = { ...mod.prefs.peek(), lastPage: 'apple-tv', lastDevice: 'office' };
  mod.socketState.value = 'connected';
  mod.ready.value = true;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(mod.route.value, 'apple-tv');
  assert.equal(mod.activeDevice.value?.key, 'office', 'back on the screen it was left on');

  mod.openDevice('living-room');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    mod.writes.filter((write) => write.key === 'lastDevice').pop(),
    { key: 'lastDevice', value: 'living-room' },
    'and moving to another device is written down',
  );
  mod.resetPlaceMemory();
});
