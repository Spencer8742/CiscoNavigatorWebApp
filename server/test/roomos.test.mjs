import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockRoomos } from './mock-roomos.mjs';

/*
 * The Desk Pro's presentation, driven over its own xAPI instead of Companion.
 *
 * What this protects: the key's idea of "current input" comes from the
 * DEVICE, so it follows a laptop plugged in or a source picked on the Desk
 * Pro's own screen — the thing a Companion key could never know.
 */
const { RoomosClient, Controls, ConfigStore } = await import('../dist/testkit.js');

const PORT = 19830;
let device;
let dir;
/** The mock's certificate fingerprint, as the client pins it. */
let fingerprint;

async function waitFor(check, what, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) assert.fail(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roomos-'));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert,
    '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });
  fingerprint = new X509Certificate(readFileSync(cert)).fingerprint256;
  device = new MockRoomos(PORT, { cert, key });
  await device.start();
});

after(async () => {
  await device?.stop();
  await rm(dir, { recursive: true, force: true });
});

function client(opts = {}) {
  return new RoomosClient({
    id: 'desk_pro',
    host: `127.0.0.1:${PORT}`,
    username: 'panel',
    password: 'secret',
    // Beside the SSH pins, where Controls puts it. Every test talks to the
    // same mock, so they all agree on the one certificate pinned here.
    pinFile: join(dir, 'roomos-certs.json'),
    ...opts,
  });
}

describe('RoomosClient', () => {
  test('reads what is presented on connect, mapping source ids to connectors', async () => {
    device.presentLocally(3);
    const c = client();
    c.start();
    try {
      const state = await waitFor(() => c.state.reachable && c.state, 'connected');
      assert.equal(state.connector, 3);
      // The camera is not an input anybody switches to.
      assert.deepEqual(state.connectors, [
        { id: 2, type: 'HDMI', connected: true },
        { id: 3, type: 'USB-C', connected: true },
      ]);
    } finally {
      c.stop();
    }
  });

  test('follows a change made on the device itself', async () => {
    device.presentLocally(2);
    const c = client();
    let changes = 0;
    c.onChange(() => changes++);
    c.start();
    try {
      await waitFor(() => c.connector === 2, 'HDMI presented');
      device.presentLocally(3);
      await waitFor(() => c.connector === 3, 'switch to USB-C noticed');
      // A ghost entry is how RoomOS says the instance is gone.
      device.stopLocally();
      await waitFor(() => c.connector === null, 'stop noticed');
      assert.ok(changes >= 3);
    } finally {
      c.stop();
    }
  });

  test('switching replaces the instance and keeps sharing into the call', async () => {
    device.presentLocally(2, 'LocalRemote');
    device.commands.length = 0;
    const c = client();
    c.start();
    try {
      await waitFor(() => c.connector === 2, 'HDMI presented');
      assert.equal(await c.present(3), null);
      assert.deepEqual(device.commands.at(-1), {
        path: 'Presentation/Start',
        params: { ConnectorId: 3, SendingMode: 'LocalRemote', Instance: 1 },
      });
      await waitFor(() => c.connector === 3, 'USB-C presented');
    } finally {
      c.stop();
    }
  });

  test('starting from nothing never shares into a call', async () => {
    device.stopLocally();
    device.commands.length = 0;
    const c = client();
    c.start();
    try {
      await waitFor(() => c.state.reachable, 'connected');
      assert.equal(await c.present(2), null);
      assert.deepEqual(device.commands.at(-1).params, { ConnectorId: 2, SendingMode: 'LocalOnly' });
    } finally {
      c.stop();
    }
  });

  test('software without Instance gets a plain start', async () => {
    device.presentLocally(2);
    device.rejectInstance = true;
    device.commands.length = 0;
    const c = client();
    c.start();
    try {
      await waitFor(() => c.connector === 2, 'HDMI presented');
      assert.equal(await c.present(3), null);
      assert.equal(device.commands.length, 2);
      assert.equal('Instance' in device.commands[1].params, false);
    } finally {
      device.rejectInstance = false;
      c.stop();
    }
  });

  test('pins the certificate the first time it logs in', async () => {
    const pinFile = join(dir, 'pins-first.json');
    const c = client({ pinFile });
    c.start();
    try {
      await waitFor(() => c.state.reachable, 'connected');
      await waitFor(async () => {
        try {
          return JSON.parse(await readFile(pinFile, 'utf8'))['desk_pro'] === fingerprint;
        } catch {
          return false;
        }
      }, 'the fingerprint pinned under the device id');
    } finally {
      c.stop();
    }
  });

  test('a different certificate is refused before the password is sent', async () => {
    // An impostor at the device's address — or a device that was reset —
    // presents another certificate. The admin password must not reach it.
    const pinFile = join(dir, 'pins-mismatch.json');
    const pinned = JSON.stringify({ desk_pro: 'AA:'.repeat(31) + 'AA' });
    await writeFile(pinFile, pinned);
    const reached = device.tcpConnections;
    const upgrades = device.upgrades;
    const c = client({ pinFile });
    c.start();
    try {
      await waitFor(() => device.tcpConnections > reached, 'a connection to the device');
      // Long enough for an upgrade request to have followed, had one been sent.
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(device.upgrades, upgrades, 'no request, so no password, went to it');
      assert.equal(c.state.reachable, false);
      assert.equal(await readFile(pinFile, 'utf8'), pinned, 'and the pin is not replaced');
    } finally {
      c.stop();
    }
  });

  test('an unreadable pin file is refused, not taken as nothing pinned', async () => {
    const pinFile = join(dir, 'pins-broken.json');
    await writeFile(pinFile, '{"desk_pro": "AB:');
    const upgrades = device.upgrades;
    const c = client({ pinFile });
    c.start();
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(device.upgrades, upgrades);
      assert.equal(c.state.reachable, false);
      assert.equal(await readFile(pinFile, 'utf8'), '{"desk_pro": "AB:');
    } finally {
      c.stop();
    }
  });

  test('a connection that stops answering is dropped and made again', async () => {
    // Held for weeks: a device that goes away without closing it used to
    // stay "reachable", showing whatever it last reported, for good.
    const c = client({ livenessMs: 100 });
    c.start();
    try {
      await waitFor(() => c.state.reachable, 'connected');
      const connections = device.connections;
      device.silent = true;
      await waitFor(() => !c.state.reachable, 'the silence noticed', 3000);
      device.silent = false;
      await waitFor(() => c.state.reachable, 'connected again', 6000);
      assert.ok(device.connections > connections, 'over a new connection');
    } finally {
      device.silent = false;
      c.stop();
    }
  });

  test('a wrong password is unreachable, not a crash', async () => {
    const c = client({ password: 'wrong' });
    c.start();
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(c.state.reachable, false);
      assert.equal(c.state.connector, null);
      assert.match(await c.present(2), /not connected/);
    } finally {
      c.stop();
    }
  });
});

describe('a Presentation key', () => {
  async function controlsWith(yaml) {
    const path = join(dir, `dashboard-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(path, yaml);
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const pushes = [];
    const appleTvCalls = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: (devices) => pushes.push(devices),
      roomosPassword: (id) => (id === 'desk_pro' ? 'secret' : ''),
      appleTvCommand: async (device, op) => {
        appleTvCalls.push({ device, op });
        return null;
      },
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(dir, 'ssh-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(dir, 'tv-keys.json'),
    });
    return { config, controls, pushes, appleTvCalls };
  }

  const YAML = `
version: 1
controls:
  pollSeconds: 0
  roomos:
    - id: desk_pro
      name: Desk Pro
      host: 127.0.0.1:${PORT}
      username: panel
      inputs:
        - { connector: 2, name: HDMI }
        - { connector: 3, name: USB-C }
  pages:
    - id: desk
      name: Desk
      items:
        - { id: present, name: Presentation, roomos: desk_pro, action: next }
        - { id: stop, name: Stop, roomos: desk_pro, action: stop }
`;

  test('parses, and keeps the password out of the config', async () => {
    const { config, controls } = await controlsWith(YAML);
    try {
      assert.deepEqual(config.current.controls.roomos, [
        {
          id: 'desk_pro',
          name: 'Desk Pro',
          host: `127.0.0.1:${PORT}`,
          username: 'panel',
          inputs: [
            { connector: 2, name: 'HDMI' },
            { connector: 3, name: 'USB-C' },
          ],
          enabled: true,
        },
      ]);
      const [key] = config.current.controls.pages[0].items;
      assert.deepEqual(key.actions, [{ kind: 'roomos', device: 'desk_pro', op: 'next' }]);
      assert.equal(JSON.stringify(config.current).includes('secret'), false);
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('steps from what the device is showing, not from its own last press', async () => {
    device.presentLocally(2);
    const { config, controls, pushes } = await controlsWith(YAML);
    try {
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 2, 'HDMI reported');

      assert.equal(await controls.press('present'), null);
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 3, 'USB-C after one press');

      // Somebody switches back on the Desk Pro itself. The next press must
      // go to USB-C again — a key counting its own presses would go to HDMI.
      device.presentLocally(2);
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 2, 'device-side change pushed');
      assert.equal(await controls.press('present'), null);
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 3, 'USB-C again');

      assert.equal(await controls.press('stop'), null);
      await waitFor(() => pushes.at(-1)?.[0]?.connector === null, 'stopped');

      // From nothing, the first configured input.
      assert.equal(await controls.press('present'), null);
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 2, 'HDMI from nothing');
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('skips an input with nothing plugged in', async () => {
    device.presentLocally(3);
    device.connectors = device.connectors.map((c) => (c.id === 2 ? { ...c, Connected: 'False' } : c));
    const { config, controls, pushes } = await controlsWith(YAML);
    try {
      await waitFor(() => pushes.at(-1)?.[0]?.connector === 3, 'USB-C reported');
      device.commands.length = 0;
      assert.equal(await controls.press('present'), null);
      // HDMI is empty and USB-C is already up: nothing to do.
      assert.equal(device.commands.length, 0);
    } finally {
      device.connectors = device.connectors.map((c) => ({ ...c, Connected: 'True' }));
      controls.stop();
      config.close();
    }
  });
});

describe('direct steps that replace Companion', () => {
  async function controlsWith(yaml) {
    const path = join(dir, `direct-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(path, yaml);
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const appleTvCalls = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: () => {},
      roomosPassword: () => 'secret',
      appleTvCommand: async (device, op) => {
        appleTvCalls.push({ device, op });
        return device === 'office_apple_tv' ? null : 'Apple TV is not configured';
      },
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(dir, 'ssh-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(dir, 'tv-keys.json'),
    });
    return { config, controls, appleTvCalls };
  }

  const YAML = `
version: 1
controls:
  pollSeconds: 0
  roomos:
    - { id: desk_pro, host: "127.0.0.1:${PORT}", username: panel }
  ssh:
    - { id: mac_studio, host: 127.0.0.1, username: me, password: nope }
  pages:
    - id: room
      name: Room
      items:
        - id: vol_up
          name: Vol +
          roomos: desk_pro
          command: Audio Volume Increase
          params: { Steps: 5 }
        - { id: wake, name: Wake, roomos: desk_pro, command: xCommand Standby Deactivate }
        - { id: atv_on, name: ATV, appletv: office_apple_tv, action: power_on }
        - { id: caffeinate, name: Wake Mac, ssh: mac_studio, run: caffeinate -u -t 1 }
        - id: shut_down
          name: Shut Down
          actions:
            - { roomos: desk_pro, command: Presentation Stop }
            - { appletv: bedroom_apple_tv, action: power_off }
            - { roomos: desk_pro, command: Standby Halfwake }
            - { appletv: office_apple_tv, action: power_off }
        - { id: bad_command, name: Bad, roomos: desk_pro, command: "Audio; rm -rf" }
        - { id: bad_atv, name: Bad, appletv: office_apple_tv, action: swipe }
`;

  test('parse into fixed steps, with credentials kept out', async () => {
    const { config, controls } = await controlsWith(YAML);
    try {
      const items = config.current.controls.pages[0].items;
      const byId = (id) => items.find((i) => i.id === id);
      assert.deepEqual(byId('vol_up').actions, [
        { kind: 'xcommand', device: 'desk_pro', command: ['Audio', 'Volume', 'Increase'], params: { Steps: 5 } },
      ]);
      assert.deepEqual(byId('wake').actions[0].command, ['Standby', 'Deactivate']);
      assert.deepEqual(byId('atv_on').actions, [{ kind: 'appletv', device: 'office_apple_tv', op: 'power_on' }]);
      assert.deepEqual(byId('caffeinate').actions, [{ kind: 'ssh', host: 'mac_studio', run: 'caffeinate -u -t 1' }]);
      // Malformed steps are dropped, and a key left with none is not a key.
      assert.equal(byId('bad_command'), undefined);
      assert.equal(byId('bad_atv'), undefined);
      // The ssh host keeps no password — the config is sent to the panel.
      assert.deepEqual(config.current.controls.ssh, [{ id: 'mac_studio', host: '127.0.0.1', username: 'me', name: 'mac_studio', iina: false, infuse: false, screens: [] }]);
      assert.equal(JSON.stringify(config.current).includes('nope'), false);
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('an xCommand reaches the device as written', async () => {
    const { config, controls } = await controlsWith(YAML);
    try {
      await waitFor(() => controls.roomosSnapshot()[0]?.reachable, 'connected');
      device.commands.length = 0;
      assert.equal(await controls.press('vol_up'), null);
      assert.deepEqual(device.commands, [{ path: 'Audio/Volume/Increase', params: { Steps: 5 } }]);
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('a multi-step key carries on past a failure and reports it', async () => {
    const { config, controls, appleTvCalls } = await controlsWith(YAML);
    try {
      await waitFor(() => controls.roomosSnapshot()[0]?.reachable, 'connected');
      device.commands.length = 0;
      const result = await controls.press('shut_down');
      // The bedroom Apple TV is not configured: that step fails...
      assert.equal(result, 'Apple TV is not configured');
      // ...and every step after it still ran.
      assert.deepEqual(
        device.commands.map((c) => c.path),
        ['Presentation/Stop', 'Standby/Halfwake'],
      );
      assert.deepEqual(appleTvCalls.map((c) => c.device), ['bedroom_apple_tv', 'office_apple_tv']);
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('an SSH step with no credential says which variable to set', async () => {
    const { config, controls } = await controlsWith(YAML);
    try {
      assert.match(await controls.press('caffeinate'), /SSH_KEY_FILE_MAC_STUDIO/);
    } finally {
      controls.stop();
      config.close();
    }
  });
});

describe('a volume control', () => {
  const YAML = `
version: 1
controls:
  pollSeconds: 0
  roomos:
    - { id: rkm, name: Room Kit Mini, host: "127.0.0.1:${PORT}", username: panel }
  pages:
    - id: room
      name: Room
      items:
        - { id: rkm_volume, volume: rkm, name: Room Kit Mini }
        - { id: not_volume, name: Wake, roomos: rkm, command: Standby Deactivate }
`;

  async function controlsWith() {
    const path = join(dir, `volume-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(path, YAML);
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const pushes = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: (devices) => pushes.push(devices),
      roomosPassword: () => 'secret',
      appleTvCommand: async () => null,
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(dir, 'ssh-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(dir, 'tv-keys.json'),
    });
    return { config, controls, pushes };
  }

  test('parses as a control, not a button', async () => {
    const { config, controls } = await controlsWith();
    try {
      assert.deepEqual(config.current.controls.pages[0].items[0], {
        type: 'volume',
        id: 'rkm_volume',
        device: 'rkm',
        name: 'Room Kit Mini',
      });
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('reports the level and mute the device reports, and follows it', async () => {
    device.setVolumeLocally(40, false);
    const { config, controls, pushes } = await controlsWith();
    try {
      await waitFor(() => pushes.at(-1)?.[0]?.volume === 40, 'the level on connect');
      assert.equal(pushes.at(-1)[0].muted, false);
      // Changed on the device itself.
      device.setVolumeLocally(55, true);
      await waitFor(
        () => pushes.at(-1)?.[0]?.volume === 55 && pushes.at(-1)[0].muted === true,
        'the device-side change',
      );
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('sets a clamped level, and mutes explicitly', async () => {
    device.setVolumeLocally(40, false);
    const { config, controls, pushes } = await controlsWith();
    try {
      await waitFor(() => pushes.at(-1)?.[0]?.reachable, 'connected');
      device.commands.length = 0;

      assert.equal(await controls.roomosVolume('rkm_volume', 'level', 72.4), null);
      assert.equal(await controls.roomosVolume('rkm_volume', 'level', 180), null);
      assert.equal(await controls.roomosVolume('rkm_volume', 'mute'), null);
      assert.deepEqual(device.commands, [
        { path: 'Audio/Volume/Set', params: { Level: 72 } },
        { path: 'Audio/Volume/Set', params: { Level: 100 } },
        { path: 'Audio/Volume/Mute', params: {} },
      ]);
      await waitFor(() => pushes.at(-1)?.[0]?.muted === true, 'mute read back');
    } finally {
      device.setVolumeLocally(40, false);
      controls.stop();
      config.close();
    }
  });

  test('refuses an item that is not a volume control', async () => {
    const { config, controls } = await controlsWith();
    try {
      device.commands.length = 0;
      assert.equal(await controls.roomosVolume('not_volume', 'level', 10), 'Unknown control');
      assert.equal(await controls.roomosVolume('rkm', 'mute'), 'Unknown control');
      assert.equal(device.commands.length, 0);
    } finally {
      controls.stop();
      config.close();
    }
  });
});

describe('a device switched off in Settings', () => {
  test('closes its connection, refuses its controls, and reconnects when switched back on', async () => {
    // Its own directory: the switch is persisted beside the YAML, and must
    // not leak into the other tests' configs.
    const own = await mkdtemp(join(tmpdir(), 'roomos-switch-'));
    const path = join(own, 'dashboard.yaml');
    await writeFile(path, `
version: 1
controls:
  roomos:
    - { id: rkm, name: Room Kit Mini, host: "127.0.0.1:${PORT}", username: panel }
  pages:
    - id: room
      name: Room
      items:
        - { id: rkm_volume, volume: rkm, name: Room Kit Mini }
        - { id: wake, name: Wake, roomos: rkm, command: Standby Deactivate }
        - { id: hook, name: Hook, webhook: x }
`);
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const pushes = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: (devices) => pushes.push(devices),
      roomosPassword: () => 'secret',
      appleTvCommand: async () => null,
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(own, 'ssh-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(own, 'tv-keys.json'),
    });
    // As server/src/index.ts wires it.
    config.onChange(() => controls.reload());
    try {
      await waitFor(() => pushes.at(-1)?.[0]?.reachable, 'connected');

      assert.equal(config.setDeviceEnabled('rkm', false), null);
      assert.deepEqual(pushes.at(-1), [], 'no device is reported once it is off');
      assert.deepEqual(controls.roomosSnapshot(), []);
      device.commands.length = 0;
      assert.equal(await controls.press('wake'), 'Unknown button');
      assert.equal(await controls.roomosVolume('rkm_volume', 'level', 10), 'Unknown control');
      assert.equal(device.commands.length, 0, 'nothing reaches a device that is off');

      assert.equal(config.setDeviceEnabled('rkm', true), null);
      await waitFor(() => pushes.at(-1)?.[0]?.reachable, 'reconnected');
      assert.equal(await controls.press('wake'), null);
      assert.deepEqual(device.commands.at(-1), { path: 'Standby/Deactivate', params: {} });
    } finally {
      controls.stop();
      config.close();
      await rm(own, { recursive: true, force: true });
    }
  });
});

describe('a multi-device key', () => {
  /*
   * "Office Power" and "Shut Down" drive five or six devices, and each one can
   * take a second or more to answer. Run one after another they added up; run
   * together the key takes as long as its slowest device.
   */
  const DELAY = 150;
  const YAML = `
version: 1
controls:
  pollSeconds: 0
  pages:
    - id: room
      name: Room
      items:
        - id: power
          name: Office Power
          actions:
            - { appletv: a, action: power_on }
            - { appletv: b, action: power_on }
            - { appletv: a, action: menu }
            - { appletv: c, action: power_on }
        - id: shut_down
          name: Shut Down Office
          actions:
            - { appletv: a, action: power_off }
            - { wait: 10 }
            - { appletv: b, action: power_off }
`;

  async function controlsWith() {
    const path = join(dir, `lanes-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(path, YAML);
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const calls = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: () => {},
      roomosPassword: () => 'secret',
      appleTvCommand: async (device, op) => {
        calls.push({ device, op, at: 'start' });
        await new Promise((r) => setTimeout(r, DELAY));
        calls.push({ device, op, at: 'end' });
        return device === 'c' ? 'C is not answering' : null;
      },
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(dir, 'ssh-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(dir, 'tv-keys.json'),
    });
    return { config, controls, calls };
  }

  test('drives different devices at once, one device in order', async () => {
    const { config, controls, calls } = await controlsWith();
    try {
      const started = Date.now();
      assert.equal(await controls.press('power'), 'C is not answering');
      const took = Date.now() - started;
      // Device a has two steps, so two delays; b and c overlap with them.
      // That a's steps ran one after the other is shown by the order below,
      // not by timing: a timer may fire a millisecond early.
      assert.ok(took < DELAY * 3, `took ${took}ms, expected the devices to overlap`);
      const a = calls.filter((c) => c.device === 'a').map((c) => `${c.op}:${c.at}`);
      assert.deepEqual(a, ['power_on:start', 'power_on:end', 'menu:start', 'menu:end']);
    } finally {
      controls.stop();
      config.close();
    }
  });

  test('a leftover wait holds nothing back', async () => {
    const { config, controls, calls } = await controlsWith();
    try {
      const started = Date.now();
      assert.equal(await controls.press('shut_down'), null);
      assert.ok(Date.now() - started < DELAY * 2, 'both devices started at once, no 10 second pause');
      assert.deepEqual(
        calls.filter((c) => c.at === 'start').map((c) => c.device),
        ['a', 'b'],
      );
    } finally {
      controls.stop();
      config.close();
    }
  });
});
