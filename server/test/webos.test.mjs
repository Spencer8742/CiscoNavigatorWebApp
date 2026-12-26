import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSocket } from 'node:dgram';
import { createServer as createTcpServer } from 'node:net';
import { MockWebosTv } from './mock-webos.mjs';

/** Poll until `check` is truthy, or fail with `what`. */
async function waitFor(check, what, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) assert.fail(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/*
 * The webOS client, against a mock television that speaks real SSAP.
 *
 * Imported from the built bundle for the same reason the other suites are:
 * the source is TypeScript with path aliases, and testing what actually ships
 * beats testing something transpiled a second way.
 */
const { WebosClient, endpointsFor, inputOfAppId, wakeTargets } = await import('../dist/testkit.js');

const PORT = 19810;
let tv;
let keyDir;
let certPath;
let tlsKeyPath;

before(async () => {
  tv = new MockWebosTv(PORT);
  await tv.start();
  keyDir = await mkdtemp(join(tmpdir(), 'webos-'));

  /*
   * A throwaway self-signed certificate, generated here rather than
   * committed.
   *
   * The TLS test needs a server whose certificate cannot be verified —
   * which is the whole point, since that is what a television presents.
   * Generating it per run keeps a private key out of the repository, and
   * out of the way of anything that scans for one.
   */
  certPath = join(keyDir, 'tv-cert.pem');
  tlsKeyPath = join(keyDir, 'tv-key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', tlsKeyPath, '-out', certPath,
    '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });
});

after(async () => {
  await tv?.stop();
});

function client(opts = {}) {
  return new WebosClient({ host: `127.0.0.1:${PORT}`, keyFile: join(keyDir, 'tv-keys.json'), ...opts });
}

describe('pairing', () => {
  test('a first connection stores the key the TV hands back', async () => {
    const keyFile = join(keyDir, 'first.json');
    const c = client({ keyFile });

    assert.equal(c.paired, false, 'precondition: nothing stored yet');
    await c.listInputs();

    assert.equal(c.paired, true);
    const stored = JSON.parse(await readFile(keyFile, 'utf8'));
    assert.equal(stored[`127.0.0.1:${PORT}`], 'mock-client-key');
    await c.stop();
  });

  test('a stored key is offered, so the TV does not prompt again', async () => {
    // The failure this guards: a key that is written but never read back
    // works perfectly until a restart, then puts a pairing prompt on a
    // television in the middle of a meeting.
    const keyFile = join(keyDir, 'reuse.json');
    await writeFile(keyFile, JSON.stringify({ [`127.0.0.1:${PORT}`]: 'mock-client-key' }));

    tv.registrations.length = 0;
    const c = client({ keyFile });
    await c.listInputs();

    assert.equal(tv.registrations.length, 1);
    assert.equal(
      tv.registrations[0].clientKey,
      'mock-client-key',
      'the stored key must be sent with the registration',
    );
    await c.stop();
  });

  test('sends the manifest NESTED, or the TV grants nothing', async () => {
    /*
     * The bug this pins, seen on the real set: the manifest was sent flat
     * rather than under `manifest`. The television still registered the
     * client and still handed back a key — it just authorised nothing, so
     * every command came back `401 insufficient permissions` from a client
     * that believed it was paired. The handshake looks entirely successful.
     */
    tv.registrations.length = 0;
    const c = client({ keyFile: join(keyDir, 'manifest.json') });
    await c.listInputs();

    const reg = tv.registrations.at(-1);
    assert.ok(reg.manifest, 'the payload must carry a `manifest` key');
    assert.ok(
      Array.isArray(reg.manifest.permissions) && reg.manifest.permissions.length > 0,
      'and that manifest must ask for permissions',
    );
    assert.ok(
      reg.manifest.permissions.includes('CONTROL_POWER'),
      'including the ones this panel actually uses',
    );
    await c.stop();
  });

  test('a key the TV will not honour is discarded, and pairing starts again', async () => {
    /*
     * Recovery from the above. A bad key sits on disk and is offered again on
     * every reconnect, so without this the panel says "insufficient
     * permissions" forever and the only fix is deleting a file inside the
     * container.
     */
    const keyFile = join(keyDir, 'stale.json');
    await writeFile(keyFile, JSON.stringify({ [`127.0.0.1:${PORT}`]: 'stale-key' }));

    // The set knows this key and refuses everything done with it.
    tv.rejectKeys.add('stale-key');

    const c = client({ keyFile });
    await c.turnOff();

    const stored = JSON.parse(await readFile(keyFile, 'utf8'));
    assert.notEqual(
      stored[`127.0.0.1:${PORT}`],
      'stale-key',
      'the rejected key must not be left on disk to be offered again',
    );
    // Recovery is complete rather than merely clean: the retry re-registers,
    // so a working key is already in place and the next command succeeds
    // without anybody touching anything.
    assert.equal(stored[`127.0.0.1:${PORT}`], 'mock-client-key');
    assert.equal(await c.turnOff(), null, 'and the TV obeys again');

    tv.rejectKeys.clear();
    await c.stop();
  });

  test('waits through the on-screen prompt instead of taking it for an answer', async () => {
    // An unpaired TV answers `pairingType: PROMPT` first and `registered`
    // only once somebody accepts. Treating the first frame as the reply
    // leaves the client believing it paired, with no key to store.
    const keyFile = join(keyDir, 'prompt.json');
    tv.requirePrompt = true;

    const c = client({ keyFile });
    const inputs = await c.listInputs();

    assert.ok(inputs.length > 0, 'the command ran only after the prompt was accepted');
    assert.equal(c.paired, true, 'and the key from the second frame was kept');
    tv.requirePrompt = false;
    await c.stop();
  });

  /*
   * A registration that fails must leave nothing behind. The socket used to
   * be adopted the moment it opened, so a prompt nobody accepted left an
   * open, unregistered connection in place: the next press went out on it,
   * came back `401`, and the stored key was thrown away for it.
   */
  test('a prompt nobody accepts leaves no connection behind, and keeps the key', async () => {
    const set = new MockWebosTv(19864);
    set.requirePrompt = true;
    set.promptAnswer = 'ignore';
    await set.start();
    const keyFile = join(keyDir, 'ignored.json');
    await writeFile(keyFile, JSON.stringify({ '127.0.0.1:19864': 'forgotten-key' }));
    const c = client({ host: '127.0.0.1:19864', keyFile, pairTimeoutMs: 300 });
    try {
      assert.match((await c.turnOff()) ?? '', /Nobody accepted/);
      await waitFor(() => set.rawClients().length === 0, 'the unregistered socket to be closed');
      const stored = JSON.parse(await readFile(keyFile, 'utf8'));
      assert.equal(stored['127.0.0.1:19864'], 'forgotten-key', 'an unanswered prompt says nothing about the key');

      // Somebody presses Yes this time.
      set.promptAnswer = 'accept';
      assert.equal(await c.turnOff(), null);
      assert.equal(set.unregisteredRequests, 0, 'nothing was sent before the set accepted us');
      assert.ok(
        set.registrations.every((r) => r.clientKey === 'forgotten-key'),
        'the stored key was offered every time',
      );
    } finally {
      await c.stop();
      await set.stop();
    }
  });

  test('a declined prompt is reported, not answered with another prompt', async () => {
    // "denied" reads as an auth failure, which used to mean "the key is bad":
    // it was deleted and the prompt put straight back on screen.
    const set = new MockWebosTv(19865);
    set.requirePrompt = true;
    set.promptAnswer = 'decline';
    await set.start();
    const keyFile = join(keyDir, 'declined.json');
    await writeFile(keyFile, JSON.stringify({ '127.0.0.1:19865': 'forgotten-key' }));
    const c = client({ host: '127.0.0.1:19865', keyFile });
    try {
      assert.match((await c.turnOff()) ?? '', /denied/);
      assert.equal(set.registrations.length, 1, 'asked once, not again straight after a No');
      const stored = JSON.parse(await readFile(keyFile, 'utf8'));
      assert.equal(stored['127.0.0.1:19865'], 'forgotten-key');
      await waitFor(() => set.rawClients().length === 0, 'the unregistered socket to be closed');
      assert.equal(set.unregisteredRequests, 0);
    } finally {
      await c.stop();
      await set.stop();
    }
  });
});

describe('pairing when Settings asks for it', () => {
  test('puts the prompt on a set that has never been paired, and is paired once it is accepted', async () => {
    const set = new MockWebosTv(19866);
    set.requirePrompt = true;
    await set.start();
    const c = client({ host: '127.0.0.1:19866', keyFile: join(keyDir, 'asked.json'), syncMs: 100 });
    try {
      // Watching alone never connects to it: no prompt nobody asked for.
      c.watch();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(set.registrations.length, 0);
      assert.equal(c.paired, false);

      assert.equal(await c.pair(), null);
      assert.equal(c.paired, true);
      assert.equal(set.registrations.length, 1);
      assert.equal(set.unregisteredRequests, 0, 'nothing was asked of the set before it accepted');

      // Asked again, it is simply paired: no second prompt.
      assert.equal(await c.pair(), null);
      assert.equal(set.registrations.length, 1);
    } finally {
      await c.stop();
      await set.stop();
    }
  });

  test('says why not, when nobody accepts or the set is off', async () => {
    const set = new MockWebosTv(19867);
    set.requirePrompt = true;
    set.promptAnswer = 'ignore';
    await set.start();
    const ignored = client({ host: '127.0.0.1:19867', keyFile: join(keyDir, 'asked-ignored.json'), pairTimeoutMs: 300 });
    const off = client({ host: '127.0.0.1:19868', keyFile: join(keyDir, 'asked-off.json') });
    try {
      assert.match((await ignored.pair()) ?? '', /Nobody accepted/);
      assert.equal(ignored.paired, false);
      assert.equal(typeof (await off.pair()), 'string');
      assert.equal(off.paired, false);
    } finally {
      await ignored.stop();
      await off.stop();
      await set.stop();
    }
  });
});

describe('commands', () => {
  test('switchInput sends the TV its own input id', async () => {
    tv.commands.length = 0;
    const c = client();
    const error = await c.switchInput('HDMI_2');

    assert.equal(error, null);
    const sent = tv.commands.find((cmd) => cmd.uri === 'ssap://tv/switchInput');
    assert.ok(sent, 'a switchInput request');
    assert.deepEqual(sent.payload, { inputId: 'HDMI_2' });
    await c.stop();
  });

  test('inputs are parsed with their labels', async () => {
    const c = client();
    const inputs = await c.listInputs();

    assert.deepEqual(
      inputs.map((i) => `${i.id}:${i.label}`),
      ['HDMI_1:HDMI 1', 'HDMI_2:Laptop', 'HDMI_3:Mac Studio'],
    );
    await c.stop();
  });

  test('a refusal is reported, not swallowed', async () => {
    // returnValue:false arrives as an ordinary `response`. A client that only
    // looks at the frame type calls this a success — which on a power command
    // means telling somebody the TV turned off when it did not.
    tv.refuse.add('ssap://system/turnOff');
    const c = client();
    const error = await c.turnOff();

    assert.ok(error, 'the refusal must surface as an error');
    assert.match(error, /Refused by the TV/);
    tv.refuse.delete('ssap://system/turnOff');
    await c.stop();
  });
});

describe('what the TV is showing', () => {
  /*
   * The panel labels its input key with the live input, so it has to know
   * one. webOS reports it as the foreground APP — an external input is an app
   * — and pushes updates on a subscription, which is how the label follows
   * the television's own remote and not only this panel's keys.
   */

  test('an input change on the TV reaches the client', async () => {
    const c = client({ keyFile: join(keyDir, 'watch.json') });
    await c.switchInput('HDMI_2');

    await waitFor(() => c.currentInput === 'HDMI_2', 'the input to be reported back');
    await c.switchInput('HDMI_3');
    await waitFor(() => c.currentInput === 'HDMI_3', 'and to follow a second change');
    await c.stop();
  });

  test('a set that goes away stops claiming an input', async () => {
    // Keeping the last value would leave a confident, wrong label on the
    // button for as long as the television stayed off.
    const gone = new MockWebosTv(19853);
    await gone.start();

    const c = new WebosClient({ host: '127.0.0.1:19853', keyFile: join(keyDir, 'gone.json') });
    await c.switchInput('HDMI_2');
    await waitFor(() => c.currentInput === 'HDMI_2', 'an input to be known first');

    await gone.stop();
    await waitFor(() => c.currentInput === undefined, 'the input to become unknown');
    await c.stop();
  });
});

describe('when the TV will not say what it is showing', () => {
  /*
   * Reported from the real set: the input key only ever selected the first
   * input, and showed no label. Both are the same failure — the current
   * input was never known — and the app id is the likeliest reason: webOS
   * reports external inputs under more than one shape, and matching only
   * `com.webos.app.hdmiN` leaves the rest silently unrecognised.
   */

  test('an input is recognised in every shape webOS uses', () => {
    assert.equal(inputOfAppId('com.webos.app.hdmi2'), 'HDMI_2');
    assert.equal(inputOfAppId('com.webos.app.externalinput.hdmi3'), 'HDMI_3');
    assert.equal(inputOfAppId('com.webos.app.hdmi2_1'), 'HDMI_2');
  });

  test('something that is not an input stays not an input', () => {
    // A real answer, not a missing one: the set is on Netflix.
    assert.equal(inputOfAppId('com.webos.app.livetv'), null);
    assert.equal(inputOfAppId('netflix'), null);
    assert.equal(inputOfAppId(undefined), null);
  });

  test('a cycle still moves when the TV never reports an input', async () => {
    // The anchor falls back to what we last ASKED for. Without it every press
    // computes "unknown, so start at the first", which is exactly the
    // "only works for one input" symptom.
    const c = client({ keyFile: join(keyDir, 'anchor.json') });
    assert.equal(c.cycleAnchor, undefined, 'nothing known before any press');

    await c.switchInput('HDMI_3');
    assert.equal(c.cycleAnchor, 'HDMI_3', 'the last request anchors the next step');
    await c.stop();
  });

  test('but the label only ever claims what the set confirmed', async () => {
    /*
     * A television that accepts the command and never reports back — the
     * shape of set this whole suite exists for. The cycle must keep moving
     * from what we asked for, while the LABEL stays silent: a command that
     * was accepted is not a television that did it.
     */
    tv.reportsInput = false;
    tv.foregroundAppId = undefined;

    const c = client({ keyFile: join(keyDir, 'claim.json') });
    const failed = await c.switchInput('HDMI_3');
    assert.equal(failed, null, 'precondition: the set accepts the command');

    assert.equal(c.cycleAnchor, 'HDMI_3', 'the cycle still knows where it got to');
    assert.equal(
      c.currentInput,
      undefined,
      'but an unreported input is never shown as though the TV said so',
    );

    tv.reportsInput = true;
    await c.stop();
  });

  /*
   * Reported after the shape-matching fix shipped: the input switched
   * correctly and the label still never appeared. So the app id this set
   * reports is not one the pattern can read — which is a guess either way,
   * and the television publishes the answer itself.
   */
  test('the input is read from the TV\'s own table, not guessed from the name', async () => {
    const named = new MockWebosTv(19854);
    // Sockets this set names in a shape nothing could parse. inputOfAppId
    // returns null for every one of them; only the table resolves them.
    named.inputs = [
      { id: 'HDMI_2', label: 'Laptop', connected: true, appId: 'com.webos.app.dock-a' },
      { id: 'HDMI_3', label: 'Mac Studio', connected: true, appId: 'com.webos.app.dock-b' },
    ];
    await named.start();

    assert.equal(inputOfAppId('com.webos.app.dock-b'), null, 'precondition: unguessable');

    const c = new WebosClient({ host: '127.0.0.1:19854', keyFile: join(keyDir, 'named.json') });
    await c.switchInput('HDMI_3');
    await waitFor(() => c.currentInput === 'HDMI_3', 'the TV table to resolve the app id');

    await c.stop();
    await named.stop();
  });

  test('and a set that publishes no table still falls back to the pattern', async () => {
    const bare = new MockWebosTv(19855);
    bare.hideInputAppIds = true;
    await bare.start();

    const c = new WebosClient({ host: '127.0.0.1:19855', keyFile: join(keyDir, 'bare.json') });
    await c.switchInput('HDMI_3');
    await waitFor(() => c.currentInput === 'HDMI_3', 'the naming pattern to carry it');

    await c.stop();
    await bare.stop();
  });

  test('a set that never reports still labels the input it was given', async () => {
    /*
     * The user-visible half of the fix. `currentInput` stays undefined —
     * nothing was confirmed — but the panel is no longer left with an em dash
     * forever on a television that simply will not answer the question. What
     * it shows is the weaker claim, and it is marked as one.
     */
    const silent = new MockWebosTv(19856);
    silent.reportsInput = false;
    await silent.start();

    const c = new WebosClient({ host: '127.0.0.1:19856', keyFile: join(keyDir, 'assume.json') });
    assert.equal(c.assumedInput, undefined, 'nothing to assume before any press');

    await c.switchInput('HDMI_3');
    assert.equal(c.currentInput, undefined, 'still nothing the television confirmed');
    assert.equal(c.assumedInput, 'HDMI_3', 'but the panel knows where it sent it');

    await c.stop();
    await silent.stop();
  });

  test('an assumption is dropped when the set goes away', async () => {
    // A television that has been off is one somebody may have put on
    // something else with the remote, so the weak claim is worth no more
    // than the strong one here.
    const going = new MockWebosTv(19857);
    going.reportsInput = false;
    await going.start();

    const c = new WebosClient({ host: '127.0.0.1:19857', keyFile: join(keyDir, 'drop.json') });
    await c.switchInput('HDMI_2');
    assert.equal(c.assumedInput, 'HDMI_2');

    await going.stop();
    await waitFor(() => c.assumedInput === undefined, 'the assumption to be dropped');
    await c.stop();
  });

  test('switching input on a silent set still notifies the panel', async () => {
    /*
     * Without this the label would be correct and never delivered: the only
     * push the panel gets comes from the foreground-app subscription, which
     * on this set never fires.
     */
    const silent = new MockWebosTv(19858);
    silent.reportsInput = false;
    await silent.start();

    const c = new WebosClient({ host: '127.0.0.1:19858', keyFile: join(keyDir, 'notify.json') });
    const seen = [];
    c.onInputChange(() => seen.push(c.assumedInput ?? c.currentInput ?? null));

    await c.switchInput('HDMI_2');
    await c.switchInput('HDMI_3');
    assert.deepEqual(seen, ['HDMI_2', 'HDMI_3'], 'each change reaches the panel');

    await c.stop();
    await silent.stop();
  });
});

/* ── Staying in sync ──────────────────────────────────────────────────────*/

describe('keeping the input in sync', () => {
  /*
   * Reported from the real set: the input key read "—" far more often than
   * it should, and drifted from what the TV was showing. Each test is one way
   * that happened.
   */

  test('a change the subscription never pushed is still picked up', async () => {
    const quiet = new MockWebosTv(19880);
    await quiet.start();
    const c = client({ host: '127.0.0.1:19880', syncMs: 200 });
    await c.switchInput('HDMI_2');
    await waitFor(() => c.currentInput === 'HDMI_2', 'the first input');

    quiet.pushesInput = false;
    quiet.showApp('com.webos.app.hdmi3');
    await waitFor(() => c.currentInput === 'HDMI_3', 'the periodic check to notice the remote');

    await c.stop();
    await quiet.stop();
  });

  test('a set in standby with its socket up stops claiming an input', async () => {
    const standby = new MockWebosTv(19881);
    await standby.start();
    const c = client({ host: '127.0.0.1:19881', syncMs: 200 });
    await c.switchInput('HDMI_2');
    await waitFor(() => c.currentInput === 'HDMI_2', 'an input first');

    // Off with the remote: Quick Start+ keeps the socket, and the set goes
    // on reporting the HDMI app it was last on.
    standby.powerState = 'Active Standby';
    await waitFor(() => c.currentInput === undefined && c.assumedInput === undefined, 'no label on an off TV');

    standby.powerState = 'Active';
    await waitFor(() => c.currentInput === 'HDMI_2', 'and back when it comes on');

    await c.stop();
    await standby.stop();
  });

  test('turning the set off clears the label at once', async () => {
    const on = new MockWebosTv(19872);
    await on.start();
    const c = client({ host: '127.0.0.1:19872' });
    await c.switchInput('HDMI_3');
    await waitFor(() => c.currentInput === 'HDMI_3', 'an input first');

    assert.equal(await c.turnOff(), null);
    assert.equal(c.currentInput, undefined);
    assert.equal(c.assumedInput, undefined);

    await c.stop();
    await on.stop();
  });

  test('a watched set reconnects by itself and the label comes back', async () => {
    const tv2 = new MockWebosTv(19873);
    await tv2.start();
    tv2.foregroundAppId = 'com.webos.app.hdmi2';
    const c = client({ host: '127.0.0.1:19873', syncMs: 200 });
    await c.listInputs(); // pair, so there is a key to reconnect with
    c.watch();
    await waitFor(() => c.currentInput === 'HDMI_2', 'the input');

    await tv2.stop();
    await waitFor(() => c.currentInput === undefined, 'nothing claimed while it is off');

    // Back on with the TV's own remote. Nobody touches the panel.
    await tv2.start();
    await waitFor(() => c.currentInput === 'HDMI_2', 'the label to return on its own', 6000);

    await c.stop();
    await tv2.stop();
  });

  test('a dropped connection does not blank what the panel last chose', async () => {
    const blip = new MockWebosTv(19874);
    blip.reportsInput = false;
    await blip.start();
    const c = client({ host: '127.0.0.1:19874', syncMs: 200 });
    await c.switchInput('HDMI_3');
    assert.equal(c.assumedInput, 'HDMI_3');

    const before = blip.registrations.length;
    blip.dropConnections();
    await waitFor(() => blip.registrations.length > before, 'a reconnect');
    assert.equal(c.assumedInput, 'HDMI_3', 'the TV never went off, so the label stays');

    await c.stop();
    await blip.stop();
  });

  test('a connection that stops answering is replaced', async () => {
    const mute = new MockWebosTv(19875);
    await mute.start();
    const c = client({ host: '127.0.0.1:19875', syncMs: 150 });
    await c.listInputs();
    const before = mute.registrations.length;

    mute.silent = true;
    await waitFor(() => mute.registrations.length > before, 'the dead socket to be dropped and reopened', 12_000);

    await c.stop();
    await mute.stop();
  });

  test('every change to the label reaches the panel, assumed ones included', async () => {
    const tv2 = new MockWebosTv(19876);
    tv2.reportsInput = false;
    await tv2.start();
    const c = client({ host: '127.0.0.1:19876' });
    let pushes = 0;
    c.onInputChange(() => (pushes += 1));

    await c.switchInput('HDMI_2');
    assert.equal(pushes, 1);
    assert.equal(await c.turnOff(), null);
    assert.equal(pushes, 2, 'clearing an assumed input is a change too');

    await c.stop();
    await tv2.stop();
  });
});

describe('what the power key is told', () => {
  /*
   * A `tv:` card draws its power key from `on`, the way a display card does
   * from the display's own answer. Each test is a way it could be wrong.
   */

  test('on as soon as a set that is on connects, not at the first periodic check', async () => {
    const set = new MockWebosTv(19882);
    await set.start();
    const c = client({ host: '127.0.0.1:19882' });
    const told = [];
    c.onPowerChange((on) => told.push(on));
    assert.equal(c.on, undefined, 'nothing is known before the set has been asked');

    await c.listInputs(); // connects; the periodic check is five seconds away
    await waitFor(() => c.on === true, 'on, from the question asked on connecting', 2000);
    assert.deepEqual(told, [true]);

    await c.stop();
    await set.stop();
  });

  test('follows the remote into standby and back, with the socket up throughout', async () => {
    const set = new MockWebosTv(19883);
    await set.start();
    const c = client({ host: '127.0.0.1:19883', syncMs: 200 });
    const told = [];
    c.onPowerChange((on) => told.push(on));
    await c.listInputs();
    await waitFor(() => c.on === true, 'on');

    // Quick Start+: off with the remote, and the socket stays connected.
    set.powerState = 'Active Standby';
    await waitFor(() => c.on === false, 'off, though the set still answers');
    set.powerState = 'Screen Off';
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(c.on, false, 'a dark screen is not on either');
    set.powerState = 'Active';
    await waitFor(() => c.on === true, 'on again');
    assert.deepEqual(told, [true, false, true], 'each change once, and nothing for no change');

    await c.stop();
    await set.stop();
  });

  test('turning it off from the panel is off at once', async () => {
    const set = new MockWebosTv(19884);
    await set.start();
    const c = client({ host: '127.0.0.1:19884' });
    await c.listInputs();
    await waitFor(() => c.on === true, 'on');

    assert.equal(await c.turnOff(), null);
    assert.equal(c.on, false);

    await c.stop();
    await set.stop();
  });

  test('a paired set that goes away is off', async () => {
    const set = new MockWebosTv(19885);
    await set.start();
    const c = client({ host: '127.0.0.1:19885', syncMs: 200 });
    await c.listInputs(); // pair, so there is a key to reconnect with
    c.watch();
    await waitFor(() => c.on === true, 'on');

    // No Quick Start+: off means no network at all.
    await set.stop();
    await waitFor(() => c.on === false, 'off when it no longer answers');

    await set.start();
    await waitFor(() => c.on === true, 'and on when it comes back by itself', 6000);

    await c.stop();
    await set.stop();
  });

  test('a set that has never been paired is not called off', async () => {
    // Connecting to it would put a pairing prompt on screen, so the watch
    // does not — and a set nobody has asked is not known to be off.
    const c = client({ host: '127.0.0.1:19811', keyFile: join(keyDir, 'never-paired.json'), syncMs: 100 });
    c.watch();
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(c.on, undefined);
    await c.stop();
  });

  test('a set that will not say whether it is on is not called either', async () => {
    const set = new MockWebosTv(19886);
    set.clientKey = 'refused-key';
    set.rejectKeys.add('refused-key');
    await set.start();
    const keyFile = join(keyDir, 'refused-power-key.json');
    await writeFile(keyFile, JSON.stringify({ '127.0.0.1:19886': 'refused-key' }));
    const c = client({ host: '127.0.0.1:19886', keyFile });

    assert.equal(await c.isOn(), false, 'not on, for a press');
    assert.equal(c.on, undefined, 'but not claimed off on the panel either');

    await c.stop();
    await set.stop();
  });
});

describe('a television that is off', () => {
  test('is reported as off rather than hanging', async () => {
    const c = client({ host: '127.0.0.1:19811' });
    assert.equal(await c.isOn(), false);
  });

  test('cannot be turned on without a MAC, and says so', async () => {
    // The most likely misconfiguration, and the most confusing symptom: power
    // off works, power on silently does nothing.
    const c = client({ host: '127.0.0.1:19811' });
    const error = await c.turnOn();

    assert.ok(error, 'an error, not a silent no-op');
    assert.match(error, /MAC/);
  });

  test('reports a command as failed instead of resolving null', async () => {
    const c = client({ host: '127.0.0.1:19811' });
    const error = await c.turnOff();
    assert.ok(error, 'turning off an unreachable TV is not a success');
  });
});

/* ── Power ────────────────────────────────────────────────────────────────*/

/** A UDP listener standing in for the TV's NIC, counting magic packets. */
async function wolListener() {
  const socket = createSocket('udp4');
  const packets = [];
  socket.on('message', (msg) => packets.push(msg));
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { port: socket.address().port, packets, close: () => socket.close() };
}

describe('power', () => {
  /*
   * The bug: the power key "sometimes" did nothing. With Quick Start+ a set
   * in standby keeps its socket up, so it connected, counted as on, and a
   * toggle sent it turnOff — to a television that was already off.
   */
  test('a set in standby with its socket up is off, not on', async () => {
    const standby = new MockWebosTv(19850);
    await standby.start();
    standby.powerState = 'Active Standby';
    const c = client({ host: '127.0.0.1:19850' });

    assert.equal(await c.isOn(), false);
    standby.powerState = 'Active';
    assert.equal(await c.isOn(), true);

    await c.stop();
    await standby.stop();
  });

  test('an older set without the power service is on when it answers', async () => {
    const old = new MockWebosTv(19851);
    await old.start();
    old.powerState = undefined;
    const c = client({ host: '127.0.0.1:19851' });

    assert.equal(await c.isOn(), true);

    await c.stop();
    await old.stop();
  });

  test('a set that will not say whether it is on is not taken as on', async () => {
    // `401` to getPowerState is the set declining to answer. Read as "on",
    // turning on reported success without waking anything.
    const set = new MockWebosTv(19866);
    set.clientKey = 'refused-key';
    set.rejectKeys.add('refused-key');
    await set.start();
    const keyFile = join(keyDir, 'refused-power.json');
    await writeFile(keyFile, JSON.stringify({ '127.0.0.1:19866': 'refused-key' }));
    const wol = await wolListener();
    const c = client({
      host: '127.0.0.1:19866',
      keyFile,
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 1000,
    });
    try {
      assert.equal(await c.isOn(), false);
      assert.match((await c.turnOn()) ?? '', /would not say whether it is on/);
      assert.equal(wol.packets.length, 0, 'and nothing was woken on the strength of it');
    } finally {
      await c.stop();
      wol.close();
      await set.stop();
    }
  });

  test('a dark screen is lit with turnOnScreen, not a magic packet', async () => {
    const dark = new MockWebosTv(19852);
    await dark.start();
    dark.powerState = 'Screen Off';
    const wol = await wolListener();
    const c = client({ host: '127.0.0.1:19852', mac: 'a8:23:fe:00:11:22', broadcast: '127.0.0.1', wolPort: wol.port });

    assert.equal(await c.turnOn(), null);
    assert.ok(dark.commands.some((x) => x.uri.endsWith('/turnOnScreen')));
    assert.equal(dark.powerState, 'Active');
    assert.equal(wol.packets.length, 0, 'an awake set is not sent a wake packet');

    await c.stop();
    wol.close();
    await dark.stop();
  });

  test('a set that is already on is left alone', async () => {
    const on = new MockWebosTv(19853);
    await on.start();
    const wol = await wolListener();
    const c = client({ host: '127.0.0.1:19853', mac: 'a8:23:fe:00:11:22', broadcast: '127.0.0.1', wolPort: wol.port });

    assert.equal(await c.turnOn(), null);
    assert.equal(wol.packets.length, 0);

    await c.stop();
    wol.close();
    await on.stop();
  });

  test('turning on keeps waking until the set answers, then reports success', async () => {
    const wol = await wolListener();
    const asleep = new MockWebosTv(19854);
    const c = client({
      host: '127.0.0.1:19854',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 8000,
    });

    // The set comes up a couple of seconds after the first packet — long
    // enough that one burst and an immediate "done" would have been a lie.
    const pressed = c.turnOn();
    await waitFor(() => wol.packets.length > 0, 'a wake packet');
    await new Promise((r) => setTimeout(r, 1500));
    await asleep.start();

    assert.equal(await pressed, null, 'success once the TV is actually up');
    assert.ok(wol.packets.length > 3, `the packet was repeated (${wol.packets.length} sent)`);
    assert.equal(wol.packets[0].length, 102, 'a real magic packet');
    assert.equal(await c.isOn(), true);

    await c.stop();
    wol.close();
    await asleep.stop();
  });

  test('a standby set is woken, and success waits for it to be Active', async () => {
    const wol = await wolListener();
    const standby = new MockWebosTv(19855);
    await standby.start();
    standby.powerState = 'Active Standby';
    const c = client({
      host: '127.0.0.1:19855',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 5000,
    });

    const pressed = c.turnOn();
    await waitFor(() => wol.packets.length > 0, 'a wake packet');
    standby.powerState = 'Active';

    assert.equal(await pressed, null);
    assert.ok(!standby.commands.some((x) => x.uri.endsWith('/turnOff')), 'never told to turn off');

    await c.stop();
    wol.close();
    await standby.stop();
  });

  test('a set that never wakes is reported, not claimed', async () => {
    const wol = await wolListener();
    const c = client({
      host: '127.0.0.1:19856',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 1500,
    });

    const error = await c.turnOn();
    assert.match(error ?? '', /did not wake/);

    wol.close();
  });

  /*
   * The morning bug. A set that has been off for hours does not answer a
   * connect at all — the SYN goes nowhere — so asking "are you on?" sat in
   * the connect timeout for ten seconds before the first packet was sent.
   * Modelled with a port that accepts TCP and never speaks WebSocket.
   */
  test('a set that does not answer is sent packets before the probe gives up', async () => {
    const held = new Set();
    const silent = createTcpServer((sock) => {
      held.add(sock);
      sock.on('error', () => {});
    });
    await new Promise((r) => silent.listen(19859, '127.0.0.1', r));
    const wol = await wolListener();
    const c = client({
      host: '127.0.0.1:19859',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 2500,
    });

    const pressed = c.turnOn();
    await waitFor(() => wol.packets.length > 0, 'a wake packet within the grace period', 2500);
    await pressed;

    await c.stop();
    wol.close();
    for (const sock of held) sock.destroy();
    await new Promise((r) => silent.close(r));
  });

  /*
   * In a Docker bridge network no broadcast from the container reaches the
   * LAN, and the unicast stops arriving once the TV has dropped out of the
   * host's ARP cache. Home Assistant can broadcast; it is asked to as well.
   */
  test('the wake is relayed, with the MAC and configured broadcast', async () => {
    const wol = await wolListener();
    const asleep = new MockWebosTv(19860);
    const relayed = [];
    const c = client({
      host: '127.0.0.1:19860',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 8000,
      wakeRelay: async (mac, broadcast) => {
        relayed.push({ mac, broadcast });
      },
    });

    const pressed = c.turnOn();
    await waitFor(() => relayed.length > 0, 'a relayed wake');
    await asleep.start();

    assert.equal(await pressed, null);
    assert.deepEqual(relayed[0], { mac: 'a8:23:fe:00:11:22', broadcast: '127.0.0.1' });

    await c.stop();
    wol.close();
    await asleep.stop();
  });

  test('a failing relay does not stop the packets sent from here', async () => {
    const wol = await wolListener();
    const asleep = new MockWebosTv(19861);
    const c = client({
      host: '127.0.0.1:19861',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 8000,
      wakeRelay: async () => {
        throw new Error('Service wake_on_lan.send_magic_packet not found');
      },
    });

    const pressed = c.turnOn();
    await waitFor(() => wol.packets.length > 0, 'a wake packet');
    await asleep.start();

    assert.equal(await pressed, null);

    await c.stop();
    wol.close();
    await asleep.stop();
  });

  /*
   * "TV on, then HDMI 2": a set that has just booted says Active before its
   * input service is ready, and turned the switch down.
   */
  test('an input switch refused just after waking is tried again', async () => {
    const wol = await wolListener();
    const booting = new MockWebosTv(19862);
    const c = client({
      host: '127.0.0.1:19862',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 8000,
    });

    const pressed = c.turnOn();
    await waitFor(() => wol.packets.length > 0, 'a wake packet');
    await booting.start();
    assert.equal(await pressed, null);

    booting.refuse.add('ssap://tv/switchInput');
    setTimeout(() => booting.refuse.delete('ssap://tv/switchInput'), 1500);
    assert.equal(await c.switchInput('HDMI_2'), null);
    const tries = booting.commands.filter((x) => x.uri === 'ssap://tv/switchInput');
    assert.ok(tries.length >= 2, `asked again (${tries.length} attempts)`);

    await c.stop();
    wol.close();
    await booting.stop();
  });

  test('a refused input switch on a set that was already on is reported at once', async () => {
    const on = new MockWebosTv(19863);
    await on.start();
    on.refuse.add('ssap://tv/switchInput');
    const c = client({ host: '127.0.0.1:19863' });

    assert.ok(await c.switchInput('HDMI_2'));
    assert.equal(on.commands.filter((x) => x.uri === 'ssap://tv/switchInput').length, 1);

    await c.stop();
    await on.stop();
  });

  test('a double press shares one wake', async () => {
    const wol = await wolListener();
    const c = client({
      host: '127.0.0.1:19857',
      mac: 'a8:23:fe:00:11:22',
      broadcast: '127.0.0.1',
      wolPort: wol.port,
      wakeTimeoutMs: 300,
    });

    const [a, b] = [c.turnOn(), c.turnOn()];
    assert.equal(a, b, 'the same in-flight promise');
    await a;

    wol.close();
  });

  test('a socket that stops answering is dropped, and the set asked afresh', async () => {
    const tv2 = new MockWebosTv(19858);
    await tv2.start();
    const c = client({ host: '127.0.0.1:19858' });
    assert.equal(await c.isOn(), true);

    // Half-open: the socket reads OPEN, nothing comes back.
    tv2.silent = true;
    const started = Date.now();
    assert.equal(await c.isOn(), false);
    assert.ok(Date.now() - started < 9000, 'a short probe, not a command timeout');

    tv2.silent = false;
    assert.equal(await c.isOn(), true, 'a fresh connection once it answers again');

    await c.stop();
    await tv2.stop();
  });
});

describe('wake targets', () => {
  test('the TV itself is sent the packet too, for networks broadcasts cannot cross', () => {
    const targets = wakeTargets('192.168.1.67');
    assert.ok(targets.includes('255.255.255.255'));
    assert.ok(targets.includes('192.168.1.67'));
  });

  test('a configured broadcast replaces the guess, but keeps the unicast', () => {
    assert.deepEqual(wakeTargets('192.168.1.67', '192.168.1.255'), ['192.168.1.255', '192.168.1.67']);
  });

  test('a hostname gets no unicast', () => {
    assert.deepEqual(wakeTargets('lg-tv.local'), ['255.255.255.255']);
  });
});

/* ── Which port, and over what ────────────────────────────────────────────*/

describe('finding the TV', () => {
  /*
   * The bug this exists for, reported from a real set: every command failed
   * with ECONNRESET. Not a network fault — sets from roughly 2020 on serve
   * SSAP over TLS on 3001 and leave 3000 closed, and a modern TV ACCEPTS the
   * connection on 3000 and immediately resets it. The error names the
   * symptom and hides the cause completely.
   */

  test('tries the modern TLS port first, then the old plain one', () => {
    assert.deepEqual(endpointsFor('192.168.1.67'), [
      'wss://192.168.1.67:3001',
      'ws://192.168.1.67:3000',
    ]);
  });

  test('a written port is honoured, but the scheme is still discovered', () => {
    // The port is an instruction. The scheme is not: choosing it from the
    // port number makes 3001 magic and silently downgrades anything on a
    // non-standard port to plaintext, which fails in exactly the unreadable
    // way this is meant to prevent.
    assert.deepEqual(endpointsFor('192.168.1.67', 8888), [
      'wss://192.168.1.67:8888',
      'ws://192.168.1.67:8888',
    ]);
  });

  test('connects over TLS to a set that only serves 3001', async () => {
    // The real 192.168.1.67 case. The TV's certificate is self-signed and
    // issued to itself, so this only works because verification is off.
    const secure = new MockWebosTv(19851, { tls: true, cert: certPath, key: tlsKeyPath });
    await secure.start();

    const c = new WebosClient({
      host: '127.0.0.1:19851',
      keyFile: join(keyDir, 'tls.json'),
    });
    const error = await c.switchInput('HDMI_2');

    assert.equal(error, null, 'a wss-only TV must be reachable');
    assert.ok(
      secure.commands.some((cmd) => cmd.uri === 'ssap://tv/switchInput'),
      'and the command must actually arrive',
    );

    await c.stop();
    await secure.stop();
  });

  test('falls back to plaintext when TLS is not what is being served', async () => {
    // The opposite shape: an older set with no TLS listener. The client must
    // try wss, fail, and go on rather than giving up — which is what it did
    // before, reporting the TV as simply unreachable.
    const plain = new MockWebosTv(19852);
    await plain.start();

    const c = new WebosClient({ host: '127.0.0.1:19852', keyFile: join(keyDir, 'plain.json') });
    const error = await c.switchInput('HDMI_1');

    assert.equal(error, null, 'plaintext must be reached after TLS fails');
    assert.ok(plain.commands.some((cmd) => cmd.uri === 'ssap://tv/switchInput'));
    await c.stop();
    await plain.stop();
  });
});

describe('a config change', () => {
  test('a client matches only the options it was built with', () => {
    const base = { host: '10.0.0.5', mac: 'a8:23:fe:00:11:22', broadcast: '10.0.0.255', keyFile: '/keys.json' };
    const c = new WebosClient(base);
    assert.equal(c.matches({ ...base }), true);
    assert.equal(c.matches({ ...base, mac: 'a8:23:fe:00:11:33' }), false);
    assert.equal(c.matches({ ...base, broadcast: undefined }), false);
    assert.equal(c.matches({ ...base, host: '10.0.0.6' }), false);
    assert.equal(c.matches({ ...base, wakeRelay: async () => {} }), false);
  });

  test('a corrected MAC is used without a restart', async () => {
    // The wake failure tells people to check the MAC. Comparing the address
    // alone kept the old client, so fixing it appeared to change nothing.
    const { Controls, ConfigStore } = await import('../dist/testkit.js');
    const set = new MockWebosTv(19867);
    await set.start();
    const path = join(keyDir, 'controls-tv.yaml');
    const yaml = (mac) => `
version: 1
controls:
  pollSeconds: 0
  tvs:
    - id: room_tv
      name: Room TV
      host: 127.0.0.1:19867
      mac: ${mac}
      broadcast: 127.0.0.1
  pages:
    - id: room
      name: Room
      items:
        - { id: tv_on, name: TV on, tv: room_tv, action: on }
`;
    await writeFile(path, yaml('a8:23:fe:00:00:01'));
    const config = new ConfigStore(path);
    assert.equal(await config.load(), true);
    const relayed = [];
    const controls = new Controls({
      getConfig: () => config.current,
      haUrl: '',
      callService: async () => null,
      getEntity: () => null,
      onLights: () => {},
      onTvs: () => {},
      onRoomos: () => {},
      roomosPassword: () => '',
      appleTvCommand: async () => null,
      sshCredential: async () => ({}),
      sshKnownHostsFile: join(keyDir, 'controls-known-hosts.json'),
      hasPanels: () => false,
      tvKeyFile: join(keyDir, 'controls-tv-keys.json'),
      wakeOnLan: async (mac) => {
        relayed.push(mac);
        set.powerState = 'Active';
      },
    });
    try {
      set.powerState = 'Active Standby';
      assert.equal(await controls.press('tv_on'), null);

      await writeFile(path, yaml('a8:23:fe:00:00:02'));
      assert.equal(await config.load(), true);
      controls.reload();
      set.powerState = 'Active Standby';
      assert.equal(await controls.press('tv_on'), null);

      assert.deepEqual(relayed.slice(0, 1), ['a8:23:fe:00:00:01']);
      assert.equal(relayed.at(-1), 'a8:23:fe:00:00:02');
    } finally {
      controls.stop();
      await set.stop();
    }
  });
});
