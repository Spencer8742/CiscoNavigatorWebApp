import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Which playback devices a panel has, and the one page they share.
 *
 * The whole feature is arithmetic on a list of ids, and it is arithmetic
 * that fails quietly: a panel set up for the living room that still shows
 * the office's television, a device switched back on that never reappears,
 * a page left in the navigation with nothing on it. None of those is an
 * error anywhere.
 *
 * What Plex does with the same list is in plex-state.test.mjs. Only
 * `~/net/socket.ts` is stubbed, to record what would be sent; the signals,
 * `visibleRoutes` and the defaults are the real modules.
 */

const bundle = await build({
  stdin: {
    contents: `export {
        activeDevice, devicePage, deviceShown, navHidden, panelDevices, playbackDevices, prefs, route,
        shownDevicesAfter, visibleRoutes,
      } from './state/ui.ts';
      export { appleTvs, iinaPlayers, selectedAppleTv } from './state/controls.ts';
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

function reset({ pages = EVERY_PAGE, shown = null, tvs = TVS, macs = MACS, selected = null, settings = true } = {}) {
  mod.appleTvs.value = tvs;
  mod.iinaPlayers.value = macs;
  mod.selectedAppleTv.value = selected;
  mod.route.value = 'home';
  mod.prefs.value = { ...mod.prefs.value, visiblePages: pages, shownDevices: shown, showSettings: settings };
}

const keys = (devices) => devices.map((device) => device.key);
const count = (list, item) => list.filter((entry) => entry === item).length;

test('every Apple TV and every Mac is a playback device, in that order', () => {
  reset();
  assert.deepEqual(mod.playbackDevices.value, [
    { key: 'living-room', name: 'Living Room', kind: 'apple-tv', live: true },
    { key: 'office', name: 'Office', kind: 'apple-tv', live: false },
    { key: 'iina:studio', name: 'Mac Studio', kind: 'mac', live: true },
  ]);
});

test('a panel nobody set up has every device, on one page', () => {
  reset();
  assert.deepEqual(keys(mod.panelDevices.value), ALL);
  // One item in the navigation however many devices there are.
  assert.equal(count(mod.visibleRoutes.value, 'apple-tv'), 1);
  // Called what they are: players, with a Mac among them; Apple TVs without.
  assert.deepEqual(mod.devicePage.value, { label: 'Players', icon: 'tv' });
  reset({ macs: [] });
  assert.deepEqual(mod.devicePage.value, { label: 'Apple TV', icon: 'tv' });
});

test('a panel given one device has that one and nothing else, and the page takes its name', () => {
  reset({ shown: ['living-room'] });
  assert.deepEqual(keys(mod.panelDevices.value), ['living-room']);
  assert.equal(mod.deviceShown('office'), false);
  assert.deepEqual(mod.devicePage.value, { label: 'Living Room', icon: 'tv' });
  // It is what the page opens on, whatever was last looked at elsewhere.
  mod.selectedAppleTv.value = 'office';
  assert.equal(mod.activeDevice.value?.key, 'living-room');
  // A Mac's panel is a Mac's.
  reset({ shown: ['iina:studio'] });
  assert.deepEqual(mod.devicePage.value, { label: 'Mac Studio', icon: 'desktop' });
});

test('with several devices the page shows the one last opened', () => {
  reset({ selected: 'office' });
  assert.equal(mod.activeDevice.value?.key, 'office');
  reset({ selected: 'iina:studio' });
  assert.equal(mod.activeDevice.value?.kind, 'mac');
  // Nothing opened yet, or something this panel does not have: the first.
  reset();
  assert.equal(mod.activeDevice.value?.key, 'living-room');
  reset({ shown: ['office', 'iina:studio'], selected: 'living-room' });
  assert.equal(mod.activeDevice.value?.key, 'office');
});

test('a device that has left the config is not shown, and the order is the config\'s', () => {
  reset({ shown: ['iina:studio', 'bedroom', 'living-room'] });
  assert.deepEqual(keys(mod.panelDevices.value), ['living-room', 'iina:studio']);
});

test('with every device off there is no page to show', () => {
  reset({ shown: [] });
  assert.deepEqual(keys(mod.panelDevices.value), []);
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), false);
  assert.equal(mod.activeDevice.value, null);
});

test('the page can be left out of the navigation while the panel keeps its devices', () => {
  // The page switch is only the page: Plex on this panel still plays to them.
  reset({ pages: EVERY_PAGE.filter((page) => page !== 'apple-tv') });
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), false);
  assert.deepEqual(keys(mod.panelDevices.value), ALL);
  assert.equal(mod.deviceShown('office'), true);
});

test('with no device in the config the page stays, to say what to add', () => {
  reset({ tvs: [], macs: [] });
  assert.equal(mod.visibleRoutes.value.includes('apple-tv'), true);
  assert.deepEqual(mod.devicePage.value, { label: 'Apple TV', icon: 'tv' });
});

test('one page is one destination, however many devices are on it', () => {
  // The devices are tabs on the page, so the bar has nothing to choose
  // between and gives its space back.
  reset({ pages: ['apple-tv'], settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['apple-tv']);
  assert.equal(mod.navHidden.value, true);
});

test('switching a device off stores the ones left', () => {
  assert.deepEqual(mod.shownDevicesAfter(null, ALL, 'office'), ['living-room', 'iina:studio']);
  // Down to none is an empty list — not "no list", which would be all of them.
  assert.deepEqual(mod.shownDevicesAfter(['office'], ALL, 'office'), []);
});

test('switching the last one back on stores "all", so a new device arrives switched on', () => {
  assert.equal(mod.shownDevicesAfter(['living-room', 'iina:studio'], ALL, 'office'), null);
  // From none, one on is that one.
  assert.deepEqual(mod.shownDevicesAfter([], ALL, 'office'), ['office']);
});

test('a stale id drops out of the list the next time it is changed', () => {
  assert.deepEqual(mod.shownDevicesAfter(['bedroom', 'living-room'], ALL, 'office'), ['living-room', 'office']);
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
  assert.equal(mod.activeDevice.value?.key, 'office', 'back on the device it was left on');

  // Tapping another device's tab.
  mod.selectedAppleTv.value = 'living-room';
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    mod.writes.filter((write) => write.key === 'lastDevice').pop(),
    { key: 'lastDevice', value: 'living-room' },
    'and moving to another device is written down',
  );
  mod.resetPlaceMemory();
});
