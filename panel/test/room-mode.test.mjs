import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Room mode: a panel that belongs to one room.
 *
 * Two halves. The first is the arithmetic the setup and the room screen share
 * (panel/src/state/room-plan.ts): which TV and speaker a room's name points
 * at, what the room is doing, which steps the setup has, and what it writes at
 * the end. It is the part that decides things nobody watches it decide, so it
 * is the part worth pinning down: a wrong guess here is a film sent to the
 * bedroom.
 *
 * The second is what the rest of the panel does once the preference is set:
 * every page but the room's leaves the rail, and Plex stops guessing which
 * television is meant.
 */

const bundle = await build({
  stdin: {
    contents: `export * from './state/room-plan.ts';
      export { plexHome } from './state/plex.ts';
      export { appleTvs, selectedAppleTv } from './state/controls.ts';
      export { prefs, revealed, roomModeRoom, visibleRoutes } from './state/ui.ts';
      export { config } from './config/index.ts';
      export { DEFAULT_PREFS, ROOM_SCENES_MAX } from '@shared/protocol.ts';`,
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

const {
  activityOf, answersFor, devicesWith, firstDraft, guessFor, nameScore, partsLine, partsOf, prefsFor,
  roomGuess, scenesByDefault, scenesOffered, scenesShown, stepsFor,
} = mod;

/* ── A house ──────────────────────────────────────────────────────────── */

const ref = (entity, name) => ({ entity, name });

const LIVING = {
  id: 'living_room', name: 'Living Room', icon: 'sofa',
  entities: [
    ref('light.living_room_ceiling', 'Ceiling'),
    ref('light.living_room_lamp', 'Lamp'),
    ref('cover.living_room_blinds', 'Blinds'),
    ref('climate.living_room', 'Heating'),
    ref('climate.living_room_floor', 'Floor heating'),
    ref('switch.living_room_fan', 'Fan'),
    ref('sensor.living_room_temperature', 'Temperature'),
    ref('scene.living_room_movie', 'Movie'),
    ref('script.living_room_dinner', 'Dinner'),
  ],
};
const KITCHEN = { id: 'kitchen', name: 'Kitchen', icon: 'kitchen', entities: [ref('light.kitchen_counter', 'Counter')] };
const BEDROOM = { id: 'bedroom', name: 'Bedroom', icon: 'bed', entities: [] };
const ROOMS = [LIVING, KITCHEN, BEDROOM];

const HOUSE = [
  ref('scene.goodnight', 'Goodnight'),
  ref('script.leaving', 'Leaving'),
  ref('light.hall', 'Hall'),
  ref('scene.living_room_movie', 'Movie'),
  ref('scene.all_bright', 'All bright'),
  ref('scene.morning', 'Morning'),
  ref('scene.evening', 'Evening'),
];

const TVS = [{ id: 'living-room', name: 'Living Room' }, { id: 'bedroom', name: 'Bedroom' }];
const SPEAKERS = [{ id: 'RINCON_1', name: 'Living Room' }, { id: 'RINCON_2', name: 'Kitchen' }];
const WORLD = { rooms: ROOMS, tvs: TVS, speakers: SPEAKERS, house: HOUSE, panelId: null };

/** A panel nobody has set up: every preference this touches, as it ships. */
const FRESH = {
  roomMode: null, roomSpeaker: null, roomScenes: null, plexRoom: null, plexSound: null,
  shownDevices: null, screensaverMode: 'both', showSettings: true,
};

/* ── Names ────────────────────────────────────────────────────────────── */

test('a thing with the room\'s name is the room\'s, however the id is spelled', () => {
  const room = { id: 'living_room', name: 'Living Room' };
  assert.equal(nameScore(room, { id: 'living-room', name: 'Lounge TV' }), 3, 'the id alone is enough');
  assert.equal(nameScore(room, { id: 'RINCON_1', name: 'Living Room' }), 3, 'and so is the name alone');
  assert.equal(nameScore(room, { id: 'x', name: 'living  ROOM' }), 3, 'case and spacing are not the name');
  assert.equal(nameScore(room, { id: 'x', name: 'Living Room TV' }), 2, 'the room, then what it is');
  assert.equal(nameScore(room, { id: 'x', name: 'Old Living Room' }), 1, 'the room somewhere in it');
  assert.equal(nameScore(room, { id: 'x', name: 'Living' }), 1, 'a shorter name the room contains');
  assert.equal(nameScore(room, { id: 'x', name: 'Bedroom' }), 0);
  // Whole words only: a Bedroom is not a Bed, and a Den is not a Garden.
  assert.equal(nameScore({ id: 'den', name: 'Den' }, { id: 'garden', name: 'Garden' }), 0);
  assert.equal(nameScore({ id: 'bed', name: 'Bed' }, { id: 'bedroom', name: 'Bedroom' }), 0);
  // Nothing matches a name with no letters in it, rather than everything.
  assert.equal(nameScore({ id: '', name: '' }, { id: '', name: '' }), 0);
});

test('the setup guesses only when one thing stands out', () => {
  const room = { id: 'living_room', name: 'Living Room' };
  assert.equal(guessFor(room, TVS)?.id, 'living-room');
  assert.equal(guessFor(room, SPEAKERS)?.id, 'RINCON_1');
  assert.equal(guessFor({ id: 'office', name: 'Office' }, TVS), null, 'nothing is named like the room');
  assert.equal(guessFor(room, []), null);

  // The exact name beats one that merely starts with it.
  const soundbar = [{ id: 'a', name: 'Living Room Sub' }, { id: 'b', name: 'Living Room' }];
  assert.equal(guessFor(room, soundbar)?.id, 'b');

  // Two equally good answers are a question for a person, not a coin toss.
  const pair = [{ id: 'a', name: 'Living Room Left' }, { id: 'b', name: 'Living Room Right' }];
  assert.equal(guessFor(room, pair), null);
  // A tie lower down does not spoil a clear winner above it.
  assert.equal(guessFor(room, [...pair, { id: 'c', name: 'Living Room' }])?.id, 'c');
});

/* ── What a room has ──────────────────────────────────────────────────── */

test('a room is sorted into what the bar and Everything off need', () => {
  const parts = partsOf(LIVING);
  assert.deepEqual(parts.lights, ['light.living_room_ceiling', 'light.living_room_lamp']);
  assert.deepEqual(parts.covers, ['cover.living_room_blinds']);
  assert.equal(parts.climate, 'climate.living_room', 'the first thermostat is the one on the bar');
  // What Everything off turns off: never the blinds, the heating or a sensor.
  assert.deepEqual(parts.switched, ['light.living_room_ceiling', 'light.living_room_lamp', 'switch.living_room_fan']);
  // Scenes are pressed, not controlled: they are the bar's, not a tile.
  assert.deepEqual(parts.scenes.map((s) => s.entity), ['scene.living_room_movie', 'script.living_room_dinner']);
  assert.equal(parts.controls.length, 7);
  assert.ok(!parts.controls.some((c) => c.entity.startsWith('scene.')));

  assert.equal(partsLine(parts), '2 lights · 1 blind · Heating · 3 other controls · 2 scenes');
  assert.equal(partsLine(partsOf(KITCHEN)), '1 light');
  assert.equal(partsLine(partsOf(BEDROOM)), 'Nothing in this room yet');
  // A room deleted from the config since is an empty room, not a crash.
  assert.deepEqual(partsOf(null), { lights: [], covers: [], climate: null, switched: [], controls: [], scenes: [] });
});

test('the bar offers the room\'s scenes first, then the house\'s', () => {
  const offered = scenesOffered(LIVING, HOUSE).map((s) => s.entity);
  assert.deepEqual(offered, [
    'scene.living_room_movie', 'script.living_room_dinner',
    'scene.goodnight', 'script.leaving', 'scene.all_bright', 'scene.morning', 'scene.evening',
  ], 'the room\'s own lead, a favourite that is not a scene is left out, and nothing is listed twice');

  // A room with scenes of its own starts with exactly those.
  assert.deepEqual(scenesByDefault(LIVING, HOUSE), ['scene.living_room_movie', 'script.living_room_dinner']);
  // One without borrows a few of the house's, not the whole list.
  assert.deepEqual(scenesByDefault(KITCHEN, HOUSE), [
    'scene.goodnight', 'script.leaving', 'scene.living_room_movie', 'scene.all_bright',
  ]);
  assert.deepEqual(scenesByDefault(KITCHEN, []), []);
});

test('the bar shows what was chosen, in the order it was chosen', () => {
  const shown = (chosen, room = LIVING) => scenesShown(chosen, room, HOUSE).map((s) => s.entity);
  assert.deepEqual(shown(null), ['scene.living_room_movie', 'script.living_room_dinner'], 'no choice yet: the default');
  assert.deepEqual(shown([]), [], 'an empty bar is a choice, not a missing one');
  assert.deepEqual(shown(['scene.goodnight', 'scene.living_room_movie']), ['scene.goodnight', 'scene.living_room_movie']);
  // A scene deleted from the config since is dropped rather than drawn blank,
  // and one named twice is one key.
  assert.deepEqual(shown(['scene.gone', 'scene.goodnight', 'scene.goodnight']), ['scene.goodnight']);

  const many = Array.from({ length: 12 }, (_, i) => ref(`scene.s${i}`, `Scene ${i}`));
  assert.equal(scenesShown(many.map((s) => s.entity), BEDROOM, many).length, mod.ROOM_SCENES_MAX);
});

/* ── What the room is doing ───────────────────────────────────────────── */

const facts = (over = {}) => ({
  hasTv: true, hasSpeaker: true, tvPlaying: false, tvOn: false, speakerPlaying: false, tvThroughSpeaker: false, ...over,
});

test('a quiet room asks; a busy one shows what it is busy with', () => {
  assert.equal(activityOf('auto', facts()), 'choose');
  assert.equal(activityOf('auto', facts({ tvPlaying: true, tvOn: true })), 'watch');
  assert.equal(activityOf('auto', facts({ speakerPlaying: true })), 'listen');
  assert.equal(activityOf('auto', facts({ tvOn: true })), 'watch', 'a TV that is on is being watched');
  // A film beats an album left running in the same room.
  assert.equal(activityOf('auto', facts({ tvPlaying: true, tvOn: true, speakerPlaying: true })), 'watch');
  // Music on, TV idling on its home screen: the music is what is happening.
  assert.equal(activityOf('auto', facts({ tvOn: true, speakerPlaying: true })), 'listen');
});

test('a speaker carrying the TV\'s sound is not music', () => {
  // The soundbar reports itself as playing whenever the TV is on. That must
  // not pull the panel to Listen in the middle of a film's menus.
  const through = { tvThroughSpeaker: true, speakerPlaying: true };
  assert.equal(activityOf('auto', facts({ ...through, tvOn: true })), 'watch');
  // With the TV off, the same speaker playing really is music.
  assert.equal(activityOf('auto', facts({ ...through, tvOn: false })), 'listen');
});

test('what someone asked for outranks what is playing, where the room can do it', () => {
  const film = { tvPlaying: true, tvOn: true };
  assert.equal(activityOf('listen', facts(film)), 'listen');
  assert.equal(activityOf('watch', facts({ speakerPlaying: true })), 'watch');
  assert.equal(activityOf('choose', facts(film)), 'choose', '"Do something else" during a film');
  // An ask the room cannot answer falls back to what it is doing.
  assert.equal(activityOf('watch', facts({ hasTv: false, speakerPlaying: true })), 'listen');
  assert.equal(activityOf('listen', facts({ hasSpeaker: false })), 'watch');
});

test('a room with one thing to do never asks which', () => {
  assert.equal(activityOf('auto', facts({ hasSpeaker: false })), 'watch');
  assert.equal(activityOf('auto', facts({ hasTv: false })), 'listen');
  assert.equal(activityOf('choose', facts({ hasSpeaker: false })), 'watch', 'there is nothing else to do');
  assert.equal(activityOf('choose', facts({ hasTv: false })), 'listen');
  // Neither: the room screen draws its lights instead of two empty doors.
  assert.equal(activityOf('auto', facts({ hasTv: false, hasSpeaker: false })), 'choose');
});

/* ── The setup ────────────────────────────────────────────────────────── */

test('the setup only asks about what the house has', () => {
  assert.deepEqual(stepsFor({ tvs: 2, speakers: 2, scenes: 5 }), ['room', 'tv', 'sound', 'scenes', 'idle', 'finish']);
  assert.deepEqual(stepsFor({ tvs: 0, speakers: 2, scenes: 5 }), ['room', 'sound', 'scenes', 'idle', 'finish']);
  assert.deepEqual(stepsFor({ tvs: 2, speakers: 0, scenes: 0 }), ['room', 'tv', 'idle', 'finish']);
  // The shortest it gets: which room, what to show when idle, done.
  assert.deepEqual(stepsFor({ tvs: 0, speakers: 0, scenes: 0 }), ['room', 'idle', 'finish']);
});

test('the setup opens on the room this panel is already named for', () => {
  assert.equal(roomGuess(WORLD, null), null, 'three rooms and no hint: ask');
  assert.equal(roomGuess({ ...WORLD, panelId: 'living-room' }, null), 'living_room');
  assert.equal(roomGuess({ ...WORLD, panelId: 'hallway' }, null), null);
  // Running it again opens on the room it is in, whatever the panel is called.
  assert.equal(roomGuess({ ...WORLD, panelId: 'living-room' }, 'kitchen'), 'kitchen');
  // Unless that room has been deleted since.
  assert.equal(roomGuess({ ...WORLD, panelId: 'living-room' }, 'attic'), 'living_room');
  // A house with one room does not need asking.
  assert.equal(roomGuess({ ...WORLD, rooms: [KITCHEN] }, null), 'kitchen');
  assert.equal(roomGuess({ ...WORLD, rooms: [] }, null), null);
});

test('choosing a room fills in the rest from its name', () => {
  assert.deepEqual(answersFor('living_room', WORLD, FRESH), {
    tv: 'living-room',
    speaker: 'RINCON_1',
    tvSound: false,
    scenes: ['scene.living_room_movie', 'script.living_room_dinner'],
  });
  // A kitchen with a speaker and no television: no Watch, and nothing guessed.
  const kitchen = answersFor('kitchen', WORLD, FRESH);
  assert.equal(kitchen.tv, null);
  assert.equal(kitchen.speaker, 'RINCON_2');
  assert.equal(kitchen.tvSound, false);
});

test('what was already chosen in Settings outranks a guess from a name', () => {
  // Plex was told this panel's TV is the bedroom's, and that it is heard
  // through the kitchen speaker. Odd, but said out loud: the setup keeps both.
  const told = { ...FRESH, plexRoom: 'bedroom', plexSound: 'RINCON_2' };
  const answers = answersFor('living_room', WORLD, told);
  assert.equal(answers.tv, 'bedroom');
  assert.equal(answers.speaker, 'RINCON_2');
  assert.equal(answers.tvSound, true, 'the speaker the TV is heard through, still');
  // A choice naming something that has since gone is no choice.
  const stale = answersFor('living_room', WORLD, { ...FRESH, plexRoom: 'den', plexSound: 'RINCON_9' });
  assert.equal(stale.tv, 'living-room');
  assert.equal(stale.speaker, 'RINCON_1');
});

test('running the setup again shows the answers it was given, not fresh guesses', () => {
  const set = {
    ...FRESH, roomMode: 'living_room', plexRoom: null, roomSpeaker: 'RINCON_2', plexSound: null,
    roomScenes: ['scene.goodnight', 'scene.gone'],
  };
  assert.deepEqual(answersFor('living_room', WORLD, set), {
    tv: null, // "No TV in this room" was an answer, and is still the answer
    speaker: 'RINCON_2',
    tvSound: false,
    scenes: ['scene.goodnight'],
  });
  // An emptied bar stays empty.
  assert.deepEqual(answersFor('living_room', WORLD, { ...set, roomScenes: [] }).scenes, []);
  // Moving the panel to another room starts that room from its own name.
  const moved = answersFor('kitchen', WORLD, set);
  assert.equal(moved.speaker, 'RINCON_2');
  assert.deepEqual(moved.scenes, scenesByDefault(KITCHEN, HOUSE));
});

test('the first draft is ready to accept as it stands', () => {
  const draft = firstDraft({ ...WORLD, panelId: 'living-room' }, FRESH);
  assert.deepEqual(draft, {
    room: 'living_room',
    tv: 'living-room',
    speaker: 'RINCON_1',
    tvSound: false,
    scenes: ['scene.living_room_movie', 'script.living_room_dinner'],
    idle: 'both',
    hideSettings: true,
  });
  // No room to guess: the setup starts with the question and nothing else.
  assert.deepEqual(firstDraft(WORLD, FRESH), {
    room: null, tv: null, speaker: null, tvSound: false, scenes: [], idle: 'both', hideSettings: true,
  });
  // A panel already in room mode keeps Settings where its owner left it.
  const again = { ...FRESH, roomMode: 'kitchen', showSettings: true };
  assert.equal(firstDraft(WORLD, again).hideSettings, false);
  assert.equal(firstDraft(WORLD, { ...again, showSettings: false }).hideSettings, true);
});

test('the room\'s TV is never left hidden by an earlier choice of devices', () => {
  const all = ['living-room', 'bedroom', 'office'];
  assert.equal(devicesWith(null, all, 'bedroom'), null, 'every device shown: nothing to do');
  assert.deepEqual(devicesWith(['living-room'], all, 'living-room'), ['living-room']);
  assert.deepEqual(devicesWith(['living-room'], all, null), ['living-room'], 'no TV in the room: untouched');
  // Hidden before, the room's now: shown, in the house's order.
  assert.deepEqual(devicesWith(['office'], all, 'bedroom'), ['bedroom', 'office']);
  // Which may make the list every device again, and that is spelled null.
  assert.equal(devicesWith(['living-room', 'office'], all, 'bedroom'), null);
  // It hands back a copy, so the draft cannot edit the stored list.
  const stored = ['living-room'];
  assert.notEqual(devicesWith(stored, all, 'living-room'), stored);
});

test('finishing writes the room and leaves alone what it was not asked about', () => {
  const draft = {
    room: 'living_room', tv: 'living-room', speaker: 'RINCON_1', tvSound: true,
    scenes: ['scene.living_room_movie'], idle: 'music', hideSettings: true,
  };
  assert.deepEqual(prefsFor(draft, { ...FRESH, shownDevices: ['bedroom'] }, ['living-room', 'bedroom']), {
    roomMode: 'living_room',
    plexRoom: 'living-room',
    shownDevices: null,
    roomSpeaker: 'RINCON_1',
    plexSound: 'RINCON_1',
    roomScenes: ['scene.living_room_movie'],
    screensaverMode: 'music',
    showSettings: false,
  });

  // The TV has its own speakers: the remote's volume keys go back to the TV,
  // but only if it was this speaker they had been pointed at.
  const own = { ...draft, tvSound: false };
  assert.equal(prefsFor(own, { ...FRESH, plexSound: 'RINCON_1' }, []).plexSound, null);
  assert.equal(prefsFor(own, { ...FRESH, plexSound: 'RINCON_2' }, []).plexSound, 'RINCON_2', 'a soundbar elsewhere stays');
  // No TV: there is no TV sound to route, so the setting is not this setup's.
  const noTv = { ...draft, tv: null, tvSound: true };
  assert.equal(prefsFor(noTv, { ...FRESH, plexSound: 'RINCON_1' }, []).plexSound, 'RINCON_1');
  assert.equal(prefsFor(noTv, FRESH, []).plexRoom, null);

  // The bar's limit holds whatever the draft was handed.
  const many = { ...draft, scenes: Array.from({ length: 20 }, (_, i) => `scene.s${i}`) };
  assert.equal(prefsFor(many, FRESH, []).roomScenes.length, mod.ROOM_SCENES_MAX);
  // And Settings stays on the rail when asked to.
  assert.equal(prefsFor({ ...draft, hideSettings: false }, FRESH, []).showSettings, true);
});

/* ── The rest of the panel ────────────────────────────────────────────── */

const tv = (id, name) => ({ id, name, reachable: true });

function panel({ room = null, settings = true, revealed = false, setup = false, plexRoom = null, panelId = null } = {}) {
  globalThis.__setup = setup;
  globalThis.__panelId = panelId;
  mod.config.value = { ...mod.config.value, rooms: ROOMS };
  mod.appleTvs.value = [tv('living-room', 'Living Room'), tv('bedroom', 'Bedroom')];
  mod.selectedAppleTv.value = null;
  mod.revealed.value = revealed;
  mod.prefs.value = { ...mod.DEFAULT_PREFS, roomMode: room, showSettings: settings, plexRoom };
}

test('a panel in room mode has one page: its room', () => {
  panel();
  assert.equal(mod.roomModeRoom.value, null);
  assert.ok(mod.visibleRoutes.value.length > 2, 'an ordinary panel has its pages');

  panel({ room: 'living_room' });
  assert.equal(mod.roomModeRoom.value?.name, 'Living Room');
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'settings']);

  // Settings hidden: the room is all there is.
  panel({ room: 'living_room', settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home']);
  // Until the corner is held, or someone is setting the panel up from a laptop.
  panel({ room: 'living_room', settings: false, revealed: true });
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'settings']);
  panel({ room: 'living_room', settings: false, setup: true });
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'settings']);
});

test('a room deleted from the config gives the panel its pages back', () => {
  // Rather than a rail with one key that opens an empty screen and, with
  // Settings hidden, no visible way out of it.
  panel({ room: 'attic', settings: false });
  assert.equal(mod.roomModeRoom.value, null);
  assert.ok(mod.visibleRoutes.value.includes('rooms'));
});

test('in room mode Plex plays on the room\'s TV or nowhere', () => {
  // An ordinary panel named for a room finds that room's TV by itself.
  panel({ panelId: 'bedroom' });
  assert.equal(mod.plexHome.value, 'atv:bedroom');

  // In room mode the answer is the one the setup was given.
  panel({ room: 'living_room', plexRoom: 'living-room', panelId: 'bedroom' });
  assert.equal(mod.plexHome.value, 'atv:living-room');

  // "No TV in this room" means none: not the one the panel is named after,
  // and not the first in the list. A guess here plays a film in a bedroom.
  panel({ room: 'living_room', plexRoom: null, panelId: 'bedroom' });
  assert.equal(mod.plexHome.value, null);
  mod.selectedAppleTv.value = 'bedroom';
  assert.equal(mod.plexHome.value, null);

  // Nor does a TV removed since get quietly replaced with another.
  panel({ room: 'living_room', plexRoom: 'den', panelId: 'bedroom' });
  assert.equal(mod.plexHome.value, null);
});
