import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({ entryPoints: [new URL('../src/timers/model.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'node' });
const {
  TimerStore, remaining, formatCountdown, newTimerId,
  typeDigits, entryFields, entryMs, validDuration, upcoming, timerName,
} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('five-minute timer stays accurate across a delayed tick and reload', () => {
  let now = 100000;
  const store = new TimerStore(() => now, () => 'test');
  store.start(300000, 'Pasta');
  const saved = store.serialize();
  now += 77000;
  const restored = new TimerStore(() => now);
  restored.restore(saved);
  assert.equal(formatCountdown(remaining(restored.items[0], now)), '3:43');
  now += 223000;
  assert.equal(restored.tick(), true);
  assert.equal(restored.items[0].state, 'ringing');
  assert.equal(restored.tick(), false, 'expiration is a single transition');
});

test('pause and resume preserve remaining time, including through reload', () => {
  let now = 100000;
  const store = new TimerStore(() => now, () => 'test');
  store.start(300000);
  now += 5000;
  store.update('test', 'pause');
  now += 500000;
  const restored = new TimerStore(() => now);
  restored.restore(store.serialize());
  assert.equal(remaining(restored.items[0], now), 295000);
  restored.update('test', 'resume');
  now += 1000;
  assert.equal(remaining(restored.items[0], now), 294000);
});

test('expiration while closed is restored, dismiss stops ringing, restart and removal work', () => {
  let now = 100000;
  const store = new TimerStore(() => now, () => 'test');
  store.start(1000);
  const saved = store.serialize();
  now += 5000;
  store.restore(saved);
  assert.equal(store.items[0].state, 'ringing');
  store.update('test', 'dismiss');
  assert.equal(store.items[0].state, 'finished');
  store.update('test', 'restart');
  assert.equal(remaining(store.items[0], now), 1000);
  store.update('test', 'cancel');
  assert.equal(store.items.length, 0);
});

test('multiple timers are independent and adding a minute preserves pause state', () => {
  let now = 1000, seq = 0;
  const store = new TimerStore(() => now, () => String(++seq));
  store.start(1000);
  store.start(10000);
  store.update('2', 'pause');
  store.update('2', 'add-minute');
  now += 5000;
  store.tick();
  assert.equal(store.items[0].state, 'ringing');
  assert.equal(store.items[1].state, 'paused');
  assert.equal(remaining(store.items[1], now), 70000);
});

test('invalid durations and corrupt storage cannot create unusable timers', () => {
  const store = new TimerStore();
  for (const ms of [0, -1, NaN, Infinity, 86400001]) assert.throws(() => store.start(ms));
  store.restore('{bad json');
  store.restore(JSON.stringify({ version: 1, timers: [null, {}, { id: 'bad', state: 'running', deadline: 'never' }] }));
  assert.deepEqual(store.items, []);
  assert.equal(formatCountdown(1), '0:01');
  assert.equal(formatCountdown(3600000), '1:00:00');
  assert.equal(formatCountdown(-1), '0:00');
});

test('a timer can be started on plain http, where crypto.randomUUID does not exist', (t) => {
  // Secure-context-only APIs are simply absent over http://, as the Unraid
  // quick start serves the panel. getRandomValues is not one of them.
  const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const insecure = { getRandomValues: (array) => real.get.call(globalThis).getRandomValues(array) };
  Object.defineProperty(globalThis, 'crypto', { value: insecure, configurable: true });
  t.after(() => Object.defineProperty(globalThis, 'crypto', real));

  const store = new TimerStore(() => 1000);
  const a = store.start(60000);
  const b = store.start(60000);
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.notEqual(a.id, b.id);
});

test('timer ids stay unique with no crypto at all', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newTimerId({})));
  assert.equal(ids.size, 50);
  assert.match(newTimerId(globalThis.crypto), /^[0-9a-f-]{36}$/, 'randomUUID where it exists');
});

/* ── Set by hand ──────────────────────────────────────────────────────────
   The popup's keypad, and which timer Home's key and the idle screen lead
   with. A Navigator has no microphone, so these are the only way a timer is
   set or read on one. */

const typed = (...keys) => keys.reduce((entry, key) => typeDigits(entry, key), '');

test('a length typed on the keypad is read from the right, as a microwave reads it', () => {
  assert.equal(entryMs(typed('5', '0', '0')), 5 * 60_000, 'five minutes');
  assert.equal(entryMs(typed('5', '00')), 5 * 60_000, 'the double zero is two presses in one');
  assert.equal(entryMs(typed('4', '5')), 45_000);
  assert.equal(entryMs(typed('1', '3', '0', '0', '0')), (3600 + 30 * 60) * 1000, 'an hour and a half');
  assert.deepEqual(entryFields(typed('1', '2', '3', '0')), ['00', '12', '30']);
  assert.deepEqual(entryFields(''), ['00', '00', '00']);
  // Ninety seconds is what somebody typed, and what they get.
  assert.equal(entryMs(typed('9', '0')), 90_000);
});

test('the keypad takes six figures and no leading zeros, and Delete takes one back', () => {
  assert.equal(typed('0', '00', '0'), '', 'zeros before the first figure are not figures');
  assert.equal(typed('0', '0', '5'), '5');
  assert.equal(typed('1', '2', '3', '4', '5', '6', '7'), '123456', 'a seventh figure is refused');
  assert.equal(typed('1', '2', '3', '4', '5', '00'), '12345', 'and so is a double zero with room for one');
  assert.equal(typeDigits('12', 'x'), '12', 'only figures are typed');
  assert.equal(typed('5', '0', '0').slice(0, -1), '50');
});

test('Start is offered for exactly the lengths a timer can be started for', () => {
  const store = new TimerStore(() => 1000);
  for (const [keys, ok] of [
    [[], false],
    [['1'], true],
    [['2', '4', '00', '00'], true], // 24 hours, the longest there is.
    [['2', '4', '00', '0', '1'], false],
    [['9', '9', '9', '9', '9', '9'], false],
  ]) {
    const ms = entryMs(typed(...keys));
    assert.equal(validDuration(ms), ok, keys.join(' ') || 'nothing typed');
    // The store agrees, so a Start that is lit never fails.
    if (ok) assert.doesNotThrow(() => store.update(store.start(ms).id, 'cancel'));
    else assert.throws(() => store.start(ms));
  }
});

test('the timer shown first is the next one that will want somebody', () => {
  let now = 0, seq = 0;
  const store = new TimerStore(() => now, () => `t${++seq}`);
  store.start(600_000, 'Rice');   // t1
  store.start(300_000, 'Pasta');  // t2: ends first
  store.start(60_000);            // t3: paused below with a minute left
  store.start(1000, 'Egg');       // t4: rings
  store.start(1000, 'Toast');     // t5: rings and is dismissed
  store.update('t3', 'pause');
  now = 2000;
  store.tick();
  store.update('t5', 'dismiss');

  assert.deepEqual(upcoming(store.items).map((timer) => timer.label), ['Egg', 'Pasta', 'Rice', '1 minute']);
  // A paused timer with less left than a running one still waits behind it:
  // it is not going to end until somebody starts it again.
  assert.equal(upcoming(store.items).at(-1).state, 'paused');
  assert.equal(store.items.length, 5, 'the list itself is left in the order it was made in');
});

test('a timer named after its length has no name to show beside a countdown', () => {
  const store = new TimerStore(() => 0);
  assert.equal(timerName(store.start(300_000)), null);
  assert.equal(timerName(store.start(3_661_000)), null, '1 hour 1 minute 1 second');
  assert.equal(timerName(store.start(60_000, '  ')), null, 'a blank name is no name');
  assert.equal(timerName(store.start(300_000, 'Pasta')), 'Pasta');
  assert.equal(timerName(store.start(300_000, '5 minute eggs')), '5 minute eggs');
});

test('finished timers are forgotten together, and nothing else is', () => {
  let now = 0, seq = 0;
  const store = new TimerStore(() => now, () => `t${++seq}`);
  store.start(1000);
  store.start(1000);
  store.start(60_000);
  now = 5000;
  store.tick();
  store.update('t1', 'dismiss');
  assert.equal(store.clearFinished(), true);
  assert.deepEqual(store.items.map((timer) => [timer.id, timer.state]), [['t2', 'ringing'], ['t3', 'running']]);
  assert.equal(store.clearFinished(), false, 'nothing left to forget');

  // Twelve timers is the limit; finished ones no longer count toward it.
  for (let i = 0; i < 10; i++) store.start(1000);
  assert.throws(() => store.start(1000), /Remove a timer/);
  now = 10_000;
  store.tick();
  for (const timer of store.items) store.update(timer.id, 'dismiss');
  store.clearFinished();
  assert.doesNotThrow(() => store.start(1000));
});
