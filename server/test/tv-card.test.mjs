import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as netCreateServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { WebSocket } from 'ws';
import { MockWebosTv } from './mock-webos.mjs';

/**
 * A `tv:` card, end to end: a real backend, a mock LG television it is
 * already paired with, and a WebSocket client standing in for the panel.
 *
 * What the card needs from the backend is what a display card gets: the
 * set's power as the set reports it, pushed when it changes, and a way to
 * turn it on and off that is no wider than a key — the television's own
 * derived `on` and `off` actions.
 *
 *   node --test server/test/tv-card.test.mjs
 */

const SERVER = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const TOKEN = 'tv-card-test-token';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = netCreateServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

let dir;
let tv;
let backend;
let ws;
let hello = null;
let tvs = [];
const errors = [];
let seq = 0;

function press(button) {
  seq += 1;
  ws.send(JSON.stringify({ t: 'control', id: seq, button }));
  return seq;
}

const office = () => tvs.find((t) => t.id === 'office_lg');

before(async () => {
  const [tvPort, panelPort] = [await freePort(), await freePort()];
  tv = new MockWebosTv(tvPort);
  await tv.start();

  dir = await mkdtemp(join(tmpdir(), 'navigator-tv-card-'));
  const host = `127.0.0.1:${tvPort}`;
  await writeFile(join(dir, 'dashboard.yaml'), `
version: 1
controls:
  tvs:
    - id: office_lg
      name: LG
      host: ${host}
      mac: a8:23:fe:00:11:22
      broadcast: 127.0.0.1
      inputs:
        - { source: HDMI_2, name: Laptop }
  pages:
    - id: office
      name: Office
      items:
        - { tv: office_lg, name: LG TV }
        - { name: Laptop, tv: office_lg, input: HDMI_2 }
`, 'utf8');
  // Paired already: a set that has to be paired puts a prompt on its screen,
  // which is a different test (webos.test.mjs).
  await writeFile(join(dir, 'tv-keys.json'), JSON.stringify({ [host]: tv.clientKey }), 'utf8');

  backend = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(panelPort),
      HOST: '127.0.0.1',
      PANEL_TOKEN: TOKEN,
      CONFIG_PATH: join(dir, 'dashboard.yaml'),
      HA_URL: '',
      HA_TOKEN: '',
      IMMICH_URL: '',
      IMMICH_API_KEY: '',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  backend.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));

  await waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${panelPort}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 'the backend to listen');

  ws = new WebSocket(`ws://127.0.0.1:${panelPort}/ws?t=${TOKEN}`);
  ws.on('message', (data) => {
    const msg = JSON.parse(String(data));
    if (msg.t === 'hello') {
      hello = msg;
      tvs = msg.tvs;
    } else if (msg.t === 'tvs') {
      tvs = msg.tvs;
    } else if (msg.t === 'error') {
      errors.push(msg);
    }
  });
  await waitFor(() => hello !== null, 'hello');
});

after(async () => {
  ws?.close();
  if (backend && backend.exitCode === null) {
    backend.kill('SIGKILL');
    await new Promise((r) => {
      backend.once('exit', r);
      setTimeout(r, 3000);
    });
  }
  await tv?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('a tv: card', () => {
  test('arrives as a card, beside a key on the same set', () => {
    const [card, key] = hello.config.controls.pages[0].items;
    assert.equal(card.type, 'tv');
    assert.equal(card.tv, 'office_lg');
    assert.equal(card.name, 'LG TV');
    assert.equal(key.type, 'button');
  });

  test('is told the set is on, as the set says, without anybody pressing anything', async () => {
    await waitFor(() => office()?.power === true, 'power: true from the set');
  });

  test('turns the set off with its own off action, and says so at once', async () => {
    const before = tv.commands.length;
    const ref = press('@tv:office_lg:off');
    // What the real set does: Quick Start+ keeps the socket, in standby. Set
    // now, so the backend's own periodic check cannot read it as on again.
    tv.powerState = 'Active Standby';
    await waitFor(() => office()?.power === false, 'power: false');
    assert.ok(
      tv.commands.slice(before).some((c) => c.uri === 'ssap://system/turnOff'),
      'the set was told to turn off',
    );
    await sleep(100);
    assert.equal(errors.find((e) => e.ref === ref), undefined, 'and nothing was refused');
  });

  test('turns it back on, and is on only once the set says so', async () => {
    const ref = press('@tv:office_lg:on');
    // Asleep: the backend sends magic packets and waits for the set to answer.
    await sleep(600);
    assert.equal(office()?.power, false, 'still off while the set has not woken');

    tv.powerState = 'Active';
    await waitFor(() => office()?.power === true, 'power: true once it woke');
    await sleep(100);
    assert.equal(errors.find((e) => e.ref === ref), undefined, 'and nothing was refused');
  });

  test('the card is not a key: its id presses nothing', async () => {
    const card = hello.config.controls.pages[0].items[0];
    const ref = press(card.id);
    const error = await waitFor(() => errors.find((e) => e.ref === ref), 'a refusal');
    assert.match(error.message, /Not a button/);
  });

  test('nor does the card the layout editor adds', async () => {
    const before = tv.commands.length;
    const ref = press('@tv:office_lg:card');
    const error = await waitFor(() => errors.find((e) => e.ref === ref), 'a refusal');
    assert.match(error.message, /Unknown button/);
    // The backend's own background checks may ask questions meanwhile; what
    // must not appear is anything that changes the set.
    const changes = tv.commands
      .slice(before)
      .filter((c) => /turnOff|turnOnScreen|switchInput|launch/.test(c.uri));
    assert.deepEqual(changes, [], 'and nothing that changes the set was sent');
  });
});
