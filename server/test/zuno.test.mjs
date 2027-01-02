import { test, describe, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';

/**
 * Zuno: a Plex title started in the Zuno app on an Apple TV by opening a link
 * there, followed through the Plex server's sessions, the Apple TV's own
 * now-playing and Zuno's webhook, and driven with the Apple TV's remote keys.
 *
 * None of it has been tried against an Apple TV, so these are the only place
 * its decisions are checked at all. What would fail silently without them:
 * a link written from something a panel typed; a webhook believed from
 * anybody; somebody else's Plex session shown as this television's; a seek
 * sent twice, or to the wrong copy of a film; a "worked" that nothing saw.
 *
 * One fake stands in for the Plex server. The Apple TV bridge is a set of
 * stubs that record what they were asked and answer what the test says.
 */

const {
  MediaArt,
  itemLink, playLink, screeningLink, searchLink, tmdbLink,
  zunoAdmits, zunoAppleTvOf, parseZunoWebhook, zunoAttribute,
  ZunoClient,
} = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));

const LIVING = { id: 'living', name: 'Living Room', host: '192.168.1.40', shortcuts: [] };
const BEDROOM = { id: 'bedroom', name: 'Bedroom', host: '192.168.1.41', shortcuts: [] };
/** What Zuno's webhook has to present, where a test sets one. */
const HOOK = 'hook-secret-token-123';

describe('links', () => {
  test('a title is played by its rating key, and nothing else is a rating key', () => {
    assert.equal(playLink('123'), 'zuno://play?ratingKey=123');
    for (const bad of ['', '12a', '../../status/sessions', '1&play=1', ' 12', '1234567890123', 12, null, undefined, {}]) {
      assert.throws(() => playLink(bad), /Not a Plex item/);
    }
  });

  test('a title is named by server and rating key, played or only opened', () => {
    assert.equal(itemLink('abc123DEF', '55', true), 'zuno://item?serverID=abc123DEF&nativeID=55&play=1');
    assert.equal(itemLink('abc123DEF', '55', false), 'zuno://item?serverID=abc123DEF&nativeID=55&play=0');
    // A machine identifier may carry a colon, which is not left bare in a link.
    assert.equal(itemLink('a:b', '55', false), 'zuno://item?serverID=a%3Ab&nativeID=55&play=0');
    assert.throws(() => itemLink('', '55', true), /which server/);
    assert.throws(() => itemLink('x&nativeID=9', '55', true), /which server/);
    assert.throws(() => itemLink(undefined, '55', true), /which server/);
    assert.throws(() => itemLink('abc', '5/5', true), /Not a Plex item/);
  });

  test('a search is encoded whole, stripped of control characters, and bounded', () => {
    assert.equal(searchLink('the  wire'), 'zuno://search?q=the%20wire');
    assert.equal(searchLink(' a&b=c #1 ?x\n'), 'zuno://search?q=a%26b%3Dc%20%231%20%3Fx');
    assert.equal(searchLink('am\u0000\u001bélie'), 'zuno://search?q=am%20%C3%A9lie');
    assert.equal(searchLink('x'.repeat(80)), `zuno://search?q=${'x'.repeat(80)}`);
    assert.throws(() => searchLink('x'.repeat(81)), /too long/);
    assert.throws(() => searchLink('   \n\t '), /Nothing to search for/);
    assert.throws(() => searchLink(undefined), /Nothing to search for/);
    assert.throws(() => searchLink(['the wire']), /Nothing to search for/);
    assert.throws(() => searchLink('half \ud83d'), /cannot be searched/);
    // Whatever was typed, what comes out is one link with nothing loose in it.
    assert.match(searchLink('x://y z\u007f"\'<>'), /^zuno:\/\/search\?q=[A-Za-z0-9%._~!*'()-]+$/);
  });

  test('a film or a show is opened by its TMDB id', () => {
    assert.equal(tmdbLink('movie', 603), 'zuno://movie/603');
    assert.equal(tmdbLink('tv', 1396), 'zuno://show/1396');
    for (const bad of [0, -1, 1.5, '603', NaN, Infinity, 10_000_000_000, null]) {
      assert.throws(() => tmdbLink('movie', bad), /Not a TMDB id/);
    }
    assert.throws(() => tmdbLink('show', 603), /Not a film or a show/);
    assert.throws(() => tmdbLink(undefined, 603), /Not a film or a show/);
  });

  test('a screening is joined by its code, in capitals', () => {
    assert.equal(screeningLink('k4m7px'), 'zuno://screening?code=K4M7PX');
    assert.equal(screeningLink(' K4M7PX '), 'zuno://screening?code=K4M7PX');
    for (const bad of ['abc', 'K4M7-PX', 'K4M7PX&x=1', 'x'.repeat(13), '', 123456, null]) {
      assert.throws(() => screeningLink(bad), /not a screening code/);
    }
  });
});


describe("the webhook's gate", () => {
  test('with a token, a call is believed by its Bearer token and by nothing else', () => {
    assert.equal(zunoAdmits(HOOK, `Bearer ${HOOK}`, '203.0.113.9', []), true);
    assert.equal(zunoAdmits(HOOK, `bearer ${HOOK}`, null, []), true, 'the scheme is not case-sensitive');
    assert.equal(zunoAdmits(HOOK, `BEARER   ${HOOK} `, null, []), true);
    assert.equal(zunoAdmits(HOOK, undefined, '192.168.1.40', ['192.168.1.40']), false, 'the right address does not stand in for the token');
    assert.equal(zunoAdmits(HOOK, '', '192.168.1.40', ['192.168.1.40']), false);
    assert.equal(zunoAdmits(HOOK, HOOK, null, []), false, 'a bare token is not a Bearer token');
    assert.equal(zunoAdmits(HOOK, `Basic ${HOOK}`, null, []), false);
    assert.equal(zunoAdmits(HOOK, `Bearer ${HOOK}x`, null, []), false);
    assert.equal(zunoAdmits(HOOK, `Bearer ${HOOK.slice(0, -1)}`, null, []), false);
    assert.equal(zunoAdmits(HOOK, 'Bearer ', null, []), false);
    assert.equal(zunoAdmits(HOOK, `Bearer ${HOOK.toUpperCase()}`, null, []), false);
  });

  test('without one, a call is believed only from an Apple TV\'s own address', () => {
    const hosts = ['192.168.1.40', '192.168.1.41'];
    assert.equal(zunoAdmits('', undefined, '192.168.1.41', hosts), true);
    assert.equal(zunoAdmits('', undefined, '::ffff:192.168.1.40', hosts), true, 'an IPv4 caller on a socket for both families');
    assert.equal(zunoAdmits('', undefined, '192.168.1.42', hosts), false);
    assert.equal(zunoAdmits('', 'Bearer anything', '192.168.1.42', hosts), false, 'a token nobody set opens nothing');
    assert.equal(zunoAdmits('', undefined, '192.168.1.40', []), false, 'no Apple TV, nobody to believe');
    assert.equal(zunoAdmits('', undefined, null, hosts), false);
    assert.equal(zunoAdmits('', undefined, undefined, hosts), false);
    assert.equal(zunoAdmits('', undefined, '', ['']), false);
    // Configured by name: there is no address to compare, so it is refused.
    assert.equal(zunoAdmits('', undefined, '192.168.1.40', ['living-room.local']), false);
  });
});

describe("what the webhook says", () => {
  const NOW = 1_700_000_000_000;

  test('the documented call is read as it is written', () => {
    const call = parseZunoWebhook({
      device: 'Living Room Apple TV', duration: 1320, episode: 1, event: 'playing', position: 0,
      profile: 'Alex', season: 1, show: 'My Favourite Show', title: 'Pilot', type: 'episode', dynamic_range: 'Dolby Vision',
    }, null, NOW);
    assert.deepEqual(call, {
      event: 'playing', at: NOW, device: 'Living Room Apple TV', profile: 'Alex', title: 'Pilot', type: 'episode',
      show: 'My Favourite Show', season: 1, episode: 1, dynamicRange: 'Dolby Vision', position: 0, duration: 1320,
    });
  });

  test('anything that is not what it should be is left out, and nothing else is kept', () => {
    const call = parseZunoWebhook({
      event: 'exploded', device: 42, profile: '   ', title: `  A\u0000 Title\n\twith \u202egaps  ${'x'.repeat(400)}`,
      type: 'song', show: ['x'], season: 1.5, episode: -1, dynamic_range: null, position: '12', duration: 9_000_000,
      ratingKey: '5', url: 'http://elsewhere/', __proto__: { device: 'sneaky' },
    }, null, NOW);
    assert.equal(call.event, 'test');
    assert.equal(call.device, null);
    assert.equal(call.profile, null);
    assert.ok(call.title.startsWith('A Title with gaps x'));
    assert.equal(call.title.length, 200);
    assert.ok(!/[\u0000-\u001f\u202e]/.test(call.title));
    assert.deepEqual([call.type, call.show, call.season, call.episode, call.dynamicRange, call.position, call.duration],
      [null, null, null, null, null, null, null]);
    assert.deepEqual(Object.keys(call).sort(), [
      'at', 'device', 'duration', 'dynamicRange', 'episode', 'event', 'position', 'profile', 'season', 'show', 'title', 'type',
    ]);
  });

  test('the event is the body\'s, else the address it was sent to, else a test', () => {
    assert.equal(parseZunoWebhook({ event: 'paused' }, 'playing', NOW).event, 'paused');
    assert.equal(parseZunoWebhook({ event: ' Credits ' }, null, NOW).event, 'credits');
    assert.equal(parseZunoWebhook({}, 'finished', NOW).event, 'finished');
    assert.equal(parseZunoWebhook({ event: 7 }, 'finished', NOW).event, 'finished');
    assert.equal(parseZunoWebhook({}, 'test', NOW).event, 'test');
    assert.equal(parseZunoWebhook({}, 'started', NOW).event, 'test');
    assert.equal(parseZunoWebhook({}, null, NOW).event, 'test');
  });

  test('a body that is not an object is not a call', () => {
    for (const bad of [null, undefined, 'playing', 12, true, [], [{ event: 'playing' }]]) {
      assert.equal(parseZunoWebhook(bad, 'playing', NOW), null);
    }
  });
});

describe('which Apple TV a call is from', () => {
  test('the one at the address it came from, whatever it calls itself', () => {
    assert.equal(zunoAppleTvOf('192.168.1.41', 'Living Room Apple TV', [LIVING, BEDROOM]).id, 'bedroom');
    assert.equal(zunoAppleTvOf('::ffff:192.168.1.40', null, [LIVING, BEDROOM]).id, 'living');
  });

  test('else the one whose name is in the device\'s, or the other way round', () => {
    assert.equal(zunoAppleTvOf('172.17.0.1', 'Living Room Apple TV', [LIVING, BEDROOM]).id, 'living');
    assert.equal(zunoAppleTvOf(null, ' bedroom ', [LIVING, BEDROOM]).id, 'bedroom');
    assert.equal(zunoAppleTvOf(null, 'Bed', [LIVING, BEDROOM]).id, 'bedroom');
    // Two that answer to it are neither: the very same name is the exception.
    const second = { ...LIVING, id: 'living-2', name: 'Living Room 2', host: '192.168.1.42' };
    assert.equal(zunoAppleTvOf(null, 'Living', [LIVING, second]), null);
    assert.equal(zunoAppleTvOf(null, 'Living Room 2', [LIVING, second]).id, 'living-2');
    assert.equal(zunoAppleTvOf(null, 'Kitchen', [LIVING, BEDROOM]), null);
    assert.equal(zunoAppleTvOf(null, null, [LIVING, BEDROOM]), null);
  });

  test('else the only one there is — but not for a phone or a tablet', () => {
    assert.equal(zunoAppleTvOf('172.17.0.1', 'Den', [LIVING]).id, 'living');
    assert.equal(zunoAppleTvOf('172.17.0.1', null, [LIVING]).id, 'living');
    assert.equal(zunoAppleTvOf('172.17.0.1', 'iPhone', [LIVING]), null);
    assert.equal(zunoAppleTvOf('172.17.0.1', ' ipad ', [LIVING]), null);
    assert.equal(zunoAppleTvOf('172.17.0.1', 'Den', []), null);
  });
});

/* ── Everything below runs one client against a fake Plex server ─────────── */

const TOKEN = 'plex-secret-token';
const MACHINE = 'abc123machine';
const ZUNO = 'com.ellisn.Zuno';

let pms;
let pmsUrl;
/** Every request the fake Plex server was sent. */
const seen = [];
/** What it lists as being played. */
let sessions = [];
/** It answers everything but its sessions. */
let sessionsDown = false;
/** It answers nothing. */
let serverDown = false;
/** What it says to being asked to end a session. Zero is nothing at all: the connection is dropped. */
let terminateStatus = 200;
/** How long it takes over its sessions, and over describing a title, in ms. */
let sessionsDelay = 0;
let describeDelay = 0;
/** The most requests for its sessions it was ever answering at once. */
let listingPeak = 0;
/** The streams chosen on it since the test began, by part: what a PUT leaves behind. */
const chosen = new Map();
/** Every client a test made, to be stopped when the test is over. */
const running = [];

const audio = (id, selected = false) => ({ id, streamType: 2, selected, displayTitle: `Audio ${id}` });
const subs = (id) => ({ id, streamType: 3, displayTitle: `Subtitles ${id}` });

const LIBRARY = {
  100: {
    ratingKey: '100', type: 'movie', title: 'Heat', duration: 10_200_000, thumb: '/library/metadata/100/thumb/1',
    guid: 'plex://movie/heat',
    Guid: [{ id: 'imdb://tt0113277' }, { id: 'tmdb://949' }],
    Media: [{ Part: [{ id: 9001, Stream: [audio(501, true), audio(502), subs(601)] }] }],
  },
  // Half watched: there is somewhere to go back from.
  101: {
    ratingKey: '101', type: 'movie', title: 'Ronin', duration: 7_200_000, viewOffset: 600_000,
    Guid: [{ id: 'tmdb://8195' }],
    Media: [{ Part: [{ id: 9011, Stream: [audio(503, true)] }] }],
  },
  // Two copies, each with its own streams.
  102: {
    ratingKey: '102', type: 'movie', title: 'Thief', duration: 7_000_000,
    Media: [
      { Part: [{ id: 9101, Stream: [audio(511, true), subs(611)] }] },
      { Part: [{ id: 9102, Stream: [audio(512), subs(612)] }] },
    ],
  },
  200: {
    ratingKey: '200', type: 'show', title: 'The Wire', Guid: [{ id: 'tmdb://1438' }],
    OnDeck: { Metadata: { ratingKey: '212', type: 'episode', title: 'The Detail' } },
  },
  // Never started: the server does not say where to carry on.
  201: { ratingKey: '201', type: 'show', title: 'Deadwood' },
  // What it is on to, as a list — the first of which is not something to ask the server for.
  202: {
    ratingKey: '202', type: 'show', title: 'Treme',
    OnDeck: { Metadata: [{ ratingKey: '../../status/sessions', type: 'episode' }, { ratingKey: '211', type: 'episode', title: 'The Target' }] },
  },
  210: { ratingKey: '210', type: 'season', title: 'Season 1', index: 1, parentRatingKey: '200' },
  // A season the server makes no queue of.
  220: { ratingKey: '220', type: 'season', title: 'Season 2', index: 2, parentRatingKey: '200' },
  211: {
    ratingKey: '211', type: 'episode', title: 'The Target', grandparentTitle: 'The Wire', parentIndex: 1, index: 1,
    grandparentRatingKey: '200', parentRatingKey: '210', duration: 3_600_000,
    Marker: [{ type: 'intro', startTimeOffset: 60_000, endTimeOffset: 120_000 }],
    Media: [{ Part: [{ id: 9211, Stream: [audio(521, true), subs(621)] }] }],
  },
  212: {
    ratingKey: '212', type: 'episode', title: 'The Detail', grandparentTitle: 'The Wire', parentIndex: 1, index: 2,
    grandparentRatingKey: '200', parentRatingKey: '210', duration: 3_500_000,
    Media: [{ Part: [{ id: 9212, Stream: [audio(522, true)] }] }],
  },
  300: { ratingKey: '300', type: 'album', title: 'Kind of Blue' },
  // Nothing says which film this is anywhere but here.
  400: { ratingKey: '400', type: 'movie', title: 'Home Video', duration: 600_000 },
};

const QUEUE = [
  { ratingKey: '211', playQueueItemID: 71, title: 'The Target', parentIndex: 1, index: 1 },
  { ratingKey: '212', playQueueItemID: 72, title: 'The Detail', parentIndex: 1, index: 2, grandparentThumb: '/library/metadata/200/thumb/1' },
];
/** What a play queue of each thing starts with. */
const QUEUES = {
  201: { playQueueSelectedItemID: 71, Metadata: QUEUE },
  // A season nobody has started: Plex picks where to begin.
  210: { playQueueSelectedItemID: 72, Metadata: QUEUE },
  211: { playQueueSelectedItemID: 71, Metadata: QUEUE },
  212: { playQueueSelectedItemID: 72, Metadata: QUEUE },
};

/** A title as the server describes it now: with whatever has been chosen for its parts marked as selected. */
function described(item) {
  if (!item.Media || chosen.size === 0) return item;
  return {
    ...item,
    Media: item.Media.map((media) => ({
      ...media,
      Part: (media.Part ?? []).map((part) => {
        const picks = chosen.get(part.id);
        if (!picks) return part;
        return {
          ...part,
          Stream: part.Stream.map((stream) => (stream.streamType in picks
            ? { ...stream, selected: String(stream.id) === picks[stream.streamType] }
            : stream)),
        };
      }),
    })),
  };
}

/** What was written to the log, by anything, while this file ran. */
const logged = [];
const spoken = { log: console.log, warn: console.warn, error: console.error };

before(() => {
  for (const level of Object.keys(spoken)) console[level] = (...args) => { logged.push(args.map(String).join(' ')); };
});

after(() => {
  Object.assign(console, spoken);
});

/*
 * Every test has a fake Plex server of its own, at an address of its own.
 *
 * A client that is stopped asks nothing new, but what it had already asked
 * for still arrives — and a description fetched in the background is two
 * requests, one after the other, the second of which may not have been sent
 * yet when the test ends. With one server for the whole file those landed
 * in the next test's count whenever the machine was slow enough. Now they
 * find the door shut: the server is closed when its test is over, so a test
 * which counts what the server was asked can only count its own.
 */
beforeEach(async () => {
  sessions = [];
  sessionsDown = false;
  serverDown = false;
  terminateStatus = 200;
  sessionsDelay = 0;
  describeDelay = 0;
  listingPeak = 0;
  chosen.clear();
  seen.length = 0;
  // How many requests for its sessions this server is answering at once. Its own: a connection of the last test's, closing late, is not counted here.
  let listing = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://plex.invalid');
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-plex-token'] !== TOKEN) return json(401, {});
    if (serverDown) return json(503, {});
    if (url.pathname === '/') {
      return json(200, { MediaContainer: { machineIdentifier: MACHINE, friendlyName: 'Attic', version: '1.40.0' } });
    }
    if (url.pathname === '/status/sessions') {
      listing += 1;
      listingPeak = Math.max(listingPeak, listing);
      res.on('close', () => { listing -= 1; });
      // What is listed is what is being played when it answers, not when it was asked.
      const answer = () => (sessionsDown ? json(503, {}) : json(200, { MediaContainer: { size: sessions.length, Metadata: sessions } }));
      return sessionsDelay > 0 ? setTimeout(answer, sessionsDelay) : answer();
    }
    if (url.pathname === '/status/sessions/terminate') return terminateStatus === 0 ? req.socket.destroy() : json(terminateStatus, {});
    const title = /^\/library\/metadata\/(\d+)$/.exec(url.pathname);
    if (title) {
      const item = LIBRARY[title[1]];
      const answer = () => (item ? json(200, { MediaContainer: { Metadata: [described(item)] } }) : json(404, {}));
      return describeDelay > 0 ? setTimeout(answer, describeDelay) : answer();
    }
    if (url.pathname === '/playQueues' && req.method === 'POST') {
      const of = /\/library\/metadata\/(\d+)$/.exec(url.searchParams.get('uri') ?? '')?.[1];
      return json(200, { MediaContainer: QUEUES[of] ?? {} });
    }
    const part = /^\/library\/parts\/(\d+)$/.exec(url.pathname);
    if (part && req.method === 'PUT') {
      const picks = { ...(chosen.get(Number(part[1])) ?? {}) };
      if (url.searchParams.has('audioStreamID')) picks[2] = url.searchParams.get('audioStreamID');
      if (url.searchParams.has('subtitleStreamID')) picks[3] = url.searchParams.get('subtitleStreamID');
      chosen.set(Number(part[1]), picks);
      return json(200, {});
    }
    return json(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  pms = server;
  pmsUrl = `http://127.0.0.1:${server.address().port}`;
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  for (const zuno of running.splice(0)) zuno.stop();
  const server = pms;
  // Answers still owed are dropped with their connections; nothing more is let in.
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Wait for something to become true, and say what it was when it does not. */
async function until(what, check, ms = 2_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`never happened: ${what}`);
    await pause(10);
  }
}

/** An Apple TV as the bridge reports one that is on, paired, and playing nothing. */
const atv = (id, patch = {}) => ({
  id, name: id, reachable: true, paired: true, pairing: 'paired', pairingTarget: null, power: 'on',
  playback: 'idle', mediaType: 'unknown', title: null, artist: null, album: null, app: null, appId: null, can: [],
  artwork: null, elapsed: null, duration: null, elapsedAt: null, error: null, ...patch,
});

/** The same one with Zuno as the app playing, offering what a player with a bar offers. */
const inZuno = (patch = {}) => ({
  app: 'Zuno', appId: ZUNO, playback: 'playing', mediaType: 'video', title: 'Heat', elapsed: 100, elapsedAt: Date.now(),
  duration: 10_200, can: ['play', 'pause', 'seek', 'skip_forward', 'skip_backward'], ...patch,
});

/** Zuno's session as the Plex server lists it, played from the living room's address. */
const session = (patch = {}) => ({
  ratingKey: '100', sessionKey: '7', type: 'movie', title: 'Heat', viewOffset: 100_000, duration: 10_200_000,
  Session: { id: 'session-7' }, User: { title: 'erik' },
  ...patch,
  Player: { product: 'Zuno', title: 'Living Room Apple TV', state: 'playing', address: LIVING.host, ...(patch.Player ?? {}) },
});

/** One client, with everything it asks of an Apple TV recorded and answered as the test says. */
function rig({ tvs = [LIVING], token = '', pace = {}, enabled = true, plex = true } = {}) {
  const calls = [];
  const lives = [];
  const states = new Map(tvs.map((tv) => [tv.id, atv(tv.id, { name: tv.name })]));
  const world = {
    watching: true, changed: 0,
    command: null, openApp: null, openUrl: { error: null, unsure: false }, seek: null, skipBy: null,
    apps: [{ id: 'com.apple.TVSettings', name: 'Settings' }, { id: ZUNO, name: 'Zuno' }],
  };
  const answer = (value, ...args) => (typeof value === 'function' ? value(...args) : value);
  const zuno = new ZunoClient({ enabled, webhookToken: token }, {
    art: new MediaArt(),
    plex: { url: pmsUrl, token: TOKEN, enabled: plex },
    appleTvs: () => tvs,
    appleTvStates: () => [...states.values()],
    appleTvCommand: async (device, op) => { calls.push(['command', device, op]); return answer(world.command, device, op); },
    openApp: async (device, bundle) => { calls.push(['openApp', device, bundle]); return answer(world.openApp, device, bundle); },
    openUrl: async (device, url, app) => { calls.push(['openUrl', device, url, app]); return answer(world.openUrl, device, url); },
    seek: async (device, seconds) => { calls.push(['seek', device, seconds]); return answer(world.seek, device, seconds); },
    skipBy: async (device, seconds) => { calls.push(['skipBy', device, seconds]); return answer(world.skipBy, device, seconds); },
    apps: async (device) => { calls.push(['apps', device]); return answer(world.apps, device); },
    onLive: (live) => lives.push(live),
    watching: () => world.watching,
    onChanged: () => { world.changed += 1; },
    pace: { busy: 40, idle: 60, hold: 80, settle: 20, follow: 300, attempt: 300, pending: 500, stale: 30_000, ...pace },
  });
  running.push(zuno);
  return {
    zuno, calls, lives, states, world,
    /** The bridge reports a change at one Apple TV. */
    set(id, patch) {
      states.set(id, { ...states.get(id), ...patch });
      zuno.appleTvsChanged([...states.values()]);
    },
    sent: (kind) => calls.filter((call) => call[0] === kind),
    links: () => calls.filter((call) => call[0] === 'openUrl').map((call) => call[2]),
    lines: (kind) => zuno.live.activity.filter((line) => line.kind === kind).map((line) => line.text),
    player: (id = 'atv:living') => zuno.live.players.find((player) => player.id === id),
    playing: (id = 'atv:living') => zuno.live.players.find((player) => player.id === id)?.playing ?? null,
  };
}

/** The requests the fake Plex server was sent for one path. */
const asked = (path, method) => seen.filter((request) => request.path === path && (!method || request.method === method));

describe('which session is Zuno on which Apple TV', () => {
  const seat = (tv, patch = {}) => ({ id: tv.id, name: tv.name, host: tv.host, open: false, other: false, title: null, ...patch });
  const how = (claims, id) => claims.get(id)?.how ?? null;

  test('the one played from its address', () => {
    const claims = zunoAttribute([seat(LIVING), seat(BEDROOM)], [session({ Player: { title: 'AppleTV', address: BEDROOM.host } })]);
    assert.equal(how(claims, 'bedroom'), 'address');
    assert.equal(how(claims, 'living'), null);
    // An address from a socket that takes both families is the same address.
    assert.equal(how(zunoAttribute([seat(LIVING)], [session({ Player: { address: `::ffff:${LIVING.host}` } })]), 'living'), 'address');
  });

  test('else the Zuno session on a device named as it is', () => {
    const elsewhere = { address: '172.17.0.1' };
    const claims = zunoAttribute([seat(LIVING), seat(BEDROOM)], [
      session({ sessionKey: '1', Player: { ...elsewhere, title: 'Bedroom Apple TV' } }),
      session({ sessionKey: '2', Player: { ...elsewhere, title: 'living room' } }),
    ]);
    assert.equal(how(claims, 'bedroom'), 'name');
    assert.equal(claims.get('bedroom').session.sessionKey, '1');
    assert.equal(how(claims, 'living'), 'name');
    assert.equal(claims.get('living').session.sessionKey, '2');
    // Something that is not Zuno is not taken for it by a name.
    const other = zunoAttribute([seat(LIVING), seat(BEDROOM)], [session({ Player: { ...elsewhere, product: 'Infuse', title: 'Living Room' } })]);
    assert.equal(other.size, 0);
  });

  test('else the only Zuno session, when there is one Apple TV it could be', () => {
    const stray = session({ Player: { address: '172.17.0.1', title: 'AppleTV' } });
    assert.equal(how(zunoAttribute([seat(LIVING)], [stray]), 'living'), 'only');
    // Two Apple TVs and nothing to choose between them: nobody's.
    assert.equal(zunoAttribute([seat(LIVING), seat(BEDROOM)], [stray]).size, 0);
    // One of them says Zuno is playing: that one.
    assert.equal(how(zunoAttribute([seat(LIVING), seat(BEDROOM, { open: true })], [stray]), 'bedroom'), 'only');
    // Two Zuno sessions are not "the only one".
    assert.equal(zunoAttribute([seat(LIVING)], [stray, { ...stray, sessionKey: '8' }]).size, 0);
  });

  test('else, whatever it calls itself, the one session with the title Zuno is showing', () => {
    const unnamed = session({ Player: { product: 'tvOS Player', address: '172.17.0.1', title: 'AppleTV' } });
    assert.equal(how(zunoAttribute([seat(LIVING, { open: true, title: 'heat' }), seat(BEDROOM)], [unnamed]), 'living'), 'title');
    assert.equal(zunoAttribute([seat(LIVING, { open: true, title: 'Ronin' }), seat(BEDROOM)], [unnamed]).size, 0);
    // Not while Zuno is not the app playing there, and not when two sessions have the title.
    assert.equal(zunoAttribute([seat(LIVING, { title: 'Heat' }), seat(BEDROOM)], [unnamed]).size, 0);
    assert.equal(zunoAttribute([seat(LIVING, { open: true, title: 'Heat' }), seat(BEDROOM)], [unnamed, { ...unnamed, sessionKey: '8' }]).size, 0);
  });

  test("Plex's own app at the same address is not Zuno", () => {
    const official = session({ Player: { product: 'Plex for Apple TV' } });
    assert.equal(zunoAttribute([seat(LIVING)], [official]).size, 0);
    assert.equal(zunoAttribute([seat(LIVING, { other: true })], [official]).size, 0);
    // Unless the Apple TV itself says the app playing is Zuno: then the name is only a name.
    assert.equal(how(zunoAttribute([seat(LIVING, { open: true })], [official]), 'living'), 'address');
  });

  test('a session from its address is nobody\'s while it names another app as the one playing', () => {
    const unnamed = session({ Player: { product: 'Infuse' } });
    assert.equal(how(zunoAttribute([seat(LIVING)], [unnamed]), 'living'), 'address');
    assert.equal(zunoAttribute([seat(LIVING, { other: true })], [unnamed]).size, 0);
    // A stray Zuno session is not put there either, by its name or for being the only one.
    const stray = session({ Player: { address: '172.17.0.1', title: 'Living Room' } });
    assert.equal(zunoAttribute([seat(LIVING, { other: true })], [stray]).size, 0);
  });

  test('a session is one Apple TV\'s at most, and the playing one is preferred', () => {
    const paused = session({ sessionKey: '1', Player: { state: 'paused' } });
    const playing = session({ sessionKey: '2' });
    const claims = zunoAttribute([seat(LIVING), seat({ ...BEDROOM, host: LIVING.host })], [paused, playing]);
    assert.equal(claims.get('living').session.sessionKey, '2');
    assert.equal(claims.get('bedroom').session.sessionKey, '1');
  });
});

describe('what may be asked', () => {
  test('a request that is nothing, or of no known kind, gets a sentence', async () => {
    const { zuno } = rig();
    await assert.rejects(zuno.handle(null), /Unknown Zuno request/);
    await assert.rejects(zuno.handle(undefined), /Unknown Zuno request/);
    await assert.rejects(zuno.handle('play'), /Unknown Zuno request/);
    await assert.rejects(zuno.handle({ kind: 'explode', target: 'atv:living' }), /Unknown Zuno request/);
    assert.equal(seen.length, 0);
  });

  test('an id that is not a rating key is refused before anything is asked of Plex', async () => {
    const { zuno, calls } = rig();
    for (const id of ['../../status/sessions', '100/../../identity', '100?x=1', '', ' 100', 100, null, undefined, ['100']]) {
      await assert.rejects(zuno.handle({ kind: 'show', id, target: 'atv:living' }), /Not a Plex item/);
      await assert.rejects(zuno.handle({ kind: 'play', id, target: 'atv:living', resume: true }), /Not a Plex item/);
    }
    assert.equal(seen.length, 0, 'nothing reached the Plex server');
    assert.equal(calls.length, 0, 'and nothing reached the Apple TV');
  });

  test('only a configured Apple TV can be named', async () => {
    const { zuno, calls } = rig();
    await assert.rejects(zuno.handle({ kind: 'open' }), /Choose an Apple TV/);
    await assert.rejects(zuno.handle({ kind: 'open', target: 'living' }), /Choose an Apple TV/);
    await assert.rejects(zuno.handle({ kind: 'open', target: { id: 'atv:living' } }), /Choose an Apple TV/);
    await assert.rejects(zuno.handle({ kind: 'open', target: 'atv:kitchen' }), /That Apple TV is not configured/);
    await assert.rejects(zuno.handle({ kind: 'search', query: 'x', target: 'atv:kitchen' }), /That Apple TV is not configured/);
    await assert.rejects(zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:kitchen' }), /That Apple TV is not configured/);
    assert.equal(calls.length, 0);
  });

  test('a command, a link kind or a try that does not exist is refused', async () => {
    const { zuno, calls } = rig();
    await assert.rejects(zuno.handle({ kind: 'control', target: 'atv:living', op: 'volume', value: 5 }), /Unknown Zuno command/);
    await assert.rejects(zuno.handle({ kind: 'control', target: 'atv:living', op: 'launch' }), /Unknown Zuno command/);
    await assert.rejects(zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true, via: 'url' }), /Unknown way of starting something in Zuno/);
    await assert.rejects(zuno.handle({ kind: 'show', id: '100', target: 'atv:living', via: 'ratingKey' }), /Unknown kind of Zuno link/);
    await assert.rejects(zuno.handle({ kind: 'try', target: 'atv:living', what: 'stop' }), /seek or a skip/);
    assert.equal(calls.length, 0);
    assert.equal(seen.length, 0);
  });
});

describe('playing something', () => {
  test('a film is sent as its own link, to Zuno, and the page is told', async () => {
    const { zuno, calls, world, lines } = rig();
    const result = await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(result, { kind: 'sent', target: 'atv:living', link: 'zuno://play?ratingKey=100', confirmed: true });
    assert.deepEqual(calls, [['openUrl', 'living', 'zuno://play?ratingKey=100', { id: ZUNO, name: 'Zuno' }]]);
    assert.deepEqual(lines('link'), ['Sent zuno://play?ratingKey=100']);
    assert.equal(world.changed, 1, 'the Plex page is told something started');
  });

  test('a show plays the episode Plex would carry on with', async () => {
    const { zuno, links } = rig();
    const result = await zuno.handle({ kind: 'play', id: '200', target: 'atv:living', resume: true });
    assert.equal(result.link, 'zuno://play?ratingKey=212');
    assert.deepEqual(links(), ['zuno://play?ratingKey=212']);
    assert.equal(asked('/library/metadata/200')[0].query.includeOnDeck, '1');
    assert.equal(asked('/playQueues').length, 0, 'no queue is made when the show says where it is');
  });

  test('a season with nothing to carry on with plays what a play queue of it starts with', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'play', id: '210', target: 'atv:living', resume: true });
    assert.deepEqual(links(), ['zuno://play?ratingKey=212']);
    const [queue] = asked('/playQueues', 'POST');
    assert.ok(queue.query.uri.startsWith(`server://${MACHINE}/`), queue.query.uri);
    assert.ok(queue.query.uri.endsWith('/library/metadata/210'));
  });

  test('a show nobody has started plays what a play queue of it starts with', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'play', id: '201', target: 'atv:living', resume: true });
    assert.deepEqual(links(), ['zuno://play?ratingKey=211']);
    assert.ok(asked('/playQueues', 'POST')[0].query.uri.endsWith('/library/metadata/201'));
  });

  test('what a show is on to may be a list, and only a rating key in it is believed', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'play', id: '202', target: 'atv:living', resume: true });
    assert.deepEqual(links(), ['zuno://play?ratingKey=211']);
    assert.equal(asked('/playQueues').length, 0);
    assert.ok(!seen.some((request) => request.path.includes('..')));
  });

  test('a season Plex makes no queue of is a sentence, and nothing is sent', async () => {
    const { zuno, calls } = rig();
    await assert.rejects(
      zuno.handle({ kind: 'play', id: '220', target: 'atv:living', resume: true }),
      /Plex did not create a play queue for that/,
    );
    assert.equal(calls.length, 0);
  });

  test('an Apple TV that is asleep is woken before the link is opened', async () => {
    const { zuno, calls, set } = rig();
    set('living', { power: 'off' });
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(calls.map((call) => call.slice(0, 3)), [
      ['command', 'living', 'power_on'],
      ['openUrl', 'living', 'zuno://play?ratingKey=100'],
    ]);
  });

  test('it still goes when the Apple TV will not say it woke', async () => {
    const { zuno, links, set, world } = rig();
    set('living', { power: 'off' });
    world.command = 'The Apple TV did not answer';
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(links(), ['zuno://play?ratingKey=100']);
  });

  test('nor does a bridge that throws when asked to wake it stop the link', async () => {
    const { zuno, links, set, world } = rig();
    set('living', { power: 'off' });
    world.command = () => { throw new Error('The Apple TV bridge is not running'); };
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(links(), ['zuno://play?ratingKey=100']);
  });

  test('asked for by server and item, the link names the server Plex says it is', async () => {
    const { zuno } = rig();
    const result = await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true, via: 'item' });
    assert.equal(result.link, `zuno://item?serverID=${MACHINE}&nativeID=100&play=1`);
  });

  test('an album is not something Zuno can be sent', async () => {
    const { zuno, calls, lines } = rig();
    await assert.rejects(
      zuno.handle({ kind: 'play', id: '300', target: 'atv:living', resume: true }),
      /Zuno can be sent a film or an episode, not that/,
    );
    await assert.rejects(zuno.handle({ kind: 'play', id: '999', target: 'atv:living', resume: true }), /no longer in Plex/);
    assert.equal(calls.length, 0);
    assert.deepEqual(lines('link'), []);
  });

  test('the tracks chosen are chosen on the server first, on the copy that has them', async () => {
    const { zuno, links, world } = rig();
    let chosenByThen = null;
    world.openUrl = () => {
      chosenByThen = seen.filter((request) => request.method === 'PUT').length;
      return { error: null, unsure: false };
    };
    await zuno.handle({ kind: 'play', id: '102', target: 'atv:living', resume: true, audio: '512', subtitles: '0' });
    const puts = seen.filter((request) => request.method === 'PUT').map((request) => [request.path, request.query]);
    assert.deepEqual(puts, [
      // The second copy lists that audio; "no subtitles" is no copy's, and goes to the first.
      ['/library/parts/9102', { audioStreamID: '512', allParts: '1' }],
      ['/library/parts/9101', { subtitleStreamID: '0', allParts: '1' }],
    ]);
    // Chosen before the link goes, so that Zuno finds the choice made.
    assert.equal(chosenByThen, 2);
    assert.deepEqual(links(), ['zuno://play?ratingKey=102']);
  });

  test('a track that is not one of the title\'s is not sent to the server', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true, audio: '511', subtitles: '9/../x' });
    assert.equal(seen.filter((request) => request.method === 'PUT').length, 0);
    assert.deepEqual(links(), ['zuno://play?ratingKey=100']);
  });

  test('an Apple TV that never said whether it took the link is still told of, and still followed', async () => {
    const { zuno, world, lines, set } = rig();
    world.openUrl = { error: 'The Apple TV did not answer in time', unsure: true };
    const result = await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(result, { kind: 'sent', target: 'atv:living', link: 'zuno://play?ratingKey=100', confirmed: false });
    assert.deepEqual(lines('link'), ['Sent zuno://play?ratingKey=100 — the Apple TV did not confirm it']);
    assert.equal(world.changed, 1);
    set('living', inZuno());
    assert.match(lines('seen')[0], /^Seen on the Apple TV: Zuno is the app playing, \d+ s after the link$/);
  });

  test('a link the Apple TV refuses is a sentence, written down, and not followed', async () => {
    const { zuno, world, lines } = rig({ pace: { follow: 60 } });
    world.openUrl = { error: 'Zuno is not installed on Living Room', unsure: false };
    await assert.rejects(
      zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }),
      /Zuno is not installed on Living Room/,
    );
    assert.deepEqual(lines('problem'), ['Zuno is not installed on Living Room']);
    assert.deepEqual(lines('link'), []);
    assert.equal(world.changed, 0);
    await pause(120);
    assert.deepEqual(lines('problem'), ['Zuno is not installed on Living Room'], 'nothing is watched for afterwards');
  });

  test('a bridge that throws is a refusal like any other', async () => {
    const { zuno, world, lines } = rig();
    world.openUrl = () => { throw new Error('The Apple TV bridge is not running'); };
    await assert.rejects(zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }), /bridge is not running/);
    assert.deepEqual(lines('problem'), ['The Apple TV bridge is not running']);
  });
});

describe('opening a page, a search, a screening', () => {
  test('a film or a show is shown by its TMDB id when Plex has one', async () => {
    const { zuno, links } = rig();
    const film = await zuno.handle({ kind: 'show', id: '100', target: 'atv:living' });
    assert.deepEqual(film, { kind: 'sent', target: 'atv:living', link: 'zuno://movie/949', confirmed: true });
    await zuno.handle({ kind: 'show', id: '200', target: 'atv:living' });
    assert.deepEqual(links(), ['zuno://movie/949', 'zuno://show/1438']);
    assert.equal(asked('/library/metadata/100')[0].query.includeGuids, '1');
  });

  test('without one, or when asked, it is shown by server and item — and not played', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'show', id: '400', target: 'atv:living' });
    await zuno.handle({ kind: 'show', id: '100', target: 'atv:living', via: 'item' });
    // An episode has no page by TMDB id unless its show's is asked for.
    await zuno.handle({ kind: 'show', id: '211', target: 'atv:living' });
    assert.deepEqual(links(), [
      `zuno://item?serverID=${MACHINE}&nativeID=400&play=0`,
      `zuno://item?serverID=${MACHINE}&nativeID=100&play=0`,
      `zuno://item?serverID=${MACHINE}&nativeID=211&play=0`,
    ]);
  });

  test('an episode or a season asked for by TMDB id is its show', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'show', id: '211', target: 'atv:living', via: 'tmdb' });
    await zuno.handle({ kind: 'show', id: '210', target: 'atv:living', via: 'tmdb' });
    assert.deepEqual(links(), ['zuno://show/1438', 'zuno://show/1438']);
    await assert.rejects(
      zuno.handle({ kind: 'show', id: '400', target: 'atv:living', via: 'tmdb' }),
      /Plex has no TMDB id for that, so Zuno cannot be shown it that way/,
    );
    assert.equal(links().length, 2);
  });

  test('something that is not in the library is opened by its TMDB id alone', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'tmdb', id: 603, media: 'movie', target: 'atv:living' });
    await zuno.handle({ kind: 'tmdb', id: 1396, media: 'tv', target: 'atv:living' });
    assert.deepEqual(links(), ['zuno://movie/603', 'zuno://show/1396']);
    await assert.rejects(zuno.handle({ kind: 'tmdb', id: '603/../x', media: 'movie', target: 'atv:living' }), /Not a TMDB id/);
    await assert.rejects(zuno.handle({ kind: 'tmdb', id: 603, media: 'person', target: 'atv:living' }), /Not a film or a show/);
    assert.equal(seen.length, 0, 'Plex is not asked about something that is not in it');
  });

  test('a search goes as a link, and what was typed is not written to the list', async () => {
    const { zuno, links } = rig();
    const result = await zuno.handle({ kind: 'search', query: ' the wire ', target: 'atv:living' });
    assert.equal(result.link, 'zuno://search?q=the%20wire');
    assert.deepEqual(links(), ['zuno://search?q=the%20wire']);
    assert.deepEqual(zuno.live.activity.map((line) => [line.kind, line.target, line.text]), [['link', 'atv:living', 'Sent a search']]);
    await assert.rejects(zuno.handle({ kind: 'search', query: '   ', target: 'atv:living' }), /Nothing to search for/);
    await assert.rejects(zuno.handle({ kind: 'search', query: { q: 'x' }, target: 'atv:living' }), /Nothing to search for/);
    assert.ok(!logged.some((line) => /wire/.test(line)), 'nor to the log');
  });

  test('a screening is joined by its code', async () => {
    const { zuno, links } = rig();
    await zuno.handle({ kind: 'screening', code: 'k4m7px', target: 'atv:living' });
    assert.deepEqual(links(), ['zuno://screening?code=K4M7PX']);
    await assert.rejects(zuno.handle({ kind: 'screening', code: 'K4M7PX&x=1', target: 'atv:living' }), /not a screening code/);
  });

  test('Zuno is opened on an Apple TV that is woken first', async () => {
    const { zuno, calls, set, world, lines } = rig();
    set('living', { power: 'off' });
    assert.deepEqual(await zuno.handle({ kind: 'open', target: 'atv:living' }), { kind: 'ok' });
    assert.deepEqual(calls, [['command', 'living', 'power_on'], ['openApp', 'living', ZUNO]]);
    assert.deepEqual(lines('key'), ['Opened Zuno']);
    world.openApp = 'Zuno is not installed on Living Room';
    await assert.rejects(zuno.handle({ kind: 'open', target: 'atv:living' }), /Zuno is not installed/);
  });
});

describe('what is playing', () => {
  test('every configured Apple TV is listed, playing or not', async () => {
    const { zuno, set } = rig({ tvs: [LIVING, BEDROOM] });
    set('bedroom', { reachable: false });
    const live = await zuno.refresh();
    assert.deepEqual(live.players, [
      { id: 'atv:living', name: 'Living Room', appleTv: 'living', ready: true, open: false, playing: null, starting: null, sleep: null, heardAt: null },
      { id: 'atv:bedroom', name: 'Bedroom', appleTv: 'bedroom', ready: false, open: false, playing: null, starting: null, sleep: null, heardAt: null },
    ]);
    assert.equal(live.webhook, 'address');
  });

  test('from the Plex server alone: the title, its tracks and markers, and the place the session last reported', async () => {
    const { zuno, playing } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target', viewOffset: 70_000 })];
    await zuno.refresh();
    const now = playing();
    assert.equal(now.known, true);
    assert.deepEqual(now.sources, ['plex']);
    assert.equal(now.item.id, '211');
    assert.equal(now.item.title, 'The Target');
    assert.equal(now.state, 'playing');
    assert.equal(Math.round(now.position), 70);
    assert.equal(now.duration, 3_600);
    assert.deepEqual(now.markers, [{ kind: 'intro', from: 60, to: 120 }]);
    assert.deepEqual(now.subtitles.map((stream) => stream.id), ['0', '621']);
    assert.equal(now.delivery, 'Direct Play');
    assert.equal(now.volume, null);
    assert.deepEqual([now.credits, now.profile, now.dynamicRange], [false, null, null]);
    // A player that does not say what it takes is taken to do what players do.
    assert.deepEqual(now.can, ['play', 'pause', 'stop', 'back', 'forward', 'subtitles']);
    assert.equal(asked('/library/metadata/211')[0].query.includeMarkers, '1');
  });

  test('the episode after it is found once, and offered as next', async () => {
    const { zuno, playing } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    await zuno.refresh();
    await until('the next episode is known', () => playing()?.next);
    assert.equal(playing().next.id, '212');
    assert.equal(playing().next.title, 'S1 E2 · The Detail');
    assert.ok(playing().can.includes('next'));
    await zuno.refresh();
    await zuno.refresh();
    assert.equal(asked('/playQueues').length, 1);
    assert.equal(asked('/library/metadata/211').length, 1, 'and the title is described once while it plays');
  });

  test('from the Apple TV alone: a title and a place, and nothing only the server would know', async () => {
    const { zuno, set, playing, player } = rig();
    set('living', inZuno({
      title: 'Pilot', series: 'Lost', season: 1, episode: 1, elapsed: 250, duration: 2_500,
      artwork: '/api/apple-tv-artwork?id=living&v=3',
    }));
    await zuno.refresh();
    const now = playing();
    assert.equal(player().open, true);
    assert.equal(now.known, false);
    assert.deepEqual(now.sources, ['appletv']);
    assert.deepEqual(now.item, {
      id: '', kind: 'episode', title: 'Pilot', subtitle: 'Lost · S1 E1', art: '/api/apple-tv-artwork?id=living&v=3',
      backdrop: null, summary: null, browsable: false, playable: false, duration: null, resume: null,
    });
    assert.equal(now.state, 'playing');
    assert.equal(now.position, 250);
    assert.equal(now.duration, 2_500);
    assert.deepEqual([now.markers, now.chapters, now.audio, now.subtitles, now.next, now.previews, now.delivery],
      [[], [], [], [], null, null, null]);
    assert.deepEqual(now.can, ['play', 'pause', 'stop', 'seek', 'back', 'forward', 'previous']);
  });

  test('an Apple TV that cannot name the bundle is believed by the app\'s name', async () => {
    const { zuno, states, set, player } = rig();
    const { appId: _appId, can: _can, ...older } = states.get('living');
    states.set('living', older);
    set('living', { app: 'Zuno', playback: 'paused', title: 'Heat', elapsed: 12 });
    assert.equal(player().open, true);
    assert.equal(player().playing.state, 'paused');
    set('living', { app: 'Netflix' });
    assert.equal(player().open, false);
    assert.equal(player().playing, null);
    await zuno.refresh();
    assert.equal(player().playing, null);
  });

  test('from the webhook alone: what Zuno said it started, until it says it finished', async () => {
    const { zuno, playing, player, lines } = rig();
    assert.equal(zuno.heard({
      event: 'playing', title: 'Pilot', show: 'Lost', season: 1, episode: 1, type: 'episode', position: 30, duration: 2_500,
      device: 'Living Room Apple TV', profile: 'Alex', dynamic_range: 'Dolby Vision',
    }, { address: LIVING.host, hint: null }), true);
    const now = playing();
    assert.equal(now.known, false);
    assert.deepEqual(now.sources, ['webhook']);
    assert.deepEqual([now.item.id, now.item.kind, now.item.title, now.item.subtitle, now.item.art], ['', 'episode', 'Pilot', 'Lost · S1 E1', null]);
    assert.deepEqual([now.state, now.position, now.duration], ['playing', 30, 2_500]);
    assert.deepEqual([now.profile, now.dynamicRange, now.credits], ['Alex', 'Dolby Vision', false]);
    assert.deepEqual(now.can, ['play', 'pause', 'stop', 'back', 'forward']);
    assert.equal(typeof player().heardAt, 'number');

    zuno.heard({ event: 'credits', title: 'Pilot', position: 2_400, duration: 2_500 }, { address: LIVING.host, hint: null });
    assert.deepEqual([playing().credits, playing().state, playing().position], [true, 'playing', 2_400]);
    zuno.heard({ title: 'Pilot', position: 2_410 }, { address: LIVING.host, hint: 'paused' });
    assert.deepEqual([playing().credits, playing().state, playing().position], [false, 'paused', 2_410]);

    zuno.heard({ event: 'finished', title: 'Pilot' }, { address: LIVING.host, hint: null });
    assert.equal(playing(), null);
    assert.deepEqual(lines('heard'), [
      'Zuno says "Pilot" has finished',
      'Zuno says "Pilot" is paused',
      'Zuno says the credits of "Pilot" have begun',
      'Zuno says "Pilot" is playing',
    ]);
  });

  test('a test call changes nothing but when Zuno was last heard', async () => {
    const { zuno, playing, player, lines, world } = rig();
    assert.equal(zuno.heard({}, { address: LIVING.host, hint: null }), true);
    assert.equal(playing(), null);
    assert.equal(typeof player().heardAt, 'number');
    assert.deepEqual(lines('heard'), ['Zuno sent a test call']);
    assert.equal(world.changed, 0);
  });

  test('a webhook\'s word does not outlast an Apple TV that has gone to sleep', async () => {
    const { zuno, playing, set } = rig();
    zuno.heard({ event: 'playing', title: 'Pilot' }, { address: LIVING.host, hint: null });
    assert.equal(playing().item.title, 'Pilot');
    set('living', { power: 'off' });
    assert.equal(playing(), null);
    set('living', { power: 'on' });
    assert.equal(playing(), null, 'and does not come back when it wakes');
  });

  test('nor one that names another app as the one playing', async () => {
    const { zuno, playing, set } = rig();
    zuno.heard({ event: 'playing', title: 'Pilot' }, { address: LIVING.host, hint: null });
    // Still naming what it named before the call: that is not news of anything.
    set('living', { app: 'Music', appId: 'com.apple.TVMusic' });
    assert.equal(playing().item.title, 'Pilot');
    await pause(5);
    set('living', { playback: 'playing', title: 'So What', elapsed: 3, elapsedAt: Date.now() });
    assert.equal(playing(), null, 'something else has started playing there since Zuno last spoke');
  });

  test('it stands ten minutes past the end of what it named, and twelve hours when it named no end', () => {
    const from = { address: LIVING.host, hint: null };
    const minutes = (n) => n * 60_000;
    const timed = rig();
    const open = rig();
    timed.zuno.heard({ event: 'playing', title: 'Pilot', position: 1_000, duration: 2_500 }, from);
    open.zuno.heard({ event: 'paused', title: 'A Stream' }, from);
    const began = Date.now();
    // Only the clock is moved: nothing here waits for anything.
    mock.timers.enable({ apis: ['Date'], now: began + minutes(25 + 9) });
    try {
      timed.set('living', {});
      assert.equal(timed.playing().item.title, 'Pilot', 'twenty-five minutes were left, and nine more have gone');
      mock.timers.setTime(began + minutes(25 + 11));
      timed.set('living', {});
      assert.equal(timed.playing(), null);

      mock.timers.setTime(began + minutes(11 * 60 + 59));
      open.set('living', {});
      assert.equal(open.playing().item.title, 'A Stream');
      mock.timers.setTime(began + minutes(12 * 60 + 1));
      open.set('living', {});
      assert.equal(open.playing(), null);
    } finally {
      mock.timers.reset();
    }
  });

  test('all three together: the server names it, the Apple TV places it, the webhook adds what only Zuno knows', async () => {
    const { zuno, playing, set } = rig();
    sessions = [session({ viewOffset: 100_000, Player: { state: 'paused' } })];
    await zuno.refresh();
    set('living', inZuno({ elapsed: 300 }));
    await pause(5);
    zuno.heard({ event: 'paused', title: 'Heat', position: 200, profile: 'Alex' }, { address: LIVING.host, hint: null });
    let now = playing();
    assert.equal(now.known, true);
    assert.equal(now.item.id, '100');
    assert.deepEqual(now.sources, ['plex', 'appletv', 'webhook']);
    assert.deepEqual([now.state, now.position], ['playing', 300], 'the Apple TV is the freshest, and is believed first');
    assert.equal(now.profile, 'Alex');
    assert.deepEqual(now.can, ['play', 'pause', 'stop', 'seek', 'back', 'forward', 'previous', 'audio', 'subtitles']);

    // The Apple TV stops saying where it is: Zuno's own word is newer than the session's.
    set('living', { elapsed: null, elapsedAt: null });
    now = playing();
    assert.deepEqual([now.state, now.position], ['paused', 200]);

    // The session reports something new: that is newer than the webhook's.
    await pause(5);
    sessions = [session({ viewOffset: 450_000, Player: { state: 'playing' } })];
    await zuno.refresh();
    now = playing();
    assert.deepEqual([now.state, Math.round(now.position)], ['playing', 450]);
  });

  test('without a session, what Zuno publishes as its content is believed only if the title agrees', async () => {
    const { zuno, playing, set } = rig();
    set('living', inZuno({ contentId: '100', title: 'heat' }));
    await zuno.refresh();
    assert.equal(playing().known, true);
    assert.equal(playing().item.id, '100');
    assert.deepEqual(playing().sources, ['plex', 'appletv']);
    assert.equal(playing().delivery, null, 'nothing is known of how it is being delivered');
    assert.equal(playing().audio.length, 2);

    // The same number for a different title is the app's own business.
    set('living', { contentId: '101', title: 'Heat' });
    await zuno.refresh();
    assert.equal(playing().known, false);
    assert.equal(playing().item.id, '');
    assert.equal(playing().item.title, 'Heat');
    assert.deepEqual(playing().sources, ['appletv']);

    // And something that is not a rating key is never asked about at all.
    const before = seen.length;
    set('living', { contentId: '../../status/sessions', title: 'Heat' });
    await zuno.refresh();
    assert.deepEqual(seen.slice(before).map((request) => request.path), ['/status/sessions']);
  });

  test('a session that does not name a title to Plex\'s satisfaction still shows, as what it calls itself', async () => {
    const { zuno, playing } = rig();
    sessions = [session({ ratingKey: '/library/../x', title: 'A Stream' })];
    await zuno.refresh();
    assert.equal(playing().known, false);
    assert.equal(playing().item.title, 'A Stream');
    assert.ok(!seen.some((request) => request.path.includes('..')));
  });

  test('a look the server does not answer keeps a known title known, for a while', async () => {
    // Long enough that a slow answer or two is still well inside it.
    const { zuno, playing, set } = rig({ pace: { stale: 600 } });
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    assert.equal(playing().known, true);
    sessionsDown = true;
    await zuno.refresh();
    assert.equal(playing().known, true, 'one missed poll is not "no sessions"');
    assert.equal(playing().item.id, '100');
    await pause(700);
    await zuno.refresh();
    assert.equal(playing().known, false, 'but an old list is not believed for ever');
    assert.equal(playing().item.title, 'Heat', 'and the Apple TV still says something is on');
  });

  test('a title the server is still describing is not shown as one it has not named', async () => {
    const { zuno, lives, set, playing } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    set('living', inZuno({ title: 'The Target', elapsed: 3_590, duration: 3_600 }));
    await zuno.refresh();
    assert.equal(playing().item.id, '211');
    const from = lives.length;

    // The next episode begins. The server lists it at once and takes its time describing it,
    // and the Apple TV reports in the middle of that.
    sessions = [session({ ratingKey: '212', title: 'The Detail', sessionKey: '8', viewOffset: 0 })];
    describeDelay = 80;
    const look = zuno.refresh();
    await until('the server is asked to describe it', () => asked('/library/metadata/212').length > 0);
    set('living', { title: 'The Detail', elapsed: 1, elapsedAt: Date.now(), duration: 3_500 });
    await look;

    assert.equal(playing().item.id, '212');
    assert.ok(lives.length > from, 'the Apple TV\'s report was shown');
    for (const live of lives.slice(from)) assert.equal(live.players[0].playing.known, true);
  });

  test('and where the server said it was is counted from when it said so, not from when it was described', async () => {
    const { zuno, playing } = rig();
    sessions = [session({ viewOffset: 600_000 })];
    describeDelay = 400;
    const from = Date.now();
    await zuno.refresh();
    assert.equal(playing().position, 600);
    assert.ok(playing().positionAt - from < 300, `counted from ${playing().positionAt - from} ms after the server was asked`);
  });

  test('Zuno is the app with Zuno\'s bundle id, and only by its name where the bridge gives no id', () => {
    const { set, player } = rig();
    set('living', { app: 'Zuno Remote', appId: 'com.example.remote', playback: 'playing', title: 'Heat' });
    assert.equal(player().open, false);
    assert.equal(player().playing, null);
    set('living', { app: 'Zuno', appId: undefined });
    assert.equal(player().open, true);
    assert.equal(player().playing.item.title, 'Heat');
  });

  test('a session that is not this Apple TV\'s Zuno is not shown on it', async () => {
    const { zuno, playing, set } = rig();
    sessions = [session({ Player: { product: 'Plex for Apple TV' } })];
    set('living', { app: 'Plex', appId: 'com.plexapp.plex', playback: 'playing', title: 'Heat', elapsed: 5 });
    await zuno.refresh();
    assert.equal(playing(), null);
    sessions = [session({ Player: { product: 'Infuse' } })];
    set('living', { app: 'Infuse', appId: 'com.firecore.infuse' });
    await zuno.refresh();
    assert.equal(playing(), null);
    sessions = [session({ Player: { product: 'Zuno', address: '10.9.9.9', title: "Sam's iPhone" } }), session({ sessionKey: '9', Player: { address: '10.9.9.8', title: 'Den' } })];
    set('living', { app: null, appId: null, playback: 'idle' });
    await zuno.refresh();
    assert.equal(playing(), null, 'two strays are not guessed between');
  });

  test('what can be done is what Zuno says it takes, and stopping always', async () => {
    const { playing, set, states, zuno } = rig();
    set('living', inZuno({ can: ['play'] }));
    assert.deepEqual(playing().can, ['play', 'pause', 'stop']);
    set('living', { can: ['pause', 'skip_forward', 'skip_backward', 'next', 'previous'] });
    assert.deepEqual(playing().can, ['play', 'pause', 'stop', 'back', 'forward', 'next', 'previous']);
    set('living', { can: [] });
    assert.deepEqual(playing().can, ['stop'], 'an app that registers for nothing can still be left');
    // An Apple TV whose now-playing cannot be read: what players usually take.
    const { can: _can, ...unread } = states.get('living');
    states.set('living', unread);
    set('living', {});
    assert.deepEqual(playing().can, ['play', 'pause', 'stop', 'back', 'forward']);
    set('living', { paired: false });
    assert.deepEqual(playing().can, [], 'and nothing at all through an Apple TV that is not paired');
    await zuno.refresh();
  });

  test('a picture that has only moved with the clock is not sent again', async () => {
    const { zuno, lives, set } = rig();
    sessions = [session()];
    set('living', inZuno({ elapsed: 100, elapsedAt: Date.now() }));
    await zuno.refresh();
    const count = lives.length;
    await pause(30);
    set('living', { elapsed: 100.03, elapsedAt: Date.now() });
    await zuno.refresh();
    assert.equal(lives.length, count);
    set('living', { elapsed: 400, elapsedAt: Date.now() });
    assert.equal(lives.length, count + 1, 'a jump is');
  });

  test('a configured Apple TV that is taken away takes its seat with it', async () => {
    const tvs = [LIVING, BEDROOM];
    const { zuno } = rig({ tvs });
    assert.deepEqual(zuno.live.players.map((player) => player.id), ['atv:living', 'atv:bedroom']);
    tvs.pop();
    await zuno.refresh();
    assert.deepEqual(zuno.live.players.map((player) => player.id), ['atv:living']);
    await assert.rejects(zuno.handle({ kind: 'open', target: 'atv:bedroom' }), /not configured/);
  });
});

describe('the loop', () => {
  test('with nobody watching and nothing awaited, nothing is asked of anything', async () => {
    const { zuno, world, calls, set } = rig();
    world.watching = false;
    zuno.start();
    zuno.poke();
    set('living', inZuno());
    await pause(200);
    assert.equal(seen.length, 0);
    assert.equal(calls.length, 0);
    // What the Apple TV pushes is still shown: it cost nothing to hear.
    assert.equal(zuno.live.players[0].playing.item.title, 'Heat');
    world.watching = true;
    await until('the server is asked once somebody is there', () => asked('/status/sessions').length > 0);
  });

  test('a link keeps it looking until what came of it is known, watched or not', async () => {
    const { zuno, world, lines } = rig({ pace: { follow: 200 } });
    world.watching = false;
    zuno.start();
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    const before = asked('/status/sessions').length;
    await until('it looks for a session', () => asked('/status/sessions').length > before);
    await until('it gives up', () => lines('problem').length > 0);
    await pause(100);
    const settled = asked('/status/sessions').length;
    await pause(200);
    assert.equal(asked('/status/sessions').length, settled, 'and is quiet again afterwards');
  });

  test('stopped, it asks nothing more and fires nothing', async () => {
    const { zuno, lines, calls } = rig({ pace: { follow: 60, pending: 80 } });
    zuno.start();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    zuno.stop();
    // What it had already asked for when it was stopped is let arrive first: that is not something asked since.
    await pause(300);
    const requests = seen.length;
    const made = calls.length;
    await pause(300);
    assert.equal(seen.length, requests);
    assert.equal(calls.length, made);
    assert.deepEqual(lines('problem'), [], 'the timers of a link being followed went with it');
  });

  test('stopped while the server is answering, it asks nothing of what comes back and says nothing', async () => {
    const { zuno, lives } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    sessionsDelay = 40;
    const look = zuno.refresh();
    await until('the server is asked', () => asked('/status/sessions').length === 1);
    const said = lives.length;
    zuno.stop();
    await look;
    await pause(60);
    assert.deepEqual(seen.map((request) => request.path), ['/status/sessions'], 'the title it named was not asked about');
    assert.equal(lives.length, said);
  });

  test('however many ask at once, the server is looked at one look at a time', async () => {
    const { zuno } = rig();
    sessionsDelay = 30;
    await Promise.all([zuno.refresh(), zuno.refresh(), zuno.refresh(), zuno.refresh()]);
    assert.equal(listingPeak, 1);
    assert.equal(asked('/status/sessions').length, 2, 'one under way, and one more for everybody who asked during it');
  });

  test('an Apple TV taken out of the configuration while a link is on its way is not followed', async () => {
    const tvs = [LIVING, BEDROOM];
    const { zuno, world, lines } = rig({ tvs, pace: { follow: 60, pending: 90 } });
    world.openUrl = async () => {
      tvs.pop();
      await zuno.refresh();
      return { error: null, unsure: false };
    };
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:bedroom', resume: false });
    await pause(200);
    assert.deepEqual(lines('problem'), [], 'there is nothing there to have seen anything of');
    assert.deepEqual(zuno.live.players.map((player) => player.id), ['atv:living']);
  });

  test('a title the server will not describe is not asked about again at every look', async () => {
    const { zuno, set, playing } = rig();
    sessions = [session({ ratingKey: '999', title: 'Gone' })];
    set('living', inZuno({ title: 'Gone' }));
    await zuno.refresh();
    await zuno.refresh();
    await zuno.refresh();
    assert.equal(asked('/library/metadata/999').length, 1);
    assert.equal(playing().known, false);
  });

  test('stopped and started again, it is not still waiting on a link from before', async () => {
    const { zuno, lines } = rig({ pace: { follow: 60, pending: 90 } });
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    zuno.stop();
    zuno.start();
    await pause(200);
    assert.deepEqual(lines('problem'), []);
  });

  test('an Apple TV that changes what it is doing has the server looked at shortly after', async () => {
    const { zuno, set } = rig({ pace: { busy: 5_000, idle: 5_000 } });
    zuno.start();
    await until('the first look', () => asked('/status/sessions').length > 0);
    const looks = asked('/status/sessions').length;
    set('living', inZuno());
    await until('a look for what Zuno started', () => asked('/status/sessions').length > looks, 1_000);
  });

  test('a look asked for while the server is still answering another is made once that one is done', async () => {
    const { zuno, set } = rig({ pace: { busy: 5_000, idle: 5_000 } });
    sessionsDelay = 150;
    zuno.start();
    await until('the first look is with the server', () => asked('/status/sessions').length > 0);
    const looks = asked('/status/sessions').length;
    // Zuno starts something. The look that asks for falls due while the first is under way — and that one began too soon to have seen it.
    set('living', inZuno());
    await until('a look of its own', () => asked('/status/sessions').length > looks, 1_000);
    assert.equal(listingPeak, 1, 'one look at a time, all the same');
  });

  test('and one asked for a little later is not put off by the look under way ending first', async () => {
    const { zuno, set } = rig({ pace: { busy: 5_000, idle: 5_000, settle: 300 } });
    sessionsDelay = 60;
    zuno.start();
    await until('the first look is with the server', () => asked('/status/sessions').length > 0);
    const looks = asked('/status/sessions').length;
    // Asked for in a moment's time, by when the look under way is long over.
    set('living', inZuno());
    await until('the look that was asked for', () => asked('/status/sessions').length > looks, 1_500);
  });

  test('stopped while it waits its turn, a look that was asked for is not made', async () => {
    const { zuno, set } = rig({ pace: { busy: 5_000, idle: 5_000 } });
    sessionsDelay = 300;
    zuno.start();
    await until('the first look is with the server', () => asked('/status/sessions').length > 0);
    const looks = asked('/status/sessions').length;
    set('living', inZuno());
    // It has fallen due, and is waiting for the look under way.
    await pause(80);
    zuno.stop();
    await pause(450);
    assert.equal(asked('/status/sessions').length, looks);
  });

  test('nor is one made for nobody, when the last panel has gone by then', async () => {
    const { zuno, set, world } = rig({ pace: { busy: 5_000, idle: 5_000 } });
    sessionsDelay = 300;
    zuno.start();
    await until('the first look is with the server', () => asked('/status/sessions').length > 0);
    const looks = asked('/status/sessions').length;
    set('living', inZuno());
    world.watching = false;
    await pause(550);
    assert.equal(asked('/status/sessions').length, looks);
  });
});

describe('the remote', () => {
  /** Heat playing in Zuno in the living room, a hundred seconds in, named by the server. */
  async function watchingHeat({ state = {}, options = {} } = {}) {
    const r = rig(options);
    sessions = [session()];
    r.set('living', inZuno(state));
    await r.zuno.refresh();
    assert.equal(r.playing().known, true);
    return r;
  }
  const control = (zuno, op, value) => zuno.handle({ kind: 'control', target: 'atv:living', op, ...(value !== undefined ? { value } : {}) });

  test('with nothing playing there is nothing to control', async () => {
    const { zuno, calls } = rig();
    await assert.rejects(control(zuno, 'pause'), /Nothing is playing in Zuno on Living Room/);
    assert.equal(calls.length, 0);
  });

  test('pause and play are the Apple TV\'s own keys, and show at once', async () => {
    const { zuno, calls, playing, lines } = await watchingHeat();
    assert.deepEqual(await control(zuno, 'pause'), { kind: 'ok' });
    assert.deepEqual(calls, [['command', 'living', 'pause']]);
    assert.equal(playing().state, 'paused', 'before the Apple TV has said so itself');
    await control(zuno, 'play');
    assert.equal(playing().state, 'playing');
    await control(zuno, 'play_pause');
    assert.equal(playing().state, 'paused');
    assert.deepEqual(calls.map((call) => call[2]), ['pause', 'play', 'play_pause']);
    assert.deepEqual(lines('key'), ['Sent play/pause', 'Sent play', 'Sent pause']);
  });

  test('what a key left on show is held against a reading that has not caught up, and then given up', async () => {
    const { zuno, playing, set } = await watchingHeat({ options: { pace: { hold: 80 } } });
    await control(zuno, 'pause');
    set('living', { elapsed: 101, elapsedAt: Date.now() });
    assert.equal(playing().state, 'paused', 'the Apple TV still says playing, and is not believed yet');
    await pause(100);
    await zuno.refresh();
    assert.equal(playing().state, 'playing', 'but it is, once it has had time to say otherwise');
  });

  test('a key the Apple TV refuses is a sentence, and nothing is shown as done', async () => {
    const { zuno, world, playing, lines } = await watchingHeat();
    world.command = 'The Apple TV is not answering';
    await assert.rejects(control(zuno, 'pause'), /The Apple TV is not answering/);
    assert.equal(playing().state, 'playing');
    assert.deepEqual(lines('problem'), ['The Apple TV is not answering']);
  });

  test('going again, it is counted from when the Apple TV took the key, not from when it was asked', async () => {
    const { zuno, world, playing } = await watchingHeat({ state: { playback: 'paused' }, options: { pace: { hold: 5_000 } } });
    world.command = async () => {
      await pause(120);
      return null;
    };
    const from = Date.now();
    await control(zuno, 'play');
    assert.equal(playing().state, 'playing');
    assert.equal(playing().position, 100);
    assert.ok(playing().positionAt - from >= 100, `counted from ${playing().positionAt - from} ms after it was asked`);
  });

  test('Zuno saying it has finished ends what a key left on show, too', async () => {
    const { zuno, playing } = await watchingHeat({ options: { pace: { hold: 5_000 } } });
    await control(zuno, 'pause');
    assert.equal(playing().state, 'paused');
    zuno.heard({ event: 'finished', title: 'Heat' }, { address: LIVING.host, hint: null });
    assert.equal(playing(), null);
  });

  test('a bridge that throws is a key that was refused', async () => {
    const { zuno, world, playing, lines } = await watchingHeat();
    world.command = () => { throw new Error('The Apple TV bridge is not running'); };
    await assert.rejects(control(zuno, 'pause'), /bridge is not running/);
    world.seek = () => { throw new Error('The Apple TV bridge is not running'); };
    await assert.rejects(control(zuno, 'seek', 500), /bridge is not running/);
    assert.equal(playing().state, 'playing');
    assert.deepEqual(lines('problem'), ['The Apple TV bridge is not running', 'The Apple TV bridge is not running']);
  });

  test('a position is a seek when Zuno offers one', async () => {
    const { zuno, sent, playing, lines } = await watchingHeat();
    await control(zuno, 'seek', 500);
    assert.deepEqual(sent('seek'), [['seek', 'living', 500]]);
    assert.equal(playing().position, 500);
    assert.deepEqual(lines('key'), ['Sent a seek to 8:20']);
    // Never beyond the end, never before the start.
    await control(zuno, 'seek', 99_999);
    assert.deepEqual(sent('seek').at(-1), ['seek', 'living', 10_199]);
    for (const bad of [-1, NaN, '500', undefined, null]) {
      await assert.rejects(control(zuno, 'seek', bad), /Not a position/);
    }
    assert.equal(sent('seek').length, 2);
  });

  test('a seek to where it already is, is not sent', async () => {
    const { zuno, sent } = await watchingHeat();
    await control(zuno, 'seek', 100.5);
    assert.deepEqual(sent('seek'), []);
  });

  test('back and forward are seeks by the usual steps when there is a seek', async () => {
    const { zuno, sent, set } = await watchingHeat({ state: { playback: 'paused' } });
    await control(zuno, 'forward');
    set('living', { elapsed: 130, elapsedAt: Date.now() });
    await control(zuno, 'back');
    assert.deepEqual(sent('seek'), [['seek', 'living', 130], ['seek', 'living', 120]]);
    assert.deepEqual(sent('skipBy'), []);
  });

  test('without one they are the Apple TV\'s skip keys, and the bar is not offered', async () => {
    const { zuno, sent, playing, lines } = await watchingHeat({ state: { can: ['play', 'pause', 'skip_forward', 'skip_backward'] } });
    assert.deepEqual(playing().can, ['play', 'pause', 'stop', 'back', 'forward', 'audio', 'subtitles']);
    await control(zuno, 'forward');
    await control(zuno, 'back');
    assert.deepEqual(sent('skipBy'), [['skipBy', 'living', 30], ['skipBy', 'living', -10]]);
    assert.deepEqual(sent('seek'), []);
    assert.match(lines('key')[0], /how far it goes is Zuno's own setting/);
    await assert.rejects(control(zuno, 'seek', 500), /Zuno on Living Room is not taking that/);
    await assert.rejects(control(zuno, 'skip'), /Zuno on Living Room is not taking that/);
    await assert.rejects(control(zuno, 'previous'), /Zuno on Living Room is not taking that/);
    assert.deepEqual(sent('seek'), []);
  });

  test('Skip Intro is a seek to the end of the marker it is inside', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 70, duration: 3_600 }));
    await r.zuno.refresh();
    await control(r.zuno, 'skip');
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 120]]);
    assert.equal(r.playing().position, 120);
    r.set('living', { elapsed: 500, elapsedAt: Date.now() });
    await pause(100);
    await r.zuno.refresh();
    await assert.rejects(control(r.zuno, 'skip'), /There is nothing to skip right now/);
    assert.equal(r.sent('seek').length, 1);
  });

  test('previous is the start of this one when there is a seek, and the key when there is not', async () => {
    const { zuno, sent, set } = await watchingHeat();
    await control(zuno, 'previous');
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]]);
    set('living', { can: ['play', 'pause', 'previous', 'next'] });
    await pause(100);
    await zuno.refresh();
    await control(zuno, 'previous');
    await control(zuno, 'next');
    assert.deepEqual(sent('command').map((call) => call[2]), ['previous', 'next']);
  });

  test('the next episode is started by its own link, so that what starts is what the key named', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_000, duration: 3_600 }));
    await r.zuno.refresh();
    await until('the next episode is known', () => r.playing()?.next);
    await control(r.zuno, 'next');
    await control(r.zuno, 'up_next');
    assert.deepEqual(r.links(), ['zuno://play?ratingKey=212', 'zuno://play?ratingKey=212']);
    assert.deepEqual(r.sent('command'), [], 'not by a key whose meaning is Zuno\'s to decide');
  });

  test('Up next needs a next episode', async () => {
    const { zuno, calls } = await watchingHeat();
    await assert.rejects(control(zuno, 'up_next'), /There is no next episode/);
    await assert.rejects(control(zuno, 'next'), /Zuno on Living Room is not taking that/);
    assert.equal(calls.length, 0);
  });

  test('stop is Menu — what a person would press — when Zuno offers the Apple TV no stop', async () => {
    const { zuno, sent, playing, lines, world } = await watchingHeat();
    await control(zuno, 'stop');
    assert.deepEqual(sent('command'), [['command', 'living', 'menu']], 'never a stop the Apple TV would accept and do nothing with');
    assert.equal(playing(), null);
    assert.match(lines('key')[0], /^Sent Menu, which is what a person would press/);
    assert.equal(world.changed, 1, 'the Plex page is told it stopped');
  });

  test('stop is the stop key when Zuno offers one, and Menu if that is refused', async () => {
    const { zuno, sent, world, lines } = await watchingHeat({ state: { can: ['play', 'pause', 'stop', 'seek'] } });
    await control(zuno, 'stop');
    assert.deepEqual(sent('command'), [['command', 'living', 'stop']]);
    assert.deepEqual(lines('key'), ['Sent stop']);

    const again = await watchingHeat({ state: { can: ['play', 'pause', 'stop', 'seek'] } });
    again.world.command = (device, op) => (op === 'stop' ? 'Not supported' : null);
    await control(again.zuno, 'stop');
    assert.deepEqual(again.sent('command').map((call) => call[2]), ['stop', 'menu']);
    assert.deepEqual(again.lines('key'), ['Sent Menu, as the stop was refused']);
    assert.equal(world.changed, 1);
  });

  test('an Apple TV that is asleep is not sent a key that would wake it', async () => {
    // The server goes on listing a session for a while after the Apple TV has gone to sleep.
    const { zuno, sent, set, playing, lines } = await watchingHeat();
    set('living', { power: 'off', app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
    assert.equal(playing().item.id, '100', 'which is all that says anything is playing');
    assert.deepEqual(await control(zuno, 'stop'), { kind: 'ok' });
    assert.deepEqual(sent('command'), []);
    assert.match(lines('key')[0], /^The Apple TV is asleep, so no key was sent/);
    assert.equal(playing(), null);
  });

  test('a stop somebody pressed is not followed up on the server', async () => {
    const { zuno } = await watchingHeat();
    await control(zuno, 'stop');
    await pause(150);
    assert.equal(asked('/status/sessions/terminate').length, 0);
  });

  test('a stream that is not one of its tracks is not chosen', async () => {
    const { zuno, calls } = await watchingHeat();
    for (const bad of ['511', '9/../x', '', undefined, { id: '601' }]) {
      await assert.rejects(control(zuno, 'subtitles', bad), /That is not one of its tracks/);
      await assert.rejects(control(zuno, 'audio', bad), /That is not one of its tracks/);
    }
    assert.equal(calls.length, 0);
    assert.equal(seen.filter((request) => request.method === 'PUT').length, 0);
  });

  test('"no subtitles" is chosen on the copy that is playing, and a track on the copy that has it', async () => {
    const r = rig();
    // The second of two copies is the one playing.
    sessions = [session({ ratingKey: '102', title: 'Thief', Media: [{ Part: [{ id: 9102, Stream: [audio(512, true), subs(612)] }] }] })];
    r.set('living', inZuno({ title: 'Thief', duration: 7_000 }));
    await r.zuno.refresh();
    await control(r.zuno, 'subtitles', '0');
    await control(r.zuno, 'subtitles', '611');
    assert.deepEqual(seen.filter((request) => request.method === 'PUT').map((request) => [request.path, request.query]), [
      ['/library/parts/9102', { subtitleStreamID: '0', allParts: '1' }],
      ['/library/parts/9101', { subtitleStreamID: '611', allParts: '1' }],
    ]);
  });

  test('a track that was chosen is what the server is then seen to say of the title', async () => {
    const { zuno, playing, set } = await watchingHeat({ options: { pace: { hold: 300 } } });
    assert.deepEqual(playing().audio.filter((stream) => stream.selected).map((stream) => stream.id), ['501']);
    await control(zuno, 'audio', '502');
    await until('its description is read again', () => asked('/library/metadata/100').length === 2);
    await pause(400);
    // What the key left on show has been let go of: this is the server's word.
    set('living', { elapsed: 101, elapsedAt: Date.now() });
    assert.deepEqual(playing().audio.filter((stream) => stream.selected).map((stream) => stream.id), ['502']);
  });

  test('a track chosen for a title that could not then be started again is said to be just that', async () => {
    const { zuno, world, lines, playing } = await watchingHeat();
    world.openUrl = { error: 'Living Room did not accept the link.', unsure: false };
    await assert.rejects(control(zuno, 'subtitles', '601'), /did not accept the link/);
    assert.equal(seen.filter((request) => request.method === 'PUT').length, 1, 'the choice was made');
    assert.deepEqual(lines('key'), ['Chose the subtitles on the Plex server, but the title was not started again']);
    assert.deepEqual(lines('problem'), ['Living Room did not accept the link.']);
    assert.equal(playing().state, 'playing', 'and nothing is shown as having happened');
  });

  test('the tracks are not offered for something Plex has not named', async () => {
    const r = rig();
    r.set('living', inZuno());
    await r.zuno.refresh();
    assert.equal(r.playing().known, false);
    await assert.rejects(control(r.zuno, 'subtitles', '601'), /Zuno on Living Room is not taking that/);
  });
});

describe('a seek owed to what is about to start', () => {
  test('from the beginning is a seek to the start, sent once the film is playing, and once only', async () => {
    const { zuno, set, sent, lines } = rig();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    assert.deepEqual(sent('seek'), [], 'nothing is sought before anything has started');
    set('living', inZuno({ title: 'Ronin', playback: 'loading', elapsed: null, can: [] }));
    assert.deepEqual(sent('seek'), [], 'nor before Zuno offers a seek');
    set('living', { playback: 'playing', elapsed: 600, elapsedAt: Date.now(), can: ['play', 'pause', 'seek'] });
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]]);
    set('living', { elapsed: 601, elapsedAt: Date.now() });
    set('living', { playback: 'paused' });
    sessions = [session({ ratingKey: '101', title: 'Ronin', sessionKey: '8' })];
    await zuno.refresh();
    zuno.heard({ event: 'playing', title: 'Ronin' }, { address: LIVING.host, hint: null });
    await pause(50);
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]], 'whatever is seen afterwards');
    assert.ok(lines('key').some((line) => /^Sent the seek that was owed to what has just started: to 0:00$/.test(line)));
  });

  test('a film with nowhere to go back from is owed nothing', async () => {
    const { zuno, set, sent, lines } = rig({ pace: { pending: 80, follow: 60 } });
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: false });
    set('living', inZuno({ elapsed: 4 }));
    await pause(150);
    assert.deepEqual(sent('seek'), []);
    assert.deepEqual(lines('problem'), []);
  });

  test('and neither is one that is resumed', async () => {
    const { zuno, set, sent } = rig();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: true });
    set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    await pause(30);
    assert.deepEqual(sent('seek'), []);
  });

  test('already at the start, the seek is not sent at all', async () => {
    const { zuno, set, sent, lines } = rig({ pace: { pending: 80, follow: 60 } });
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    set('living', inZuno({ title: 'Ronin', elapsed: 0.4 }));
    await pause(150);
    assert.deepEqual(sent('seek'), []);
    assert.deepEqual(lines('problem'), [], 'and that is not a failure');
  });

  test('an Apple TV that says it is playing before it says where is not taken to be at the start', async () => {
    const { zuno, set, sent, playing } = rig();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    // Zuno starts it where the server had it, ten minutes in. The Apple TV says so, and that a seek is taken, a moment before it says where.
    set('living', inZuno({ title: 'Ronin', elapsed: null, elapsedAt: null }));
    assert.equal(playing().position, 0, 'the place on show is nobody\'s reading: it is counted from nothing');
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]], 'which is not the film having been seen at its start');
    set('living', { elapsed: 600, elapsedAt: Date.now() });
    set('living', { elapsed: 601, elapsedAt: Date.now() });
    await pause(30);
    assert.equal(sent('seek').length, 1, 'once, all the same');
  });

  test('nor is where the server had the copy before taken for where the new one is', async () => {
    const { zuno, set, sent, playing, lines } = rig({ pace: { hold: 0 } });
    sessions = [session({ viewOffset: 1_000_000, Player: { state: 'paused' } })];
    set('living', inZuno({ elapsed: 1_000, playback: 'paused' }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '601' });
    // Zuno lets go of it and starts it again from the top, and says it is playing before it says where.
    set('living', { playback: 'loading', elapsed: null, elapsedAt: null });
    set('living', { playback: 'playing', elapsed: null, elapsedAt: null });
    assert.equal(playing().position, 1_000, 'the only place held is the one the server listed for the copy that is gone');
    assert.deepEqual(sent('seek'), [['seek', 'living', 1_000]]);
    set('living', { elapsed: 2, elapsedAt: Date.now() });
    set('living', { elapsed: 3, elapsedAt: Date.now() });
    await pause(30);
    assert.equal(sent('seek').length, 1);
    assert.deepEqual(lines('problem'), []);
  });

  test('a change of subtitles does not spend its seek on the copy that was already playing', async () => {
    const { zuno, set, sent, links, lines, playing } = rig();
    sessions = [session()];
    set('living', inZuno({ elapsed: 1_000, playback: 'paused' }));
    await zuno.refresh();

    assert.deepEqual(await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '601' }), { kind: 'ok' });
    assert.deepEqual(seen.filter((request) => request.method === 'PUT').map((request) => [request.path, request.query]), [
      ['/library/parts/9001', { subtitleStreamID: '601', allParts: '1' }],
    ]);
    assert.deepEqual(links(), ['zuno://play?ratingKey=100']);
    assert.ok(lines('key').some((line) => /only if Zuno honours the server's choice, which is not verified/.test(line)));
    assert.deepEqual(playing().subtitles.filter((stream) => stream.selected).map((stream) => stream.id), ['601']);

    // The same film is still there, as it was: the Apple TV says so, and so does the server.
    set('living', { elapsed: 1_001, elapsedAt: Date.now() });
    await zuno.refresh();
    set('living', { elapsed: 1_002, elapsedAt: Date.now() });
    assert.deepEqual(sent('seek'), [], 'a seek now would go to the copy about to be replaced');

    // Zuno lets go of it, and starts it again from wherever it likes.
    set('living', { playback: 'loading', elapsed: null, elapsedAt: null });
    assert.deepEqual(sent('seek'), []);
    set('living', { playback: 'playing', elapsed: 2, elapsedAt: Date.now() });
    assert.deepEqual(sent('seek'), [['seek', 'living', 1_000]]);
    set('living', { elapsed: 3, elapsedAt: Date.now() });
    assert.equal(sent('seek').length, 1);
  });

  test('nor on one that was still loading when the link went, and then finished loading', async () => {
    const { zuno, set, sent } = rig();
    sessions = [session({ viewOffset: 1_000_000, Player: { state: 'buffering' } })];
    set('living', inZuno({ playback: 'loading', elapsed: null, elapsedAt: null }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '601' });

    // What was loading plays: that would have happened whatever was sent.
    set('living', { playback: 'playing', elapsed: 1_000, elapsedAt: Date.now() });
    set('living', { elapsed: 1_004, elapsedAt: Date.now() });
    assert.deepEqual(sent('seek'), []);
    // Now it loads again: that is the link's doing.
    set('living', { playback: 'loading', elapsed: null, elapsedAt: null });
    set('living', { playback: 'playing', elapsed: 2, elapsedAt: Date.now() });
    assert.deepEqual(sent('seek'), [['seek', 'living', 1_000]]);
  });

  test('Zuno saying it is playing, after the link, is a new start as well', async () => {
    const { zuno, set, sent } = rig();
    sessions = [session()];
    set('living', inZuno({ elapsed: 1_000, playback: 'paused' }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '601' });
    // The Apple TV was never seen to let go of it: by its word alone this is the same playback.
    set('living', { playback: 'playing', elapsed: 4, elapsedAt: Date.now() });
    assert.deepEqual(sent('seek'), []);
    zuno.heard({ event: 'playing', title: 'Heat', position: 4 }, { address: LIVING.host, hint: null });
    assert.deepEqual(sent('seek'), [['seek', 'living', 1_000]]);
  });

  test('a second track chosen before the first change has taken owes the place it was at, not the start it is at', async () => {
    const { zuno, set, sent, links } = rig();
    sessions = [session()];
    set('living', inZuno({ elapsed: 1_000, playback: 'paused' }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '601' });

    // Zuno starts it again from the top, and has not yet offered a seek when the audio is changed too.
    set('living', { playback: 'loading', elapsed: null, elapsedAt: null, can: [] });
    set('living', { playback: 'playing', elapsed: 2, elapsedAt: Date.now(), can: ['play', 'pause'] });
    assert.deepEqual(sent('seek'), []);
    await pause(100);
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '502' });
    assert.equal(links().length, 2);

    set('living', { playback: 'loading', elapsed: null, elapsedAt: null, can: [] });
    set('living', { playback: 'playing', elapsed: 1, elapsedAt: Date.now(), can: ['play', 'pause', 'seek'] });
    assert.deepEqual(sent('seek'), [['seek', 'living', 1_000]]);
  });

  test('a second link the Apple TV refuses leaves the first one followed, and still owed its seek', async () => {
    const { zuno, set, sent, lines, world } = rig();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    world.openUrl = { error: 'Living Room did not accept the link.', unsure: false };
    await assert.rejects(zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }), /did not accept the link/);
    set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]]);
    assert.match(lines('seen')[0], /^Seen on the Apple TV: Zuno is the app playing/);
  });

  test('and what fell due for the first while the second was being refused is done then', async () => {
    const { zuno, set, sent, lines, world } = rig({ pace: { follow: 60, pending: 2_000 } });
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    // The Apple TV takes longer to refuse the second than the first is watched for.
    world.openUrl = async () => {
      await pause(120);
      return { error: 'Living Room did not accept the link.', unsure: false };
    };
    await assert.rejects(zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }), /did not accept the link/);
    assert.deepEqual(lines('problem').map((line) => line.slice(0, 40)).sort(), [
      'Living Room did not accept the link.',
      'Nothing was seen to come of that link. C',
    ]);
    // Late, but it starts: the seek it was owed is still owed.
    set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    assert.deepEqual(sent('seek'), [['seek', 'living', 0]]);
  });

  test('stopped before it started, it is owed nothing any more, and nothing more is said of its link', async () => {
    const { zuno, set, sent, lines } = rig({ pace: { follow: 60, pending: 90 } });
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    // It begins, and is stopped before Zuno has offered a seek.
    set('living', inZuno({ title: 'Ronin', elapsed: 600, can: ['play', 'pause'] }));
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
    // Started again from the television, where it was: nobody asked for the beginning this time.
    set('living', inZuno({ title: 'Ronin', elapsed: 601, elapsedAt: Date.now() }));
    await pause(200);
    assert.deepEqual(sent('seek'), []);
    assert.deepEqual(lines('problem'), []);
  });

  test('a stop pressed while a link is still on its way is not a stop of what the link then starts', async () => {
    const r = rig();
    sessions = [session()];
    r.set('living', inZuno({ elapsed: 500 }));
    await r.zuno.refresh();
    let taken = null;
    r.world.openUrl = () => new Promise((resolve) => {
      taken = () => resolve({ error: null, unsure: false });
    });
    const sending = r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await until('the link is on its way', () => taken);
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
    taken();
    await sending;
    r.set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 0]]);
  });

  test('of two links on their way at once, the first is the one followed when only it goes', async () => {
    const r = rig();
    const answers = [];
    r.world.openUrl = () => new Promise((resolve) => {
      answers.push(resolve);
    });
    const first = r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await until('the first is on its way', () => answers.length === 1);
    const second = r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    await until('the second is on its way', () => answers.length === 2);
    answers[0]({ error: null, unsure: false });
    await first;
    answers[1]({ error: 'Living Room did not accept the link.', unsure: false });
    await assert.rejects(second, /did not accept the link/);
    r.set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 0]]);
  });

  test('and still the first, when the second is refused before the first is answered', async () => {
    const r = rig();
    const answers = [];
    r.world.openUrl = () => new Promise((resolve) => {
      answers.push(resolve);
    });
    const first = r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await until('the first is on its way', () => answers.length === 1);
    const second = r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    await until('the second is on its way', () => answers.length === 2);
    answers[1]({ error: 'Living Room did not accept the link.', unsure: false });
    await assert.rejects(second, /did not accept the link/);
    answers[0]({ error: null, unsure: false });
    await first;
    r.set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 0]], 'it went after all, and is owed its seek');
    assert.equal(r.lines('seen').length, 1, 'and what came of it is written down');
  });

  test('a link answered for only after everything was stopped is not followed, started again or not', async () => {
    const r = rig({ pace: { follow: 60, pending: 90 } });
    let taken = null;
    r.world.openUrl = () => new Promise((resolve) => {
      taken = () => resolve({ error: null, unsure: false });
    });
    const sending = r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await until('the link is on its way', () => taken);
    r.zuno.stop();
    r.zuno.start();
    taken();
    await sending;
    r.set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    await pause(150);
    assert.deepEqual(r.sent('seek'), []);
    assert.deepEqual(r.lines('problem'), [], 'nor is anything said of a link nobody is following');
  });

  test('and the second, when both go', async () => {
    const r = rig({ pace: { follow: 80, pending: 120 } });
    const answers = [];
    r.world.openUrl = () => new Promise((resolve) => {
      answers.push(resolve);
    });
    const first = r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await until('the first is on its way', () => answers.length === 1);
    const second = r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    await until('the second is on its way', () => answers.length === 2);
    answers[0]({ error: null, unsure: false });
    answers[1]({ error: null, unsure: false });
    await Promise.all([first, second]);
    r.set('living', inZuno({ elapsed: 600 }));
    await pause(200);
    assert.deepEqual(r.sent('seek'), [], 'the film that was to go back to its start is not the one that started');
    assert.deepEqual(r.lines('problem'), []);
    assert.equal(r.lines('seen').length, 1);
  });

  test('a second link that goes takes the place of the first, seek and all', async () => {
    // The second link has to be on its way well before the first would be given up on.
    const { zuno, set, sent, lines } = rig({ pace: { follow: 400, pending: 600 } });
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    set('living', inZuno({ elapsed: 600 }));
    await pause(800);
    assert.deepEqual(sent('seek'), [], 'the film that was to go back to its start is not the one that started');
    assert.deepEqual(lines('problem'), [], 'and nothing is said of a link that was overtaken');
    assert.equal(lines('seen').length, 1);
  });

  test('the server listing a new session for the title is a new start too', async () => {
    const { zuno, set, sent } = rig();
    // The Apple TV names Zuno but not where it is: the place is the server's.
    sessions = [session({ Player: { state: 'paused' } })];
    set('living', inZuno({ elapsed: null, elapsedAt: null }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '502' });
    await zuno.refresh();
    assert.deepEqual(sent('seek'), [], 'the same session is the same playback');
    sessions = [session({ sessionKey: '8', viewOffset: 0 })];
    await zuno.refresh();
    assert.deepEqual(sent('seek'), [['seek', 'living', 100]]);
  });

  test('a title that never starts again is said so, once, and the seek dropped', async () => {
    const { zuno, set, sent, lines } = rig({ pace: { pending: 100, follow: 60 } });
    sessions = [session()];
    set('living', inZuno({ elapsed: 1_000 }));
    await zuno.refresh();
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '0' });
    await until('it gives up', () => lines('problem').some((line) => /did not start it again/.test(line)));
    assert.deepEqual(lines('problem').filter((line) => /did not start it again/.test(line)), [
      'Zuno did not start it again, or did not offer a seek, so it carried on from where it had got to.',
    ]);
    // Too late: what starts now is not owed anything.
    set('living', { playback: 'loading' });
    set('living', { playback: 'playing', elapsed: 2, elapsedAt: Date.now() });
    await pause(30);
    assert.deepEqual(sent('seek'), []);
  });

  test('a seek the Apple TV refuses is said, and not tried again', async () => {
    const { zuno, set, sent, lines, world } = rig();
    world.seek = 'Seeking is not supported';
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: false });
    set('living', inZuno({ title: 'Ronin', elapsed: 600 }));
    await until('it is said', () => lines('problem').length > 0);
    set('living', { elapsed: 601, elapsedAt: Date.now() });
    assert.equal(sent('seek').length, 1);
    assert.match(lines('problem')[0], /Seeking is not supported/);
  });
});

describe('what came of a link', () => {
  test('each of the three is written down once, when it is first seen, with how long it took', async () => {
    const { zuno, set, lines } = rig({ pace: { follow: 2_000 } });
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    assert.deepEqual(lines('seen'), []);

    set('living', inZuno());
    sessions = [session()];
    await zuno.refresh();
    zuno.heard({ event: 'playing', title: 'Heat' }, { address: LIVING.host, hint: null });
    set('living', { elapsed: 101, elapsedAt: Date.now() });
    await zuno.refresh();

    const seenLines = lines('seen').reverse();
    assert.equal(seenLines.length, 3);
    assert.match(seenLines[0], /^Seen on the Apple TV: Zuno is the app playing, \d+ s after the link$/);
    assert.match(seenLines[1], /^Seen on the Plex server: a session from Zuno on "Living Room Apple TV", matched by its address, \d+ s after the link$/);
    assert.match(seenLines[2], /^Heard from Zuno's webhook that it is playing, \d+ s after the link$/);
    assert.deepEqual(lines('problem'), []);
  });

  test('what was already there when the link went is not taken for what it started', async () => {
    const { zuno, set, lines } = rig({ pace: { follow: 150 } });
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    await zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: true });
    set('living', { elapsed: 102, elapsedAt: Date.now() });
    await zuno.refresh();
    assert.deepEqual(lines('seen'), []);
    await until('it says so', () => lines('problem').length > 0);
  });

  test('when nothing is seen in time, that is said, with what to check', async () => {
    const { zuno, lines } = rig({ pace: { follow: 80 } });
    await zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    await until('it is said', () => lines('problem').length > 0);
    await pause(100);
    assert.equal(lines('problem').length, 1);
    assert.match(lines('problem')[0], /^Nothing was seen to come of that link\./);
    assert.match(lines('problem')[0], /installed and signed in/);
    assert.match(lines('problem')[0], /Default Profile/);
    assert.match(lines('problem')[0], /prompt waiting on the television/);
    assert.ok(lines('problem')[0].length <= 160);
  });

  test('a page or a search is not something to follow', async () => {
    const { zuno, lines } = rig({ pace: { follow: 60 } });
    await zuno.handle({ kind: 'show', id: '100', target: 'atv:living' });
    await zuno.handle({ kind: 'search', query: 'heat', target: 'atv:living' });
    await pause(150);
    assert.deepEqual(lines('problem'), []);
  });

  test('the list keeps the newest thirty lines, each short', async () => {
    const { zuno } = rig();
    for (let i = 0; i < 40; i++) zuno.heard({ event: 'paused', title: `${'Long '.repeat(60)}${i}` }, { address: LIVING.host, hint: null });
    const { activity } = zuno.live;
    assert.equal(activity.length, 30);
    assert.ok(activity.every((line) => line.text.length <= 160));
    assert.ok(activity.every((line, i) => i === 0 || activity[i - 1].at >= line.at), 'newest first');
  });
});

describe('a title started from its page', () => {
  // The pacing of a television that answers at once: a page is "up" in 40 ms, and a start is given 200 ms to show.
  const PACE = { follow: 5_000, page: 40, launch: 30, starting: 200, verdict: 200, look: 20 };
  const LOADING = { playback: 'loading', elapsed: null, elapsedAt: null, duration: null, can: [] };
  const NOT_YET = 'Nothing has started yet. Waiting before trying again: it may still be loading';
  const FILM = (tmdb) => `zuno://movie/${tmdb}`;
  const SHOW = (tmdb) => `zuno://show/${tmdb}`;
  const ITEM = (id) => `zuno://item?serverID=${MACHINE}&nativeID=${id}&play=0`;
  const byPage = (zuno, id = '100', more = {}) => zuno.handle({ kind: 'play', id, target: 'atv:living', resume: true, ...more }, 'page');
  const keys = (r, ...ops) => r.sent('command').filter((call) => ops.includes(call[2])).length;
  const oks = (r) => keys(r, 'select');
  const stops = (r) => keys(r, 'menu', 'stop');
  /** Zuno is up on the Apple TV already: its webhook has just called. */
  const up = (r) => r.zuno.heard({ event: 'test' }, { address: LIVING.host, hint: null });
  const RONIN = { ratingKey: '101', title: 'Ronin' };
  const TARGET = { ratingKey: '211', type: 'episode', title: 'The Target', grandparentTitle: 'The Wire', grandparentRatingKey: '200' };
  const DETAIL = { ratingKey: '212', type: 'episode', title: 'The Detail', grandparentTitle: 'The Wire', grandparentRatingKey: '200' };

  /**
   * A television as a person would see it: each OK starts the next of
   * `plays` (the last of them again after that; null is an OK that starts
   * nothing), and Menu stops what is playing. `tv` is what the Apple TV
   * says of one besides its title.
   */
  function television(r, plays) {
    let pressed = 0;
    r.world.command = (device, op) => {
      if (op === 'select') {
        const next = plays[Math.min(pressed, plays.length - 1)];
        pressed += 1;
        if (next) {
          const { tv = {}, ...listed } = next;
          sessions = [session({ sessionKey: String(20 + pressed), Session: { id: `session-${20 + pressed}` }, ...listed })];
          r.set('living', inZuno({ title: listed.title ?? 'Heat', ...tv }));
        }
      } else if (op === 'power_on') {
        r.set('living', { power: 'on' });
      } else if (op === 'menu' || op === 'stop') {
        sessions = [];
        r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
      }
      return null;
    };
  }

  test('a film’s page is opened by its TMDB id, OK is pressed there, and what starts is checked', async () => {
    const r = rig({ pace: PACE });
    up(r);
    television(r, [{}]);
    const sent = await byPage(r.zuno);
    assert.deepEqual(sent, { kind: 'sent', target: 'atv:living', link: FILM(949), confirmed: true });
    assert.equal(oks(r), 0, 'not with the link: the page has to be up first');
    await until('OK is pressed', () => oks(r) === 1);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)));
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949)], 'once: it was the film that was asked for');
    assert.equal(oks(r), 1);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.sent('openApp'), [], 'Zuno was up already');
    assert.deepEqual(r.lines('key'), ['Pressed OK on its page']);
    assert.deepEqual(r.lines('problem'), []);
    assert.equal(r.playing()?.item.title, 'Heat');
  });

  test('a film Plex has no TMDB id for is opened by server and item', async () => {
    const r = rig({ pace: PACE });
    television(r, [{ ratingKey: '102', title: 'Thief' }]);
    assert.equal((await byPage(r.zuno, '102')).link, ITEM('102'));
    await until('OK is pressed', () => oks(r) === 1);
    await pause(300);
    assert.deepEqual(r.links(), [ITEM('102')]);
  });

  test('a show is opened at its own page, and any episode of it is what was asked for', async () => {
    const r = rig({ pace: PACE });
    // Plex would carry on with The Detail; Zuno's Play is on The Target.
    television(r, [TARGET]);
    assert.equal((await byPage(r.zuno, '200')).link, SHOW(1438));
    await until('OK is pressed', () => oks(r) === 1);
    await pause(400);
    assert.deepEqual(r.links(), [SHOW(1438)]);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('an episode the show carries on with is opened at the show’s page, and any other at its own', async () => {
    const r = rig({ pace: PACE });
    television(r, [DETAIL]);
    assert.equal((await byPage(r.zuno, '212')).link, SHOW(1438));
    const other = rig({ pace: PACE });
    television(other, [TARGET]);
    assert.equal((await byPage(other.zuno, '211')).link, ITEM('211'));
  });

  test('from the show’s page it has to be that episode: another is stopped, and its own page opened', async () => {
    const r = rig({ pace: PACE });
    television(r, [TARGET, DETAIL]);
    await byPage(r.zuno, '212');
    await until('the episode asked for is playing', () => r.playing()?.item.id === '212', 5_000);
    await pause(400);
    assert.deepEqual(r.links(), [SHOW(1438), ITEM('212')], 'not the show’s page again: its Play is on another episode');
    assert.equal(oks(r), 2);
    assert.equal(stops(r), 1);
    assert.deepEqual(r.lines('problem'), ['Zuno started The Wire · The Target, not The Wire · S1 E2 · The Detail: stopping it']);
    assert.ok(r.lines('link').includes('Trying the other link for its page'));
  });

  test('the wrong film is stopped, and the page is tried again', async () => {
    const r = rig({ pace: PACE });
    up(r);
    television(r, [RONIN, {}]);
    await byPage(r.zuno);
    await until('the film asked for is playing', () => r.playing()?.item.id === '100', 5_000);
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949), FILM(949)]);
    assert.equal(oks(r), 2);
    assert.equal(stops(r), 1, 'one stop, and no second to make sure: Menu again would leave Zuno');
    assert.deepEqual(r.lines('problem'), ['Zuno started Ronin, not Heat: stopping it']);
    assert.ok(r.lines('link').includes('Trying its page again, and giving it longer'));
    // Every OK went after the link it was for, and the stop between the two.
    const order = r.calls.filter((call) => call[0] !== 'apps').map((call) => (call[0] === 'openUrl' ? 'link' : call[2]));
    assert.deepEqual(order, ['link', 'select', 'menu', 'link', 'select']);
  });

  test('the wrong film twice, and it is given up, stopped, and said', async () => {
    const r = rig({ pace: PACE });
    television(r, [RONIN]);
    await byPage(r.zuno);
    await until('it is given up', () => r.lines('problem').some((line) => /was not started/.test(line)), 5_000);
    await pause(500);
    assert.equal(oks(r), 2);
    assert.equal(stops(r), 2);
    assert.deepEqual(r.links(), [FILM(949), FILM(949)], 'the other link is not tried: a third wrong film is not risked');
    assert.equal(r.lines('problem')[0], 'Heat was not started: Zuno played something else when OK was pressed. Its page may not be what the link opens.');
    assert.equal(sessions.length, 0, 'and nothing is left playing');
    assert.ok(!r.lines('problem').some((line) => /^Nothing was seen/.test(line)));
  });

  test('another copy of the film, which the server keeps under another number, is the film', async () => {
    const r = rig({ pace: PACE });
    television(r, [{ ratingKey: '150', guid: 'plex://movie/heat' }]);
    await byPage(r.zuno);
    await until('OK is pressed', () => oks(r) === 1);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)));
    await pause(400);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.links(), [FILM(949)]);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('when nothing starts the page is tried again, then the other link for it, and then it is said', async () => {
    const r = rig({ pace: { ...PACE, follow: 100 } });
    television(r, [null]);
    await byPage(r.zuno);
    await until('it is given up', () => r.lines('problem').length > 0, 6_000);
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949), FILM(949), ITEM('100')], 'three tries, and no more');
    assert.equal(oks(r), 3);
    assert.equal(stops(r), 0, 'nothing was playing to stop');
    assert.deepEqual(r.lines('problem'), [
      'Heat was not seen to start after OK on its page. Look at the television: the page may not have come up, or OK may not be on Play.',
    ]);
    assert.deepEqual(
      r.lines('link').filter((line) => /^Trying/.test(line)).reverse(),
      ['Trying its page again, and giving it longer', 'Trying the other link for its page'],
    );
  });

  test('a title that is slow to start is waited for: its page is not opened again, nor OK pressed again', async () => {
    // Tried on a real Apple TV: a title that had to load was interrupted by its own second try.
    const r = rig({ pace: { ...PACE, follow: 100, verdict: 100, starting: 1_500 } });
    up(r);
    // OK starts it, and it is a good while before anything plays.
    r.world.command = (device, op) => {
      if (op === 'select') {
        setTimeout(() => {
          sessions = [session({ sessionKey: '21', Session: { id: 'session-21' } })];
          r.set('living', inZuno());
        }, 700);
      }
      return null;
    };
    await byPage(r.zuno);
    await until('OK is pressed', () => oks(r) === 1);
    await pause(500);
    assert.deepEqual(r.links(), [FILM(949)], 'nothing more while it is waited for');
    assert.ok(r.lines('seen').includes(NOT_YET), 'and the list says that it is being waited for');
    // Written down when it does start, long after what comes of a link is usually written down.
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)), 4_000);
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949)]);
    assert.equal(oks(r), 1);
    assert.equal(stops(r), 0);
    assert.equal(r.lines('seen').filter((line) => line === NOT_YET).length, 1, 'said once');
    assert.deepEqual(r.lines('problem'), []);
    assert.equal(r.playing()?.item.title, 'Heat');
  });

  test('one that starts promptly is not said to be waited for', async () => {
    const r = rig({ pace: { ...PACE, verdict: 200, starting: 1_500 } });
    up(r);
    // Not at once, all the same: it is looked for a few times first.
    r.world.command = (device, op) => {
      if (op === 'select') {
        setTimeout(() => {
          sessions = [session({ sessionKey: '21', Session: { id: 'session-21' } })];
          r.set('living', inZuno());
        }, 70);
      }
      return null;
    };
    await byPage(r.zuno);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)));
    await pause(400);
    assert.ok(!r.lines('seen').includes(NOT_YET));
  });

  test('while the Apple TV says Zuno is loading it is given as long again', async () => {
    const r = rig({ pace: { ...PACE, starting: 400 } });
    up(r);
    r.world.command = (device, op) => {
      if (op === 'select') {
        r.set('living', inZuno(LOADING));
        // Later than a title is given that nothing is known of, and sooner than twice that.
        setTimeout(() => {
          sessions = [session({ sessionKey: '21', Session: { id: 'session-21' } })];
          r.set('living', inZuno());
        }, 600);
      }
      return null;
    };
    await byPage(r.zuno);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)), 4_000);
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949)]);
    assert.equal(oks(r), 1);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('and no longer: one still loading then is backed out of, and its page opened again', async () => {
    const r = rig({ pace: { ...PACE, starting: 150 } });
    up(r);
    const at = [];
    r.world.command = (device, op) => {
      if (op === 'select') {
        at.push(['ok', Date.now()]);
        if (at.length === 1) {
          r.set('living', inZuno(LOADING));
        } else {
          sessions = [session({ sessionKey: '22', Session: { id: 'session-22' } })];
          r.set('living', inZuno());
        }
      } else if (op === 'menu' || op === 'stop') {
        at.push(['stop', Date.now()]);
        r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
      }
      return null;
    };
    await byPage(r.zuno);
    await until('OK is pressed on its page again', () => at.length === 3, 5_000);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)), 4_000);
    await pause(400);
    assert.deepEqual(r.links(), [FILM(949), FILM(949)]);
    assert.deepEqual(at.map(([what]) => what), ['ok', 'stop', 'ok']);
    assert.ok(at[1][1] - at[0][1] >= 290, `it was given ${at[1][1] - at[0][1]} ms`);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('only Zuno loading is given longer: a trailer playing on the page is not a title on its way', async () => {
    const r = rig({ pace: { ...PACE, starting: 500 } });
    up(r);
    const at = [];
    r.world.command = (device, op) => {
      if (at.length === 0 && op === 'select') {
        at.push(Date.now());
        // OK started nothing, and the page's trailer plays on.
        r.set('living', inZuno({ title: 'Heat', duration: 150, elapsed: 3 }));
      } else if (at.length === 1 && (op === 'menu' || op === 'stop')) {
        at.push(Date.now());
        r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
      }
      return null;
    };
    await byPage(r.zuno);
    await until('its page is made way for again', () => at.length === 2, 5_000);
    const given = at[1] - at[0];
    assert.ok(given >= 490 && given < 900, `it was given ${given} ms`);
  });

  test('the second time, the page is given twice as long before OK', async () => {
    const r = rig({ pace: { ...PACE, page: 150, starting: 60 } });
    up(r);
    const at = [];
    r.world.command = (device, op) => { if (op === 'select') at.push(Date.now()); return null; };
    r.world.openUrl = () => { at.push(Date.now()); return { error: null, unsure: false }; };
    await byPage(r.zuno);
    await until('the second OK', () => at.length >= 4, 5_000);
    const [link1, ok1, link2, ok2] = at;
    assert.ok(ok1 - link1 >= 140, `the first after ${ok1 - link1} ms`);
    assert.ok(ok2 - link2 >= 290, `the second after ${ok2 - link2} ms`);
  });

  test('what is playing is stopped first, once, and the page opened when it has gone', async () => {
    const r = rig({ pace: PACE });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    television(r, [RONIN]);
    await byPage(r.zuno, '101');
    await until('the film asked for is playing', () => r.playing()?.item.id === '101');
    await pause(300);
    const order = r.calls.filter((call) => call[0] !== 'apps').map((call) => (call[0] === 'openUrl' ? 'link' : call[2]));
    assert.deepEqual(order, ['menu', 'link', 'select']);
    assert.deepEqual(r.links(), [FILM(8195)]);
    assert.ok(r.lines('key').includes('Stopping what is playing first: a page opens behind it'));
    assert.deepEqual(r.lines('problem'), []);
  });

  test('a paused title is stopped first too: its player is still up', async () => {
    const r = rig({ pace: PACE });
    sessions = [session({ Player: { state: 'paused' } })];
    r.set('living', inZuno({ playback: 'paused' }));
    await r.zuno.refresh();
    television(r, [RONIN]);
    await byPage(r.zuno, '101');
    await until('OK is pressed', () => oks(r) === 1);
    assert.equal(stops(r), 1);
  });

  test('OK is not pressed on a title that is still playing: it would pause it', async () => {
    const r = rig({ pace: PACE });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    // A television that takes Menu and does nothing with it.
    await byPage(r.zuno, '101');
    await until('it is given up', () => r.lines('problem').some((line) => /was not seen to start/.test(line)), 8_000);
    assert.equal(oks(r), 0);
    assert.ok(r.lines('problem').includes('Something is still playing there, so OK was not pressed: it would pause it'));
  });

  test('what only the webhook still says is playing is not something to stop', async () => {
    const r = rig({ pace: PACE });
    // A Zuno that calls when playback starts and is not set to call when it finishes.
    r.zuno.heard({ event: 'playing', title: 'Heat' }, { address: LIVING.host, hint: null });
    television(r, [RONIN]);
    await byPage(r.zuno, '101');
    await until('OK is pressed', () => oks(r) === 1);
    await pause(300);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('Zuno is opened first on an Apple TV it is not up on, and given a moment before its page', async () => {
    const r = rig({ pace: { ...PACE, launch: 150 } });
    television(r, [{}]);
    const at = {};
    r.world.openApp = () => { at.app = Date.now(); return null; };
    r.world.openUrl = () => { at.link = Date.now(); return { error: null, unsure: false }; };
    await byPage(r.zuno);
    assert.deepEqual(r.sent('openApp'), [['openApp', 'living', ZUNO]]);
    assert.ok(at.link - at.app >= 140, `the page went ${at.link - at.app} ms after Zuno was opened`);
    assert.ok(r.lines('key').includes('Opened Zuno first, and gave it a moment: it was not up on this Apple TV'));
    // Up now: the next title goes straight to its page.
    await until('OK is pressed', () => oks(r) === 1);
    await byPage(r.zuno, '101');
    assert.equal(r.sent('openApp').length, 1);
  });

  test('and on one that is asleep, or has another app playing', async () => {
    const asleep = rig({ pace: PACE });
    up(asleep);
    television(asleep, [{}]);
    asleep.set('living', { power: 'off' });
    await byPage(asleep.zuno);
    assert.deepEqual(asleep.calls.slice(0, 3).map((call) => call[2]), ['power_on', ZUNO, FILM(949)]);

    const elsewhere = rig({ pace: PACE });
    up(elsewhere);
    elsewhere.set('living', { app: 'Netflix', appId: 'com.netflix.Netflix', playback: 'playing' });
    await byPage(elsewhere.zuno);
    assert.deepEqual(elsewhere.calls.slice(0, 2).map((call) => call[2]), [ZUNO, FILM(949)]);
    assert.equal(stops(elsewhere), 0, 'what another app is playing is not Zuno’s to stop');
  });

  test('a Zuno that cannot be opened is said, and nothing is sent to it', async () => {
    const r = rig({ pace: PACE });
    r.world.openApp = 'Zuno is not installed on Living Room';
    await assert.rejects(byPage(r.zuno), /not installed/);
    await pause(300);
    assert.deepEqual(r.links(), []);
    assert.deepEqual(r.sent('command'), []);
  });

  test('a title that starts before OK is pressed is not pressed on', async () => {
    const r = rig({ pace: { ...PACE, page: 200 } });
    up(r);
    await byPage(r.zuno);
    sessions = [session({ sessionKey: '31' })];
    r.set('living', inZuno());
    await pause(700);
    assert.deepEqual(r.sent('command'), []);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('nor is one only the Apple TV has seen start, when it is as long as what was asked for', async () => {
    const r = rig({ pace: { ...PACE, page: 200 } });
    up(r);
    sessionsDown = true;
    await byPage(r.zuno);
    r.set('living', inZuno());
    await pause(900);
    assert.deepEqual(r.sent('command'), []);
    assert.deepEqual(r.links(), [FILM(949)]);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('a trailer playing on its page is not the title: OK is pressed all the same', async () => {
    const r = rig({ pace: PACE });
    up(r);
    await byPage(r.zuno);
    // The page is up, and Zuno is playing something two and a half minutes long on it.
    r.set('living', inZuno({ title: 'Heat', duration: 150, elapsed: 3 }));
    television(r, [{}]);
    await until('OK is pressed', () => oks(r) === 1);
    await until('the server names it', () => r.lines('seen').some((line) => /^Seen on the Plex server/.test(line)));
    await pause(300);
    assert.equal(oks(r), 1);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('and a trailer is not the title having started: its page is tried again', async () => {
    const r = rig({ pace: PACE });
    up(r);
    // OK starts nothing; the trailer plays on.
    r.world.command = (device, op) => {
      if (op === 'menu') r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, duration: null });
      return null;
    };
    const trailer = () => r.set('living', inZuno({ title: 'Heat', duration: 150, elapsed: 3 }));
    r.world.openUrl = () => { setTimeout(trailer, 5); return { error: null, unsure: false }; };
    await byPage(r.zuno);
    await until('it is given up', () => r.lines('problem').some((line) => /was not seen to start/.test(line)), 8_000);
    assert.equal(oks(r), 3);
    assert.equal(r.links().length, 3);
  });

  test('where the server says nothing of it, what starts is taken for what was asked for', async () => {
    const r = rig({ pace: PACE });
    up(r);
    sessionsDown = true;
    r.world.command = (device, op) => {
      // As long as Ronin is: that is what says it is a title, and not a trailer on its page.
      if (op === 'select') r.set('living', inZuno({ title: 'Ronin', duration: 7_200 }));
      return null;
    };
    await byPage(r.zuno, '101', { resume: false });
    await until('OK is pressed', () => oks(r) === 1);
    assert.deepEqual(r.sent('seek'), [], 'not yet: the server may still say it is another title');
    await until('it is taken back to the beginning', () => r.sent('seek').length === 1, 4_000);
    await pause(300);
    assert.equal(oks(r), 1);
    assert.equal(stops(r), 0);
    assert.deepEqual(r.links(), [FILM(8195)]);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('a seek that is owed is paid to the title asked for, and never to another', async () => {
    const r = rig({ pace: PACE });
    up(r);
    television(r, [{}, RONIN]);
    // Ronin has a place saved: from the beginning is a seek owed to it.
    await byPage(r.zuno, '101', { resume: false });
    await until('Heat, which was not asked for, is stopped', () => stops(r) === 1, 4_000);
    assert.deepEqual(r.sent('seek'), [], 'Heat was not sent back to its beginning');
    await until('Ronin is', () => r.sent('seek').length === 1, 4_000);
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 0]]);
    assert.equal(r.playing()?.item.id, '101');
    await pause(300);
    assert.equal(r.sent('seek').length, 1);
  });

  test('a seek owed to a title that was slow to start is still paid', async () => {
    // Longer in starting than a seek is kept for a title that never starts.
    const r = rig({ pace: { ...PACE, pending: 200, starting: 2_000 } });
    up(r);
    r.world.command = (device, op) => {
      if (op === 'select') {
        setTimeout(() => {
          sessions = [session({ ...RONIN, sessionKey: '21', Session: { id: 'session-21' } })];
          r.set('living', inZuno({ title: 'Ronin', duration: 7_200 }));
        }, 600);
      }
      return null;
    };
    await byPage(r.zuno, '101', { resume: false });
    await until('it is taken back to the beginning', () => r.sent('seek').length === 1, 5_000);
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 0]]);
    await pause(500);
    assert.deepEqual(r.lines('problem'), []);
  });

  test('and where Zuno then takes no seek, that is said a moment after it has started', async () => {
    const r = rig({ pace: { ...PACE, pending: 200, attempt: 150, starting: 2_000 } });
    up(r);
    r.world.command = (device, op) => {
      if (op === 'select') {
        setTimeout(() => {
          sessions = [session({ ...RONIN, sessionKey: '21', Session: { id: 'session-21' } })];
          r.set('living', inZuno({ title: 'Ronin', duration: 7_200, can: ['play', 'pause'] }));
        }, 600);
      }
      return null;
    };
    await byPage(r.zuno, '101', { resume: false });
    await pause(450);
    assert.deepEqual(r.lines('problem'), [], 'not while it may yet start');
    await until('it is said', () => r.lines('problem').length === 1, 5_000);
    assert.match(r.lines('problem')[0], /did not offer a seek, so it was not taken back to the beginning/);
    assert.deepEqual(r.sent('seek'), []);
    await pause(400);
    assert.equal(r.lines('problem').length, 1);
  });

  test('anything else asked of the Apple TV ends it: OK is not pressed on another screen', async () => {
    for (const other of [
      { kind: 'search', query: 'heat', target: 'atv:living' },
      { kind: 'show', id: '101', target: 'atv:living' },
      { kind: 'open', target: 'atv:living' },
      { kind: 'play', id: '101', target: 'atv:living', resume: true },
    ]) {
      const r = rig({ pace: { ...PACE, page: 150 } });
      up(r);
      await byPage(r.zuno);
      await r.zuno.handle(other);
      await pause(500);
      assert.deepEqual(r.sent('command'), [], `after ${other.kind}`);
    }
  });

  test('a stop ends it too: what somebody has stopped is not started again', async () => {
    const r = rig({ pace: { ...PACE, verdict: 600 } });
    up(r);
    // The wrong film starts, and the server is slow to name it: somebody at the panel is quicker.
    sessionsDelay = 300;
    television(r, [RONIN, {}]);
    await byPage(r.zuno);
    await until('something has started', () => r.playing() !== null);
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
    sessionsDelay = 0;
    await pause(900);
    assert.deepEqual(r.links(), [FILM(949)], 'its page is not tried again');
    assert.equal(oks(r), 1);
    assert.equal(stops(r), 1, 'and the one stop is theirs');
  });

  test('and one pressed while what was playing is being stopped: no page is opened after it', async () => {
    // A television that takes Menu and does nothing with it, so the stop is still being waited for.
    const r = rig({ pace: { ...PACE, settle: 80, hold: 1 } });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    const asked = byPage(r.zuno, '101');
    await until('its stop has gone', () => stops(r) === 1);
    await pause(10);
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
    await assert.rejects(asked, /Something else was asked of Living Room/);
    await pause(500);
    assert.deepEqual(r.links(), []);
    assert.equal(oks(r), 0);
  });

  test('the second of two titles asked for is the one that is carried out', async () => {
    const r = rig({ pace: { ...PACE, page: 120 } });
    up(r);
    television(r, [RONIN]);
    await byPage(r.zuno);
    await byPage(r.zuno, '101');
    await until('the film asked for last is playing', () => r.playing()?.item.id === '101');
    await pause(500);
    assert.equal(oks(r), 1, 'one OK, for the page that is up');
    assert.equal(stops(r), 0);
    assert.deepEqual(r.links(), [FILM(949), FILM(8195)]);
  });

  test('a page the Apple TV refuses is said, and nothing is pressed', async () => {
    const r = rig({ pace: PACE });
    up(r);
    r.world.openUrl = { error: 'Zuno is not installed on Living Room', unsure: false };
    await assert.rejects(byPage(r.zuno), /not installed/);
    await pause(400);
    assert.deepEqual(r.sent('command'), []);
    assert.deepEqual(r.lines('problem'), ['Zuno is not installed on Living Room']);
  });

  test('one the Apple TV never confirmed is carried on with', async () => {
    const r = rig({ pace: PACE });
    up(r);
    television(r, [{}]);
    r.world.openUrl = { error: 'The Apple TV did not answer', unsure: true };
    assert.equal((await byPage(r.zuno)).confirmed, false);
    await until('OK is pressed', () => oks(r) === 1);
  });

  test('an OK the Apple TV would not take is said, and that is the end of it', async () => {
    const r = rig({ pace: PACE });
    up(r);
    r.world.command = (device, op) => (op === 'select' ? 'The Apple TV did not answer' : null);
    await byPage(r.zuno);
    await until('it is said', () => r.lines('problem').length > 0);
    await pause(500);
    assert.deepEqual(r.lines('problem'), ['OK could not be pressed on Living Room, so Heat was not started: The Apple TV did not answer']);
    assert.equal(oks(r), 1);
    assert.deepEqual(r.links(), [FILM(949)]);
  });

  test('a title started again for its audio is stopped, and started from its page again', async () => {
    const r = rig({ pace: PACE });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    // Started again, it is at the beginning: where it was is a seek owed to it.
    television(r, [{ tv: { elapsed: 0 } }]);
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '502' }, 'page');
    await until('it is playing again, where it was', () => r.sent('seek').length === 1, 4_000);
    const order = r.calls.filter((call) => call[0] !== 'apps').map((call) => (call[0] === 'openUrl' ? 'link' : call[0] === 'seek' ? 'seek' : call[2]));
    assert.deepEqual(order, ['menu', 'link', 'select', 'seek']);
    assert.deepEqual(r.links(), [FILM(949)]);
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 100]]);
  });

  test('stopped, nothing more is pressed and nothing more is sent', async () => {
    const r = rig({ pace: { ...PACE, page: 100 } });
    up(r);
    await byPage(r.zuno);
    r.zuno.stop();
    await pause(400);
    assert.deepEqual(r.sent('command'), []);
    assert.deepEqual(r.links(), [FILM(949)]);
  });

  /*
   * A panel is told that a title is on its way (`starting`), from the first
   * step of starting it to the last. A remote that is open for the Apple TV
   * waits on it: what is playing meanwhile is what was on before, and the
   * stop that makes way for the title is not the end of anything.
   */
  /** Every reading that was pushed, as what it said was on its way and what it said was playing. */
  const told = (r) => r.lives.map((live) => {
    const player = live.players.find((one) => one.id === 'atv:living');
    return { starting: player.starting, playing: player.playing?.item.title ?? null, links: live.activity.filter((line) => line.kind === 'link').length };
  });

  test('a panel is told a title is on its way from before the first step until it is seen playing', async () => {
    const r = rig({ pace: PACE });
    up(r);
    television(r, [{}]);
    assert.equal(r.player().starting, null);
    // What panels had last been told each time a link went to the Apple TV.
    const toldWhenSent = [];
    r.world.openUrl = () => {
      toldWhenSent.push(r.lives.at(-1)?.players.find((one) => one.id === 'atv:living')?.starting?.title ?? null);
      return { error: null, unsure: false };
    };
    const asked = Date.now();
    await byPage(r.zuno);
    assert.deepEqual(toldWhenSent, ['Heat'], 'told before its page was sent, which here is the first step');
    const starting = r.player().starting;
    assert.equal(starting?.title, 'Heat');
    assert.ok(starting.at >= asked && starting.at <= Date.now(), 'since when it was asked for');
    await until('it is playing, and no longer on its way', () => r.playing()?.item.title === 'Heat' && r.player().starting === null);

    const said = told(r);
    const from = said.findIndex((reading) => reading.starting !== null);
    assert.equal(said[from].links, 0, 'said before anything was sent for it');
    const to = said.findIndex((reading, index) => index > from && reading.starting === null);
    assert.ok(said.slice(from, to).every((reading) => reading.starting.title === 'Heat' && reading.starting.at === starting.at));
    // Never "nothing on its way" and nothing playing at once: a remote that saw that would close.
    assert.equal(said[to].playing, 'Heat', 'it is let go of only once it is what is playing');
    assert.ok(said.slice(to).every((reading) => reading.starting === null));
  });

  test('on an Apple TV Zuno is not up on, it is told before Zuno is opened', async () => {
    const r = rig({ pace: PACE });
    television(r, [{}]);
    // What panels had last been told when Zuno was opened: the first thing sent, here.
    const toldWhenOpened = [];
    r.world.openApp = () => {
      toldWhenOpened.push(r.lives.at(-1)?.players.find((one) => one.id === 'atv:living')?.starting?.title ?? null);
      return null;
    };
    // The server has only just been asked what is playing, so nothing is
    // waited for before Zuno is opened: it is said because it was taken up.
    await r.zuno.refresh();
    await byPage(r.zuno);
    assert.deepEqual(toldWhenOpened, ['Heat']);
    await until('it is playing, and no longer on its way', () => r.playing()?.item.title === 'Heat' && r.player().starting === null);
  });

  test('and before what was on is stopped for it: that is not the title, and its stop is not the end', async () => {
    const r = rig({ pace: PACE });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    television(r, [RONIN]);
    await byPage(r.zuno, '101');
    await until('the film asked for is playing', () => r.playing()?.item.id === '101' && r.player().starting === null);

    const said = told(r);
    const from = said.findIndex((reading) => reading.starting !== null);
    assert.deepEqual([said[from].starting.title, said[from].playing], ['Ronin', 'Heat'], 'Heat is still on when Ronin is said to be on its way');
    const to = said.findIndex((reading, index) => index > from && reading.starting === null);
    const between = said.slice(from, to);
    assert.ok(between.some((reading) => reading.playing === null), 'Heat was stopped, and nothing was on for a moment');
    assert.ok(between.every((reading) => reading.starting.title === 'Ronin'), 'all of which was Ronin on its way');
    assert.equal(said[to].playing, 'Ronin');
  });

  test('given up on, it is not on its way any more, and why was said first', async () => {
    const r = rig({ pace: { ...PACE, follow: 100 } });
    television(r, [null]);
    await byPage(r.zuno);
    const since = r.player().starting.at;
    await until('it is given up', () => r.player().starting === null, 6_000);
    assert.equal(r.playing(), null);
    const why = r.zuno.live.activity.find((line) => line.kind === 'problem' && line.target === 'atv:living');
    assert.match(why.text, /^Heat was not seen to start after OK on its page/);
    assert.ok(why.at >= since, 'a problem of this start, which a remote says as it closes');
    // Said while it was still on its way, or with the same reading that ended it: never after.
    const ended = r.lives.findIndex((live, index) =>
      index > 0 && live.players[0].starting === null && r.lives[index - 1].players[0].starting !== null);
    assert.ok(r.lives[ended].activity.some((line) => line.text === why.text));
  });

  test('it is not on its way once something else is asked of the Apple TV, or somebody stops it', async () => {
    for (const other of [
      { kind: 'search', query: 'heat', target: 'atv:living' },
      { kind: 'open', target: 'atv:living' },
      { kind: 'control', target: 'atv:living', op: 'stop' },
    ]) {
      const r = rig({ pace: { ...PACE, page: 150 } });
      up(r);
      await byPage(r.zuno);
      assert.equal(r.player().starting?.title, 'Heat');
      await r.zuno.handle(other).catch(() => undefined);
      await until(`a panel is told so, after ${other.kind}`, () => r.player().starting === null);
      await pause(400);
      assert.equal(r.player().starting, null);
    }
  });

  test('the second of two titles asked for is the one said to be on its way', async () => {
    const r = rig({ pace: { ...PACE, page: 120 } });
    up(r);
    television(r, [RONIN]);
    await byPage(r.zuno);
    await byPage(r.zuno, '101');
    assert.equal(r.player().starting?.title, 'Ronin');
    await until('the film asked for last is playing', () => r.playing()?.item.id === '101' && r.player().starting === null);
    // The first one ending — overtaken — did not say that nothing was on its way.
    const said = told(r);
    const from = said.findIndex((reading) => reading.starting?.title === 'Ronin');
    const to = said.findIndex((reading, index) => index > from && reading.starting === null);
    assert.equal(said[to].playing, 'Ronin');
  });

  test('a page the Apple TV refuses is not a title on its way', async () => {
    const r = rig({ pace: PACE });
    up(r);
    r.world.openUrl = { error: 'Zuno is not installed on Living Room', unsure: false };
    await assert.rejects(byPage(r.zuno), /not installed/);
    assert.equal(r.player().starting, null);
    await pause(200);
    assert.equal(r.player().starting, null);
  });

  test('a title started again for its audio is on its way while it is, under its own name', async () => {
    const r = rig({ pace: PACE });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    television(r, [{ tv: { elapsed: 0 } }]);
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '502' }, 'page');
    assert.equal(r.player().starting?.title, 'Heat');
    await until('it is playing again', () => r.playing()?.item.title === 'Heat' && r.player().starting === null, 4_000);
  });

  test('a link that plays by itself is never a title on its way: nothing is carried on with after it', async () => {
    const r = rig({ pace: PACE });
    up(r);
    await r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }, 'ratingKey');
    await r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: true }, 'item');
    await pause(300);
    assert.ok(told(r).every((reading) => reading.starting === null));
  });

  test('nothing is pressed after a link that plays by itself', async () => {
    const r = rig({ pace: PACE });
    up(r);
    await r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }, 'ratingKey');
    await r.zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: true }, 'item');
    await r.zuno.handle({ kind: 'search', query: 'heat', target: 'atv:living' }, 'page');
    await pause(500);
    assert.deepEqual(r.sent('command'), []);
    assert.deepEqual(r.sent('openApp'), []);
  });
});

describe('which way a panel starts a title', () => {
  const ITEM = (id) => `zuno://item?serverID=${MACHINE}&nativeID=${id}&play=1`;
  const play = (zuno, way, more = {}) => zuno.handle({ kind: 'play', id: '101', target: 'atv:living', resume: true, ...more }, way);

  test('by the link Zuno documents for playing one, where nothing says how', async () => {
    const r = rig();
    await play(r.zuno, undefined);
    await play(r.zuno, 'sideways');
    assert.deepEqual(r.links(), ['zuno://play?ratingKey=101', 'zuno://play?ratingKey=101']);
  });

  test('by the one that names the server too, where the panel has it so', async () => {
    const r = rig();
    const sent = await play(r.zuno, 'item');
    assert.equal(sent.link, ITEM('101'));
    assert.deepEqual(r.links(), [ITEM('101')]);
  });

  test('from its page, where the panel has it so', async () => {
    const r = rig({ pace: { launch: 10, page: 5_000 } });
    assert.equal((await play(r.zuno, 'page')).link, 'zuno://movie/8195');
  });

  test('a request that says how is started that way, whatever the panel has', async () => {
    const r = rig({ pace: { launch: 10, page: 5_000 } });
    await play(r.zuno, 'item', { via: 'ratingKey' });
    await play(r.zuno, 'page', { via: 'item' });
    await play(r.zuno, 'ratingKey', { via: 'page' });
    assert.deepEqual(r.links(), ['zuno://play?ratingKey=101', ITEM('101'), 'zuno://movie/8195']);
  });

  test('a title started again for its audio goes the same way it was started', async () => {
    const r = rig();
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '502' }, 'item');
    assert.deepEqual(r.links(), [ITEM('100')]);
  });

  test('what one panel has does not stay with the Apple TV for the next', async () => {
    const r = rig({ pace: { launch: 10, page: 60 } });
    await play(r.zuno, 'page');
    await r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true });
    await pause(400);
    assert.deepEqual(r.links(), ['zuno://movie/8195', 'zuno://play?ratingKey=100']);
    assert.deepEqual(r.sent('command'), [], 'and the first panel’s OK is not pressed on what the second sent');
  });
});

describe('carrying on in another room', () => {
  test('it is started there, stopped here, and taken to where it had got to', async () => {
    const r = rig({ tvs: [LIVING, BEDROOM] });
    sessions = [session()];
    r.set('living', inZuno({ playback: 'paused', elapsed: 500 }));
    await r.zuno.refresh();
    // The stop takes: the living room lets go of it.
    r.world.command = (device, op) => {
      if (device === 'living' && op === 'menu') {
        sessions = [];
        r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
      }
      return null;
    };

    assert.deepEqual(await r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }), { kind: 'ok' });
    assert.deepEqual(r.calls.map((call) => call.slice(0, 3)), [
      ['openUrl', 'bedroom', 'zuno://play?ratingKey=100'],
      ['command', 'living', 'menu'],
    ], 'started there before it is stopped here');
    assert.equal(r.playing('atv:living'), null);

    r.set('bedroom', inZuno({ elapsed: 0 }));
    assert.deepEqual(r.sent('seek'), [['seek', 'bedroom', 500]]);
    await pause(80);
    assert.equal(asked('/status/sessions/terminate').length, 0, 'a stop that took needs nothing more');
  });

  test('a room that stopped of its own accord meanwhile is not a room that would not stop', async () => {
    const r = rig({ tvs: [LIVING, BEDROOM] });
    // Named by what Zuno publishes, with no session: the Apple TV's word is all there is.
    r.set('living', inZuno({ contentId: '100', elapsed: 500 }));
    await r.zuno.refresh();
    assert.equal(r.playing('atv:living').known, true);
    // Somebody stops the living room while the bedroom is being sent its link.
    r.world.openUrl = () => {
      r.set('living', { app: null, appId: null, playback: 'idle', title: null, contentId: null, elapsed: null, can: [] });
      return { error: null, unsure: false };
    };
    assert.deepEqual(await r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }), { kind: 'ok' });
    assert.deepEqual(r.sent('command'), [], 'there was nothing left to stop');
    assert.deepEqual(r.lines('problem'), []);
  });

  test('the other room\'s session is not taken for the one that would not stop', async () => {
    // Behind an address that is neither Apple TV's, a session is put to the one Zuno is open on.
    const elsewhere = { address: '10.0.0.1', title: 'Apple TV' };
    const r = rig({ tvs: [LIVING, BEDROOM], pace: { settle: 300 } });
    sessions = [session({ Player: elsewhere })];
    r.set('living', inZuno({ elapsed: 500 }));
    await r.zuno.refresh();
    assert.equal(r.playing('atv:living').item.id, '100');
    r.world.command = (device, op) => {
      // The living room's Zuno answers Menu with a question, and its session ends; the bedroom's
      // has begun, and the bedroom's Apple TV has not said so yet.
      if (op === 'menu') sessions = [session({ sessionKey: '9', Session: { id: 'session-9' }, viewOffset: 0, Player: elsewhere })];
      return null;
    };
    assert.deepEqual(await r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }), { kind: 'ok' });
    const looks = asked('/status/sessions').length;
    await until('the server has been looked at since the stop', () => asked('/status/sessions').length > looks);
    await pause(600);
    assert.equal(r.playing('atv:living').item.id, '100', 'which is what the living room is now shown as playing');
    assert.equal(asked('/status/sessions/terminate').length, 0, 'the film in the bedroom is not the one to end');
  });

  test('its own session, still there, is the one the server is asked to end', async () => {
    const r = rig({ tvs: [LIVING, BEDROOM], pace: { settle: 30 } });
    sessions = [session()];
    r.set('living', inZuno({ elapsed: 500 }));
    await r.zuno.refresh();
    r.world.command = (device, op) => {
      if (op === 'menu') {
        sessions = [session(), session({ sessionKey: '9', Session: { id: 'session-9' }, viewOffset: 0, Player: { address: BEDROOM.host } })];
      }
      return null;
    };
    await r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' });
    const [ended] = await until('the server is asked to end it', () => {
      const requests = asked('/status/sessions/terminate');
      return requests.length > 0 ? requests : null;
    });
    assert.equal(ended.query.sessionId, 'session-7');
    await pause(100);
    assert.equal(asked('/status/sessions/terminate').length, 1);
  });

  test('a room that will not start it leaves it playing where it was', async () => {
    const r = rig({ tvs: [LIVING, BEDROOM] });
    sessions = [session()];
    r.set('living', inZuno());
    await r.zuno.refresh();
    r.world.openUrl = { error: 'Bedroom is not answering', unsure: false };
    await assert.rejects(r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }), /Bedroom is not answering/);
    assert.deepEqual(r.sent('command'), []);
    assert.equal(r.playing('atv:living').item.id, '100');
  });

  test('only something Plex has named can be carried on, and only somewhere else', async () => {
    const r = rig({ tvs: [LIVING, BEDROOM] });
    await assert.rejects(r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }), /Nothing is playing in Zuno on Living Room/);
    r.set('living', inZuno());
    await assert.rejects(
      r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:bedroom' }),
      /Plex has not said what is playing there yet, so it cannot be carried on somewhere else/,
    );
    await assert.rejects(r.zuno.handle({ kind: 'move', from: 'atv:living', to: 'atv:living' }), /It is already playing there/);
    await assert.rejects(r.zuno.handle({ kind: 'move', from: 'atv:living' }), /Choose an Apple TV/);
    assert.equal(r.calls.length, 0);
  });
});

describe('sleep timers', () => {
  const sleep = (zuno, after) => zuno.handle({ kind: 'sleep', target: 'atv:living', after });

  test('only a length of time, the end, or nothing can be asked for', async () => {
    const { zuno, set } = rig();
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    for (const bad of [0, -5, 1.5, 721, '30', NaN, Infinity, undefined, {}, 'soon']) {
      await assert.rejects(sleep(zuno, bad), /Not a length of time/);
    }
    assert.equal(zuno.live.players[0].sleep, null);
  });

  test('there has to be something playing, and for "the end" Plex has to have said what', async () => {
    const { zuno, set } = rig();
    await assert.rejects(sleep(zuno, 30), /Nothing is playing in Zuno on Living Room/);
    await assert.rejects(sleep(zuno, 'end'), /Nothing is playing in Zuno on Living Room/);
    assert.deepEqual(await sleep(zuno, null), { kind: 'ok' }, 'taking off a timer that is not there is not a failure');
    set('living', inZuno());
    await assert.rejects(sleep(zuno, 'end'), /Plex has not said what is playing there yet, so there is no end to wait for/);
    assert.deepEqual(await sleep(zuno, 30), { kind: 'ok' }, 'a length of time needs no title');
  });

  test('a timer is shown to every panel, and taken off again', async () => {
    const { zuno, set, lives, player } = rig();
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    const before = Date.now();
    await sleep(zuno, 30);
    assert.equal(player().sleep.kind, 'time');
    assert.ok(Math.abs(player().sleep.at - (before + 30 * 60_000)) < 2_000);
    assert.equal(lives.at(-1).players[0].sleep.kind, 'time', 'told at once, not at the next look');
    await sleep(zuno, 'end');
    assert.deepEqual(player().sleep, { kind: 'end' });
    await sleep(zuno, null);
    assert.equal(player().sleep, null);
    assert.equal(lives.at(-1).players[0].sleep, null);
  });

  test('a timer keeps it looking with no panel connected', async () => {
    const { zuno, set, world } = rig();
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    await sleep(zuno, 30);
    world.watching = false;
    zuno.start();
    const before = asked('/status/sessions').length;
    await until('it still looks', () => asked('/status/sessions').length > before + 1);
    await sleep(zuno, null);
    await pause(100);
    const quiet = asked('/status/sessions').length;
    await pause(200);
    assert.equal(asked('/status/sessions').length, quiet);
  });

  test('a timer for the end of this is not set off by the server missing a poll', async () => {
    const { zuno, set, sent, player, playing } = rig({ pace: { stale: 500 } });
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    set('living', inZuno({ title: 'The Target', elapsed: 600, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    sessionsDown = true;
    await pause(700);
    await zuno.refresh();
    assert.equal(playing().known, false, 'the server is no longer saying which title this is');
    assert.equal(playing().item.id, '');
    await zuno.refresh();
    await pause(30);
    assert.deepEqual(sent('command'), [], 'which is not the episode having ended');
    assert.deepEqual(player().sleep, { kind: 'end' });
    // The server answers again, with the same episode: still nothing.
    sessionsDown = false;
    await zuno.refresh();
    await pause(30);
    assert.deepEqual(sent('command'), []);
    assert.deepEqual(player().sleep, { kind: 'end' });
  });

  test('going on to the next episode is the end that was meant', async () => {
    const { zuno, set, sent, player } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    set('living', inZuno({ title: 'The Target', elapsed: 600, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    sessions = [session({ ratingKey: '212', title: 'The Detail', sessionKey: '8' })];
    set('living', { title: 'The Detail', elapsed: 1, elapsedAt: Date.now(), duration: 3_500 });
    await zuno.refresh();
    await until('it is stopped', () => sent('command').length > 0);
    assert.deepEqual(sent('command'), [['command', 'living', 'menu']]);
    assert.equal(player().sleep, null);
  });

  test('a stop takes the timer off with it', async () => {
    const { zuno, set, player } = rig();
    sessions = [session()];
    set('living', inZuno());
    await zuno.refresh();
    await sleep(zuno, 30);
    await zuno.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
    assert.equal(player().sleep, null, 'not left for whatever is put on next');
  });

  test('stopped, its timers are stopped with it', async () => {
    const { zuno, set, sent } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    // A little over three seconds from the end: the timer is due in a fraction of one.
    set('living', inZuno({ title: 'The Target', elapsed: 3_596.8, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    zuno.stop();
    await pause(400);
    assert.deepEqual(sent('command'), []);
  });

  test('a timer\'s stop that does not take ends the session on the server', async () => {
    const { zuno, set, sent, lines } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    // Two seconds from the end: the timer is due at once.
    set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    const [ended] = await until('the server is asked to end it', () => {
      const requests = asked('/status/sessions/terminate');
      return requests.length > 0 ? requests : null;
    });
    assert.deepEqual(sent('command'), [['command', 'living', 'menu']], 'the stop was sent first');
    assert.deepEqual(ended.query, { sessionId: 'session-7', reason: 'Stopped from the panel' });
    await until('it is written down', () => lines('key').some((line) => /the Plex server was asked to end the session/.test(line)));
    await pause(100);
    assert.equal(asked('/status/sessions/terminate').length, 1, 'once');
  });

  // The bridge loses the Apple TV while Zuno plays on: the server's word for where it is — two seconds from the end — is all there is.
  const lost = { reachable: false, app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] };

  test('a timer that goes off while the Apple TV is not answering has the server end its session, with no key sent', async () => {
    const { zuno, set, sent, lines, player } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target', viewOffset: 3_598_000 })];
    set('living', inZuno({ title: 'The Target', elapsed: 3_500, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    set('living', lost);
    const [ended] = await until('the server is asked to end it', () => {
      const requests = asked('/status/sessions/terminate');
      return requests.length > 0 ? requests : null;
    });
    assert.deepEqual(ended.query, { sessionId: 'session-7', reason: 'Stopped from the panel' });
    assert.deepEqual(sent('command'), [], 'there was nothing to send a key to');
    assert.match(lines('problem')[0], /^No stop could be sent to Zuno: Living Room is not answering/);
    await until('it is written down', () => lines('key').some((line) => /The Plex server was asked to end the session instead/.test(line)));
    assert.equal(player().sleep, null);
  });

  test('and when the server will not end it either, that is said too', async () => {
    const { zuno, set, sent, lines } = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target', viewOffset: 3_598_000 })];
    set('living', inZuno({ title: 'The Target', elapsed: 3_500, duration: 3_600 }));
    await zuno.refresh();
    terminateStatus = 403;
    await sleep(zuno, 'end');
    set('living', lost);
    await until('it is written down', () => lines('problem').some((line) => /The Plex server would not end the session either/.test(line)));
    assert.deepEqual(sent('command'), []);
    assert.ok(lines('problem').some((line) => /^No stop could be sent to Zuno/.test(line)));
  });

  test('so does one of a session that is only taken to be this Apple TV\'s, when it is the one that was there before', async () => {
    const r = rig();
    // From an address that is not the Apple TV's: put to it as the only one Zuno is open on.
    sessions = [session({ ratingKey: '211', title: 'The Target', Player: { address: '10.0.0.1', title: 'Apple TV' } })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await r.zuno.refresh();
    await sleep(r.zuno, 'end');
    const [ended] = await until('the server is asked to end it', () => {
      const requests = asked('/status/sessions/terminate');
      return requests.length > 0 ? requests : null;
    });
    assert.equal(ended.query.sessionId, 'session-7');
  });

  test('on to something else by then, it is not what was stopped, and is left alone', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await r.zuno.refresh();
    r.world.command = () => {
      // The next episode has begun, in the same session.
      sessions = [session({ ratingKey: '212', title: 'The Detail', viewOffset: 0 })];
      r.set('living', { title: 'The Detail', elapsed: 0, elapsedAt: Date.now(), duration: 3_500 });
      return null;
    };
    await sleep(r.zuno, 'end');
    await until('it is stopped', () => r.sent('command').length > 0);
    await until('the next one is seen there', () => r.playing()?.item.id === '212');
    await pause(150);
    assert.equal(asked('/status/sessions/terminate').length, 0);
  });

  test('Zuno saying it has finished is a stop that took, whatever the server still lists', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await r.zuno.refresh();
    r.world.command = () => {
      r.zuno.heard({ event: 'finished', title: 'The Target' }, { address: LIVING.host, hint: null });
      return null;
    };
    await sleep(r.zuno, 'end');
    await until('it is stopped', () => r.sent('command').length > 0);
    await pause(200);
    assert.equal(asked('/status/sessions/terminate').length, 0);
  });

  test('a server that has not answered since the stop is not asked to end what it listed before it', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await r.zuno.refresh();
    r.world.command = () => {
      sessionsDown = true;
      return null;
    };
    await sleep(r.zuno, 'end');
    await until('it is stopped', () => r.sent('command').length > 0);
    await pause(200);
    assert.equal(r.playing().item.id, '211', 'the list from before the stop still stands');
    assert.equal(asked('/status/sessions/terminate').length, 0);
  });

  test('a server that will not end it is said, and nothing more is done', async () => {
    const { zuno, set, lines } = rig();
    terminateStatus = 403;
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    await until('it is said', () => lines('problem').length > 0);
    assert.match(lines('problem')[0], /the Plex server would not end the session \(Plex answered HTTP 403\)\. It may want Plex Pass\./);
    assert.ok(!lines('problem')[0].includes('127.0.0.1'));
  });

  test('nor is where the server is, when it is the server that cannot be reached', async () => {
    const { zuno, set, lines } = rig();
    terminateStatus = 0;
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await zuno.refresh();
    await sleep(zuno, 'end');
    await until('it is said', () => lines('problem').length > 0);
    assert.match(lines('problem')[0], /would not end the session \(Plex is not answering at its address/);
    assert.ok(!lines('problem')[0].includes('127.0.0.1'));
    assert.ok(lines('problem')[0].length <= 160);
  });

  test('a stop that took is left alone', async () => {
    const r = rig();
    sessions = [session({ ratingKey: '211', title: 'The Target' })];
    r.set('living', inZuno({ title: 'The Target', elapsed: 3_598, duration: 3_600 }));
    await r.zuno.refresh();
    r.world.command = () => {
      sessions = [];
      r.set('living', { app: null, appId: null, playback: 'idle', title: null, elapsed: null, can: [] });
      return null;
    };
    await sleep(r.zuno, 'end');
    await until('it is stopped', () => r.sent('command').length > 0);
    await pause(120);
    assert.equal(asked('/status/sessions/terminate').length, 0);
  });
});

describe('the check', () => {
  const check = async (zuno) => {
    const result = await zuno.handle({ kind: 'check', target: 'atv:living' });
    assert.equal(result.kind, 'check');
    return Object.fromEntries(result.rows.map((row) => [row.label, row]));
  };

  test('everything in order says so, row by row, and changes nothing', async () => {
    const { zuno, set, calls } = rig();
    sessions = [session()];
    set('living', inZuno({ contentId: '100' }));
    zuno.heard({ event: 'playing', title: 'Heat', profile: 'Alex' }, { address: LIVING.host, hint: null });
    const result = await zuno.handle({ kind: 'check', target: 'atv:living' });
    assert.deepEqual(result.rows.map((row) => [row.label, row.ok]), [
      ['Apple TV', true],
      ['Zuno on it', true],
      ['What Zuno answers to', true],
      ['Plex server', true],
      ["Plex's session", true],
      ['Webhook', true],
    ]);
    const rows = Object.fromEntries(result.rows.map((row) => [row.label, row.detail]));
    assert.match(rows['Apple TV'], /Answering and paired; awake\. The app playing is Zuno\./);
    assert.match(rows['What Zuno answers to'], /Zuno takes play, pause, seek, skip_forward, skip_backward\. It publishes "100"/);
    assert.match(rows['Plex server'], /^Attic · 1\.40\.0 answered\. Item links name it as abc123machine\.$/);
    assert.match(rows["Plex's session"], /^Zuno on "Living Room Apple TV", matched by its address, playing as erik \(Zuno's webhook says the profile is Alex\)\./);
    assert.match(rows["Plex's session"], /saved for the Plex account PLEX_TOKEN belongs to; they reach Zuno only when its profile is that account\.$/);
    assert.match(rows.Webhook, /let in from this Apple TV's own address, 192\.168\.1\.40\./);
    assert.match(rows.Webhook, /reverse proxy or Docker bridge networking/);
    assert.match(rows.Webhook, /Last heard \d+ s ago: Zuno says "Heat" is playing\./);
    assert.deepEqual(calls, [['apps', 'living']], 'nothing was sent to the Apple TV but the question');
    assert.ok(seen.every((request) => request.method === 'GET'));
  });

  test('the Plex row is about now: a server that answered before and does not now, fails', async () => {
    const { zuno } = rig();
    assert.equal((await check(zuno))['Plex server'].ok, true);
    serverDown = true;
    const rows = await check(zuno);
    assert.equal(rows['Plex server'].ok, false);
    assert.match(rows['Plex server'].detail, /Plex answered HTTP 503/);
    assert.equal(rows["Plex's session"].ok, null);
    assert.match(rows["Plex's session"].detail, /did not answer/);
    sessionsDown = true;
    serverDown = false;
    assert.equal((await check(zuno))['Plex server'].ok, false, 'and so does one that answers everything but this');
  });

  test('an Apple TV that is away, unpaired or asleep is said to be', async () => {
    const { zuno, set, states } = rig();
    set('living', { reachable: false, error: 'Connection refused' });
    let row = (await check(zuno))['Apple TV'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /is not answering\. .*It last reported: Connection refused/);
    set('living', { reachable: true, paired: false, error: null });
    row = (await check(zuno))['Apple TV'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /is not paired\. Pair it in Settings/);
    set('living', { paired: true, power: 'off' });
    row = (await check(zuno))['Apple TV'];
    assert.equal(row.ok, true);
    assert.match(row.detail, /asleep — it is woken before anything is sent\. No app is playing anything\./);
    states.delete('living');
    row = (await check(zuno))['Apple TV'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /Nothing is known of Living Room yet/);
  });

  test('Zuno not installed, or apps that cannot be listed, are said with what to do', async () => {
    const { zuno, world } = rig();
    world.apps = [{ id: 'com.apple.TVSettings', name: 'Settings' }];
    let row = (await check(zuno))['Zuno on it'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /Zuno is not among the 1 apps it lists\. Install Zuno/);
    world.apps = 'This Apple TV is not paired for opening apps';
    row = (await check(zuno))['Zuno on it'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /could not be listed \(This Apple TV is not paired for opening apps\) — which is also why a link cannot be opened/);
    world.apps = () => { throw new Error('The Apple TV bridge is not running'); };
    assert.match((await check(zuno))['Zuno on it'].detail, /bridge is not running/);
  });

  test('what Zuno answers to is read when it can be, and is only information when it cannot', async () => {
    const { zuno, set, states } = rig();
    let row = (await check(zuno))['What Zuno answers to'];
    assert.deepEqual([row.ok, row.detail], [null, 'Start something in Zuno, then check again.']);
    set('living', inZuno({ can: ['play', 'pause', 'skip_forward'] }));
    row = (await check(zuno))['What Zuno answers to'];
    assert.equal(row.ok, false, 'without a seek, half the page cannot work');
    assert.match(row.detail, /Zuno takes play, pause, skip_forward\. Without a seek.*It publishes no identifier/);
    set('living', { can: [] });
    row = (await check(zuno))['What Zuno answers to'];
    assert.equal(row.ok, false);
    assert.match(row.detail, /registers for no commands at all/);
    const { can: _can, ...unread } = states.get('living');
    states.set('living', unread);
    row = (await check(zuno))['What Zuno answers to'];
    assert.equal(row.ok, null);
    assert.match(row.detail, /now-playing channel is not connected, so what Zuno answers to cannot be read/);
  });

  test('a session that was not put to this Apple TV is listed, so the mismatch can be seen', async () => {
    const { zuno } = rig({ tvs: [LIVING, BEDROOM] });
    sessions = [session({ Player: { address: '10.9.9.9', title: 'Den' } }), session({ sessionKey: '9', Player: { product: 'Plex Web', address: '10.9.9.8', title: 'Chrome' } })];
    const row = (await check(zuno))["Plex's session"];
    assert.equal(row.ok, null);
    assert.match(row.detail, /^None is matched to this Apple TV\. The server lists: Zuno on "Den", Plex Web on "Chrome"\./);
    assert.match(row.detail, /they reach Zuno only when its profile is that account\.$/);
    sessions = [];
    assert.match((await check(zuno))["Plex's session"].detail, /^None: the server lists nothing playing\./);
  });

  test('the webhook row says what lets a call in, and whether this Apple TV\'s ever can be', async () => {
    const byName = { ...LIVING, host: 'living-room.local' };
    const named = rig({ tvs: [byName] });
    let row = (await check(named.zuno)).Webhook;
    assert.equal(row.ok, false);
    assert.match(row.detail, /configured by name \(living-room\.local\), which no call's address equals\. Set ZUNO_WEBHOOK_TOKEN/);
    assert.match(row.detail, /Nothing has been heard from Zuno here since the backend started/);

    const byToken = rig({ tvs: [byName], token: HOOK });
    row = (await check(byToken.zuno)).Webhook;
    assert.equal(row.ok, null, 'nothing is wrong, and nothing has been heard yet');
    assert.match(row.detail, /let in by the token: ZUNO_WEBHOOK_TOKEN/);
    assert.ok(!row.detail.includes(HOOK));
    assert.equal(byToken.zuno.live.webhook, 'token');

    // A call nobody could place: its device name is the clue.
    const two = rig({ tvs: [LIVING, BEDROOM], token: HOOK });
    assert.equal(two.zuno.heard({ event: 'playing', title: 'Heat', device: 'Den' }, { address: '172.17.0.1', hint: null }), true);
    row = (await check(two.zuno)).Webhook;
    assert.match(row.detail, /could not be put to any Apple TV: it named its device "Den"\./);
    assert.deepEqual(two.zuno.live.activity.map((line) => [line.kind, line.target, line.text]), [
      ['heard', null, 'Zuno on "Den" says "Heat" is playing'],
    ]);
    assert.equal(two.zuno.live.players.every((player) => player.playing === null && player.heardAt === null), true);
  });
});

describe('trying a seek or a skip', () => {
  const attempt = async (zuno, what) => {
    const result = await zuno.handle({ kind: 'try', target: 'atv:living', what });
    assert.equal(result.kind, 'tried');
    return result.row;
  };

  test('a seek that moves the position is seen to', async () => {
    const r = rig();
    r.set('living', inZuno({ elapsed: 723, playback: 'paused' }));
    r.world.seek = (device, seconds) => {
      r.set('living', { elapsed: seconds, elapsedAt: Date.now() });
      return null;
    };
    assert.deepEqual(await attempt(r.zuno, 'seek'), { label: 'Seek', ok: true, detail: 'Zuno moved from 12:03 to 12:33' });
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 753]]);
    assert.deepEqual(r.lines('seen'), ['Tried a seek: Zuno moved from 12:03 to 12:33']);
  });

  test('simply playing on is not having moved', async () => {
    const r = rig({ pace: { attempt: 150 } });
    r.set('living', inZuno({ elapsed: 723 }));
    // The Apple TV reports again, a little later, exactly where playing took it.
    r.world.seek = () => {
      setTimeout(() => r.set('living', { elapsed: 723.06, elapsedAt: Date.now() }), 60);
      return null;
    };
    const row = await attempt(r.zuno, 'seek');
    assert.deepEqual([row.ok, row.detail], [false, "The Apple TV took it, but Zuno's position did not move"]);
    assert.deepEqual(r.lines('problem'), ["Tried a seek: The Apple TV took it, but Zuno's position did not move"]);
  });

  test('a seek that moves it a few seconds has not gone where it was sent', async () => {
    const r = rig({ pace: { attempt: 100 } });
    r.set('living', inZuno({ elapsed: 723, playback: 'paused' }));
    r.world.seek = () => {
      r.set('living', { elapsed: 733, elapsedAt: Date.now() });
      return null;
    };
    assert.equal((await attempt(r.zuno, 'seek')).ok, false);
  });

  test('a skip that goes as far as Zuno is set to, not as far as was asked, still counts', async () => {
    const r = rig();
    r.set('living', inZuno({ elapsed: 100, playback: 'paused' }));
    r.world.skipBy = () => {
      r.set('living', { elapsed: r.states.get('living').elapsed + 10, elapsedAt: Date.now() });
      return null;
    };
    assert.deepEqual(await attempt(r.zuno, 'skip'), {
      label: 'Skip forward', ok: true, detail: 'Zuno skipped 10 s (its own Skip Forward setting, not the 30 asked)',
    });
    assert.deepEqual(r.sent('skipBy'), [['skipBy', 'living', 30]]);

    r.world.skipBy = () => {
      r.set('living', { elapsed: r.states.get('living').elapsed + 30, elapsedAt: Date.now() });
      return null;
    };
    assert.equal((await attempt(r.zuno, 'skip')).detail, 'Zuno skipped 30 s');
  });

  test('a skip that does not move it has not worked', async () => {
    const r = rig({ pace: { attempt: 100 } });
    r.set('living', inZuno({ elapsed: 100, playback: 'paused' }));
    const started = Date.now();
    const row = await attempt(r.zuno, 'skip');
    assert.equal(row.ok, false);
    assert.ok(Date.now() - started >= 90, 'it was given the time to show');
  });

  test('with no position to watch, it is sent and cannot be told', async () => {
    const r = rig();
    sessions = [session({ Player: { state: 'paused' } })];
    await r.zuno.refresh();
    const row = await attempt(r.zuno, 'seek');
    assert.equal(row.ok, null);
    assert.match(row.detail, /reports no position for Zuno, so it cannot be told from here\. Did the picture jump\?/);
    assert.deepEqual(r.sent('seek'), [['seek', 'living', 130]], 'from where the server has it');
  });

  test('a refusal is the answer, and nothing playing is not tried at all', async () => {
    const r = rig();
    await assert.rejects(r.zuno.handle({ kind: 'try', target: 'atv:living', what: 'seek' }), /Nothing is playing in Zuno on Living Room/);
    r.set('living', inZuno());
    r.world.seek = 'Seeking needs the Apple TV to be paired for AirPlay';
    assert.deepEqual(await attempt(r.zuno, 'seek'), { label: 'Seek', ok: false, detail: 'Seeking needs the Apple TV to be paired for AirPlay' });
  });
});

describe('switched off', () => {
  test('it refuses everything, believes nobody and asks nothing', async () => {
    for (const options of [{ enabled: false }, { plex: false }]) {
      const { zuno, calls, lives, set } = rig(options);
      assert.equal(zuno.enabled, false);
      assert.deepEqual(zuno.live, { players: [], activity: [], webhook: 'address' });
      zuno.start();
      zuno.poke();
      set('living', inZuno());
      for (const req of [
        { kind: 'play', id: '100', target: 'atv:living', resume: true },
        { kind: 'check', target: 'atv:living' },
        { kind: 'open', target: 'atv:living' },
        null,
      ]) {
        await assert.rejects(zuno.handle(req), /^Error: Zuno is not switched on\. Set ZUNO_ENABLED=true beside PLEX_URL and PLEX_TOKEN\.$/);
      }
      assert.equal(zuno.admits(undefined, LIVING.host), false);
      assert.equal(zuno.heard({ event: 'playing' }, { address: LIVING.host, hint: null }), false);
      assert.deepEqual(await zuno.refresh(), { players: [], activity: [], webhook: 'address' });
      await pause(120);
      zuno.stop();
      assert.equal(seen.length, 0);
      assert.equal(calls.length, 0);
      assert.equal(lives.length, 0);
    }
  });

  test('switched on, it says which of the two lets the webhook in', () => {
    assert.equal(rig().zuno.enabled, true);
    assert.equal(rig().zuno.live.webhook, 'address');
    assert.equal(rig({ token: HOOK }).zuno.live.webhook, 'token');
  });
});

describe('the webhook, let in or turned away', () => {
  test('by address: only an Apple TV\'s own', () => {
    const { zuno, lines } = rig();
    assert.equal(zuno.admits(undefined, LIVING.host), true);
    assert.equal(zuno.admits(undefined, `::ffff:${LIVING.host}`), true);
    assert.deepEqual(lines('problem'), []);
    assert.equal(zuno.admits('Bearer anything', '172.17.0.1'), false);
    assert.deepEqual(lines('problem'), [
      "A webhook call from 172.17.0.1 was turned away: that is not a configured Apple TV's address. Set ZUNO_WEBHOOK_TOKEN to let calls in by token.",
    ]);
    assert.equal(zuno.live.activity[0].target, null);
  });

  test('by token: the token, whatever the address', () => {
    const { zuno, lines } = rig({ token: HOOK });
    assert.equal(zuno.admits(`Bearer ${HOOK}`, '203.0.113.5'), true);
    assert.equal(zuno.admits(undefined, LIVING.host), false);
    assert.equal(lines('problem').length, 1);
    assert.match(lines('problem')[0], /^A webhook call from 192\.168\.1\.40 was turned away: it did not carry the token\. Enter ZUNO_WEBHOOK_TOKEN/);
  });

  test('however many are turned away, and whoever by, one line a minute is written', () => {
    const { zuno, lines } = rig({ token: HOOK });
    for (let i = 1; i <= 50; i++) assert.equal(zuno.admits(`Bearer wrong-${i}`, `203.0.113.${i}`), false);
    assert.equal(zuno.admits(undefined, null), false);
    assert.equal(zuno.heard('not a body', { address: '203.0.113.99', hint: null }), false);
    assert.equal(lines('problem').length, 1);
    assert.match(lines('problem')[0], /from 203\.0\.113\.1 was/);
    assert.equal(zuno.live.activity.length, 1, 'nothing an outsider does is kept or multiplied');
  });

  test('an address is written as an address and nothing more', () => {
    const { zuno, lines } = rig({ token: HOOK });
    zuno.admits(undefined, '203.0.113.7 <b>and http://elsewhere/ more</b>\n' + 'x'.repeat(300));
    assert.ok(lines('problem')[0].length <= 160);
    assert.ok(!/[<>\n ]and|elsewhere\/|\s{2}/.test(lines('problem')[0]));
    const other = rig({ token: HOOK });
    other.zuno.admits(undefined, null);
    assert.match(other.lines('problem')[0], /from an address that could not be read was turned away/);
  });

  test('a body that is not a call is said, once, and is not one', () => {
    const { zuno, lines } = rig();
    for (const bad of [null, undefined, 'playing', 7, [], [{ event: 'playing' }]]) {
      assert.equal(zuno.heard(bad, { address: LIVING.host, hint: 'playing' }), false);
    }
    assert.deepEqual(lines('problem'), ['Zuno called, but what it sent could not be read']);
    assert.equal(zuno.live.players[0].heardAt, null);
  });

  test('it never throws, whatever it is handed', () => {
    const { zuno } = rig();
    const hostile = { get event() { throw new Error('boom'); } };
    assert.equal(zuno.heard(hostile, { address: LIVING.host, hint: null }), false);
    assert.equal(zuno.heard({ event: 'playing' }, null), true);
    assert.equal(zuno.heard({ event: 'playing' }, { address: 7, hint: {} }), true);
  });

  test('a start and a finish are told to the Plex page; a pause is not', () => {
    const { zuno, world } = rig();
    const from = { address: LIVING.host, hint: null };
    zuno.heard({ event: 'playing', title: 'Heat' }, from);
    assert.equal(world.changed, 1);
    zuno.heard({ event: 'paused', title: 'Heat' }, from);
    zuno.heard({ event: 'credits', title: 'Heat' }, from);
    assert.equal(world.changed, 1);
    zuno.heard({ event: 'finished', title: 'Heat' }, from);
    assert.equal(world.changed, 2);
  });

  test('finished is believed over a server that still lists the session', async () => {
    const { zuno, playing, set } = rig();
    sessions = [session()];
    set('living', inZuno({ playback: 'paused' }));
    await zuno.refresh();
    assert.equal(playing().item.id, '100');
    zuno.heard({ event: 'finished', title: 'Heat' }, { address: LIVING.host, hint: null });
    assert.equal(playing(), null);
    await zuno.refresh();
    assert.equal(playing(), null, 'for the few seconds the server takes to notice');
    // It starts something else: that is believed again at once.
    zuno.heard({ event: 'playing', title: 'Heat' }, { address: LIVING.host, hint: null });
    assert.equal(playing().item.id, '100');
  });
});

describe('secrets', () => {
  test('nothing returned, published or logged carries the Plex token or the webhook\'s', async () => {
    const r = rig({ token: HOOK, tvs: [LIVING, BEDROOM] });
    const said = [];
    sessions = [session({ thumb: '/library/metadata/100/thumb/1', art: '/library/metadata/100/art/1' })];
    r.set('living', inZuno({ contentId: '100' }));
    said.push(await r.zuno.refresh());
    said.push(await r.zuno.handle({ kind: 'play', id: '211', target: 'atv:living', resume: false, via: 'item', audio: '521' }));
    said.push(await r.zuno.handle({ kind: 'show', id: '100', target: 'atv:bedroom' }));
    said.push(await r.zuno.handle({ kind: 'check', target: 'atv:living' }));
    said.push(await r.zuno.handle({ kind: 'control', target: 'atv:living', op: 'pause' }));
    said.push(await r.zuno.handle({ kind: 'try', target: 'atv:living', what: 'skip' }).catch((error) => String(error)));
    r.zuno.admits(`Bearer ${HOOK}x`, '203.0.113.9');
    r.zuno.admits(`Bearer ${HOOK}`, '203.0.113.9');
    r.zuno.heard({ event: 'playing', title: 'Heat', device: 'Living Room' }, { address: '203.0.113.9', hint: null });
    serverDown = true;
    said.push(await r.zuno.handle({ kind: 'check', target: 'atv:living' }));
    said.push(await r.zuno.handle({ kind: 'play', id: '100', target: 'atv:living', resume: true }).catch((error) => String(error)));
    said.push(await r.zuno.refresh());
    said.push(r.lives);
    said.push(r.calls);

    const everything = JSON.stringify(said);
    assert.match(everything, /"art":"\/[^"]+"/, 'there was artwork to leak a token through');
    for (const secret of [TOKEN, HOOK]) {
      assert.ok(!everything.includes(secret), 'in what a panel is sent');
      assert.ok(!logged.join('\n').includes(secret), 'in the log');
    }
    assert.ok(logged.length > 0, 'and the log was being listened to');
    // Nor where the Plex server is, in the list every panel shows.
    assert.ok(r.zuno.live.activity.every((line) => !line.text.includes('127.0.0.1')));
    assert.ok(r.zuno.live.activity.every((line) => line.text.length <= 160));
  });
});
