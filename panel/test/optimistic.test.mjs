import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * An optimistic write must not outlive a command that failed.
 *
 * A refused `call_service` produces no state_changed, and a speaker that never
 * moved pushes nothing, so the "HA's state arrives and corrects it" story has
 * nothing to correct with. These drive the real actions, socket and stores
 * together, and answer as the backend does: an `error` quoting the request's
 * id as `ref`, or silence.
 */

const bundle = await build({
  stdin: {
    contents: `
      export * as socket from './net/socket.ts';
      export * as actions from './state/actions.ts';
      export * as entities from './state/entities.ts';
      export * as players from './state/players.ts';
    `,
    resolveDir: new URL('../src', import.meta.url).pathname,
    loader: 'ts',
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
});

let moduleId = 0;
let live = null;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;

  readyState = FakeSocket.OPEN;
  sent = [];
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;

  constructor(url) {
    this.url = url;
    live = this;
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  /** Deliver a frame from the backend. */
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  /** The id of the last command of type `t`. */
  lastId(t) {
    const msg = this.sent.findLast((m) => m.t === t);
    assert.ok(msg, `a ${t} should have been sent`);
    return msg.id;
  }
}

async function setup(t, { timers = false } = {}) {
  if (timers) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const saved = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    localStorage: globalThis.localStorage,
  };
  globalThis.window = {
    location: { protocol: 'http:', host: 'panel.test', search: '', href: 'http://panel.test/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.WebSocket = FakeSocket;
  globalThis.localStorage = { getItem: () => null, setItem() {} };

  const m = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#${++moduleId}`
  );
  t.after(() => {
    m.socket.disconnect();
    Object.assign(globalThis, saved);
    live = null;
  });
  m.socket.connect();
  live.onopen?.();
  return m;
}

const light = (s, a = {}) => ({ id: 'light.desk', s, a, lc: 1, lu: 1 });

const speaker = (volume) => ({
  id: 'kitchen', name: 'Kitchen', type: 'player', available: true, state: 'paused',
  powered: null, volume, muted: false, members: [], syncedTo: null, canGroupWith: [],
  queueId: 'kitchen', groupVolume: volume, media: null,
});

test('a refused service call puts the entity back', async (t) => {
  const { actions, entities } = await setup(t);
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off') } } });

  actions.toggle('light.desk');
  assert.equal(entities.peekEntity('light.desk').s, 'on', 'the tap shows at once');

  live.receive({ t: 'error', ref: live.lastId('call'), code: 'call_failed', message: 'Unreachable' });
  assert.equal(entities.peekEntity('light.desk').s, 'off');
});

test('the restored state includes what Home Assistant said in the meantime', async (t) => {
  const { actions, entities } = await setup(t);
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off', { friendly_name: 'Desk' }) } } });

  actions.setBrightness('light.desk', 50, true);
  live.receive({ t: 'patch', patch: { chg: { 'light.desk': { a: { friendly_name: 'Desk lamp' } } } } });
  assert.equal(entities.peekEntity('light.desk').s, 'on', 'an unrelated change keeps the guess');

  live.receive({ t: 'error', ref: live.lastId('call'), code: 'call_failed', message: 'No' });
  const state = entities.peekEntity('light.desk');
  assert.equal(state.s, 'off');
  assert.equal(state.a.friendly_name, 'Desk lamp');
  assert.equal(state.a.brightness, undefined);
});

test('an error for some other request leaves the guess alone', async (t) => {
  const { actions, entities } = await setup(t);
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off') } } });
  actions.toggle('light.desk');
  live.receive({ t: 'error', ref: live.lastId('call') + 100, code: 'x', message: 'Other' });
  assert.equal(entities.peekEntity('light.desk').s, 'on');
});

test('a command nobody answers is undone after eight seconds', async (t) => {
  const { actions, entities } = await setup(t, { timers: true });
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off') } } });

  actions.toggle('light.desk');
  t.mock.timers.tick(7_900);
  assert.equal(entities.peekEntity('light.desk').s, 'on');
  t.mock.timers.tick(200);
  assert.equal(entities.peekEntity('light.desk').s, 'off');
});

test('a confirmed write is still there after the timeout, and a late error does nothing', async (t) => {
  const { actions, entities } = await setup(t, { timers: true });
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off') } } });

  actions.toggle('light.desk');
  const ref = live.lastId('call');
  live.receive({ t: 'patch', patch: { chg: { 'light.desk': { s: 'on' } } } });
  t.mock.timers.tick(10_000);
  assert.equal(entities.peekEntity('light.desk').s, 'on');

  live.receive({ t: 'error', ref, code: 'call_failed', message: 'Late' });
  assert.equal(entities.peekEntity('light.desk').s, 'on');
});

test('a reconnect snapshot replaces every guess, and its timer does not fire later', async (t) => {
  const { actions, entities } = await setup(t, { timers: true });
  live.receive({ t: 'patch', patch: { add: { 'light.desk': light('off') } } });
  actions.toggle('light.desk');

  entities.applySnapshot({ 'light.desk': light('on') });
  t.mock.timers.tick(10_000);
  assert.equal(entities.peekEntity('light.desk').s, 'on');
});

test('a refused speaker command puts the speaker back', async (t) => {
  const { actions, players } = await setup(t);
  live.receive({ t: 'players', players: [speaker(20)], queues: [] });

  actions.setVolume('kitchen', 45, true);
  assert.equal(players.players.peek()[0].volume, 45);

  live.receive({ t: 'error', ref: live.lastId('music'), code: 'music_failed', message: 'Busy' });
  assert.equal(players.players.peek()[0].volume, 20);
});

test('a speaker that never answers is put back, unless a push arrived first', async (t) => {
  const { actions, players } = await setup(t, { timers: true });
  live.receive({ t: 'players', players: [speaker(20)], queues: [] });

  actions.setMuted('kitchen', true);
  t.mock.timers.tick(8_100);
  assert.equal(players.players.peek()[0].muted, false, 'no push: the guess expires');

  actions.setVolume('kitchen', 30, true);
  live.receive({ t: 'players', players: [speaker(30)], queues: [] });
  t.mock.timers.tick(8_100);
  assert.equal(players.players.peek()[0].volume, 30, 'the push settled it');
});
