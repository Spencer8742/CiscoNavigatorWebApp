import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigStore, Controls } from '../dist/testkit.js';
import { MockWebosTv } from './mock-webos.mjs';

/**
 * What the device drivers do with a device that was added in Settings.
 *
 * An added device is driven exactly as one from dashboard.yaml, with one
 * difference that matters: its address came from a panel, so a secret meant
 * for the addresses written in the file is never sent to it.
 *
 *   node --test server/test/device-added-drivers.test.mjs
 */

const TV_PORT = 19869;

async function house(yaml) {
  const dir = await mkdtemp(join(tmpdir(), 'navigator-drivers-'));
  const path = join(dir, 'dashboard.yaml');
  await writeFile(path, yaml, 'utf8');
  const config = new ConfigStore(path);
  assert.equal(await config.load(), true);
  const pins = [];
  const tvPushes = [];
  const controls = new Controls({
    getConfig: () => config.current,
    haUrl: '',
    callService: async () => null,
    getEntity: () => null,
    onLights: () => {},
    onTvs: (tvs) => tvPushes.push(tvs),
    onRoomos: () => {},
    onDisplays: () => {},
    mdcPin: (id, own) => {
      pins.push([id, own === true]);
      return '';
    },
    roomosPassword: () => '',
    appleTvCommand: async () => null,
    sshCredential: async () => ({}),
    sshKnownHostsFile: join(dir, 'ssh-known-hosts.json'),
    hasPanels: () => false,
    tvKeyFile: join(dir, 'tv-keys.json'),
  });
  config.onChange(() => controls.reload());
  return {
    config,
    controls,
    pins,
    tvPushes,
    close: async () => {
      controls.stop?.();
      config.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('a display added in Settings', () => {
  test('is only ever offered a PIN set for it by name, never the one every display shares', async () => {
    const h = await house(`
version: 1
controls:
  displays:
    - { id: room, name: Room, host: "127.0.0.1:1" }
`);
    try {
      assert.deepEqual(h.pins, [['room', false]], 'the file\'s display may use the shared PIN');
      h.pins.length = 0;
      const added = h.config.addDevice('display', 'Wall Display', 'localhost', { displayId: 1 });
      assert.equal(added.id, 'wall_display');
      assert.deepEqual(h.pins.filter(([id]) => id === 'wall_display'), [['wall_display', true]]);
      assert.deepEqual(h.controls.displaySnapshot().map((d) => d.id), ['room', 'wall_display']);
    } finally {
      await h.close();
    }
  });
});

describe('pairing a television from Settings', () => {
  test('puts its prompt up, and every panel hears once it is paired', async () => {
    const set = new MockWebosTv(TV_PORT);
    set.requirePrompt = true;
    await set.start();
    const h = await house(`
version: 1
controls:
  tvs:
    - { id: den, name: Den TV, host: "127.0.0.1:${TV_PORT}" }
`);
    try {
      assert.equal(h.controls.tvSnapshot()[0].paired, false);
      assert.equal(set.registrations.length, 0, 'nothing connects to an unpaired set unasked');

      assert.equal(await h.controls.pairTv('den'), null);
      assert.equal(set.registrations.length, 1);
      assert.equal(h.controls.tvSnapshot()[0].paired, true);
      assert.equal(h.tvPushes.at(-1)[0].paired, true, 'panels were told');

      assert.equal(await h.controls.pairTv('nowhere'), 'No such television');
    } finally {
      await h.close();
      await set.stop();
    }
  });
});
