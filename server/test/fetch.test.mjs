import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';

/**
 * The one HTTP helper behind Sonos SOAP, Spotify, Plex and Immich.
 *
 * What it exists for is the case a timeout cleared on the headers misses: an
 * upstream that answers `200 OK` and then stalls halfway through the body.
 * Before it, that held a Sonos refresh for undici's five minutes.
 */

const { fetchText, FetchTimeoutError } = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));

let server;
let base;
/** Responses left open, so `after` can end them rather than wait. */
const stalled = new Set();

before(async () => {
  server = createServer((req, res) => {
    switch (req.url) {
      case '/ok':
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"hello":"world"}');
        return;
      case '/stall-body':
        // Headers, half a document, then nothing.
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.write('<s:Envelope><s:Body>');
        stalled.add(res);
        return;
      case '/stall-headers':
        stalled.add(res);
        return;
      case '/huge':
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(64 * 1024));
        return;
      case '/huge-chunked':
        // No length up front: the cap has to be enforced while reading.
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('x'.repeat(1000));
        res.write('x'.repeat(1000));
        stalled.add(res);
        return;
      default:
        res.writeHead(404);
        res.end('nope');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const res of stalled) res.destroy();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

describe('fetchText', () => {
  test('returns the status and the whole body', async () => {
    const reply = await fetchText(`${base}/ok`, {}, 2000);
    assert.equal(reply.status, 200);
    assert.equal(reply.ok, true);
    assert.deepEqual(JSON.parse(reply.text), { hello: 'world' });

    const missing = await fetchText(`${base}/missing`, {}, 2000);
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.text, 'nope');
  });

  test('a body that stalls after the headers still times out', async () => {
    const started = Date.now();
    await assert.rejects(fetchText(`${base}/stall-body`, {}, 300), FetchTimeoutError);
    const took = Date.now() - started;
    assert.ok(took < 2000, `the deadline covers the body (took ${took} ms)`);
  });

  test('headers that never come time out the same way', async () => {
    await assert.rejects(fetchText(`${base}/stall-headers`, {}, 300), (err) => {
      assert.ok(err instanceof FetchTimeoutError);
      assert.equal(err.message, 'timed out');
      return true;
    });
  });

  test('a body larger than the cap is refused, not buffered', async () => {
    await assert.rejects(fetchText(`${base}/huge`, {}, 2000, 1024), /larger than 1024 bytes/);
    await assert.rejects(fetchText(`${base}/huge-chunked`, {}, 2000, 1024), /larger than 1024 bytes/);
  });
});
