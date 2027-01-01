import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Zuno on the panel: which Apple TV its page drives, when the Plex page
 * hands a play over to it, and what becomes of a request sent to it.
 *
 * All of it is decided on the panel, and all of it fails without anything
 * saying so:
 *
 *  - The target is worked out from the panel's own devices. Get the order
 *    wrong, or forget the list a panel was given, and a film opens on the
 *    television in another room.
 *  - `zunoPlaysOn` is the one test between Play on the Plex page and a
 *    different app. Too loose, and a panel nobody set up for Zuno stops
 *    playing in Plex; too tight, and the setting does nothing.
 *  - The page is in the navigation only while the backend says Zuno is
 *    switched on. Shown without it, it is a page whose every key is refused.
 *  - While Zuno is off its page has no switch in Settings, and it is in
 *    every panel's list all the same. Leave it in the list of a panel brought
 *    down to one page, and that panel gets a second page and its navigation
 *    back on the day Zuno is switched on.
 *  - After a play is handed over, the panel goes to Zuno's remote or says
 *    where the title went. Do neither — a panel held on its page, a panel
 *    without the Zuno page — and Play looks like a key that did nothing.
 *  - A request the socket has forgotten about — no waiter in the error path,
 *    or in the connection-lost path — is a key that spins for its whole
 *    timeout on a panel that has already reconnected.
 *  - The page draws the same keys for every title and every Apple TV, and
 *    one request is out at a time. A key that cannot tell the request is
 *    another's says "Sending…" without having been pressed; a move that is
 *    only remembered by the card that asked can be asked for twice.
 *
 * The signals, `visibleRoutes` and the arithmetic are the real modules.
 * `~/net/auth.ts` is stubbed for the first half, so the panel's id can be
 * chosen; the second half is the real socket module over a fake WebSocket,
 * with what the Zuno page keeps (components/zunoPage.ts) on top of it.
 */

/* ── State ────────────────────────────────────────────────────────────── */

const stateBundle = await build({
  stdin: {
    contents: `export {
        chooseZunoTarget, openZunoRemote, zunoAgo, zunoEnabled, zunoLive, zunoPlayer, zunoPlayersById,
        zunoPlaysOn, zunoSourceLabel, zunoStatusLine, zunoTakes, zunoTarget, zunoTargets, zunoWebhookUrl,
      } from './state/zuno.ts';
      export { plexHome, plexLive, plexRemote } from './state/plex.ts';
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
  mod.chooseZunoTarget(null);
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
  id: `atv:${id}`, name, appleTv: id, ready: true, open: false, playing: null, sleep: null, heardAt: null, ...over,
});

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

test('the Zuno page drives this panel\'s room when that is an Apple TV', () => {
  // The Apple TV named like the panel, which is where Plex plays too.
  panel({ id: 'office', selected: 'patio' });
  assert.equal(mod.plexHome.value, 'atv:office');
  assert.equal(mod.zunoTarget.value, 'atv:office');

  // The room chosen in Settings comes before the name.
  panel({ id: 'office', plexRoom: 'patio' });
  assert.equal(mod.zunoTarget.value, 'atv:patio');
});

test('with Plex HTPC as the room, Zuno follows the Apple TV page instead', () => {
  // Zuno is an Apple TV app: a room that is a computer is not somewhere it plays.
  panel({ id: 'office', plexRoom: 'plex:htpc', selected: 'patio' });
  mod.plexLive.value = { players: [htpc], sessions: [] };
  assert.equal(mod.plexHome.value, 'plex:htpc');
  assert.equal(mod.zunoTarget.value, 'atv:patio');

  // Nothing opened on that page yet: the first Apple TV this panel has.
  panel({ id: 'office', plexRoom: 'plex:htpc' });
  mod.plexLive.value = { players: [htpc], sessions: [] };
  assert.equal(mod.zunoTarget.value, 'atv:living-room');
});

test('an Apple TV chosen on the page stays chosen while the panel has it', () => {
  panel({ id: 'office' });
  mod.chooseZunoTarget('atv:patio');
  assert.equal(mod.zunoTarget.value, 'atv:patio');

  // Taken away from this panel under Settings › Devices: worked out again.
  mod.prefs.value = { ...mod.prefs.value, shownDevices: ['living-room', 'office'] };
  assert.equal(mod.zunoTarget.value, 'atv:office');
  // And it is the choice again the moment the panel has it back.
  mod.prefs.value = { ...mod.prefs.value, shownDevices: null };
  assert.equal(mod.zunoTarget.value, 'atv:patio');

  mod.chooseZunoTarget(null);
  assert.equal(mod.zunoTarget.value, 'atv:office');
});

test('an Apple TV this panel does not show is never what Zuno drives', () => {
  // Last looked at from somewhere else, named like the panel, and chosen:
  // none of it makes the living room's television this panel's.
  panel({ id: 'living-room', shown: ['office'], selected: 'living-room' });
  assert.equal(mod.zunoTarget.value, 'atv:office');
  mod.chooseZunoTarget('atv:living-room');
  assert.equal(mod.zunoTarget.value, 'atv:office');
  // Nor is something that is not an Apple TV at all.
  mod.chooseZunoTarget('plex:htpc');
  assert.equal(mod.zunoTarget.value, 'atv:office');
});

test('a panel with no Apple TV has nothing for Zuno to drive', () => {
  panel({ tvs: [] });
  assert.equal(mod.zunoTarget.value, null);
  panel({ shown: [] });
  assert.equal(mod.zunoTarget.value, null);
  mod.chooseZunoTarget('atv:office');
  assert.equal(mod.zunoTarget.value, null);
});

test('in room mode Zuno drives the room\'s Apple TV or nothing', () => {
  panel({ roomMode: 'living_room', plexRoom: 'living-room', selected: 'office' });
  assert.equal(mod.roomModeRoom.value?.name, 'Living Room');
  assert.equal(mod.zunoTarget.value, 'atv:living-room');
  // What was chosen on a page this panel no longer has does not move it.
  mod.chooseZunoTarget('atv:office');
  assert.equal(mod.zunoTarget.value, 'atv:living-room');

  // A room with no television does not go looking in the next room.
  panel({ roomMode: 'kitchen', plexRoom: null, selected: 'office' });
  assert.equal(mod.zunoTarget.value, null);

  // Nor does one whose television is a computer running Plex.
  panel({ roomMode: 'living_room', plexRoom: 'plex:htpc', selected: 'office' });
  assert.equal(mod.plexHome.value, 'plex:htpc');
  assert.equal(mod.zunoTarget.value, null);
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

  // The setting is off until somebody turns it on.
  panel({ plays: false });
  assert.equal(mod.zunoPlaysOn('atv:office'), false);
  assert.equal(mod.DEFAULT_PREFS.zunoPlays, false);

  // Left on from before Zuno was switched off, or sent to an older backend:
  // with no Zuno page there is nothing to hand a play to.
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

test('a play handed to Zuno takes the panel to the Zuno page, on that Apple TV', () => {
  panel({ id: 'office', plays: true });
  assert.equal(mod.zunoTarget.value, 'atv:office');

  // Played on the patio from the title's page: that is the remote wanted.
  assert.equal(mod.openZunoRemote('atv:patio'), true);
  assert.equal(mod.route.value, 'zuno');
  assert.equal(mod.zunoTarget.value, 'atv:patio');
  // Plex's own remote is not opened underneath it.
  assert.equal(mod.plexRemote.value, null);
});

test('a panel that cannot go to the Zuno page stays where it is and says so', () => {
  // `false` is the caller's cue to say where the title went instead.
  // The page switched off for this panel under Settings › Pages.
  panel({ plays: true, pages: mod.PANEL_PAGES.filter((page) => page !== 'zuno') });
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.route.value, 'plex');
  assert.equal(mod.plexRemote.value, null);

  // Held on its page by the full-screen lock: nothing moves it, this included.
  panel({ plays: true });
  mod.kiosk.value = true;
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.route.value, 'plex');
  mod.kiosk.value = false;

  // Zuno switched off at the backend since the key was drawn.
  panel({ plays: true, zuno: false });
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.route.value, 'plex');
});

test('a reply that comes after the panel has left the Plex page does not pull it to Zuno', () => {
  // Play is answered when the link has gone, which on an Apple TV that had
  // to be woken is seconds later. By then somebody may be on another page
  // with a finger on its way to a light: the page must not change under it.
  panel({ id: 'office', plays: true });
  mod.route.value = 'home';
  assert.equal(mod.zunoTarget.value, 'atv:office');

  // `false`, so the caller says where the title went, as for any panel that stays put.
  assert.equal(mod.openZunoRemote('atv:patio'), false);
  assert.equal(mod.route.value, 'home');
  assert.equal(mod.zunoTarget.value, 'atv:office', 'the Zuno page is left on the Apple TV it was on');
  assert.equal(mod.plexRemote.value, null);

  // Gone to the Zuno page itself meanwhile: it is not turned to another Apple TV either.
  panel({ id: 'office', plays: true });
  mod.route.value = 'zuno';
  assert.equal(mod.openZunoRemote('atv:patio'), false);
  assert.equal(mod.route.value, 'zuno');
  assert.equal(mod.zunoTarget.value, 'atv:office');
});

test('in room mode a play handed to Zuno is shown by the room screen', () => {
  panel({ plays: true, roomMode: 'living_room', plexRoom: 'living-room' });

  // The room screen reads this as "leave the library and show what is on".
  assert.equal(mod.openZunoRemote('atv:living-room'), true);
  assert.equal(mod.plexRemote.value, 'atv:living-room');
  assert.equal(mod.route.value, 'home', 'a panel in room mode has no Zuno page to go to');

  // Not for an Apple TV the panel was not given: it says where it went instead.
  panel({ plays: true, roomMode: 'living_room', plexRoom: 'living-room', shown: ['living-room'] });
  assert.equal(mod.openZunoRemote('atv:office'), false);
  assert.equal(mod.plexRemote.value, null);
});

test('Zuno is sent films, episodes, seasons and shows, and nothing else', () => {
  for (const kind of ['movie', 'episode', 'season', 'show']) assert.equal(mod.zunoTakes(kind), true, kind);
  // A trailer stays with Plex until Zuno has been seen to play one.
  for (const kind of ['clip', 'track', 'album', 'artist', 'playlist', 'collection', 'library', 'folder']) {
    assert.equal(mod.zunoTakes(kind), false, kind);
  }
});

test('the Zuno page is in the navigation only while the backend says Zuno is on', () => {
  panel({ zuno: true });
  assert.ok(mod.visibleRoutes.value.includes('zuno'));
  assert.equal(mod.isRouteVisible('zuno'), true);
  // After Plex, which is where it sits in the list of pages.
  const routes = mod.visibleRoutes.value;
  assert.equal(routes.indexOf('zuno'), routes.indexOf('plex') + 1);

  panel({ zuno: false });
  assert.equal(mod.isRouteVisible('zuno'), false);
  // A backend from before the page existed says nothing, which is no.
  panel({ zuno: 'absent' });
  assert.equal(mod.isRouteVisible('zuno'), false);
  mod.health.value = null;
  assert.equal(mod.isRouteVisible('zuno'), false);

  // Switched on, and switched off for this panel under Settings › Pages.
  panel({ zuno: true, pages: mod.PANEL_PAGES.filter((page) => page !== 'zuno') });
  assert.equal(mod.isRouteVisible('zuno'), false);
  assert.ok(mod.visibleRoutes.value.includes('plex'), 'the rest of the panel is as it was');
});

test('a panel in room mode has no Zuno page, whatever the backend says', () => {
  panel({ zuno: true, roomMode: 'living_room', plexRoom: 'living-room' });
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'settings']);
  assert.equal(mod.isRouteVisible('zuno'), false);
  panel({ zuno: true, roomMode: 'living_room', plexRoom: 'living-room', settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home']);
});

/**
 * The pages Settings › Pages has a switch for: the ones the backend has
 * something behind (screens/Settings.tsx, `PagesPane`).
 */
const offered = ({ plex = true, zuno }) =>
  mod.PANEL_PAGES.filter((page) => (page !== 'plex' || plex) && (page !== 'zuno' || zuno));

/** Press the switches of some pages one after another, and say what is stored at the end. */
const pressed = (list, pages, backend) =>
  pages.reduce((now, page) => mod.visiblePagesAfter(now, offered(backend), page), list);

test('a panel brought down to one page while Zuno is off is still one page when Zuno is switched on', () => {
  // Every installation on the day it updates: each panel's list has every
  // page, `zuno` among them, and no switch for that one.
  const off = { zuno: false };
  assert.ok(mod.DEFAULT_PREFS.visiblePages.includes('zuno'));
  assert.equal(offered(off).includes('zuno'), false);

  // Every switch there is but Home's is turned off.
  const kept = pressed(mod.DEFAULT_PREFS.visiblePages, offered(off).filter((page) => page !== 'home'), off);
  assert.deepEqual(kept, ['home'], 'no `zuno` is left behind by a switch nobody could see');

  // Until then nothing is different: a page the backend does not have is not drawn either way.
  panel({ zuno: false, pages: kept, settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home']);
  assert.equal(mod.navHidden.value, true);

  // Zuno is switched on. The panel is what it was: its one page, and no navigation.
  panel({ zuno: true, pages: kept, settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home']);
  assert.equal(mod.navHidden.value, true);
  assert.equal(mod.route.value, 'home');
});

test('a panel with two pages or more left keeps the Zuno page for the day it is switched on', () => {
  const off = { zuno: false };
  const kept = pressed(
    mod.DEFAULT_PREFS.visiblePages,
    offered(off).filter((page) => page !== 'home' && page !== 'media'),
    off,
  );
  assert.deepEqual(kept, ['home', 'zuno', 'media']);

  // It has a navigation already, and gets the page as a panel nobody set up does.
  panel({ zuno: true, pages: kept, settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['home', 'zuno', 'media']);
  assert.equal(mod.navHidden.value, false);

  // Down to one after all, and it goes with the page before it.
  assert.deepEqual(mod.visiblePagesAfter(kept, offered(off), 'media'), ['home']);

  // A page switched back on goes where it belongs in the order, as it always has,
  // and a panel given a second page again is given Zuno from Settings once Zuno is on.
  assert.deepEqual(
    mod.visiblePagesAfter(['home', 'zuno', 'photos'], offered(off), 'rooms'),
    ['home', 'rooms', 'zuno', 'photos'],
  );
  assert.deepEqual(mod.visiblePagesAfter(['home'], offered(off), 'photos'), ['home', 'photos']);
});

test('switching the last page off while Zuno is off does not leave a panel that is the Zuno page alone', () => {
  const off = { zuno: false };
  // Every switch there is, turned off.
  assert.deepEqual(pressed(mod.DEFAULT_PREFS.visiblePages, offered(off), off), []);
  // And from a list that was stored with `zuno` still in it beside its one page.
  const none = mod.visiblePagesAfter(['home', 'zuno'], offered(off), 'home');
  assert.deepEqual(none, []);

  // With Zuno on that panel has what a panel with no page has: Settings, and not Zuno.
  panel({ zuno: true, pages: none, settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['settings']);

  // Switched back on from such a list, the one page is the only page.
  assert.deepEqual(mod.visiblePagesAfter(['zuno'], offered(off), 'home'), ['home']);
});

test('a Plex page the backend does not have is not counted as a page left, and stays in the list', () => {
  // Plex not configured, so no switch for it either. Its place in the list is
  // as it has always been: kept, for the day there is a server.
  const neither = { plex: false, zuno: false };
  const kept = pressed(mod.DEFAULT_PREFS.visiblePages, offered(neither).filter((page) => page !== 'home'), neither);
  assert.deepEqual(kept, ['home', 'plex']);
});

test('with Zuno switched on, a switch changes its own page and no other', () => {
  const on = { zuno: true };
  assert.ok(offered(on).includes('zuno'));

  // Down to Home and Zuno: two pages, both chosen.
  const two = pressed(
    mod.DEFAULT_PREFS.visiblePages,
    offered(on).filter((page) => page !== 'home' && page !== 'zuno'),
    on,
  );
  assert.deepEqual(two, ['home', 'zuno']);
  // A panel kept to Zuno is a panel kept to one page like any other.
  const one = mod.visiblePagesAfter(two, offered(on), 'home');
  assert.deepEqual(one, ['zuno']);
  panel({ zuno: true, pages: one, settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['zuno']);
  assert.equal(mod.navHidden.value, true);

  // Its own switch takes it out and puts it back.
  assert.deepEqual(mod.visiblePagesAfter(two, offered(on), 'zuno'), ['home']);
  assert.deepEqual(mod.visiblePagesAfter(['home'], offered(on), 'zuno'), ['home', 'zuno']);
  assert.deepEqual(mod.visiblePagesAfter(one, offered(on), 'zuno'), []);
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

test('the head of the Zuno page says what was reported, and no more', () => {
  const line = (over) => mod.zunoStatusLine(over === null ? null : zunoOn('office', 'Office', over));
  assert.equal(line(null), 'No Apple TV');
  assert.equal(line({}), 'Nothing playing on Office');
  assert.equal(line({ open: true }), 'Open on Office');
  assert.equal(line({ open: true, playing: playing() }), 'Playing on Office · Pilot');
  assert.equal(line({ open: true, playing: playing({ state: 'paused' }) }), 'Paused on Office · Pilot');
  assert.equal(line({ playing: playing({ state: 'buffering' }) }), 'Buffering on Office · Pilot');
  // Only the Apple TV said anything, and it has not named the title yet.
  const unnamed = playing({ known: false, item: { ...playing().item, id: '', title: '' } });
  assert.equal(line({ open: true, playing: unnamed }), 'Playing on Office');
  // Not paired or not answering: nothing can be sent, whatever it last said.
  assert.equal(line({ ready: false, open: true, playing: playing() }), 'Office is unavailable');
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
      export { zunoAsk, zunoBusy, zunoKeyName, zunoMove, zunoMoving } from './components/zunoPage.ts';
      export { zunoLive, zunoTarget } from './state/zuno.ts';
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

/* ── The page ─────────────────────────────────────────────────────────── */

test('a key of the Zuno page is named for the Apple TV and the title it is about', async (t) => {
  const page = await connected(t);
  const name = page.zunoKeyName;

  // The same key on the next title's sheet, or on the next Apple TV's tab, is another key.
  const play = name('play', 'atv:living-room', '104');
  assert.notEqual(play, name('play', 'atv:living-room', '106'));
  assert.notEqual(play, name('play', 'atv:office', '104'));
  assert.notEqual(play, name('over', 'atv:living-room', '104'));
  assert.notEqual(name('open', 'atv:living-room'), name('open', 'atv:office'));
  assert.notEqual(name('check', 'atv:living-room'), name('check', 'atv:office'));
  assert.notEqual(name('check', 'atv:living-room'), name('seek', 'atv:living-room'));
  // And the same key each time it is drawn.
  assert.equal(play, name('play', 'atv:living-room', '104'));
});

test('one key of the Zuno page waits at a time, and it is the one that was pressed', async (t) => {
  // A link that went is said as a toast, which takes itself down; nothing here waits for that.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const page = await connected(t);
  const name = page.zunoKeyName;
  const asks = () => live.sent.filter((msg) => msg.t === 'zuno');
  const answered = [];

  const first = name('play', 'atv:living-room', '104');
  page.zunoAsk(first, { kind: 'play', id: '104', target: 'atv:living-room', resume: true, via: 'ratingKey' },
    (result) => answered.push(['104', result.kind]));
  assert.equal(page.zunoBusy.value, first);
  // Which is what the next title's Play, drawn while it is out, is not: it
  // is a key that cannot be pressed yet, not the key that is sending.
  const second = name('play', 'atv:living-room', '106');
  assert.notEqual(page.zunoBusy.value, second);

  // Pressed all the same, it sends nothing, and does not become the one waiting.
  page.zunoAsk(second, { kind: 'play', id: '106', target: 'atv:living-room', resume: true, via: 'ratingKey' },
    (result) => answered.push(['106', result.kind]));
  assert.equal(asks().length, 1);
  assert.equal(page.zunoBusy.value, first);

  live.receive({
    t: 'zuno', ref: asks()[0].id,
    result: { kind: 'sent', target: 'atv:living-room', link: 'zuno://play?ratingKey=104', confirmed: true },
  });
  await flush();
  // Only the key that asked is told, and then any key can be pressed again.
  assert.deepEqual(answered, [['104', 'sent']]);
  assert.equal(page.zunoBusy.value, null);
  assert.equal(page.toast.value?.message, 'Sent zuno://play?ratingKey=104');
});

test('a second move is not sent while one is out, whichever Apple TV it is asked from', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const page = await connected(t);
  page.appleTvs.value = TVS;
  const office = { id: 'atv:office', name: 'Office' };
  const moves = () => live.sent.filter((msg) => msg.t === 'zuno' && msg.req.kind === 'move');
  assert.equal(page.zunoTarget.value, 'atv:living-room');

  page.zunoMove('atv:living-room', office);
  assert.equal(moves().length, 1);
  assert.deepEqual(moves()[0].req, { kind: 'move', from: 'atv:living-room', to: 'atv:office' });
  // Where it is leaving is written down: only that Apple TV's card says "Moving to".
  assert.deepEqual(page.zunoMoving.value, { from: 'atv:living-room', to: office });

  // From the other Apple TV's card, which is what the page shows after its
  // tab is pressed; and from the first one's again.
  page.zunoMove('atv:office', { id: 'atv:patio', name: 'Patio' });
  page.zunoMove('atv:living-room', office);
  assert.equal(moves().length, 1);
  assert.deepEqual(page.zunoMoving.value, { from: 'atv:living-room', to: office });

  live.receive({ t: 'zuno', ref: moves()[0].id, result: { kind: 'ok' } });
  await flush();
  // Answered: it is over, it is said, and the Zuno page has followed the film.
  assert.equal(page.zunoMoving.value, null);
  assert.equal(page.toast.value?.message, 'Sent to Zuno on Office');
  assert.equal(page.zunoTarget.value, 'atv:office');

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
  // The page stays on the Apple TV the film is still on.
  assert.equal(page.zunoTarget.value, 'atv:living-room');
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
