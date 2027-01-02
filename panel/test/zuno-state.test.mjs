import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Zuno on the panel: when the Plex page plays in it, whose remote is drawn
 * for an Apple TV, and what becomes of a request sent to it.
 *
 * All of it is decided on the panel, and all of it fails without anything
 * saying so:
 *
 *  - `zunoPlaysOn` is the one test between Play on the Plex page and a
 *    different app. Too loose, and a panel nobody set up for Zuno stops
 *    playing in Plex; too tight, and the setting does nothing.
 *  - The remote for an Apple TV is Zuno's while Zuno is playing there, and
 *    Plex's otherwise (`zunoRemoteFor`). The Plex server lists what Zuno
 *    plays as a session too, so the wrong answer is not an empty remote: it
 *    is a full one, whose keys the app on the television does not take.
 *  - A title takes most of a minute to start in Zuno when it is slow, and
 *    what is playing meanwhile is what was on before. A remote that shows
 *    that, or closes on the stop that comes first, looks like Play did the
 *    wrong thing.
 *  - After a play is handed over, the panel opens that remote or says where
 *    the title went. Do neither and Play looks like a key that did nothing.
 *  - Zuno had a page of its own once, and every panel's stored list of
 *    pages may still name it. There is no such page now: the navigation
 *    must be what it would have been without it.
 *  - A request the socket has forgotten about — no waiter in the error path,
 *    or in the connection-lost path — is a key that spins for its whole
 *    timeout on a panel that has already reconnected.
 *  - The check draws the same keys for every Apple TV, and one request is
 *    out at a time. A key that cannot tell the request is another's says
 *    "Checking…" without having been pressed; a move that is only
 *    remembered by the card that asked can be asked for twice.
 *
 * The signals, `visibleRoutes` and the arithmetic are the real modules.
 * `~/net/auth.ts` is stubbed for the first half, so the panel's id can be
 * chosen; the second half is the real socket module over a fake WebSocket,
 * with what the panel keeps of Zuno (components/zunoKept.ts) on top of it.
 */

/* ── State ────────────────────────────────────────────────────────────── */

const stateBundle = await build({
  stdin: {
    contents: `export {
        openZunoRemote, zunoAgo, zunoAwaited, zunoAwaitedOn, zunoEnabled, zunoLive, zunoPlayer, zunoPlayersById,
        zunoPlayingOn, zunoPlaysOn, zunoProblemSince, zunoRemoteFor, zunoSourceLabel, zunoStartingOn,
        zunoStepSince, zunoTakes, zunoTargets, zunoWebhookUrl,
      } from './state/zuno.ts';
      export { PLEX_REMOTE_WAIT_MS, plexHome, plexLive, plexRemote } from './state/plex.ts';
      export { appleTvs, selectedAppleTv } from './state/controls.ts';
      export {
        health, isRouteVisible, kiosk, navHidden, prefs, roomModeRoom, route, visiblePagesAfter, visibleRoutes,
      } from './state/ui.ts';
      export { config } from './config/index.ts';
      export { DEFAULT_PREFS, EMPTY_ZUNO_LIVE, PANEL_PAGES } from '@shared/protocol.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
  plugins: [{
    name: 'auth-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^~\/net\/auth\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: `export function getPanelId() { return globalThis.__panelId ?? null; }
          export function isSetup() { return false; }
          export function getToken() { return null; }`,
        loader: 'js',
      }));
    },
  }],
});

const savedWindow = globalThis.window;
globalThis.window = undefined;
const mod = await import(`data:text/javascript;base64,${Buffer.from(stateBundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = savedWindow;

const tv = (id, name) => ({ id, name, reachable: true });
const TVS = [tv('living-room', 'Living Room'), tv('office', 'Office'), tv('patio', 'Patio')];
const ROOMS = [
  { id: 'living_room', name: 'Living Room', icon: 'sofa', entities: [] },
  { id: 'kitchen', name: 'Kitchen', icon: 'kitchen', entities: [] },
];

/**
 * A panel: its id, its devices, its room and what the backend says of Zuno —
 * `true`, `false`, or `'absent'` for a backend from before it had the word.
 */
function panel({
  id = null, tvs = TVS, shown = null, selected = null, plexRoom = null, roomMode = null,
  zuno = true, plays = false, pages = mod.PANEL_PAGES, settings = true,
} = {}) {
  globalThis.__panelId = id;
  mod.kiosk.value = false;
  mod.plexRemote.value = null;
  mod.zunoAwaited.value = null;
  mod.config.value = { ...mod.config.value, rooms: ROOMS };
  mod.appleTvs.value = tvs;
  mod.selectedAppleTv.value = selected;
  mod.plexLive.value = { players: [], sessions: [] };
  mod.zunoLive.value = mod.EMPTY_ZUNO_LIVE;
  mod.health.value = zuno === 'absent' ? { plex: true } : { plex: true, zuno };
  mod.prefs.value = {
    ...mod.DEFAULT_PREFS,
    visiblePages: [...pages],
    shownDevices: shown,
    plexRoom,
    roomMode,
    zunoPlays: plays,
    showSettings: settings,
  };
  // Last: a route the panel does not have is moved off at once, and which
  // routes it has is everything above. In room mode the room stands at Home.
  mod.route.value = roomMode === null ? 'plex' : 'home';
}

const htpc = { id: 'plex:htpc', name: 'HTPC', product: 'Plex HTPC', appleTv: null, ready: true, sleep: null, playing: null };

const playing = (over = {}) => ({
  item: {
    id: '42', kind: 'episode', title: 'Pilot', subtitle: 'My Favourite Show · S1 E1', art: null, backdrop: null,
    summary: null, browsable: false, playable: true, duration: 1320, resume: null,
  },
  state: 'playing', position: 60, positionAt: 0, duration: 1320, volume: null, can: ['play', 'pause', 'stop'],
  audio: [], subtitles: [], markers: [], chapters: [], previews: null, next: null, delivery: null,
  known: true, sources: ['plex', 'appletv'], credits: false, profile: null, dynamicRange: null,
  ...over,
});

const zunoOn = (id, name, over = {}) => ({
  id: `atv:${id}`, name, appleTv: id, ready: true, open: false, playing: null, starting: null, sleep: null,
  heardAt: null, ...over,
});

/** What the backend says of Zuno: these Apple TVs, and these lines of its activity, newest first. */
const said = (players, activity = []) => {
  mod.zunoLive.value = { players, activity, webhook: 'address' };
};

test('every Apple TV this panel has is somewhere Zuno plays, in config order', () => {
  panel();
  assert.deepEqual(mod.zunoTargets.value, [
    { id: 'atv:living-room', name: 'Living Room' },
    { id: 'atv:office', name: 'Office' },
    { id: 'atv:patio', name: 'Patio' },
  ]);

  // The panel's own list is the whole answer, as it is for Plex.
  panel({ shown: ['patio', 'office'] });
  assert.deepEqual(mod.zunoTargets.value.map((target) => target.id), ['atv:office', 'atv:patio']);

  panel({ shown: [] });
  assert.deepEqual(mod.zunoTargets.value, []);
});

test('what Zuno is doing on a target is looked up by the id Plex uses for it', () => {
  panel();
  const office = zunoOn('office', 'Office', { open: true });
  mod.zunoLive.value = { players: [zunoOn('living-room', 'Living Room'), office], activity: [], webhook: 'address' };
  assert.equal(mod.zunoPlayersById.value.size, 2);
  assert.equal(mod.zunoPlayer('atv:office'), office);
  assert.equal(mod.zunoPlayer('atv:patio'), null, 'the backend does not list it');
  assert.equal(mod.zunoPlayer(null), null);
});

test('the Plex page hands a play to Zuno only where all three say so', () => {
  panel({ plays: true });
  assert.equal(mod.zunoEnabled.value, true);
  assert.equal(mod.zunoPlaysOn('atv:office'), true);
  // Zuno is an Apple TV app: every other Plex player is left alone.
  assert.equal(mod.zunoPlaysOn('plex:htpc'), false);
  assert.equal(mod.zunoPlaysOn(null), false);

  // A panel plays in Plex until somebody chooses Zuno for it.
  panel({ plays: false });
  assert.equal(mod.zunoPlaysOn('atv:office'), false);
  assert.equal(mod.DEFAULT_PREFS.zunoPlays, false);

  // Left on from before Zuno was switched off, or sent to an older backend:
  // with no Zuno there is nothing to hand a play to.
  panel({ plays: true, zuno: false });
  assert.equal(mod.zunoEnabled.value, false);
  assert.equal(mod.zunoPlaysOn('atv:office'), false);
  panel({ plays: true, zuno: 'absent' });
  assert.equal(mod.zunoEnabled.value, false);
  assert.equal(mod.zunoPlaysOn('atv:office'), false);

  // And before the backend has said anything at all.
  mod.health.value = null;
  assert.equal(mod.zunoEnabled.value, false);
  assert.equal(mod.zunoPlaysOn('atv:office'), false);
});

test('a play handed to Zuno opens the remote over the Plex page, and Zuno is what it waits for', () => {
  panel({ id: 'office', plays: true });

  // Played on the patio from the title's page: that is the remote wanted.
  assert.equal(mod.openZunoRemote('atv:patio'), true);
  assert.equal(mod.plexRemote.value, 'atv:patio');
  assert.equal(mod.route.value, 'plex', 'the panel stays on the Plex page: the remote is a sheet over it');
  assert.equal(mod.zunoAwaited.value?.target, 'atv:patio');
  // And until the backend says more, it is Zuno's to draw: a title on its way, not yet named.
  assert.deepEqual(mod.zunoRemoteFor('atv:patio'), { is: 'starting', title: null, at: null });
  assert.equal(mod.zunoRemoteFor('atv:office'), null, 'and only there');
});

test('a title sent somewhere this panel does not show opens nothing, and says so', () => {
  // `false` is the caller's cue to say where the title went instead.
  panel({ plays: true, shown: ['living-room'] });
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.plexRemote.value, null);
  assert.equal(mod.zunoAwaited.value, null, 'nothing is awaited by a remote that did not open');
});

test('in room mode a play handed to Zuno is shown by the room screen', () => {
  panel({ plays: true, roomMode: 'living_room', plexRoom: 'living-room' });

  // The room screen reads this as "leave the library and show what is on".
  assert.equal(mod.openZunoRemote('atv:living-room'), true);
  assert.equal(mod.plexRemote.value, 'atv:living-room');
  assert.equal(mod.route.value, 'home', 'a panel in room mode stays on its room');

  // Not for an Apple TV the panel was not given: it says where it went instead.
  panel({ plays: true, roomMode: 'living_room', plexRoom: 'living-room', shown: ['living-room'] });
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.plexRemote.value, null);
});

test('a title that was sent is only awaited for as long as a remote waits for anything', () => {
  // Play is answered when the link has gone, which on an Apple TV that had
  // to be woken is seconds later. By then somebody may be on another page —
  // and the remote that was asked for is still asked for when they come
  // back an hour later. It must not then say a title is on its way.
  panel({ id: 'office', plays: true });
  assert.equal(mod.openZunoRemote('atv:office'), true);
  const at = mod.zunoAwaited.value.at;
  assert.equal(mod.zunoAwaitedOn('atv:office', at), true);
  assert.equal(mod.zunoAwaitedOn('atv:office', at + mod.PLEX_REMOTE_WAIT_MS - 1), true);
  assert.equal(mod.zunoAwaitedOn('atv:office', at + mod.PLEX_REMOTE_WAIT_MS), false);
  assert.equal(mod.zunoAwaitedOn('atv:patio', at), false);
  assert.equal(mod.zunoAwaitedOn(null, at), false);

  mod.zunoAwaited.value = { target: 'atv:office', at: Date.now() - 3_600_000 };
  assert.equal(mod.zunoRemoteFor('atv:office'), null);
});

test('the remote for an Apple TV is Zuno\'s while Zuno is playing there, and Plex\'s otherwise', () => {
  panel();
  const office = zunoOn('office', 'Office', { open: true, playing: playing() });
  said([zunoOn('living-room', 'Living Room', { open: true }), office]);

  assert.equal(mod.zunoPlayingOn('atv:office'), office);
  assert.deepEqual(mod.zunoRemoteFor('atv:office'), { is: 'playing', player: office });
  // Open and idle is not playing: there is nothing of Zuno's to draw.
  assert.equal(mod.zunoPlayingOn('atv:living-room'), null);
  assert.equal(mod.zunoRemoteFor('atv:living-room'), null);
  // Nor for one the backend does not list, or for nowhere.
  assert.equal(mod.zunoRemoteFor('atv:patio'), null);
  assert.equal(mod.zunoRemoteFor('plex:htpc'), null);
  assert.equal(mod.zunoRemoteFor(null), null);

  // It goes by what is playing, not by what this panel plays in: a panel
  // that plays in Plex still draws Zuno's remote for a Zuno somebody else started.
  assert.equal(mod.prefs.value.zunoPlays, false);
});

test('with Zuno switched off nothing is Zuno\'s to draw, whatever is still held of it', () => {
  // What was pushed before the switch was turned off, or by a backend that
  // says nothing of Zuno at all: Plex's remote is the one.
  for (const zuno of [false, 'absent']) {
    panel({ zuno, plays: true });
    said([zunoOn('office', 'Office', { playing: playing(), starting: { title: 'Pilot', at: 1 } })]);
    mod.zunoAwaited.value = { target: 'atv:office', at: Date.now() };
    assert.equal(mod.zunoPlayingOn('atv:office'), null);
    assert.equal(mod.zunoStartingOn('atv:office'), null);
    assert.equal(mod.zunoRemoteFor('atv:office'), null);
  }
});

test('a title being started comes before what is playing: that is what was on before', () => {
  panel({ plays: true });
  const at = 1_700_000_000_000;
  // Heat was asked for while the pilot was playing: the pilot is on its way out.
  said([zunoOn('office', 'Office', { open: true, playing: playing(), starting: { title: 'Heat', at } })]);
  assert.deepEqual(mod.zunoStartingOn('atv:office'), { title: 'Heat', at });
  assert.deepEqual(mod.zunoRemoteFor('atv:office'), { is: 'starting', title: 'Heat', at });

  // Stopped, and nothing on yet: still starting, not a remote for nothing.
  said([zunoOn('office', 'Office', { open: true, starting: { title: 'Heat', at } })]);
  assert.deepEqual(mod.zunoRemoteFor('atv:office'), { is: 'starting', title: 'Heat', at });

  // Seen playing: the backend lets go of it, and the remote is Zuno's own.
  const heat = playing({ item: { ...playing().item, id: '7', kind: 'movie', title: 'Heat', subtitle: null } });
  said([zunoOn('office', 'Office', { open: true, playing: heat })]);
  assert.equal(mod.zunoRemoteFor('atv:office').is, 'playing');

  // Given up on: nothing of Zuno's is left to draw, and the remote is put away.
  said([zunoOn('office', 'Office', { open: true })]);
  assert.equal(mod.zunoRemoteFor('atv:office'), null);
});

test('the backend\'s word on a title being started is believed over this panel having sent one', () => {
  panel({ plays: true });
  mod.openZunoRemote('atv:office');
  const at = Date.now();
  said([zunoOn('office', 'Office', { starting: { title: 'Heat', at } })]);
  // Named, and timed from when the backend took it up.
  assert.deepEqual(mod.zunoRemoteFor('atv:office'), { is: 'starting', title: 'Heat', at });
});

test('what is said while a title starts is the backend\'s last step, in its own words', () => {
  panel({ plays: true });
  const at = 1_700_000_000_000;
  const line = (ms, kind, text, target = 'atv:office') => ({ at: at + ms, kind, target, text });
  const step = (...lines) => {
    // Newest first, as the backend sends them.
    said([zunoOn('office', 'Office')], lines.reverse());
    return mod.zunoStepSince('atv:office', at);
  };

  assert.equal(step(), null, 'nothing done yet');
  // A line from the start before this one is not this one's.
  assert.equal(step(line(-60_000, 'seen', 'Seen on the Plex server: playing Pilot')), null);
  // Nor is another Apple TV's, or one that could not be put to any.
  assert.equal(step(line(100, 'key', 'Pressed OK on its page', 'atv:patio'), line(200, 'heard', 'A call', null)), null);

  assert.equal(step(line(0, 'key', 'Stopped what was playing, to make way')), 'Stopped what was playing, to make way');
  // A link is not read out: what it did is.
  assert.equal(step(line(0, 'key', 'Stopped'), line(900, 'link', 'Sent zuno://movie/949')), 'Opened its page in Zuno');
  assert.equal(
    step(line(900, 'link', 'Sent zuno://movie/949 — the Apple TV did not confirm it')),
    'Sent its page to Zuno. The Apple TV did not confirm it: look at the television',
  );
  // But a link line that is a sentence of its own is said as it is.
  assert.equal(step(line(900, 'link', 'Trying its page again, and giving it longer')), 'Trying its page again, and giving it longer');
  assert.equal(
    step(line(900, 'link', 'Sent zuno://movie/949'), line(4_000, 'key', 'Pressed OK on its page')),
    'Pressed OK on its page',
  );
  // The backend stamps the start and its first line a moment apart.
  assert.equal(step(line(-400, 'key', 'Stopped what was playing, to make way')), 'Stopped what was playing, to make way');
});

test('why a title was given up on is the backend\'s last problem since it was asked for', () => {
  panel({ plays: true });
  const at = 1_700_000_000_000;
  const gaveUp = 'Heat was not seen to start after OK on its page. Look at the television: the page may not have come up, or OK may not be on Play.';
  said([zunoOn('office', 'Office')], [
    // Said after it was given up: the problem is still the reason, not this.
    { at: at + 71_000, kind: 'key', target: 'atv:office', text: 'Sent Menu' },
    { at: at + 70_000, kind: 'problem', target: 'atv:office', text: gaveUp },
    { at: at + 40_000, kind: 'seen', target: 'atv:office', text: 'Nothing has started yet. Waiting before trying again: it may still be loading' },
    { at: at + 4_000, kind: 'key', target: 'atv:office', text: 'Pressed OK on its page' },
    { at: at - 90_000, kind: 'problem', target: 'atv:office', text: 'An older problem' },
    { at: at + 1_000, kind: 'problem', target: 'atv:patio', text: 'Patio is not answering' },
  ]);
  assert.equal(mod.zunoProblemSince('atv:office', at), gaveUp);
  // Nothing went wrong that was said: nothing is said.
  assert.equal(mod.zunoProblemSince('atv:office', at + 72_000), null);
  assert.equal(mod.zunoProblemSince('atv:office', at + 80_000), null);
  assert.equal(mod.zunoProblemSince('atv:living-room', at), null);
});

test('Zuno is sent films, episodes, seasons and shows, and nothing else', () => {
  for (const kind of ['movie', 'episode', 'season', 'show']) assert.equal(mod.zunoTakes(kind), true, kind);
  // A trailer stays with Plex until Zuno has been seen to play one.
  for (const kind of ['clip', 'track', 'album', 'artist', 'playlist', 'collection', 'library', 'folder']) {
    assert.equal(mod.zunoTakes(kind), false, kind);
  }
});

test('there is no Zuno page: the navigation is the same whatever the backend says of Zuno', () => {
  assert.equal(mod.PANEL_PAGES.includes('zuno'), false);
  assert.equal(mod.DEFAULT_PREFS.visiblePages.includes('zuno'), false);

  panel({ zuno: true });
  const on = mod.visibleRoutes.value;
  assert.equal(on.includes('zuno'), false);
  assert.equal(mod.isRouteVisible('zuno'), false);
  assert.ok(on.includes('plex'), 'Zuno is the Plex page\'s');
  for (const zuno of [false, 'absent']) {
    panel({ zuno });
    assert.deepEqual(mod.visibleRoutes.value, on);
  }

  // A list stored while there was one, which a backend has not yet rewritten.
  panel({ pages: ['home', 'zuno'] });
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'settings']);
  panel({ pages: ['home', 'zuno'], settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home']);
  assert.equal(mod.navHidden.value, true, 'a page that is not there does not bring the navigation back');
});

test('a switch under Settings › Pages changes its own page and no other', () => {
  const all = mod.DEFAULT_PREFS.visiblePages;
  const without = mod.visiblePagesAfter(all, 'media');
  assert.deepEqual(without, all.filter((page) => page !== 'media'));
  // Back on, it is where it always is in the order, not at the end.
  assert.deepEqual(mod.visiblePagesAfter(without, 'media'), all);
  assert.deepEqual(mod.visiblePagesAfter(['home'], 'photos'), ['home', 'photos']);
  assert.deepEqual(mod.visiblePagesAfter(['photos'], 'home'), ['home', 'photos']);
  // The last page can be switched off: the panel is then Settings alone.
  assert.deepEqual(mod.visiblePagesAfter(['home'], 'home'), []);
});

test('how long ago Zuno called is said to the largest unit that fits', () => {
  const now = 1_700_000_000_000;
  const ago = (ms) => mod.zunoAgo(now - ms, now);
  assert.equal(mod.zunoAgo(null, now), 'never');
  assert.equal(ago(0), 'just now');
  assert.equal(ago(4_999), 'just now');
  assert.equal(ago(5_000), '5 s ago');
  assert.equal(ago(12_400), '12 s ago');
  assert.equal(ago(59_999), '59 s ago');
  assert.equal(ago(60_000), '1 min ago');
  assert.equal(ago(5 * 60_000 + 30_000), '5 min ago');
  assert.equal(ago(59 * 60_000 + 59_000), '59 min ago');
  assert.equal(ago(3 * 3_600_000), '3 h ago');
  assert.equal(ago(23 * 3_600_000 + 59 * 60_000), '23 h ago');
  assert.equal(ago(24 * 3_600_000), '1 d ago');
  assert.equal(ago(2 * 86_400_000 + 3_600_000), '2 d ago');
  // The backend's clock a little ahead of this panel's is not "-3 s ago".
  assert.equal(ago(-3_000), 'just now');
  // And with no `now` handed in it is measured from the clock.
  assert.equal(mod.zunoAgo(Date.now()), 'just now');
});

test('the webhook address is the one the panel is served at', () => {
  assert.equal(mod.zunoWebhookUrl('http://192.168.1.20:8080'), 'http://192.168.1.20:8080/api/zuno/webhook');
  assert.equal(mod.zunoWebhookUrl('https://panel.example.net'), 'https://panel.example.net/api/zuno/webhook');
  // However the origin was written, there is one slash between it and the path.
  assert.equal(mod.zunoWebhookUrl('https://panel.example.net/'), 'https://panel.example.net/api/zuno/webhook');
});

test('where a part of the picture came from has a name for each of the three', () => {
  assert.equal(mod.zunoSourceLabel('plex'), 'Plex server');
  assert.equal(mod.zunoSourceLabel('appletv'), 'Apple TV');
  assert.equal(mod.zunoSourceLabel('webhook'), 'Zuno');
});

/* ── The socket ───────────────────────────────────────────────────────── */

const socketBundle = await build({
  stdin: {
    contents: `export { connect, disconnect, zuno, zunoControl } from './net/socket.ts';
      export { zunoAsk, zunoBusy, zunoHeadLine, zunoKeyName, zunoMove, zunoMoving } from './components/zunoKept.ts';
      export { zunoLive } from './state/zuno.ts';
      export { appleTvs } from './state/controls.ts';
      export { toast } from './state/ui.ts';
      export { config } from './config/index.ts';
      export { DEFAULT_PREFS, EMPTY_ZUNO_LIVE } from '@shared/protocol.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
});

let moduleId = 0;

/** The last socket the module opened, with the handlers it attached. */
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
    const msg = JSON.parse(data);
    this.sent.push(msg);
    // A backend that is there answers the heartbeat — after the send has
    // returned, as a real one does — so a test can let a minute go by
    // without the socket being given up on.
    if (msg.t === 'ping') queueMicrotask(() => this.receive({ t: 'pong', ref: msg.id }));
  }

  /** What the engine does when the AP reboots mid-request. */
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  close() {
    this.drop();
  }

  /** A frame from the backend. */
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

async function connected(t) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    WebSocket: globalThis.WebSocket,
    localStorage: globalThis.localStorage,
  };

  globalThis.window = {
    location: { protocol: 'http:', host: 'panel.test', search: '', href: 'http://panel.test/' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };
  // A `hello` paints the config's colours onto the root element.
  globalThis.document = { documentElement: { style: { setProperty() {} }, dataset: {} }, title: '' };
  globalThis.WebSocket = FakeSocket;
  globalThis.localStorage = {
    getItem: () => null,
    setItem() {},
  };
  live = null;

  const socket = await import('data:text/javascript;base64,'
    + Buffer.from(socketBundle.outputFiles[0].text).toString('base64') + `#${++moduleId}`);

  t.after(() => {
    socket.disconnect();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    globalThis.WebSocket = saved.WebSocket;
    globalThis.localStorage = saved.localStorage;
    live = null;
  });

  socket.connect();
  assert.ok(live, 'the module should have opened a socket');
  live.onopen?.();
  return socket;
}

/** How a promise stands, without waiting for it. */
function watch(promise) {
  const seen = { state: 'pending', value: undefined };
  promise.then(
    (value) => Object.assign(seen, { state: 'resolved', value }),
    (error) => Object.assign(seen, { state: 'rejected', value: error }),
  );
  return seen;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Let time pass a second at a time, so that what each second sets off can be answered. */
async function pass(t, ms) {
  for (let gone = 0; gone < ms; gone += 1000) {
    t.mock.timers.tick(1000);
    await flush();
  }
}

test('a Zuno request is answered by the reply that quotes it', async (t) => {
  const socket = await connected(t);

  const first = watch(socket.zuno({ kind: 'open', target: 'atv:office' }));
  const second = watch(socket.zuno({ kind: 'check', target: 'atv:office' }));
  const [a, b] = live.sent.filter((msg) => msg.t === 'zuno');
  assert.deepEqual(a.req, { kind: 'open', target: 'atv:office' });
  assert.deepEqual(b.req, { kind: 'check', target: 'atv:office' });
  assert.notEqual(a.id, b.id);

  // Answered out of order, as two Apple TVs would.
  live.receive({ t: 'zuno', ref: b.id, result: { kind: 'check', rows: [] } });
  await flush();
  assert.equal(first.state, 'pending', 'the other request\'s answer is not this one\'s');
  live.receive({ t: 'zuno', ref: a.id, result: { kind: 'ok' } });
  await flush();
  assert.deepEqual(first, { state: 'resolved', value: { kind: 'ok' } });
  assert.deepEqual(second, { state: 'resolved', value: { kind: 'check', rows: [] } });
});

test('a refused Zuno request fails with the backend\'s sentence, said by whoever asked', async (t) => {
  const socket = await connected(t);

  const pending = watch(socket.zuno({ kind: 'play', id: '42', target: 'atv:attic', resume: true }));
  const sent = live.sent.find((msg) => msg.t === 'zuno');
  live.receive({ t: 'error', ref: sent.id, code: 'zuno_failed', message: 'That Apple TV is not configured' });
  await flush();

  // Now, not when the request's own timeout runs out a minute later.
  assert.equal(pending.state, 'rejected');
  assert.equal(pending.value.message, 'That Apple TV is not configured');
  // Not toasted as well: the key that was pressed says it.
  assert.equal(socket.toast.value, null);
});

test('a Zuno request stranded by a dropped socket fails at once, not on its timeout', async (t) => {
  const socket = await connected(t);

  const pending = watch(socket.zuno({ kind: 'play', id: '42', target: 'atv:office', resume: true }));
  live.drop();
  await flush();

  // The request's own timeout must not be what settles it.
  assert.equal(pending.state, 'rejected');
  assert.equal(pending.value.message, 'Connection lost');
});

test('a Zuno request with no connection says so instead of waiting', async (t) => {
  const socket = await connected(t);
  live.readyState = FakeSocket.CONNECTING;

  await assert.rejects(socket.zuno({ kind: 'open', target: 'atv:office' }), { message: 'Not connected' });
  assert.equal(live.sent.some((msg) => msg.t === 'zuno'), false);
});

test('a link is given longer than a key before Zuno is given up on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const socket = await connected(t);

  const link = watch(socket.zuno({ kind: 'play', id: '42', target: 'atv:office', resume: true }));
  const show = watch(socket.zuno({ kind: 'tmdb', id: 603, media: 'movie', target: 'atv:office' }));
  const check = watch(socket.zuno({ kind: 'check', target: 'atv:office' }));
  // The next episode is started by name: a link, whatever the key looks like.
  const next = watch(socket.zuno({ kind: 'control', target: 'atv:office', op: 'up_next' }));
  const key = watch(socket.zuno({ kind: 'control', target: 'atv:office', op: 'pause' }));
  const sleep = watch(socket.zuno({ kind: 'sleep', target: 'atv:office', after: 30 }));

  await pass(t, 29_000);
  for (const any of [key, sleep, link, show, check, next]) assert.equal(any.state, 'pending');

  await pass(t, 1_000);
  assert.equal(key.state, 'rejected');
  assert.equal(key.value.message, 'Zuno did not respond');
  assert.equal(sleep.state, 'rejected');
  for (const slow of [link, show, check, next]) assert.equal(slow.state, 'pending');

  await pass(t, 44_000);
  for (const slow of [link, show, check, next]) assert.equal(slow.state, 'pending');
  await pass(t, 1_000);
  for (const slow of [link, show, check, next]) {
    assert.equal(slow.state, 'rejected');
    assert.equal(slow.value.message, 'Zuno did not respond');
  }
});

test('a reply that arrives after its request was given up on answers nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const socket = await connected(t);

  const late = watch(socket.zuno({ kind: 'control', target: 'atv:office', op: 'pause' }));
  const sent = live.sent.find((msg) => msg.t === 'zuno');
  await pass(t, 30_000);
  assert.equal(late.state, 'rejected');
  assert.equal(late.value.message, 'Zuno did not respond');

  // The answer finds nobody waiting, and is dropped: it must not throw, and
  // must not be taken for the answer to the next request.
  const again = watch(socket.zuno({ kind: 'control', target: 'atv:office', op: 'pause' }));
  live.receive({ t: 'zuno', ref: sent.id, result: { kind: 'ok' } });
  await flush();
  assert.equal(again.state, 'pending');
});

test('a key on Zuno\'s remote says a failure once, as a toast', async (t) => {
  // The toast takes itself down after a few seconds; nothing here waits for that.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const socket = await connected(t);

  socket.zunoControl('atv:office', 'seek', 90);
  socket.zunoControl('atv:office', 'pause');
  const [seek, pause] = live.sent.filter((msg) => msg.t === 'zuno');
  assert.deepEqual(seek.req, { kind: 'control', target: 'atv:office', op: 'seek', value: 90 });
  // No value is no key at all, not `value: undefined`.
  assert.deepEqual(pause.req, { kind: 'control', target: 'atv:office', op: 'pause' });

  // Taken: nothing is said. What it did arrives as state.
  live.receive({ t: 'zuno', ref: pause.id, result: { kind: 'ok' } });
  await flush();
  assert.equal(socket.toast.value, null);

  live.receive({ t: 'error', ref: seek.id, code: 'zuno_failed', message: 'Zuno on Office is not taking that' });
  await flush();
  assert.equal(socket.toast.value?.message, 'Zuno on Office is not taking that');
  assert.equal(socket.toast.value?.kind, 'error');
});

/* ── The check, and a move ────────────────────────────────────────────── */

test('a key of Zuno\'s check is named for what it does and the Apple TV it does it on', async (t) => {
  const kept = await connected(t);
  const name = kept.zunoKeyName;

  // The same key drawn for the next Apple TV is another key.
  assert.notEqual(name('check', 'atv:living-room'), name('check', 'atv:office'));
  assert.notEqual(name('check', 'atv:living-room'), name('seek', 'atv:living-room'));
  assert.notEqual(name('seek', 'atv:living-room'), name('skip', 'atv:living-room'));
  // And the same key each time it is drawn.
  assert.equal(name('check', 'atv:office'), name('check', 'atv:office'));
});

test('one key of the check waits at a time, and it is the one that was pressed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const kept = await connected(t);
  const name = kept.zunoKeyName;
  const asks = () => live.sent.filter((msg) => msg.t === 'zuno');
  const answered = [];

  const first = name('check', 'atv:living-room');
  kept.zunoAsk(first, { kind: 'check', target: 'atv:living-room' }, (result) => answered.push(['check', result.kind]));
  assert.equal(kept.zunoBusy.value, first);
  // Which is what the next Apple TV's Check, drawn while it is out, is not:
  // it is a key that cannot be pressed yet, not the key that is checking.
  const second = name('check', 'atv:office');
  assert.notEqual(kept.zunoBusy.value, second);

  // Pressed all the same, it sends nothing, and does not become the one waiting.
  kept.zunoAsk(second, { kind: 'check', target: 'atv:office' }, (result) => answered.push(['office', result.kind]));
  kept.zunoAsk(name('seek', 'atv:living-room'), { kind: 'try', target: 'atv:living-room', what: 'seek' });
  assert.equal(asks().length, 1);
  assert.equal(kept.zunoBusy.value, first);

  live.receive({ t: 'zuno', ref: asks()[0].id, result: { kind: 'check', rows: [] } });
  await flush();
  // Only the key that asked is told, and then any key can be pressed again.
  assert.deepEqual(answered, [['check', 'check']]);
  assert.equal(kept.zunoBusy.value, null);
  assert.equal(kept.toast.value, null, 'what a check said is its rows, not a toast');
});

test('a check that is refused is over too, and says why', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const kept = await connected(t);
  const key = kept.zunoKeyName('check', 'atv:office');
  let told = false;
  kept.zunoAsk(key, { kind: 'check', target: 'atv:office' }, () => {
    told = true;
  });
  const sent = live.sent.find((msg) => msg.t === 'zuno');
  live.receive({ t: 'error', ref: sent.id, code: 'zuno_failed', message: 'Office is not answering' });
  await flush();

  assert.equal(kept.zunoBusy.value, null, 'a Check key that stayed dead would be the only way to try again');
  assert.equal(told, false);
  assert.equal(kept.toast.value?.message, 'Office is not answering');
  assert.equal(kept.toast.value?.kind, 'error');
});

test('the line over a title on Zuno\'s remote says what was reported, and no more', async (t) => {
  const kept = await connected(t);
  const line = (over, details = false) => kept.zunoHeadLine(playing(over), details);
  assert.equal(line({}), 'Zuno');
  assert.equal(line({ state: 'buffering' }), 'Zuno · Buffering');
  assert.equal(line({ dynamicRange: 'Dolby Vision', profile: 'Sam' }), 'Zuno · Dolby Vision · Sam');
  // How it is getting here is for the panel of whoever runs the server.
  assert.equal(line({ delivery: 'Direct play' }), 'Zuno');
  assert.equal(line({ delivery: 'Direct play' }, true), 'Zuno · Direct play');
});

test('a second move is not sent while one is out, whichever Apple TV it is asked from', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const page = await connected(t);
  page.appleTvs.value = TVS;
  const office = { id: 'atv:office', name: 'Office' };
  const moves = () => live.sent.filter((msg) => msg.t === 'zuno' && msg.req.kind === 'move');

  page.zunoMove('atv:living-room', office);
  assert.equal(moves().length, 1);
  assert.deepEqual(moves()[0].req, { kind: 'move', from: 'atv:living-room', to: 'atv:office' });
  // Where it is leaving is written down: only that Apple TV's card says "Moving to".
  assert.deepEqual(page.zunoMoving.value, { from: 'atv:living-room', to: office });

  // From the other Apple TV's remote, and from the first one's again.
  page.zunoMove('atv:office', { id: 'atv:patio', name: 'Patio' });
  page.zunoMove('atv:living-room', office);
  assert.equal(moves().length, 1);
  assert.deepEqual(page.zunoMoving.value, { from: 'atv:living-room', to: office });

  live.receive({ t: 'zuno', ref: moves()[0].id, result: { kind: 'ok' } });
  await flush();
  // Answered: it is over, and it is said.
  assert.equal(page.zunoMoving.value, null);
  assert.equal(page.toast.value?.message, 'Sent to Zuno on Office');

  // And then the next one goes.
  page.zunoMove('atv:office', { id: 'atv:patio', name: 'Patio' });
  assert.equal(moves().length, 2);
});

test('a move that is refused is over too, and says why', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const page = await connected(t);
  page.appleTvs.value = TVS;

  page.zunoMove('atv:living-room', { id: 'atv:office', name: 'Office' });
  const sent = live.sent.find((msg) => msg.t === 'zuno');
  live.receive({ t: 'error', ref: sent.id, code: 'zuno_failed', message: 'Office is not answering' });
  await flush();

  assert.equal(page.zunoMoving.value, null, 'a Move key that stayed dead would be the only way to try again');
  assert.equal(page.toast.value?.message, 'Office is not answering');
  assert.equal(page.toast.value?.kind, 'error');
});

test('what Zuno is doing arrives pushed, and a snapshot replaces it whole', async (t) => {
  const socket = await connected(t);
  assert.deepEqual(socket.zunoLive.value, socket.EMPTY_ZUNO_LIVE);

  const pushed = {
    players: [zunoOn('office', 'Office', { open: true })],
    activity: [{ at: 1, kind: 'link', target: 'atv:office', text: 'Sent zuno://play?ratingKey=42' }],
    webhook: 'token',
  };
  live.receive({ t: 'zuno-live', live: pushed });
  assert.deepEqual(socket.zunoLive.value, pushed);

  const hello = (extra) => ({
    t: 'hello',
    config: socket.config.value,
    states: {},
    health: { plex: true, zuno: true },
    prefs: socket.DEFAULT_PREFS,
    players: [],
    queues: [],
    keylights: [],
    tvs: [],
    appleTvs: [],
    plex: { players: [], sessions: [] },
    sources: [],
    ...extra,
  });

  // Reconnected to a backend from before the Zuno page: it says nothing, so
  // nothing is what is held — not what the last backend said.
  live.receive(hello({}));
  assert.deepEqual(socket.zunoLive.value, socket.EMPTY_ZUNO_LIVE);

  const snapshot = { players: [zunoOn('patio', 'Patio')], activity: [], webhook: 'address' };
  live.receive(hello({ zuno: snapshot }));
  assert.deepEqual(socket.zunoLive.value, snapshot);
});
