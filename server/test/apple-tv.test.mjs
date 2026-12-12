import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AppleTvBridge, swipeBridgeRequest } from '../dist/testkit.js';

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
});
