import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Pressing a key from Home Assistant: `POST /api/controls/<id>/press` with
 * the panel token as the bearer, as a `rest_command` sends it. What this
 * protects: only the token gets in, only a key that is in dashboard.yaml can
 * be pressed, it runs exactly as a tap does, and the answer comes at once
 * (Home Assistant gives up on a rest_command after ten seconds) unless the
 * caller asks to wait for the outcome.
 */
const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'server.js');

test('a key can be pressed over HTTP with the panel token', async () => {
  // A stand-in Home Assistant for the key's webhook step: slow to answer,
  // so an answer that does not wait for it shows.
  const hooks = [];
  const ha = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hooks.push({ path: req.url, at: Date.now() });
      setTimeout(() => {
        res.writeHead(req.url === '/api/webhook/broken' ? 500 : 200);
        res.end();
      }, 1000);
    });
  });
  await new Promise((resolve) => ha.listen(18211, '127.0.0.1', resolve));

  const dir = await mkdtemp(join(tmpdir(), 'navigator-press-'));
  const config = join(dir, 'dashboard.yaml');
  await writeFile(config, `
version: 1
controls:
  pages:
    - id: room
      name: Room
      items:
        - { id: office_power, name: Office Power, webhook: office_on }
        - { id: broken_key, name: Broken, webhook: broken }
        - { id: key_lights, light: all, name: Key Lights }
`, 'utf8');
  const port = 18210;
  const token = 'press-test-token';
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', PANEL_TOKEN: token, CONFIG_PATH: config,
      HA_URL: 'http://127.0.0.1:18211', HA_TOKEN: '', IMMICH_URL: '', IMMICH_API_KEY: '', SONOS_HOST: '', LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[backend] ${d}`));

  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${token}` };
  const press = (id, query = '', headers = auth) =>
    fetch(`${base}/api/controls/${encodeURIComponent(id)}/press${query}`, { method: 'POST', headers });
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch { /* not up yet */ }
      if (Date.now() > deadline) assert.fail('backend did not start');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Only the token gets in.
    assert.equal((await press('office_power', '', {})).status, 401);
    assert.equal((await press('office_power', '', { authorization: 'Bearer wrong' })).status, 401);
    assert.equal(hooks.length, 0);

    // Only a key in dashboard.yaml — not a light card, not a made-up id.
    const unknown = await press('no_such_key');
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /No key "no_such_key"/);
    assert.equal((await press('key_lights')).status, 404);

    // Answered at once, and run behind the answer.
    const started = Date.now();
    const quick = await press('office_power');
    assert.equal(quick.status, 202);
    assert.deepEqual(await quick.json(), { ok: true, started: true });
    assert.ok(Date.now() - started < 900, 'did not wait for the key');
    for (let i = 0; i < 50 && !hooks.some((h) => h.path === '/api/webhook/office_on'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(hooks.some((h) => h.path === '/api/webhook/office_on'), 'the key ran');

    // ?wait=1 answers with the outcome, a failed step included.
    const waited = await press('office_power', '?wait=1');
    assert.equal(waited.status, 200);
    assert.deepEqual(await waited.json(), { ok: true });
    const failed = await press('broken_key', '?wait=1');
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), { ok: false, error: 'Webhook returned 500' });

    // A webhook id is the credential for its automation: anyone holding it
    // can fire it straight at Home Assistant. The panel presses keys by their
    // own id, so the config it is sent keeps the keys and loses the ids —
    // over /api/config and in the socket's hello alike.
    const sent = JSON.stringify(await (await fetch(`${base}/api/config`, { headers: auth })).json());
    assert.ok(sent.includes('"office_power"'), 'the key itself is still sent');
    assert.ok(!sent.includes('office_on') && !sent.includes('"broken"'), 'its webhook id is not');
    const hello = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?t=${token}`);
      ws.once('message', (data) => { ws.close(); resolve(JSON.parse(data.toString())); });
      ws.once('error', reject);
    });
    assert.equal(hello.t, 'hello');
    assert.ok(!JSON.stringify(hello.config).includes('office_on'), 'nor in the hello');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => ha.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
