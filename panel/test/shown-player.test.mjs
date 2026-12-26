import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Which speaker the Media screen shows when nobody has picked one, and one
 * volume for several speakers.
 *
 * Both were behind "it played the wrong song": the screen left for another
 * room while the one just told to play a new song was between tracks, so the
 * next tap went to a different speaker and the title on screen was not the
 * song that had been picked.
 */

async function load(path) {
  const bundle = await build({
    entryPoints: [new URL(path, import.meta.url).pathname],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  );
}

const { followPlayers, newShownState, wantedPlayer, SETTLE_MS } = await load(
  '../src/state/shown-player.ts',
);
const { groupLevel, scaleVolumes } = await load('../../shared/volume.ts');

const speaker = (id, state, syncedTo = null) => ({ id, name: id, state, syncedTo });

describe('the speaker shown when none was picked', () => {
  test('a named default is that speaker, by id or by name', () => {
    const all = [speaker('a', 'playing'), speaker('b', 'idle')];
    assert.equal(wantedPlayer(all, 'b', 'a'), 'b');
    assert.equal(wantedPlayer(all, 'B', ''), 'b');
    assert.equal(wantedPlayer(all, 'gone', 'b'), 'a', 'an unknown name falls back to the first');
  });

  test('"active" is whatever is playing, leader before follower before paused', () => {
    assert.equal(
      wantedPlayer([speaker('a', 'paused'), speaker('b', 'playing', 'c'), speaker('c', 'playing')], 'active', ''),
      'c',
    );
    assert.equal(wantedPlayer([speaker('a', 'idle'), speaker('b', 'paused')], 'active', ''), 'b');
    assert.equal(wantedPlayer([speaker('a', 'idle'), speaker('b', 'idle')], 'active', ''), 'a');
  });

  test('the one already shown keeps the screen when it is as good as any other', () => {
    const all = [speaker('a', 'playing'), speaker('b', 'playing')];
    // Decided by list order, this would be "a" whichever was on screen.
    assert.equal(wantedPlayer(all, 'active', 'b'), 'b');
    assert.equal(wantedPlayer(all, 'active', 'a'), 'a');
  });

  test('a speaker between songs keeps the screen while it starts the next', () => {
    const state = newShownState();
    let now = 1_000_000;
    const playing = [speaker('living', 'playing'), speaker('office', 'paused')];
    assert.equal(followPlayers(state, playing, 'active', now), null);
    assert.equal(state.id, 'living');

    // A new song was picked: the queue is emptied and the speaker stops.
    now += 500;
    const between = [speaker('living', 'idle'), speaker('office', 'paused')];
    const wait = followPlayers(state, between, 'active', now);
    assert.equal(state.id, 'living', 'the screen must not leave for the paused room');
    assert.equal(wait, SETTLE_MS);

    // …and starts again two seconds later.
    now += 2000;
    assert.equal(followPlayers(state, playing, 'active', now), null);
    assert.equal(state.id, 'living');
  });

  test('a speaker that really stopped gives way once it has had its chance', () => {
    const state = newShownState();
    let now = 1_000_000;
    followPlayers(state, [speaker('living', 'playing'), speaker('office', 'paused')], 'active', now);

    now += 100;
    const stopped = [speaker('living', 'idle'), speaker('office', 'paused')];
    assert.equal(followPlayers(state, stopped, 'active', now), SETTLE_MS);

    now += SETTLE_MS + 10;
    assert.equal(followPlayers(state, stopped, 'active', now), null);
    assert.equal(state.id, 'office');
  });

  test('music starting elsewhere takes an idle screen at once', () => {
    const state = newShownState();
    let now = 1_000_000;
    followPlayers(state, [speaker('living', 'idle'), speaker('kitchen', 'idle')], 'active', now);
    assert.equal(state.id, 'living');

    // Long after anything last changed on the speaker shown.
    now += 60_000;
    assert.equal(
      followPlayers(state, [speaker('living', 'idle'), speaker('kitchen', 'playing')], 'active', now),
      null,
    );
    assert.equal(state.id, 'kitchen');
  });

  test('nothing changes under somebody who is using the screen', () => {
    const state = newShownState();
    let now = 1_000_000;
    followPlayers(state, [speaker('living', 'idle'), speaker('kitchen', 'idle')], 'active', now);

    // A touch a moment ago, then the kitchen starts.
    state.busyUntil = now + 20_000;
    const kitchen = [speaker('living', 'idle'), speaker('kitchen', 'playing')];
    assert.equal(followPlayers(state, kitchen, 'active', now), 20_000);
    assert.equal(state.id, 'living');

    now += 20_001;
    assert.equal(followPlayers(state, kitchen, 'active', now), null);
    assert.equal(state.id, 'kitchen');
  });

  test('a speaker that leaves the household is replaced without waiting', () => {
    const state = newShownState();
    const now = 1_000_000;
    followPlayers(state, [speaker('living', 'playing'), speaker('kitchen', 'idle')], 'active', now);
    state.busyUntil = now + 20_000;
    assert.equal(followPlayers(state, [speaker('kitchen', 'idle')], 'active', now + 1), null);
    assert.equal(state.id, 'kitchen');
  });
});

describe('one volume for several speakers', () => {
  test('the level of a group is the mean of its speakers', () => {
    assert.equal(groupLevel([32, 20, 45]), 32);
    assert.equal(groupLevel([35, 18]), 27);
    assert.equal(groupLevel([40]), 40);
    assert.equal(groupLevel([]), 0);
  });

  test('louder: every speaker rises, the quiet one stays quieter', () => {
    const next = scaleVolumes([32, 20, 45], 60);
    assert.deepEqual(next, [60, 53, 67]);
    assert.ok(Math.abs(groupLevel(next) - 60) <= 1);
  });

  test('quieter: each keeps its proportion', () => {
    assert.deepEqual(scaleVolumes([60, 20, 80], 20), [23, 8, 30]);
  });

  test('both ends are reachable', () => {
    assert.deepEqual(scaleVolumes([32, 20, 45], 0), [0, 0, 0]);
    assert.deepEqual(scaleVolumes([32, 20, 45], 100), [100, 100, 100]);
    // From silence there is no balance to keep: everybody rises together.
    assert.deepEqual(scaleVolumes([0, 0], 30), [30, 30]);
    // And from full, everybody falls together.
    assert.deepEqual(scaleVolumes([100, 100], 40), [40, 40]);
  });

  test('down to nothing and back restores the balance, from the same start', () => {
    const start = [61, 22, 68];
    assert.deepEqual(scaleVolumes(start, 0), [0, 0, 0]);
    assert.deepEqual(scaleVolumes(start, groupLevel(start)), start);
  });

  test('one speaker simply takes the level, and nonsense is refused quietly', () => {
    assert.deepEqual(scaleVolumes([40], 70), [70]);
    assert.deepEqual(scaleVolumes([40], 10), [10]);
    assert.deepEqual(scaleVolumes([40, 20], Number.NaN), [0, 0]);
    assert.deepEqual(scaleVolumes([40, 20], 140), [100, 100]);
    assert.deepEqual(scaleVolumes([], 50), []);
  });
});
