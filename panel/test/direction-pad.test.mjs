import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The Apple TV remote's direction pad.
 *
 * The remote had one way round the Apple TV, a pad that passes a finger
 * through to the Apple TV's own touch surface. On a Room Navigator that was
 * hard to place however the gesture was tuned, so the remote is four arrows
 * round a Select key now, and the pad is something a panel asks for.
 *
 * Two things are worth pinning down:
 *
 *  - which of the two a panel draws, since a setting that did nothing would
 *    look exactly like the complaint it answers;
 *  - what a held arrow does. One tap must be one step and no more, a hold
 *    must stop the moment it is released, and a hold that is never released
 *    (a wall panel can lose the report of a finger lifting) must stop by
 *    itself rather than walk focus across the television for ever.
 *
 * The repeat is a plain function with its clock handed in. The remote is
 * called as the function it is and its output read as a tree.
 */

const bundle = await build({
  stdin: {
    contents: `export { AppleTvPad } from './components/AppleTvRemote.tsx';
      export { holdKey, REPEAT_AFTER_MS, REPEAT_EVERY_MS, REPEAT_MOST } from './lib/keyrepeat.ts';
      export { prefs } from './state/ui.ts';
      export { DEFAULT_PREFS, BOOLEAN_PREFS } from '@shared/protocol.ts';`,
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
});

const before = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
globalThis.window = { location: { search: '', origin: 'https://panel.test', href: 'https://panel.test/' } };
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Mozilla/5.0 (Linux; RoomOS; Cisco Room Navigator) AppleWebKit/537.36 Chrome/102.0.0.0 Safari/537.36' },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = before.window;
if (before.navigator) Object.defineProperty(globalThis, 'navigator', before.navigator);
else delete globalThis.navigator;

const { holdKey, REPEAT_AFTER_MS, REPEAT_EVERY_MS, REPEAT_MOST } = mod;

/* ── A clock that moves when it is told to ────────────────────────────── */

function clock() {
  let now = 0;
  let last = 0;
  const due = new Map();
  return {
    timer: {
      set(run, ms) {
        last += 1;
        due.set(last, { run, at: now + ms });
        return last;
      },
      clear: (id) => due.delete(id),
    },
    /** Let `ms` pass, running whatever falls due on the way, in order. */
    pass(ms) {
      const until = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of due) if (timer.at <= until && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        due.delete(next.id);
        now = next.timer.at;
        next.timer.run();
      }
      now = until;
    },
    waiting: () => due.size,
  };
}

/** Hold a key on a clock, counting what it presses. */
function hold() {
  const time = clock();
  const count = { presses: 0 };
  const key = holdKey(() => {
    count.presses += 1;
  }, time.timer);
  return { time, key, count };
}

/* ── A held arrow ─────────────────────────────────────────────────────── */

test('an arrow presses as the finger comes down, and a tap is one step', () => {
  const { time, key, count } = hold();
  assert.equal(count.presses, 1, 'pressed at once, not on the lift');

  // A tap: down and up well inside the wait.
  time.pass(120);
  key.release();
  time.pass(5_000);
  assert.equal(count.presses, 1, 'and it never becomes two');
  assert.equal(time.waiting(), 0, 'nothing is left to fire');
});

test('a finger that rests on an arrow is not yet a hold', () => {
  const { time, count } = hold();
  time.pass(REPEAT_AFTER_MS - 1);
  assert.equal(count.presses, 1);
});

test('a held arrow keeps stepping, at an even pace', () => {
  const { time, count } = hold();

  time.pass(REPEAT_AFTER_MS);
  assert.equal(count.presses, 2, 'the first repeat, once the finger has plainly stayed');

  time.pass(REPEAT_EVERY_MS * 5);
  assert.equal(count.presses, 7, 'then one for every stretch it is held');

  time.pass(REPEAT_EVERY_MS - 1);
  assert.equal(count.presses, 7, 'and none between');
});

test('letting go stops it there', () => {
  const { time, key, count } = hold();
  time.pass(REPEAT_AFTER_MS + REPEAT_EVERY_MS * 3 + 10);
  assert.equal(count.presses, 5);

  key.release();
  time.pass(10_000);
  assert.equal(count.presses, 5, 'not one more step after the finger lifted');
  assert.equal(time.waiting(), 0);

  // A finger can be reported gone twice: lifted, and then its capture lost.
  key.release();
  assert.equal(count.presses, 5);
});

test('a hold that is never released stops by itself', () => {
  const { time, count } = hold();

  time.pass(60 * 60 * 1000);
  assert.equal(count.presses, REPEAT_MOST, 'an hour on, it pressed its limit and no more');
  assert.equal(time.waiting(), 0, 'and is not waiting to press again');

  // Long enough to cross any row; short enough to be a stumble, not a runaway.
  const seconds = (REPEAT_AFTER_MS + (REPEAT_MOST - 2) * REPEAT_EVERY_MS) / 1000;
  assert.ok(seconds > 4 && seconds < 12, `a hold lasts ${seconds}s at the most`);
});

test('a repeat that falls due as the finger lifts is not sent', () => {
  // The clock's callback and the release can land in the same moment; the
  // release wins even if the callback was already on its way.
  let fire = null;
  const count = { presses: 0 };
  const key = holdKey(() => {
    count.presses += 1;
  }, { set: (run) => { fire = run; return 1; }, clear: () => {} });

  key.release();
  fire();
  assert.equal(count.presses, 1);
});

/* ── Which pad a panel draws ──────────────────────────────────────────── */

function nodes(vnode) {
  if (!vnode || typeof vnode !== 'object') return [];
  if (Array.isArray(vnode)) return vnode.flatMap(nodes);
  return [vnode, ...nodes(vnode.props?.children)];
}
const named = (tree, name) => nodes(tree).filter((node) => node.type?.name === name);
const labels = (tree) => nodes(tree).map((node) => node.props?.ariaLabel ?? node.props?.['aria-label']).filter(Boolean);

const TV = { id: 'living_room', name: 'Living Room' };

function remote(swipePad) {
  mod.prefs.value = { ...mod.DEFAULT_PREFS, ...(swipePad === undefined ? {} : { appleTvSwipePad: swipePad }) };
  return mod.AppleTvPad({ tv: TV });
}

test('a panel nobody set up has the arrows, not the swipe pad', () => {
  assert.equal(mod.DEFAULT_PREFS.appleTvSwipePad, false);
  assert.ok(mod.BOOLEAN_PREFS.includes('appleTvSwipePad'), 'and it is a switch a panel can send');

  const tree = remote();
  assert.equal(named(tree, 'DirectionPad').length, 1);
  assert.equal(named(tree, 'SwipePad').length, 0);
});

test('a panel that asked for the swipe pad has it in the arrows\' place', () => {
  const tree = remote(true);
  assert.equal(named(tree, 'SwipePad').length, 1);
  assert.equal(named(tree, 'DirectionPad').length, 0);

  // And back again.
  assert.equal(named(remote(false), 'DirectionPad').length, 1);
});

test('the rest of the remote is the same under either', () => {
  for (const swipePad of [false, true]) {
    const keys = labels(remote(swipePad));
    for (const key of ['Back', 'Home', 'Volume down', 'Volume up']) assert.ok(keys.includes(key), `${key}, swipe pad ${swipePad}`);
  }
});

/* ── The pad itself ───────────────────────────────────────────────────── */

/** The direction pad's own tree, sending to a list. */
function pad() {
  const sent = [];
  const [node] = named(remote(false), 'DirectionPad');
  const tree = node.type({ send: (op) => sent.push(op) });
  return { tree, sent };
}

test('four arrows, each with its own direction, round a Select key', () => {
  const { tree, sent } = pad();

  const arrows = named(tree, 'DirectionKey').map((key) => ({ op: key.props.op, label: key.props.label }));
  assert.deepEqual(arrows, [
    { op: 'up', label: 'Up' },
    { op: 'left', label: 'Left' },
    { op: 'right', label: 'Right' },
    { op: 'down', label: 'Down' },
  ]);

  // Each arrow is handed the remote's own way of sending.
  for (const key of named(tree, 'DirectionKey')) key.props.send(key.props.op);
  assert.deepEqual(sent, ['up', 'left', 'right', 'down']);

  const select = nodes(tree).find((node) => node.props?.ariaLabel === 'Select');
  select.props.onPress();
  assert.deepEqual(sent.slice(4), ['select']);
});

test("the keyboard's arrows still move focus, from anywhere in the pad", () => {
  const { tree, sent } = pad();
  const group = nodes(tree).find((node) => node.props?.role === 'group');
  let prevented = 0;
  const press = (key) => group.props.onKeyDown({ key, preventDefault: () => { prevented += 1; } });

  for (const key of ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft']) press(key);
  assert.deepEqual(sent, ['up', 'right', 'down', 'left']);
  assert.equal(prevented, 4, 'and the page does not scroll under them');

  // Enter and Space belong to whichever key has focus, which presses itself.
  press('Enter');
  press(' ');
  press('a');
  assert.equal(sent.length, 4);
  assert.equal(prevented, 4);
});
