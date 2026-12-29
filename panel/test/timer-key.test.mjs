import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Timers set by hand, and read from across the room.
 *
 * The timer popup used to open one way: somebody asked Assist for a timer.
 * A Room Navigator has no microphone, so on one the popup could not be
 * opened and a timer could not be set. Two things changed that, and each
 * is wrong quietly if it is wrong:
 *
 *  - Home has a key that opens the popup, and shows the countdown once a
 *    timer is running. Lose it and the Navigator is back to no timers.
 *  - The idle screen shows the countdown, so a running timer no longer
 *    keeps the panel from idling. Get that half wrong and either the panel
 *    never idles, or it idles with the popup still drawn over the photo.
 *
 * Components are called as the functions they are and their output read as
 * a tree; the idle monitor is the real one on a stand-in `window`, with the
 * clock in the test's hands.
 */

const bundle = await build({
  stdin: {
    contents: `export { Home } from './screens/Home.tsx';
      export { TimerKey, IdleTimers } from './components/TimerKey.tsx';
      export { startIdleMonitor, stopIdleMonitor } from './state/idle.ts';
      export {
        clearFinishedTimers, createTimer, dismissTimerAlerts, ringingTimers, timerNow, timers, updateTimer, upcomingTimers,
      } from './state/timers.ts';
      export { lastActivity, lastTouch, prefs, route, screensaverActive, timersOpen } from './state/ui.ts';
      export { idleConfig } from './config/index.ts';
      export { BOOLEAN_PREFS, DEFAULT_PREFS } from '@shared/protocol.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
});

// A Room Navigator, which is the panel all of this is for.
const before = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
globalThis.window = { location: { search: '' }, AudioContext: class {} };
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Mozilla/5.0 (Linux; RoomOS; Cisco Room Navigator) AppleWebKit/537.36 Chrome/102.0.0.0 Safari/537.36' },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = before.window;
if (before.navigator) Object.defineProperty(globalThis, 'navigator', before.navigator);
else delete globalThis.navigator;

/* ── Reading a tree ───────────────────────────────────────────────────── */

/** Every node under a vnode, the props a component was handed included. */
function nodes(vnode) {
  if (!vnode || typeof vnode !== 'object') return [];
  if (Array.isArray(vnode)) return vnode.flatMap(nodes);
  return [vnode, ...nodes(vnode.props?.children), ...nodes(vnode.props?.flow)];
}

/** The text a tree would draw, in order. */
function text(vnode) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return '';
  if (typeof vnode !== 'object') return String(vnode);
  if (Array.isArray(vnode)) return vnode.map(text).join('');
  return text(vnode.props?.children);
}

const named = (tree, name) => nodes(tree).filter((node) => node.type?.name === name);
const classed = (tree, cls) => nodes(tree).filter((node) => String(node.props?.class ?? '').split(' ').includes(cls));

/** A timer as the store would hold it, `left` milliseconds from ending at `NOW`. */
const NOW = 1_700_000_000_000;
const timer = (id, left, extra = {}) => ({
  id, label: '5 minutes', durationMs: 300_000, remainingMs: left, deadline: NOW + left, state: 'running', ...extra,
});
const paused = (id, left, extra = {}) => timer(id, left, { deadline: null, state: 'paused', ...extra });

function reset() {
  mod.timers.value = [];
  mod.timerNow.value = NOW;
  mod.timersOpen.value = false;
  mod.screensaverActive.value = false;
  mod.prefs.value = { ...mod.DEFAULT_PREFS };
}

/* ── Home ─────────────────────────────────────────────────────────────── */

test('Home has a timer key, and it is an element the layout editor can place', () => {
  reset();
  const home = mod.Home();
  assert.equal(named(home, 'TimerKey').length, 1, 'drawn in the flow');
  const [arrange] = named(home, 'Arrange');
  const element = arrange.props.elements.find((item) => item.id === 'home.timer');
  assert.ok(element, 'and offered to the editor');
  assert.equal(element.label, 'Timer');
  assert.equal(named(element.render(), 'TimerKey').length, 1);
});

test('the key is on unless Settings turns it off, and the server accepts the switch', () => {
  assert.equal(mod.DEFAULT_PREFS.homeTimer, true);
  assert.ok(mod.BOOLEAN_PREFS.includes('homeTimer'));

  reset();
  mod.prefs.value = { ...mod.DEFAULT_PREFS, homeTimer: false };
  const home = mod.Home();
  assert.equal(named(home, 'TimerKey').length, 0);
  const [arrange] = named(home, 'Arrange');
  assert.equal(arrange.props.elements.some((item) => item.id === 'home.timer'), false, 'nor is it a box in the editor');
});

test('the key says Timer until one is set, and pressing it opens the popup', () => {
  reset();
  const key = mod.TimerKey();
  assert.equal(text(key), 'Timer');
  assert.equal(key.props.ariaLabel, 'Set a timer');

  key.props.onPress();
  assert.equal(mod.timersOpen.value, true);
});

test('with timers running the key counts down the one that ends next', () => {
  reset();
  mod.timers.value = [
    timer('rice', 600_000),
    timer('pasta', 272_000, { label: 'Pasta' }),
    paused('later', 30_000),
    timer('done', 0, { state: 'finished', deadline: null }),
  ];

  const key = mod.TimerKey();
  assert.equal(text(classed(key, 'home-timer-left')), '4:32');
  assert.equal(text(classed(key, 'home-timer-more')), '+2', 'two more in flight; the finished one is not');
  assert.match(key.props.ariaLabel, /^Pasta timer running\. /);
  assert.doesNotMatch(key.props.ariaLabel, /\d:\d\d/, 'a label that ticks is read out every second');

  // A second later it reads a second less, from the tick the store already makes.
  mod.timerNow.value = NOW + 1000;
  assert.equal(text(classed(mod.TimerKey(), 'home-timer-left')), '4:31');

  key.props.onPress();
  assert.equal(mod.timersOpen.value, true, 'and it is still the way into the popup');
});

test('a timer that has gone off says so on the key', () => {
  reset();
  mod.timers.value = [timer('pasta', 272_000), timer('egg', 0, { state: 'ringing', deadline: null })];
  const key = mod.TimerKey();
  assert.equal(text(classed(key, 'home-timer-left')), 'Time is up');
  assert.equal(classed(key, 'home-timer-left')[0].props['data-state'], 'ringing');
});

/* ── The idle screen ──────────────────────────────────────────────────── */

test('the idle screen draws nothing for timers while none is set', () => {
  reset();
  assert.equal(mod.IdleTimers(), null);
  mod.timers.value = [timer('done', 0, { state: 'finished', deadline: null })];
  assert.equal(mod.IdleTimers(), null, 'a finished timer is not a countdown');
});

test('the idle screen counts down every timer in flight, soonest first, with its name', () => {
  reset();
  mod.timers.value = [
    timer('rice', 600_000),
    paused('later', 3_600_000, { label: '1 hour' }),
    timer('pasta', 272_000, { label: 'Pasta' }),
  ];

  const rows = classed(mod.IdleTimers(), 'saver-timer');
  assert.deepEqual(rows.map(text), ['4:32Pasta', '10:00', '1:00:00']);
  assert.deepEqual(rows.map((row) => row.props['data-state']), ['running', 'running', 'paused']);
});

test('more timers than the idle screen has room for are counted, not listed', () => {
  reset();
  mod.timers.value = [1, 2, 3, 4, 5].map((n) => timer(`t${n}`, n * 60_000));
  const idle = mod.IdleTimers();
  assert.deepEqual(classed(idle, 'saver-timer').map(text), ['1:00', '2:00', '3:00']);
  assert.equal(text(classed(idle, 'saver-timer-more')), '+2 more');
});

test('the countdown is pressed, not woken: it opens the popup, which ends the idle screen', () => {
  reset();
  mod.timers.value = [timer('pasta', 272_000)];
  mod.screensaverActive.value = true;

  const idle = mod.IdleTimers();
  // The mark state/idle.ts looks for: without it the touch would wake the
  // panel onto whatever page it was left on, and the press would never land.
  assert.equal(idle.props['data-idle-keys'], '');
  const [key] = named(idle, 'Pressable');
  key.props.onPress();
  assert.equal(mod.timersOpen.value, true);
  assert.equal(mod.screensaverActive.value, false);
});

/* ── Going idle with a timer running ──────────────────────────────────── */

function withPanel(run) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: NOW });
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
  reset();
  mod.route.value = 'home';
  mod.lastActivity.value = Date.now();
  mod.lastTouch.value = Date.now();
  mod.startIdleMonitor();
  try {
    run((ms) => mock.timers.tick(ms));
  } finally {
    mod.stopIdleMonitor();
    reset();
    Object.assign(globalThis, saved);
    mock.timers.reset();
  }
}

test('a timer counting down does not keep the panel from idling, and the popup goes as it does', () => {
  withPanel((wait) => {
    const idleMs = mod.idleConfig.value.timeoutSeconds * 1000;
    mod.timers.value = [timer('pasta', idleMs * 10)];
    mod.timersOpen.value = true;

    wait(idleMs - 2000);
    assert.equal(mod.screensaverActive.value, false);
    assert.equal(mod.timersOpen.value, true, 'not before its time');

    wait(3000);
    assert.equal(mod.screensaverActive.value, true, 'the idle screen has the countdown now');
    assert.equal(mod.timersOpen.value, false, 'and the popup is not left drawn over it');
    assert.equal(mod.IdleTimers() !== null, true);
  });
});

test('a timer that is ringing keeps the panel lit, on the popup, until somebody answers', () => {
  withPanel((wait) => {
    const idleMs = mod.idleConfig.value.timeoutSeconds * 1000;
    mod.timers.value = [timer('egg', 0, { state: 'ringing', deadline: null })];
    mod.timersOpen.value = true;

    wait(idleMs * 3);
    assert.equal(mod.screensaverActive.value, false);
    assert.equal(mod.timersOpen.value, true);

    // Dismissed. Nobody has touched the panel since, so it idles at once.
    mod.timers.value = [];
    wait(1000);
    assert.equal(mod.screensaverActive.value, true);
  });
});

/* ── What closing the popup forgets ───────────────────────────────────── */

test('a timer that rang and was dismissed is gone once the popup has closed', async () => {
  // On the real clock: the store reads the time for itself, and a timer
  // cannot be shorter than a second.
  reset();
  try {
    mod.createTimer(1000, 'Egg');
    mod.createTimer(60_000, 'Rice');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    // The store ticks on the second, which can fall just short of the
    // deadline. Any update ticks it first, so this one is certain to.
    mod.updateTimer('nobody', 'pause');
    assert.deepEqual(mod.ringingTimers.value.map((item) => item.label), ['Egg']);

    mod.dismissTimerAlerts();
    assert.deepEqual(mod.timers.value.map((item) => item.state), ['finished', 'running'], 'kept while the popup is up');
    assert.deepEqual(mod.upcomingTimers.value.map((item) => item.label), ['Rice']);

    // What TimerSheet does whenever it stops being open, however it was closed.
    mod.clearFinishedTimers();
    assert.deepEqual(mod.timers.value.map((item) => item.label), ['Rice']);
  } finally {
    // Nothing left running, or its once-a-second tick would outlive the test.
    for (const item of mod.timers.value) mod.updateTimer(item.id, 'cancel');
  }
});
