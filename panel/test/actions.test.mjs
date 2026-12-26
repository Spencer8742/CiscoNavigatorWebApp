import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The catalog of actions a key added in the layout editor can carry.
 *
 * The panel lists it and the backend runs from it, so what matters is that
 * it offers exactly what the config allows: every input a television LISTS,
 * none it does not; entities the dashboard already references, never
 * others; and nothing that is only ever written by hand (an SSH command, a
 * webhook) except as the written key itself.
 */

const bundle = await build({
  entryPoints: [new URL('../../shared/actions.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { actionCatalog, buttonOf, displayActionId, findDerivedAction, tvActionId } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

function button(id, name, actions, extra = {}) {
  return { type: 'button', id, name, icon: 'grid', tone: 'default', wide: false, actions, ...extra };
}

const CONFIG = {
  rooms: [
    {
      id: 'office',
      name: 'Office',
      icon: 'office',
      entities: [{ entity: 'light.desk_lamp', name: 'Desk lamp' }, { entity: 'light.ceiling' }, { entity: 'sensor.temperature' }, { entity: 'lock.front_door' }],
    },
  ],
  home: { favorites: [{ entity: 'switch.kettle' }], scenes: [{ entity: 'scene.movie_night' }], status: [], alerts: [] },
  media: { players: [{ entity: 'media_player.kitchen' }] },
  controls: {
    tvs: [
      {
        id: 'office_lg',
        name: 'Office LG',
        host: '192.0.2.1',
        inputs: [{ source: 'HDMI_2', name: 'Laptop' }, { source: 'HDMI_3' }],
      },
    ],
    displays: [
      { id: 'flip', name: 'Flip', host: '192.0.2.2', displayId: 0, inputs: [{ source: 'HDMI1', name: 'Room PC' }], enabled: true, volume: true, mute: false },
      { id: 'stored', name: 'Stored', host: '192.0.2.3', displayId: 0, inputs: [], enabled: false, volume: true, mute: true },
    ],
    roomos: [
      { id: 'desk_pro', name: 'Desk Pro', host: '192.0.2.4', username: 'u', inputs: [{ connector: 4, name: 'USB-C' }], enabled: true },
      { id: 'away', name: 'Away', host: '192.0.2.5', username: 'u', inputs: [], enabled: false },
    ],
    keylights: [{ id: 'key_left', name: 'Left', host: '192.0.2.6' }, { id: 'key_right', name: 'Right', host: '192.0.2.7' }],
    appleTvs: [{ id: 'den', name: 'Den', host: '192.0.2.8', shortcuts: [] }],
    ssh: [{ id: 'mac', host: '192.0.2.9', username: 'u', name: 'Mac' }],
    pages: [
      {
        id: 'desk',
        name: 'Desk',
        icon: 'grid',
        columns: 0,
        size: 'md',
        items: [
          button('desk.input', 'LG Input', [{ kind: 'tv', tv: 'office_lg', op: 'next' }]),
          button('desk.sleep', 'Sleep Mac', [{ kind: 'ssh', host: 'mac', run: 'pmset sleepnow' }], { tone: 'danger' }),
          button('desk.bedtime', 'Bedtime', [{ kind: 'entity', entity: 'script.bedtime', service: 'turn_on' }]),
          {
            type: 'device',
            id: 'desk.tile',
            name: 'Desk Pro',
            entities: {},
            keys: [button('desk.blinds', 'Blinds', [{ kind: 'webhook', id: 'blinds' }])],
          },
        ],
      },
    ],
  },
};

function options(cfg = CONFIG, opts) {
  return actionCatalog(cfg, opts).flatMap((g) => g.options);
}

function option(id, cfg, opts) {
  return options(cfg, opts).find((o) => o.id === id);
}

test('every input a television lists is a key of its own', () => {
  const laptop = option('@tv:office_lg:input:HDMI_2');
  assert.equal(laptop.name, 'Laptop', 'named the way the room names it');
  assert.equal(laptop.icon, 'input');
  assert.deepEqual(laptop.actions, [{ kind: 'tv', tv: 'office_lg', op: 'input', input: 'HDMI_2' }]);

  // An input with no name is called by its socket.
  assert.equal(option('@tv:office_lg:input:HDMI_3').name, 'HDMI_3');

  // And the stepping key is still offered beside them.
  assert.deepEqual(option('@tv:office_lg:next').actions, [{ kind: 'tv', tv: 'office_lg', op: 'next' }]);
  assert.deepEqual(option('@tv:office_lg:toggle').actions, [{ kind: 'tv', tv: 'office_lg', op: 'toggle' }]);
});

test('the input keys in a screen card press actions the backend will find', () => {
  // A card names an input by the id these build; the backend runs only what
  // the catalog derives under the same id. They have to be the same string.
  assert.deepEqual(findDerivedAction(CONFIG, displayActionId('flip', 'input:HDMI1')).actions, [
    { kind: 'display', display: 'flip', op: 'input', input: 'HDMI1' },
  ]);
  assert.deepEqual(findDerivedAction(CONFIG, tvActionId('office_lg', 'input:HDMI_3')).actions, [
    { kind: 'tv', tv: 'office_lg', op: 'input', input: 'HDMI_3' },
  ]);
  // An input the config does not list is not one a card can ask for,
  // nor is anything on a display that is switched off.
  assert.equal(findDerivedAction(CONFIG, displayActionId('flip', 'input:HDMI2')), null);
  assert.equal(findDerivedAction(CONFIG, displayActionId('stored', 'on')), null);
});

test('the backend finds a derived action by its id, and nothing else', () => {
  assert.deepEqual(findDerivedAction(CONFIG, '@tv:office_lg:input:HDMI_2').actions, [
    { kind: 'tv', tv: 'office_lg', op: 'input', input: 'HDMI_2' },
  ]);
  for (const id of [
    '@tv:office_lg:input:HDMI_9',
    '@tv:office_lg:input:',
    '@tv:nowhere:on',
    '@ssh:mac:pmset sleepnow',
    '@webhook:blinds',
    '@xcommand:desk_pro:SystemUnit FactoryReset',
    '@ha:lock.front_door',
    '@ha:light.not_on_the_dashboard',
    // A written key is found where written keys are found, not here.
    'desk.sleep',
    '',
  ]) {
    assert.equal(findDerivedAction(CONFIG, id), null, id);
  }
});

test('a device switched off in Settings offers nothing', () => {
  const groups = actionCatalog(CONFIG).map((g) => g.id);
  assert.ok(groups.includes('display:flip'));
  assert.ok(!groups.includes('display:stored'));
  assert.ok(groups.includes('roomos:desk_pro'));
  assert.ok(!groups.includes('roomos:away'));
  assert.equal(findDerivedAction(CONFIG, '@roomos:away:next'), null);
});

test('a display that ignores mute offers no mute key; its inputs switch directly', () => {
  assert.equal(option('@display:flip:mute'), undefined);
  assert.deepEqual(option('@display:flip:input:HDMI1').actions, [
    { kind: 'display', display: 'flip', op: 'input', input: 'HDMI1' },
  ]);
  assert.equal(option('@display:flip:input:HDMI1').name, 'Room PC');
});

test('a Cisco device presents its listed connectors, and wakes with a fixed xCommand', () => {
  assert.deepEqual(option('@roomos:desk_pro:input:4').actions, [
    { kind: 'roomos', device: 'desk_pro', op: 'input', connector: 4 },
  ]);
  assert.equal(option('@roomos:desk_pro:input:2'), undefined, 'a connector the config does not list');
  assert.deepEqual(option('@roomos:desk_pro:wake').actions, [
    { kind: 'xcommand', device: 'desk_pro', command: ['Standby', 'Deactivate'], params: {} },
  ]);
});

test('key lights: each one, and all of them together when there is more than one', () => {
  assert.deepEqual(option('@keylight:all:toggle').actions, [{ kind: 'keylight', light: 'all', op: 'toggle' }]);
  assert.deepEqual(option('@keylight:key_left:off').actions, [{ kind: 'keylight', light: 'key_left', op: 'off' }]);

  const one = { ...CONFIG, controls: { ...CONFIG.controls, keylights: [CONFIG.controls.keylights[0]] } };
  assert.equal(option('@keylight:all:toggle', one), undefined);
});

test("Apple TV keys are the remote's own commands", () => {
  assert.deepEqual(option('@appletv:den:play_pause').actions, [{ kind: 'appletv', device: 'den', op: 'play_pause' }]);
  assert.equal(option('@appletv:den:power_on').name, 'Den On', 'power says which Apple TV');
});

test('Home Assistant: only entities the dashboard references, only with one obvious verb', () => {
  assert.deepEqual(option('@ha:scene.movie_night').actions, [
    { kind: 'entity', entity: 'scene.movie_night', service: 'turn_on' },
  ]);
  assert.deepEqual(option('@ha:light.desk_lamp').actions, [
    { kind: 'entity', entity: 'light.desk_lamp', service: 'toggle' },
  ]);
  assert.deepEqual(option('@ha:switch.kettle').actions, [{ kind: 'entity', entity: 'switch.kettle', service: 'toggle' }]);
  // Referenced only by a written key, which is what put it on the allow-list.
  assert.ok(option('@ha:script.bedtime'));

  // Referenced, but with no single obvious verb, or none that belongs on a key.
  assert.equal(option('@ha:lock.front_door'), undefined);
  assert.equal(option('@ha:sensor.temperature'), undefined);
  assert.equal(option('@ha:media_player.kitchen'), undefined);
});

test("an entity is named by the config, then by Home Assistant, then by its id", () => {
  const names = { 'light.desk_lamp': 'HA Desk Lamp', 'light.ceiling': 'Ceiling Light' };
  const opts = { entityName: (id) => names[id] };
  assert.equal(option('@ha:light.desk_lamp', CONFIG, opts).name, 'Desk lamp');
  assert.equal(option('@ha:light.ceiling', CONFIG, opts).name, 'Ceiling Light');
  assert.equal(option('@ha:scene.movie_night', CONFIG, opts).name, 'Movie night');
});

test('every written key is offered as itself, under its page — including a device tile\'s', () => {
  const group = actionCatalog(CONFIG).find((g) => g.id === 'page:desk');
  assert.equal(group.name, 'Keys on Desk');
  assert.deepEqual(
    group.options.map((o) => o.id),
    ['desk.input', 'desk.sleep', 'desk.bedtime', 'desk.blinds'],
  );
  const sleep = group.options.find((o) => o.id === 'desk.sleep');
  assert.equal(sleep.tone, 'danger', 'a copy keeps its colour');
  assert.equal(sleep.detail, 'Command on mac', 'says what it does, not the command line');
});

test('an added key is drawn as the key its action describes', () => {
  const laptop = option('@tv:office_lg:input:HDMI_2');
  assert.deepEqual(buttonOf(laptop, 'Work laptop', 'desktop'), {
    type: 'button',
    id: '@tv:office_lg:input:HDMI_2',
    name: 'Work laptop',
    icon: 'desktop',
    tone: 'default',
    wide: false,
    actions: [{ kind: 'tv', tv: 'office_lg', op: 'input', input: 'HDMI_2' }],
  });
});

test('every id is unique, so one press can only ever mean one thing', () => {
  const ids = options().map((o) => o.id);
  assert.equal(new Set(ids).size, ids.length);
});
