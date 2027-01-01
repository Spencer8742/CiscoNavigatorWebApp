import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AppleTvBridge, swipeBridgeRequest, touchBridgeRequest } from '../dist/testkit.js';

describe('Apple TV swipe bridge protocol', () => {
  it('does not let fields from the browser message overwrite the Python request type', () => {
    const browserMessage = {
      t: 'apple-tv-swipe',
      id: 41,
      appleTv: 'living-room',
      startX: 100,
      startY: 200,
      endX: 800,
      endY: 200,
      durationMs: 350,
    };

    assert.deepEqual(swipeBridgeRequest('living-room', browserMessage), {
      t: 'swipe',
      device: 'living-room',
      startX: 100,
      startY: 200,
      endX: 800,
      endY: 200,
      durationMs: 350,
    });
  });
});

describe('Apple TV touch bridge protocol', () => {
  const step = { t: 'apple-tv-touch', id: 7, appleTv: 'living-room', phase: 'move', x: 420, y: 510, at: 48.5 };

  it('passes on a step of a touch, and nothing else of the message it came in', () => {
    assert.deepEqual(touchBridgeRequest('living-room', { ...step, device: 'kitchen', op: 'power_off' }), {
      t: 'touch',
      device: 'living-room',
      phase: 'move',
      x: 420,
      y: 510,
      at: 48.5,
    });
  });

  it('turns down what is not a step of a touch', () => {
    for (const bad of [
      { phase: 'press' },
      { x: 1001 },
      { y: -1 },
      { x: 420.5 },
      { x: '420' },
      { at: -1 },
      { at: Number.NaN },
      { at: Number.POSITIVE_INFINITY },
      { at: '48' },
    ]) {
      assert.equal(touchBridgeRequest('living-room', { ...step, ...bad }), null, JSON.stringify(bad));
    }
  });
});

/*
 * The supervisor around the Python bridge, with the bridge swapped out.
 * `PYTHON` picks the interpreter, so pointing it at a missing file or a small
 * script stands in for the failures that matter here: an image without
 * python3, a bridge that stops reading its stdin, and one that dies on start.
 */
describe('Apple TV bridge supervisor', () => {
  const DEVICE = { id: 'living-room', name: 'Living room', host: '10.0.0.10', shortcuts: [] };
  let dir;
  let bridge;
  const python = process.env.PYTHON;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'apple-tv-supervisor-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    bridge?.stop();
    bridge = undefined;
    if (python === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = python;
  });

  function script(name, body) {
    const file = join(dir, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
    return file;
  }

  it('answers at once, and stays up, when there is no python3 to start', { timeout: 5000 }, async () => {
    // ENOENT arrives as 'error' and 'close', never 'exit'. Waiting for an
    // exit left the dead child in place, and every press waited forty
    // seconds for "did not respond".
    process.env.PYTHON = join(dir, 'no-such-python3');
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([DEVICE]);
    await delay(200);

    const started = Date.now();
    const error = await bridge.command('living-room', 'play');
    assert.match(error ?? '', /restarting|stopped/);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
  });

  it('survives a bridge that stops reading its requests', { timeout: 5000 }, async () => {
    // Writing to a pipe nobody reads fails with EPIPE, on stdin rather than
    // on the child — an unhandled 'error' that used to take the server down.
    process.env.PYTHON = script('deaf.sh', '#!/bin/sh\nexec 0<&-\nexec sleep 30\n');
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([DEVICE]);
    await delay(300);

    const started = Date.now();
    const error = await bridge.command('living-room', 'play');
    assert.match(error ?? '', /restarting|stopped/);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
  });

  it('restarts a bridge that died, and answers through the new one', { timeout: 10_000 }, async () => {
    const runs = join(dir, 'runs');
    writeFileSync(runs, '');
    process.env.FAKE_BRIDGE_RUNS = runs;
    // Dies on its first start, as a bridge missing pyatv would; answers every
    // request after that.
    const fake = script('fake-bridge.mjs', `
      import { appendFileSync, readFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const runs = process.env.FAKE_BRIDGE_RUNS;
      const first = readFileSync(runs, 'utf8').length === 0;
      appendFileSync(runs, 'x');
      if (first) {
        console.error("ModuleNotFoundError: No module named 'pyatv'");
        process.exit(1);
      }
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id } = JSON.parse(line);
        process.stdout.write(JSON.stringify({ t: 'response', id, ok: true }) + '\\n');
      });
    `);
    process.env.PYTHON = script('fake-python.sh', `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([DEVICE]);

    const deadline = Date.now() + 8000;
    let error = 'not tried';
    while (Date.now() < deadline) {
      error = await bridge.command('living-room', 'play');
      if (error === null) break;
      await delay(100);
    }
    assert.equal(error, null);
    assert.equal(readFileSync(runs, 'utf8'), 'xx');
  });

  it('waits for a touch to start and for nothing after that', { timeout: 10_000 }, async () => {
    const seen = join(dir, 'seen');
    writeFileSync(seen, '');
    process.env.FAKE_BRIDGE_SEEN = seen;
    // Keeps what it is sent, and answers only a start — late, the way a real
    // one does when the Apple TV takes its time.
    const fake = script('touch-bridge.mjs', `
      import { appendFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', (line) => {
        const message = JSON.parse(line);
        if (message.t !== 'touch') {
          process.stdout.write(JSON.stringify({ t: 'response', id: message.id, ok: true }) + '\\n');
          return;
        }
        appendFileSync(process.env.FAKE_BRIDGE_SEEN, line + '\\n');
        if (message.phase !== 'start') return;
        setTimeout(() => {
          const refused = message.x === 999;
          process.stdout.write(JSON.stringify({
            t: 'response', id: message.id, ok: !refused, ...(refused ? { error: 'Swipe again.' } : {}),
          }) + '\\n');
        }, 400);
      });
    `);
    process.env.PYTHON = script('touch-python.sh', `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([DEVICE]);
    await delay(300);

    const began = Date.now();
    const start = bridge.touch('living-room', { phase: 'start', x: 100, y: 500, at: 12 });
    const moves = await Promise.all([
      bridge.touch('living-room', { phase: 'move', x: 300, y: 500, at: 28 }),
      bridge.touch('living-room', { phase: 'move', x: 500, y: 500, at: 44 }),
      bridge.touch('living-room', { phase: 'end', x: 700, y: 500, at: 60 }),
    ]);
    assert.deepEqual(moves, [null, null, null]);
    assert.ok(Date.now() - began < 300, 'a move does not wait behind the start it follows');
    assert.equal(await start, null);

    assert.equal(await bridge.touch('living-room', { phase: 'start', x: 999, y: 500, at: 0 }), 'Swipe again.');
    assert.equal(await bridge.touch('living-room', { phase: 'move', x: 2000, y: 500, at: 0 }), 'Apple TV touch is invalid');
    assert.equal(await bridge.touch('kitchen', { phase: 'start', x: 1, y: 1, at: 0 }), 'Apple TV is not configured');

    const lines = readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => [line.phase, line.x, 'id' in line]),
      [['start', 100, true], ['move', 300, false], ['move', 500, false], ['end', 700, false], ['start', 999, true]],
      'in the order they were given, and only a start asks for an answer',
    );
  });
});

/*
 * Links, seeks, skips and the app list, on the Node side of the bridge.
 *
 * The backend composes every link it opens, and this is the last place a
 * malformed one can be stopped before it is a line of the bridge's protocol;
 * a position or a skip out of range, likewise. Nothing would say so if that
 * check went: the bridge checks again, and the tests of the bridge would
 * still pass. And a link is the one request whose failures are not all alike
 * — "refused" and "nobody knows whether it opened" arrive as the same
 * ok: false, told apart by one key that is easy to drop on the way through.
 */
describe('Apple TV links, seeks and skips', () => {
  const DEVICE = { id: 'living-room', name: 'Living room', host: '10.0.0.10', shortcuts: [] };
  const BEDROOM = { id: 'bedroom', name: 'Bedroom', host: '10.0.0.11', shortcuts: [] };
  const ZUNO = { id: 'com.ellisn.Zuno', name: 'Zuno' };
  const UNSURE = 'Living room did not confirm the link. It may still have opened: look at the television.';
  let dir;
  let seen;
  let bridge;
  const python = process.env.PYTHON;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'apple-tv-links-'));
    seen = join(dir, 'seen');
    process.env.FAKE_BRIDGE_SEEN = seen;
    // Keeps what it is asked, and answers a link by how the link ends.
    const fake = join(dir, 'link-bridge.mjs');
    writeFileSync(fake, `
      import { appendFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const say = (reply) => process.stdout.write(JSON.stringify({ t: 'response', ...reply }) + '\\n');
      createInterface({ input: process.stdin }).on('line', (line) => {
        const message = JSON.parse(line);
        const { id } = message;
        if (message.t === 'configure') return say({ id, ok: true });
        appendFileSync(process.env.FAKE_BRIDGE_SEEN, line + '\\n');
        if (message.t === 'launch-url') {
          if (message.url.endsWith('refused')) return say({ id, ok: false, error: 'Living room did not accept the link.' });
          if (message.url.endsWith('unsure')) return say({ id, ok: false, unsure: true, error: ${JSON.stringify(UNSURE)} });
          if (message.url.endsWith('silent')) return undefined;
          if (message.url.endsWith('die')) process.exit(1);
        }
        if (message.t === 'apps') {
          // An answer with no list in it, from one of the two.
          if (message.device === 'bedroom') return say({ id, ok: true });
          return say({
            id,
            ok: true,
            apps: [
              { id: 'com.ellisn.Zuno', name: 'Zuno' },
              'com.example.bare',
              null,
              { id: 'com.example.nameless' },
              { id: 7, name: 'Seven' },
              { id: '', name: 'Nothing' },
              { id: 'com.plexapp.plex', name: 'Plex', extra: true },
            ],
          });
        }
        return say({ id, ok: true });
      });
    `);
    const wrapper = join(dir, 'link-python.sh');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    process.env.PYTHON = wrapper;
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_BRIDGE_SEEN;
    if (python === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = python;
  });
  afterEach(() => {
    bridge?.stop();
    bridge = undefined;
  });

  /** A bridge with two Apple TVs, and the fake behind it up and listening. */
  async function started() {
    writeFileSync(seen, '');
    bridge = new AppleTvBridge(join(dir, 'storage.json'), () => {});
    bridge.configure([DEVICE, BEDROOM]);
    await delay(300);
    return bridge;
  }

  /** What the fake was asked, oldest first, without the ids Node numbered them with. */
  const asked = () => readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((line) => {
    const { id: _id, ...request } = JSON.parse(line);
    return request;
  });

  it('turns down what is not a link, a position or a skip, and asks the bridge for none of it', { timeout: 5000 }, async () => {
    await started();

    for (const url of [
      '',
      'zuno:play',
      'ratingKey=123',
      'Zuno://play',
      ' zuno://play',
      'zuno://search?q=two words',
      'zuno://play\n',
      'zuno://play\u007f',
      `zuno://${'a'.repeat(1018)}`,
      42,
      null,
      undefined,
    ]) {
      assert.deepEqual(
        await bridge.openUrl('living-room', url, ZUNO),
        { error: 'That link is invalid', unsure: false },
        JSON.stringify(url),
      );
    }
    for (const seconds of [-1, 172_801, Number.NaN, Number.POSITIVE_INFINITY, '60', null]) {
      assert.equal(await bridge.seek('living-room', seconds), 'Apple TV position is invalid', String(seconds));
    }
    for (const seconds of [0, 0.5, -0.5, 3601, -3601, Number.NaN, Number.NEGATIVE_INFINITY, '30', null]) {
      assert.equal(await bridge.skipBy('living-room', seconds), 'Apple TV skip is invalid', String(seconds));
    }

    assert.deepEqual(await bridge.openUrl('kitchen', 'zuno://play?ratingKey=1', ZUNO), {
      error: 'Apple TV is not configured', unsure: false,
    });
    assert.equal(await bridge.seek('kitchen', 60), 'Apple TV is not configured');
    assert.equal(await bridge.skipBy('kitchen', 30), 'Apple TV is not configured');
    assert.equal(await bridge.apps('kitchen'), 'Apple TV is not configured');

    assert.deepEqual(asked(), []);
  });

  it('asks the bridge for a link, a position and a skip, each in its own request', { timeout: 5000 }, async () => {
    await started();
    const longest = `zuno://${'a'.repeat(1017)}`;

    assert.deepEqual(await bridge.openUrl('living-room', 'zuno://play?ratingKey=123', ZUNO), { error: null, unsure: false });
    assert.deepEqual(await bridge.openUrl('living-room', longest, ZUNO), { error: null, unsure: false });
    assert.equal(await bridge.seek('living-room', 754.6), null);
    assert.equal(await bridge.seek('living-room', 0), null);
    assert.equal(await bridge.skipBy('living-room', -30), null);

    assert.deepEqual(asked(), [
      { t: 'launch-url', device: 'living-room', url: 'zuno://play?ratingKey=123', app: 'com.ellisn.Zuno', name: 'Zuno' },
      { t: 'launch-url', device: 'living-room', url: longest, app: 'com.ellisn.Zuno', name: 'Zuno' },
      { t: 'set-position', device: 'living-room', position: 754.6 },
      { t: 'set-position', device: 'living-room', position: 0 },
      { t: 'skip', device: 'living-room', seconds: -30 },
    ]);
  });

  it('tells a link the Apple TV refused from one nobody can vouch for', { timeout: 5000 }, async () => {
    await started();

    assert.deepEqual(await bridge.openUrl('living-room', 'zuno://refused', ZUNO), {
      error: 'Living room did not accept the link.', unsure: false,
    });
    assert.deepEqual(await bridge.openUrl('living-room', 'zuno://unsure', ZUNO), { error: UNSURE, unsure: true });
  });

  it('is unsure about a link the bridge never answered', { timeout: 5000 }, async (t) => {
    await started();

    // Forty seconds, which is DEVICE_TIMEOUT, without the wait.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = bridge.openUrl('living-room', 'zuno://silent', ZUNO);
    t.mock.timers.tick(40_000);
    const answer = await pending;
    t.mock.timers.reset();

    assert.deepEqual(answer, { error: UNSURE, unsure: true }, 'it was written to the bridge: it may have gone');
  });

  it('is unsure about a link the bridge died holding, and sure of one it never had', { timeout: 5000 }, async () => {
    await started();

    assert.deepEqual(await bridge.openUrl('living-room', 'zuno://die', ZUNO), { error: UNSURE, unsure: true });

    // The bridge is down and its restart is a second away: this one went nowhere.
    const unsent = await bridge.openUrl('living-room', 'zuno://play?ratingKey=123', ZUNO);
    assert.match(unsent.error ?? '', /restarting|stopped/);
    assert.equal(unsent.unsure, false);
    assert.deepEqual(asked().map((request) => request.url), ['zuno://die']);
  });

  it('lists the apps the bridge names, and drops what is not one', { timeout: 5000 }, async () => {
    await started();

    assert.deepEqual(await bridge.apps('living-room'), [
      { id: 'com.ellisn.Zuno', name: 'Zuno' },
      { id: 'com.plexapp.plex', name: 'Plex' },
    ]);
    assert.equal(
      await bridge.apps('bedroom'),
      'The Apple TV bridge did not list the apps',
      'no list is not an empty one: that would say nothing is installed',
    );
    assert.deepEqual(asked(), [{ t: 'apps', device: 'living-room' }, { t: 'apps', device: 'bedroom' }]);
  });
});
