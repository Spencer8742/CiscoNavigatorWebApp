import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { WebSocket } from 'ws';
import { MockHomeAssistant } from './mock-ha.mjs';
import {
  ConfigStore,
  Hub,
  RoomEditor,
  cachedEntityRegistry,
  fileOnly,
  mergeRooms,
  readEntityRegistry,
} from '../dist/testkit.js';

/**
 * Rooms added, changed and removed from Settings instead of in
 * dashboard.yaml.
 *
 * What has to hold:
 *
 *  - the YAML is never written to, and every room — the file's included —
 *    can still be changed;
 *  - the file and Settings can both go on being used: a later edit to a room
 *    in the file is the later word about that room, and costs nothing else;
 *  - a room saved here is a room exactly as the file would have made it, so
 *    what is in it joins the allow-list and what leaves it leaves;
 *  - and the one thing that stays the file's alone: a panel cannot put a
 *    lock, or a cover that is a door, on the dashboard.
 *
 *   node --test server/test/room-edit.test.mjs
 */

const YAML = `
version: 1
rooms:
  - id: living_room
    name: Living Room
    icon: sofa
    entities:
      - light.living_room
      - { entity: cover.blinds, name: Blinds }
  - id: outside
    name: Outside
    icon: tree
    entities:
      - light.porch
      - lock.front_door
home:
  favorites:
    - lock.back_door
`;

const ids = (rooms) => rooms.map((room) => room.id);
const things = (room) => room.entities.map((ref) => ref.entity);

async function house(yaml = YAML) {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-rooms-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, yaml, 'utf8');
  const open = async () => {
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    return config;
  };
  const config = await open();
  const changes = [];
  config.onChange((cfg) => changes.push(ids(cfg.rooms)));
  return {
    dir,
    path,
    config,
    changes,
    saved: join(dir, 'rooms.json'),
    /** The same folder, as a backend starting again would read it. */
    restart: open,
    /** Save the YAML and have this store read it, as its watcher would. */
    rewrite: async (next) => {
      await writeFile(path, next, 'utf8');
      assert.equal(await config.load(), true);
    },
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

const lamp = { name: 'Office', icon: 'office', entities: [{ entity: 'light.desk' }, { entity: 'switch.fan', name: 'Fan' }] };

describe('rooms kept beside dashboard.yaml', () => {
  test('a room is added on the end, with an id from its name, and the YAML is not touched', async () => {
    const h = await house();
    const room = h.config.saveRoom(null, lamp);
    assert.deepEqual(room, { id: 'office', ...lamp });
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'outside', 'office']);
    assert.equal(h.config.current.roomsEdited, true);
    assert.deepEqual(h.changes, [['living_room', 'outside', 'office']]);
    assert.equal(await readFile(h.path, 'utf8'), YAML);
    assert.equal(JSON.parse(readFileSync(h.saved, 'utf8')).rooms.length, 3);

    // A second with the same name is a second room, not the first again.
    assert.equal(h.config.saveRoom(null, lamp).id, 'office_2');
    // A name with nothing to make an id of still gets one.
    assert.equal(h.config.saveRoom(null, { ...lamp, name: '★' }).id, 'room');
    await h.close();
  });

  test("the file's own rooms can be changed, renamed and removed, and keep their ids", async () => {
    const h = await house();
    const edited = h.config.saveRoom('living_room', {
      name: 'Lounge',
      icon: 'tv',
      entities: [{ entity: 'light.living_room', name: 'Ceiling' }, { entity: 'light.lamp' }],
    });
    assert.equal(edited.id, 'living_room');
    assert.deepEqual(h.config.current.rooms[0], {
      id: 'living_room',
      name: 'Lounge',
      icon: 'tv',
      entities: [{ entity: 'light.living_room', name: 'Ceiling' }, { entity: 'light.lamp' }],
    });

    assert.equal(h.config.removeRoom('outside').name, 'Outside');
    assert.deepEqual(ids(h.config.current.rooms), ['living_room']);
    assert.match(h.config.removeRoom('outside'), /no longer there/);
    assert.match(h.config.saveRoom('outside', lamp), /no longer there/);
    assert.equal(await readFile(h.path, 'utf8'), YAML);
    await h.close();
  });

  test('rooms are put in the order asked for, whatever else the list says', async () => {
    const h = await house();
    h.config.saveRoom(null, lamp);
    h.config.orderRooms(['office', 'living_room', 'outside']);
    assert.deepEqual(ids(h.config.current.rooms), ['office', 'living_room', 'outside']);
    // A list that names a room twice, a room that is not one, and leaves one out.
    h.config.orderRooms(['outside', 'outside', 'nowhere']);
    assert.deepEqual(ids(h.config.current.rooms), ['outside', 'office', 'living_room']);
    await h.close();
  });

  test('everything is kept across a restart', async () => {
    const h = await house();
    h.config.saveRoom(null, lamp);
    h.config.removeRoom('outside');
    h.config.orderRooms(['office', 'living_room']);
    const again = await h.restart();
    assert.deepEqual(again.current.rooms, h.config.current.rooms);
    assert.deepEqual(ids(again.current.rooms), ['office', 'living_room']);
    await h.close();
  });

  test('putting the rooms back forgets what Settings did, and leaves no file behind', async () => {
    const h = await house();
    h.config.saveRoom(null, lamp);
    h.config.removeRoom('living_room');
    assert.equal(existsSync(h.saved), true);
    h.config.resetRooms();
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'outside']);
    assert.equal(h.config.current.roomsEdited, undefined);
    assert.equal(existsSync(h.saved), false);
    assert.deepEqual(h.changes.at(-1), ['living_room', 'outside']);
    await h.close();
  });

  test('a change undone by hand is no change, and is not kept as one', async () => {
    const h = await house();
    const before = h.config.current.rooms[0];
    h.config.saveRoom('living_room', { ...before, name: 'Lounge' });
    assert.equal(existsSync(h.saved), true);
    h.config.saveRoom('living_room', { name: before.name, icon: before.icon, entities: before.entities });
    assert.equal(existsSync(h.saved), false);
    assert.equal(h.config.current.roomsEdited, undefined);

    // Saving a room exactly as it is tells nobody anything.
    const told = h.changes.length;
    h.config.saveRoom('living_room', { name: before.name, icon: before.icon, entities: before.entities });
    assert.equal(h.changes.length, told);
    await h.close();
  });

  test('there is an end to how many rooms Settings keeps', async () => {
    const h = await house();
    for (let n = 0; n < 30; n += 1) assert.equal(typeof h.config.saveRoom(null, { ...lamp, name: `Room ${n}` }), 'object');
    assert.match(h.config.saveRoom(null, lamp), /up to 32 rooms/);
    await h.close();
  });

  test("a damaged file beside the YAML leaves the YAML's rooms working", async () => {
    const h = await house();
    writeFileSync(h.saved, '{ "version": 1, "rooms": [', 'utf8');
    assert.deepEqual(ids((await h.restart()).current.rooms), ['living_room', 'outside']);
    // Half a file is no file: without what the YAML said then, nothing can be told apart.
    writeFileSync(h.saved, JSON.stringify({ version: 1, rooms: [{ id: 'x', name: 'X', icon: 'sofa', entities: [] }] }), 'utf8');
    assert.deepEqual(ids((await h.restart()).current.rooms), ['living_room', 'outside']);
    // One bad entry costs itself.
    writeFileSync(
      h.saved,
      JSON.stringify({
        version: 1,
        file: [],
        rooms: [null, { id: 7 }, { id: 'den', name: 'Den', icon: 'sofa', entities: ['light.den', { entity: 'nope' }, 3] }],
      }),
      'utf8',
    );
    const rooms = (await h.restart()).current.rooms;
    assert.deepEqual(ids(rooms), ['den', 'living_room', 'outside']);
    assert.deepEqual(rooms[0], { id: 'den', name: 'Den', icon: 'sofa', entities: [{ entity: 'light.den' }] });
    await h.close();
  });

  test('a room the file spells oddly comes back from a restart as it went in', async () => {
    // A name longer than Settings would give one, an icon that is not one of
    // the panel's, an entity id in capitals: all the file's business. If the
    // copy kept to compare against came back tidied, every restart would
    // read as the file having changed, and undo Settings' work on the room.
    const yaml = `
version: 1
rooms:
  - id: "Sun Room"
    name: The conservatory at the back of the house, past the kitchen
    icon: mdi:flower
    entities:
      - Light.Sun_Room
  - id: hall
    name: Hall
    entities: [light.hall]
`;
    const h = await house(yaml);
    h.config.saveRoom('hall', { name: 'Hallway', icon: 'rooms', entities: [{ entity: 'light.hall' }] });
    h.config.orderRooms(['hall', 'Sun Room']);
    const again = await h.restart();
    assert.deepEqual(again.current.rooms, h.config.current.rooms);
    assert.equal(again.current.rooms[1].icon, 'mdi:flower');
    assert.equal(again.current.rooms[0].name, 'Hallway');
    await h.close();
  });
});

describe('the file and Settings, both still in use', () => {
  const room = (id, name, entities = []) => ({ id, name, icon: 'rooms', entities: entities.map((entity) => ({ entity })) });

  test('with nothing kept, the rooms are the file\'s', () => {
    const file = [room('a', 'A'), room('b', 'B')];
    assert.deepEqual(mergeRooms(file, null), file);
  });

  test("where the file says what it said, Settings' word stands", () => {
    const file = [room('a', 'A'), room('b', 'B'), room('c', 'C')];
    const saved = { file, rooms: [room('c', 'C'), room('a', 'A changed', ['light.x']), room('new', 'New')] };
    // c first, a changed, b removed, one added.
    assert.deepEqual(mergeRooms(file, saved), saved.rooms);
  });

  test('a room edited in the file afterwards is the file\'s again, and only that room', () => {
    const then = [room('a', 'A'), room('b', 'B')];
    const saved = { file: then, rooms: [room('b', 'B here'), room('a', 'A here')] };
    const now = [room('a', 'A in the file', ['light.new']), room('b', 'B')];
    assert.deepEqual(mergeRooms(now, saved), [room('b', 'B here'), room('a', 'A in the file', ['light.new'])]);
  });

  test('a room removed here stays removed until the file says something new about it', () => {
    const then = [room('a', 'A'), room('b', 'B')];
    const saved = { file: then, rooms: [room('a', 'A')] };
    assert.deepEqual(ids(mergeRooms(then, saved)), ['a']);
    assert.deepEqual(ids(mergeRooms([room('a', 'A'), room('b', 'B', ['light.b'])], saved)), ['a', 'b']);
  });

  test('a room new in the file joins on the end', () => {
    const then = [room('a', 'A')];
    const saved = { file: then, rooms: [room('added', 'Added'), room('a', 'A')] };
    assert.deepEqual(ids(mergeRooms([room('fresh', 'Fresh'), room('a', 'A')], saved)), ['added', 'a', 'fresh']);
  });

  test('a room taken out of the file goes, unless Settings had made it its own', () => {
    const then = [room('a', 'A'), room('b', 'B')];
    assert.deepEqual(ids(mergeRooms([room('b', 'B')], { file: then, rooms: [room('a', 'A'), room('b', 'B')] })), ['b']);
    assert.deepEqual(
      mergeRooms([room('b', 'B')], { file: then, rooms: [room('a', 'A changed'), room('b', 'B')] }),
      [room('a', 'A changed'), room('b', 'B')],
    );
  });

  test('a room written into the file with the id of one added here replaces it', () => {
    const saved = { file: [room('a', 'A')], rooms: [room('a', 'A'), room('office', 'Office', ['light.desk'])] };
    const now = [room('a', 'A'), room('office', 'The office', ['light.ceiling'])];
    assert.deepEqual(mergeRooms(now, saved), now);
  });

  test('the store settles them the same way when the YAML is saved', async () => {
    const h = await house();
    h.config.saveRoom('living_room', { name: 'Lounge', icon: 'sofa', entities: [{ entity: 'light.living_room' }] });
    h.config.saveRoom(null, lamp);
    h.config.removeRoom('outside');

    // An edit elsewhere in the file changes nothing about the rooms.
    await h.rewrite(`${YAML}\nui:\n  title: Home\n`);
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'office']);
    assert.equal(h.config.current.rooms[0].name, 'Lounge');

    // An edit to the living room in the file is the later word about it.
    await h.rewrite(YAML.replace('name: Living Room', 'name: Front Room'));
    assert.equal(h.config.current.rooms[0].name, 'Front Room');
    assert.deepEqual(things(h.config.current.rooms[0]), ['light.living_room', 'cover.blinds']);
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'office']);

    // And the next change made in Settings is the word after that.
    h.config.saveRoom('living_room', { name: 'Lounge again', icon: 'sofa', entities: [] });
    await h.rewrite(`${YAML.replace('name: Living Room', 'name: Front Room')}\nui:\n  title: House\n`);
    assert.equal(h.config.current.rooms[0].name, 'Lounge again');
    await h.close();
  });
});

/* ── What a room may be given ─────────────────────────────────────────── */

function entityState(id, attributes = {}) {
  return { id, s: 'off', a: { friendly_name: id.split('.')[1].replace(/_/g, ' '), ...attributes }, lc: 0, lu: 0 };
}

/** A house, and what Home Assistant has in it, with the editor wired as the server wires it. */
async function editorFor(yaml = YAML) {
  const h = await house(yaml);
  const ha = new Map(
    [
      entityState('light.living_room'),
      entityState('light.desk', { friendly_name: 'Desk Lamp' }),
      entityState('light.porch'),
      entityState('switch.fan'),
      entityState('switch.router_led'),
      entityState('cover.blinds', { device_class: 'blind' }),
      entityState('cover.garage', { device_class: 'garage' }),
      entityState('cover.side_gate', { device_class: 'gate' }),
      entityState('lock.front_door'),
      entityState('lock.back_door'),
      entityState('lock.shed'),
      entityState('sensor.office_temperature'),
      entityState('person.sam'),
      entityState('update.core'),
      entityState('vacuum.robot'),
    ].map((state) => [state.id, state]),
  );
  const registry = {
    value: {
      areas: new Map([['light.desk', 'Office'], ['sensor.office_temperature', 'Office']]),
      hidden: new Set(['switch.router_led']),
    },
  };
  const editor = new RoomEditor({
    rooms: () => h.config.current.rooms,
    fileEntities: () => h.config.fileEntities,
    states: () => ha.values(),
    state: (entity) => ha.get(entity) ?? null,
    registry: async () => registry.value,
    save: (room, edit) => h.config.saveRoom(room, edit),
    remove: (room) => h.config.removeRoom(room),
    order: (rooms) => h.config.orderRooms(rooms),
    reset: () => h.config.resetRooms(),
  });
  return { ...h, ha, registry, editor };
}

const save = (room, name, entities) => ({
  op: 'save',
  room,
  edit: { name, icon: 'office', entities: entities.map((entity) => (typeof entity === 'string' ? { entity } : entity)) },
});

describe('what Settings may put in a room', () => {
  test('the list is what Home Assistant has that a room could hold, by name and area', async () => {
    const h = await editorFor();
    const { entities } = await h.editor.handle({ op: 'entities' });
    const listed = new Map(entities.map((choice) => [choice.entity, choice]));

    // Names and areas, and nothing else about anything.
    assert.deepEqual(listed.get('light.desk'), { entity: 'light.desk', name: 'Desk Lamp', area: 'Office' });
    assert.deepEqual(listed.get('light.porch'), { entity: 'light.porch', name: 'porch', area: null });
    // In name order, so the same list is the same list.
    assert.deepEqual(entities.map((choice) => choice.name), [...entities.map((choice) => choice.name)].sort((a, b) => a.localeCompare(b)));

    // Not a room's kind of thing, or one Home Assistant's own dashboards hide.
    for (const absent of ['person.sam', 'update.core', 'vacuum.robot', 'switch.router_led']) {
      assert.equal(listed.has(absent), false, absent);
    }
    // A blind is a room's. A garage door and a gate are the front door by another name.
    assert.equal(listed.has('cover.blinds'), true);
    assert.equal(listed.has('cover.garage'), false);
    assert.equal(listed.has('cover.side_gate'), false);
    // A lock is offered only when dashboard.yaml already names it, anywhere.
    assert.equal(listed.has('lock.front_door'), true);
    assert.equal(listed.has('lock.back_door'), true);
    assert.equal(listed.has('lock.shed'), false);
    await h.close();
  });

  test('without the registries the list is still there, with no areas and nothing hidden', async () => {
    const h = await editorFor();
    h.registry.value = null;
    const { entities } = await h.editor.handle({ op: 'entities' });
    assert.equal(entities.every((choice) => choice.area === null), true);
    assert.equal(entities.some((choice) => choice.entity === 'switch.router_led'), true);
    await h.close();
  });

  test('everything on the list can be saved into a room', async () => {
    const h = await editorFor();
    const { entities } = await h.editor.handle({ op: 'entities' });
    const result = await h.editor.handle(save(null, 'Everything', entities.map((choice) => choice.entity)));
    assert.deepEqual(result, { op: 'save', room: 'everything' });
    assert.deepEqual(things(h.config.current.rooms.at(-1)), entities.map((choice) => choice.entity));
    await h.close();
  });

  test('a panel cannot put a lock, a garage door or a gate on the dashboard', async () => {
    const h = await editorFor();
    for (const door of ['lock.shed', 'cover.garage', 'cover.side_gate']) {
      await assert.rejects(h.editor.handle(save('living_room', 'Living Room', ['light.living_room', door])), /dashboard\.yaml/, door);
      await assert.rejects(h.editor.handle(save(null, 'Way in', [door])), /dashboard\.yaml/, door);
    }
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'outside']);
    assert.equal(existsSync(h.saved), false);
    await h.close();
  });

  test('nor anything it names that the backend does not itself hold from Home Assistant', async () => {
    const h = await editorFor();
    await assert.rejects(h.editor.handle(save(null, 'Office', ['light.made_up'])), /Home Assistant does not have/);
    await assert.rejects(h.editor.handle(save(null, 'Office', ['person.sam'])), /not something a room can hold/);
    await assert.rejects(h.editor.handle(save(null, 'Office', ['shell_command.reboot'])), /Home Assistant does not have/);
    assert.equal(existsSync(h.saved), false);
    await h.close();
  });

  test('what the file names is already on the dashboard, and moves between rooms like anything else', async () => {
    const h = await editorFor();
    // lock.back_door is a favourite in the file; lock.front_door is in Outside.
    await h.editor.handle(save('living_room', 'Living Room', ['light.living_room', 'lock.back_door', 'lock.front_door']));
    assert.deepEqual(things(h.config.current.rooms[0]), ['light.living_room', 'lock.back_door', 'lock.front_door']);
    await h.close();
  });

  test('what is in a room already stays in it through a save, whatever it is', async () => {
    const yaml = `
version: 1
rooms:
  - id: garage
    name: Garage
    entities: [cover.garage, vacuum.robot, sensor.gone_from_home_assistant]
`;
    const h = await editorFor(yaml);
    await h.editor.handle(save('garage', 'The garage', ['cover.garage', 'vacuum.robot', 'sensor.gone_from_home_assistant', 'light.desk']));
    assert.equal(h.config.current.rooms[0].name, 'The garage');
    assert.equal(h.config.current.rooms[0].entities.length, 4);
    await h.close();
  });

  test('a lock taken out of dashboard.yaml is off the dashboard, whatever room Settings had put it in', async () => {
    const h = await editorFor();
    await h.editor.handle(save('living_room', 'Living Room', ['light.living_room', 'lock.back_door']));
    assert.equal(h.config.current.rooms[0].entities.some((ref) => ref.entity === 'lock.back_door'), true);

    await h.rewrite(YAML.replace('    - lock.back_door\n', '    - light.porch\n'));
    assert.deepEqual(things(h.config.current.rooms[0]), ['light.living_room']);
    // And it cannot be put back from a panel.
    await assert.rejects(h.editor.handle(save('living_room', 'Living Room', ['light.living_room', 'lock.back_door'])), /dashboard\.yaml/);
    await h.close();
  });

  test('which covers are doors is what Home Assistant says, not what the id looks like', () => {
    assert.equal(fileOnly('lock.anything', null), true);
    assert.equal(fileOnly('cover.garage_blind', entityState('cover.garage_blind', { device_class: 'blind' })), false);
    assert.equal(fileOnly('cover.thing', entityState('cover.thing', { device_class: 'door' })), true);
    assert.equal(fileOnly('cover.thing', entityState('cover.thing')), false);
    assert.equal(fileOnly('light.door', entityState('light.door', { device_class: 'door' })), false);
  });

  test('a room has a name, a sane number of things, and each of them once', async () => {
    const h = await editorFor();
    await assert.rejects(h.editor.handle(save(null, '   ', ['light.desk'])), /name/);
    await assert.rejects(h.editor.handle(save(null, 'Twice', ['light.desk', 'light.desk'])), /not something a room can hold/);
    await assert.rejects(h.editor.handle(save(null, 'Odd', ['not an entity'])), /not something a room can hold/);
    const many = Array.from({ length: 65 }, (_, n) => `light.l${n}`);
    await assert.rejects(h.editor.handle(save(null, 'Many', many)), /up to 64 things/);

    // A name is one line of ordinary length; an icon the panel may not have is the plain one.
    const result = await h.editor.handle({
      op: 'save',
      room: null,
      edit: { name: `  Sun\n room ${'x'.repeat(80)}`, icon: '../../etc', entities: [{ entity: 'light.desk', name: '  Desk\t lamp ' }] },
    });
    const room = h.config.current.rooms.find((candidate) => candidate.id === result.room);
    assert.equal(room.name.length, 40);
    assert.equal(room.name.startsWith('Sun room x'), true);
    assert.equal(room.icon, 'rooms');
    assert.deepEqual(room.entities, [{ entity: 'light.desk', name: 'Desk lamp' }]);
    await h.close();
  });

  test('the other requests do what they say, and a request that is not one is refused', async () => {
    const h = await editorFor();
    await h.editor.handle(save(null, 'Office', ['light.desk']));
    assert.deepEqual(await h.editor.handle({ op: 'order', rooms: ['office', 'outside'] }), { op: 'order' });
    assert.deepEqual(ids(h.config.current.rooms), ['office', 'outside', 'living_room']);
    assert.deepEqual(await h.editor.handle({ op: 'remove', room: 'outside' }), { op: 'remove', room: 'outside' });
    await assert.rejects(h.editor.handle({ op: 'remove', room: 'outside' }), /no longer there/);
    await assert.rejects(h.editor.handle(save('outside', 'Outside', [])), /no longer there/);
    assert.deepEqual(await h.editor.handle({ op: 'reset' }), { op: 'reset' });
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'outside']);

    for (const bad of [
      undefined,
      null,
      'save',
      {},
      { op: 'paint' },
      { op: 'save' },
      { op: 'save', room: 7, edit: lamp },
      { op: 'save', room: null },
      { op: 'save', room: null, edit: { name: 'x' } },
      { op: 'remove' },
      { op: 'remove', room: '' },
      { op: 'order', rooms: 'office' },
      { op: 'order', rooms: [1] },
    ]) {
      await assert.rejects(h.editor.handle(bad), /Invalid request/, JSON.stringify(bad));
    }
    assert.deepEqual(ids(h.config.current.rooms), ['living_room', 'outside']);
    await h.close();
  });
});

describe("reading Home Assistant's registries", () => {
  const lists = {
    'config/area_registry/list': [{ area_id: 'office', name: 'Office' }, { area_id: 'hall', name: 'Hall' }],
    'config/device_registry/list': [{ id: 'd1', area_id: 'office' }, { id: 'd2', area_id: null }],
    'config/entity_registry/list': [
      { entity_id: 'light.desk', device_id: 'd1', area_id: null },
      // Its own area wins over its device's.
      { entity_id: 'light.hall', device_id: 'd1', area_id: 'hall' },
      { entity_id: 'light.nowhere', device_id: 'd2', area_id: null },
      { entity_id: 'switch.led', device_id: 'd1', entity_category: 'config' },
      { entity_id: 'sensor.rssi', device_id: 'd1', entity_category: 'diagnostic' },
      { entity_id: 'light.spare', hidden_by: 'user' },
      { entity_id: 'light.off', disabled_by: 'integration' },
      { entity_id: 'light.gone_area', area_id: 'attic' },
      null,
      { nothing: true },
    ],
  };

  test('each entity is where it or its device is, and the ones not for a dashboard are marked', async () => {
    const registry = await readEntityRegistry(async (type) => lists[type]);
    assert.deepEqual([...registry.areas].sort(), [
      ['light.desk', 'Office'],
      ['light.hall', 'Hall'],
      ['sensor.rssi', 'Office'],
      ['switch.led', 'Office'],
    ]);
    assert.deepEqual([...registry.hidden].sort(), ['light.off', 'light.spare', 'sensor.rssi', 'switch.led']);
  });

  test('a Home Assistant that will not say is no registry, not an error', async () => {
    assert.equal(await readEntityRegistry(async () => { throw new Error('Unauthorized'); }), null);
    // An answer that is not lists is three empty ones.
    const odd = await readEntityRegistry(async () => 'no');
    assert.equal(odd.areas.size + odd.hidden.size, 0);
  });

  test('one reading serves everyone for a while, and a failed one is asked again', async () => {
    let asked = 0;
    let fail = false;
    let clock = 0;
    const read = cachedEntityRegistry(async (type) => {
      asked += 1;
      if (fail) throw new Error('not connected');
      return lists[type];
    }, { ttlMs: 1000, now: () => clock });

    const [a, b] = await Promise.all([read(), read()]);
    assert.equal(a, b);
    assert.equal(asked, 3);
    clock = 999;
    await read();
    assert.equal(asked, 3);
    clock = 1000;
    fail = true;
    assert.equal(await read(), null);
    fail = false;
    assert.notEqual(await read(), null);
  });
});

/* ── Through the hub ──────────────────────────────────────────────────── */

describe('the hub passes room edits through', async () => {
  const requests = [];
  const deps = {
    auth: { check: () => true },
    config: { current: { rooms: [] }, onChange: () => {} },
    getStates: () => ({}),
    getHealth: () => ({}),
    getPlayers: () => ({ players: [], queues: [] }),
    getPrefs: () => ({}),
    getKeyLights: () => [],
    getTvs: () => [],
    getRoomos: () => [],
    getAppleTvs: () => [],
    getSources: () => [],
    onRoomEdit: async (request) => {
      requests.push(request);
      if (request?.op === 'entities') return { op: 'entities', entities: [] };
      throw new Error('Locks, doors and gates are added in dashboard.yaml, not here');
    },
  };
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const hub = new Hub(server, deps);
  after(() => {
    hub.close();
    server.close();
  });

  test('an answer comes back to the panel that asked, and a refusal as an error', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const next = async (pred) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const found = messages.find(pred);
        if (found) return found;
        await delay(10);
      }
      return null;
    };

    ws.send(JSON.stringify({ t: 'room-edit', id: 5, request: { op: 'entities' } }));
    assert.deepEqual(await next((m) => m.t === 'room-edit'), {
      t: 'room-edit',
      ref: 5,
      result: { op: 'entities', entities: [] },
    });

    const lock = save(null, 'Porch', ['lock.front_door']);
    ws.send(JSON.stringify({ t: 'room-edit', id: 6, request: lock }));
    const refused = await next((m) => m.t === 'error' && m.ref === 6);
    assert.equal(refused.code, 'room_edit_failed');
    assert.match(refused.message, /dashboard\.yaml/);

    // Whatever arrives as the request is handed on as it came, to be checked
    // where the rules are.
    ws.send(JSON.stringify({ t: 'room-edit', id: 7 }));
    assert.ok(await next((m) => m.t === 'error' && m.ref === 7));
    assert.deepEqual(requests, [{ op: 'entities' }, lock, undefined]);
    ws.close();
  });
});

/* ── The whole backend ────────────────────────────────────────────────── */

describe('a room saved from a panel, end to end', () => {
  const HA_PORT = 18143;
  const PANEL_PORT = 18119;
  const TOKEN = 'test-token-do-not-use-in-production';
  const SERVER = fileURLToPath(new URL('../dist/server.js', import.meta.url));

  let ha;
  let backend;
  let dir;
  let ws;
  const messages = [];
  let sent = 100;

  const waitFor = async (check, what, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) return value;
      await delay(25);
    }
    assert.fail(`Timed out waiting for: ${what}`);
  };

  /** Send a message and wait for the one that answers it, by `ref`. */
  const ask = async (message) => {
    sent += 1;
    const id = sent;
    ws.send(JSON.stringify({ ...message, id }));
    return waitFor(() => messages.find((m) => m.ref === id), `an answer to ${message.t}`);
  };

  before(async () => {
    ha = new MockHomeAssistant(HA_PORT);
    ha.seed('light.living_room', 'on', { friendly_name: 'Living Room' });
    ha.seed('light.desk', 'off', { friendly_name: 'Desk Lamp' });
    ha.seed('lock.front_door', 'locked', { friendly_name: 'Front Door' });
    ha.registries = {
      areas: [{ area_id: 'office', name: 'Office' }],
      devices: [{ id: 'd1', area_id: 'office' }],
      entities: [{ entity_id: 'light.desk', device_id: 'd1' }],
    };
    await ha.start();

    dir = await mkdtemp(join(tmpdir(), 'navigator-rooms-e2e-'));
    await writeFile(
      join(dir, 'dashboard.yaml'),
      'version: 1\nrooms:\n  - id: living_room\n    name: Living Room\n    entities: [light.living_room]\n',
      'utf8',
    );
    backend = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: String(PANEL_PORT),
        HOST: '127.0.0.1',
        PANEL_TOKEN: TOKEN,
        CONFIG_PATH: join(dir, 'dashboard.yaml'),
        HA_URL: `http://127.0.0.1:${HA_PORT}`,
        HA_TOKEN: 'mock-ha-token',
        IMMICH_URL: '',
        IMMICH_API_KEY: '',
        SONOS_HOST: '',
        LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    backend.stdout.on('data', (d) => process.stderr.write(`[backend] ${d}`));
    backend.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${PANEL_PORT}/api/health`)).ok;
      } catch {
        return false;
      }
    }, 'the backend to listen', 10_000);

    ws = new WebSocket(`ws://127.0.0.1:${PANEL_PORT}/ws?t=${TOKEN}`);
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    // The living room light arrives in `hello` or just after it, depending
    // on whether Home Assistant had answered by the time the panel connected.
    await waitFor(() => seen().includes('light.living_room'), 'the first states');
  });

  /** Every entity this panel has been sent the state of, and not had taken away. */
  const seen = () => {
    const states = new Set();
    for (const m of messages) {
      if (m.t === 'hello') for (const id in m.states) states.add(id);
      if (m.t === 'patch') {
        for (const id in m.patch.add ?? {}) states.add(id);
        for (const id of m.patch.del ?? []) states.delete(id);
      }
    }
    return [...states];
  };

  after(async () => {
    ws?.close();
    if (backend && backend.exitCode === null) {
      backend.kill('SIGTERM');
      await new Promise((resolve) => {
        backend.once('exit', resolve);
        setTimeout(() => {
          backend.kill('SIGKILL');
          resolve();
        }, 3000);
      });
    }
    await ha?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test('before, the lamp is nothing a panel can see or switch', async () => {
    assert.deepEqual(seen(), ['light.living_room']);
    const refused = await ask({ t: 'call', domain: 'light', service: 'turn_on', entity: 'light.desk' });
    assert.equal(refused.t, 'error');
    assert.equal(ha.serviceCalls.length, 0);
  });

  test('the list offers the lamp, in its area, and not the lock', async () => {
    const answer = await ask({ t: 'room-edit', request: { op: 'entities' } });
    assert.deepEqual(answer.result.entities, [
      { entity: 'light.desk', name: 'Desk Lamp', area: 'Office' },
      { entity: 'light.living_room', name: 'Living Room', area: null },
    ]);
  });

  test('saved into a room, it reaches every panel with its state, and can be switched', async () => {
    const from = messages.length;
    const answer = await ask({ t: 'room-edit', request: save(null, 'Office', ['light.desk']) });
    assert.deepEqual(answer.result, { op: 'save', room: 'office' });

    const config = messages.slice(from).find((m) => m.t === 'config');
    assert.deepEqual(config.config.rooms.at(-1), {
      id: 'office',
      name: 'Office',
      icon: 'office',
      entities: [{ entity: 'light.desk' }],
    });
    assert.equal(config.config.roomsEdited, true);
    const patch = messages.slice(from).find((m) => m.t === 'patch');
    assert.equal(patch.patch.add['light.desk'].s, 'off');

    // A call that is let through is answered by the light, not by a message.
    ws.send(JSON.stringify({ t: 'call', id: 1, domain: 'light', service: 'turn_on', entity: 'light.desk' }));
    await waitFor(() => ha.serviceCalls.length === 1, 'the service call');
    assert.equal(ha.serviceCalls[0].target.entity_id, 'light.desk');
  });

  test('the lock stays out of reach', async () => {
    const answer = await ask({ t: 'room-edit', request: save('office', 'Office', ['light.desk', 'lock.front_door']) });
    assert.equal(answer.t, 'error');
    assert.match(answer.message, /dashboard\.yaml/);
    const refused = await ask({ t: 'call', domain: 'lock', service: 'unlock', entity: 'lock.front_door' });
    assert.equal(refused.t, 'error');
    assert.equal(ha.serviceCalls.length, 1);
  });

  test('taken out of the room again, the lamp is out of reach again', async () => {
    const from = messages.length;
    await ask({ t: 'room-edit', request: { op: 'remove', room: 'office' } });
    const patch = messages.slice(from).find((m) => m.t === 'patch');
    assert.deepEqual(patch.patch.del, ['light.desk']);
    const refused = await ask({ t: 'call', domain: 'light', service: 'turn_on', entity: 'light.desk' });
    assert.equal(refused.t, 'error');
    assert.equal(ha.serviceCalls.length, 1);
    assert.equal(existsSync(join(dir, 'rooms.json')), false);
  });
});
