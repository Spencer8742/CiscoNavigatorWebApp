import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * A panel that turns its screen down while its room's television plays.
 *
 * Three things, each of which is wrong quietly if it is wrong:
 *
 *  - Which television, and what counts as playing (state/dim.ts). Follow
 *    the wrong one and a panel goes dark for a film in the next room.
 *  - When the panel is wanted dim: at once when something plays, not at all
 *    in the gap between two episodes, and lit again once it has really
 *    stopped.
 *  - What a touch does to a dimmed panel (state/idle.ts): lights it, and
 *    nothing else. Not the key under the finger, and not the idle screen,
 *    which stays up with its Pause key where it was.
 *
 * The idle monitor is the real one on a stand-in `window`, with the clock
 * and its timers in the test's hands.
 */

const bundle = await build({
  stdin: {
    contents: `export { DIM_AFTER_MS, startIdleMonitor, stopIdleMonitor } from './state/idle.ts';
      export { DIM_LEFT, DIM_LINGER_MS, startWatchDim, tvPlaying, watchingHere } from './state/dim.ts';
      export {
        dimWanted, dimmed, lastActivity, lastTouch, markActivity, prefs, screensaverActive,
      } from './state/ui.ts';
      export { plexLive } from './state/plex.ts';
      export { appleTvs, selectedAppleTv } from './state/controls.ts';
      export { timers } from './state/timers.ts';
      export { DEFAULT_PREFS, PREF_VALUES } from '@shared/protocol.ts';`,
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
          export function isSetup() { return globalThis.__setup === true; }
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

const { DIM_AFTER_MS, DIM_LINGER_MS } = mod;

/* ── A room ───────────────────────────────────────────────────────────── */

const appleTv = (id, playback = 'idle', power = 'on', reachable = true) => ({
  id, name: id, reachable, power, playback,
});
const plexOn = (id, state = null) => ({
  id: `atv:${id}`, name: id, product: 'Apple TV', appleTv: id, ready: true, sleep: null,
  playing: state === null ? null : { state },
});

/** A panel in the living room, with an office next door. */
function house({ level = 'low', living = 'idle', office = 'idle', plex = null, plexOffice = null } = {}) {
  globalThis.__panelId = null;
  globalThis.__setup = false;
  mod.selectedAppleTv.value = null;
  mod.prefs.value = { ...mod.DEFAULT_PREFS, watchDim: level, plexRoom: 'living-room' };
  mod.appleTvs.value = [appleTv('living-room', living), appleTv('office', office)];
  mod.plexLive.value = {
    ...mod.plexLive.value,
    players: [plexOn('living-room', plex), plexOn('office', plexOffice)],
  };
}

/* ── What counts as playing ───────────────────────────────────────────── */

test('the setting is off until somebody turns it on, and has four positions', () => {
  assert.equal(mod.DEFAULT_PREFS.watchDim, 'off');
  assert.deepEqual(mod.PREF_VALUES.watchDim, ['off', 'dim', 'low', 'black']);
  // Each position is darker than the one before, and off leaves the picture alone.
  const left = mod.PREF_VALUES.watchDim.map((level) => mod.DIM_LEFT[level]);
  assert.equal(left[0], 1);
  assert.deepEqual([...left].sort((a, b) => b - a), left);
  assert.equal(left.at(-1), 0);
});

test('Plex playing or buffering is playing; paused is not', () => {
  assert.equal(mod.tvPlaying({ playing: { state: 'playing' } }, null), true);
  assert.equal(mod.tvPlaying({ playing: { state: 'buffering' } }, null), true);
  assert.equal(mod.tvPlaying({ playing: { state: 'paused' } }, null), false);
  assert.equal(mod.tvPlaying({ playing: null }, null), false);
  assert.equal(mod.tvPlaying(null, null), false);
  assert.equal(mod.tvPlaying(undefined, undefined), false);
});

test('anything else on the Apple TV is playing when the Apple TV says so', () => {
  assert.equal(mod.tvPlaying(null, appleTv('a', 'playing')), true);
  for (const playback of ['idle', 'paused', 'stopped', 'loading', 'seeking']) {
    assert.equal(mod.tvPlaying(null, appleTv('a', playback)), false, playback);
  }
  // An Apple TV that is off or gone is not playing, whatever it last said.
  assert.equal(mod.tvPlaying(null, appleTv('a', 'playing', 'off')), false);
  assert.equal(mod.tvPlaying(null, appleTv('a', 'playing', 'unknown')), false);
  assert.equal(mod.tvPlaying(null, appleTv('a', 'playing', 'on', false)), false);
  // Plex paused on an Apple TV that reports playing something: playing.
  assert.equal(mod.tvPlaying({ playing: { state: 'paused' } }, appleTv('a', 'playing')), true);
});

test("a panel follows its own room's television and not the one next door", () => {
  house({ office: 'playing', plexOffice: 'playing' });
  assert.equal(mod.watchingHere.value, false, 'a film in the office is not a film in here');

  house({ living: 'playing' });
  assert.equal(mod.watchingHere.value, true, 'Netflix, say: the Apple TV is playing');

  house({ plex: 'playing' });
  assert.equal(mod.watchingHere.value, true, 'Plex is');

  house({ plex: 'paused', living: 'paused' });
  assert.equal(mod.watchingHere.value, false);
});

test('a panel with no television follows nothing', () => {
  house({ living: 'playing' });
  mod.appleTvs.value = [];
  mod.plexLive.value = { ...mod.plexLive.value, players: [] };
  assert.equal(mod.watchingHere.value, false);
});

/* ── When the panel is wanted dim ─────────────────────────────────────── */

function withClock(run) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 });
  try {
    run((ms) => mock.timers.tick(ms));
  } finally {
    mock.timers.reset();
  }
}

test('something playing wants the panel dim at once; stopping waits, then lets go', () => {
  withClock((wait) => {
    house();
    const stop = mod.startWatchDim();
    try {
      assert.equal(mod.dimWanted.value, 'no');

      house({ plex: 'playing' });
      assert.equal(mod.dimWanted.value, 'go');

      house({ plex: 'paused' });
      assert.equal(mod.dimWanted.value, 'hold', 'paused: as it is, for now');
      wait(DIM_LINGER_MS - 1);
      assert.equal(mod.dimWanted.value, 'hold');
      wait(1);
      assert.equal(mod.dimWanted.value, 'no', 'and then it has really stopped');
    } finally {
      stop();
    }
  });
});

test('the gap between two episodes never lets go', () => {
  withClock((wait) => {
    house({ plex: 'playing' });
    const stop = mod.startWatchDim();
    try {
      house(); // The episode ended.
      wait(DIM_LINGER_MS / 2);
      assert.equal(mod.dimWanted.value, 'hold');
      house({ plex: 'buffering' }); // The next one is starting.
      assert.equal(mod.dimWanted.value, 'go');
      // The clock that was running for the gap is gone with it.
      wait(DIM_LINGER_MS * 2);
      assert.equal(mod.dimWanted.value, 'go');
    } finally {
      stop();
    }
  });
});

test('the wait is from when it stopped, however much the television says afterwards', () => {
  withClock((wait) => {
    house({ living: 'playing' });
    const stop = mod.startWatchDim();
    try {
      house({ living: 'paused' });
      wait(DIM_LINGER_MS - 1000);
      // More news from the room, none of it "playing".
      house({ living: 'stopped' });
      house({ living: 'idle' });
      wait(1000);
      assert.equal(mod.dimWanted.value, 'no');
    } finally {
      stop();
    }
  });
});

test('a panel not set to dim wants nothing, and turning the setting off lets go at once', () => {
  withClock(() => {
    house({ level: 'off', plex: 'playing' });
    const stop = mod.startWatchDim();
    try {
      assert.equal(mod.dimWanted.value, 'no');
      mod.prefs.value = { ...mod.prefs.value, watchDim: 'black' };
      assert.equal(mod.dimWanted.value, 'go');
      mod.prefs.value = { ...mod.prefs.value, watchDim: 'off' };
      assert.equal(mod.dimWanted.value, 'no');
    } finally {
      stop();
    }
  });
});

test('a browser setting a panel up is never dimmed by that panel\'s film', () => {
  withClock(() => {
    house({ plex: 'playing' });
    globalThis.__setup = true;
    const stop = mod.startWatchDim();
    try {
      assert.equal(mod.dimWanted.value, 'no');
    } finally {
      stop();
      globalThis.__setup = false;
    }
  });
});

test('stopping the watch leaves the panel lit', () => {
  withClock(() => {
    house({ plex: 'playing' });
    const stop = mod.startWatchDim();
    assert.equal(mod.dimWanted.value, 'go');
    stop();
    assert.equal(mod.dimWanted.value, 'no');
  });
});

/* ── Dimming, and the touch that undoes it ────────────────────────────── */

/** An element that is, or is not, inside something marked `data-idle-keys`. */
class FakeElement {
  constructor(inKeys = false) {
    this.inKeys = inKeys;
  }

  closest() {
    return this.inKeys ? this : null;
  }
}

function withPanel(run) {
  withClock((wait) => {
    const handlers = new Map();
    const before = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
    globalThis.window = {
      addEventListener: (type, handler) => handlers.set(type, handler),
      removeEventListener: (type) => handlers.delete(type),
    };
    globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
    globalThis.Element = FakeElement;

    mod.timers.value = [];
    mod.screensaverActive.value = false;
    mod.dimWanted.value = 'no';
    mod.dimmed.value = false;
    mod.lastActivity.value = Date.now();
    mod.lastTouch.value = Date.now();

    mod.startIdleMonitor();
    try {
      run({ wait, fire: (type, target = new FakeElement()) => handlers.get(type)({ type, target }) });
    } finally {
      mod.stopIdleMonitor();
      mod.dimWanted.value = 'no';
      mod.dimmed.value = false;
      mod.screensaverActive.value = false;
      mod.timers.value = [];
      Object.assign(globalThis, before);
    }
  });
}

test('a panel left alone while a film plays dims, and not before', () => {
  withPanel(({ wait }) => {
    mod.dimWanted.value = 'go';
    assert.equal(mod.dimmed.value, false, 'it was touched a moment ago');
    wait(DIM_AFTER_MS - 1000);
    assert.equal(mod.dimmed.value, false);
    wait(1000);
    assert.equal(mod.dimmed.value, true);
  });
});

test('a film that starts on a panel nobody is at dims it straight away', () => {
  withPanel(({ wait }) => {
    wait(60_000);
    assert.equal(mod.dimmed.value, false);
    mod.dimWanted.value = 'go';
    assert.equal(mod.dimmed.value, true);
  });
});

test('a panel with nothing playing never dims', () => {
  withPanel(({ wait }) => {
    wait(10 * 60_000);
    assert.equal(mod.dimmed.value, false);
  });
});

test('using the panel keeps it lit; leaving it alone dims it again', () => {
  withPanel(({ wait, fire }) => {
    mod.dimWanted.value = 'go';
    for (let i = 0; i < 5; i += 1) {
      wait(DIM_AFTER_MS - 2000);
      fire('pointerdown');
      assert.equal(mod.dimmed.value, false);
    }
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);
  });
});

test('a touch on a dimmed panel lights it at once', () => {
  withPanel(({ wait, fire }) => {
    mod.dimWanted.value = 'go';
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);

    const before = mod.lastActivity.value;
    wait(5000);
    fire('pointerdown');
    assert.equal(mod.dimmed.value, false);
    // With the dashboard under it that is ordinary activity: the idle clock
    // starts again, or the screensaver would arrive as the screen came up.
    assert.ok(mod.lastActivity.value > before);
  });
});

test('lighting a dimmed idle screen leaves the idle screen up', () => {
  withPanel(({ wait, fire }) => {
    mod.dimWanted.value = 'go';
    mod.screensaverActive.value = true;
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);

    const before = mod.lastActivity.value;
    // One finger: down, and the few moves every touch is made of.
    fire('pointerdown');
    fire('pointermove');
    fire('pointermove');
    assert.equal(mod.dimmed.value, false, 'lit');
    assert.equal(mod.screensaverActive.value, true, 'and still the idle screen');
    assert.equal(mod.lastActivity.value, before, 'nothing was asked of the dashboard');

    // Its own keys work as they always did, and still do not wake the panel.
    fire('pointerdown', new FakeElement(true));
    assert.equal(mod.screensaverActive.value, true);

    // The next touch anywhere else is a touch, and wakes it.
    fire('pointerdown');
    assert.equal(mod.screensaverActive.value, false);
  });
});

test('a key or a scroll lights a dimmed idle screen the same way, once', () => {
  for (const type of ['keydown', 'wheel']) {
    withPanel(({ wait, fire }) => {
      mod.dimWanted.value = 'go';
      mod.screensaverActive.value = true;
      wait(DIM_AFTER_MS);

      fire(type);
      assert.equal(mod.dimmed.value, false, type);
      assert.equal(mod.screensaverActive.value, true, type);
      fire(type);
      assert.equal(mod.screensaverActive.value, false, `${type} again is a second gesture`);
    });
  }
});

test("pressing the idle screen's own keys keeps it lit", () => {
  withPanel(({ wait, fire }) => {
    mod.dimWanted.value = 'go';
    mod.screensaverActive.value = true;
    wait(DIM_AFTER_MS);
    fire('pointerdown');
    assert.equal(mod.dimmed.value, false);

    // Somebody skipping through a film with the idle screen's keys.
    for (let i = 0; i < 4; i += 1) {
      wait(DIM_AFTER_MS - 2000);
      fire('pointerdown', new FakeElement(true));
      assert.equal(mod.dimmed.value, false, 'not dark under their finger');
      assert.equal(mod.screensaverActive.value, true);
    }
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);
  });
});

test('the gap between episodes changes nothing: dim stays dim, lit stays lit', () => {
  withPanel(({ wait }) => {
    mod.dimWanted.value = 'go';
    wait(DIM_AFTER_MS);
    mod.dimWanted.value = 'hold';
    wait(DIM_LINGER_MS);
    assert.equal(mod.dimmed.value, true, 'no flash of a bright screen between two episodes');
  });

  withPanel(({ wait, fire }) => {
    mod.dimWanted.value = 'go';
    fire('pointerdown'); // Pause, pressed on the panel.
    mod.dimWanted.value = 'hold';
    wait(DIM_AFTER_MS * 2);
    assert.equal(mod.dimmed.value, false, 'and a panel just used to pause does not go dark first');
  });
});

test('the film stopping lights the panel without waiting for the timer', () => {
  withPanel(({ wait }) => {
    mod.dimWanted.value = 'go';
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);
    mod.dimWanted.value = 'no';
    assert.equal(mod.dimmed.value, false);
  });
});

test('a timer going off lights the panel, and keeps it lit while it rings', () => {
  withPanel(({ wait }) => {
    mod.dimWanted.value = 'go';
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);

    mod.timers.value = [{ id: 't', state: 'ringing' }];
    wait(1000);
    assert.equal(mod.dimmed.value, false);
    wait(DIM_AFTER_MS * 3);
    assert.equal(mod.dimmed.value, false);

    mod.timers.value = [];
    wait(1000);
    assert.equal(mod.dimmed.value, true, 'dismissed from elsewhere: the film is still on');
  });
});

test('anything that says somebody is here lights the panel', () => {
  withPanel(({ wait }) => {
    mod.dimWanted.value = 'go';
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);
    // A timer ending, say: no touch at all.
    mod.markActivity();
    assert.equal(mod.dimmed.value, false);
    wait(DIM_AFTER_MS);
    assert.equal(mod.dimmed.value, true);
  });
});
