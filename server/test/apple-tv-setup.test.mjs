import { test, describe, after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { AppleTvBridge, AppleTvSetup, ConfigStore, Hub, cleanName, validHost } from '../dist/testkit.js';

/**
 * Apple TVs added from Settings instead of written in dashboard.yaml.
 *
 * What has to hold: the YAML is never written to and always wins; an Apple
 * TV added here behaves exactly as one from the file (same list, same
 * change notification); and a panel can only add an address the BACKEND
 * found answering as an Apple TV — it never gets to name one to connect to.
 *
 *   node --test server/test/apple-tv-setup.test.mjs
 */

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
  const setup = new AppleTvSetup({
    discover: async (host) => {
      searches.push(host ?? null);
      return { found: host ? network.filter((tv) => tv.address === host) : network, error: null };
    },
    appleTvs: () => config.current.controls.appleTvs,
    add: (name, host) => config.addAppleTv(name, host),
    rename: (id, name) => config.renameAppleTv(id, name),
    remove: (id) => config.removeAppleTv(id),
    now: () => clock,
  });
  return {
    dir,
    path,
    config,
    setup,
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
      const result = await h.setup.handle({ op: 'find' });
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
      await h.setup.handle({ op: 'find' });
      const result = await h.setup.handle({ op: 'add', address: '192.0.2.20', name: '  Living   Room ' });
      assert.deepEqual(result, { op: 'add', device: 'living_room' });
      assert.deepEqual(h.appleTvs(), [
        { id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] },
        { id: 'living_room', name: 'Living Room', host: '192.0.2.20', shortcuts: [], added: true },
      ]);
      assert.deepEqual(h.changes, [['office', 'living_room']], 'listeners heard, as after an edit to the file');

      assert.deepEqual(await h.stored(), {
        version: 1,
        appleTvs: [{ id: 'living_room', name: 'Living Room', host: '192.0.2.20' }],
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
      await assert.rejects(h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' }), /Search/);
      await h.setup.handle({ op: 'find' });
      // An address the search did not return is still not one.
      await assert.rejects(h.setup.handle({ op: 'add', address: '192.0.2.99', name: 'Elsewhere' }), /Search/);
      // And what a search returned goes stale.
      h.wait(16 * 60_000);
      await assert.rejects(h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' }), /Search/);
      assert.equal(h.appleTvs().length, 1);
      assert.deepEqual(h.changes, []);

      await h.setup.handle({ op: 'find' });
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      assert.equal(h.appleTvs().length, 2);
    } finally {
      await h.close();
    }
  });

  test('an address that was typed is looked at by the backend first', async () => {
    const h = await house();
    try {
      const result = await h.setup.handle({ op: 'find', host: ' 192.0.2.30 ' });
      assert.deepEqual(result.found.map((tv) => tv.address), ['192.0.2.30']);
      assert.deepEqual(h.searches, ['192.0.2.30']);
      await h.setup.handle({ op: 'add', address: '192.0.2.30', name: 'Bedroom' });
      assert.deepEqual(h.appleTvs().map((tv) => tv.id), ['office', 'bedroom']);

      // Nothing answered there, so there is nothing to add there.
      assert.deepEqual((await h.setup.handle({ op: 'find', host: '192.0.2.77' })).found, []);
      await assert.rejects(h.setup.handle({ op: 'add', address: '192.0.2.77', name: 'Nothing' }), /Search/);

      // And only a bare address is ever passed on to be looked at.
      for (const host of ['http://192.0.2.30', '192.0.2.30/24', '192.0.2.30:7000', 'a b', '--help', '-x', 'a..b', '']) {
        if (host === '') continue; // no address is a search of the network
        await assert.rejects(h.setup.handle({ op: 'find', host }), /not an address/, host);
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
      await h.setup.handle({ op: 'find' });
      assert.deepEqual(
        await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' }),
        { op: 'add', device: 'living_room_2' },
      );
      assert.deepEqual(
        await h.setup.handle({ op: 'add', address: '192.0.2.30', name: 'Living Room!' }),
        { op: 'add', device: 'living_room_3' },
      );

      assert.deepEqual(
        await h.setup.handle({ op: 'rename', device: 'living_room_2', name: 'Den' }),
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
      await h.setup.handle({ op: 'find' });
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      await assert.rejects(
        h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room Again' }),
        /Living Room is already at that address/,
      );
      // Nor one the file already lists.
      await assert.rejects(
        h.setup.handle({ op: 'add', address: '192.0.2.10', name: 'Office Again' }),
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
      await assert.rejects(h.setup.handle({ op: 'rename', device: 'office', name: 'Study' }), /dashboard\.yaml/);
      await assert.rejects(h.setup.handle({ op: 'remove', device: 'office' }), /dashboard\.yaml/);
      await assert.rejects(h.setup.handle({ op: 'remove', device: 'nowhere' }), /not added in Settings/);
      assert.deepEqual(h.appleTvs(), [{ id: 'office', name: 'Office', host: '192.0.2.10', shortcuts: [] }]);
      assert.deepEqual(h.changes, []);
    } finally {
      await h.close();
    }
  });

  test('removing one takes it away, for every listener and from the file beside the YAML', async () => {
    const h = await house();
    try {
      await h.setup.handle({ op: 'find' });
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' });
      assert.deepEqual(await h.setup.handle({ op: 'remove', device: 'living_room' }), {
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
      await h.setup.handle({ op: 'find' });
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Living Room' });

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
      await h.setup.handle({ op: 'find' });
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Den' });

      // The file now uses `den` for a different Apple TV, so the one added in
      // Settings is no longer in use — and is not on any list to remove.
      await writeFile(h.path, `${YAML}    - { id: den, name: Den, host: 192.0.2.50 }\n`, 'utf8');
      assert.equal(await h.config.load(), true);
      assert.deepEqual(h.appleTvs().map((tv) => [tv.id, tv.host]), [['office', '192.0.2.10'], ['den', '192.0.2.50']]);

      assert.deepEqual(
        await h.setup.handle({ op: 'add', address: '192.0.2.20', name: 'Den' }),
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
      await h.setup.handle({ op: 'find' });
      await assert.rejects(h.setup.handle({ op: 'add', address: '192.0.2.20', name: '   ' }), /name/);
      await h.setup.handle({ op: 'add', address: '192.0.2.20', name: `Living\nRoom ${'x'.repeat(80)}` });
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
        null, 3, 'find', [], {}, { op: 'explode' },
        { op: 'find', host: 7 },
        { op: 'add', address: '192.0.2.20' },
        { op: 'add', address: 7, name: 'x' },
        { op: 'rename', device: 'office' },
        { op: 'remove' },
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
      const [a, b] = await Promise.all([h.setup.handle({ op: 'find' }), h.setup.handle({ op: 'find' })]);
      assert.deepEqual(a, b);
      assert.deepEqual(h.searches, [null]);
      await h.setup.handle({ op: 'find' });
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

describe('the hub passes Apple TV setup through', async () => {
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
    onAppleTvSetup: async (request) => {
      requests.push(request);
      if (request?.op === 'find') return { op: 'find', found: [] };
      throw new Error('Search for the Apple TV again, then add it');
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

    ws.send(JSON.stringify({ t: 'apple-tv-setup', id: 5, request: { op: 'find' } }));
    assert.deepEqual(await next((m) => m.t === 'apple-tv-setup'), {
      t: 'apple-tv-setup',
      ref: 5,
      result: { op: 'find', found: [] },
    });

    ws.send(JSON.stringify({ t: 'apple-tv-setup', id: 6, request: { op: 'add', address: '192.0.2.9', name: 'x' } }));
    const refused = await next((m) => m.t === 'error' && m.ref === 6);
    assert.equal(refused.code, 'apple_tv_setup_failed');
    assert.match(refused.message, /Search/);

    // Whatever arrives as the request is handed on as it came, to be checked
    // where the rules are.
    ws.send(JSON.stringify({ t: 'apple-tv-setup', id: 7 }));
    assert.ok(await next((m) => m.t === 'error' && m.ref === 7));
    assert.deepEqual(requests, [{ op: 'find' }, { op: 'add', address: '192.0.2.9', name: 'x' }, undefined]);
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
