import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tcpConnect, createServer as netCreateServer } from 'node:net';
import { MockImmich } from './mock-immich.mjs';

/**
 * End-to-end tests for the photo pipeline: Immich client, playlist and image
 * proxy, driven through the real backend over the real panel protocol.
 *
 * The assertion that matters most is that no code path can request
 * `size=original` from Immich. On a Room Navigator that would decode to tens
 * of megabytes against an unpublished memory ceiling whose overrun terminates
 * the web view (docs/ROOMOS.md §2) — so it is a crash, not a slow load.
 */

const IMMICH_PORT = 18333;
const PANEL_PORT = 18299;
const TOKEN = 'photo-test-token';

const SERVER = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const CONFIG = join(tmpdir(), 'navigator-photos-test.yaml');

let immich;
let backend;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Send a raw request line, bypassing the URL normalisation `fetch` performs.
 *
 * `fetch('/img/..')` rewrites the path to `/` before it leaves the process, so
 * it tests the client, not the server. A hostile client does no such thing —
 * this puts the exact bytes on the wire and returns the status code.
 */
function rawGet(path) {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(PANEL_PORT, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error('raw request timed out'));
    });
    socket.on('data', (c) => (data += c));
    socket.on('end', () => {
      const match = /^HTTP\/1\.\d (\d{3})/.exec(data);
      resolve(match ? Number(match[1]) : 0);
    });
    socket.on('error', reject);
  });
}

/**
 * Ask the OS for a free port.
 *
 * Fixed port numbers meant one crashed test run left a listener behind and
 * poisoned every later run with EADDRINUSE — a failure that looks like a
 * product bug and isn't.
 */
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

async function waitFor(check, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await check();
    if (v) return v;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

/** Minimal panel client that can request photo batches. */
class PhotoPanel {
  constructor(port = PANEL_PORT, panelId = null, setup = false) {
    this.port = port;
    this.panelId = panelId;
    /** A browser setting the panel up (`&setup=1`), not the panel. */
    this.setup = setup;
    /** The list of panels, once asked for. */
    this.panels = null;
    this.photos = [];
    this.photoRefs = [];
    this.config = null;
    this.health = null;
    this.prefs = null;
    this.errors = [];
  }

  async connect() {
    const id = this.panelId ? `&panel=${encodeURIComponent(this.panelId)}` : '';
    const setup = this.setup ? '&setup=1' : '';
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?t=${TOKEN}${id}${setup}`);
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.t === 'hello') {
        this.config = msg.config;
        this.health = msg.health;
        this.prefs = msg.prefs;
      } else if (msg.t === 'photos') {
        this.photos.push(msg.photos);
        this.photoRefs.push(msg.ref);
      } else if (msg.t === 'health') {
        this.health = msg.health;
      } else if (msg.t === 'prefs') {
        this.prefs = msg.prefs;
      } else if (msg.t === 'panels') {
        this.panels = msg.panels;
      } else if (msg.t === 'error') {
        this.errors.push(msg);
      }
    });
    await new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
    await waitFor(() => this.config !== null, 'hello');
  }

  async request(count) {
    const before = this.photos.length;
    const id = Date.now() % 10000;
    this.ws.send(JSON.stringify({ t: 'photos', id, count }));
    await waitFor(() => this.photos.length > before, 'photos response');
    // The panel matches replies on this, so a late one cannot answer the next request.
    assert.equal(this.photoRefs[this.photoRefs.length - 1], id, 'the reply quotes the request id');
    return this.photos[this.photos.length - 1];
  }

  /** Send a raw client message, for cases with no helper. */
  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }

  close() {
    this.ws?.close();
  }
}

before(async () => {
  writeFileSync(
    CONFIG,
    `
version: 1
ui: { title: Photos Test, timezone: UTC }
immich:
  enabled: true
  intervalSeconds: 30
  imagesOnly: true
  sources:
    - type: random
    - type: favorites
media: { players: [] }
`,
  );

  immich = new MockImmich(IMMICH_PORT);
  // Comfortably more than every test in this file consumes. The playlist
  // deliberately allows repeats once a library is exhausted, so a fixture
  // that is merely "big enough" makes later tests fail for the wrong reason.
  immich.seed(400);
  await immich.start();

  backend = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(PANEL_PORT),
      HOST: '127.0.0.1',
      PANEL_TOKEN: TOKEN,
      CONFIG_PATH: CONFIG,
      HA_URL: '',
      HA_TOKEN: '',
      IMMICH_URL: `http://127.0.0.1:${IMMICH_PORT}`,
      IMMICH_API_KEY: 'mock-immich-key',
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
  }, 'backend to listen');
});

after(async () => {
  if (backend && backend.exitCode === null) {
    backend.kill('SIGTERM');
    await new Promise((r) => {
      backend.once('exit', r);
      setTimeout(r, 3000);
    });
  }
  await immich?.stop();
});

/**
 * Everything started by `isolated()`, torn down unconditionally.
 *
 * Without this a *failing* test skips its own cleanup, leaving a spawned
 * backend holding the event loop open — so the run hangs instead of
 * reporting the failure, which is the worst possible way to learn about it.
 */
const started = [];
after(async () => {
  for (const t of started.splice(0)) await t.stop();
});

/** Start an isolated backend + Immich pair. Returns both, plus a stop(). */
async function isolated(configure = () => {}, configPath = CONFIG, onLog = null) {
  const [immichPort, panelPort] = [await freePort(), await freePort()];

  const server = new MockImmich(immichPort);
  server.seed(60);
  configure(server);
  await server.start();

  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(panelPort),
      HOST: '127.0.0.1',
      PANEL_TOKEN: TOKEN,
      CONFIG_PATH: configPath,
      HA_URL: '',
      HA_TOKEN: '',
      IMMICH_URL: `http://127.0.0.1:${immichPort}`,
      IMMICH_API_KEY: 'mock-immich-key',
      // A caller watching for a specific warning needs warnings emitted.
      LOG_LEVEL: onLog ? 'warn' : 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (d) => {
    if (onLog) onLog(String(d));
    else process.stderr.write(`[isolated] ${d}`);
  });

  await waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${panelPort}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 'isolated backend to listen');

  const panel = new PhotoPanel(panelPort);
  await panel.connect();

  let stopped = false;
  const t = {
    immich: server,
    panel,
    async stop() {
      if (stopped) return;
      stopped = true;
      panel.close();
      child.kill('SIGKILL');
      await server.stop();
    },
  };
  started.push(t);
  return t;
}


describe('playlist', () => {
  test('serves photos to the panel', async () => {
    const panel = new PhotoPanel();
    await panel.connect();

    const batch = await panel.request(10);
    assert.equal(batch.length, 10);
    assert.ok(batch[0].id, 'each photo has an id');
    panel.close();
  });

  test('normalises assets down to what the panel needs', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const [photo] = await panel.request(1);

    // Present: what the slideshow uses.
    assert.equal(typeof photo.id, 'string');
    assert.equal(typeof photo.w, 'number');
    assert.equal(typeof photo.h, 'number');
    assert.equal(typeof photo.th, 'string', 'thumbhash forwarded for the placeholder');
    assert.ok(photo.taken, 'capture date forwarded for the caption');

    // Absent: the ~95% of AssetResponseDto the panel has no use for. Sending
    // it would be bytes and parse time on a constrained device for nothing.
    for (const key of ['owner', 'ownerId', 'checksum', 'originalPath', 'exifInfo', 'people']) {
      assert.ok(!(key in photo), `${key} must not reach the panel`);
    }
    panel.close();
  });

  test("prefers the asset's own dimensions over raw EXIF", async () => {
    /*
     * `AssetResponseDto.width`/`height` are written by Immich already
     * corrected for orientation, and are required fields — so unlike
     * `exifInfo` they arrive whether or not the query asked for EXIF. That
     * makes them the authoritative source, and the one that keeps working if
     * a search ever comes back without EXIF attached.
     */
    const panel = new PhotoPanel();
    await panel.connect();
    const batch = await panel.request(40);
    panel.close();

    const withTopLevel = immich.assets.filter((a) => a.width && a.height);
    assert.ok(withTopLevel.length > 0, 'precondition: assets carry top-level dimensions');

    let checked = 0;
    for (const asset of withTopLevel) {
      const photo = batch.find((p) => p.id === asset.id);
      if (!photo) continue;
      checked += 1;
      assert.equal(photo.w, asset.width, `${asset.id}: width must come from the asset`);
      assert.equal(photo.h, asset.height, `${asset.id}: height must come from the asset`);
    }
    assert.ok(checked > 0, 'the batch must contain at least one such photo');
  });

  test('falls back to EXIF when the server is too old for asset dimensions', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const batch = await panel.request(40);
    panel.close();

    // Immich <= 1.133 had no top-level width/height at all. Those assets must
    // still get usable dimensions, or nothing downstream can tell a portrait
    // from a landscape.
    const legacy = immich.assets.filter((a) => !a.width && !a.height);
    assert.ok(legacy.length > 0, 'precondition: some assets have no top-level dimensions');

    let checked = 0;
    for (const asset of legacy) {
      const photo = batch.find((p) => p.id === asset.id);
      if (!photo) continue;
      checked += 1;
      assert.ok(photo.w > 0 && photo.h > 0, `${asset.id}: dimensions must still be resolved`);
    }
    assert.ok(checked > 0, 'the batch must contain at least one legacy-shaped photo');
  });

  test('reports the dimensions a rotated photo is DISPLAYED at', async () => {
    /*
     * Immich stores `exifImageWidth`/`exifImageHeight` as the sensor read
     * them, before EXIF orientation is applied, but bakes the rotation into
     * the thumbnails it serves. So a phone-shot portrait arrives as an
     * upright picture carrying landscape numbers.
     *
     * Passing those numbers through unchanged made every such photo look
     * landscape to the panel, which is why portrait pairing appeared to do
     * nothing on a real library. Immich's own web client swaps them
     * (`isFlipped`); so must we.
     */
    const panel = new PhotoPanel();
    await panel.connect();
    const batch = await panel.request(40);
    panel.close();

    const rotated = immich.assets.filter((a) => a.exifInfo?.orientation === '6');
    assert.ok(rotated.length > 0, 'precondition: the library contains rotated photos');

    let checked = 0;
    for (const asset of rotated) {
      const photo = batch.find((p) => p.id === asset.id);
      if (!photo) continue;
      checked += 1;
      assert.equal(photo.w, asset.exifInfo.exifImageHeight, 'width must come from stored height');
      assert.equal(photo.h, asset.exifInfo.exifImageWidth, 'height must come from stored width');
      assert.ok(photo.h > photo.w, 'a rotated phone photo is portrait once displayed');
    }
    assert.ok(checked > 0, 'the batch must contain at least one rotated photo to check');
  });

  test('leaves unrotated photos alone', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const batch = await panel.request(40);
    panel.close();

    const upright = immich.assets.filter((a) => !a.exifInfo?.orientation);
    let checked = 0;
    for (const asset of upright) {
      const photo = batch.find((p) => p.id === asset.id);
      if (!photo) continue;
      checked += 1;
      assert.equal(photo.w, asset.exifInfo.exifImageWidth);
      assert.equal(photo.h, asset.exifInfo.exifImageHeight);
    }
    assert.ok(checked > 0, 'the batch must contain at least one upright photo to check');
  });

  test('does not repeat photos within a batch', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const batch = await panel.request(40);
    const ids = new Set(batch.map((p) => p.id));
    assert.equal(ids.size, batch.length, 'ids within a batch must be unique');
    panel.close();
  });

  test('applies imagesOnly by asking Immich to filter', async () => {
    const random = immich.searches.filter((s) => s.path === '/api/search/random');
    assert.ok(random.length > 0, 'expected random searches');
    assert.ok(
      random.every((s) => s.dto.type === 'IMAGE'),
      'imagesOnly must be pushed to the server, not filtered client-side',
    );
  });

  test('excludes archived and hidden photos', async () => {
    const random = immich.searches.filter((s) => s.path === '/api/search/random');
    assert.ok(
      random.every((s) => s.dto.visibility === 'timeline'),
      'archived/hidden photos were put there to stay off screens',
    );
  });

  test('position survives a panel reconnect', async () => {
    // Its own backend, because this asserts zero overlap and the playlist
    // deliberately permits repeats once a library runs dry. On the shared
    // backend the result depended on how many photos earlier tests had
    // consumed — so adding a test elsewhere could fail this one.
    const t = await isolated();
    const batchA = await t.panel.request(20);
    t.panel.close();
    await sleep(200);

    // A new panel — as after RoomOS wipes storage overnight — must continue
    // the playlist, not restart it.
    const second = new PhotoPanel(t.panel.port);
    await second.connect();
    const batchB = await second.request(20);
    second.close();

    const overlap = batchA.filter((a) => batchB.some((b) => b.id === a.id));
    assert.equal(overlap.length, 0, 'a reconnecting panel must not replay the same photos');
    await t.stop();
  });
});

describe('image proxy', () => {
  test('grid tiles are cached immutably — they are re-read', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const [photo] = await panel.request(1);
    panel.close();

    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/img/${photo.id}?s=grid&t=${TOKEN}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.match(res.headers.get('cache-control') ?? '', /immutable/);
    assert.match(res.headers.get('cache-control') ?? '', /max-age=31536000/);
  });

  /*
   * The slideshow is not a cache workload. A panel on the default 15 s
   * interval pulls thousands of previews a day and shows each one once, so
   * a year of `immutable` just evicts the things that are re-read. Ten
   * minutes still covers stepping back through the history buffer.
   */
  test('slideshow previews are NOT cached for a year', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const [photo] = await panel.request(1);
    panel.close();

    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/img/${photo.id}?s=full&t=${TOKEN}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');

    const cacheControl = res.headers.get('cache-control') ?? '';
    assert.doesNotMatch(cacheControl, /immutable/);
    assert.doesNotMatch(cacheControl, /max-age=31536000/);

    // Long enough to cover `previous()` walking back through the 24-entry
    // history, short enough that a day of slides does not accumulate.
    const maxAge = Number(/max-age=(\d+)/.exec(cacheControl)?.[1]);
    assert.ok(
      maxAge >= 300 && maxAge <= 3600,
      `expected a short but useful max-age, got "${cacheControl}"`,
    );
  });

  test('NEVER requests an original from Immich', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const [photo] = await panel.request(1);
    panel.close();

    // Every way a caller might try to name a bigger render.
    for (const attempt of ['original', 'fullsize', 'ORIGINAL', '../original', '', 'preview']) {
      await fetch(
        `http://127.0.0.1:${PANEL_PORT}/img/${photo.id}?s=${encodeURIComponent(attempt)}&t=${TOKEN}`,
      );
    }

    const sizes = new Set(immich.thumbnailRequests.map((r) => r.size));
    assert.ok(
      !sizes.has('original') && !sizes.has('fullsize'),
      `only thumbnail/preview may ever be requested, saw: ${[...sizes].join(', ')}`,
    );
    assert.deepEqual(
      [...sizes].sort(),
      ['preview', 'thumbnail'],
      'the panel-facing sizes map onto exactly these two',
    );
  });

  test('s=grid uses the small thumbnail, s=full uses preview', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    const [photo] = await panel.request(1);
    panel.close();

    const before = immich.thumbnailRequests.length;
    await fetch(`http://127.0.0.1:${PANEL_PORT}/img/${photo.id}?s=grid&t=${TOKEN}`);
    await fetch(`http://127.0.0.1:${PANEL_PORT}/img/${photo.id}?s=full&t=${TOKEN}`);

    const recent = immich.thumbnailRequests.slice(before);
    assert.equal(recent[0].size, 'thumbnail');
    assert.equal(recent[1].size, 'preview');
  });

  test('refuses a non-UUID asset id', async () => {
    // Sent raw, so the path reaches the server exactly as written rather than
    // being normalised away by the client.
    for (const bad of [
      '../../etc/passwd',
      'not-a-uuid',
      '..',
      '%2e%2e%2f',
      '00000000-0000-4000-8000-000000000001/../../secret',
    ]) {
      const status = await rawGet(`/img/${bad}?s=full&t=${TOKEN}`);
      assert.equal(status, 400, `${bad} should be refused, got ${status}`);
    }
  });

  test('requires the panel token', async () => {
    const res = await fetch(
      `http://127.0.0.1:${PANEL_PORT}/img/00000000-0000-4000-8000-000000000001?s=full`,
    );
    assert.equal(res.status, 401);
  });
});

describe('resilience', () => {
  test('an Immich outage does not break the panel connection', async () => {
    immich.failWith = 500;

    const panel = new PhotoPanel();
    await panel.connect();
    assert.ok(panel.config, 'the panel still connects and gets its config');

    // The request must still answer — with whatever is buffered, or empty —
    // rather than hanging the slideshow.
    const batch = await panel.request(5);
    assert.ok(Array.isArray(batch), 'a photo request always answers');

    panel.close();
    immich.failWith = 0;
  });

  test('health reports Immich reachability', async () => {
    const panel = new PhotoPanel();
    await panel.connect();
    assert.ok(
      panel.health.immich === 'connected' || panel.health.immich === 'disconnected',
      'health carries an Immich link state',
    );
    panel.close();
  });
});

describe('panel preferences', () => {
  /*
   * Lives in this file because it needs `isolated()`: a preference test wants
   * its own backend, so restarting one is meaningful.
   *
   * The property that matters is persistence. RoomOS deletes web storage
   * daily (docs/ROOMOS.md §3), so a preference held in the browser would
   * revert overnight — the worst kind of setting, one that appears to work
   * for a day.
   */

  const PREFS_FILE = join(tmpdir(), 'panel-prefs.json');

  test('defaults, then accepts and broadcasts a change', async () => {
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    assert.equal(t.panel.config.ui.title, 'Photos Test', 'sanity: config arrived');
    assert.equal(t.panel.prefs.homeSide, 'media', 'the default is Now Playing');
    assert.deepEqual(
      t.panel.prefs.visiblePages,
      ['home', 'rooms', 'controls', 'apple-tv', 'plex', 'zuno', 'media', 'photos'],
      'every app page is visible by default',
    );
    assert.equal(t.panel.prefs.homeTime, true);
    assert.equal(t.panel.prefs.nowPlayingScreensaverTime, true);
    assert.equal(t.panel.prefs.photoScreensaverTime, true);

    // A second panel must learn about a change made on the first, or two
    // panels on the same wall disagree about what they are showing.
    const observer = new PhotoPanel(t.panel.port);
    await observer.connect();

    t.panel.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });

    await waitFor(() => observer.prefs.homeSide === 'photos', 'the other panel to be told');
    assert.equal(observer.prefs.homeSide, 'photos');

    t.panel.send({ t: 'pref', id: 2, key: 'visiblePages', value: ['home', 'media'] });
    await waitFor(
      () => observer.prefs.visiblePages.length === 2,
      'the visible page list to be broadcast',
    );
    assert.deepEqual(observer.prefs.visiblePages, ['home', 'media']);

    t.panel.send({ t: 'pref', id: 3, key: 'nowPlayingScreensaverTime', value: false });
    await waitFor(
      () => observer.prefs.nowPlayingScreensaverTime === false,
      'the clock choice to be broadcast',
    );
    observer.close();
    await t.stop();
  });

  test('survives a backend restart', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    first.panel.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });
    first.panel.send({ t: 'pref', id: 2, key: 'visiblePages', value: ['controls'] });
    first.panel.send({ t: 'pref', id: 3, key: 'homeTime', value: false });
    first.panel.send({ t: 'pref', id: 4, key: 'photoScreensaverTime', value: false });
    await sleep(300);
    await first.stop();

    // A container restart — a nightly image pull, say — must not silently
    // put the panel back to a setting the user changed away from.
    const second = await isolated();
    assert.equal(second.panel.prefs.homeSide, 'photos', 'the choice outlived the process');
    assert.deepEqual(second.panel.prefs.visiblePages, ['controls'], 'visible pages also persisted');
    assert.equal(second.panel.prefs.homeTime, false, 'the Home clock choice persisted');
    assert.equal(second.panel.prefs.photoScreensaverTime, false, 'the photo clock choice persisted');
    await second.stop();
  });

  test('keys added in the layout editor travel with the page layout, to that panel only', async () => {
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();
    // The editor in desktop Chrome and the Navigator on the wall share one
    // panel id — that is how a key added at a desk reaches the wall.
    const editor = new PhotoPanel(t.panel.port, 'office');
    const wall = new PhotoPanel(t.panel.port, 'office');
    const kitchen = new PhotoPanel(t.panel.port, 'kitchen');
    await editor.connect();
    await wall.connect();
    await kitchen.connect();

    const key = { id: 'added-1', action: '@tv:office_lg:input:HDMI_2', name: 'Laptop', icon: 'input' };
    editor.send({
      t: 'page-layout',
      id: 1,
      key: 'controls:desk',
      layout: { 'added-1': { x: 0, y: 0, w: 10, h: 10 } },
      buttons: [key],
    });
    await waitFor(() => wall.prefs.pageButtons['controls:desk']?.length === 1, 'the wall to be given the key');
    assert.deepEqual(wall.prefs.pageButtons['controls:desk'], [key]);
    assert.deepEqual(kitchen.prefs.pageButtons, {}, 'another panel is not');

    editor.send({ t: 'page-layout', id: 2, key: 'controls:desk', layout: null });
    await waitFor(() => !('controls:desk' in wall.prefs.pageButtons), 'Reset page to take it away again');

    editor.close();
    wall.close();
    kitchen.close();
    await t.stop();
  });

  /*
   * The Ambient landscape is four screens wide and each panel in a row shows
   * its own part of it, so where a panel stands is that panel's and nobody
   * else's: set on the one at the left end, it must not move the other three.
   */
  test('each panel keeps its own look and its own place in the row', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    const left = new PhotoPanel(first.panel.port, 'left');
    const right = new PhotoPanel(first.panel.port, 'right');
    await left.connect();
    await right.connect();

    assert.equal(left.prefs.look, 'ambient', 'a panel starts in the Ambient look');
    assert.equal(left.prefs.backdropSlot, 'solo', 'and as a panel on its own');

    left.send({ t: 'pref', id: 1, key: 'backdropSlot', value: '1' });
    right.send({ t: 'pref', id: 1, key: 'backdropSlot', value: '4' });
    right.send({ t: 'pref', id: 2, key: 'look', value: 'classic' });
    await waitFor(
      () => left.prefs.backdropSlot === '1' && right.prefs.backdropSlot === '4' && right.prefs.look === 'classic',
      'both panels to be told their own choice',
    );
    assert.equal(left.prefs.look, 'ambient', 'one panel going Classic does not take the row with it');

    // A row is four panels, and there are two looks.
    left.send({ t: 'pref', id: 2, key: 'backdropSlot', value: '5' });
    left.send({ t: 'pref', id: 3, key: 'look', value: 'bento' });
    await sleep(300);
    assert.equal(left.prefs.backdropSlot, '1');
    assert.equal(left.prefs.look, 'ambient');

    left.close();
    right.close();
    await first.stop();

    const second = await isolated();
    const leftAgain = new PhotoPanel(second.panel.port, 'left');
    const rightAgain = new PhotoPanel(second.panel.port, 'right');
    await leftAgain.connect();
    await rightAgain.connect();
    assert.equal(leftAgain.prefs.backdropSlot, '1', 'the place in the row outlived the backend');
    assert.equal(rightAgain.prefs.backdropSlot, '4');
    assert.equal(rightAgain.prefs.look, 'classic');

    leftAgain.close();
    rightAgain.close();
    await second.stop();
    rmSync(PREFS_FILE, { force: true });
  });

  /*
   * A panel is set up from a browser on a computer, never standing at the
   * panel: the browser opens the panel's address with `&setup=1`, is given
   * the panel's settings, and what it saves is the panel's — pushed to the
   * panel on the wall as it is saved. The browser is not the panel, though,
   * so it is not counted as the panel being connected.
   */
  test('a panel is set up from a browser somewhere else, and listed for it', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    const port = first.panel.port;
    const row = (panel, id) => panel.panels?.find((entry) => entry.id === id);

    const wall = new PhotoPanel(port, 'wall');
    await wall.connect();
    // What the device says of itself is a client's word: kept to a shape.
    wall.send({
      t: 'about',
      id: 1,
      about: { version: 'v'.repeat(200), device: 'navigator', model: '  Cisco   Room\nNavigator ', width: 1200.4, height: 800 },
    });

    const desk = new PhotoPanel(port, 'wall', true);
    await desk.connect();
    assert.deepEqual(desk.prefs, wall.prefs, 'the browser is given the panel\'s settings');

    desk.send({ t: 'panels', id: 1 });
    await waitFor(() => row(desk, 'wall')?.about, 'the list of panels');
    assert.deepEqual(
      desk.panels.map((entry) => entry.id),
      [null, 'wall'],
      'the shared settings first, then every panel by name',
    );
    assert.deepEqual(row(desk, null), { id: null, online: 1, stored: true, about: null }, 'the unnamed panel');
    assert.deepEqual(row(desk, 'wall'), {
      id: 'wall',
      online: 1,
      stored: false,
      about: { version: 'v'.repeat(64), device: 'navigator', model: 'Cisco Room Navigator', width: 1200, height: 800 },
    }, 'one device is connected as the panel: the browser setting it up is not counted');

    // A browser's word on itself is not the panel's, even sent in good order.
    desk.send({ t: 'about', id: 2, about: { version: 'desk', device: 'browser', model: null, width: 1440, height: 860 } });
    // Nonsense is a browser of no size, not a crash.
    const odd = new PhotoPanel(port, 'odd');
    await odd.connect();
    odd.send({ t: 'about', id: 1, about: { version: 7, device: 'toaster', model: {}, width: 'wide', height: -3 } });
    await waitFor(() => row(desk, 'odd')?.about, 'the new panel to be listed without asking again');
    assert.deepEqual(row(desk, 'odd').about, { version: '', device: 'browser', model: null, width: 0, height: 0 });
    assert.equal(row(desk, 'wall').about.device, 'navigator');
    odd.close();
    await waitFor(() => row(desk, 'odd') === undefined, 'a panel that left with nothing stored to go');

    // Saved at the desk, it is the panel's: stored under its name and
    // pushed to the panel on the wall.
    desk.send({ t: 'pref', id: 3, key: 'look', value: 'classic' });
    desk.send({ t: 'pref', id: 4, key: 'showSettings', value: false });
    await waitFor(() => wall.prefs.look === 'classic' && wall.prefs.showSettings === false, 'the wall panel to be told');
    assert.equal(first.panel.prefs.look, 'ambient', 'and no other panel');
    await waitFor(() => row(desk, 'wall').stored === true, 'the list to say it has settings now');
    assert.equal(wall.panels, null, 'a panel that never asked is not sent the list');

    // A panel can be set up before it has ever been switched on.
    const early = new PhotoPanel(port, 'porch', true);
    await early.connect();
    early.send({ t: 'pref', id: 1, key: 'theme', value: 'dark' });
    await waitFor(() => row(desk, 'porch'), 'the panel that does not exist yet');
    assert.deepEqual(row(desk, 'porch'), { id: 'porch', online: 0, stored: true, about: null });
    early.close();

    // The panel goes off: still listed, since it has settings, and no
    // longer described by a device that is not there.
    wall.close();
    await waitFor(() => row(desk, 'wall').online === 0, 'the list to say the panel is off');
    assert.deepEqual(row(desk, 'wall'), { id: 'wall', online: 0, stored: true, about: null });

    desk.close();
    await first.stop();

    // All of it outlives the backend, and is there for the panel when it starts.
    const second = await isolated();
    const again = new PhotoPanel(second.panel.port, 'wall');
    const porch = new PhotoPanel(second.panel.port, 'porch');
    await again.connect();
    await porch.connect();
    assert.equal(again.prefs.look, 'classic');
    assert.equal(again.prefs.showSettings, false);
    assert.equal(porch.prefs.theme, 'dark', 'set up before it was first switched on');
    again.send({ t: 'panels', id: 1 });
    await waitFor(() => again.panels, 'the list after a restart');
    // The one asking is never counted: the list is of the panels out on the
    // walls, and a browser looking at it is not one, whatever it is called.
    assert.deepEqual(again.panels.map((entry) => [entry.id, entry.online, entry.stored]), [
      [null, 1, true],
      ['porch', 1, true],
      ['wall', 0, true],
    ]);

    again.close();
    porch.close();
    await second.stop();
    rmSync(PREFS_FILE, { force: true });
  });

  /*
   * How far a panel turns itself down while its room's television plays is
   * the panel's own: the one by the sofa goes dark for a film, the one in
   * the hall does not. And it is kept, or a panel would be bright again the
   * morning after every restart.
   */
  test('a panel is told how far to dim for a film, and only that panel', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    const sofa = new PhotoPanel(first.panel.port, 'sofa');
    const hall = new PhotoPanel(first.panel.port, 'hall');
    await sofa.connect();
    await hall.connect();

    assert.equal(sofa.prefs.watchDim, 'off', 'a panel does not dim until it is asked to');

    sofa.send({ t: 'pref', id: 1, key: 'watchDim', value: 'low' });
    await waitFor(() => sofa.prefs.watchDim === 'low', 'the panel to be told its choice');
    assert.equal(hall.prefs.watchDim, 'off', "the hall's panel was not asked");

    sofa.send({ t: 'pref', id: 2, key: 'watchDim', value: 'pitch' });
    await sleep(300);
    assert.equal(sofa.prefs.watchDim, 'low', 'a level that does not exist is refused');

    sofa.close();
    hall.close();
    await first.stop();

    const second = await isolated();
    const again = new PhotoPanel(second.panel.port, 'sofa');
    await again.connect();
    assert.equal(again.prefs.watchDim, 'low', 'the choice outlived the backend');

    again.close();
    await second.stop();
    rmSync(PREFS_FILE, { force: true });
  });

  /*
   * Which landscape, and whether the idle screen is that landscape, are
   * picked by tapping like the rest, so they are checked against a list like
   * the rest: a scene nobody drew would be a panel with nothing behind it.
   */
  test('a panel chooses its scene and can idle on the landscape', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    const panel = new PhotoPanel(first.panel.port, 'desk');
    const other = new PhotoPanel(first.panel.port, 'hall');
    await panel.connect();
    await other.connect();

    assert.equal(panel.prefs.backdropScene, 'mountains', 'the scene every panel had before there was a choice');
    assert.equal(panel.prefs.screensaverMode, 'music', 'and the idle screen it had');

    panel.send({ t: 'pref', id: 1, key: 'backdropScene', value: 'coast' });
    panel.send({ t: 'pref', id: 2, key: 'screensaverMode', value: 'landscape' });
    await waitFor(
      () => panel.prefs.backdropScene === 'coast' && panel.prefs.screensaverMode === 'landscape',
      'the panel to be told its choice',
    );
    assert.equal(other.prefs.backdropScene, 'mountains', 'the choice is that panel\'s alone');
    assert.equal(other.prefs.screensaverMode, 'music');

    panel.send({ t: 'pref', id: 3, key: 'backdropScene', value: 'moon' });
    panel.send({ t: 'pref', id: 4, key: 'screensaverMode', value: 'aquarium' });
    await sleep(300);
    assert.equal(panel.prefs.backdropScene, 'coast', 'a scene that does not exist is refused');
    assert.equal(panel.prefs.screensaverMode, 'landscape');

    panel.close();
    other.close();
    await first.stop();

    const second = await isolated();
    const again = new PhotoPanel(second.panel.port, 'desk');
    await again.connect();
    assert.equal(again.prefs.backdropScene, 'coast', 'the scene outlived the backend');
    assert.equal(again.prefs.screensaverMode, 'landscape');

    again.close();
    await second.stop();
    rmSync(PREFS_FILE, { force: true });
  });

  /*
   * Where the panel was left.
   *
   * Unlike everything else here this is not a choice somebody made in a
   * settings screen — it is the panel writing down where it is, so a reload
   * can put it back. That difference shows up in two places worth pinning:
   * it must survive a restart like any other preference, and it must NOT be
   * broadcast, because it changes on every tap of the nav and no other panel
   * can use it.
   */

  test('the last page is remembered per panel, and outlives the backend', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();

    const office = new PhotoPanel(first.panel.port, 'office');
    const kitchen = new PhotoPanel(first.panel.port, 'kitchen');
    await office.connect();
    await kitchen.connect();

    assert.equal(office.prefs.lastPage, null, 'a panel starts having been nowhere');
    assert.equal(office.prefs.rememberPage, true, 'and remembers by default');

    office.send({ t: 'pref', id: 1, key: 'lastPage', value: 'controls' });
    office.send({ t: 'pref', id: 2, key: 'lastControlPage', value: 'lights' });
    kitchen.send({ t: 'pref', id: 1, key: 'lastPage', value: 'rooms' });
    kitchen.send({ t: 'pref', id: 2, key: 'lastRoom', value: 'pantry' });
    await sleep(300);

    office.close();
    kitchen.close();
    await first.stop();

    // The reload this whole feature is for: the container comes back and the
    // panel reconnects into the page it was on.
    const second = await isolated();
    const officeAgain = new PhotoPanel(second.panel.port, 'office');
    const kitchenAgain = new PhotoPanel(second.panel.port, 'kitchen');
    await officeAgain.connect();
    await kitchenAgain.connect();

    assert.equal(officeAgain.prefs.lastPage, 'controls', 'the office panel came back to Controls');
    assert.equal(officeAgain.prefs.lastControlPage, 'lights', 'on the macro page it was using');
    assert.equal(kitchenAgain.prefs.lastPage, 'rooms', 'and the kitchen panel to Rooms');
    assert.equal(kitchenAgain.prefs.lastRoom, 'pantry', 'inside the room it was in');
    assert.equal(officeAgain.prefs.lastRoom, null, 'without inheriting the other panel’s room');

    officeAgain.close();
    kitchenAgain.close();
    await second.stop();
  });

  test('each panel keeps its own playback devices, and they outlive the backend', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();

    const living = new PhotoPanel(first.panel.port, 'living-room');
    const office = new PhotoPanel(first.panel.port, 'office');
    await living.connect();
    await office.connect();

    assert.equal(living.prefs.shownDevices, null, 'a panel starts with every device');
    assert.equal(living.prefs.plexLibraries, null, 'and every Plex library');
    assert.equal(living.prefs.plexScreensaver, true, 'with Plex allowed onto its idle screen');
    assert.equal(living.prefs.plexOtherPlayers, true, 'and with players from outside the config listed');

    // The living-room panel is given the Living Room and nothing else.
    living.send({ t: 'pref', id: 1, key: 'shownDevices', value: ['living-room'] });
    living.send({ t: 'pref', id: 2, key: 'lastDevice', value: 'living-room' });
    living.send({ t: 'pref', id: 5, key: 'plexOtherPlayers', value: false });
    // And the films and the shows, without the server's other libraries.
    living.send({ t: 'pref', id: 6, key: 'plexLibraries', value: ['1', '2'] });
    office.send({ t: 'pref', id: 1, key: 'plexScreensaver', value: false });
    await sleep(300);

    assert.deepEqual(living.prefs.shownDevices, ['living-room'], 'the panel that chose is told it took');
    assert.equal(office.prefs.shownDevices, null, 'and the office still shows everything');
    assert.deepEqual(living.prefs.plexLibraries, ['1', '2']);
    assert.equal(office.prefs.plexLibraries, null, 'every library included');

    living.close();
    office.close();
    await first.stop();

    const second = await isolated();
    const livingAgain = new PhotoPanel(second.panel.port, 'living-room');
    const officeAgain = new PhotoPanel(second.panel.port, 'office');
    await livingAgain.connect();
    await officeAgain.connect();

    assert.deepEqual(livingAgain.prefs.shownDevices, ['living-room'], 'still only the Living Room');
    assert.equal(livingAgain.prefs.lastDevice, 'living-room', 'and still on the device it was left on');
    assert.equal(livingAgain.prefs.plexScreensaver, true);
    assert.equal(livingAgain.prefs.plexOtherPlayers, false, 'with nothing from outside the room');
    assert.deepEqual(livingAgain.prefs.plexLibraries, ['1', '2'], 'and with the two libraries it was given');
    assert.equal(officeAgain.prefs.shownDevices, null);
    assert.equal(officeAgain.prefs.plexLibraries, null);
    assert.equal(officeAgain.prefs.plexOtherPlayers, true, 'while the office still lists everything');
    assert.equal(officeAgain.prefs.plexScreensaver, false, 'the office keeps Plex off its idle screen');

    // None at all is a choice, and not the same one as "all of them".
    livingAgain.send({ t: 'pref', id: 3, key: 'shownDevices', value: [] });
    livingAgain.send({ t: 'pref', id: 7, key: 'plexLibraries', value: [] });
    await sleep(300);
    assert.deepEqual(livingAgain.prefs.shownDevices, []);
    assert.deepEqual(livingAgain.prefs.plexLibraries, []);
    livingAgain.close();
    officeAgain.close();
    await second.stop();

    const third = await isolated();
    const livingThird = new PhotoPanel(third.panel.port, 'living-room');
    await livingThird.connect();
    assert.deepEqual(livingThird.prefs.shownDevices, [], 'an empty list comes back empty, not as everything');
    assert.deepEqual(livingThird.prefs.plexLibraries, [], 'for libraries as for devices');

    // And null puts every device back, future ones included.
    livingThird.send({ t: 'pref', id: 4, key: 'shownDevices', value: null });
    livingThird.send({ t: 'pref', id: 8, key: 'plexLibraries', value: null });
    await sleep(300);
    assert.equal(livingThird.prefs.shownDevices, null);
    assert.equal(livingThird.prefs.plexLibraries, null);

    livingThird.close();
    await third.stop();
  });

  test('a panel keeps the pages of Controls it was given, and no other panel loses any', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();

    const desk = new PhotoPanel(first.panel.port, 'desk');
    const kitchen = new PhotoPanel(first.panel.port, 'kitchen');
    await desk.connect();
    await kitchen.connect();

    assert.equal(desk.prefs.shownControlPages, null, 'a panel starts with every page of Controls');

    // The Navigator beside the Desk Pro is given that device's page and nothing else.
    desk.send({ t: 'pref', id: 1, key: 'shownControlPages', value: ['desk-pro'] });
    desk.send({ t: 'pref', id: 2, key: 'visiblePages', value: ['controls'] });
    await sleep(300);

    assert.deepEqual(desk.prefs.shownControlPages, ['desk-pro'], 'the panel that chose is told it took');
    assert.equal(kitchen.prefs.shownControlPages, null, 'and the kitchen still has every page');

    desk.close();
    kitchen.close();
    await first.stop();

    const second = await isolated();
    const deskAgain = new PhotoPanel(second.panel.port, 'desk');
    const kitchenAgain = new PhotoPanel(second.panel.port, 'kitchen');
    await deskAgain.connect();
    await kitchenAgain.connect();

    assert.deepEqual(deskAgain.prefs.shownControlPages, ['desk-pro'], 'still only the Desk Pro after a restart');
    assert.deepEqual(deskAgain.prefs.visiblePages, ['controls'], 'on a panel that is still only Controls');
    assert.equal(kitchenAgain.prefs.shownControlPages, null);

    // None at all is a choice, and not the same one as "all of them".
    deskAgain.send({ t: 'pref', id: 3, key: 'shownControlPages', value: [] });
    await sleep(300);
    assert.deepEqual(deskAgain.prefs.shownControlPages, []);
    deskAgain.close();
    kitchenAgain.close();
    await second.stop();

    const third = await isolated();
    const deskThird = new PhotoPanel(third.panel.port, 'desk');
    await deskThird.connect();
    assert.deepEqual(deskThird.prefs.shownControlPages, [], 'an empty list comes back empty, not as every page');

    // And null puts every page back, future ones included.
    deskThird.send({ t: 'pref', id: 4, key: 'shownControlPages', value: null });
    await sleep(300);
    assert.equal(deskThird.prefs.shownControlPages, null);

    deskThird.close();
    await third.stop();
  });

  test('a panel put into room mode stays in its room, and no other panel follows it there', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();

    const living = new PhotoPanel(first.panel.port, 'living-room');
    const hall = new PhotoPanel(first.panel.port, 'hall');
    await living.connect();
    await hall.connect();

    assert.equal(living.prefs.roomMode, null, 'a panel starts as an ordinary panel');
    assert.equal(living.prefs.roomSpeaker, null, 'with no speaker of its own');
    assert.equal(living.prefs.roomScenes, null, 'and the bar\'s scenes left for it to choose');

    // What the last step of the setup sends, one setting at a time.
    const longScene = `scene.${'living_room_'.repeat(8)}movie_night`;
    living.send({ t: 'pref', id: 1, key: 'roomMode', value: ' living_room ' });
    living.send({ t: 'pref', id: 2, key: 'roomSpeaker', value: 'RINCON_48A6B8C1D2E301400' });
    living.send({ t: 'pref', id: 3, key: 'roomScenes', value: [longScene, 'script.goodnight'] });
    await sleep(300);

    assert.equal(living.prefs.roomMode, 'living_room', 'the panel is the living room\'s, its id trimmed');
    assert.equal(living.prefs.roomSpeaker, 'RINCON_48A6B8C1D2E301400');
    assert.ok(longScene.length > 64, 'a scene\'s id is an entity id, and may be longer than a room\'s');
    assert.deepEqual(living.prefs.roomScenes, [longScene, 'script.goodnight'], 'in the order they were chosen');
    assert.equal(hall.prefs.roomMode, null, 'and the panel in the hall is still an ordinary panel');
    assert.equal(hall.prefs.roomScenes, null);
    assert.equal(living.errors.length, 0, 'none of it was refused');

    living.close();
    hall.close();
    await first.stop();

    // A redeploy, and RoomOS wiping the panel's own storage overnight.
    const second = await isolated();
    const livingAgain = new PhotoPanel(second.panel.port, 'living-room');
    await livingAgain.connect();

    assert.equal(livingAgain.prefs.roomMode, 'living_room', 'the panel comes back up in its room');
    assert.equal(livingAgain.prefs.roomSpeaker, 'RINCON_48A6B8C1D2E301400');
    assert.deepEqual(livingAgain.prefs.roomScenes, [longScene, 'script.goodnight']);

    // No scenes on the bar is a choice, and not the same as leaving it alone.
    livingAgain.send({ t: 'pref', id: 4, key: 'roomScenes', value: [] });
    await sleep(300);
    assert.deepEqual(livingAgain.prefs.roomScenes, [], 'an empty bar stays empty');

    // And off again: null is a value, not an absence.
    livingAgain.send({ t: 'pref', id: 5, key: 'roomMode', value: null });
    livingAgain.send({ t: 'pref', id: 6, key: 'roomSpeaker', value: null });
    livingAgain.send({ t: 'pref', id: 7, key: 'roomScenes', value: null });
    await sleep(300);
    assert.equal(livingAgain.prefs.roomMode, null, 'turned off, it is an ordinary panel again');
    assert.equal(livingAgain.prefs.roomSpeaker, null);
    assert.equal(livingAgain.prefs.roomScenes, null);

    livingAgain.close();
    await second.stop();
  });

  test('each panel keeps its own room for Plex, and it outlives the backend', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();

    const office = new PhotoPanel(first.panel.port, 'office');
    const den = new PhotoPanel(first.panel.port, 'den');
    await office.connect();
    await den.connect();

    assert.equal(office.prefs.plexRoom, null, 'a panel starts by working its room out for itself');
    assert.equal(office.prefs.plexShowOnTv, true, 'and shows what is being browsed on the television');
    assert.equal(office.prefs.plexServerDetails, true, 'with the server\'s name and its activity on the page');
    assert.equal(office.prefs.plexSound, null, 'and with no speaker standing in for its player\'s volume');

    office.send({ t: 'pref', id: 1, key: 'plexRoom', value: 'office_apple_tv' });
    den.send({ t: 'pref', id: 1, key: 'plexShowOnTv', value: false });
    // The den is for watching things: no hostname, no activity list, and the
    // soundbar is what its remote turns up and down.
    den.send({ t: 'pref', id: 2, key: 'plexServerDetails', value: false });
    den.send({ t: 'pref', id: 3, key: 'plexSound', value: 'RINCON_48A6B8C1D2E301400' });
    await sleep(300);

    assert.equal(office.prefs.plexRoom, 'office_apple_tv', 'the panel that chose is told it took');
    assert.equal(den.prefs.plexRoom, null, 'and the other panel is not moved into its room');
    assert.equal(den.prefs.plexServerDetails, false);
    assert.equal(den.prefs.plexSound, 'RINCON_48A6B8C1D2E301400');
    assert.equal(office.prefs.plexServerDetails, true, 'the office still sees what its server is doing');
    assert.equal(office.prefs.plexSound, null, 'and is not given the den\'s soundbar');

    office.close();
    den.close();
    await first.stop();

    const second = await isolated();
    const officeAgain = new PhotoPanel(second.panel.port, 'office');
    const denAgain = new PhotoPanel(second.panel.port, 'den');
    await officeAgain.connect();
    await denAgain.connect();

    assert.equal(officeAgain.prefs.plexRoom, 'office_apple_tv', 'the office panel is still in the office');
    assert.equal(officeAgain.prefs.plexShowOnTv, true);
    assert.equal(denAgain.prefs.plexRoom, null);
    assert.equal(denAgain.prefs.plexShowOnTv, false, 'and the den still keeps its browsing to itself');
    assert.equal(denAgain.prefs.plexServerDetails, false, 'and its page to what there is to watch');
    assert.equal(denAgain.prefs.plexSound, 'RINCON_48A6B8C1D2E301400', 'and its soundbar');
    assert.equal(officeAgain.prefs.plexServerDetails, true);
    assert.equal(officeAgain.prefs.plexSound, null);

    // Back to working it out: null is a value, not an absence.
    officeAgain.send({ t: 'pref', id: 2, key: 'plexRoom', value: null });
    denAgain.send({ t: 'pref', id: 4, key: 'plexSound', value: null });
    await sleep(300);
    assert.equal(officeAgain.prefs.plexRoom, null);
    assert.equal(denAgain.prefs.plexSound, null, 'back to the player\'s own volume');

    officeAgain.close();
    denAgain.close();
    await second.stop();
  });

  test('recording a page does not disturb the other panels', async () => {
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const office = new PhotoPanel(t.panel.port, 'office');
    await office.connect();

    // A shared preference change is the control: it proves the observer is
    // listening and that a broadcast would have reached it.
    const before = t.panel.prefs;
    office.send({ t: 'pref', id: 1, key: 'lastPage', value: 'photos' });
    await sleep(300);
    assert.equal(t.panel.prefs, before, 'no prefs broadcast went out for a page note');

    office.send({ t: 'pref', id: 2, key: 'homeSide', value: 'photos' });
    await waitFor(() => t.panel.prefs !== before, 'a real preference to still broadcast');

    office.close();
    await t.stop();
  });

  /*
   * Per-panel settings. Every panel is provisioned with the same URL and the
   * same token, so before this the office panel and the kitchen panel were
   * one setting that both of them edited — changing the Home screen on one
   * wall changed it on the other.
   */

  test('two named panels keep their own settings', async () => {
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const office = new PhotoPanel(t.panel.port, 'office');
    const kitchen = new PhotoPanel(t.panel.port, 'kitchen');
    await office.connect();
    await kitchen.connect();

    office.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });
    await waitFor(() => office.prefs.homeSide === 'photos', 'the office panel to change');

    // The whole point: the other wall did not change.
    await sleep(200);
    assert.equal(kitchen.prefs.homeSide, 'media', 'the kitchen panel kept its own');

    office.close();
    kitchen.close();
    await t.stop();
  });

  test('a panel with no id still reads and writes the shared settings', async () => {
    // Every panel provisioned before this existed has no id. It must keep
    // working, and keep behaving exactly as it did.
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const observer = new PhotoPanel(t.panel.port);
    await observer.connect();

    t.panel.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });
    await waitFor(() => observer.prefs.homeSide === 'photos', 'the other unnamed panel');

    observer.close();
    await t.stop();
  });

  test('a named panel inherits the shared setting until it overrides it', async () => {
    /*
     * The merge is per KEY. Setting the shared default has to reach a panel
     * that has its own block for something else, or "set it once for
     * everywhere, then adjust the odd one" quietly stops working the moment a
     * panel is touched.
     */
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const office = new PhotoPanel(t.panel.port, 'office');
    await office.connect();

    // Give the office panel a block of its own, holding a DIFFERENT key.
    office.send({ t: 'layout', id: 1, layout: { sections: {}, hidden: [] } });
    await sleep(200);

    // Now change the shared default from an unnamed panel.
    t.panel.send({ t: 'pref', id: 2, key: 'homeSide', value: 'photos' });
    await waitFor(
      () => office.prefs.homeSide === 'photos',
      'the shared change to reach a panel that overrode something else',
    );

    // And an override still wins over it.
    office.send({ t: 'pref', id: 3, key: 'homeSide', value: 'media' });
    await waitFor(() => office.prefs.homeSide === 'media', 'the override to take');

    const shared = new PhotoPanel(t.panel.port);
    await shared.connect();
    assert.equal(shared.prefs.homeSide, 'photos', 'the shared value was not overwritten');

    shared.close();
    office.close();
    await t.stop();
  });

  test('each panel keeps its own settings across a restart', async () => {
    rmSync(PREFS_FILE, { force: true });
    const first = await isolated();
    const office = new PhotoPanel(first.panel.port, 'office');
    await office.connect();
    office.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });
    await sleep(300);
    office.close();
    await first.stop();

    const second = await isolated();
    const back = new PhotoPanel(second.panel.port, 'office');
    const other = new PhotoPanel(second.panel.port, 'kitchen');
    await back.connect();
    await other.connect();

    assert.equal(back.prefs.homeSide, 'photos', 'the office panel came back to its own choice');
    assert.equal(other.prefs.homeSide, 'media', 'and the kitchen panel to the default');

    back.close();
    other.close();
    await second.stop();
  });

  test('an old flat prefs file is read as the shared settings', async () => {
    /*
     * The file used to be one flat object. Upgrading must not silently reset
     * a setting somebody already chose — on a wall panel, with nothing
     * anywhere saying why it moved.
     */
    rmSync(PREFS_FILE, { force: true });
    writeFileSync(PREFS_FILE, JSON.stringify({ homeSide: 'photos' }));

    const t = await isolated();
    assert.equal(t.panel.prefs.homeSide, 'photos', 'the old file was carried forward');

    const named = new PhotoPanel(t.panel.port, 'office');
    await named.connect();
    assert.equal(named.prefs.homeSide, 'photos', 'and a named panel inherits it');

    named.close();
    await t.stop();
  });

  test('a retired overlays key is named rather than ignored', async () => {
    /*
     * `idle.overlays.clock`, `.date` and `.weather` moved to the panel. Left
     * silent, somebody sets `clock: false`, watches the clock stay, and has
     * nothing anywhere telling them why — the exact failure the move was
     * meant to end.
     */
    const cfgPath = join(tmpdir(), 'navigator-moved-overlays.yaml');
    writeFileSync(
      cfgPath,
      `
version: 1
ui: { title: Moved, timezone: UTC }
idle:
  overlays:
    clock: false
    weather: false
    photoInfo: true
media: { players: [] }
`,
    );

    const warnings = [];
    const t = await isolated(() => {}, cfgPath, (line) => warnings.push(line));
    await sleep(300);

    const said = warnings.join('\n');
    assert.match(said, /idle\.overlays\.clock/, 'the retired key is named');
    assert.match(said, /idle\.overlays\.weather/, 'and so is the other one');
    assert.doesNotMatch(said, /idle\.overlays\.photoInfo/, 'but a live key is not');
    assert.match(said, /Settings screen/, 'and it says where the setting went');

    await t.stop();
  });

  test('the date and weather hide independently of the clock', async () => {
    /*
     * Three lines on the Home hero and the two screensavers, each with its own
     * switch: hiding the clock must not take the date with it, and neither
     * must touch the weather.
     */
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    t.panel.send({ t: 'pref', id: 1, key: 'homeDate', value: false });
    t.panel.send({ t: 'pref', id: 2, key: 'homeWeather', value: false });
    await waitFor(() => t.panel.prefs.homeDate === false, 'the date to hide');
    await waitFor(() => t.panel.prefs.homeWeather === false, 'the weather to hide');

    assert.equal(t.panel.prefs.homeTime, true, 'the clock was left alone');
    assert.equal(t.panel.prefs.photoScreensaverDate, true, 'and so was the other view');

    await t.stop();
  });

  test('hiding Settings is a per-panel choice like the rest', async () => {
    /*
     * The panel-side half of this — the nav collapsing, and the corner press
     * that brings it back — is in the panel. What the backend has to get
     * right is that it is per panel: finishing the office wall must not lock
     * somebody out of the kitchen one.
     */
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const office = new PhotoPanel(t.panel.port, 'office');
    const kitchen = new PhotoPanel(t.panel.port, 'kitchen');
    await office.connect();
    await kitchen.connect();

    assert.equal(office.prefs.showSettings, true, 'a fresh panel shows Settings');

    office.send({ t: 'pref', id: 1, key: 'showSettings', value: false });
    await waitFor(() => office.prefs.showSettings === false, 'the office panel to finish');

    await sleep(200);
    assert.equal(kitchen.prefs.showSettings, true, 'the kitchen panel is untouched');

    office.close();
    kitchen.close();
    await t.stop();
  });

  test('a switch is per panel and survives a reconnect, and the microphone is no longer one', async () => {
    /*
     * A panel in a bedroom with its timer key hidden must stay that way after
     * the container restarts, and must not hide the kitchen panel's with it.
     *
     * The switch this used to be told with was the microphone's. Voice is
     * gone, and so is that preference: no panel is sent one, and a panel
     * still running the old page that writes it is refused, not stored.
     */
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const bedroom = new PhotoPanel(t.panel.port, 'bedroom');
    const kitchen = new PhotoPanel(t.panel.port, 'kitchen');
    await bedroom.connect();
    await kitchen.connect();

    assert.equal(bedroom.prefs.homeTimer, true, 'the timer key is shown by default');

    bedroom.send({ t: 'pref', id: 1, key: 'homeTimer', value: false });
    await waitFor(() => bedroom.prefs.homeTimer === false, 'the bedroom timer key to go');

    await sleep(200);
    assert.equal(kitchen.prefs.homeTimer, true, 'the kitchen panel keeps its key');

    bedroom.close();
    const again = new PhotoPanel(t.panel.port, 'bedroom');
    await again.connect();
    assert.equal(again.prefs.homeTimer, false, 'still off after reconnecting');

    assert.equal('alwaysListening' in again.prefs, false, 'there is no microphone switch to send');
    again.send({ t: 'pref', id: 2, key: 'alwaysListening', value: false });
    await waitFor(() => again.errors.some((error) => error.ref === 2), 'the microphone switch to be refused');
    assert.equal('alwaysListening' in again.prefs, false, 'and nothing was stored');

    again.close();
    kitchen.close();
    await t.stop();
  });

  test('a panel keeps its own clock and page choices too', async () => {
    /*
     * The scoping is per preference, not per kind of preference: the booleans
     * and the page list arrived separately from panel ids and have to be
     * per panel as well. A clock hidden on one wall must stay visible on the
     * other.
     */
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const office = new PhotoPanel(t.panel.port, 'office');
    const kitchen = new PhotoPanel(t.panel.port, 'kitchen');
    await office.connect();
    await kitchen.connect();

    office.send({ t: 'pref', id: 1, key: 'homeTime', value: false });
    office.send({ t: 'pref', id: 2, key: 'visiblePages', value: ['home', 'media'] });
    await waitFor(() => office.prefs.homeTime === false, 'the office clock to go');
    await waitFor(() => office.prefs.visiblePages.length === 2, 'the office pages to narrow');

    await sleep(200);
    assert.equal(kitchen.prefs.homeTime, true, 'the kitchen clock stayed');
    assert.ok(kitchen.prefs.visiblePages.length > 2, 'and its pages were untouched');

    office.close();
    kitchen.close();
    await t.stop();
  });

  test('a panel id that is not one falls back to the shared settings', async () => {
    // The id ends up as a key in a JSON file on disk. Anything that could
    // confuse that is not an id, and a panel offering one is treated as a
    // panel that offered none.
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    const sneaky = new PhotoPanel(t.panel.port, '../../etc/passwd');
    await sneaky.connect();

    sneaky.send({ t: 'pref', id: 1, key: 'homeSide', value: 'photos' });
    await waitFor(() => sneaky.prefs.homeSide === 'photos', 'the change to apply somewhere');

    const shared = new PhotoPanel(t.panel.port);
    await shared.connect();
    assert.equal(shared.prefs.homeSide, 'photos', 'it landed in the shared block');

    const saved = JSON.parse(readFileSync(PREFS_FILE, 'utf8'));
    assert.deepEqual(Object.keys(saved.panels), [], 'and created no scope of its own');

    shared.close();
    sneaky.close();
    await t.stop();
  });

  test('a player layout is bounded and section-checked', async () => {
    /*
     * This ends up on disk and a client writes it, so everything about it is
     * bounded: ids must look like media players, headings must be ones the
     * config declares, and a speaker cannot appear twice.
     */
    const cfgPath = join(tmpdir(), 'navigator-layout.yaml');
    writeFileSync(
      cfgPath,
      `
version: 1
ui: { title: Layout, timezone: UTC }
immich: { enabled: true, sources: [{ type: random }] }
media:
  sections: [Downstairs, Outside]
  players: []
`,
    );
    rmSync(join(tmpdir(), 'panel-prefs.json'), { force: true });
    const t = await isolated(() => {}, cfgPath);

    t.panel.send({
      t: 'layout',
      id: 90,
      layout: {
        sections: {
          Downstairs: ['media_player.a', 'media_player.a', 'light.kitchen', 42],
          Nonexistent: ['media_player.b'],
        },
        hidden: ['media_player.c', 'not_an_entity'],
      },
    });

    await waitFor(
      () => t.panel.prefs.players.sections['Downstairs']?.length === 1,
      'the layout to be applied',
    );

    const saved = t.panel.prefs.players;
    assert.deepEqual(saved.sections['Downstairs'], ['media_player.a'], 'deduped, and non-players dropped');
    assert.ok(!('Nonexistent' in saved.sections), 'a heading the config does not declare is dropped');
    assert.deepEqual(saved.hidden, ['media_player.c'], 'hidden is filtered the same way');

    await t.stop();
  });

  test('refuses anything not on the allow-list', async () => {
    rmSync(PREFS_FILE, { force: true });
    const t = await isolated();

    // This arrives from a client. It reaching only a small enum is what makes
    // it uninteresting to anyone holding a panel token.
    for (const [key, value] of [
      ['homeSide', 'rm -rf'],
      ['homeSide', '../../etc/passwd'],
      ['homeSide', ''],
      ['homeTime', 'false'],
      ['photoScreensaverTime', 0],
      ['nowPlayingScreensaverTime', null],
      ['homeDate', 'false'],
      ['homeWeather', 1],
      ['photoScreensaverWeather', {}],
      ['rememberPage', 'true'],
      // lastPage names a page, and only one the panel could navigate to.
      // `settings` is a Route but not a PanelPage, so it is refused here for
      // the same reason the panel never records it.
      ['lastPage', 'settings'],
      ['lastPage', '../../etc/passwd'],
      ['lastPage', 42],
      ['lastPage', ['controls']],
      // Room and macro-page ids come from the user's YAML, so these are not
      // checked against a list — only against being plausibly an id at all,
      // since a client writes them to disk.
      ['lastRoom', 42],
      ['lastRoom', ''],
      ['lastRoom', '   '],
      ['lastRoom', 'x'.repeat(65)],
      ['lastRoom', ['kitchen']],
      ['lastControlPage', { id: 'lights' }],
      ['lastControlPage', 'y'.repeat(65)],
      // An Apple TV's id, also out of the YAML, so held to the same shape.
      ['plexRoom', 42],
      ['plexRoom', ''],
      ['plexRoom', 'z'.repeat(65)],
      ['plexRoom', ['office']],
      // How far a panel dims for a film is one of four words, not a number
      // and not a switch.
      ['watchDim', 'on'],
      ['watchDim', true],
      ['watchDim', 0.07],
      ['watchDim', 'darkest'],
      ['plexShowOnTv', 'false'],
      ['plexAutoSkip', 'true'],
      ['plexAutoSkip', 1],
      ['plexScreensaver', 'false'],
      ['plexOtherPlayers', 'false'],
      ['plexOtherPlayers', 0],
      ['plexServerDetails', 'false'],
      ['plexServerDetails', 0],
      ['plexRequests', 'false'],
      ['plexRequests', 0],
      // A speaker's id, from Sonos: held to the shape of an id like the rest.
      ['plexSound', 42],
      ['plexSound', ''],
      ['plexSound', 's'.repeat(65)],
      ['plexSound', ['soundbar']],
      // Which device was open: an id out of the YAML, like a room's.
      ['lastDevice', 42],
      ['lastDevice', ''],
      ['lastDevice', 'x'.repeat(65)],
      // Which devices a panel has: a short list of such ids and nothing else.
      ['shownDevices', 'living-room'],
      ['shownDevices', { 0: 'living-room' }],
      ['shownDevices', ['living-room', 'living-room']],
      ['shownDevices', ['living-room', 42]],
      ['shownDevices', ['']],
      ['shownDevices', ['y'.repeat(65)]],
      ['shownDevices', Array.from({ length: 33 }, (_, i) => `tv-${i}`)],
      // Which pages of Controls a panel has: the same.
      ['shownControlPages', 'desk-pro'],
      ['shownControlPages', { 0: 'desk-pro' }],
      ['shownControlPages', ['desk-pro', 'desk-pro']],
      ['shownControlPages', ['desk-pro', 42]],
      ['shownControlPages', ['']],
      ['shownControlPages', ['p'.repeat(65)]],
      ['shownControlPages', Array.from({ length: 33 }, (_, i) => `page-${i}`)],
      // Which Plex libraries a panel has: the same.
      ['plexLibraries', '1'],
      ['plexLibraries', ['1', '1']],
      ['plexLibraries', ['1', 2]],
      ['plexLibraries', ['']],
      ['plexLibraries', Array.from({ length: 33 }, (_, i) => String(i))],
      // Room mode: a room's id and a speaker's, and a short list of scenes.
      ['roomMode', 42],
      ['roomMode', true],
      ['roomMode', ''],
      ['roomMode', 'r'.repeat(65)],
      ['roomMode', ['living_room']],
      ['roomSpeaker', 42],
      ['roomSpeaker', ''],
      ['roomSpeaker', 's'.repeat(65)],
      ['roomScenes', 'scene.movie'],
      ['roomScenes', ['scene.movie', 'scene.movie']],
      ['roomScenes', ['scene.movie', 42]],
      ['roomScenes', ['']],
      ['roomScenes', [`scene.${'m'.repeat(250)}`]],
      ['roomScenes', Array.from({ length: 9 }, (_, i) => `scene.s${i}`)],
      ['__proto__', 'polluted'],
      ['haToken', 'stolen'],
    ]) {
      t.panel.send({ t: 'pref', id: 2, key, value });
    }
    for (const value of [['home', 'home'], ['home', 'settings'], ['home', 42], 'home']) {
      t.panel.send({ t: 'pref', id: 3, key: 'visiblePages', value });
    }
    await sleep(400);

    assert.equal(t.panel.prefs.homeSide, 'media', 'nothing invalid was applied');
    assert.ok(t.panel.errors.length > 0, 'and the panel was told why');
    // Name the keys rather than counting them: a count silently goes stale
    // the moment a legitimate preference is added, which is exactly what
    // happened when the player layout arrived.
    assert.deepEqual(
      Object.keys(t.panel.prefs).sort(),
      [
        'appleTvSwipePad',
        'backdropScene',
        'backdropSlot',
        'homeDate',
        'homeSide',
        'homeTime',
        'homeTimer',
        'homeWeather',
        'lastControlPage',
        'lastDevice',
        'lastPage',
        'lastRoom',
        'layoutEditing',
        'look',
        'meetingPromptEverywhere',
        'nowPlayingScreensaverDate',
        'nowPlayingScreensaverTime',
        'pageButtons',
        'pageLayouts',
        'photoScreensaverDate',
        'photoScreensaverTime',
        'photoScreensaverWeather',
        'players',
        'plexAutoSkip',
        'plexLibraries',
        'plexOtherPlayers',
        'plexRequests',
        'plexRoom',
        'plexScreensaver',
        'plexServerDetails',
        'plexShowOnTv',
        'plexSound',
        'rememberPage',
        'roomMode',
        'roomScenes',
        'roomSpeaker',
        'screensaverMode',
        'showSettings',
        'shownControlPages',
        'shownDevices',
        'theme',
        'visiblePages',
        'watchDim',
        'zunoAnswer',
        'zunoItemLink',
        'zunoPlays',
        'zunoPress',
      ],
      'no extra keys were introduced by a hostile payload',
    );
    assert.equal(t.panel.prefs.lastPage, null, 'no bad page name was applied');
    assert.equal(t.panel.prefs.lastRoom, null, 'nor a room id that is not one');
    assert.equal(t.panel.prefs.lastControlPage, null, 'nor a macro page id that is not one');
    assert.equal(t.panel.prefs.plexRoom, null, 'nor an Apple TV id that is not one');
    assert.equal(t.panel.prefs.watchDim, 'off', 'nor did anything that is not a level dim the panel');
    assert.equal(t.panel.prefs.plexShowOnTv, true, 'and the string "false" did not turn it off');
    assert.equal(t.panel.prefs.plexAutoSkip, false, 'nor did anything but a real true start skipping intros');
    assert.equal(t.panel.prefs.plexScreensaver, true, 'nor did a string take Plex off the idle screen');
    assert.equal(t.panel.prefs.plexOtherPlayers, true, 'or hide the players that are not in the config');
    assert.equal(t.panel.prefs.plexServerDetails, true, 'or take the server\'s details off the page');
    assert.equal(t.panel.prefs.plexRequests, true, 'or turn off asking for what is not in the library');
    assert.equal(t.panel.prefs.plexSound, null, 'and nothing that is not an id became the room\'s speaker');
    assert.equal(t.panel.prefs.plexLibraries, null, 'nor did a list that is not one take a library off the page');
    assert.equal(t.panel.prefs.lastDevice, null, 'no device id that is not one was remembered');
    assert.equal(t.panel.prefs.shownDevices, null, 'and the panel still has every device');
    assert.equal(t.panel.prefs.shownControlPages, null, 'and every page of Controls');
    assert.equal(t.panel.prefs.rememberPage, true, 'and the string "true" was refused');
    assert.equal(t.panel.prefs.roomMode, null, 'nothing that is not a room id put the panel in room mode');
    assert.equal(t.panel.prefs.roomSpeaker, null, 'or gave the room a speaker');
    assert.equal(t.panel.prefs.roomScenes, null, 'and the bar\'s scenes are still the panel\'s to choose');
    await t.stop();
  });
});

describe('diagnosability', () => {
  /*
   * The bug these exist for: a working config returned zero photos, the panel
   * said "check your sources", and the backend logged nothing at all. Every
   * Immich failure except 401/403 was invisible at the default log level, so
   * the one place that knew what had happened threw it away.
   *
   * Each of these gets its own backend and its own Immich. They are about
   * what happens on a *fresh* start against a misconfigured server, and a
   * shared backend would answer them from a playlist filled earlier — which
   * is exactly the buffering that hid the problem in the first place.
   */

  test('an empty result is distinguishable from a failed query', async () => {
    const t = await isolated((s) => {
      s.failWith = 500;
    });

    const batch = await t.panel.request(5);
    assert.equal(batch.length, 0, 'precondition: a failing Immich yields no photos');

    // The panel must be able to tell the user WHY. Without this it shows an
    // empty grid that looks exactly like an empty library.
    await waitFor(() => t.panel.health.immichError !== null, 'an error reason to reach the panel');
    assert.match(t.panel.health.immichError, /500/, 'the reason names the actual status');

    await t.stop();
  });

  test('a rejected API key is reported as such, not as an empty library', async () => {
    // Real Immich leaves /server/ping unauthenticated, so a bad key pings
    // perfectly happily. Health must not be fooled by that.
    const t = await isolated((s) => {
      s.expectedKey = 'a-different-key';
    });

    // Crucially, WITHOUT asking for photos first. The startup health check is
    // the thing under test: it used to call /server/ping, which needs no
    // credentials at all, so a wrong key reported a healthy Immich until
    // something actually tried to use it.
    await waitFor(
      () => t.panel.health.immich === 'disconnected',
      'health to reflect that the key is refused',
    );
    await waitFor(() => t.panel.health.immichError !== null, 'an auth failure to reach the panel');
    assert.match(
      t.panel.health.immichError,
      /API key|401/i,
      `expected an auth reason, got: ${t.panel.health.immichError}`,
    );

    await t.stop();
  });

  test('the Home card interval defaults to 15s and is clamped', async () => {
    const t = await isolated();
    assert.equal(t.panel.config.immich.homeCardSeconds, 15, 'unset means 15 seconds');
    await t.stop();

    const cfgPath = join(tmpdir(), 'navigator-photos-cardsecs.yaml');
    // 0 must survive as 0 — it is the documented way to hold one photo, not a
    // missing value to be defaulted. A silly value gets clamped rather than
    // rejected, so a typo does not stop the card working.
    for (const [written, expected] of [
      [0, 0],
      [90, 90],
      [999999, 3600],
      [-5, 0],
    ]) {
      writeFileSync(
        cfgPath,
        `
version: 1
ui: { title: Card, timezone: UTC }
immich:
  enabled: true
  homeCardSeconds: ${written}
  sources: [{ type: random }]
media: { players: [] }
`,
      );
      const c = await isolated(() => {}, cfgPath);
      assert.equal(
        c.panel.config.immich.homeCardSeconds,
        expected,
        `homeCardSeconds: ${written} should reach the panel as ${expected}`,
      );
      await c.stop();
    }
  });

  test('portrait pairing is on by default and can be switched off', async () => {
    // The panel decides the collage layout, but it can only honour a setting
    // the backend actually parses and forwards.
    const t = await isolated();
    assert.equal(
      t.panel.config.immich.pairPortraits,
      true,
      'unset means on — a portrait alone wastes two thirds of a 16:9 panel',
    );
    await t.stop();

    const offConfig = join(tmpdir(), 'navigator-photos-nopair.yaml');
    writeFileSync(
      offConfig,
      `
version: 1
ui: { title: No Pair, timezone: UTC }
immich:
  enabled: true
  pairPortraits: false
  sources: [{ type: random }]
media: { players: [] }
`,
    );
    const off = await isolated(() => {}, offConfig);
    assert.equal(off.panel.config.immich.pairPortraits, false, 'an explicit false is honoured');
    await off.stop();
  });

  test('works against Immich older than 1.133, which had no `visibility`', async () => {
    // 1.133 renamed isArchived -> visibility. Immich rejects unknown
    // properties outright, so on an older server every query 400s and the
    // slideshow is empty forever — with no error anywhere near it.
    const t = await isolated((s) => {
      s.legacyArchiveField = true;
    });

    const batch = await t.panel.request(10);
    assert.ok(batch.length > 0, 'photos must still arrive from a pre-1.133 server');

    const random = t.immich.searches
      .filter((s) => s.path === '/api/search/random')
      .map((s) => s.dto);
    assert.ok(
      random.some((d) => 'visibility' in d),
      'it should try the modern field first',
    );
    assert.ok(
      random.some((d) => d.isArchived === false),
      'and fall back to the legacy one on rejection',
    );

    await t.stop();
  });
});
