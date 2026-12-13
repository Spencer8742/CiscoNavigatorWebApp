import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';

/**
 * The Hermes Agent client: starting a run, translating its event stream,
 * keeping one conversation per panel, and the key never leaving the server.
 * A small stand-in for Hermes's API server plays the other side.
 */

const { HermesClient, SseParser, translateHermesEvent } = await import(
  fileURLToPath(new URL('../dist/testkit.js', import.meta.url))
);

const KEY = 'hermes-test-key';
let server;
let base;
/** Every request the fake Hermes saw. */
const seen = [];
/** What the next run's event stream says, as `[event, fields]` pairs. */
let script = [];
let runCount = 0;

function sse(res, seq, payload) {
  res.write(`id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`);
}

before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });

    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/runs') {
      runCount += 1;
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ run_id: `run_${runCount}`, status: 'started' }));
      return;
    }
    const events = /^\/v1\/runs\/(run_\d+)\/events$/.exec(req.url);
    if (events) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      let seq = 0;
      for (const [event, fields] of script) {
        sse(res, seq++, { event, run_id: events[1], timestamp: 0, ...fields });
        res.write(': keepalive\n\n');
      }
      res.end(': stream closed\n\n');
      return;
    }
    const status = /^\/v1\/runs\/(run_\d+)$/.exec(req.url);
    if (status) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'hermes.run', run_id: status[1], status: 'completed', session_id: 'sess_abc' }));
      return;
    }
    if (req.method === 'POST' && /^\/v1\/runs\/run_\d+\/(approval|stop)$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function chat(client, panel, text) {
  const events = [];
  await client.chat(panel, text, (e) => events.push(e));
  return events;
}

describe('Hermes client', () => {
  test('streams a run as panel events and continues the session after it', async () => {
    script = [
      ['message.delta', { delta: 'Hel' }],
      ['tool.started', { tool: 'calendar', preview: 'today' }],
      ['tool.completed', { tool: 'calendar', duration: 0.2, error: false }],
      ['message.delta', { delta: 'lo' }],
      ['run.completed', { output: 'Hello', usage: {} }],
    ];
    const client = new HermesClient({ url: base, apiKey: KEY, enabled: true });
    const events = await chat(client, 'office', 'hi');
    assert.deepEqual(events, [
      { type: 'run', runId: 'run_1' },
      { type: 'delta', text: 'Hel' },
      { type: 'tool', tool: 'calendar', state: 'started', preview: 'today' },
      { type: 'tool', tool: 'calendar', state: 'done', preview: '' },
      { type: 'delta', text: 'lo' },
      { type: 'done', text: 'Hello' },
    ]);
    assert.equal(client.sessionFor('office'), 'sess_abc', 'the session Hermes named is remembered');

    await chat(client, 'office', 'and again');
    const second = seen.filter((r) => r.url === '/v1/runs').at(-1);
    assert.deepEqual(second.body, { input: 'and again', session_id: 'sess_abc' });
    assert.ok(seen.every((r) => r.auth === `Bearer ${KEY}`), 'every request carries the key');

    client.reset('office');
    assert.equal(client.sessionFor('office'), null);
    await chat(client, 'kitchen', 'hello');
    const third = seen.filter((r) => r.url === '/v1/runs').at(-1);
    assert.deepEqual(third.body, { input: 'hello' }, 'another panel starts its own conversation');
  });

  test('passes approvals through and answers them with the exact request', async () => {
    script = [
      ['approval.request', {
        command: 'rm -rf /tmp/x', description: 'Delete files', request_id: 'req_1',
        execution_generation: 2, choices: ['once', 'session', 'deny', 'bogus'],
      }],
      ['approval.responded', { choice: 'once' }],
      ['run.completed', { output: 'Done' }],
    ];
    const client = new HermesClient({ url: base, apiKey: KEY, enabled: true });
    const events = await chat(client, 'office', 'clean up');
    const approval = events.find((e) => e.type === 'approval');
    assert.deepEqual(approval, {
      type: 'approval', requestId: 'req_1', generation: 2,
      command: 'rm -rf /tmp/x', description: 'Delete files', choices: ['once', 'session', 'deny'],
    });

    const runId = events[0].runId;
    await client.approve(runId, 'once', 'req_1', 2);
    const sent = seen.at(-1);
    assert.equal(sent.url, `/v1/runs/${runId}/approval`);
    assert.deepEqual(sent.body, { choice: 'once', request_id: 'req_1', execution_generation: 2 });

    await assert.rejects(client.approve(runId, 'sudo', null, null), /Unknown choice/);
    await assert.rejects(client.approve('../v1/jobs', 'once', null, null), /Unknown run/);
    await client.stop(runId);
    assert.equal(seen.at(-1).url, `/v1/runs/${runId}/stop`);
  });

  test('reports failures as a single error event', async () => {
    script = [['run.failed', { error: 'model unavailable' }]];
    const ok = new HermesClient({ url: base, apiKey: KEY, enabled: true });
    assert.deepEqual((await chat(ok, 'office', 'x')).at(-1), { type: 'error', message: 'model unavailable' });

    const wrongKey = new HermesClient({ url: base, apiKey: 'nope', enabled: true });
    assert.deepEqual(await chat(wrongKey, 'office', 'x'), [{ type: 'error', message: 'Hermes refused the API key' }]);

    const down = new HermesClient({ url: 'http://127.0.0.1:9', apiKey: KEY, enabled: true });
    const [event] = await chat(down, 'office', 'x');
    assert.equal(event.type, 'error');
    assert.match(event.message, /unreachable/);

    // A stream that ends without saying how the run went.
    script = [['message.delta', { delta: 'partial' }]];
    assert.deepEqual((await chat(ok, 'office', 'x')).at(-1), {
      type: 'error', message: 'Lost contact with Hermes before it answered',
    });
  });

  test('parses SSE across chunk boundaries and skips comments', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push(': keepalive\n\nid: 1\nda'), []);
    assert.deepEqual(parser.push('ta: {"a":1}\r\n\r\ndata: {"b"'), ['{"a":1}']);
    assert.deepEqual(parser.push(':2}\n\n'), ['{"b":2}']);
  });

  test('ignores events the panel does not draw', () => {
    assert.equal(translateHermesEvent({ event: 'reasoning.available', text: 'hmm' }), null);
    assert.equal(translateHermesEvent(null), null);
    assert.deepEqual(translateHermesEvent({ event: 'run.cancelled' }), { type: 'stopped' });
    assert.deepEqual(translateHermesEvent({ event: 'message.interim', text: 'Checking', already_streamed: false }),
      { type: 'delta', text: 'Checking\n\n' });
    assert.equal(translateHermesEvent({ event: 'message.interim', text: 'Checking', already_streamed: true }), null);
  });
});
