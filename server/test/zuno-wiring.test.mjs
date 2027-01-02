import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { createServer as netCreateServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { WebSocket } from 'ws';

/**
 * Zuno, as it is wired into the server: the environment that switches it on,
 * the route its webhook calls, the socket messages a panel sends and is
 * sent, the one Plex key that is handed to it, and the stored page lists
 * that are given its page.
 *
 * What Zuno itself decides is tested in zuno.test.mjs, against stubs. These
 * run the real server — `dist/server.js`, with the real Apple TV bridge over
 * a fake Apple TV and a stand-in Plex server — because what would fail
 * silently here is all in the joins:
 *
 *  - a webhook route that answers somebody it should not: with Zuno off,
 *    without the token, on the word of a header anybody can write, or by
 *    reading a megabyte before it says no
 *  - a call that is taken and never reaches a panel, or a GET that does
 *  - Up next on the Plex page opening the Plex app over a Zuno that was
 *    playing
 *  - a server that says or does anything about Zuno when nobody asked it to
 *  - an upgrade that never shows a panel the new page, or shows it to a
 *    panel that was deliberately kept to one
 */

const { Hub, PrefsStore } = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));
const SERVER = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const FAKE_PYATV = fileURLToPath(new URL('./fake-pyatv', import.meta.url));

const PANEL_TOKEN = 'wiring-test-panel-token';
const PLEX_TOKEN = 'wiring-test-plex-token';
/** What Zuno's webhook has to present, where a test sets one. */
const HOOK = 'wiring-test-hook-token';
const ZUNO = 'com.ellisn.Zuno';
const HOOK_PATH = '/api/zuno/webhook';
/** The most the route reads: `MAX_ZUNO_BODY_BYTES` in server/src/index.ts. */
const LIMIT = 8192;

const LIVING = { id: 'living-room', name: 'Living Room', host: '10.0.0.10' };
const TARGET = `atv:${LIVING.id}`;

/**
 * The lines of a log that say anything of Zuno. The log names directories —
 * the checkout, the temporary one the config is in — and what somebody has
 * called those is not the server saying something.
 */
const CHECKOUT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
function zunoLines(logs) {
  return logs.split('\n').filter((line) => /zuno/i.test(line.replaceAll(CHECKOUT, '').replaceAll(tmpdir(), '')));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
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

/* ── The stand-ins ─────────────────────────────────────────────────────── */

/**
 * A Plex server that lists one session — Zuno's, played from the living
 * room's address — and knows the episode, and the one after it.
 */
const EPISODES = {
  211: {
    ratingKey: '211', type: 'episode', title: 'The Target', grandparentTitle: 'The Wire', parentIndex: 1, index: 1,
    duration: 3_600_000, Media: [{ Part: [{ id: 9211, Stream: [] }] }],
  },
  212: {
    ratingKey: '212', type: 'episode', title: 'The Detail', grandparentTitle: 'The Wire', parentIndex: 1, index: 2,
    duration: 3_500_000, Media: [{ Part: [{ id: 9212, Stream: [] }] }],
  },
};
const ZUNO_SESSION = {
  ratingKey: '211', sessionKey: '7', type: 'episode', title: 'The Target', grandparentTitle: 'The Wire',
  parentIndex: 1, index: 1, viewOffset: 100_000, duration: 3_600_000, Session: { id: 'session-7' }, User: { title: 'alex' },
  Player: { product: 'Zuno', title: 'Living Room Apple TV', state: 'playing', address: LIVING.host, machineIdentifier: 'zuno-1' },
};

function plexServer(sessions = []) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://plex.invalid');
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-plex-token'] !== PLEX_TOKEN) return json(401, {});
      if (url.pathname === '/') {
        return json(200, { MediaContainer: { machineIdentifier: 'abc123machine', friendlyName: 'Attic', version: '1.40.0' } });
      }
      if (url.pathname === '/status/sessions') return json(200, { MediaContainer: { size: sessions.length, Metadata: sessions } });
      const title = /^\/library\/metadata\/(\d+)$/.exec(url.pathname);
      if (title) {
        const item = EPISODES[title[1]];
        return item ? json(200, { MediaContainer: { Metadata: [item] } }) : json(404, {});
      }
      if (url.pathname === '/playQueues' && req.method === 'POST') {
        return json(200, {
          MediaContainer: {
            playQueueSelectedItemID: 71,
            Metadata: [{ ...EPISODES[211], playQueueItemID: 71 }, { ...EPISODES[212], playQueueItemID: 72 }],
          },
        });
      }
      return json(404, {});
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** Every backend a test started, stopped whatever became of the test. */
const started = [];
after(async () => {
  for (const backend of started.splice(0)) await backend.stop();
});

/**
 * The real server, in a directory of its own.
 *
 * Its Apple TV bridge is the real one too, run over the fake pyatv the
 * bridge's own tests use: `control` is that fake's scenario, and `launches`
 * is everything it was asked to open. With no Apple TV in `appleTvs` no
 * bridge is started at all.
 */
async function boot({ env = {}, appleTvs = [], control = {}, plex = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'navigator-wiring-'));
  const config = join(dir, 'dashboard.yaml');
  const listed = appleTvs.map((tv) => `    - { id: ${tv.id}, name: ${tv.name}, host: ${tv.host} }`).join('\n');
  writeFileSync(config, `version: 1\ncontrols:\n  appleTvs:${listed ? `\n${listed}` : ' []'}\n`);
  const controlFile = join(dir, 'fake-atv.json');
  const callsFile = join(dir, 'fake-atv.log');
  writeFileSync(controlFile, JSON.stringify(control));
  const pms = plex === null ? null : await plexServer(plex);
  const port = await freePort();

  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      PANEL_TOKEN,
      CONFIG_PATH: config,
      HA_URL: '',
      HA_TOKEN: '',
      IMMICH_URL: '',
      IMMICH_API_KEY: '',
      SONOS_HOST: '',
      SONOS_DISCOVERY: '',
      SEERR_URL: '',
      SEERR_API_KEY: '',
      PLEX_URL: pms ? `http://127.0.0.1:${pms.address().port}` : '',
      PLEX_TOKEN: pms ? PLEX_TOKEN : '',
      // Named and emptied, so that whatever the shell running the tests has set is not what is tested.
      ZUNO_ENABLED: '',
      ZUNO_WEBHOOK_TOKEN: '',
      // Everything is wanted: some of these tests are about what is NOT said.
      LOG_LEVEL: 'debug',
      PYTHONPATH: FAKE_PYATV,
      PYTHONUNBUFFERED: '1',
      FAKE_ATV_CONTROL: controlFile,
      FAKE_ATV_LOG: callsFile,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stopped = false;
  const backend = {
    port,
    base: `http://127.0.0.1:${port}`,
    dir,
    /** Everything it wrote to its log. */
    logs: '',
    /** Everything the fake Apple TV had done to it, oldest first. */
    get calls() {
      if (!existsSync(callsFile)) return [];
      return readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    /** Everything it was asked to open — a bundle id or a link — oldest first. */
    get launches() {
      return backend.calls.filter((call) => call.event === 'launch').map((call) => call.app);
    },
    /** Change what the fake Apple TV is doing. The bridge finds out when it next asks. */
    show(scenario) {
      writeFileSync(controlFile, JSON.stringify(scenario));
    },
    panels: [],
    /** A panel, connected and holding its snapshot. */
    async panel() {
      const panel = new Panel(port);
      backend.panels.push(panel);
      await panel.connect();
      return panel;
    },
    /** Call the webhook the way Zuno would. */
    hook({ method = 'POST', path = HOOK_PATH, token = HOOK, body, headers = {} } = {}) {
      return fetch(`${backend.base}${path}`, {
        method,
        headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const panel of backend.panels) panel.close();
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          child.once('exit', resolve);
          setTimeout(resolve, 3000);
        });
      }
      if (pms) await new Promise((resolve) => pms.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  started.push(backend);
  child.stdout.on('data', (chunk) => { backend.logs += chunk; });
  child.stderr.on('data', (chunk) => { backend.logs += chunk; });

  await waitFor(async () => {
    try {
      return (await fetch(`${backend.base}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 'the backend to listen');
  return backend;
}

/** A panel's socket: its snapshot, what Zuno has been since, and every answer it was given. */
class Panel {
  constructor(port) {
    this.port = port;
    this.hello = null;
    /** Zuno as this panel knows it: from `hello`, then from each `zuno-live`. */
    this.live = null;
    this.pushes = 0;
    /** The Apple TVs as the bridge last reported them, once it has. */
    this.appleTvs = [];
    this.messages = [];
    this.sequence = 0;
  }

  async connect() {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?t=${PANEL_TOKEN}`);
    this.ws.on('message', (data) => {
      const message = JSON.parse(data.toString());
      this.messages.push(message);
      if (message.t === 'hello') {
        this.hello = message;
        this.live = message.zuno ?? null;
      } else if (message.t === 'zuno-live') {
        this.live = message.live;
        this.pushes += 1;
      } else if (message.t === 'apple-tvs') {
        this.appleTvs = message.appleTvs;
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    await waitFor(() => this.hello, 'hello');
  }

  /** Send a request and wait for whatever answers it: its result, or an `error`. */
  async ask(t, req, timeoutMs = 20_000) {
    const id = ++this.sequence;
    this.ws.send(JSON.stringify({ t, id, req }));
    return waitFor(() => this.messages.find((message) => message.ref === id), `an answer to ${t} #${id}`, timeoutMs);
  }

  /** The texts of the activity lines of one kind, newest first. */
  lines(kind) {
    return (this.live?.activity ?? []).filter((line) => line.kind === kind).map((line) => line.text);
  }

  player(id = TARGET) {
    return this.live?.players.find((player) => player.id === id) ?? null;
  }

  close() {
    this.ws?.close();
  }
}

/** How long a call made by hand is given: a server that sat waiting for a body must fail a test, not hang it. */
const PATIENCE_MS = 5_000;

/**
 * A call that says how long its body is and sends none of it, so that what
 * comes back was decided on the header alone.
 */
function declare(port, length, headers) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path: HOOK_PATH, method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': String(length) },
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('The server waited for a body it had been told the length of'));
    }, PATIENCE_MS);
    req.on('response', (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, text });
        req.destroy();
      });
    });
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.flushHeaders();
  });
}

/** A call that does not say how long its body is. Resolves with the status, or with how it was cut off. */
function stream(port, chunks, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: HOOK_PATH, method: 'POST', headers });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('The server neither answered nor hung up'));
    }, PATIENCE_MS);
    const done = (outcome) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => done({ status: res.statusCode }));
    });
    req.on('error', (error) => done({ cut: error.code ?? error.message }));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

/** A call's body of exactly `bytes` bytes, and a title to look for afterwards. */
function sized(bytes, title) {
  const empty = JSON.stringify({ event: 'paused', title, pad: '' });
  return JSON.stringify({ event: 'paused', title, pad: 'x'.repeat(bytes - empty.length) });
}

/* ── Switched off ──────────────────────────────────────────────────────── */

describe('with Zuno switched off', () => {
  // As the container is first run, and as its smoke test runs it: no Plex, no Zuno, no Apple TV.
  let off;
  before(async () => {
    off = await boot();
  });
  after(() => off.stop());

  test('the webhook is not there, whatever is sent to it', async () => {
    for (const method of ['POST', 'PUT']) {
      for (const path of [HOOK_PATH, `${HOOK_PATH}/playing`]) {
        for (const token of [null, HOOK, PANEL_TOKEN]) {
          const res = await off.hook({ method, path, token, body: { event: 'playing', title: 'Pilot' } });
          assert.equal(res.status, 404, `${method} ${path}`);
          assert.deepEqual(await res.json(), { error: 'not found' });
        }
      }
    }
  });

  test('a panel is told Zuno is not there to choose, and is sent nothing of it', async () => {
    const panel = await off.panel();
    assert.equal(panel.hello.health.zuno, false);
    assert.deepEqual(panel.hello.zuno, { players: [], activity: [], webhook: 'address' });
  });

  test('a panel that asks anyway is told how to switch it on', async () => {
    const panel = await off.panel();
    const answer = await panel.ask('zuno', { kind: 'open', target: TARGET });
    assert.equal(answer.t, 'error');
    assert.equal(answer.code, 'zuno_failed');
    assert.match(answer.message, /ZUNO_ENABLED=true/);
  });

  test('nothing about Zuno is written to the log', async () => {
    // After everything above has been asked of it, at the most talkative level there is.
    const panel = await off.panel();
    await panel.ask('zuno', { kind: 'check', target: TARGET });
    await sleep(100);
    assert.match(off.logs, /Listening on/, 'sanity: the log was read');
    assert.deepEqual(zunoLines(off.logs), []);
  });

  test('a token without ZUNO_ENABLED switches nothing on, and is not remarked on', async () => {
    const plexOnly = await boot({ plex: [], env: { ZUNO_WEBHOOK_TOKEN: 'short' } });
    const panel = await plexOnly.panel();
    assert.equal(panel.hello.health.plex, true, 'sanity: Plex is configured');
    assert.equal(panel.hello.health.zuno, false);
    assert.equal((await plexOnly.hook({ token: 'short', body: {} })).status, 404);
    assert.deepEqual(zunoLines(plexOnly.logs), []);
    await plexOnly.stop();
  });

  test('ZUNO_ENABLED without a Plex server stays off, and the log says why', async () => {
    const noPlex = await boot({ env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: HOOK }, appleTvs: [LIVING] });
    const panel = await noPlex.panel();
    assert.equal(panel.hello.health.zuno, false);
    assert.deepEqual(panel.hello.zuno.players, [], 'no Apple TV is offered as somewhere Zuno plays');
    assert.equal((await noPlex.hook({ body: {} })).status, 404);
    assert.match(noPlex.logs, /WARN\s+\[env\] ZUNO_ENABLED is set but PLEX_URL \/ PLEX_TOKEN are not/);
    assert.doesNotMatch(noPlex.logs, /Zuno: on/);
    await noPlex.stop();
  });
});

describe('what the environment is warned about', () => {
  test('a short webhook token, and one that is also the panel token — without either being written down', async () => {
    const shared = 'shared-token';
    const careless = await boot({ plex: [], env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: shared, PANEL_TOKEN: shared } });
    assert.match(careless.logs, /WARN\s+\[env\] ZUNO_WEBHOOK_TOKEN is only 12 characters/);
    assert.match(careless.logs, /WARN\s+\[env\] ZUNO_WEBHOOK_TOKEN is the same as PANEL_TOKEN/);
    assert.ok(!careless.logs.includes(shared), 'the token itself is not in the log');
    // Warned about, not refused: it is still the token.
    assert.equal((await careless.hook({ token: shared, body: {} })).status, 204);
    await careless.stop();
  });

  test('a long token of its own is not warned about, and the log says Zuno is on without saying the token', async () => {
    const careful = await boot({ plex: [], env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: HOOK } });
    assert.match(careful.logs, /INFO\s+\[server\] Zuno: on — its webhook is let in by ZUNO_WEBHOOK_TOKEN/);
    assert.doesNotMatch(careful.logs, /ZUNO_WEBHOOK_TOKEN is /);
    assert.ok(!careful.logs.includes(HOOK));
    await careful.stop();
  });
});

/* ── The webhook, let in by its token ──────────────────────────────────── */

describe('the webhook, with a token set', () => {
  /*
   * One backend for the lot, and the order matters in one respect: a call
   * that is turned away or cannot be read is written to the page once a
   * minute AT MOST, whatever it was. So the unreadable call, whose line is
   * looked for, comes before the calls that are turned away.
   */
  let on;
  /** A panel that is connected throughout: what it is pushed is what a wall panel would see. */
  let wall;
  before(async () => {
    // Spaces round the token are a stray character in a .env, not part of it.
    on = await boot({ plex: [], appleTvs: [LIVING], env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: `  ${HOOK}  ` } });
    wall = await on.panel();
  });
  after(() => on.stop());

  /** The newest `heard` line says this, on the panel that is connected. */
  const heard = (text) => waitFor(() => wall.lines('heard')[0] === text, `the page to say: ${text}`);
  /**
   * Send a call nothing else sends, wait for it, and say what its line is.
   * Everything sent before it has been dealt with by then, so the calls the
   * page has heard are exactly this one and the ones it had — or something
   * that should not have been heard was. (The page keeps thirty lines; this
   * file writes fewer.)
   */
  let markers = 0;
  async function marker() {
    markers += 1;
    const line = `Zuno says "Marker ${markers}" is paused`;
    assert.equal((await on.hook({ body: { event: 'paused', title: `Marker ${markers}`, device: 'Living Room Apple TV' } })).status, 204);
    await heard(line);
    return line;
  }

  test('a panel is told Zuno is there to choose, and that a token lets the webhook in', () => {
    assert.equal(wall.hello.health.zuno, true);
    assert.equal(wall.hello.zuno.webhook, 'token');
    assert.deepEqual(wall.hello.zuno.players.map((player) => [player.id, player.name]), [[TARGET, 'Living Room']]);
  });

  test('a call with the token is taken by POST and by PUT, and a connected panel is pushed it', async () => {
    const posted = await on.hook({
      body: {
        device: 'Living Room Apple TV', duration: 1320, episode: 1, event: 'playing', position: 0, profile: 'Alex',
        season: 1, show: 'My Favourite Show', title: 'Pilot', type: 'episode',
      },
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(posted.status, 204);
    assert.equal(posted.headers.get('cache-control'), 'no-store');
    assert.equal(await posted.text(), '');
    await heard('Zuno says "Pilot" is playing');
    assert.ok(wall.pushes > 0, 'it arrived as a push, not by asking');
    const line = wall.live.activity.find((entry) => entry.kind === 'heard');
    assert.equal(line.target, TARGET, 'and was put to the Apple TV that is named in it');
    assert.equal(typeof wall.player().heardAt, 'number');

    const put = await on.hook({ method: 'PUT', body: { event: 'paused', title: 'Pilot', device: 'Living Room Apple TV' } });
    assert.equal(put.status, 204);
    await heard('Zuno says "Pilot" is paused');
  });

  test('a panel that connects afterwards finds the calls in its snapshot', async () => {
    const late = await on.panel();
    assert.ok(late.hello.zuno.activity.some((line) => line.kind === 'heard' && line.text === 'Zuno says "Pilot" is playing'));
    assert.equal(typeof late.hello.zuno.players[0].heardAt, 'number');
  });

  test('the address a call was sent to says what it is, when the call does not', async () => {
    const res = await on.hook({ path: `${HOOK_PATH}/finished`, body: { title: 'Pilot', device: 'Living Room Apple TV' } });
    assert.equal(res.status, 204);
    await heard('Zuno says "Pilot" has finished');
  });

  test('a call with nothing in it is a test call', async () => {
    assert.equal((await on.hook()).status, 204);
    await heard('Zuno sent a test call');
    await marker();
    assert.equal((await on.hook({ method: 'PUT', body: ' \n' })).status, 204);
    await heard('Zuno sent a test call');
  });

  test('a call that cannot be read is answered 400, and the page says that Zuno called', async () => {
    const was = wall.lines('heard');
    const res = await on.hook({ body: '{"event": "playing", "title": ' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Expected a JSON object' });
    // JSON, but not a call.
    for (const body of ['[{"event":"playing"}]', '"playing"', '12', 'null']) {
      assert.equal((await on.hook({ body })).status, 400, body);
    }
    const line = await marker();
    assert.deepEqual(wall.lines('heard'), [line, ...was], 'nothing was made of any of them');
    assert.deepEqual(wall.lines('problem'), ['Zuno called, but what it sent could not be read'], 'said once, for the five of them');
  });

  test('a GET is not a call', async () => {
    const was = wall.lines('heard');
    for (const method of ['GET', 'HEAD']) {
      for (const token of [HOOK, PANEL_TOKEN]) {
        for (const path of [HOOK_PATH, `${HOOK_PATH}/playing`]) await on.hook({ method, path, token });
      }
    }
    // Nor is any other way of asking, or an address that is not the route's.
    assert.equal((await on.hook({ method: 'DELETE' })).status, 405);
    assert.equal((await on.hook({ method: 'PATCH', body: { event: 'playing', title: 'Patched' } })).status, 405);
    assert.equal((await on.hook({ path: `${HOOK_PATH}/PLAYING`, body: { title: 'Shouted' } })).status, 405);
    assert.equal((await on.hook({ path: `${HOOK_PATH}/playing/again`, body: { title: 'Twice' } })).status, 405);
    assert.equal((await on.hook({ path: `${HOOK_PATH}/`, body: { title: 'Slash' } })).status, 405);
    assert.equal((await on.hook({ path: `${HOOK_PATH}s`, body: { title: 'Plural' } })).status, 405);
    const line = await marker();
    assert.deepEqual(wall.lines('heard'), [line, ...was], 'only the marker was heard');
  });

  test('a call as long as the limit is taken, and one byte more is answered 413', async () => {
    const most = await on.hook({ body: sized(LIMIT, 'Just Fits'), headers: { 'content-type': 'application/json' } });
    assert.equal(most.status, 204);
    await heard('Zuno says "Just Fits" is paused');

    const was = wall.lines('heard');
    const over = await on.hook({ body: sized(LIMIT + 1, 'Too Long') });
    assert.equal(over.status, 413);
    assert.deepEqual(await over.json(), { error: 'Request body too large' });
    const line = await marker();
    assert.deepEqual(wall.lines('heard'), [line, ...was], 'and nothing of it was heard');
  });

  test('a call that says it is too long is answered 413 before any of it is sent', async () => {
    // None of the megabyte it announces is ever written: the answer comes on the header.
    const res = await declare(on.port, 1_000_000, { authorization: `Bearer ${HOOK}` });
    assert.equal(res.status, 413);
    assert.equal(res.headers.connection, 'close', 'and the connection goes with it');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(res.text), { error: 'Request body too large' });
  });

  test('a call that does not say how long it is, and is too long, is cut off unanswered', async () => {
    const was = wall.lines('heard');
    const body = sized(3 * LIMIT, 'Unannounced');
    const outcome = await stream(on.port, [body.slice(0, LIMIT), body.slice(LIMIT)], { authorization: `Bearer ${HOOK}` });
    assert.equal(outcome.status, undefined, `it was answered ${outcome.status}`);
    assert.ok(outcome.cut, 'the connection was closed on it');
    const line = await marker();
    assert.deepEqual(wall.lines('heard'), [line, ...was], 'and nothing of it was heard');
    // The same way in, with a body that fits, is taken: it was the length that was refused.
    const fits = await stream(on.port, [sized(200, 'Unannounced But Short')], { authorization: `Bearer ${HOOK}` });
    assert.equal(fits.status, 204);
    await heard('Zuno says "Unannounced But Short" is paused');
  });

  test('a call without the token is answered 401, told nothing else, and not heard', async () => {
    const was = wall.lines('heard');
    const call = { event: 'playing', title: 'Smuggled', device: 'Living Room Apple TV' };
    const attempts = [
      { token: null },
      { token: 'wrong' },
      { token: `${HOOK}x` },
      { token: HOOK.toUpperCase() },
      // What opens the panel does not open this.
      { token: PANEL_TOKEN },
      { token: null, headers: { authorization: HOOK } },
      { token: null, headers: { authorization: `Basic ${Buffer.from(`zuno:${HOOK}`).toString('base64')}` } },
      // Only the header is read: a token in the address would be written down by everything it passes.
      { token: null, path: `${HOOK_PATH}?t=${HOOK}` },
      { token: null, path: `${HOOK_PATH}?token=${HOOK}` },
      { token: null, path: `${HOOK_PATH}/playing?t=${HOOK}` },
      // An Apple TV's own address lets nothing in while a token is set — least of all one a caller wrote itself.
      { token: null, headers: { 'x-forwarded-for': LIVING.host, forwarded: `for=${LIVING.host}` } },
    ];
    for (const method of ['POST', 'PUT']) {
      for (const attempt of attempts) {
        const res = await on.hook({ method, body: call, ...attempt });
        assert.equal(res.status, 401, JSON.stringify(attempt));
        assert.equal(await res.text(), '{"error":"unauthorized"}');
        assert.equal(res.headers.get('www-authenticate'), null);
      }
    }
    // Turned away before its length is looked at: what it is told does not depend on what it sent.
    const long = await declare(on.port, 1_000_000, {});
    assert.equal(long.status, 401);
    const line = await marker();
    assert.deepEqual(wall.lines('heard'), [line, ...was]);
  });

  test('neither token is sent to a panel or written to the log', async () => {
    const late = await on.panel();
    const sent = JSON.stringify([...wall.messages, ...late.messages]);
    assert.ok(sent.includes('"zuno-live"'), 'sanity: Zuno was sent');
    assert.ok(!sent.includes(HOOK), 'the webhook token was sent to a panel');
    assert.ok(!sent.includes(PLEX_TOKEN), 'the Plex token was sent to a panel');
    assert.match(on.logs, /\[zuno\]/, 'sanity: Zuno wrote to the log');
    assert.ok(!on.logs.includes(HOOK), 'the webhook token is in the log');
    assert.ok(!on.logs.includes(PLEX_TOKEN), 'the Plex token is in the log');
  });
});

/* ── The webhook, let in by where it comes from ────────────────────────── */

describe('the webhook, with no token set', () => {
  const env = { ZUNO_ENABLED: 'true' };
  const call = { event: 'playing', title: 'Pilot', device: 'Den Apple TV' };

  test('the caller at an Apple TV\'s own address is let in, with nothing to present', async () => {
    // These tests call from the loopback address, so that is where this Apple TV is said to be.
    const den = { id: 'den', name: 'Den', host: '127.0.0.1' };
    const home = await boot({ plex: [], appleTvs: [den], env });
    const panel = await home.panel();
    assert.equal(panel.hello.health.zuno, true);
    assert.equal(panel.hello.zuno.webhook, 'address');
    assert.match(home.logs, /Zuno: on — its webhook is let in by a configured Apple TV's address/);

    assert.equal((await home.hook({ token: null, body: call })).status, 204);
    await waitFor(() => panel.lines('heard')[0] === 'Zuno says "Pilot" is playing', 'the call to reach the panel');
    assert.equal(panel.live.activity[0].target, 'atv:den');
    // A token nobody set is neither needed nor a way in by itself: the address is what was believed.
    assert.equal((await home.hook({ token: 'anything', body: {} })).status, 204);
    await home.stop();
  });

  test('the same caller is turned away when no Apple TV is there, whatever it says of itself', async () => {
    const away = await boot({ plex: [], appleTvs: [LIVING], env });
    const panel = await away.panel();
    const claims = [
      {},
      { 'x-forwarded-for': LIVING.host },
      { 'x-forwarded-for': `${LIVING.host}, 127.0.0.1` },
      { forwarded: `for=${LIVING.host}` },
      { 'x-real-ip': LIVING.host },
      { 'x-client-ip': LIVING.host, 'true-client-ip': LIVING.host, 'cf-connecting-ip': LIVING.host },
      { authorization: `Bearer ${HOOK}` },
    ];
    for (const headers of claims) {
      const res = await away.hook({ token: null, body: call, headers });
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.equal(await res.text(), '{"error":"unauthorized"}');
    }
    // Said once on the page, with where it came from: from a panel, a call
    // that is turned away looks exactly like a Zuno that never called.
    await waitFor(() => panel.lines('problem').length > 0, 'the page to say a call was turned away');
    assert.equal(panel.lines('problem').length, 1, 'once, however many there were');
    assert.match(panel.lines('problem')[0], /from 127\.0\.0\.1 was turned away/);
    assert.match(panel.lines('problem')[0], /ZUNO_WEBHOOK_TOKEN/);
    assert.equal(panel.lines('heard').length, 0);
    await away.stop();
  });

  test('and when there is no Apple TV at all', async () => {
    const bare = await boot({ plex: [], env });
    const panel = await bare.panel();
    assert.equal(panel.hello.health.zuno, true);
    assert.deepEqual(panel.hello.zuno.players, []);
    assert.equal((await bare.hook({ token: null, body: call })).status, 401);
    assert.equal((await bare.hook({ token: null, body: call, headers: { 'x-forwarded-for': '127.0.0.1' } })).status, 401);
    await bare.stop();
  });
});

/* ── A panel's requests, and the Plex page's Up next ───────────────────── */

describe('a panel, and Zuno playing on an Apple TV', () => {
  /*
   * The whole of it, joined up: the Plex server lists Zuno's session, the
   * (fake) Apple TV names Zuno as the app playing, and a link sent from here
   * goes through the real bridge to be opened there.
   */
  let home;
  let panel;
  before(async () => {
    home = await boot({
      plex: [ZUNO_SESSION],
      appleTvs: [LIVING],
      env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: HOOK },
      control: {
        app: 'Zuno', appId: ZUNO, apps: [ZUNO, 'com.plexapp.plex'],
        features: ['Play', 'Pause', 'SetPosition', 'SkipForward', 'SkipBackward'],
        state: { title: 'The Target', deviceState: 'Playing', position: 100, duration: 3600, series: 'The Wire', season: 1, episode: 1 },
      },
    });
    panel = await home.panel();
    await waitFor(() => panel.player()?.ready, 'the Apple TV to be connected', 20_000);
    await waitFor(() => panel.player()?.playing?.next?.id === '212', 'Zuno to be seen playing, with the next episode known', 20_000);
  });
  after(() => home.stop());

  test('what Zuno is playing reaches the panel from the Plex server and the Apple TV together', async () => {
    // The Apple TV's word comes by the bridge's own report, whenever that is.
    await waitFor(() => panel.player().open && panel.player().playing?.sources.includes('appletv'), 'the Apple TV to name Zuno');
    const playing = panel.player().playing;
    assert.equal(playing.known, true);
    assert.equal(playing.item.id, '211');
    assert.deepEqual(playing.sources, ['plex', 'appletv']);
  });

  test('a request is answered with its result, and what it sends goes to the Apple TV', async () => {
    const launched = home.launches.length;
    const answer = await panel.ask('zuno', { kind: 'search', query: 'the wire', target: TARGET });
    assert.deepEqual(answer, {
      t: 'zuno', ref: answer.ref, result: { kind: 'sent', target: TARGET, link: 'zuno://search?q=the%20wire', confirmed: true },
    });
    assert.deepEqual(home.launches.slice(launched), ['zuno://search?q=the%20wire'], 'opened once, as it was written');
  });

  test('a request that names a play link has that link sent, and nothing pressed after it', async () => {
    // Not what a panel asks for — it names no way, and a title is then
    // started from its page — but the two links are still there to be tried.
    const keys = () => home.calls.filter((call) => call.event === 'command').length;
    const before = keys();
    const launched = home.launches.length;
    await panel.ask('zuno', { kind: 'play', id: '212', target: TARGET, resume: true, via: 'ratingKey' });
    await panel.ask('zuno', { kind: 'play', id: '212', target: TARGET, resume: true, via: 'item' });
    assert.deepEqual(home.launches.slice(launched), ['zuno://play?ratingKey=212', 'zuno://item?serverID=abc123machine&nativeID=212&play=1']);
    await sleep(2_000);
    assert.equal(keys(), before, 'no key: each of these links is one Zuno documents as playing by itself');
    assert.equal(panel.player().starting, null, 'and nothing is carried on with after a link that plays by itself');
  });

  test('a request that is refused is answered with why, under its own code', async () => {
    const refusals = [
      [{ kind: 'play', id: '../../status/sessions', target: TARGET, resume: true }, /Not a Plex item/],
      [{ kind: 'open', target: 'atv:nowhere' }, /That Apple TV is not configured/],
      [{ kind: 'open', target: 'plex:somewhere' }, /Choose an Apple TV/],
      [{ kind: 'launch', url: 'zuno://play?ratingKey=1', target: TARGET }, /Unknown Zuno request/],
      [null, /Unknown Zuno request/],
    ];
    const launched = home.launches.length;
    for (const [req, why] of refusals) {
      const answer = await panel.ask('zuno', req);
      assert.equal(answer.t, 'error', JSON.stringify(req));
      assert.equal(answer.code, 'zuno_failed');
      assert.match(answer.message, why);
    }
    assert.equal(home.launches.length, launched, 'and nothing was opened for any of them');
  });

  test('what the Plex page asks still goes to Plex, all but Up next over Zuno\'s session', async () => {
    const launched = home.launches.length;
    const keys = panel.lines('key').length;
    // Up next where Zuno is playing nothing is Plex's to answer, and Plex has nothing there either.
    for (const target of ['atv:nowhere', 'plex:somewhere', 7, null]) {
      const answer = await panel.ask('plex', { kind: 'control', target, op: 'up_next' });
      assert.equal(answer.t, 'error', String(target));
      assert.equal(answer.code, 'plex_failed');
    }
    // So is what is not a request at all.
    const nothing = await panel.ask('plex', null);
    assert.equal(nothing.code, 'plex_failed');
    assert.match(nothing.message, /Unknown Plex request/);
    // And the other keys over Zuno's session are Plex's own, as they were.
    await panel.ask('plex', { kind: 'control', target: TARGET, op: 'next' });
    await sleep(150);
    assert.equal(home.launches.length, launched, 'nothing more was opened');
    assert.equal(panel.lines('key').length, keys, 'and Zuno was asked for nothing');
  });

  // Last: it starts a title from its page, which goes on after it is answered.
  test('Up next on the Plex page starts the next episode in Zuno, not in the Plex app', async () => {
    const launched = home.launches.length;
    const page = 'zuno://item?serverID=abc123machine&nativeID=212&play=0';
    const answer = await panel.ask('plex', { kind: 'control', target: TARGET, op: 'up_next' });
    assert.deepEqual(answer, { t: 'plex', ref: answer.ref, result: { kind: 'ok' } });
    // The way a panel starts anything in Zuno: the episode's page, and OK on it after.
    assert.deepEqual(home.launches.slice(launched), [page]);
    assert.ok(!home.launches.includes('com.plexapp.plex'), 'the Plex app was not opened over it');
    await waitFor(() => panel.lines('link').includes(`Sent ${page}`), 'the activity list to say what was sent');
    // And a remote that is open there is told a title is on its way, and which.
    assert.equal(panel.player().starting?.title, 'The Wire · S1 E2 · The Detail');
  });
});

/* ── From its page ─────────────────────────────────────────────────────── */

describe('a panel, and a title to start', () => {
  /*
   * What a panel does, through everything real there is: the page's link
   * and the OK both go through the bridge to the (fake) Apple TV, what the
   * Plex server then lists is what it is judged by, and the panel is told a
   * title is on its way from the first step to the last.
   */
  test('its page is opened, OK is pressed on the Apple TV, and what starts is checked', async () => {
    const listed = [];
    const home = await boot({
      plex: listed,
      appleTvs: [LIVING],
      env: { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: HOOK },
      control: { app: null, appId: null, apps: [ZUNO], state: {} },
    });
    const panel = await home.panel();
    await waitFor(() => panel.player()?.ready, 'the Apple TV to be connected', 20_000);
    const oks = () => home.calls.filter((call) => call.event === 'command' && call.op === 'select').length;
    // Zuno is up there: it has just called. (One that is not is opened first, and waited for.)
    assert.equal((await home.hook({ body: { event: 'test', device: 'Living Room Apple TV' } })).status, 204);

    assert.equal(panel.player().starting, null);
    const asked = Date.now();
    const answer = await panel.ask('zuno', { kind: 'play', id: '212', target: TARGET, resume: true });
    const page = 'zuno://item?serverID=abc123machine&nativeID=212&play=0';
    assert.deepEqual(answer.result, { kind: 'sent', target: TARGET, link: page, confirmed: true });
    // Told before it was answered: the push is on the socket ahead of the reply.
    const starting = panel.player().starting;
    assert.equal(starting?.title, 'The Wire · S1 E2 · The Detail');
    assert.ok(starting.at >= asked - 1000 && starting.at <= Date.now(), 'since when it was asked for');
    assert.equal(oks(), 0, 'not with the link: the page has to be up first');
    await waitFor(() => oks() === 1, 'OK to be pressed on the Apple TV', 10_000);
    // It plays, and the Plex server says which title it is.
    listed.push({ ...ZUNO_SESSION, ratingKey: '212', sessionKey: '8', title: 'The Detail', index: 2, Session: { id: 'session-8' } });
    await waitFor(() => panel.lines('seen').some((line) => /^Seen on the Plex server/.test(line)), 'the page to say what was seen', 10_000);
    await sleep(2_500);
    assert.equal(oks(), 1, 'and once: it was the episode that was asked for');
    assert.deepEqual(home.launches, [page]);
    assert.ok(panel.lines('key').includes('Pressed OK on its page'));
    assert.deepEqual(panel.lines('problem'), []);
    // Seen playing, so it is not on its way any more: the remote is its own.
    await waitFor(() => panel.player().starting === null, 'the panel to be told it has started', 5_000);
    assert.equal(panel.player().playing?.item.id, '212');
    await home.stop();
  });
});

/* ── How soon ──────────────────────────────────────────────────────────── */

describe('how soon a panel is told', () => {
  /*
   * Left to itself the watcher looks every ten seconds while Zuno is neither
   * open nor playing, and asks the Plex server nothing while no panel is
   * connected. Two things are wired to make it look sooner, and either could
   * come unwired with nothing wrong on the page — only late. So these two are
   * about time, and each allows at most half of what the wait would be.
   */
  const env = { ZUNO_ENABLED: 'true', ZUNO_WEBHOOK_TOKEN: HOOK };
  const ZUNO_IN_FRONT = { app: 'Zuno', appId: ZUNO, apps: [ZUNO], state: { title: 'The Target', deviceState: 'Playing' } };
  const ELSEWHERE = { app: 'Settings', appId: 'com.apple.TVSettings', apps: [ZUNO], state: {} };

  test('a panel that connects is shown what Zuno is playing then, not at the next look', async () => {
    const home = await boot({ plex: [ZUNO_SESSION], appleTvs: [LIVING], env, control: ELSEWHERE });
    // Nobody is connected, so nothing is known of the session — and the look
    // the Apple TV's first report asks for has to have come and gone, or it
    // would be that, and not the panel, that this saw.
    await waitFor(() => home.calls.some((call) => call.event === 'connect'), 'the Apple TV to be connected', 20_000);
    await sleep(1500);
    const panel = await home.panel();
    assert.equal(panel.hello.zuno.players[0].playing, null, 'sanity: it was not already known');
    await waitFor(() => panel.player()?.playing?.item?.id === '211', 'the panel to be shown what is playing', 5_000);
    await home.stop();
  });

  test('what an Apple TV reports reaches a panel with it', async () => {
    const home = await boot({ plex: [], appleTvs: [LIVING], env, control: ELSEWHERE });
    const panel = await home.panel();
    await waitFor(() => panel.player()?.ready, 'the Apple TV to be connected', 20_000);
    assert.equal(panel.player().open, false);
    // A second panel makes the watcher look now, so its next look of its own is a full ten seconds off.
    await home.panel();
    home.show(ZUNO_IN_FRONT);
    await waitFor(() => panel.appleTvs.find((tv) => tv.id === LIVING.id)?.appId === ZUNO, 'the Apple TV to say Zuno is in front', 15_000);
    await waitFor(() => panel.player().open, 'the Zuno page to say so too', 2_000);
    await home.stop();
  });
});

/* ── The hub on its own ────────────────────────────────────────────────── */

describe('the panel hub', () => {
  const LIVE = {
    players: [{ id: TARGET, name: 'Living Room', appleTv: LIVING.id, ready: true, open: false, playing: null, sleep: null, heardAt: null }],
    activity: [{ at: 1, kind: 'link', target: TARGET, text: 'Sent zuno://play?ratingKey=123' }],
    webhook: 'token',
  };
  const minimal = {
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
  };
  const hubs = [];
  after(() => {
    for (const { hub, server } of hubs) {
      hub.close();
      server.close();
    }
  });

  async function hubWith(deps) {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const hub = new Hub(server, { ...minimal, ...deps });
    hubs.push({ hub, server });
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const next = (pred) => waitFor(() => messages.find(pred), 'a message', 2000);
    await next((message) => message.t === 'hello');
    return { hub, ws, messages, next };
  }

  test('wired without Zuno, it says so, and its snapshot is an empty one', async () => {
    const { ws, messages, next } = await hubWith({});
    assert.deepEqual(messages[0].zuno, { players: [], activity: [], webhook: 'address' });
    ws.send(JSON.stringify({ t: 'zuno', id: 3, req: { kind: 'open', target: TARGET } }));
    assert.deepEqual(await next((message) => message.ref === 3), {
      t: 'error', ref: 3, code: 'zuno_failed', message: 'Zuno is not available',
    });
    ws.close();
  });

  test('the snapshot is asked for once per panel, and a request is passed on as it came', async () => {
    const asked = [];
    let snapshots = 0;
    const { ws, messages, next } = await hubWith({
      getZunoLive: () => {
        snapshots += 1;
        return LIVE;
      },
      onZuno: async (req) => {
        asked.push(req);
        if (req?.kind === 'open') return { kind: 'ok' };
        // Not an Error: still an answer, and still under Zuno's code.
        if (req?.kind === 'search') throw 'a string';
        throw new Error('Choose an Apple TV');
      },
    });
    assert.deepEqual(messages[0].zuno, LIVE);
    assert.equal(snapshots, 1);

    ws.send(JSON.stringify({ t: 'zuno', id: 4, req: { kind: 'open', target: TARGET, extra: [1] } }));
    assert.deepEqual(await next((message) => message.ref === 4), { t: 'zuno', ref: 4, result: { kind: 'ok' } });
    assert.deepEqual(asked[0], { kind: 'open', target: TARGET, extra: [1] });

    ws.send(JSON.stringify({ t: 'zuno', id: 5, req: { kind: 'check' } }));
    assert.deepEqual(await next((message) => message.ref === 5), {
      t: 'error', ref: 5, code: 'zuno_failed', message: 'Choose an Apple TV',
    });
    ws.send(JSON.stringify({ t: 'zuno', id: 6, req: { kind: 'search' } }));
    assert.deepEqual(await next((message) => message.ref === 6), {
      t: 'error', ref: 6, code: 'zuno_failed', message: 'Zuno request failed',
    });
    ws.send(JSON.stringify({ t: 'zuno', id: 7 }));
    await next((message) => message.ref === 7);
    assert.equal(asked[3], undefined, 'a request with nothing in it is passed on as nothing');
    ws.close();
  });

  test('what Zuno is doing is pushed to every panel', async () => {
    const first = await hubWith({});
    const ws = new WebSocket(first.ws.url);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await waitFor(() => messages.some((message) => message.t === 'hello'), 'a second panel');
    first.hub.broadcastZuno(LIVE);
    assert.deepEqual(await first.next((message) => message.t === 'zuno-live'), { t: 'zuno-live', live: LIVE });
    assert.deepEqual(await waitFor(() => messages.find((message) => message.t === 'zuno-live'), 'the push'), { t: 'zuno-live', live: LIVE });
    first.ws.close();
    ws.close();
  });
});

/* ── Stored preferences ────────────────────────────────────────────────── */

describe('a panel\'s stored pages, now that Zuno has no page of its own', () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** A preferences file as an older backend left it, and a way to open it — again and again, as restarts do. */
  function stored(file) {
    const dir = mkdtempSync(join(tmpdir(), 'navigator-prefs-'));
    dirs.push(dir);
    const path = join(dir, 'panel-prefs.json');
    if (file) writeFileSync(path, JSON.stringify(file));
    return {
      open: () => new PrefsStore(join(dir, 'dashboard.yaml')),
      read: () => JSON.parse(readFileSync(path, 'utf8')),
    };
  }

  test('a panel that has never chosen its pages has every page there is, and Zuno is not one', () => {
    assert.deepEqual(
      stored(null).open().for('office').visiblePages,
      ['home', 'rooms', 'controls', 'apple-tv', 'plex', 'media', 'photos'],
    );
  });

  test('a list that names the Zuno page is the same list without it, and a panel\'s other choices are kept', () => {
    // As schema 4 left it: every panel of more than one page was given `zuno`.
    const file = stored({
      version: 4,
      default: { visiblePages: ['home', 'controls', 'plex', 'zuno', 'photos'], homeSide: 'photos', plexAutoSkip: true },
      panels: {
        office: { visiblePages: ['home', 'zuno', 'media'], look: 'classic', plexRoom: 'living-room', lastPage: 'media', zunoPlays: true },
        // No list of its own: it goes by the shared one.
        hall: { showSettings: false },
      },
    });
    const store = file.open();
    assert.deepEqual(store.for(null).visiblePages, ['home', 'controls', 'plex', 'photos']);
    // Not made into the Plex page: this panel may be one that took Plex off.
    assert.deepEqual(store.for('office').visiblePages, ['home', 'media']);
    assert.deepEqual(store.for('hall').visiblePages, ['home', 'controls', 'plex', 'photos']);
    const office = store.for('office');
    assert.deepEqual(
      [office.look, office.plexRoom, office.lastPage, office.homeSide, office.plexAutoSkip, office.zunoPlays],
      ['classic', 'living-room', 'media', 'photos', true, true],
    );
    assert.equal(store.for('hall').showSettings, false);

    // Written back under the new schema, without it…
    assert.equal(file.read().version, 5);
    assert.deepEqual(file.read().panels.office.visiblePages, ['home', 'media']);
    assert.deepEqual(file.read().default.visiblePages, ['home', 'controls', 'plex', 'photos']);
    assert.equal(file.read().panels.hall.visiblePages, undefined, 'and a panel with no list was not given one');
    // …and the same after another restart.
    assert.deepEqual(file.open().for('office').visiblePages, ['home', 'media']);
  });

  test('a list that names it is never thrown away for naming it', () => {
    // Read as a bad list it would be dropped whole, and every page this
    // panel had switched off would be back.
    const file = stored({ version: 4, default: {}, panels: { den: { visiblePages: ['zuno'] }, desk: { visiblePages: ['controls', 'zuno'] } } });
    const store = file.open();
    assert.deepEqual(store.for('den').visiblePages, [], 'a panel that was the Zuno page alone shows Settings alone');
    assert.deepEqual(store.for('desk').visiblePages, ['controls'], 'and one kept to a page and Zuno is kept to the page');
    assert.deepEqual(file.open().for('desk').visiblePages, ['controls']);
  });

  test('the page can no longer be asked for, and a list that never named it is left alone', () => {
    const file = stored({ version: 4, default: { visiblePages: ['home', 'plex', 'media'] }, panels: { den: { visiblePages: ['photos'] } } });
    const store = file.open();
    assert.deepEqual(store.for(null).visiblePages, ['home', 'plex', 'media']);
    assert.deepEqual(store.for('den').visiblePages, ['photos']);
    assert.equal(file.read().version, 5, 'written back, so it is only looked at once');

    assert.match(store.set('visiblePages', ['home', 'zuno'], 'den'), /Invalid visiblePages/);
    assert.deepEqual(store.for('den').visiblePages, ['photos']);
    // Nor is it a page a panel can be said to have been on last.
    store.set('lastPage', 'zuno', 'den');
    assert.notEqual(store.for('den').lastPage, 'zuno');
  });

  test('files from before Plex and before the Apple TV page are given those, as they always were, and no Zuno', () => {
    const three = stored({ version: 3, default: { visiblePages: ['home', 'controls', 'plex', 'photos'] }, panels: { office: { visiblePages: ['home', 'media'] } } });
    assert.deepEqual(three.open().for(null).visiblePages, ['home', 'controls', 'plex', 'photos']);
    assert.deepEqual(three.open().for('office').visiblePages, ['home', 'media']);
    assert.equal(three.read().version, 5);

    const two = stored({ version: 2, default: { visiblePages: ['home', 'media'] }, panels: { desk: { visiblePages: ['controls'] } } });
    assert.deepEqual(two.open().for(null).visiblePages, ['home', 'plex', 'media']);
    assert.deepEqual(two.open().for('desk').visiblePages, ['controls', 'plex']);

    // The oldest shape: one flat object, before panels could be told apart.
    const flat = stored({ visiblePages: ['home', 'media'], homeSide: 'photos' });
    const store = flat.open();
    assert.deepEqual(store.for('anywhere').visiblePages, ['home', 'apple-tv', 'plex', 'media']);
    assert.equal(store.for('anywhere').homeSide, 'photos');
    assert.equal(flat.read().version, 5);
    assert.deepEqual(flat.open().for(null).visiblePages, ['home', 'apple-tv', 'plex', 'media'], 'once, not once per restart');
  });

  test('the two settings for which link starts a title are gone, and a file that has them is read without them', () => {
    const file = stored({ version: 4, default: {}, panels: { office: { zunoPlays: true, zunoLinkPlays: true, zunoItemLink: true, look: 'classic' } } });
    const store = file.open();
    const office = store.for('office');
    assert.equal(office.zunoPlays, true);
    assert.equal(office.look, 'classic');
    assert.equal('zunoLinkPlays' in office, false);
    assert.equal('zunoItemLink' in office, false);
    for (const key of ['zunoLinkPlays', 'zunoItemLink']) {
      assert.equal(typeof store.set(key, true, 'office'), 'string', `${key} is not a setting any more`);
    }
  });

  test('which app a panel plays in is its own choice, Plex until it says otherwise, and only a real yes or no', () => {
    const file = stored(null);
    const store = file.open();
    assert.equal(store.for('office').zunoPlays, false, 'the Plex app until somebody chooses Zuno');
    for (const bad of ['true', 1, null, ['true'], {}]) {
      assert.match(store.set('zunoPlays', bad, 'office'), /not valid for zunoPlays/);
    }
    assert.equal(store.for('office').zunoPlays, false);
    assert.equal(store.set('zunoPlays', true, 'office'), null);
    assert.equal(store.for('office').zunoPlays, true);
    assert.equal(store.for('kitchen').zunoPlays, false, 'a choice per panel');
    assert.equal(file.open().for('office').zunoPlays, true, 'that outlives a restart');
    assert.equal(file.read().panels.office.zunoPlays, true);
  });
});
