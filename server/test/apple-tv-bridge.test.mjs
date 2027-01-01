import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import { BridgeHarness } from './apple-tv-bridge.mjs';

/**
 * End-to-end tests for the Apple TV bridge, in the style of bridge.test.mjs:
 * the real `bridge.py` as a subprocess, speaking its real NDJSON protocol,
 * with a fake pyatv underneath (server/test/fake-pyatv).
 *
 * The suite exists for one failure in particular. A tvOS update invalidates
 * the stored pairing and changes which Companion commands the device answers,
 * and pyatv reports both by raising exceptions whose str() is empty
 * (AuthenticationError, asyncio.TimeoutError, ConnectionResetError). Everything
 * below is about what the panel is told when that happens, and whether the
 * bridge can get itself back.
 *
 *   node --test server/test/apple-tv-bridge.test.mjs
 */

let harness;

afterEach(() => {
  harness?.stop();
  harness = undefined;
});

function start(settings = {}, env = {}) {
  harness = new BridgeHarness(env);
  harness.control(settings);
  return harness.start();
}

describe('Apple TV bridge', () => {
  it('presses a button on a healthy device', async () => {
    const bridge = start();
    await bridge.configure();

    const reply = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });

    assert.equal(reply.ok, true);
    assert.ok(bridge.calls.some((call) => call.event === 'command' && call.op === 'select'));
  });

  it('names the failure when the device rejects the stored pairing', async () => {
    // What a tvOS upgrade looks like from here: the credentials are still on
    // disk, the device still answers a scan, but it refuses to act on them.
    // pyatv signals that with AuthenticationError(), whose str() is ''.
    const bridge = start({ command: 'auth' });
    await bridge.configure();

    const reply = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });

    assert.equal(reply.ok, false);
    assert.ok(reply.error, 'the bridge must not report a failure with an empty message');
    assert.match(reply.error, /pair/i, `expected a re-pairing hint, got ${JSON.stringify(reply.error)}`);
  });

  it('asks the panel to pair again after the device rejects the stored pairing', async () => {
    const bridge = start({ command: 'auth' });
    await bridge.configure();
    await bridge.send({ t: 'command', device: 'living-room', op: 'select' });

    const state = await bridge.untilState((s) => s.paired === false);
    assert.equal(state.paired, false, 'a device that refuses its credentials is not paired');
  });

  it('gives up on a command the device silently drops', async () => {
    // tvOS 26/27 answer the session handshake and then drop some Companion
    // commands on the floor. pyatv's own call never returns.
    const bridge = start({ command: 'hang' });
    await bridge.configure();

    const reply = await bridge.send({ t: 'command', device: 'living-room', op: 'select' }, 30_000);

    assert.equal(reply.ok, false);
    assert.ok(reply.error, 'a dropped command must not report an empty message');
    assert.match(reply.error, /not answer|timed out|respond/i);
  });

  it('keeps answering while an earlier command is still hanging', async () => {
    // The regression that makes every button look broken: one command that
    // never returns must not stall the ones behind it in the queue.
    const bridge = start({ command: 'hang' });
    await bridge.configure();

    const stuck = bridge.send({ t: 'command', device: 'living-room', op: 'select' }, 30_000);
    // Only let the device recover once the first press is genuinely stuck,
    // otherwise this races and proves nothing.
    await bridge.untilCall((call) => call.event === 'command' && call.op === 'select');
    bridge.control({ command: 'ok' });

    const second = await bridge.send({ t: 'command', device: 'living-room', op: 'menu' }, 8_000);
    assert.equal(second.ok, true, 'a healthy command must not queue behind a hung one');

    await stuck;
  });

  it('reconnects when the session died without pyatv noticing', async () => {
    // A connection that is gone but never reported: pyatv's listener callback
    // never fires, so the bridge still holds an AppleTV object that cannot do
    // anything. Every press fails until the handle is dropped and remade.
    const bridge = start();
    await bridge.configure();
    await bridge.send({ t: 'command', device: 'living-room', op: 'select' });

    bridge.control({ command: 'reset' });
    const failed = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });
    assert.equal(failed.ok, false);

    bridge.control({ command: 'ok' });
    const recovered = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });
    assert.equal(recovered.ok, true, 'the bridge must recover without being restarted');
  });

  it('does not orphan a connection when a connect times out', async () => {
    // pyatv cleans up its own aiohttp session in a handler guarded by
    // `except Exception`, and a deadline cancels the connect with
    // CancelledError, which is not one. On a set that never finishes
    // connecting the poller retries for as long as the container lives, so a
    // session leaked per attempt is a leak without end.
    const bridge = start({ connect: 'hang' }, { APPLE_TV_CONNECT_TIMEOUT: '1' });
    await bridge.configure();

    // Let the poller make several attempts. At most one session may be open
    // at a time — the connect currently in flight. Anything beyond that is an
    // attempt whose session was never reclaimed, and on this device that
    // repeats for as long as the container runs.
    await bridge.untilCalls((call) => call.event === 'connect', 4, 30_000);
    const open = bridge.leakedSessions;
    assert.ok(open.length <= 1, `${open.length} sessions left open across 4 connect attempts`);
  });

  it('reports a connect failure in words rather than an empty string', async () => {
    const bridge = start({ connect: 'invalid-credentials' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === false && s.error);
    assert.ok(state.error, 'an unreachable device must carry a message');
    assert.notEqual(state.error.trim(), '');
  });
});

describe('Apple TV search, for Settings', () => {
  const NETWORK = [
    { address: '10.0.0.31', name: 'Living Room', rawModel: 'AppleTV14,1', model: 'Apple TV 4K (gen 3)' },
    { address: '10.0.0.30', name: 'Bedroom', rawModel: 'AppleTV6,2', model: 'Apple TV 4K' },
    // Everything else that answers AirPlay on a home network.
    { address: '10.0.0.40', name: 'Kitchen', rawModel: 'AudioAccessory5,1', model: 'HomePod Mini' },
    { address: '10.0.0.41', name: 'Office TV', rawModel: 'OLED55C2PUA', model: 'OLED55C2PUA' },
    { address: '10.0.0.42', name: 'Studio', rawModel: 'Mac14,13', model: 'Mac14,13' },
    // A model pyatv has no name for yet: it hands back the hardware's own.
    { address: '10.0.0.32', name: 'Apple TV', rawModel: 'AppleTV99,1', model: 'AppleTV99,1' },
  ];

  it('finds the Apple TVs on the network, and only the Apple TVs', async () => {
    const bridge = start({ network: NETWORK });
    // No configure first: the first Apple TV has to be findable too.
    const reply = await bridge.send({ t: 'discover' });

    assert.equal(reply.ok, true);
    assert.deepEqual(reply.found, [
      { address: '10.0.0.32', name: 'Apple TV', model: 'AppleTV99,1' },
      { address: '10.0.0.30', name: 'Bedroom', model: 'Apple TV 4K' },
      { address: '10.0.0.31', name: 'Living Room', model: 'Apple TV 4K (gen 3)' },
    ]);
    const scan = bridge.calls.find((call) => call.event === 'scan');
    assert.equal(scan.hosts, null, 'the whole network, not one address');
    assert.equal(scan.storage, false, 'without the credentials file, which a scan would write to');
  });

  it('asked about one address, says what answers there', async () => {
    const bridge = start({ network: NETWORK, onlyNetwork: true });

    const there = await bridge.send({ t: 'discover', host: '10.0.0.30' });
    assert.deepEqual(there.found, [{ address: '10.0.0.30', name: 'Bedroom', model: 'Apple TV 4K' }]);
    assert.deepEqual(bridge.calls.filter((call) => call.event === 'scan').at(-1).hosts, ['10.0.0.30']);

    // Named by the person, so not second-guessed by model.
    const speaker = await bridge.send({ t: 'discover', host: '10.0.0.40' });
    assert.deepEqual(speaker.found, [{ address: '10.0.0.40', name: 'Kitchen', model: 'HomePod Mini' }]);

    const nothing = await bridge.send({ t: 'discover', host: '10.0.0.99' });
    assert.equal(nothing.ok, true);
    assert.deepEqual(nothing.found, []);
  });

  it('looks up a name before asking, because the scan takes only an address', async () => {
    const bridge = start({ network: NETWORK });

    const reply = await bridge.send({ t: 'discover', host: 'localhost' });
    assert.equal(reply.ok, true);
    assert.deepEqual(bridge.calls.filter((call) => call.event === 'scan').at(-1).hosts, ['127.0.0.1']);
    // What comes back is the address, which is what gets stored.
    assert.equal(reply.found[0].address, '127.0.0.1');

    const unknown = await bridge.send({ t: 'discover', host: 'no-such-apple-tv.invalid' });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /could not find an address for no-such-apple-tv\.invalid/);
    assert.equal(bridge.calls.filter((call) => call.event === 'scan').length, 1, 'and nothing was scanned for it');
  });

  it('finds nothing, without failing, on a network with no Apple TV', async () => {
    const bridge = start({ scanEmpty: true });
    const reply = await bridge.send({ t: 'discover' });
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.found, []);
  });

  it('leaves the configured Apple TVs connected while it looks', async () => {
    const bridge = start({ network: NETWORK });
    await bridge.configure();
    await bridge.untilState((state) => state.reachable);

    const reply = await bridge.send({ t: 'discover' });
    assert.equal(reply.found.length, 3);
    const press = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });
    assert.equal(press.ok, true);
    assert.equal(bridge.state().reachable, true);
  });

  it('reports a search that failed as a failure', async () => {
    const bridge = start({ scan: 'protocol' });
    const reply = await bridge.send({ t: 'discover' });
    assert.equal(reply.ok, false);
    assert.equal(typeof reply.error, 'string');
  });
});

describe('Apple TV probe', () => {
  it('reports a healthy device as reachable and paired', async () => {
    const bridge = start();
    const { code, out } = await bridge.probe();

    assert.equal(code, 0, out);
    assert.match(out, /Companion: credentials stored/);
    assert.match(out, /Everything answered/);
  });

  it('points at the pairing when credentials are stored but refused', async () => {
    // The shape of a tvOS upgrade: the pairing looks intact on disk, and the
    // device refuses it anyway. Saying only "not reachable" would send someone
    // hunting the network instead of re-pairing.
    const bridge = start({ appList: 'auth' });
    const { code, out } = await bridge.probe();

    assert.equal(code, 1);
    assert.match(out, /remote control \(Companion\) paired/);
    assert.match(out, /FAIL\s+Companion \(app list\)/);
    assert.match(out, /Pair it again/);
  });

  it('says so plainly when nothing answers at the address', async () => {
    const bridge = start({ scanEmpty: true });
    const { code, out } = await bridge.probe('10.0.0.99');

    assert.equal(code, 1);
    assert.match(out, /Nothing answered at 10\.0\.0\.99/);
  });
});

describe('Apple TV AirPlay remote control channel', () => {
  it('keeps the buttons working when the tunnel will not start', async () => {
    // pyatv fails the whole connect — Companion included — when AirPlay's
    // MRP tunnel refuses to set up, so a set that could still take every
    // button press looks completely dead instead.
    const bridge = start({ tunnel: 'fail' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 20_000);
    assert.equal(state.reachable, true, 'the connection must come up without the tunnel');

    const reply = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });
    assert.equal(reply.ok, true, 'buttons must work on the reduced connection');
  });

  it('says that now playing is missing rather than showing an empty card', async () => {
    const bridge = start({ tunnel: 'fail' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 20_000);
    assert.match(state.error ?? '', /now playing is unavailable/i);
  });

  it('only gives up the tunnel when that is what failed', async () => {
    const bridge = start({ connect: 'reset' });
    await bridge.configure();

    await bridge.untilState((s) => s.reachable === false && s.error, 20_000);
    const tunnels = bridge.calls.filter((c) => c.event === 'connect').map((c) => c.tunnel);
    assert.ok(
      tunnels.every((t) => t !== 'disable'),
      `an unrelated failure must not disable the tunnel; saw ${JSON.stringify(tunnels)}`,
    );
  });
});

describe('Apple TV error reporting', () => {
  it('carries the reason behind a wrapped pyatv error', async () => {
    // "Failed to set up remote control channel" is the same sentence whatever
    // went wrong underneath; the useful half is the __cause__.
    const bridge = start({ tunnel: 'fail' }, { APPLE_TV_MRP_TUNNEL: 'force' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === false && s.error, 20_000);
    assert.match(state.error, /remote control channel/i);
    assert.match(state.error, /HttpError/, `the cause must survive; got ${state.error}`);
  });
});

describe('Apple TV network routing', () => {
  it('names the routing problem instead of only the RTSP timeout', async () => {
    // From a container on Docker's bridge network the Apple TV is handed an
    // address it cannot route to, so it never answers the SETUP. The raw
    // timeout sends people hunting pairing and tvOS versions for hours.
    const bridge = start({ tunnel: 'fail', offSubnet: true }, { APPLE_TV_MRP_TUNNEL: 'force' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === false && s.error, 20_000);
    assert.match(state.error, /same subnet/i, `got ${state.error}`);
    assert.match(state.error, /network_mode: host/i);
  });

  it('says nothing about routing when the machine is on the right network', async () => {
    const bridge = start({ tunnel: 'fail' }, { APPLE_TV_MRP_TUNNEL: 'force' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === false && s.error, 20_000);
    assert.doesNotMatch(state.error, /subnet|network_mode/i, `got ${state.error}`);
  });

  it('leads the probe with it, since nothing else can be trusted until it is fixed', async () => {
    const bridge = start({ offSubnet: true, connect: 'hang' });
    const { code, out } = await bridge.probe();

    assert.equal(code, 1);
    assert.match(out, /FAIL\s+this machine is not on the Apple TV's network/);
    assert.match(out, /Fix the networking first/);
    assert.match(out, /network_mode: host/);
  });
});

describe('Apple TV client identity', () => {
  it('finds the identity a picky device will answer', async () => {
    // A Companion connect opens with _systemInfo, which says who we are. When
    // a device stops answering it, the question is whether it dislikes what we
    // claim to be — and the only way to know is to ask the device.
    const bridge = start({ needsUnicastId: true });
    const { code, out } = await bridge.identities();

    assert.equal(code, 0, out);
    assert.match(out, /FAIL\s+pyatv defaults \(baseline\)/);
    assert.match(out, /OK\s+valid unicast device id/);
    assert.match(out, /APPLE_TV_CLIENT_DEVICE_ID=02:/);
  });

  it('says the identity is not the problem when the defaults already work', async () => {
    const bridge = start();
    const { code, out } = await bridge.identities();

    assert.equal(code, 0, out);
    assert.match(out, /defaults answered, so the identity is not the problem/i);
  });

  it('honours an identity set on the container', async () => {
    const bridge = start(
      { needsUnicastId: true },
      { APPLE_TV_CLIENT_DEVICE_ID: '02:ab:cd:ef:01:02', APPLE_TV_CLIENT_MAC: '02:ab:cd:ef:01:02' },
    );
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 20_000);
    assert.equal(state.reachable, true, 'the override must reach pyatv');
    const ids = bridge.calls.filter((c) => c.event === 'connect').map((c) => c.deviceId);
    assert.ok(ids.includes('02:ab:cd:ef:01:02'), `got ${JSON.stringify(ids)}`);
  });

  it('is stable across restarts, so a paired identity keeps working', async () => {
    const a = start({ needsUnicastId: true });
    const first = await a.identities();
    a.stop();
    const b = start({ needsUnicastId: true });
    const second = await b.identities();

    const mac = (out) => out.match(/APPLE_TV_CLIENT_DEVICE_ID=(\S+)/)?.[1];
    assert.ok(mac(first.out), 'expected a suggested id');
    assert.equal(mac(first.out), mac(second.out), 'the derived id must not change per run');
  });
});

describe('Apple TV without Companion', () => {
  it('keeps the buttons when Companion has stopped answering', async () => {
    // tvOS 27.2 on an Apple TV 4K gen 3 stops answering _systemInfo, the first
    // command of a Companion connect. pyatv fails the whole connection over
    // it, so a set whose buttons MRP could still drive looks entirely dead.
    const bridge = start({ companion: 'dead' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 30_000);
    assert.equal(state.reachable, true, 'the connection must come up without Companion');

    const reply = await bridge.send({ t: 'command', device: 'living-room', op: 'select' });
    assert.equal(reply.ok, true, 'the direction buttons must still work');
  });

  it('says what a reduced connection cannot do', async () => {
    const bridge = start({ companion: 'dead' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 30_000);
    assert.match(state.error ?? '', /app shortcuts and the screensaver button are unavailable/i);
    assert.match(state.error ?? '', /swipe on the pad presses the direction buttons/i);
  });

  it('turns down the buttons only Companion can press, without looking dead', async () => {
    const bridge = start({ companion: 'dead' });
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true, 30_000);

    const screensaver = await bridge.send({ t: 'command', device: 'living-room', op: 'screensaver' });
    assert.equal(screensaver.ok, false);
    assert.match(screensaver.error, /other buttons still work/i);

    const swipe = await bridge.send({
      t: 'swipe', device: 'living-room', startX: 0, startY: 0, endX: 500, endY: 0, durationMs: 300,
    });
    assert.equal(swipe.ok, false);
    assert.match(swipe.error, /use the direction buttons/i);
  });

  it('keeps Companion when it is healthy', async () => {
    const bridge = start();
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true, 20_000);

    const rounds = bridge.calls.filter((c) => c.event === 'connect-protocols');
    assert.ok(rounds.length > 0, 'expected a connect');
    assert.ok(rounds.every((r) => r.companion === true), 'Companion must not be dropped when it works');
  });

  it('honours APPLE_TV_COMPANION=force rather than dropping it', async () => {
    const bridge = start({ companion: 'dead' }, { APPLE_TV_COMPANION: 'force' });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === false && s.error, 30_000);
    assert.equal(state.reachable, false, 'force means keep Companion even when it fails');
  });
});

describe('Apple TV probe conclusions', () => {
  it('does not tell you to re-pair when AirPlay is answering fine', async () => {
    // Companion down and AirPlay up is a state the bridge handles, so the
    // advice should describe the fallback, not send someone undoing a
    // pairing that works.
    const bridge = start({ companion: 'dead' });
    const { out } = await bridge.probe();

    assert.match(out, /OK\s+AirPlay \(now playing\): connected on its own/);
    assert.match(out, /buttons go over\nAirPlay instead/);
    assert.doesNotMatch(out, /pair again from the panel/);
  });
});

/**
 * What the panel is told between one thing happening and the next.
 *
 * The bridge polls every three seconds. What it publishes on each of those
 * rounds decides whether the Apple TV card sits still or twitches, because a
 * published state replaces the whole `appleTvs` array on every connected
 * panel and the card redraws from it.
 */
describe('Apple TV state churn', () => {
  it('holds the last known media when a metadata read times out', async () => {
    // On hardware where Companion is intermittent — which is why the connect
    // ladder exists — `metadata.playing()` times out now and then. That says
    // nothing about the Apple TV, but publishing it as no-media blanks the
    // title, the artist and the duration, which takes the progress bar and
    // its margin out of the layout. Three seconds later it all comes back.
    const bridge = start({ state: { title: 'Dune', artist: 'Denis Villeneuve', duration: 9000 } });
    await bridge.configure();
    await bridge.untilState((s) => s.title === 'Dune');

    const before = bridge.states.length;
    bridge.control({ playing: 'timeout' });

    // Two poll rounds' worth, so a blanking publish would have happened.
    await new Promise((resolve) => setTimeout(resolve, 7000));

    const blanked = bridge.states
      .slice(before)
      .filter((s) => s.id === 'living-room' && s.reachable && s.title === null);
    assert.deepEqual(
      blanked,
      [],
      'a failed read must not be published as "nothing playing"',
    );
    assert.equal(bridge.state().title, 'Dune', 'the last answer stands until a new one arrives');
  });

  it('holds the artwork when a metadata read times out', async () => {
    // The same hole as above, in the biggest thing on the card. The artwork
    // id is derived from `playing`, so a timed-out read computes it as None,
    // which differs from the id being held and publishes an artwork clear:
    // the cover drops to the placeholder and comes back on the next poll.
    const bridge = start({ state: { title: 'Dune' }, artworkId: 'art-dune' });
    await bridge.configure();
    await bridge.untilState((s) => s.title === 'Dune');
    await bridge.untilArtwork((a) => a.version === 'art-dune');

    const before = bridge.artworks.length;
    bridge.control({ playing: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 7000));

    const cleared = bridge.artworks.slice(before).filter((a) => a.version === null);
    assert.deepEqual(cleared, [], 'a failed read must not blank the cover art');
  });

  it('publishes nothing while nothing changes', async () => {
    const bridge = start({ state: { title: 'Dune', duration: 9000, position: 42 } });
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true);

    // Let the connect settle, then watch two poll rounds go by untouched.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const settled = bridge.states.length;
    await new Promise((resolve) => setTimeout(resolve, 7000));

    assert.equal(
      bridge.states.length,
      settled,
      'a poll that learns nothing new must not wake every panel',
    );
  });

  it('still publishes when the position moves', async () => {
    const bridge = start({ state: { title: 'Dune', duration: 9000, position: 10 } });
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const settled = bridge.states.length;
    bridge.control({ state: { title: 'Dune', duration: 9000, position: 90 } });

    // The panel extrapolates between updates, so it does need the new anchor.
    const moved = await bridge.untilState((s) => s.elapsed === 90, 10_000);
    assert.equal(moved.elapsed, 90);
    assert.ok(bridge.states.length > settled, 'a real change is still published');
  });
});

/**
 * Pairing, and getting the remote back afterwards whatever happened.
 *
 * pair-begin closes the working connection, and nothing reconnects a device
 * while a pairing handler is held. So every way out of a pairing — a PIN
 * turned down, a begin that never comes back, Cancel — has to let go of the
 * handler and reconnect, or the remote stays dead until a restart.
 */
describe('Apple TV pairing', () => {
  // A set whose remote (Companion) is not paired yet, so there is something
  // to pair.
  const UNPAIRED = { credentials: { companion: false, airplay: true } };

  async function pairable(settings = {}, env = {}) {
    const bridge = start({ ...UNPAIRED, ...settings }, env);
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true);
    return bridge;
  }

  const connects = (bridge) => bridge.calls.filter((call) => call.event === 'connect').length;

  it('pairs with the right PIN', async () => {
    const bridge = await pairable();
    assert.equal((await bridge.send({ t: 'pair-begin', device: 'living-room' })).ok, true);
    assert.equal(bridge.state().pairing, 'pin');

    const reply = await bridge.send({ t: 'pair-pin', device: 'living-room', pin: '1234' });
    assert.equal(reply.ok, true);
    await bridge.untilState((s) => s.pairing === 'paired' && s.reachable === true);
  });

  it('reconnects after the Apple TV turns a PIN down', async () => {
    const bridge = await pairable();
    await bridge.send({ t: 'pair-begin', device: 'living-room' });
    const before = connects(bridge);

    const reply = await bridge.send({ t: 'pair-pin', device: 'living-room', pin: '9999' });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /rejected/i);

    await bridge.untilCall((call) => call.event === 'pair-close');
    await bridge.untilCalls((call) => call.event === 'connect', before + 1);
    const state = await bridge.untilState((s) => s.reachable === true && s.pairing === 'error');
    assert.equal(state.paired, false, 'and still offers to pair the remote');
  });

  it('keeps the PIN box for a PIN that was mistyped', async () => {
    // A typo is not a failed pairing: the Apple TV still shows its PIN, and
    // starting again would only put a new one up.
    const bridge = await pairable();
    await bridge.send({ t: 'pair-begin', device: 'living-room' });

    const typo = await bridge.send({ t: 'pair-pin', device: 'living-room', pin: '12a4' });
    assert.equal(typo.ok, false);
    assert.equal(bridge.state().pairing, 'pin');

    assert.equal((await bridge.send({ t: 'pair-pin', device: 'living-room', pin: '1234' })).ok, true);
  });

  it('gives up on a pairing the Apple TV never starts, and reconnects', async () => {
    const bridge = await pairable({ pairBegin: 'hang' }, { APPLE_TV_PAIR_TIMEOUT: '1' });
    const before = connects(bridge);

    const started = Date.now();
    const reply = await bridge.send({ t: 'pair-begin', device: 'living-room' }, 10_000);
    assert.equal(reply.ok, false);
    assert.ok(reply.error, 'a pairing that timed out says so');
    assert.ok(Date.now() - started < 5000, `answered after ${Date.now() - started}ms`);

    await bridge.untilCall((call) => call.event === 'pair-close');
    await bridge.untilCalls((call) => call.event === 'connect', before + 1);
    await bridge.untilState((s) => s.reachable === true && s.pairing === 'error');
  });

  it('reconnects when pairing is cancelled', async () => {
    const bridge = await pairable();
    await bridge.send({ t: 'pair-begin', device: 'living-room' });
    const before = connects(bridge);

    assert.equal((await bridge.send({ t: 'pair-cancel', device: 'living-room' })).ok, true);
    await bridge.untilCall((call) => call.event === 'pair-close');
    await bridge.untilCalls((call) => call.event === 'connect', before + 1);
    await bridge.untilState((s) => s.reachable === true && s.pairing === 'idle');
  });
});

describe('Apple TV polling', () => {
  it('keeps one Apple TV current while another never answers', async () => {
    // Each round used to wait for every device. One set stuck in its connect
    // ladder froze now playing on all the others for as long as it took.
    const bridge = start(
      {
        state: { title: 'Dune', duration: 9000, position: 10 },
        hosts: { '10.0.0.11': { connect: 'reset' } },
      },
      { APPLE_TV_CONNECT_TIMEOUT: '60' },
    );
    const configured = Date.now();
    await bridge.configure([
      { id: 'living-room', name: 'Living Room', host: '10.0.0.10', shortcuts: [] },
      { id: 'bedroom', name: 'Bedroom', host: '10.0.0.11', shortcuts: [] },
    ]);
    await bridge.untilState((s) => s.reachable === true);
    // The bedroom's first connect fails at once; the one the first poll round
    // starts is the one that never comes back. (A connect already running is
    // left alone, so it has to be the poller's own.)
    await bridge.untilState((s) => Boolean(s.error), 10_000, 'bedroom');
    assert.ok(Date.now() - configured < 2500, 'precondition: still before the first round');
    bridge.control({ hosts: { '10.0.0.11': { connect: 'hang' } } });

    // Past the first round, which is the one that gets stuck on the bedroom.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 4500 - (Date.now() - configured))));
    bridge.control({ state: { title: 'Dune', duration: 9000, position: 90 } });

    const moved = await bridge.untilState((s) => s.elapsed === 90, 8000);
    assert.equal(moved.elapsed, 90);
    assert.notEqual(bridge.state('bedroom')?.reachable, true, 'precondition: the bedroom never answered');
  });
});

/**
 * A finger on the pad, sent as it moves.
 *
 * A swipe used to reach the bridge whole, after the finger had lifted, and
 * pyatv replayed it at one even speed. These are the steps of one arriving
 * while the finger is still down: in order, stamped with when the finger made
 * them, and never left down on the Apple TV by a panel that went away.
 */
describe('Apple TV bridge: a finger on the pad', () => {
  const touch = (phase, x, y, at) => ({ t: 'touch', device: 'living-room', phase, x, y, at });
  /** Where on the Apple TV's surface a place on the pad is sent: 50 in from each edge. */
  const on = (place) => 50 + Math.round(place * 0.9);

  async function connected(settings = {}, env = {}) {
    const bridge = start(settings, env);
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true, 30_000);
    return bridge;
  }

  it('sends each step as it arrives: down, across, up', async () => {
    const bridge = await connected();

    const began = await bridge.send(touch('start', 200, 500, 40));
    assert.equal(began.ok, true);
    assert.deepEqual(
      bridge.touches.map((call) => [call.phase, call.x, call.y]),
      [['Press', on(200), on(500)]],
      'the finger is down on the Apple TV before it has gone anywhere',
    );

    bridge.post(touch('move', 400, 500, 56));
    bridge.post(touch('move', 600, 510, 72));
    bridge.post(touch('end', 800, 520, 88));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    assert.deepEqual(
      bridge.touches.map((call) => [call.phase, call.x, call.y]),
      [
        ['Press', on(200), on(500)],
        ['Hold', on(400), on(500)],
        ['Hold', on(600), on(510)],
        ['Release', on(800), on(520)],
      ],
    );
    assert.ok(bridge.touches.every((call) => call.identifier === '_hidT' && call.fingers === 1));
    assert.equal(bridge.calls.some((call) => call.event === 'swipe'), false, 'nothing is replayed');
  });

  it('stamps a step with when the finger made it, not when it arrived', async () => {
    const bridge = await connected();

    // A flick whose steps arrive in one bunch, as they do after a hiccup on
    // the way. Stamped as they arrive they are microseconds apart, which the
    // Apple TV reads as a finger moving at an impossible speed.
    await bridge.send(touch('start', 100, 500, 30));
    bridge.post(touch('move', 300, 500, 46));
    bridge.post(touch('move', 500, 500, 62.5));
    bridge.post(touch('end', 700, 500, 79));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    const stamps = bridge.touches.map((call) => call.ns);
    const gaps = stamps.slice(1).map((ns, index) => (ns - stamps[index]) / 1e6);
    assert.deepEqual(gaps, [16, 16.5, 16.5]);
    assert.ok(bridge.touches.every((call) => call.via === 'stamped'));
  });

  it('keeps the finger\'s own timing when the steps arrive late', async () => {
    const bridge = await connected();
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    await bridge.send(touch('start', 100, 500, 0));
    await pause(120);
    bridge.post(touch('move', 300, 500, 16));
    await pause(120);
    bridge.post(touch('end', 500, 500, 32));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    const stamps = bridge.touches.map((call) => call.ns);
    assert.deepEqual(stamps.slice(1).map((ns, index) => (ns - stamps[index]) / 1e6), [16, 16]);
  });

  it('never stamps a step ahead of the clock', async () => {
    const bridge = await connected();

    // Half a second of finger time in no time at all: steps that claim to be
    // from the future. They are sent, in order, and not a second apart.
    await bridge.send(touch('start', 100, 500, 0));
    bridge.post(touch('move', 300, 500, 500));
    bridge.post(touch('end', 500, 500, 1000));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    const stamps = bridge.touches.map((call) => call.ns);
    assert.equal(stamps.length, 3);
    assert.ok(stamps[0] < stamps[1] && stamps[1] < stamps[2], 'in order, never the same instant');
    assert.ok((stamps[2] - stamps[0]) / 1e6 < 400, `stamped ${(stamps[2] - stamps[0]) / 1e6} ms apart`);
  });

  it('never stamps a finger before the one that lifted ahead of it', async () => {
    const bridge = await connected();

    // One swipe lifts and the next comes down in the same breath. Each begins
    // a little behind the clock, so the second would be stamped as starting
    // before the first had ended: two touches the wrong way round in time.
    await bridge.send(touch('start', 100, 500, 0));
    bridge.post(touch('move', 300, 500, 30));
    bridge.post(touch('end', 500, 500, 60));
    await bridge.send(touch('start', 600, 500, 0));
    bridge.post(touch('move', 500, 500, 16));
    bridge.post(touch('end', 400, 500, 32));
    await bridge.untilCalls((call) => call.event === 'touch' && call.phase === 'Release', 2);

    const stamps = bridge.touches.map((call) => call.ns);
    assert.deepEqual(bridge.touches.map((call) => call.phase), ['Press', 'Hold', 'Release', 'Press', 'Hold', 'Release']);
    for (let index = 1; index < stamps.length; index += 1) {
      assert.ok(stamps[index] > stamps[index - 1], `event ${index} is stamped after the one before it`);
    }
    // Moved later as a whole: the second finger's speed is still its own.
    assert.deepEqual(stamps.slice(4).map((ns, index) => (ns - stamps[3 + index]) / 1e6), [16, 16]);
  });

  it('never reports a finger at the edge of the Apple TV\'s surface', async () => {
    const bridge = await connected();

    // The width of the pad and off both ends of it: the swipe that made focus
    // follow the finger across and then fly back to where it began.
    await bridge.send(touch('start', 0, 0, 0));
    const steps = [[250, 16], [500, 32], [750, 48], [1000, 64], [1000, 80]];
    for (const [index, [x, at]] of steps.entries()) {
      bridge.post(touch('move', x, 1000, at));
      // Each is sent before the next arrives, so none is passed over for a newer one.
      await bridge.untilCalls((call) => call.event === 'touch' && call.phase === 'Hold', index + 1);
    }
    bridge.post(touch('end', 1000, 1000, 96));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    const sent = bridge.touches;
    assert.deepEqual(
      sent.map((call) => [call.phase, call.x, call.y]),
      [
        ['Press', 50, 50],
        ['Hold', 275, 950],
        ['Hold', 500, 950],
        ['Hold', 725, 950],
        ['Hold', 950, 950],
        ['Hold', 950, 950],
        ['Release', 950, 950],
      ],
    );
    for (const call of sent) {
      assert.ok(call.x >= 50 && call.x <= 950 && call.y >= 50 && call.y <= 950, `(${call.x}, ${call.y}) is clear of the edge`);
    }
    assert.equal(on(500), 500, 'the middle of the pad is the middle of the surface');
  });

  it('keeps further in from the edge when it is told to', async () => {
    const bridge = await connected({}, { APPLE_TV_TOUCH_EDGE: '150' });

    await bridge.send(touch('start', 0, 500, 0));
    bridge.post(touch('end', 1000, 500, 16));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    assert.deepEqual(
      bridge.touches.map((call) => [call.phase, call.x, call.y]),
      [['Press', 150, 500], ['Release', 850, 500]],
    );
  });

  it('gets by on the public call when pyatv has no clock to stamp through', async () => {
    const bridge = await connected({ touchClock: false });

    assert.equal((await bridge.send(touch('start', 500, 500, 0))).ok, true);
    bridge.post(touch('move', 500, 300, 16));
    bridge.post(touch('end', 500, 100, 32));
    await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release');

    assert.deepEqual(
      bridge.touches.map((call) => [call.via, call.phase, call.x, call.y]),
      [
        ['public', 'Press', on(500), on(500)],
        ['public', 'Hold', on(500), on(300)],
        ['public', 'Release', on(500), on(100)],
      ],
    );
  });

  it('lifts a finger whose panel went away, and takes it back if it was only resting', async () => {
    const bridge = await connected({}, { APPLE_TV_TOUCH_IDLE: '0.3' });

    await bridge.send(touch('start', 100, 500, 0));
    bridge.post(touch('move', 400, 450, 16));
    // No end: a page that was closed mid-swipe, or a socket that dropped.
    const lifted = await bridge.untilCall((call) => call.event === 'touch' && call.phase === 'Release', 5_000);
    assert.deepEqual([lifted.x, lifted.y], [on(400), on(450)], 'lifted where it was, so nothing coasts');

    // The same finger, still there after all, moves again.
    bridge.post(touch('move', 600, 450, 2_000));
    bridge.post(touch('end', 800, 450, 2_016));
    await bridge.untilCalls((call) => call.event === 'touch' && call.phase === 'Release', 2);
    assert.deepEqual(
      bridge.touches.slice(3).map((call) => [call.phase, call.x]),
      [['Press', on(600)], ['Release', on(800)]],
    );
  });

  it('lifts the last finger when a new one starts without it having ended', async () => {
    const bridge = await connected();

    await bridge.send(touch('start', 100, 500, 0));
    await bridge.send(touch('start', 900, 500, 0));

    assert.deepEqual(
      bridge.touches.map((call) => [call.phase, call.x]),
      [['Press', on(100)], ['Release', on(100)], ['Press', on(900)]],
    );
  });

  it('does not play a swipe late on a session that had died', async () => {
    const bridge = await connected({ touch: 'reset' });

    const reply = await bridge.send(touch('start', 100, 500, 0));
    assert.equal(reply.ok, false);
    assert.match(reply.error, /swipe again/i);

    // The rest of that swipe arrives after the connection is back. None of it
    // is a touch of its own.
    bridge.control({ touch: 'ok' });
    const sent = bridge.touches.length;
    bridge.post(touch('move', 400, 500, 16));
    bridge.post(touch('end', 700, 500, 32));
    const next = await bridge.send(touch('start', 200, 500, 0));
    assert.equal(next.ok, true, 'the connection was brought back for the next swipe');
    assert.deepEqual(
      bridge.touches.slice(sent).map((call) => [call.phase, call.x]),
      [['Press', on(200)]],
    );
    assert.equal(bridge.state().reachable, true);
  });

  it('presses the direction buttons when Companion is not there to carry a touch', async () => {
    const bridge = await connected({ companion: 'dead' });
    const pressed = () => bridge.calls.filter((call) => call.event === 'command').map((call) => call.op);

    assert.equal((await bridge.send(touch('start', 100, 500, 0))).ok, true);
    // 500 across, with a little drift down: two steps right and nothing else.
    bridge.post(touch('move', 350, 520, 100));
    bridge.post(touch('end', 600, 560, 200));
    await bridge.untilCalls((call) => call.event === 'command' && call.op === 'right', 2);

    assert.equal((await bridge.send(touch('start', 500, 900, 0))).ok, true);
    bridge.post(touch('end', 500, 650, 100));
    await bridge.untilCall((call) => call.event === 'command' && call.op === 'up');

    assert.deepEqual(pressed(), ['right', 'right', 'up']);
    assert.equal(bridge.touches.length, 0);
  });

  it('presses the direction buttons on a connection with no touch surface', async () => {
    const bridge = await connected({ touchClock: false, touch: 'unsupported' });

    assert.equal((await bridge.send(touch('start', 500, 100, 0))).ok, true);
    bridge.post(touch('end', 500, 350, 100));
    await bridge.untilCall((call) => call.event === 'command' && call.op === 'down');
    assert.equal(bridge.touches.length, 0);
  });

  it('turns down a step that is not one', async () => {
    const bridge = await connected();

    for (const bad of [
      touch('start', 1001, 500, 0),
      touch('start', 500.5, 500, 0),
      touch('start', 500, 500, -1),
      touch('press', 500, 500, 0),
      { ...touch('start', 500, 500, 0), device: 'kitchen' },
    ]) {
      const reply = await bridge.send(bad);
      assert.equal(reply.ok, false, JSON.stringify(bad));
    }
    assert.equal(bridge.touches.length, 0);
    assert.equal(bridge.state().error ?? null, null, 'a bad touch is not written on the device');
  });
});

/**
 * A link handed to the Apple TV, to open in an app.
 *
 * Every other thing the bridge sends can be sent again, and is: one reconnect
 * and one more go, after anything that looks like a dropped session. A link
 * cannot. Sent twice it starts the film twice, and nothing fails to say so —
 * the second send succeeds. And a link the Apple TV never acknowledged may be
 * on the screen all the same: tvOS 26 and 27 leave some commands unanswered,
 * so "it failed" would be as wrong as "it opened". These hold the bridge to
 * three answers: acknowledged, refused, and not known.
 */
describe('Apple TV bridge: a link opened in an app', () => {
  const ZUNO = 'com.ellisn.Zuno';
  const LINK = 'zuno://play?ratingKey=123';
  const open = (fields = {}) => ({ t: 'launch-url', device: 'living-room', url: LINK, app: ZUNO, name: 'Zuno', ...fields });
  const connects = (bridge) => bridge.calls.filter((call) => call.event === 'connect').length;

  async function connected(settings = {}, env = {}) {
    const bridge = start({ apps: ['com.fake.app', { id: ZUNO, name: 'Zuno' }], ...settings }, env);
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true, 30_000);
    return bridge;
  }

  it('hands the Apple TV the link as it was given, once', async () => {
    const bridge = await connected();

    const reply = await bridge.send(open());

    assert.equal(reply.ok, true);
    assert.equal('unsure' in reply, false);
    assert.deepEqual(bridge.launches, [LINK], 'the link itself, not the app it is for');
  });

  it('says the app is not installed, and sends nothing', async () => {
    const bridge = await connected({ apps: ['com.fake.app'] });

    const reply = await bridge.send(open());

    assert.equal(reply.ok, false);
    assert.match(reply.error, /Zuno is not installed on this Apple TV/);
    assert.equal('unsure' in reply, false, 'nothing went, so there is nothing to be unsure of');
    assert.deepEqual(bridge.launches, []);
  });

  it('turns down what is not a link', async () => {
    const bridge = await connected();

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
      ['zuno://play'],
    ]) {
      const reply = await bridge.send(open({ url }));
      assert.equal(reply.ok, false, JSON.stringify(url));
      assert.match(reply.error, /That link is invalid/);
      assert.equal('unsure' in reply, false);
    }
    assert.deepEqual(bridge.launches, []);

    // As long as a link may be, and no longer.
    const longest = `zuno://${'a'.repeat(1017)}`;
    assert.equal((await bridge.send(open({ url: longest }))).ok, true);
    assert.deepEqual(bridge.launches, [longest]);
  });

  it('reports a link the Apple TV answered with an error as refused, not as unsure', async () => {
    const bridge = await connected({ launch: 'refused' });
    const before = connects(bridge);

    const reply = await bridge.send(open());

    assert.equal(reply.ok, false);
    assert.match(reply.error, /Living Room did not accept the link/);
    assert.equal('unsure' in reply, false, 'the Apple TV said no: that is known');
    assert.deepEqual(bridge.launches, [LINK], 'and a no is not asked twice');
    assert.equal(connects(bridge), before, 'nor is an answer taken for a dropped connection');
  });

  it('is unsure about a link the Apple TV never acknowledged, and does not send it again', async () => {
    // pyatv gives the Apple TV five seconds and then raises the same error it
    // raises for a session that dropped, so the bridge reconnects and has its
    // second go. The second go is what must not send.
    const bridge = await connected({ launch: 'no-handler' });
    const before = connects(bridge);

    const reply = await bridge.send(open());

    assert.equal(reply.ok, false);
    assert.equal(reply.unsure, true);
    assert.match(reply.error, /Living Room did not confirm the link/);
    assert.match(reply.error, /look at the television/);
    assert.equal(connects(bridge), before + 1, 'precondition: the bridge did reconnect for a second go');
    assert.deepEqual(bridge.launches, [LINK], 'sent once');
  });

  it('is unsure about a link the Apple TV left hanging, and does not send it again', async () => {
    const bridge = await connected({ launch: 'hang' });
    const before = connects(bridge);

    const reply = await bridge.send(open(), 40_000);

    assert.equal(reply.ok, false);
    assert.equal(reply.unsure, true);
    assert.match(reply.error, /did not confirm the link/);
    assert.equal(connects(bridge), before + 1, 'precondition: the bridge did reconnect for a second go');
    assert.deepEqual(bridge.launches, [LINK], 'sent once');
  });

  it('is unsure when the connection could not be brought back after the link went', async () => {
    const bridge = await connected();
    bridge.control({ launch: 'no-handler', connect: 'reset' });

    const reply = await bridge.send(open());

    assert.equal(reply.ok, false);
    assert.equal(reply.unsure, true, 'a failed reconnect says nothing about the link that went before it');
    assert.match(reply.error, /did not confirm the link/);
    assert.deepEqual(bridge.launches, [LINK]);
  });

  it('reports what went wrong before the link was sent as a plain failure', async () => {
    const bridge = await connected({ appList: 'no-handler' });

    const reply = await bridge.send(open());

    assert.equal(reply.ok, false);
    assert.ok(reply.error);
    assert.equal('unsure' in reply, false, 'the link never left');
    assert.deepEqual(bridge.launches, []);
  });

  it('opens no link, and lists no apps, on an Apple TV that is not answering Companion', async () => {
    const bridge = await connected({ companion: 'dead' });

    const link = await bridge.send(open());
    assert.equal(link.ok, false);
    assert.match(link.error, /links cannot be opened/i);
    assert.match(link.error, /remote buttons still work/i);
    assert.equal('unsure' in link, false);

    const apps = await bridge.send({ t: 'apps', device: 'living-room' });
    assert.equal(apps.ok, false);
    assert.match(apps.error, /its apps cannot be listed/i);
    assert.deepEqual(bridge.launches, []);
  });

  it('lists the installed apps by name, and one without a name by its id', async () => {
    const bridge = await connected({
      apps: [
        { id: ZUNO, name: 'Zuno' },
        'com.fake.app',
        { id: 'com.apple.TVWatchList', name: 'TV' },
        { id: 'com.example.nameless', name: null },
        { id: 'com.plexapp.plex', name: 'plex' },
      ],
    });

    const reply = await bridge.send({ t: 'apps', device: 'living-room' });

    assert.equal(reply.ok, true);
    assert.deepEqual(reply.apps, [
      { id: 'com.example.nameless', name: 'com.example.nameless' },
      { id: 'com.fake.app', name: 'com.fake.app' },
      { id: 'com.plexapp.plex', name: 'plex' },
      { id: 'com.apple.TVWatchList', name: 'TV' },
      { id: ZUNO, name: 'Zuno' },
    ]);
  });
});

/**
 * Going to a place in what is playing, and on or back from where it is.
 *
 * A place can be sent twice and lands in the same spot. A distance cannot: a
 * skip that is sent again after an answer that never came goes twice as far,
 * and looks like an app with a long skip of its own.
 */
describe('Apple TV bridge: seeking and skipping', () => {
  async function connected(settings = {}) {
    const bridge = start(settings);
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true, 30_000);
    return bridge;
  }
  const seek = (position) => ({ t: 'set-position', device: 'living-room', position });
  const skip = (seconds) => ({ t: 'skip', device: 'living-room', seconds });

  it('sends the Apple TV to the whole second a position names', async () => {
    const bridge = await connected();

    assert.equal((await bridge.send(seek(754.6))).ok, true);
    assert.equal((await bridge.send(seek(0))).ok, true);

    assert.deepEqual(bridge.commands('set_position').map((call) => call.position), [755, 0]);
  });

  it('turns down a position that is not one', async () => {
    const bridge = await connected();

    for (const position of [-1, 172_801, '60', null, true, [60]]) {
      const reply = await bridge.send(seek(position));
      assert.equal(reply.ok, false, JSON.stringify(position));
      assert.match(reply.error, /Position is invalid/);
    }
    assert.deepEqual(bridge.commands('set_position'), []);
  });

  it('says a seek needs the remote control channel when the Apple TV is connected without it', async () => {
    const bridge = await connected({ tunnel: 'fail' });

    const reply = await bridge.send(seek(60));

    assert.equal(reply.ok, false);
    assert.match(reply.error, /connected without its remote control channel, so it cannot be sent to a position/);
  });

  it('skips on or back by the whole seconds asked', async () => {
    const bridge = await connected();

    assert.equal((await bridge.send(skip(30))).ok, true);
    assert.equal((await bridge.send(skip(-10.4))).ok, true);

    assert.deepEqual(bridge.commands('skip_forward').map((call) => call.interval), [30]);
    assert.deepEqual(bridge.commands('skip_backward').map((call) => call.interval), [10]);
  });

  it('turns down a skip that is not one', async () => {
    const bridge = await connected();

    for (const seconds of [0, 0.5, -0.5, 3601, -3601, '30', null, true]) {
      const reply = await bridge.send(skip(seconds));
      assert.equal(reply.ok, false, JSON.stringify(seconds));
      assert.match(reply.error, /Skip is invalid/);
    }
    assert.deepEqual([...bridge.commands('skip_forward'), ...bridge.commands('skip_backward')], []);
  });

  it('does not skip twice when the first was never acknowledged', async () => {
    const bridge = await connected({ command: 'no-handler' });
    const before = bridge.calls.filter((call) => call.event === 'connect').length;

    const reply = await bridge.send(skip(30));

    assert.equal(
      bridge.calls.filter((call) => call.event === 'connect').length,
      before + 1,
      'precondition: the bridge did reconnect for a second go',
    );
    assert.equal(bridge.commands('skip_forward').length, 1, 'sent once');
    assert.equal(reply.ok, true, 'and taken as made: the position it reports next says whether it was');
  });
});

/**
 * Which app is playing, what it will take, and which episode it is.
 *
 * A page that drives an app through the Apple TV offers a key only when the
 * app has said it takes that command, and knows the app is the one it means
 * by its bundle id. Get "nothing is playing" and "this cannot be read" the
 * wrong way round and the page either hides keys that work or shows ones
 * that do nothing — and a list that changes order, or empties around a read
 * that timed out, wakes every panel every three seconds.
 */
describe('Apple TV state: the app that is playing', () => {
  const ZUNO = 'com.ellisn.Zuno';
  const EPISODE = {
    title: 'Pilot', series: 'My Favourite Show', season: 1, episode: 2, contentId: '4212', duration: 1320, position: 42,
  };

  it('says which app it is, what it takes a command for, and which episode is on', async () => {
    const bridge = start({
      app: 'Zuno',
      appId: ZUNO,
      // Not the order they are published in.
      features: ['SkipBackward', 'SetPosition', 'Previous', 'Pause', 'Play', 'SkipForward'],
      state: EPISODE,
    });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true && s.title === 'Pilot');

    assert.equal(state.app, 'Zuno');
    assert.equal(state.appId, ZUNO);
    assert.deepEqual(state.can, ['play', 'pause', 'previous', 'seek', 'skip_forward', 'skip_backward']);
    assert.equal(state.series, 'My Favourite Show');
    assert.equal(state.season, 1);
    assert.equal(state.episode, 2);
    assert.equal(state.contentId, '4212');
  });

  it('says nothing of an episode for an app that does not say which', async () => {
    const bridge = start({ state: { title: 'Dune', contentId: 'x'.repeat(201) } });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true && s.title === 'Dune');

    assert.equal(state.series, null);
    assert.equal(state.season, null);
    assert.equal(state.episode, null);
    assert.equal(state.contentId, null, 'an id too long to be one is not passed on cut short');
    assert.equal(state.appId, 'com.fake.app');
    assert.deepEqual(state.can, [], 'an app that registers for nothing offers nothing');
  });

  it('offers nothing while no app is playing', async () => {
    const bridge = start({ app: null, features: ['Play', 'Pause'] });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true);

    assert.equal(state.appId, null);
    assert.deepEqual(state.can, []);
  });

  it('offers nothing from an app that has stopped, until it plays again', async () => {
    // An app that stopped can leave its commands registered behind it.
    const bridge = start({ features: ['Play', 'Pause'], state: { deviceState: 'Idle' } });
    await bridge.configure();

    const idle = await bridge.untilState((s) => s.reachable === true && s.playback === 'idle');
    assert.equal(idle.appId, 'com.fake.app');
    assert.deepEqual(idle.can, []);

    bridge.control({ state: { deviceState: 'Playing' } });
    const playing = await bridge.untilState((s) => s.playback === 'playing');
    assert.deepEqual(playing.can, ['play', 'pause']);
  });

  it('leaves the app and what it takes out altogether without the now-playing channel', async () => {
    // Connected this way pyatv cannot say which app is playing, and reports
    // Stop as available whatever is on. Null and a list would both be claims.
    const bridge = start({ tunnel: 'fail', features: ['Play', 'SetPosition'], state: EPISODE });
    await bridge.configure();

    const state = await bridge.untilState((s) => s.reachable === true, 20_000);

    assert.equal('appId' in state, false, 'absent, not null: it cannot be told');
    assert.equal('can' in state, false, 'absent, not empty: it cannot be told');
    assert.equal(state.app, null);
  });

  it('publishes nothing while an app plays on, through a read that times out', async () => {
    const offered = ['play', 'pause', 'seek'];
    const bridge = start({ app: 'Zuno', appId: ZUNO, features: ['Play', 'Pause', 'SetPosition'], state: EPISODE });
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true && s.title === 'Pilot');

    // Let the connect settle, then watch two poll rounds go by untouched.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const settled = bridge.states.length;
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assert.equal(bridge.states.length, settled, 'the new fields must not make an unchanged state look new');

    // And two more in which the Apple TV does not say what is playing.
    bridge.control({ playing: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 7000));
    assert.equal(bridge.states.length, settled, 'a failed read must not empty the list and fill it again');
    assert.deepEqual(bridge.state().can, offered);
    assert.equal(bridge.state().series, 'My Favourite Show');
    assert.equal(bridge.state().contentId, '4212');
  });

  it('keeps the commands last on offer when they cannot be read', async () => {
    const bridge = start({ features: ['Play', 'Pause', 'SetPosition'], state: { ...EPISODE, position: 10 } });
    await bridge.configure();
    await bridge.untilState((s) => s.reachable === true && s.can?.length === 3);

    // Something else changes, so a state is published with the read failing.
    bridge.control({ features: 'broken', state: { ...EPISODE, position: 90 } });
    const moved = await bridge.untilState((s) => s.elapsed === 90);

    assert.deepEqual(moved.can, ['play', 'pause', 'seek'], 'nothing was learned, so nothing changed');
  });
});
