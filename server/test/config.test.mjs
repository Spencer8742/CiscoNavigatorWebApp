import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigStore } from '../dist/testkit.js';

test('an SSH host left over from playing Plex on a Mac loads, with those settings ignored', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  ssh:
    - id: mac_studio
      host: 192.168.1.200
      username: spencer
      name: Mac Studio
      # Left over from when IINA, and before it Infuse, were somewhere to play:
      # ignored, not an error, and the host still runs its keys.
      iina: true
      infuse: true
      screens:
        - { name: Studio Display, x: 0, y: 0 }
    - { id: build_box, host: 192.168.1.201, username: ci }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    assert.deepEqual(config.current.controls.ssh, [
      { id: 'mac_studio', host: '192.168.1.200', username: 'spencer', name: 'Mac Studio' },
      { id: 'build_box', host: '192.168.1.201', username: 'ci', name: 'build_box' },
    ]);
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Apple TV app shortcuts are normalized and allow-listed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  appleTvs:
    - id: office
      name: Office Apple TV
      host: 192.168.1.80
      shortcuts:
        - { name: Plex, app: com.plexapp.plex }
        - { name: YouTube, bundleId: com.google.ios.youtube }
        - { name: Duplicate, app: com.plexapp.plex }
        - { name: Unsafe, app: https://example.com }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    assert.deepEqual(config.current.controls.appleTvs[0].shortcuts, [
      { name: 'Plex', bundleId: 'com.plexapp.plex' },
      { name: 'YouTube', bundleId: 'com.google.ios.youtube' },
    ]);
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('switching a RoomOS device off in Settings takes it off every page, and back on restores it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  roomos:
    - { id: desk_pro, name: Desk Pro, host: 192.168.1.50, username: panel }
  tvs:
    - { id: office_lg, host: 192.168.1.67 }
  pages:
    - id: deskpro
      name: Desk Pro
      items:
        - device: { name: Desk Pro, prefix: desk_pro }
        - { volume: desk_pro, name: Volume }
        - { name: Wake, roomos: desk_pro, command: Standby Deactivate }
    - id: office
      name: Office
      items:
        - name: Office Power
          actions:
            - { roomos: desk_pro, command: Standby Deactivate }
            - { tv: office_lg, action: on }
        - { name: Share, roomos: desk_pro, action: next }
    - { id: empty, name: Empty }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    const on = config.current;
    assert.equal(on.controls.roomos[0].enabled, true);
    // The tile is linked to the device through its prefix.
    assert.equal(on.controls.pages[0].items[0].roomos, 'desk_pro');
    assert.deepEqual(on.controls.pages.map((p) => p.id), ['deskpro', 'office', 'empty']);

    let pushed = null;
    config.onChange((cfg) => { pushed = cfg; });
    assert.equal(config.setDeviceEnabled('desk_pro', false), null);

    const off = config.current;
    assert.equal(pushed, off, 'listeners hear about the switch');
    assert.equal(off.controls.roomos[0].enabled, false, 'the device stays listed, so it can be switched back');
    // The Desk Pro page had nothing else on it, so it goes; the empty page
    // was empty in the YAML and stays.
    assert.deepEqual(off.controls.pages.map((p) => p.id), ['office', 'empty']);
    const office = off.controls.pages[0].items;
    assert.equal(office.length, 1, 'a key that only drove the Desk Pro is gone');
    assert.deepEqual(office[0].actions, [{ kind: 'tv', tv: 'office_lg', op: 'on' }],
      'a multi-device key keeps its other steps');

    // Persisted beside the YAML, and read back by a fresh store.
    const saved = JSON.parse(await readFile(join(dir, 'device-switches.json'), 'utf8'));
    assert.deepEqual(saved.roomos, { desk_pro: false });
    const again = new ConfigStore(path);
    assert.equal(await again.load(), true);
    assert.equal(again.current.controls.roomos[0].enabled, false);
    assert.deepEqual(again.current.controls.pages.map((p) => p.id), ['office', 'empty']);
    again.close();

    assert.equal(config.setDeviceEnabled('desk_pro', true), null);
    assert.deepEqual(config.current.controls.pages, on.controls.pages);
    assert.equal(config.setDeviceEnabled('nope', false), 'Unknown device');
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('enabled: false in dashboard.yaml starts a RoomOS device off, and Settings can still turn it on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  roomos:
    - { id: desk_pro, host: 192.168.1.50, enabled: false }
  pages:
    - id: p
      name: P
      items:
        - { volume: desk_pro }
        - device: { name: Bar, prefix: room_bar }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    assert.equal(config.current.controls.roomos[0].enabled, false);
    const items = config.current.controls.pages[0].items;
    assert.equal(items.length, 1, 'the volume card is gone');
    // A prefix that names no device is not a link.
    assert.equal(items[0].type, 'device');
    assert.equal(items[0].roomos, undefined);

    config.setDeviceEnabled('desk_pro', true);
    assert.equal(config.current.controls.roomos[0].enabled, true);
    assert.equal(config.current.controls.pages[0].items.length, 2);
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('switching a monitor off hides its own page and its steps elsewhere', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  ssh:
    - { id: mac_studio, host: 192.168.1.200, username: me }
  displays:
    - { id: dell, name: Dell, ddc: mac_studio }
    - { id: room_samsung, name: Samsung, host: 192.168.1.159 }
  roomos:
    # Same id as the monitor: the two lists are switched separately.
    - { id: dell, host: 192.168.1.50 }
  pages:
    - id: room
      name: Room
      items:
        - name: Office Power
          actions:
            - { display: dell, action: on }
            - { display: room_samsung, action: on }
        - { display: room_samsung, name: Samsung TV }
    - id: dell_monitor
      name: Dell Monitor
      items:
        - { display: dell, name: Dell }
        - { name: Laptop, display: dell, input: USB-C }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    assert.deepEqual(config.current.controls.displays.map((d) => d.enabled), [true, true]);

    assert.equal(config.setDeviceEnabled('dell', false, 'display'), null);
    const cur = config.current.controls;
    assert.deepEqual(cur.displays.map((d) => d.enabled), [false, true]);
    assert.equal(cur.roomos[0].enabled, true, 'the Cisco device with the same id is untouched');
    assert.deepEqual(cur.pages.map((p) => p.id), ['room'], 'the Dell Monitor page is gone');
    assert.deepEqual(cur.pages[0].items[0].actions, [{ kind: 'display', display: 'room_samsung', op: 'on' }]);
    assert.equal(cur.pages[0].items.length, 2);

    const saved = JSON.parse(await readFile(join(dir, 'device-switches.json'), 'utf8'));
    assert.deepEqual(saved.displays, { dell: false });
    assert.deepEqual(saved.roomos, {});

    assert.equal(config.setDeviceEnabled('dell', true, 'display'), null);
    assert.deepEqual(config.current.controls.pages.map((p) => p.id), ['room', 'dell_monitor']);
    assert.equal(config.setDeviceEnabled('nope', false, 'display'), 'Unknown device');
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a locale every panel formatter can build is all that reaches the panels', async () => {
  // Unvalidated, `en_GB` reached every panel on hot reload, and
  // `new Intl.DateTimeFormat('en_GB')` throws: the clock failed on every
  // render and the error boundary reloaded every screen in a loop.
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  const config = new ConfigStore(path);
  try {
    for (const [given, expected] of [
      ['en_GB', 'en-GB'],
      ['de-de', 'de-DE'],
      ['fr', 'fr'],
      ['not a locale!', 'en-GB'],
      ['', 'en-GB'],
    ]) {
      await writeFile(path, `version: 1\nui:\n  locale: ${JSON.stringify(given)}\n`, 'utf8');
      assert.equal(await config.load(), true);
      assert.equal(config.current.ui.locale, expected, `ui.locale ${JSON.stringify(given)}`);
      assert.doesNotThrow(() => new Intl.DateTimeFormat(config.current.ui.locale));
    }
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('`tv:` on its own is a card; with an action, an input or a list it is still a key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  tvs:
    - { id: office_lg, name: LG, host: 192.168.1.67 }
  pages:
    - id: office
      name: Office
      items:
        - { tv: office_lg, name: LG TV }
        - { tv: office_lg }
        - { name: LG Power, icon: tv, tv: office_lg, action: toggle }
        - { name: Laptop, tv: office_lg, input: HDMI_2 }
        - name: Both
          actions:
            - { tv: office_lg }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    const [card, unnamed, power, laptop, both] = config.current.controls.pages[0].items;
    assert.deepEqual(
      { ...card, id: undefined },
      { type: 'tv', id: undefined, tv: 'office_lg', name: 'LG TV', span: 0, inputs: true },
    );
    assert.equal(unnamed.type, 'tv');
    assert.equal(unnamed.name, 'TV', 'a card needs a name, so it has one');
    assert.notEqual(card.id, unnamed.id, 'two cards for one set are two items');

    assert.equal(power.type, 'button');
    assert.deepEqual(power.actions, [{ kind: 'tv', tv: 'office_lg', op: 'toggle' }]);
    assert.equal(laptop.type, 'button');
    assert.deepEqual(laptop.actions, [{ kind: 'tv', tv: 'office_lg', op: 'input', input: 'HDMI_2' }]);
    // Inside a list there is no card to draw: a bare step is a toggle, as before.
    assert.equal(both.type, 'button');
    assert.deepEqual(both.actions, [{ kind: 'tv', tv: 'office_lg', op: 'toggle' }]);
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a card takes a width, a screen card can leave its inputs out, and a page can fit its height', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-config-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, `
version: 1
controls:
  tvs:
    - { id: wall_tv, name: Wall TV, host: 192.0.2.10 }
  displays:
    - { id: monitor, name: Monitor, host: 192.0.2.11 }
  roomos:
    - { id: bar, name: Room Bar, host: 192.0.2.12, username: panel }
  keylights:
    - { id: key, name: Key, host: 192.0.2.13 }
  pages:
    - id: room
      name: Room
      columns: 6
      size: fit
      items:
        - { display: monitor, name: Monitor, span: 2 }
        - { tv: wall_tv, name: Wall TV, span: 2, inputs: false }
        - { volume: bar, name: Room Bar, span: 3 }
        - { light: all, name: Key Lights, span: 6 }
        - { light: all, name: Key Lights, id: full }
        - { display: monitor, name: Too Wide, id: wide, span: 40 }
        - { display: monitor, name: Not A Number, id: words, span: half }
    - id: plain
      name: Plain
      size: enormous
      items:
        - { tv: wall_tv }
`, 'utf8');

  const config = new ConfigStore(path);
  try {
    assert.equal(await config.load(), true);
    const [room, plain] = config.current.controls.pages;
    assert.equal(room.size, 'fit');
    assert.equal(plain.size, 'md', 'a size that is not one falls back to the standard key');

    const [monitor, tv, volume, light, full, wide, words] = room.items;
    assert.deepEqual([monitor.type, monitor.span, monitor.inputs], ['display', 2, true]);
    assert.deepEqual([tv.type, tv.span, tv.inputs], ['tv', 2, false]);
    assert.deepEqual([volume.type, volume.span], ['volume', 3]);
    assert.deepEqual([light.type, light.span], ['light', 6], 'a key light with a width is in the grid');
    assert.deepEqual([full.type, full.span], ['light', 0], 'and without one is the full card');
    assert.equal(wide.span, 12, 'capped where `columns:` is');
    assert.equal(words.span, 0, 'a width that is not a number is no width');
  } finally {
    config.close();
    await rm(dir, { recursive: true, force: true });
  }
});
