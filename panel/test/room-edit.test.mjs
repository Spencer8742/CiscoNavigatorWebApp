import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Editing a room from Settings: the arithmetic under the editor
 * (panel/src/state/room-edit.ts).
 *
 * What the server will and will not save is pinned down in
 * server/test/room-edit.test.mjs. This is the half that decides what
 * somebody is shown: which things lead the list for a room, what a room
 * started from a Home Assistant area is given, and whether there is
 * anything to save.
 */

const bundle = await build({
  stdin: {
    contents: `export * from './state/room-edit.ts';
      export { ROOM_LIMITS } from '@shared/protocol.ts';`,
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
        contents: `export function getPanelId() { return null; }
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

const {
  ROOM_ICONS, ROOM_LIMITS, areaFor, areasOf, changed, draftOf, editOf, iconFor, kindOf, moved, offer,
  problemWith, startFrom, withEntity, withEntityName, withoutEntity,
} = mod;

/* ── A house ──────────────────────────────────────────────────────────── */

const choice = (entity, name, area = null) => ({ entity, name, area });

const HOUSE = [
  choice('light.bedroom_ceiling', 'Bedroom Ceiling', 'Bedroom'),
  choice('light.bedside_left', 'Bedside Left', 'Bedroom'),
  choice('cover.bedroom_curtains', 'Bedroom Curtains', 'Bedroom'),
  choice('climate.bedroom', 'Bedroom Thermostat', 'Bedroom'),
  choice('sensor.bedroom_humidity', 'Bedroom Humidity', 'Bedroom'),
  choice('automation.bedroom_wake', 'Bedroom Wake Up', 'Bedroom'),
  choice('light.kitchen_ceiling', 'Kitchen Ceiling', 'Kitchen'),
  choice('switch.kettle', 'Kettle', 'Kitchen'),
  choice('light.hall', 'Hall Light', 'Hallway'),
  choice('scene.movie_night', 'Movie Night'),
  choice('light.guest_bedroom_lamp', 'Guest Bedroom Lamp'),
];

const KITCHEN = {
  id: 'kitchen',
  name: 'Kitchen',
  icon: 'kitchen',
  entities: [{ entity: 'light.kitchen_ceiling' }, { entity: 'switch.kettle', name: 'Tea' }],
};

const ids = (list) => list.map((item) => item.entity);
const everything = { query: '', kind: null, area: null };

/* ── The draft ────────────────────────────────────────────────────────── */

test('a room opens as a draft of itself, and an untouched draft is nothing to save', () => {
  const draft = draftOf(KITCHEN);
  assert.deepEqual(draft, { name: 'Kitchen', icon: 'kitchen', entities: KITCHEN.entities });
  assert.notEqual(draft.entities, KITCHEN.entities, 'the draft is a copy, not the room');
  assert.equal(changed(KITCHEN, draft), false);
});

test('any change to the draft is something to save, and undoing it is not', () => {
  const draft = draftOf(KITCHEN);
  assert.equal(changed(KITCHEN, { ...draft, name: 'Galley' }), true);
  assert.equal(changed(KITCHEN, { ...draft, icon: 'sofa' }), true);
  assert.equal(changed(KITCHEN, withEntity(draft, 'light.hall')), true);
  assert.equal(changed(KITCHEN, withoutEntity(draft, 'switch.kettle')), true);
  assert.equal(changed(KITCHEN, withEntityName(draft, 'switch.kettle', 'Kettle')), true);
  assert.equal(changed(KITCHEN, { ...draft, entities: moved(draft.entities, 0, 1) }), true);

  const there = withoutEntity(withEntity(draft, 'light.hall'), 'light.hall');
  assert.equal(changed(KITCHEN, there), false);
  // Spaces round a name are not a change: they are not what is sent.
  assert.equal(changed(KITCHEN, { ...draft, name: ' Kitchen ' }), false);
});

test('a new room starts empty and is always something to save', () => {
  const draft = draftOf(null);
  assert.deepEqual(draft, { name: '', icon: 'rooms', entities: [] });
  assert.equal(changed(null, draft), true);
});

test('what is sent is tidy: trimmed names, and a name only where one was given', () => {
  const edit = editOf({
    name: '  Den ',
    icon: 'sofa',
    entities: [{ entity: 'light.a', name: '  Lamp ' }, { entity: 'light.b', name: '   ' }, { entity: 'light.c' }],
  });
  assert.deepEqual(edit, {
    name: 'Den',
    icon: 'sofa',
    entities: [{ entity: 'light.a', name: 'Lamp' }, { entity: 'light.b' }, { entity: 'light.c' }],
  });
});

test('a room needs a name, and holds only so much', () => {
  assert.equal(problemWith({ name: '   ', icon: 'rooms', entities: [] }), 'Give the room a name');
  assert.equal(problemWith({ name: 'Den', icon: 'rooms', entities: [] }), null);
  const many = Array.from({ length: ROOM_LIMITS.entities + 1 }, (_, i) => ({ entity: `light.l${i}` }));
  assert.match(problemWith({ name: 'Den', icon: 'rooms', entities: many }), /up to 64/);
  assert.equal(problemWith({ name: 'Den', icon: 'rooms', entities: many.slice(1) }), null);
});

test('adding a thing twice adds it once; renaming to nothing gives its own name back', () => {
  let draft = draftOf(KITCHEN);
  draft = withEntity(withEntity(draft, 'light.hall'), 'light.hall');
  assert.deepEqual(ids(draft.entities), ['light.kitchen_ceiling', 'switch.kettle', 'light.hall']);

  draft = withEntityName(draft, 'light.hall', ' Hallway ');
  assert.deepEqual(draft.entities[2], { entity: 'light.hall', name: 'Hallway' });
  draft = withEntityName(draft, 'light.hall', '  ');
  assert.deepEqual(draft.entities[2], { entity: 'light.hall' });
  // The kettle's name was never touched.
  assert.deepEqual(draft.entities[1], { entity: 'switch.kettle', name: 'Tea' });
});

test('moving goes one place, and stops at the ends', () => {
  assert.deepEqual(moved(['a', 'b', 'c'], 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(moved(['a', 'b', 'c'], 2, -1), ['a', 'c', 'b']);
  assert.deepEqual(moved(['a', 'b', 'c'], 0, -1), ['a', 'b', 'c']);
  assert.deepEqual(moved(['a', 'b', 'c'], 2, 1), ['a', 'b', 'c']);
  assert.deepEqual(moved(['a', 'b', 'c'], 7, 1), ['a', 'b', 'c']);
  const list = ['a', 'b'];
  assert.notEqual(moved(list, 0, -1), list, 'always a new list');
});

/* ── Icons ────────────────────────────────────────────────────────────── */

test('a room is given the icon its name suggests, and the plain one otherwise', () => {
  assert.equal(iconFor('Kitchen'), 'kitchen');
  assert.equal(iconFor('Master Bedroom'), 'bed');
  assert.equal(iconFor('guest_bathroom'), 'bath');
  assert.equal(iconFor('Living Room'), 'sofa');
  assert.equal(iconFor('Home Office'), 'office');
  assert.equal(iconFor('Back Garden'), 'tree');
  assert.equal(iconFor('Cinema'), 'film');
  assert.equal(iconFor('Hallway'), 'door');
  assert.equal(iconFor('Zone 4'), 'rooms');
  assert.equal(iconFor(''), 'rooms');
  // A bedside table is not a bed's room; a word is matched whole.
  assert.equal(iconFor('Bedside'), 'rooms');
});

test('every icon a name can suggest is one the chooser shows', () => {
  for (const name of ['Kitchen', 'Bedroom', 'Bathroom', 'Lounge', 'Study', 'Patio', 'Snug', 'Landing', 'x']) {
    assert.ok(ROOM_ICONS.includes(iconFor(name)), `${name} → ${iconFor(name)}`);
  }
  assert.equal(new Set(ROOM_ICONS).size, ROOM_ICONS.length);
});

/* ── Areas ────────────────────────────────────────────────────────────── */

test('the area that is this room is the one with its name, however it is spelt', () => {
  assert.equal(areaFor('Bedroom', HOUSE), 'Bedroom');
  assert.equal(areaFor('  bedroom ', HOUSE), 'Bedroom');
  assert.equal(areaFor('Hallway', HOUSE), 'Hallway');
  assert.equal(areaFor('Guest Bedroom', HOUSE), null, 'part of a name is not the name');
  assert.equal(areaFor('', HOUSE), null);
  assert.equal(areaFor('Bedroom', []), null);
});

test('areas are listed by name with how much is in each', () => {
  assert.deepEqual(areasOf(HOUSE), [
    { area: 'Bedroom', count: 6 },
    { area: 'Hallway', count: 1 },
    { area: 'Kitchen', count: 2 },
  ]);
  assert.deepEqual(areasOf([]), []);
});

test("a room started from an area is given its lights and controls, not its sensors and automations", () => {
  assert.deepEqual(ids(startFrom('Bedroom', HOUSE)), [
    'light.bedroom_ceiling',
    'light.bedside_left',
    'cover.bedroom_curtains',
    'climate.bedroom',
  ]);
  assert.deepEqual(startFrom('Nowhere', HOUSE), []);
  // Never more than a room holds.
  const big = Array.from({ length: 100 }, (_, i) => choice(`light.l${i}`, `Light ${i}`, 'Barn'));
  assert.equal(startFrom('Barn', big).length, ROOM_LIMITS.entities);
});

/* ── What is offered ──────────────────────────────────────────────────── */

test("what is in the room is not offered again", () => {
  const offered = offer(HOUSE, draftOf(KITCHEN), everything);
  assert.equal(offered.total, HOUSE.length - 2);
  assert.ok(!ids(offered.list).includes('light.kitchen_ceiling'));
  assert.ok(!ids(offered.list).includes('switch.kettle'));
});

test("the room's own things lead: its area's, and the ones with its name in theirs", () => {
  const draft = { name: 'Bedroom', icon: 'bed', entities: [] };
  const offered = offer(HOUSE, draft, everything);
  // Six in the Bedroom area, then everything else as it came. The guest
  // bedroom's lamp has "bedroom" in its name and so leads as well: it is a
  // suggestion, and one press fewer for the house where it is right.
  assert.equal(offered.likely, 7);
  assert.deepEqual(ids(offered.list.slice(0, 7)), [
    'light.bedroom_ceiling', 'light.bedside_left', 'cover.bedroom_curtains', 'climate.bedroom',
    'sensor.bedroom_humidity', 'automation.bedroom_wake', 'light.guest_bedroom_lamp',
  ]);
  assert.deepEqual(ids(offered.list.slice(7)), ['light.kitchen_ceiling', 'switch.kettle', 'light.hall', 'scene.movie_night']);
});

test('a room with no name yet has nothing that is plainly its own', () => {
  const offered = offer(HOUSE, draftOf(null), everything);
  assert.equal(offered.likely, 0);
  assert.deepEqual(ids(offered.list), ids(HOUSE));
});

test('a house with no areas still finds a room by name', () => {
  const flat = HOUSE.map((item) => ({ ...item, area: null }));
  const offered = offer(flat, { name: 'Kitchen', icon: 'kitchen', entities: [] }, everything);
  assert.deepEqual(ids(offered.list.slice(0, offered.likely)), ['light.kitchen_ceiling']);
});

test('typing narrows by name, id or area, every word of it', () => {
  const draft = draftOf(null);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, query: 'kettle' }).list), ['switch.kettle']);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, query: 'HALLWAY' }).list), ['light.hall']);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, query: 'scene.' }).list), ['scene.movie_night']);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, query: ' bedroom  lamp ' }).list), ['light.guest_bedroom_lamp']);
  assert.equal(offer(HOUSE, draft, { ...everything, query: 'zzz' }).total, 0);
});

test('a kind narrows to its domains, an area to its things, and the two together to both', () => {
  const draft = draftOf(null);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, kind: 'cover' }).list), ['cover.bedroom_curtains']);
  assert.deepEqual(ids(offer(HOUSE, draft, { ...everything, kind: 'scene' }).list), ['automation.bedroom_wake', 'scene.movie_night']);
  assert.equal(offer(HOUSE, draft, { ...everything, area: 'Kitchen' }).total, 2);
  assert.deepEqual(
    ids(offer(HOUSE, draft, { query: '', kind: 'light', area: 'Bedroom' }).list),
    ['light.bedroom_ceiling', 'light.bedside_left'],
  );
  // A kind nobody defined narrows nothing rather than hiding everything.
  assert.equal(offer(HOUSE, draft, { ...everything, kind: 'nonsense' }).total, HOUSE.length);
});

test('a long list is cut, and says how long it was', () => {
  const big = Array.from({ length: 200 }, (_, i) => choice(`light.den_${i}`, `Den ${i}`, i < 80 ? 'Den' : null));
  const offered = offer(big, { name: 'Den', icon: 'rooms', entities: [] }, everything);
  assert.equal(offered.list.length, 60);
  assert.equal(offered.total, 200);
  assert.equal(offered.likely, 60, 'never more likely ones than are listed');
  assert.equal(offer(big, draftOf(null), everything, 10).list.length, 10);
});

test('each thing is filed under one kind, or none', () => {
  assert.equal(kindOf('light.a').id, 'light');
  assert.equal(kindOf('fan.a').id, 'switch');
  assert.equal(kindOf('input_boolean.a').id, 'switch');
  assert.equal(kindOf('media_player.a').id, 'media');
  assert.equal(kindOf('binary_sensor.a').id, 'sensor');
  assert.equal(kindOf('script.a').id, 'scene');
  assert.equal(kindOf('lock.a'), null);
  assert.equal(kindOf('nonsense'), null);
});
