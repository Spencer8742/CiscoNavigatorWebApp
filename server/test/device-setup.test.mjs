import { test, describe, after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { AppleTvBridge, ConfigStore, DeviceSetup, Hub, cleanMac, cleanName, validHost } from '../dist/testkit.js';

/**
 * Devices added from Settings instead of written in dashboard.yaml.
 *
 * What has to hold: the YAML is never written to and always wins; a device
 * added here behaves exactly as one from the file (same list, same change
 * notification); and a panel can only add an address the BACKEND found
 * answering as that kind of device — it never gets to name one to connect
 * to, nor to say anything else about it.
 *
 *   node --test server/test/device-setup.test.mjs
 */

const LISTS = { appleTv: 'appleTvs', keylight: 'keylights', tv: 'tvs', display: 'displays' };

const YAML = `
version: 1
controls:
  appleTvs:
    - { id: office, name: Office, host: 192.0.2.10 }
`;

async function house(yaml = YAML) {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-added-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, yaml, 'utf8');
  const config = new ConfigStore(path);
  assert.equal(await config.load(), true);
  const changes = [];
  config.onChange((cfg) => changes.push(cfg.controls.appleTvs.map((tv) => tv.id)));

  // What the bridge would find: three Apple TVs on the network, one of them
  // the Office that dashboard.yaml already lists.
  const network = [
    { address: '192.0.2.10', name: 'Office', model: 'Apple TV 4K (gen 3)' },
    { address: '192.0.2.20', name: 'Apple TV', model: 'Apple TV 4K (gen 2)' },
    { address: '192.0.2.30', name: 'Bedroom', model: null },
  ];
  const searches = [];
  let clock = 1_000_000;
  // What each other kind's search would find. Tests fill these in.
  const others = { keylight: [], tv: [], display: [] };
  const finder = (kind) => async (host) => {
    if (kind === 'display' && !host) return { found: [], error: 'A Samsung display does not announce itself.' };
    return { found: host ? others[kind].filter((d) => d.address === host) : others[kind], error: null };
  };
  const pairing = { asked: [], answer: async () => null };
  const setup = new DeviceSetup({
    find: {
      appleTv: async (host) => {
        searches.push(host ?? null);
        return { found: host ? network.filter((tv) => tv.address === host) : network, error: null };
      },
      keylight: finder('keylight'),
      tv: finder('tv'),
      display: finder('display'),
    },
    devices: (kind) => config.current.controls[LISTS[kind]],
    add: (kind, name, host, extra) => config.addDevice(kind, name, host, extra),
    rename: (kind, id, name) => config.renameDevice(kind, id, name),
    remove: (kind, id) => config.removeDevice(kind, id),
    learn: (kind, id, extra) => config.learnDevice(kind, id, extra),
    setTvMac: (id, mac) => config.setTvMac(id, mac),
    pairTv: (id) => {
      pairing.asked.push(id);
      return pairing.answer(id);
    },
    now: () => clock,
    pairAnswerMs: 40,
  });
  return {
    dir,
    path,
    config,
    setup,
    // Most of these tests are about Apple TVs; the kind is the same in each.
    ask: (request) => setup.handle({ kind: 'appleTv', ...request }),
    others,
    pairing,
    controls: () => config.current.controls,
    changes,
    searches,
    wait: (ms) => { clock += ms; },
    appleTvs: () => config.current.controls.appleTvs,
    stored: async () => JSON.parse(await readFile(join(dir, 'added-devices.json'), 'utf8')),
    close: async () => {
      config.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('adding an Apple TV from Settings', () => {
  test('a search says what is there, and which of them are already here', async () => {
    const h = await house();
    try {
      const result = await h.ask({ op: 'find' });
      assert.deepEqual(result, {
        op: 'find',
        found: [
          { address: '192.0.2.10', name: 'Office', model: 'Apple TV 4K (gen 3)', configured: 'Office' },
          { address: '192.0.2.20', name: 'Apple TV', model: 'Apple TV 4K (gen 2)', configured: null },
          { address: '192.0.2.30', name: 'Bedroom', model: null, configured: null },
        ],
      });
      assert.deepEqual(h.searches, [null], 'the whole network, not an address');
    } finally {
      await h.close();
    }
  });

  test('one that was found is added, on the end, exactly as dashboard.yaml would list it', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      const result = await h.ask({ op: 'add', address: '192.0.2.20', name: '  Living   Room ' });
      assert.deepEqual(result, { op: 'add', device: 'living_room' });
      assert.deepEqual(h.appleTvs(), [
        { id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] },
        { id: 'living_room', name: 'Living Room', host: '192.0.2.20', shortcuts: [], added: true },
      ]);
      assert.deepEqual(h.changes, [['office', 'living_room']], 'listeners heard, as after an edit to the file');

      assert.deepEqual(await h.stored(), {
        version: 1,
        appleTvs: [{ id: 'living_room', name: 'Living Room', host: '192.0.2.20' }],
        keylights: [],
        tvs: [],
        displays: [],
      });
      assert.equal(await readFile(h.path, 'utf8'), YAML, 'dashboard.yaml is not written to');

      // And it is still there after a restart.
      const again = new ConfigStore(h.path);
      try {
        assert.equal(await again.load(), true);
        assert.deepEqual(again.current.controls.appleTvs.map((tv) => tv.id), ['office', 'living_room']);
      } finally {
        again.close();
      }
    } finally {
      await h.close();
    }
  });

  test('only an address a search returned can be added', async () => {
    const h = await house();
    try {
      // Nothing has been searched for: the panel is naming an address itself.
      await assert.rejects(h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' }), /Search/);
      await h.ask({ op: 'find' });
      // An address the search did not return is still not one.
      await assert.rejects(h.ask({ op: 'add', address: '192.0.2.99', name: 'Elsewhere' }), /Search/);
      // And what a search returned goes stale.
      h.wait(16 * 60_000);
      await assert.rejects(h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' }), /Search/);
      assert.equal(h.appleTvs().length, 1);
      assert.deepEqual(h.changes, []);

      await h.ask({ op: 'find' });
      await h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      assert.equal(h.appleTvs().length, 2);
    } finally {
      await h.close();
    }
  });

  test('an address that was typed is looked at by the backend first', async () => {
    const h = await house();
    try {
      const result = await h.ask({ op: 'find', host: ' 192.0.2.30 ' });
      assert.deepEqual(result.found.map((tv) => tv.address), ['192.0.2.30']);
      assert.deepEqual(h.searches, ['192.0.2.30']);
      await h.ask({ op: 'add', address: '192.0.2.30', name: 'Bedroom' });
      assert.deepEqual(h.appleTvs().map((tv) => tv.id), ['office', 'bedroom']);

      // Nothing answered there, so there is nothing to add there.
      assert.deepEqual((await h.ask({ op: 'find', host: '192.0.2.77' })).found, []);
      await assert.rejects(h.ask({ op: 'add', address: '192.0.2.77', name: 'Nothing' }), /Search/);

      // And only a bare address is ever passed on to be looked at.
      for (const host of ['http://192.0.2.30', '192.0.2.30/24', '192.0.2.30:7000', 'a b', '--help', '-x', 'a..b', '']) {
        if (host === '') continue; // no address is a search of the network
        await assert.rejects(h.ask({ op: 'find', host }), /not an address/, host);
      }
      assert.deepEqual(h.searches, ['192.0.2.30', '192.0.2.77'], 'none of those reached the bridge');
    } finally {
      await h.close();
    }
  });

  test('an id is nobody else\'s, and survives a rename', async () => {
    const h = await house(`
version: 1
controls:
  appleTvs:
    - { id: living_room, name: Old Living Room, host: 192.0.2.10 }
`);
    try {
      await h.ask({ op: 'find' });
      assert.deepEqual(
        await h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' }),
        { op: 'add', device: 'living_room_2' },
      );
      assert.deepEqual(
        await h.ask({ op: 'add', address: '192.0.2.30', name: 'Living Room!' }),
        { op: 'add', device: 'living_room_3' },
      );

      assert.deepEqual(
        await h.ask({ op: 'rename', device: 'living_room_2', name: 'Den' }),
        { op: 'rename', device: 'living_room_2' },
      );
      const den = h.appleTvs().find((tv) => tv.id === 'living_room_2');
      assert.equal(den.name, 'Den');
      assert.equal(den.host, '192.0.2.20');
      assert.equal((await h.stored()).appleTvs[0].name, 'Den');
    } finally {
      await h.close();
    }
  });

  test('the same Apple TV is not added twice', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      await h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      await assert.rejects(
        h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room Again' }),
        /Living Room is already at that address/,
      );
      // Nor one the file already lists.
      await assert.rejects(
        h.ask({ op: 'add', address: '192.0.2.10', name: 'Office Again' }),
        /Office is already at that address/,
      );
      assert.equal(h.appleTvs().length, 2);
    } finally {
      await h.close();
    }
  });

  test('one from dashboard.yaml is the file\'s: Settings neither renames nor removes it', async () => {
    const h = await house();
    try {
      await assert.rejects(h.ask({ op: 'rename', device: 'office', name: 'Study' }), /dashboard\.yaml/);
      await assert.rejects(h.ask({ op: 'remove', device: 'office' }), /dashboard\.yaml/);
      await assert.rejects(h.ask({ op: 'remove', device: 'nowhere' }), /not added in Settings/);
      assert.deepEqual(h.appleTvs(), [{ id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] }]);
      assert.deepEqual(h.changes, []);
    } finally {
      await h.close();
    }
  });

  test('removing one takes it away, for every listener and from the file beside the YAML', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      await h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      assert.deepEqual(await h.ask({ op: 'remove', device: 'living_room' }), {
        op: 'remove',
        device: 'living_room',
      });
      assert.deepEqual(h.appleTvs().map((tv) => tv.id), ['office']);
      assert.deepEqual(h.changes, [['office', 'living_room'], ['office']]);
      assert.deepEqual((await h.stored()).appleTvs, []);
    } finally {
      await h.close();
    }
  });

  test('written into dashboard.yaml later, the file\'s entry is the one that counts', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      await h.ask({ op: 'add', address: '192.0.2.20', name: 'Living Room' });

      // The same set, moved into the file by hand under a name of its own.
      await writeFile(h.path, `${YAML}    - { id: lounge, name: Lounge, host: 192.0.2.20 }\n`, 'utf8');
      assert.equal(await h.config.load(), true);
      assert.deepEqual(h.appleTvs(), [
        { id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] },
        { id: 'lounge', name: 'Lounge', host: '192.0.2.20', shortcuts: [] },
      ]);
    } finally {
      await h.close();
    }
  });

  test('one that dashboard.yaml has taken the id of can be added again', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      await h.ask({ op: 'add', address: '192.0.2.20', name: 'Den' });

      // The file now uses `den` for a different Apple TV, so the one added in
      // Settings is no longer in use — and is not on any list to remove.
      await writeFile(h.path, `${YAML}    - { id: den, name: Den, host: 192.0.2.50 }\n`, 'utf8');
      assert.equal(await h.config.load(), true);
      assert.deepEqual(h.appleTvs().map((tv) => [tv.id, tv.host]), [['office', '192.0.2.10'], ['den', '192.0.2.50']]);

      assert.deepEqual(
        await h.ask({ op: 'add', address: '192.0.2.20', name: 'Den' }),
        { op: 'add', device: 'den_2' },
      );
      assert.deepEqual(h.appleTvs().map((tv) => [tv.id, tv.host]), [
        ['office', '192.0.2.10'],
        ['den', '192.0.2.50'],
        ['den_2', '192.0.2.20'],
      ]);
      assert.deepEqual((await h.stored()).appleTvs, [{ id: 'den_2', name: 'Den', host: '192.0.2.20' }]);
    } finally {
      await h.close();
    }
  });

  test('a name is one line of ordinary length, and has to be there', async () => {
    const h = await house();
    try {
      await h.ask({ op: 'find' });
      await assert.rejects(h.ask({ op: 'add', address: '192.0.2.20', name: '   ' }), /name/);
      await h.ask({ op: 'add', address: '192.0.2.20', name: `Living\nRoom ${'x'.repeat(80)}` });
      const [, added] = h.appleTvs();
      assert.equal(added.name.length, 40);
      assert.ok(added.name.startsWith('Living Room x'), added.name);
      assert.equal(cleanName('\tDen\u0000 '), 'Den');
    } finally {
      await h.close();
    }
  });

  test('a request that is not one is refused, not acted on', async () => {
    const h = await house();
    try {
      for (const request of [
        null, 3, 'find', [], {}, { op: 'explode' }, { op: 'find' },
        { op: 'find', kind: 'roomos' }, { op: 'find', kind: 'ssh' }, { op: 'find', kind: 7 },
        { kind: 'appleTv' }, { kind: 'appleTv', op: 'explode' },
        { kind: 'appleTv', op: 'find', host: 7 },
        { kind: 'appleTv', op: 'add', address: '192.0.2.20' },
        { kind: 'appleTv', op: 'add', address: 7, name: 'x' },
        { kind: 'appleTv', op: 'rename', device: 'office' },
        { kind: 'appleTv', op: 'remove' },
        { kind: 'appleTv', op: 'pair', device: 'office' },
      ]) {
        await assert.rejects(h.setup.handle(request), Error, JSON.stringify(request));
      }
      assert.deepEqual(h.searches, []);
      assert.deepEqual(h.changes, []);
    } finally {
      await h.close();
    }
  });

  test('two panels pressing Find at once share one search', async () => {
    const h = await house();
    try {
      const [a, b] = await Promise.all([h.ask({ op: 'find' }), h.ask({ op: 'find' })]);
      assert.deepEqual(a, b);
      assert.deepEqual(h.searches, [null]);
      await h.ask({ op: 'find' });
      assert.deepEqual(h.searches, [null, null], 'a later press looks again');
    } finally {
      await h.close();
    }
  });

  test('a file beside the YAML that is damaged leaves the YAML\'s Apple TVs working', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'navigator-added-'));
    const path = join(dir, 'dashboard.yaml');
    await writeFile(path, YAML, 'utf8');
    await writeFile(join(dir, 'added-devices.json'), JSON.stringify({
      version: 1,
      appleTvs: [
        { id: 'den', name: 'Den', host: '192.0.2.40' },
        { id: 'den', name: 'Den twice', host: '192.0.2.41' },
        { id: 'Bad Id', name: 'x', host: '192.0.2.42' },
        { id: 'url', name: 'x', host: 'http://192.0.2.43/' },
        { id: 'same_host', name: 'x', host: '192.0.2.40' },
        'nonsense',
      ],
    }), 'utf8');
    const config = new ConfigStore(path);
    try {
      assert.equal(await config.load(), true);
      assert.deepEqual(config.current.controls.appleTvs.map((tv) => [tv.id, tv.host]), [
        ['office', '192.0.2.10'],
        ['den', '192.0.2.40'],
      ]);
    } finally {
      config.close();
      await rm(dir, { recursive: true, force: true });
    }

    const broken = await mkdtemp(join(tmpdir(), 'navigator-added-'));
    await writeFile(join(broken, 'dashboard.yaml'), YAML, 'utf8');
    await writeFile(join(broken, 'added-devices.json'), '{ not json', 'utf8');
    const second = new ConfigStore(join(broken, 'dashboard.yaml'));
    try {
      assert.equal(await second.load(), true);
      assert.deepEqual(second.current.controls.appleTvs.map((tv) => tv.id), ['office']);
    } finally {
      second.close();
      await rm(broken, { recursive: true, force: true });
    }
  });

  test('an address is a bare host and nothing else', () => {
    for (const host of ['192.0.2.20', 'apple-tv.lan', 'living-room', 'a']) assert.equal(validHost(host), true, host);
    for (const host of ['', ' ', '192.0.2.20 ', 'http://x', 'x/y', 'x:1', '-x', 'x-', '.x', 'a..b', 'x'.repeat(254)]) {
      assert.equal(validHost(host), false, host);
    }
  });
});

const HOUSE = `
version: 1
controls:
  appleTvs:
    - { id: office, name: Office, host: 192.0.2.10 }
  keylights:
    - { id: left, name: Left, host: 192.0.2.60 }
  tvs:
    - { id: wall, name: Wall TV, host: 192.0.2.70, mac: "00:11:22:33:44:55" }
  displays:
    - { id: desk, name: Desk Monitor, host: "192.0.2.80:1515" }
`;

describe('adding the other kinds of device from Settings', () => {
  test('a Key Light joins the lights, as dashboard.yaml would list it', async () => {
    const h = await house(HOUSE);
    try {
      h.others.keylight = [
        { address: '192.0.2.60', name: 'Elgato Key Light 0A0A', model: 'Elgato Key Light' },
        { address: '192.0.2.61', name: 'Elgato Key Light 1B1B', model: 'Elgato Key Light Air' },
      ];
      assert.deepEqual((await h.setup.handle({ op: 'find', kind: 'keylight' })).found, [
        { address: '192.0.2.60', name: 'Elgato Key Light 0A0A', model: 'Elgato Key Light', configured: 'Left' },
        { address: '192.0.2.61', name: 'Elgato Key Light 1B1B', model: 'Elgato Key Light Air', configured: null },
      ]);
      assert.deepEqual(
        await h.setup.handle({ op: 'add', kind: 'keylight', address: '192.0.2.61', name: 'Right' }),
        { op: 'add', device: 'right' },
      );
      assert.deepEqual(h.controls().keylights, [
        { id: 'left', name: 'Left', host: '192.0.2.60' },
        { id: 'right', name: 'Right', host: '192.0.2.61', added: true },
      ]);
      assert.deepEqual((await h.stored()).keylights, [{ id: 'right', name: 'Right', host: '192.0.2.61' }]);
      assert.equal(await readFile(h.path, 'utf8'), HOUSE, 'dashboard.yaml is not written to');

      assert.deepEqual(await h.setup.handle({ op: 'rename', kind: 'keylight', device: 'right', name: 'Fill' }), {
        op: 'rename',
        device: 'right',
      });
      assert.equal(h.controls().keylights[1].name, 'Fill');
      await assert.rejects(h.setup.handle({ op: 'remove', kind: 'keylight', device: 'left' }), /dashboard\.yaml/);
      await h.setup.handle({ op: 'remove', kind: 'keylight', device: 'right' });
      assert.deepEqual(h.controls().keylights.map((l) => l.id), ['left']);
    } finally {
      await h.close();
    }
  });

  test('no Key Light is given the id that means all of them', async () => {
    const h = await house(HOUSE);
    try {
      h.others.keylight = [{ address: '192.0.2.61', name: 'Key Light', model: null }];
      await h.setup.handle({ op: 'find', kind: 'keylight' });
      assert.deepEqual(await h.setup.handle({ op: 'add', kind: 'keylight', address: '192.0.2.61', name: 'All' }), {
        op: 'add',
        device: 'all_2',
      });
    } finally {
      await h.close();
    }
  });

  test('a television is added with what the search learned, and nothing the panel said', async () => {
    const h = await house(HOUSE);
    try {
      h.others.tv = [{ address: '192.0.2.71', name: 'Bedroom TV', model: null, mac: 'A0-B1-C2-D3-E4-F5' }];
      assert.deepEqual((await h.setup.handle({ op: 'find', kind: 'tv' })).found, [
        // The MAC address is the backend's to keep, not the panel's to see.
        { address: '192.0.2.71', name: 'Bedroom TV', model: null, configured: null },
      ]);
      await h.setup.handle({
        op: 'add',
        kind: 'tv',
        address: '192.0.2.71',
        name: 'Bedroom TV',
        // None of this is the panel's to say.
        mac: '66:66:66:66:66:66',
        host: '192.0.2.99',
        id: 'wall',
        inputs: [{ id: 'HDMI_1', name: 'x' }],
      });
      assert.deepEqual(h.controls().tvs[1], {
        id: 'bedroom_tv',
        name: 'Bedroom TV',
        host: '192.0.2.71',
        mac: 'a0:b1:c2:d3:e4:f5',
        inputs: [],
        added: true,
      });
      assert.deepEqual((await h.stored()).tvs, [
        { id: 'bedroom_tv', name: 'Bedroom TV', host: '192.0.2.71', mac: 'a0:b1:c2:d3:e4:f5' },
      ]);
    } finally {
      await h.close();
    }
  });

  test('a television found without its MAC address gets it from a later search', async () => {
    const h = await house(HOUSE);
    try {
      h.others.tv = [{ address: '192.0.2.72', name: 'LG TV', model: null }];
      await h.setup.handle({ op: 'find', kind: 'tv', host: '192.0.2.72' });
      await h.setup.handle({ op: 'add', kind: 'tv', address: '192.0.2.72', name: 'Den TV' });
      assert.equal('mac' in h.controls().tvs[1], false);
      const before = h.changes.length;

      // Found again with nothing new: nothing changes, nobody is told.
      await h.setup.handle({ op: 'find', kind: 'tv' });
      assert.equal(h.changes.length, before);

      h.others.tv = [
        { address: '192.0.2.72', name: 'LG TV', model: null, mac: 'a0:b1:c2:00:00:72' },
        // The file's television is the file's: what a search learns is not written over it.
        { address: '192.0.2.70', name: 'LG TV', model: null, mac: 'a0:b1:c2:00:00:70' },
      ];
      assert.deepEqual((await h.setup.handle({ op: 'find', kind: 'tv' })).found.map((tv) => tv.configured), [
        'Den TV',
        'Wall TV',
      ]);
      assert.equal(h.controls().tvs[1].mac, 'a0:b1:c2:00:00:72');
      assert.equal(h.controls().tvs[0].mac, '00:11:22:33:44:55');
      assert.equal(h.changes.length, before + 1, 'listeners heard: the driver needs the address');
      assert.equal((await h.stored()).tvs[0].mac, 'a0:b1:c2:00:00:72');

      // And once known it is not replaced by whatever answers there next.
      h.others.tv = [{ address: '192.0.2.72', name: 'LG TV', model: null, mac: 'ff:ff:ff:00:00:01' }];
      await h.setup.handle({ op: 'find', kind: 'tv' });
      assert.equal(h.controls().tvs[1].mac, 'a0:b1:c2:00:00:72');
    } finally {
      await h.close();
    }
  });

  test('a MAC address the server could not read can be typed, for a television added here', async () => {
    const h = await house(HOUSE);
    try {
      h.others.tv = [{ address: '192.0.2.72', name: 'LG TV', model: null }];
      await h.setup.handle({ op: 'find', kind: 'tv', host: '192.0.2.72' });
      await h.setup.handle({ op: 'add', kind: 'tv', address: '192.0.2.72', name: 'Den TV' });
      const before = h.changes.length;

      await assert.rejects(h.setup.handle({ op: 'mac', kind: 'tv', device: 'den_tv', mac: 'the one on the back' }), /not a MAC address/);
      assert.equal(h.changes.length, before);
      assert.deepEqual(await h.setup.handle({ op: 'mac', kind: 'tv', device: 'den_tv', mac: ' A0-B1-C2-00-00-72 ' }), {
        op: 'mac',
        device: 'den_tv',
      });
      assert.equal(h.controls().tvs[1].mac, 'a0:b1:c2:00:00:72');
      assert.equal(h.changes.length, before + 1, 'the driver hears: it is what wakes the set');
      assert.equal((await h.stored()).tvs[0].mac, 'a0:b1:c2:00:00:72');

      // Typed again, it is a correction; a search does not then undo it.
      await h.setup.handle({ op: 'mac', kind: 'tv', device: 'den_tv', mac: 'a0:b1:c2:00:00:73' });
      h.others.tv = [{ address: '192.0.2.72', name: 'LG TV', model: null, mac: 'ff:ff:ff:00:00:01' }];
      await h.setup.handle({ op: 'find', kind: 'tv' });
      assert.equal(h.controls().tvs[1].mac, 'a0:b1:c2:00:00:73');

      // The file's television is the file's, and only televisions have one.
      await assert.rejects(h.setup.handle({ op: 'mac', kind: 'tv', device: 'wall', mac: 'a0:b1:c2:00:00:70' }), /dashboard\.yaml/);
      await assert.rejects(h.setup.handle({ op: 'mac', kind: 'tv', device: 'nowhere', mac: 'a0:b1:c2:00:00:70' }), /not added in Settings/);
      await assert.rejects(h.setup.handle({ op: 'mac', kind: 'display', device: 'desk', mac: 'a0:b1:c2:00:00:70' }), /Invalid/);
      await assert.rejects(h.setup.handle({ op: 'mac', kind: 'tv', device: 'den_tv' }), /Invalid/);
      assert.equal(h.controls().tvs[0].mac, '00:11:22:33:44:55');
    } finally {
      await h.close();
    }
  });

  test('a MAC address is one, or it is not kept', () => {
    assert.equal(cleanMac('A0:B1:C2:D3:E4:F5'), 'a0:b1:c2:d3:e4:f5');
    assert.equal(cleanMac(' a0-b1-c2-d3-e4-f5 '), 'a0:b1:c2:d3:e4:f5');
    for (const mac of ['', 'a0:b1:c2:d3:e4', 'a0:b1:c2:d3:e4:f5:00', 'zz:b1:c2:d3:e4:f5', '00:00:00:00:00:00', 'a0b1c2d3e4f5']) {
      assert.equal(cleanMac(mac), null, mac);
    }
  });

  test('a Samsung display is added by its address, with the ID it answered to', async () => {
    const h = await house(HOUSE);
    try {
      await assert.rejects(h.setup.handle({ op: 'find', kind: 'display' }), /does not announce itself/);
      h.others.display = [
        { address: '192.0.2.80', name: 'Samsung display', model: 'MDC ID 0', displayId: 0 },
        { address: '192.0.2.81', name: 'Samsung display', model: 'MDC ID 1', displayId: 1 },
        { address: '192.0.2.82', name: 'Samsung display', model: 'Uses Secure MDC' },
      ];
      // The file's display is at that address, whatever port the file names.
      assert.deepEqual((await h.setup.handle({ op: 'find', kind: 'display', host: '192.0.2.80' })).found, [
        { address: '192.0.2.80', name: 'Samsung display', model: 'MDC ID 0', configured: 'Desk Monitor' },
      ]);
      await assert.rejects(
        h.setup.handle({ op: 'add', kind: 'display', address: '192.0.2.80', name: 'Again' }),
        /Desk Monitor is already at that address/,
      );

      await h.setup.handle({ op: 'find', kind: 'display', host: '192.0.2.81' });
      await h.setup.handle({ op: 'add', kind: 'display', address: '192.0.2.81', name: 'Wall Display', displayId: 9 });
      assert.deepEqual(h.controls().displays[1], {
        id: 'wall_display',
        name: 'Wall Display',
        host: '192.0.2.81',
        displayId: 1,
        inputs: [],
        enabled: true,
        volume: true,
        mute: true,
        added: true,
      });

      // One that would not say its ID without a PIN gets the usual one.
      await h.setup.handle({ op: 'find', kind: 'display', host: '192.0.2.82' });
      await h.setup.handle({ op: 'add', kind: 'display', address: '192.0.2.82', name: 'Lobby' });
      assert.equal(h.controls().displays[2].displayId, 0);
      assert.deepEqual((await h.stored()).displays, [
        { id: 'wall_display', name: 'Wall Display', host: '192.0.2.81', displayId: 1 },
        { id: 'lobby', name: 'Lobby', host: '192.0.2.82' },
      ]);
    } finally {
      await h.close();
    }
  });

  test('a display added in Settings is switched off and on like one from the file', async () => {
    const h = await house(HOUSE);
    try {
      h.others.display = [{ address: '192.0.2.81', name: 'Samsung display', model: null, displayId: 0 }];
      await h.setup.handle({ op: 'find', kind: 'display', host: '192.0.2.81' });
      await h.setup.handle({ op: 'add', kind: 'display', address: '192.0.2.81', name: 'Wall Display' });
      assert.equal(h.config.setDeviceEnabled('wall_display', false, 'display'), null);
      assert.equal(h.controls().displays[1].enabled, false);
      assert.equal(h.config.setDeviceEnabled('wall_display', true, 'display'), null);
      assert.equal(h.controls().displays[1].enabled, true);

      // Removed while off, and another display given the same name later:
      // the new one is a new one, and is in use.
      h.config.setDeviceEnabled('wall_display', false, 'display');
      await h.setup.handle({ op: 'remove', kind: 'display', device: 'wall_display' });
      await h.setup.handle({ op: 'find', kind: 'display', host: '192.0.2.81' });
      await h.setup.handle({ op: 'add', kind: 'display', address: '192.0.2.81', name: 'Wall Display' });
      assert.deepEqual(h.controls().displays.map((d) => [d.id, d.enabled]), [['desk', true], ['wall_display', true]]);
    } finally {
      await h.close();
    }
  });

  test('what was found as one kind of device cannot be added as another', async () => {
    const h = await house(HOUSE);
    try {
      h.others.keylight = [{ address: '192.0.2.61', name: 'Key Light', model: null }];
      await h.setup.handle({ op: 'find', kind: 'keylight' });
      for (const kind of ['tv', 'display', 'appleTv']) {
        await assert.rejects(
          h.setup.handle({ op: 'add', kind, address: '192.0.2.61', name: 'Not a light' }),
          /Search/,
          kind,
        );
      }
      assert.deepEqual(h.changes, []);
    } finally {
      await h.close();
    }
  });

  test('each kind has its own ids, so a light and an Apple TV can share a room\'s name', async () => {
    const h = await house(HOUSE);
    try {
      h.others.keylight = [{ address: '192.0.2.61', name: 'Key Light', model: null }];
      await h.setup.handle({ op: 'find', kind: 'keylight' });
      assert.deepEqual(await h.setup.handle({ op: 'add', kind: 'keylight', address: '192.0.2.61', name: 'Office' }), {
        op: 'add',
        device: 'office',
      });
      // The same name again in the same list is another matter.
      h.others.keylight = [{ address: '192.0.2.62', name: 'Key Light', model: null }];
      await h.setup.handle({ op: 'find', kind: 'keylight' });
      assert.deepEqual(await h.setup.handle({ op: 'add', kind: 'keylight', address: '192.0.2.62', name: 'Office' }), {
        op: 'add',
        device: 'office_2',
      });
      // And a rename or a remove reaches only its own list.
      await assert.rejects(h.setup.handle({ op: 'remove', kind: 'tv', device: 'office' }), /not added in Settings/);
      await assert.rejects(h.setup.handle({ op: 'remove', kind: 'appleTv', device: 'office' }), /dashboard\.yaml/);
      assert.equal(h.controls().keylights.length, 3);
    } finally {
      await h.close();
    }
  });

  test('pairing a television answers once it is known what the set is doing', async () => {
    const h = await house(HOUSE);
    try {
      // Already paired, or accepted at once.
      assert.deepEqual(await h.setup.handle({ op: 'pair', kind: 'tv', device: 'wall' }), {
        op: 'pair',
        device: 'wall',
        waiting: false,
      });
      // Its question is on screen and nobody has answered it yet: the panel
      // is told so, rather than kept waiting on a person.
      let accept;
      h.pairing.answer = () => new Promise((resolve) => { accept = resolve; });
      assert.deepEqual(await h.setup.handle({ op: 'pair', kind: 'tv', device: 'wall' }), {
        op: 'pair',
        device: 'wall',
        waiting: true,
      });
      accept(null);
      // Off, or refused: said in the set's own words.
      h.pairing.answer = async () => 'The TV is not reachable — it is probably off';
      await assert.rejects(h.setup.handle({ op: 'pair', kind: 'tv', device: 'wall' }), /probably off/);
      assert.deepEqual(h.pairing.asked, ['wall', 'wall', 'wall']);

      // Only televisions, and only ones there are.
      await assert.rejects(h.setup.handle({ op: 'pair', kind: 'tv', device: 'nowhere' }), /No such television/);
      await assert.rejects(h.setup.handle({ op: 'pair', kind: 'display', device: 'desk' }), /Invalid/);
      await assert.rejects(h.setup.handle({ op: 'pair', kind: 'tv' }), /Invalid/);
      assert.deepEqual(h.pairing.asked, ['wall', 'wall', 'wall']);
    } finally {
      await h.close();
    }
  });

  test('every kind is kept across a restart, and a damaged entry costs only itself', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'navigator-added-'));
    const path = join(dir, 'dashboard.yaml');
    await writeFile(path, HOUSE, 'utf8');
    await writeFile(join(dir, 'added-devices.json'), JSON.stringify({
      version: 1,
      keylights: [
        { id: 'fill', name: 'Fill', host: '192.0.2.61', mac: 'a0:b1:c2:d3:e4:f5', displayId: 3 },
        { id: 'left', name: 'Taken by the file', host: '192.0.2.62' },
      ],
      tvs: [
        { id: 'den', name: 'Den TV', host: '192.0.2.71', mac: 'A0:B1:C2:D3:E4:F5' },
        { id: 'bad_mac', name: 'Bad MAC', host: '192.0.2.72', mac: 'not-a-mac' },
        { id: 'same_set', name: 'The file\'s set', host: '192.0.2.70' },
      ],
      displays: [
        { id: 'lobby', name: 'Lobby', host: '192.0.2.81', displayId: 1 },
        { id: 'odd', name: 'Odd', host: '192.0.2.82', displayId: 999 },
        { id: 'same_display', name: 'The file\'s display', host: '192.0.2.80' },
      ],
      roomos: [{ id: 'sneaky', name: 'Not a kind Settings adds', host: '192.0.2.90' }],
    }), 'utf8');
    const config = new ConfigStore(path);
    try {
      assert.equal(await config.load(), true);
      const c = config.current.controls;
      assert.deepEqual(c.keylights, [
        { id: 'left', name: 'Left', host: '192.0.2.60' },
        // A light has no MAC address or display ID to keep.
        { id: 'fill', name: 'Fill', host: '192.0.2.61', added: true },
      ]);
      assert.deepEqual(c.tvs.map((tv) => [tv.id, tv.mac ?? null]), [
        ['wall', '00:11:22:33:44:55'],
        ['den', 'a0:b1:c2:d3:e4:f5'],
        ['bad_mac', null],
      ]);
      assert.deepEqual(c.displays.map((d) => [d.id, d.displayId]), [['desk', 0], ['lobby', 1], ['odd', 0]]);
      assert.deepEqual(c.roomos, [], 'a kind Settings does not add is not read from its file');
    } finally {
      config.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the hub passes device setup through', async () => {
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
    onDeviceSetup: async (request) => {
      requests.push(request);
      if (request?.op === 'find') return { op: 'find', found: [] };
      throw new Error('Search for it again, then add it');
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

    ws.send(JSON.stringify({ t: 'device-setup', id: 5, request: { op: 'find', kind: 'keylight' } }));
    assert.deepEqual(await next((m) => m.t === 'device-setup'), {
      t: 'device-setup',
      ref: 5,
      result: { op: 'find', found: [] },
    });

    const add = { op: 'add', kind: 'tv', address: '192.0.2.9', name: 'x' };
    ws.send(JSON.stringify({ t: 'device-setup', id: 6, request: add }));
    const refused = await next((m) => m.t === 'error' && m.ref === 6);
    assert.equal(refused.code, 'device_setup_failed');
    assert.match(refused.message, /Search/);

    // Whatever arrives as the request is handed on as it came, to be checked
    // where the rules are.
    ws.send(JSON.stringify({ t: 'device-setup', id: 7 }));
    assert.ok(await next((m) => m.t === 'error' && m.ref === 7));
    assert.deepEqual(requests, [{ op: 'find', kind: 'keylight' }, add, undefined]);
    ws.close();
  });
});

describe('the bridge supervisor searching', () => {
  let dir;
  let bridge;
  const python = process.env.PYTHON;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'apple-tv-search-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    bridge?.stop();
    bridge = undefined;
    if (python === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = python;
    delete process.env.FAKE_BRIDGE_LOG;
  });

  /** A bridge that answers `discover`, and notes when it starts and is stopped. */
  function fakeBridge(found) {
    const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
    writeFileSync(log, '');
    process.env.FAKE_BRIDGE_LOG = log;
    const file = join(dir, 'fake-bridge.mjs');
    writeFileSync(file, `
      import { appendFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const log = process.env.FAKE_BRIDGE_LOG;
      appendFileSync(log, 'start\\n');
      process.on('SIGTERM', () => { appendFileSync(log, 'stopped\\n'); process.exit(0); });
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, t, host } = JSON.parse(line);
        appendFileSync(log, t + (host ? ' ' + host : '') + '\\n');
        const reply = t === 'discover'
          ? { t: 'response', id, ok: true, found: ${JSON.stringify(found)} }
          : { t: 'response', id, ok: true };
        setTimeout(() => process.stdout.write(JSON.stringify(reply) + '\\n'), 50);
      });
    `);
    const sh = join(dir, 'fake-python.sh');
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`);
    chmodSync(sh, 0o755);
    process.env.PYTHON = sh;
    return { lines: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  }

  async function until(check, ms = 3000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (check()) return true;
      await delay(20);
    }
    return false;
  }

  test('with no Apple TV configured, the bridge is started for the search and stopped after it', { timeout: 10_000 }, async () => {
    const fake = fakeBridge([
      { address: '192.0.2.20', name: 'Living Room', model: 'Apple TV 4K (gen 3)' },
      { address: '192.0.2.21', name: '', model: '' },
      { name: 'No address' },
      'nonsense',
    ]);
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});

    // Two at once: the first to finish must not stop the bridge under the other.
    const [first, second] = await Promise.all([bridge.discover(), bridge.discover('192.0.2.20')]);
    const expected = {
      error: null,
      found: [
        { address: '192.0.2.20', name: 'Living Room', model: 'Apple TV 4K (gen 3)' },
        { address: '192.0.2.21', name: 'Apple TV', model: null },
      ],
    };
    assert.deepEqual(first, expected);
    assert.deepEqual(second, expected);
    assert.ok(await until(() => fake.lines().includes('stopped')), 'stopped once nothing was left to do');
    assert.deepEqual(fake.lines(), ['start', 'discover', 'discover 192.0.2.20', 'stopped']);
  });

  test('with one configured, the bridge that is already running does the search and keeps running', { timeout: 10_000 }, async () => {
    const fake = fakeBridge([]);
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([{ id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] }]);
    assert.deepEqual(await bridge.discover(), { found: [], error: null });
    await delay(150);
    assert.deepEqual(fake.lines(), ['start', 'configure', 'discover']);
    assert.equal(await bridge.command('office', 'play'), null, 'still answering');
  });

  test('a bridge that cannot start says so instead of finding nothing', { timeout: 5000 }, async () => {
    process.env.PYTHON = join(dir, 'no-such-python3');
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    const result = await bridge.discover();
    assert.deepEqual(result.found, []);
    assert.equal(typeof result.error, 'string');
  });
});
