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
    contents: `export {
        PLEX_PAUSE_HOLD_MS, openPlexRemote,
        plexChapterAt, plexEndsAt, plexHome, plexIdle, plexIntroDue, plexLeftLabel, plexLeftOf, plexLine, plexLive,
        plexMarkerOf, plexNextDueIn, plexPauseHeld, plexPlayersHere,
        plexPositionOf, plexPreviewAt, plexRemote, plexRoomChoices, plexSessionsHere, plexSleepLabel, plexTargetName,
        plexTargetShown, startPlexAutoSkip, startPlexPauseHold,
      } from './state/plex.ts';
      export { appleTvs, selectedAppleTv } from './state/controls.ts';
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
          export function isSetup() { return false; }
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

function reset({
  panel = null, room = null, selected = null, tvs = TVS, shown = null, idle = true, others = true,
} = {}) {
  globalThis.__panelId = panel;
  mod.appleTvs.value = tvs;
  mod.selectedAppleTv.value = selected;
  mod.prefs.value = {
    ...mod.prefs.value, plexRoom: room, shownDevices: shown, plexScreensaver: idle, plexOtherPlayers: others,
  };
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
  // A panel named Living Room in Settings is `living-room`; an Apple TV
  // added as Living Room in Settings is `living_room`. They are one room.
  reset({ panel: 'living-room', tvs: [tv('office', 'Office'), tv('living_room', 'Living Room')] });
  assert.equal(mod.plexHome.value, 'atv:living_room');
  reset({ panel: 'living_room', tvs: [tv('office', 'Office'), tv('living-room', 'Living Room')] });
  assert.equal(mod.plexHome.value, 'atv:living-room');
  // But not a different name that happens to share its letters.
  reset({ panel: 'livingroom', tvs: [tv('office', 'Office'), tv('living_room', 'Living Room')] });
  assert.equal(mod.plexHome.value, 'atv:office');
});

test('with no room of its own a panel follows the Apple TV page, then the first Apple TV', () => {
  reset({ panel: 'hallway', selected: 'office' });
  assert.equal(mod.plexHome.value, 'atv:office');
  reset({ panel: 'hallway' });
  assert.equal(mod.plexHome.value, 'atv:living-room');
  reset({ tvs: [] });
  assert.equal(mod.plexHome.value, null);
});

const htpc = (playingNow = null) => ({
  id: 'plex:htpc-machine', name: 'HTPC', product: 'Plex HTPC', appleTv: null, ready: true, sleep: null, playing: playingNow,
});
const atv = (id, name, playingNow = null) => ({
  id: `atv:${id}`, name, product: 'Apple TV', appleTv: id, ready: true, sleep: null, playing: playingNow,
});

test('Plex HTPC chosen as the room is the room while its app is open', () => {
  // Chosen in Settings, and open: Play goes there, ahead of the Apple TV the
  // panel is named after.
  reset({ panel: 'office', room: 'plex:htpc-machine' });
  mod.plexLive.value = { players: [atv('office', 'Office'), htpc()], sessions: [] };
  assert.equal(mod.plexHome.value, 'plex:htpc-machine');
  assert.equal(mod.plexTargetName(mod.plexHome.value), 'HTPC');

  // Closed, Plex no longer lists it: the room is worked out as Automatic
  // would, so Play still goes somewhere — and comes back when it opens.
  mod.plexLive.value = { players: [atv('office', 'Office')], sessions: [] };
  assert.equal(mod.plexHome.value, 'atv:office');
  mod.plexLive.value = { players: [atv('office', 'Office'), htpc()], sessions: [] };
  assert.equal(mod.plexHome.value, 'plex:htpc-machine');

  // A panel that keeps other players out does not have it at all.
  reset({ panel: 'office', room: 'plex:htpc-machine', others: false });
  assert.equal(mod.plexHome.value, 'atv:office');

  mod.plexLive.value = { players: [], sessions: [] };
});

test('the idle screen follows a movie playing on Plex HTPC once it is the room', () => {
  const live = (state) => ({ players: [atv('office', 'Office'), htpc(playing({ state }))], sessions: [] });

  // Automatic: the room is the Office Apple TV, which is idle, so a movie on
  // the HTPC is not this panel's to show.
  reset({ panel: 'office' });
  mod.plexLive.value = live('playing');
  assert.equal(mod.plexIdle.value, null);

  // With the HTPC as the room it is.
  reset({ panel: 'office', room: 'plex:htpc-machine' });
  assert.equal(mod.plexIdle.value?.id, 'plex:htpc-machine');
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexIdle.value, null);

  mod.plexLive.value = { players: [], sessions: [] };
});

test('Settings offers the Apple TVs, then the other players that are open, as the room', () => {
  const ids = () => mod.plexRoomChoices.value.map((c) => [c.id, c.name, c.player, c.open]);
  reset({ panel: 'office' });
  mod.plexLive.value = { players: [atv('living-room', 'Living Room'), atv('office', 'Office'), htpc()], sessions: [] };
  assert.deepEqual(ids(), [
    ['living-room', 'Living Room', false, true],
    ['office', 'Office', false, true],
    ['plex:htpc-machine', 'HTPC', true, true],
  ]);

  // Chosen and then closed, it stays on the list so it can be seen and undone.
  reset({ panel: 'office', room: 'plex:htpc-machine' });
  mod.plexLive.value = { players: [atv('office', 'Office')], sessions: [] };
  assert.deepEqual(ids().at(-1), ['plex:htpc-machine', 'Plex player', true, false]);

  // Other players off: only the Apple TVs, and an Apple TV switched off for
  // the panel is not offered.
  reset({ panel: 'office', others: false, shown: ['office'] });
  mod.plexLive.value = { players: [atv('office', 'Office'), htpc()], sessions: [] };
  assert.deepEqual(ids(), [['office', 'Office', false, true]]);

  mod.plexLive.value = { players: [], sessions: [] };
});

test('a panel given one device is that device\'s panel', () => {
  // Nothing chosen, nothing matching: the one device this panel has is its room…
  reset({ panel: 'hallway', selected: 'living-room', shown: ['office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
});

test('a device this panel does not have is never its room', () => {
  // Not when it was chosen in Settings before being switched off…
  reset({ panel: 'hallway', room: 'living-room', shown: ['office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
  // …not when the panel is named after it…
  reset({ panel: 'living-room', shown: ['office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
  // …and not when it was the one last opened, on a panel with several.
  const three = [...TVS, tv('patio', 'Patio')];
  reset({ panel: 'hallway', tvs: three, selected: 'living-room', shown: ['office', 'patio'] });
  assert.equal(mod.plexHome.value, 'atv:office');
  reset({ panel: 'hallway', tvs: three, selected: 'patio', shown: ['living-room', 'office'] });
  assert.equal(mod.plexHome.value, 'atv:living-room');
  // A panel with no device at all has nowhere to play without being told.
  reset({ panel: 'office', shown: [] });
  assert.equal(mod.plexHome.value, null);
});

test('among the devices a panel has, the choice and the name still come first', () => {
  reset({ panel: 'hallway', room: 'office', selected: 'living-room', shown: ['living-room', 'office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
  reset({ panel: 'office', selected: 'living-room', shown: ['living-room', 'office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
  // Two devices and nothing to go on: the one last opened.
  reset({ panel: 'hallway', selected: 'office', shown: ['living-room', 'office'] });
  assert.equal(mod.plexHome.value, 'atv:office');
});

test('a device switched off for a panel is gone from everything Plex lists there', () => {
  const player = (id, name, appleTv = null) => ({ id, name, product: 'Plex', appleTv, ready: true, sleep: null, playing: null });
  const session = (id, target) => ({ id, target, title: id });
  mod.plexLive.value = {
    players: [
      player('atv:living-room', 'Living Room', 'living-room'),
      player('atv:office', 'Office', 'office'),
      player('plex:phone', "Sam's iPhone"),
    ],
    sessions: [session('a', 'atv:living-room'), session('b', 'atv:office'), session('c', 'plex:phone'), session('d', null)],
  };
  const players = () => mod.plexPlayersHere.value.map((p) => p.id);
  const sessions = () => mod.plexSessionsHere.value.map((s) => s.id);

  // A panel nobody set up lists the house.
  reset();
  assert.deepEqual(players(), ['atv:living-room', 'atv:office', 'plex:phone']);
  assert.deepEqual(sessions(), ['a', 'b', 'c', 'd']);

  // The living room's panel: the office is not there to play to, move to,
  // or watch over the shoulder of.
  reset({ shown: ['living-room'] });
  assert.deepEqual(players(), ['atv:living-room', 'plex:phone']);
  assert.deepEqual(sessions(), ['a', 'c', 'd']);
  assert.equal(mod.plexTargetShown('atv:office'), false);

  // With other players off as well, it is the living room's and nothing else.
  reset({ shown: ['living-room'], others: false });
  assert.deepEqual(players(), ['atv:living-room']);
  assert.deepEqual(sessions(), ['a']);
  assert.equal(mod.plexTargetShown('plex:phone'), false);

  // Other players off alone leaves every configured device.
  reset({ others: false });
  assert.deepEqual(players(), ['atv:living-room', 'atv:office']);
  assert.deepEqual(sessions(), ['a', 'b']);

  mod.plexLive.value = { players: [], sessions: [] };
});

test('Plex takes the idle screen only while this panel\'s room is playing', () => {
  const live = (state) => ({
    players: [
      { id: 'atv:living-room', name: 'Living Room', product: 'Apple TV', appleTv: 'living-room', ready: true, sleep: null,
        playing: state ? playing({ state }) : null },
      { id: 'atv:office', name: 'Office', product: 'Apple TV', appleTv: 'office', ready: true, sleep: null,
        playing: playing() },
    ],
    sessions: [],
  });

  reset({ panel: 'living-room' });
  mod.plexLive.value = live('playing');
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room');
  // A second or two of buffering is still the film.
  mod.plexLive.value = live('buffering');
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room');
  // Paused, and stopped, the panel idles on what it would have otherwise —
  // whatever the office is watching.
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexIdle.value, null);
  mod.plexLive.value = live(null);
  assert.equal(mod.plexIdle.value, null);

  // Switched off for this panel, it never does.
  reset({ panel: 'living-room', idle: false });
  mod.plexLive.value = live('playing');
  assert.equal(mod.plexIdle.value, null);

  mod.plexLive.value = { players: [], sessions: [] };
});

test('a playing title reads as one line for the corner of the slideshow', () => {
  assert.equal(mod.plexLine(playing({ item: { id: '1', title: 'Pilot', subtitle: 'Severance · S1 E1' } })), 'Pilot — Severance · S1 E1');
  assert.equal(mod.plexLine(playing({ item: { id: '2', title: 'Arrival', subtitle: null } })), 'Arrival');
});

test('a room chosen in Settings that no longer exists falls back rather than playing nowhere', () => {
  reset({ panel: 'office', room: 'bedroom' });
  assert.equal(mod.plexHome.value, 'atv:office');
});

// A declaration, so the tests above it can use it too.
function playing(over = {}) {
  return {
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
    chapters: [],
    previews: null,
    ...over,
  };
}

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

/* ── Chapters, the preview strip, and the sleep timer's label ───────────── */

const CHAPTERS = [
  { title: 'Cold Open', from: 0, to: 60, art: null },
  { title: 'Titles', from: 60, to: 150, art: null },
  { title: 'Act One', from: 150, to: 1200, art: null },
];

test('a moment belongs to the chapter that has started most recently', () => {
  const film = playing({ chapters: CHAPTERS });
  assert.equal(mod.plexChapterAt(film, 0).title, 'Cold Open');
  assert.equal(mod.plexChapterAt(film, 59.9).title, 'Cold Open');
  assert.equal(mod.plexChapterAt(film, 60).title, 'Titles');
  assert.equal(mod.plexChapterAt(film, 5000).title, 'Act One');
  assert.equal(mod.plexChapterAt(playing(), 100), null, 'a film without chapters has none to be in');
  // A first chapter that starts late leaves the seconds before it unnamed.
  assert.equal(mod.plexChapterAt(playing({ chapters: CHAPTERS.slice(1) }), 10), null);
});

test('a preview frame is asked for by a round moment, so that a finger going back finds it again', () => {
  const film = playing({ previews: '/img/art?k=0123456789abcdef' });
  assert.equal(mod.plexPreviewAt(film, 0), '/img/art?k=0123456789abcdef&n=0');
  assert.equal(mod.plexPreviewAt(film, 123.4), '/img/art?k=0123456789abcdef&n=120000');
  assert.equal(mod.plexPreviewAt(film, 126), '/img/art?k=0123456789abcdef&n=130000');
  assert.equal(mod.plexPreviewAt(film, -3), '/img/art?k=0123456789abcdef&n=0');
  assert.equal(mod.plexPreviewAt(playing(), 120), null, 'and not at all where the server made none');
});

test('a sleep timer says how long is left, or what it is waiting for', () => {
  const now = 1_000_000;
  const at = (minutes) => ({ kind: 'time', at: now + minutes * 60_000 });
  assert.equal(mod.plexSleepLabel({ kind: 'end' }, now), 'End of episode');
  assert.equal(mod.plexSleepLabel(at(30), now), '30 min');
  // Rounded up: "29 min" the instant thirty was pressed reads as a mistake.
  assert.equal(mod.plexSleepLabel(at(29.2), now), '30 min');
  assert.equal(mod.plexSleepLabel(at(90), now), '1 h 30 min');
  assert.equal(mod.plexSleepLabel(at(120), now), '2 h');
  assert.equal(mod.plexSleepLabel(at(0.5), now), 'Under a minute');
  assert.equal(mod.plexSleepLabel(at(-1), now), 'Under a minute');
});

/* ── Skipping intros without being asked ────────────────────────────────── */

test('an intro is due a moment after it starts, at once inside one, and never when it is nearly over', () => {
  const at = 1_000_000;
  // Ten seconds before a 90–150 intro: due a second into it.
  assert.deepEqual(mod.plexIntroDue(playing({ position: 80 }), at), { marker: { kind: 'intro', from: 90, to: 150 }, inMs: 11_000 });
  // Resumed in the middle of it: now.
  assert.equal(mod.plexIntroDue(playing({ position: 120 }), at).inMs, 0);
  // Three seconds from its end: let it finish.
  assert.equal(mod.plexIntroDue(playing({ position: 147 }), at), null);
  assert.equal(mod.plexIntroDue(playing({ position: 400 }), at), null);
  // Credits are not an intro.
  assert.equal(mod.plexIntroDue(playing({ position: 1000, markers: [{ kind: 'credits', from: 1100, to: 1200 }] }), at), null);
  assert.equal(mod.plexIntroDue(playing({ position: 120, state: 'paused' }), at), null);
  assert.equal(mod.plexIntroDue(playing({ position: 120, can: ['play', 'pause'] }), at), null, 'a player that cannot be sent somewhere is left alone');
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const room = (id, name, now) => ({ id, name, product: 'Plex for Apple TV', appleTv: id.slice(4), ready: true, playing: now, sleep: null });

test('with the switch on, this panel skips the intro in its own room — once', async () => {
  reset({ panel: 'office' });
  mod.prefs.value = { ...mod.prefs.value, plexAutoSkip: true };
  const sent = [];
  const stop = mod.startPlexAutoSkip((target, seconds) => sent.push([target, seconds]));
  try {
    const on = (over) => {
      mod.plexLive.value = {
        players: [
          room('atv:living-room', 'Living Room', playing({ item: { id: '7', title: 'Elsewhere' }, position: 120, positionAt: Date.now() })),
          room('atv:office', 'Office', playing({ positionAt: Date.now(), ...over })),
        ],
        sessions: [],
      };
    };
    on({ position: 120 });
    await pause(30);
    assert.deepEqual(sent, [['atv:office', 150]], 'the office, not the living room');

    // The reading that follows the skip, and then somebody winding back to watch it.
    on({ position: 151 });
    on({ position: 100 });
    await pause(30);
    assert.equal(sent.length, 1, 'an intro somebody went back for is theirs to watch');

    // The next episode is a new intro.
    on({ item: { id: '2', title: 'Second' }, position: 95 });
    await pause(30);
    assert.deepEqual(sent[1], ['atv:office', 150]);
  } finally {
    stop();
    mod.prefs.value = { ...mod.prefs.value, plexAutoSkip: false };
    mod.plexLive.value = { players: [], sessions: [] };
  }
});

test('with the switch off, or while paused, nothing is skipped', async () => {
  reset({ panel: 'office' });
  const sent = [];
  const stop = mod.startPlexAutoSkip((target, seconds) => sent.push([target, seconds]));
  try {
    mod.plexLive.value = { players: [room('atv:office', 'Office', playing({ position: 120, positionAt: Date.now() }))], sessions: [] };
    await pause(30);
    assert.deepEqual(sent, [], 'the switch is off');

    mod.prefs.value = { ...mod.prefs.value, plexAutoSkip: true };
    mod.plexLive.value = { players: [room('atv:office', 'Office', playing({ position: 120, positionAt: Date.now(), state: 'paused' }))], sessions: [] };
    await pause(30);
    assert.deepEqual(sent, [], 'paused in an intro is not the moment to jump');

    // Turned off again before a skip that was waiting for its moment.
    mod.plexLive.value = { players: [room('atv:office', 'Office', playing({ position: 89.95, positionAt: Date.now() }))], sessions: [] };
    mod.prefs.value = { ...mod.prefs.value, plexAutoSkip: false };
    await pause(1200);
    assert.deepEqual(sent, []);
  } finally {
    stop();
    mod.prefs.value = { ...mod.prefs.value, plexAutoSkip: false };
    mod.plexLive.value = { players: [], sessions: [] };
  }
});

/* ── How much is left, the next episode, and a pause on the idle screen ─── */

test('what is left counts down with the clock, and "ends at" is that much from now', () => {
  const at = 1_000_000 + 30_000;
  // 1200 long, 130 in.
  assert.equal(mod.plexLeftOf(playing(), at), 1070);
  assert.equal(mod.plexEndsAt(playing(), at), at + 1_070_000);
  // Buffering is the film: it ends when it would have, give or take the buffer.
  assert.equal(mod.plexEndsAt(playing({ state: 'buffering' }), at), at + 1_100_000);
  // Paused, it ends later by the second: there is something left and no time to name.
  assert.equal(mod.plexLeftOf(playing({ state: 'paused' }), at), 1100);
  assert.equal(mod.plexEndsAt(playing({ state: 'paused' }), at), null);
  // A stream with no length has neither.
  assert.equal(mod.plexLeftOf(playing({ duration: null }), at), null);
  assert.equal(mod.plexEndsAt(playing({ duration: null }), at), null);
  assert.equal(mod.plexLeftOf(playing({ duration: 0 }), at), null);
  // Never negative, whatever the clock says.
  assert.equal(mod.plexLeftOf(playing({ position: 1195 }), at), 0);
});

test('what is left is said to the minute, rounded up', () => {
  assert.equal(mod.plexLeftLabel(0), 'Under a minute left');
  assert.equal(mod.plexLeftLabel(45), 'Under a minute left');
  assert.equal(mod.plexLeftLabel(61), '2 min left');
  assert.equal(mod.plexLeftLabel(42 * 60), '42 min left');
  assert.equal(mod.plexLeftLabel(42 * 60 + 1), '43 min left');
  assert.equal(mod.plexLeftLabel(3600), '1 h left');
  assert.equal(mod.plexLeftLabel(3900), '1 h 5 min left');
  assert.equal(mod.plexLeftLabel(2 * 3600 + 18 * 60), '2 h 18 min left');
});

test('the next episode is offered from the credits, or for the last minute without them', () => {
  const next = { id: '2', title: 'S1 E2 · Half Loop', art: null };
  // Credits marked at 1100; 100 in.
  assert.equal(mod.plexNextDueIn(playing({ next }), 1_000_000), 1_000_000);
  // The clock moves it closer.
  assert.equal(mod.plexNextDueIn(playing({ next }), 1_000_000 + 400_000), 600_000);
  // In the credits it is due now, and stays due to the end.
  assert.equal(mod.plexNextDueIn(playing({ next, position: 1100 }), 1_000_000), 0);
  assert.equal(mod.plexNextDueIn(playing({ next, position: 1199 }), 1_000_000), 0);
  // No credits found: the last minute.
  const bare = { next, markers: [{ kind: 'intro', from: 90, to: 150 }] };
  assert.equal(mod.plexNextDueIn(playing(bare), 1_000_000), (1140 - 100) * 1000);
  assert.equal(mod.plexNextDueIn(playing({ ...bare, position: 1150 }), 1_000_000), 0);
  // Paused, it does not creep up on its own.
  assert.equal(mod.plexNextDueIn(playing({ next, state: 'paused' }), 1_000_000 + 400_000), 1_000_000);
  // Nothing to go on to — a film, the last episode — and nothing with no end to be near.
  assert.equal(mod.plexNextDueIn(playing(), 1_000_000), null);
  assert.equal(mod.plexNextDueIn(playing({ next, duration: null }), 1_000_000), null);
});

test('a film paused in this panel\'s room keeps the idle screen for a few minutes, and only then', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const live = (state, id = '1') => ({
    players: [atv('living-room', 'Living Room', state ? playing({ state, item: { id, title: 'Pilot' } }) : null)],
    sessions: [],
  });

  // Found already paused: nobody knows for how long. It is not held.
  reset({ panel: 'living-room' });
  mod.plexLive.value = live('paused');
  const stop = mod.startPlexPauseHold();
  assert.equal(mod.plexPauseHeld.value, null);
  assert.equal(mod.plexIdle.value, null);

  // Playing, then paused: that is a pause somebody just made.
  mod.plexLive.value = live('playing');
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room');
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexPauseHeld.value, 'atv:living-room');
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room', 'the Play key is where the Pause key was');

  // The same pause, said again by the next poll, does not start the clock over.
  t.mock.timers.tick(mod.PLEX_PAUSE_HOLD_MS - 1000);
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room');
  t.mock.timers.tick(1000);
  assert.equal(mod.plexPauseHeld.value, null);
  assert.equal(mod.plexIdle.value, null, 'a film left paused gives the wall back');

  // Carried on with, the hold is let go: the next pause is a new one.
  mod.plexLive.value = live('playing');
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexPauseHeld.value, 'atv:living-room');
  mod.plexLive.value = live('playing');
  assert.equal(mod.plexPauseHeld.value, null);
  assert.equal(mod.plexIdle.value?.id, 'atv:living-room');

  // Another title turning up paused is not this one being paused.
  mod.plexLive.value = live('paused', '2');
  assert.equal(mod.plexPauseHeld.value, null);
  assert.equal(mod.plexIdle.value, null);

  // Stopped, there is nothing to hold.
  mod.plexLive.value = live('playing', '2');
  mod.plexLive.value = live('paused', '2');
  assert.equal(mod.plexPauseHeld.value, 'atv:living-room');
  mod.plexLive.value = live(null);
  assert.equal(mod.plexPauseHeld.value, null);

  // Switched off for this panel, a fresh pause still shows nothing.
  reset({ panel: 'living-room', idle: false });
  mod.plexLive.value = live('playing');
  mod.plexLive.value = live('paused');
  assert.equal(mod.plexIdle.value, null);

  stop();
  assert.equal(mod.plexPauseHeld.value, null);
  mod.plexLive.value = { players: [], sessions: [] };
});

test('pressing Play opens the remote for a player this panel shows, and for no other', () => {
  reset({ panel: 'living-room', shown: ['living-room'] });
  mod.plexLive.value = { players: [atv('living-room', 'Living Room'), atv('office', 'Office')], sessions: [] };
  mod.plexRemote.value = null;

  assert.equal(mod.openPlexRemote('atv:living-room'), true);
  assert.equal(mod.plexRemote.value, 'atv:living-room');
  // One it does not show is started and said in a toast: there is no remote
  // for it on this panel to open, and the one that is open stays.
  assert.equal(mod.openPlexRemote('atv:office'), false);
  assert.equal(mod.plexRemote.value, 'atv:living-room');

  mod.plexRemote.value = null;
  mod.plexLive.value = { players: [], sessions: [] };
});
