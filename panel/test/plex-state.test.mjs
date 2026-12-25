import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Which room a panel plays in, and what is on screen right now.
 *
 * Both are worked out on the panel rather than sent to it, so both can be
 * wrong without anything on the backend noticing:
 *
 *  - "This panel's room" decides where Play sends a film with nobody asked.
 *    Getting the order wrong starts it on a television in another room.
 *  - Skip Intro is drawn from a position the panel extrapolates. Off by the
 *    time since the last reading, and the button shows for an intro that
 *    finished a minute ago — or never shows at all.
 *
 * `~/net/auth.ts` is stubbed so the panel's id can be chosen; the signals
 * and the arithmetic are the real modules.
 */

const bundle = await build({
  stdin: {
    contents: `export { plexHome, plexLive, plexMarkerOf, plexPositionOf, plexTargetName } from './state/plex.ts';
      export { appleTvs, iinaPlayers, selectedAppleTv } from './state/controls.ts';
      export { prefs } from './state/ui.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
  plugins: [{
    name: 'auth-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^~\/net\/auth\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: `export function getPanelId() { return globalThis.__panelId ?? null; }
          export function getToken() { return null; }`,
        loader: 'js',
      }));
    },
  }],
});

const saved = globalThis.window;
globalThis.window = undefined;
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = saved;

const tv = (id, name) => ({ id, name, reachable: true });
const TVS = [tv('living-room', 'Living Room'), tv('office', 'Office')];

function reset({ panel = null, room = null, selected = null, tvs = TVS, macs = [] } = {}) {
  globalThis.__panelId = panel;
  mod.appleTvs.value = tvs;
  mod.iinaPlayers.value = macs;
  mod.selectedAppleTv.value = selected;
  mod.prefs.value = { ...mod.prefs.value, plexRoom: room };
}

test('a panel plays in the room chosen in Settings before anything else', () => {
  reset({ panel: 'living-room', room: 'office', selected: 'living-room' });
  assert.equal(mod.plexHome.value, 'atv:office');
});

test('a panel named like an Apple TV finds it without being told', () => {
  reset({ panel: 'office' });
  assert.equal(mod.plexHome.value, 'atv:office');
  // Panel ids are lowercased on the way in; the YAML's may not be.
  reset({ panel: 'office', tvs: [tv('Living-Room', 'Living Room'), tv('Office', 'Office')] });
  assert.equal(mod.plexHome.value, 'atv:Office');
});

test('with no room of its own a panel follows the Apple TV page, then the first Apple TV', () => {
  reset({ panel: 'hallway', selected: 'office' });
  assert.equal(mod.plexHome.value, 'atv:office');
  reset({ panel: 'hallway' });
  assert.equal(mod.plexHome.value, 'atv:living-room');
  reset({ tvs: [] });
  assert.equal(mod.plexHome.value, null);
});

test('a Mac last looked at is the room only when no Apple TV claims the panel', () => {
  const macs = [{ id: 'studio', name: 'Mac Studio' }];
  reset({ panel: 'hallway', selected: 'iina:studio', macs });
  assert.equal(mod.plexHome.value, 'mac:studio');
  assert.equal(mod.plexTargetName('mac:studio'), 'Mac Studio');
  reset({ panel: 'office', selected: 'iina:studio', macs });
  assert.equal(mod.plexHome.value, 'atv:office');
  // A Mac that has since left the config is not somewhere to play.
  reset({ panel: 'hallway', selected: 'iina:gone', macs });
  assert.equal(mod.plexHome.value, 'atv:living-room');
});

test('a room chosen in Settings that no longer exists falls back rather than playing nowhere', () => {
  reset({ panel: 'office', room: 'bedroom' });
  assert.equal(mod.plexHome.value, 'atv:office');
});

const playing = (over = {}) => ({
  item: { id: '1', title: 'Pilot' },
  state: 'playing',
  position: 100,
  positionAt: 1_000_000,
  duration: 1200,
  can: ['seek'],
  audio: [],
  subtitles: [],
  markers: [{ kind: 'intro', from: 90, to: 150 }, { kind: 'credits', from: 1100, to: 1200 }],
  next: null,
  delivery: null,
  ...over,
});

test('the position moves with the clock while playing and stands still while paused', () => {
  assert.equal(mod.plexPositionOf(playing(), 1_000_000 + 30_000), 130);
  assert.equal(mod.plexPositionOf(playing({ state: 'paused' }), 1_000_000 + 30_000), 100);
  assert.equal(mod.plexPositionOf(playing({ state: 'buffering' }), 1_000_000 + 30_000), 100);
  // Never past the end, and never backwards when the panel's clock is behind the reading.
  assert.equal(mod.plexPositionOf(playing({ position: 1190 }), 1_000_000 + 60_000), 1200);
  assert.equal(mod.plexPositionOf(playing(), 1_000_000 - 5_000), 100);
});

test('a marker is on screen from its start until its end, by the moving position', () => {
  assert.equal(mod.plexMarkerOf(playing(), 1_000_000).kind, 'intro');
  assert.equal(mod.plexMarkerOf(playing(), 1_000_000 + 49_000).kind, 'intro');
  assert.equal(mod.plexMarkerOf(playing(), 1_000_000 + 50_000), null, 'the intro is over at its end');
  assert.equal(mod.plexMarkerOf(playing({ position: 1150 }), 1_000_000).kind, 'credits');
  assert.equal(mod.plexMarkerOf(playing({ markers: [] }), 1_000_000), null);
});

test('a room is named from what Plex says, and from the config before Plex has said anything', () => {
  reset();
  mod.plexLive.value = { players: [], sessions: [] };
  assert.equal(mod.plexTargetName('atv:office'), 'Office');
  mod.plexLive.value = {
    players: [{ id: 'plex:abc', name: 'Bedroom TV', product: 'Plex for Android (TV)', appleTv: null, ready: true, playing: null }],
    sessions: [],
  };
  assert.equal(mod.plexTargetName('plex:abc'), 'Bedroom TV');
  assert.equal(mod.plexTargetName('plex:nope'), null);
  assert.equal(mod.plexTargetName(null), null);
});
