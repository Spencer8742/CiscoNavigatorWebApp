import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';

/**
 * Plex: browsing a Plex Media Server, sending what was picked to a player —
 * a configured Apple TV (opened into Plex first) or any other Plex player the
 * server or plex.tv knows about — and then being that player's remote.
 *
 * Three fakes stand in for the three parties: the server, plex.tv and a
 * player listening on its Companion port. The Apple TV bridge and the SSH
 * runner are stubs that record what they were asked to do.
 */

const { PlexClient, MediaArt, SleepTimers, parseTimelines } = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));

const TOKEN = 'plex-secret-token';
const MACHINE = 'server-machine-id';

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

let pms;
let plexTv;
let player;
let realPlayer;
const seen = {
  queues: [], commands: [], relayed: [], reports: [], metaQueries: [], atPlayers: [], realCommands: [],
  listings: [], parts: [], searches: [], frames: [], subtitleSearches: [], subtitleFetches: [], letters: [],
  shelves: [],
};
/** Whether the server's trailers library has been filling up. Changed per test. */
let trailers = false;
/** Whether anything is part-watched. Changed per test. */
let deckEmpty = false;
/** Whether the server has fetched the subtitle that was asked for: the pilot then lists one more. */
let fetchedSubtitle = false;
let pmsUrl;
let playerPort;
/** What plex.tv lists. Changed per test. */
let resources = [];
/** Whether the server hands out transient tokens, as servers since 2016 do. */
let issuesTokens = true;
/** What the server says is being played. Changed per test. */
let sessions = [];
/**
 * What the player at `playerPort` says it is doing: the attributes of its
 * video timeline, or null for nothing playing. `silent` makes it refuse the
 * question, as a Plex app that does not offer remote control does.
 */
const playing = { video: null, silent: false, obeys: false };

const PILOT = {
  state: 'playing', time: '720000', duration: '1800000', ratingKey: '50', key: '/library/metadata/50',
  containerKey: '/playQueues/78', playQueueItemID: '1', machineIdentifier: MACHINE,
  controllable: 'playPause,stop,seekTo,skipNext,skipPrevious,audioStream,subtitleStream',
  audioStreamID: '71', subtitleStreamID: '77',
};

function timelineXml(video) {
  const attrs = (o) => Object.entries(o).map(([k, v]) => `${k}="${v}"`).join(' ');
  return '<?xml version="1.0"?><MediaContainer commandID="1" location="fullScreenVideo">'
    + '<Timeline type="music" state="stopped"/>'
    + `<Timeline type="video" ${attrs(video ?? { state: 'stopped' })}/>`
    + '<Timeline type="photo" state="stopped"/></MediaContainer>';
}

/** A Plex player: answers who it is, records every command and every token it is sent. */
function fakePlayer(commands, mine = false) {
  return listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.atPlayers.push({ path: url.pathname, header: req.headers['x-plex-token'] ?? null, query: url.searchParams.get('token') });
    if (url.pathname === '/resources') {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end('<MediaContainer><Player title="Living Room" machineIdentifier="atv-plex-id" product="Plex for Apple TV" /></MediaContainer>');
      return;
    }
    if (url.pathname === '/player/timeline/poll') {
      if (!mine || playing.silent) {
        res.writeHead(mine ? 404 : 200, { 'content-type': 'text/xml' });
        res.end(mine ? '' : timelineXml(null));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end(timelineXml(playing.video));
      return;
    }
    if (url.pathname.startsWith('/player/playback/') || url.pathname.startsWith('/player/mirror/')) {
      commands.push({
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        target: req.headers['x-plex-target-client-identifier'],
        token: req.headers['x-plex-token'] ?? null,
      });
      // A player that switches subtitles when told says so in its next timeline.
      if (mine && playing.obeys && playing.video && url.searchParams.get('subtitleStreamID')) {
        playing.video = { ...playing.video, subtitleStreamID: url.searchParams.get('subtitleStreamID') };
      }
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

before(async () => {
  player = await fakePlayer(seen.commands, true);
  playerPort = player.address().port;
  // The same player as plex.tv lists it, for a GDM entry that claims its id.
  realPlayer = await fakePlayer(seen.realCommands);

  pms = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    // A picture is fetched with the token in its address, as Plex's own apps do.
    if ((req.headers['x-plex-token'] ?? url.searchParams.get('X-Plex-Token')) !== TOKEN) return json(res, {}, 401);
    const frame = /^\/library\/parts\/950\/indexes\/sd\/(\d+)$/.exec(url.pathname);
    if (frame) {
      seen.frames.push(frame[1]);
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
    switch (url.pathname) {
      case '/library/metadata/50/subtitles':
        if (req.method === 'PUT') {
          seen.subtitleFetches.push(Object.fromEntries(url.searchParams));
          // The server answers at once and fetches afterwards.
          if (url.searchParams.get('key') === '/library/streams/ondemand/abc') setTimeout(() => { fetchedSubtitle = true; }, 30);
          res.writeHead(200);
          return res.end();
        }
        seen.subtitleSearches.push(Object.fromEntries(url.searchParams));
        return json(res, { MediaContainer: { Stream: [
          { key: '/library/streams/ondemand/abc', streamType: 3, codec: 'srt', language: 'English', languageCode: 'eng',
            title: 'Bobs.Show.S01E01.1080p.WEB', providerTitle: 'OpenSubtitles', score: 12 },
          { key: '/library/streams/ondemand/def', streamType: 3, codec: 'srt', language: 'English', languageCode: 'eng',
            title: 'Bobs.Show.S01E01.SDH', providerTitle: 'OpenSubtitles', hearingImpaired: 1 },
          { streamType: 3, title: 'No key, so nothing to fetch' },
        ] } });
      case '/':
        return json(res, { MediaContainer: { machineIdentifier: MACHINE, friendlyName: 'Basement' } });
      case '/library/sections':
        return json(res, { MediaContainer: { Directory: [
          { key: '1', title: 'Films', type: 'movie' },
          { key: '2', title: 'TV', type: 'show' },
          { key: '3', title: 'Holiday Photos', type: 'photo' },
          { key: '4', title: 'Music', type: 'artist' },
          { key: '5', title: 'Trailers', type: 'movie' },
        ] } });
      case '/library/onDeck':
        if (deckEmpty) return json(res, { MediaContainer: { size: 0 } });
        seen.shelves.push({ path: url.pathname, size: url.searchParams.get('X-Plex-Container-Size') });
        return json(res, { MediaContainer: { Metadata: [
          // A trailer somebody stopped half-way: first in line, as Plex has it.
          ...(trailers ? [{ ratingKey: '61', type: 'movie', title: 'A Trailer', librarySectionID: 5, viewOffset: 30_000, duration: 120_000 }] : []),
          { ratingKey: '50', type: 'episode', title: 'Pilot', grandparentTitle: 'Some Show', parentIndex: 1, index: 1,
            librarySectionID: 2,
            duration: 1_800_000, viewOffset: 600_000, grandparentThumb: '/library/metadata/40/thumb/1',
            thumb: '/library/metadata/50/thumb/3',
            grandparentArt: '/library/metadata/40/art/1', summary: `  It begins.\n\n${'A long evening follows. '.repeat(40)}` },
        ] } });
      case '/library/recentlyAdded':
        seen.shelves.push({ path: url.pathname, size: url.searchParams.get('X-Plex-Container-Size') });
        // Only music was added lately, and music is not offered — unless the
        // trailers have been arriving: a shelf and a half of them, then a film.
        return json(res, { MediaContainer: { Metadata: [
          { ratingKey: '70', type: 'album', title: 'An Album' },
          ...(trailers ? [
            ...Array.from({ length: 30 }, (_, i) => ({ ratingKey: String(600 + i), type: 'movie', title: `Trailer ${i}`, librarySectionID: 5 })),
            { ratingKey: '10', type: 'movie', title: 'A Film', year: 1999, librarySectionID: '1' },
            // One that does not say where it is from: kept, rather than guessed at.
            { ratingKey: '11', type: 'movie', title: 'A Stray', year: 2001 },
          ].slice(0, Number(url.searchParams.get('X-Plex-Container-Size')) - 1) : []),
        ] } });
      case '/:/timeline':
      case '/:/scrobble':
      case '/:/unscrobble':
        seen.reports.push({
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          client: req.headers['x-plex-client-identifier'],
          device: req.headers['x-plex-device-name'],
        });
        res.writeHead(200);
        return res.end();
      case '/library/sections/1/all':
        assert.equal(url.searchParams.get('X-Plex-Container-Start'), '0');
        return json(res, { MediaContainer: { totalSize: 61, Metadata: [
          { ratingKey: '10', type: 'movie', title: 'A Film', year: 1999, duration: 5_400_000, thumb: '/library/metadata/10/thumb/9', viewCount: 1 },
        ] } });
      case '/library/metadata/10':
        seen.metaQueries.push(Object.fromEntries(url.searchParams));
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '10', type: 'movie', title: 'A Film', viewOffset: 120_000,
          year: 1999, duration: 5_400_000, tagline: 'One night only.', contentRating: 'PG-13', studio: 'Small Pictures',
          rating: 9.2, ratingImage: 'rottentomatoes://image.rating.ripe', audienceRating: 8.4, audienceRatingImage: 'imdb://image.rating',
          Genre: [{ tag: 'Drama' }, { tag: 'Mystery' }], Director: [{ tag: 'A. Director' }],
          Role: [{ tag: 'An Actor', role: 'The Lead', thumb: 'https://metadata-static.plex.tv/people/1.jpg' }, { tag: 'B. Actor' }],
          thumb: '/library/metadata/10/thumb/9',
          Media: [
            { videoResolution: '4k', videoCodec: 'hevc', bitrate: 58_000, audioChannels: 8, Part: [{ id: 901, key: '/library/parts/901/1700000000/file.mkv', Stream: [
              { id: 100, streamType: 1, DOVIPresent: true },
              { id: 201, streamType: 2, selected: true, displayTitle: 'English (TrueHD 7.1)', extendedDisplayTitle: 'English (TrueHD Atmos 7.1)', channels: 8 },
              { id: 202, streamType: 2, displayTitle: 'Français (AC3 5.1)', channels: 6 },
              { id: 301, streamType: 3, displayTitle: 'English (SRT)' },
            ] }] },
            { videoResolution: '1080', videoCodec: 'h264', bitrate: 8_000, Part: [{ id: 902, key: '/library/parts/902/1700000001/file.mp4' }] },
          ],
          Extras: { Metadata: [{ ratingKey: '11', type: 'clip', subtype: 'trailer', title: 'Trailer', duration: 150_000 }] },
        }] } });
      case '/library/parts/901':
      case '/library/parts/902':
      case '/library/parts/950':
        seen.parts.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
        res.writeHead(200);
        return res.end();
      case '/library/metadata/40':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '40', type: 'show', title: "Bob's Show", year: 2020, childCount: 2,
          leafCount: 12, viewedLeafCount: 4,
          OnDeck: { Metadata: { ratingKey: '51', type: 'episode', title: 'Second', grandparentTitle: "Bob's Show", parentIndex: 1, index: 2 } } }] } });
      case '/status/sessions':
        return json(res, { MediaContainer: { size: sessions.length, Metadata: sessions } });
      case '/hubs/search':
        seen.searches.push(Object.fromEntries(url.searchParams));
        return json(res, { MediaContainer: { Hub: [
          { type: 'artist', title: 'Artists', Metadata: [{ ratingKey: '71', type: 'artist', title: 'Film Music' }] },
          { type: 'show', title: 'Shows', Metadata: [{ ratingKey: '40', type: 'show', title: "Bob's Show", year: 2020, librarySectionID: 2 }] },
          { type: 'movie', title: 'Movies', Metadata: [
            { ratingKey: '10', type: 'movie', title: 'A Film', year: 1999, librarySectionID: 1 },
            ...(trailers ? [{ ratingKey: '62', type: 'movie', title: 'A Film (Trailer)', librarySectionID: 5 }] : []),
          ] },
          { type: 'actor', title: 'Actors', Metadata: [] },
        ] } });
      case '/library/sections/2/all':
        seen.listings.push(Object.fromEntries(url.searchParams));
        return json(res, { MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: '40', type: 'show', title: "Bob's Show" }] } });
      case '/library/sections/1/firstCharacter':
      case '/library/sections/2/firstCharacter':
        seen.letters.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
        // As Plex lists them: symbols and digits first, sizes as it counts them.
        return json(res, { MediaContainer: { Directory: [
          { key: '%23', title: '#', size: 2 },
          { key: 'A', title: 'A', size: 10 },
          { key: 'B', title: 'B', size: 0 },
          { key: 'C', title: 'C', size: '49' },
          { key: 'D', size: 3 },
          { key: 'E', title: 'E', size: 'lots' },
        ] } });
      case '/library/sections/1/genre':
        return json(res, { MediaContainer: { Directory: [{ key: '5', title: 'Drama' }, { key: '../x', title: 'Bad' }, { key: '6', title: 'Mystery' }] } });
      case '/library/sections/1/collections':
        return json(res, { MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: '80', type: 'collection', title: 'The Trilogy', childCount: 3 }] } });
      case '/library/collections/80/children':
        return json(res, { MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: '10', type: 'movie', title: 'A Film', year: 1999 }] } });
      case '/playlists':
        assert.equal(url.searchParams.get('playlistType'), 'video');
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '90', type: 'playlist', title: 'Friday Night', leafCount: 2, composite: '/playlists/90/composite/1' }] } });
      case '/playlists/90':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '90', type: 'playlist', title: 'Friday Night', leafCount: 2 }] } });
      case '/playlists/90/items':
        return json(res, { MediaContainer: { totalSize: 2, Metadata: [
          { ratingKey: '10', type: 'movie', title: 'A Film', year: 1999 },
          { ratingKey: '50', type: 'episode', title: 'Pilot', grandparentTitle: "Bob's Show", parentIndex: 1, index: 1 },
        ] } });
      case '/library/metadata/60':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '60', type: 'season', title: 'Season 1' }] } });
      case '/library/metadata/61':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '61', type: 'movie', title: 'Odd',
          Media: [{ Part: [{ key: '/library/parts/1/../../clients' }] }] }] } });
      case '/security/token':
        assert.equal(url.searchParams.get('type'), 'delegation');
        if (!issuesTokens) return json(res, {}, 404);
        return json(res, { MediaContainer: { token: 'transient-abc' } });
      case '/library/metadata/50':
        seen.metaQueries.push(Object.fromEntries(url.searchParams));
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '50', type: 'episode', title: 'Pilot', viewOffset: 600_000,
          grandparentTitle: "Bob's Show", parentIndex: 1, index: 1, duration: 1_800_000,
          grandparentThumb: '/library/metadata/40/thumb/1',
          Marker: [
            { type: 'intro', startTimeOffset: 30_000, endTimeOffset: 90_000 },
            { type: 'credits', startTimeOffset: 1_700_000, endTimeOffset: 1_790_000 },
            { type: 'commercial', startTimeOffset: 500_000, endTimeOffset: 600_000 },
          ],
          Chapter: [
            { tag: 'Cold Open', startTimeOffset: 0, endTimeOffset: 30_000, thumb: '/library/media/5/chapterImages/1' },
            { startTimeOffset: 30_000, endTimeOffset: 600_000, thumb: '/library/media/5/chapterImages/2' },
            { tag: '  ', startTimeOffset: 600_000 },
          ],
          Media: [{ Part: [{ id: 950, indexes: 'sd', key: '/library/parts/902/1700000000/file.mp4', Stream: [
            { id: 70, streamType: 2, key: '/library/streams/70', selected: true, displayTitle: 'English (AAC Stereo)' },
            { id: 71, streamType: 2, displayTitle: 'Commentary (AAC Stereo)' },
            { id: 76, streamType: 3, displayTitle: 'English (embedded)' },
            { id: 77, streamType: 3, key: '/library/streams/77', displayTitle: "Bob's English (SRT)", languageCode: 'eng' },
            { id: 78, streamType: 3, key: '/elsewhere/78' },
            ...(fetchedSubtitle ? [{ id: 79, streamType: 3, key: '/library/streams/79', displayTitle: 'English (SRT External)' }] : []),
          ] }] }] }] } });
      case '/library/metadata/51':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '51', type: 'episode', title: 'Second', grandparentTitle: "Bob's Show",
          Media: [{ Part: [{ key: '/library/parts/903/1700000000/file.mp4' }] }] }] } });
      case '/playQueues':
        assert.equal(req.method, 'POST');
        seen.queues.push(Object.fromEntries(url.searchParams));
        // A continuous queue from the pilot runs on into the next episode.
        if (url.searchParams.get('playlistID')) {
          return json(res, { MediaContainer: {
            playQueueID: 79, playQueueSelectedItemID: 1, Metadata: [{ ratingKey: '10', playQueueItemID: 1 }],
          } });
        }
        if (url.searchParams.get('continuous') === '1' && url.searchParams.get('uri').endsWith('/50')) {
          return json(res, { MediaContainer: {
            playQueueID: 78, playQueueSelectedItemID: 1,
            Metadata: [
              { ratingKey: '50', playQueueItemID: 1 },
              { ratingKey: '51', title: 'Second', parentIndex: 1, index: 2, grandparentThumb: '/library/metadata/40/thumb/1', playQueueItemID: 2 },
            ],
          } });
        }
        return json(res, { MediaContainer: {
          playQueueID: 77, playQueueSelectedItemID: 2,
          Metadata: [{ ratingKey: '49', playQueueItemID: 1 }, { ratingKey: url.searchParams.get('uri').split('/').pop(), playQueueItemID: 2 }],
        } });
      case '/clients':
        return json(res, { MediaContainer: { Server: [
          { name: 'Bedroom Shield', address: '127.0.0.1', port: playerPort, machineIdentifier: 'shield-id', product: 'Plex for Android (TV)' },
        ] } });
      default:
        // The server passes a command on to a player it has heard from.
        if (url.pathname.startsWith('/player/')) {
          seen.relayed.push({ path: url.pathname, target: req.headers['x-plex-target-client-identifier'], ...Object.fromEntries(url.searchParams) });
          res.writeHead(url.pathname === '/player/timeline/poll' ? 404 : 200);
          return res.end();
        }
        return json(res, {}, 404);
    }
  });
  pmsUrl = `http://127.0.0.1:${pms.address().port}`;

  plexTv = await listen((req, res) => {
    if (req.headers['x-plex-token'] !== TOKEN) return json(res, {}, 401);
    json(res, resources);
  });
});

after(() => {
  pms.close();
  plexTv.close();
  player.close();
  realPlayer.close();
});

function client({
  appleTvs = [], power = 'on', app = 'Plex', calls = [], lives = [],
  art = new MediaArt(),
} = {}) {
  return new PlexClient({ url: pmsUrl, token: TOKEN, enabled: true }, {
    art,
    subtitlePaceMs: 20,
    appleTvs: () => appleTvs,
    appleTvStates: () => appleTvs.map((tv) => ({ id: tv.id, power, reachable: true, app, playback: 'idle' })),
    appleTvCommand: async (device, op) => { calls.push(['command', device, op]); return null; },
    onLive: (live) => lives.push(live),
    openApp: async (device, bundle) => { calls.push(['open', device, bundle]); return null; },
    plexTv: `http://127.0.0.1:${plexTv.address().port}`,
    playerPort,
    readyMs: 3_000,
  });
}

describe('browsing', () => {
  test('the front page has Continue Watching and the video libraries, and no token', async () => {
    const result = await client().handle({ kind: 'home', libraries: null });
    assert.equal(result.kind, 'home');
    assert.equal(result.server, 'Basement');
    // The shelves are what to watch. The libraries are not one of them: they
    // are the links across the top of the page. Playlists are not on it at all.
    assert.deepEqual(result.sections.map((s) => s.title), ['Continue Watching']);
    const deck = result.sections[0].items[0];
    assert.equal(deck.kind, 'episode');
    assert.equal(deck.subtitle, 'Some Show · S1 E1');
    assert.equal(deck.resume, 600);
    assert.match(deck.art, /^\/img\/art\?k=[0-9a-f]{16}$/);
    // Photos cannot be played on a TV from here, and music is not wanted on
    // this page, so neither library is offered — nor a recently added album.
    assert.deepEqual(result.libraries.map((i) => [i.id, i.kind, i.title, i.subtitle, i.browsable]), [
      ['1', 'library', 'Films', 'Movies', true],
      ['2', 'library', 'TV', 'TV Shows', true],
      ['5', 'library', 'Trailers', 'Movies', true],
    ]);
    assert.ok(!JSON.stringify(result).includes(TOKEN), 'the Plex token must never reach the panel');
  });

  test('a panel that left libraries off gets its own: their links, and shelves without the rest', async () => {
    trailers = true;
    seen.shelves.length = 0;
    try {
      const every = await client().handle({ kind: 'home', libraries: null });
      // Every library: a shelf's worth is asked for, and it is mostly trailers.
      assert.deepEqual(seen.shelves.map((s) => s.size), ['20', '20']);
      assert.equal(every.hero.title, 'A Trailer');
      assert.ok(every.sections[1].items.every((i) => i.title.startsWith('Trailer')));

      seen.shelves.length = 0;
      const mine = await client().handle({ kind: 'home', libraries: ['1', '2'] });
      assert.deepEqual(mine.libraries.map((i) => i.title), ['Films', 'TV']);
      // More than a shelf is asked for, so that what is left is not a stub.
      assert.deepEqual(seen.shelves.map((s) => s.size), ['80', '80']);
      // The trailer is not what to carry on with, nor on the shelf.
      assert.equal(mine.hero.id, '50');
      assert.deepEqual(mine.sections.map((s) => [s.title, s.items.map((i) => i.title)]), [
        ['Continue Watching', ['Pilot']],
        // Thirty trailers were added since the film was; the film is still there.
        ['Recently Added', ['A Film', 'A Stray']],
      ]);

      // The server's order, whatever order the panel listed them in; an id the
      // server does not have, or that is not an id, is nobody's library.
      const odd = await client().handle({ kind: 'home', libraries: ['99', '5', '../x', 5, '1', '1'] });
      assert.deepEqual(odd.libraries.map((i) => i.title), ['Films', 'Trailers']);
      // Every one switched off is a choice too, and not "all of them".
      const none = await client().handle({ kind: 'home', libraries: [] });
      assert.deepEqual(none.libraries, []);
      assert.deepEqual(none.sections.map((s) => [s.title, s.items.map((i) => i.title)]), [['Recently Added', ['A Stray']]]);
      assert.equal(none.hero, null);
    } finally { trailers = false; }
  });

  test('Settings is told every library, whatever the panel shows', async () => {
    const result = await client().handle({ kind: 'libraries' });
    assert.equal(result.kind, 'libraries');
    assert.deepEqual(result.libraries.map((i) => [i.id, i.title]), [['1', 'Films'], ['2', 'TV'], ['5', 'Trailers']]);
  });

  test('a page from before the libraries moved still finds them where it looks', async () => {
    // A panel on the wall is not reloaded because the backend was updated. It
    // asks without saying which libraries it has, and reads them as a section.
    const result = await client().handle({ kind: 'home' });
    assert.deepEqual(result.sections.map((s) => s.title), ['Continue Watching', 'Libraries']);
    assert.deepEqual(result.sections[1].items.map((i) => i.title), ['Films', 'TV', 'Trailers']);
  });

  test('a title carries the wide art and a paragraph for the page it opens into', async () => {
    const result = await client().handle({ kind: 'home' });
    const deck = result.sections[0].items[0];
    // An episode has no art of its own; it opens onto its show's.
    assert.match(deck.backdrop, /^\/img\/art\?k=[0-9a-f]{16}$/);
    assert.notEqual(deck.backdrop, deck.art);
    // One paragraph: whitespace collapsed, cut at a word, and marked as cut.
    assert.ok(deck.summary.startsWith('It begins. A long evening follows.'));
    assert.ok(deck.summary.length <= 361, `summary is ${deck.summary.length} characters`);
    assert.match(deck.summary, /\w…$/);
    // A library is a list, not a title.
    assert.equal(result.libraries[0].backdrop, null);
    assert.equal(result.libraries[0].summary, null);
  });

  test('the one to carry on with leads the front page, and is nobody when nothing is part-watched', async () => {
    const result = await client().handle({ kind: 'home' });
    // The first of Continue Watching, as it is on its shelf: the panel
    // decides whether to say it twice.
    assert.deepEqual(result.hero, result.sections[0].items[0]);
    assert.equal(result.hero.id, '50');
    assert.equal(result.hero.resume, 600);
    deckEmpty = true;
    try {
      const bare = await client().handle({ kind: 'home' });
      assert.equal(bare.hero, null);
      assert.ok(!bare.sections.some((section) => section.title === 'Continue Watching'));
    } finally { deckEmpty = false; }
  });

  test("an episode carries its own frame as well as its show's poster; nothing else does", async () => {
    const result = await client().handle({ kind: 'home' });
    const deck = result.sections[0].items[0];
    assert.match(deck.still, /^\/img\/art\?k=[0-9a-f]{16}$/);
    assert.notEqual(deck.still, deck.art, 'the frame is the episode, the poster the show');
    assert.notEqual(deck.still, deck.backdrop);
    // An episode Plex has no frame for says so, and the panel draws the poster.
    const list = await client().handle({ kind: 'open', id: '90', of: 'playlist' });
    assert.deepEqual(list.items.map((item) => [item.kind, 'still' in item, item.still ?? null]),
      [['movie', false, null], ['episode', true, null]]);
  });

  test('a library says how many it holds, and where each letter starts in it', async () => {
    seen.letters.length = 0;
    const list = await client().handle({ kind: 'open', id: '1', of: 'library' });
    assert.equal(list.total, 61);
    const result = await client().handle({ kind: 'letters', id: '1' });
    // Running totals of what Plex counts. A letter with nothing under it, one
    // with no name and one with no count are not letters to jump to — and
    // they move nobody else.
    assert.deepEqual(result, {
      kind: 'letters',
      letters: [{ letter: '#', offset: 0 }, { letter: 'A', offset: 2 }, { letter: 'C', offset: 12 }],
      total: 61,
    });
    assert.deepEqual(seen.letters, [{ path: '/library/sections/1/firstCharacter', query: {} }]);
  });

  test("the letters are counted under the listing's own filter, and never under a sort", async () => {
    seen.letters.length = 0;
    await client().handle({ kind: 'letters', id: '1', filter: { unwatched: true, genre: '5', sort: 'added' } });
    await client().handle({ kind: 'letters', id: '2', filter: { unwatched: true, genre: '../x' } });
    assert.deepEqual(seen.letters, [
      { path: '/library/sections/1/firstCharacter', query: { unwatched: '1', genre: '5' } },
      // A show is unwatched while any of its episodes is; a genre the panel made up is dropped.
      { path: '/library/sections/2/firstCharacter', query: { unwatchedLeaves: '1' } },
    ]);
    await assert.rejects(client().handle({ kind: 'letters', id: '../../clients' }), /Not a Plex item/);
  });

  test('a library pages, and says there is more', async () => {
    const result = await client().handle({ kind: 'open', id: '1', of: 'library' });
    assert.equal(result.kind, 'list');
    assert.equal(result.more, true);
    assert.deepEqual(result.items[0], {
      id: '10', kind: 'movie', title: 'A Film', subtitle: '1999 · 90 min', art: result.items[0].art,
      backdrop: null, summary: null,
      browsable: false, playable: true, duration: 5400, resume: null, watched: true,
    });
  });

  test('an id the panel made up is refused before anything is fetched', async () => {
    await assert.rejects(client().handle({ kind: 'open', id: '../../clients', of: 'show' }), /Not a Plex item/);
  });

  test('a panel still running the old page opens a library the old way', async () => {
    const result = await client().handle({ kind: 'open', id: '1', library: true });
    assert.equal(result.items[0].title, 'A Film');
  });
});

describe('playing', () => {
  test('targets list the Apple TVs first, and do not list one twice', async () => {
    resources = [
      { name: 'Living Room', product: 'Plex for Apple TV', clientIdentifier: 'atv-plex-id', provides: 'player,pubsub-player',
        presence: true, connections: [{ address: '10.9.9.9', port: 32500, local: true }] },
      { name: 'Phone', product: 'Plex for iOS', clientIdentifier: 'phone-id', provides: 'client,player', presence: false,
        connections: [{ address: '10.9.9.8', port: 32500, local: true }] },
    ];
    const result = await client({ appleTvs: [{ id: 'living', name: 'Living Room', host: '10.9.9.9', shortcuts: [] }] })
      .handle({ kind: 'targets' });
    assert.deepEqual(result.targets.map((t) => t.id), ['atv:living', 'plex:shield-id']);
  });

  test('a Plex player gets a play queue and a playMedia that resumes', async () => {
    seen.queues.length = 0;
    seen.commands.length = 0;
    await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true });
    assert.equal(seen.queues[0].uri, `server://${MACHINE}/com.plexapp.plugins.library/library/metadata/10`);
    assert.equal(seen.queues[0].type, 'video');
    const command = seen.commands[0];
    assert.equal(command.target, 'shield-id');
    assert.equal(command.query.key, '/library/metadata/10');
    assert.equal(command.query.offset, '120000');
    assert.equal(command.query.machineIdentifier, MACHINE);
    assert.equal(command.query.containerKey, '/playQueues/77?window=100&own=1');
    assert.equal(command.query.address, '127.0.0.1');
  });

  /*
   * A player is an address the server heard in an unauthenticated GDM
   * broadcast, spoken to in plain HTTP. Whatever answers there must not walk
   * away with the account: it gets a token that expires by itself.
   */
  test('a player is only ever sent the transient token, never PLEX_TOKEN', async () => {
    seen.commands.length = 0;
    seen.atPlayers.length = 0;
    await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true });
    const [command] = seen.commands;
    assert.equal(command.query.token, 'transient-abc', 'what it fetches the media with');
    assert.equal(command.token, 'transient-abc', 'what it is addressed with');
    assert.ok(seen.atPlayers.length > 0);
    for (const request of seen.atPlayers) {
      assert.notEqual(request.header, TOKEN, `${request.path} was sent PLEX_TOKEN in a header`);
      assert.notEqual(request.query, TOKEN, `${request.path} was sent PLEX_TOKEN in its query`);
    }
  });

  test('a server that issues no transient token sends the player none at all', async () => {
    seen.commands.length = 0;
    seen.atPlayers.length = 0;
    issuesTokens = false;
    try {
      await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true });
    } finally {
      issuesTokens = true;
    }
    const [command] = seen.commands;
    assert.equal(command.query.key, '/library/metadata/10', 'it is still told what to play');
    assert.equal(command.query.token, undefined);
    assert.equal(command.token, null);
    assert.ok(seen.atPlayers.every((r) => r.header === null && r.query === null));
  });

  test('a player claiming the id of one plex.tv lists does not get its commands', async () => {
    // The server's /clients names shield-id at `playerPort`, as any host on
    // the LAN can by sending a GDM announcement. plex.tv, which only lists
    // players signed in to the account, has it somewhere else.
    resources = [
      { name: 'Bedroom Shield', product: 'Plex for Android (TV)', clientIdentifier: 'shield-id', provides: 'player',
        presence: true, connections: [{ address: '127.0.0.1', port: realPlayer.address().port, local: true }] },
    ];
    seen.commands.length = 0;
    seen.realCommands.length = 0;
    try {
      const result = await client().handle({ kind: 'targets' });
      assert.deepEqual(result.targets.map((t) => t.id), ['plex:shield-id'], 'still listed once');
      await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true });
    } finally {
      resources = [];
    }
    assert.equal(seen.realCommands.length, 1, 'the player plex.tv vouches for is told to play');
    assert.equal(seen.commands.length, 0, 'the address from GDM is not');
  });

  test('start over sends offset 0', async () => {
    seen.commands.length = 0;
    await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: false });
    assert.equal(seen.commands[0].query.offset, '0');
  });

  test('an Apple TV is woken, opened into Plex, found on its own address, then told to play', async () => {
    seen.commands.length = 0;
    seen.atPlayers.length = 0;
    const calls = [];
    const tv = { id: 'living', name: 'Living Room', host: '127.0.0.1', shortcuts: [] };
    const result = await client({ appleTvs: [tv], power: 'off', calls })
      .handle({ kind: 'play', id: '50', target: 'atv:living', resume: true });
    assert.deepEqual(result, { kind: 'played', target: 'atv:living' });
    assert.deepEqual(calls, [['command', 'living', 'power_on'], ['open', 'living', 'com.plexapp.plex']]);
    assert.equal(seen.commands[0].target, 'atv-plex-id');
    assert.equal(seen.commands[0].query.key, '/library/metadata/50');
    // The probe that found it and the command it was sent, both transient.
    assert.deepEqual([...new Set(seen.atPlayers.map((r) => r.path))].sort(), ['/player/playback/playMedia', '/resources']);
    assert.ok(seen.atPlayers.every((r) => r.header === 'transient-abc'), JSON.stringify(seen.atPlayers));
  });

  test('an Apple TV whose Plex never answers says what to check', async () => {
    const tv = { id: 'den', name: 'Den', host: '10.255.255.1', shortcuts: [] };
    resources = [];
    await assert.rejects(
      client({ appleTvs: [tv] }).handle({ kind: 'play', id: '10', target: 'atv:den', resume: true }),
      /did not show up as a Plex player/,
    );
  });

  test('a player that is not listed is refused', async () => {
    await assert.rejects(
      client().handle({ kind: 'play', id: '10', target: 'plex:nobody', resume: true }),
      /no longer available/,
    );
  });
});

describe('search, filters and the things a library is grouped into', () => {
  test('search answers in shelves of what can be watched, in a fixed order', async () => {
    seen.searches.length = 0;
    const result = await client().handle({ kind: 'search', query: '  bob   film ' });
    assert.equal(seen.searches[0].query, 'bob film');
    // Films before shows whatever order Plex had them in; music and people left out.
    assert.deepEqual(result.sections.map((s) => [s.title, s.items.map((i) => i.title)]),
      [['Movies', ['A Film']], ['TV Shows', ["Bob's Show"]]]);
  });

  test('a search does not find what is in a library the panel left off', async () => {
    trailers = true;
    try {
      const every = await client().handle({ kind: 'search', query: 'film' });
      assert.deepEqual(every.sections[0].items.map((i) => i.title), ['A Film', 'A Film (Trailer)']);
      const mine = await client().handle({ kind: 'search', query: 'film', libraries: ['1', '2'] });
      assert.deepEqual(mine.sections.map((s) => [s.title, s.items.map((i) => i.title)]),
        [['Movies', ['A Film']], ['TV Shows', ["Bob's Show"]]]);
      // Only the shows: a shelf with nothing left in it is not drawn.
      const shows = await client().handle({ kind: 'search', query: 'film', libraries: ['2'] });
      assert.deepEqual(shows.sections.map((s) => s.title), ['TV Shows']);
    } finally { trailers = false; }
  });

  test('a search too short to mean anything asks Plex nothing', async () => {
    seen.searches.length = 0;
    const result = await client().handle({ kind: 'search', query: ' a ' });
    assert.deepEqual(result, { kind: 'search', sections: [] });
    assert.equal(seen.searches.length, 0);
  });

  test('a show library filters by unwatched episodes and sorts by the newest episode', async () => {
    seen.listings.length = 0;
    await client().handle({ kind: 'open', id: '2', of: 'library', filter: { unwatched: true, sort: 'added', genre: '5' } });
    const [query] = seen.listings;
    assert.equal(query.unwatchedLeaves, '1');
    assert.equal(query.unwatched, undefined);
    assert.equal(query.sort, 'episode.addedAt:desc');
    assert.equal(query.genre, '5');
  });

  test('a filter the panel made up is dropped, not passed on', async () => {
    seen.listings.length = 0;
    await client().handle({ kind: 'open', id: '2', of: 'library', filter: { sort: 'title; drop', genre: '../1', unwatched: 'yes' } });
    assert.deepEqual(Object.keys(seen.listings[0]).sort(), ['X-Plex-Container-Size', 'X-Plex-Container-Start']);
  });

  test('genres are listed for the filter, by id', async () => {
    const result = await client().handle({ kind: 'genres', id: '1' });
    assert.deepEqual(result.genres, [{ id: '5', title: 'Drama' }, { id: '6', title: 'Mystery' }]);
  });

  test('a library lists its collections, and a collection opens into its films', async () => {
    const collections = await client().handle({ kind: 'open', id: '1', of: 'library', view: 'collections' });
    assert.deepEqual(collections.items.map((i) => [i.kind, i.title, i.subtitle, i.playable]),
      [['collection', 'The Trilogy', 'Collection · 3 items', false]]);
    const inside = await client().handle({ kind: 'open', id: '80', of: 'collection' });
    assert.deepEqual(inside.items.map((i) => i.title), ['A Film']);
  });

  test('a playlist opens into its items, and plays as a queue of itself', async () => {
    const inside = await client().handle({ kind: 'open', id: '90', of: 'playlist' });
    assert.deepEqual(inside.items.map((i) => i.kind), ['movie', 'episode']);
    seen.queues.length = 0;
    seen.commands.length = 0;
    await client().handle({ kind: 'play', id: '90', of: 'playlist', target: 'plex:shield-id', resume: true });
    assert.equal(seen.queues[0].playlistID, '90');
    assert.equal(seen.queues[0].uri, undefined);
    assert.equal(seen.commands[0].query.containerKey, '/playQueues/79?window=100&own=1');
    assert.equal(seen.commands[0].query.offset, '0');
  });
});

describe("a title's own page", () => {
  test('carries what the row does not: the box, the ratings, the cast, the choices', async () => {
    const { details } = await client().handle({ kind: 'details', id: '10' });
    assert.equal(details.tagline, 'One night only.');
    assert.deepEqual(details.facts, ['PG-13', 'Small Pictures']);
    assert.deepEqual(details.badges, ['4K', 'Dolby Vision', 'Atmos', '7.1']);
    assert.deepEqual(details.ratings, [{ source: 'Tomatometer', value: '92%' }, { source: 'IMDb', value: '8.4' }]);
    assert.deepEqual(details.genres, ['Drama', 'Mystery']);
    assert.deepEqual(details.directors, ['A. Director']);
    assert.deepEqual(details.cast.map((c) => [c.name, c.role]), [['An Actor', 'The Lead'], ['B. Actor', null]]);
    // A face Plex keeps on its own CDN still comes through the server.
    assert.match(details.cast[0].art, /^\/img\/art\?k=[0-9a-f]{16}$/);
    assert.equal(details.cast[1].art, null);
    assert.deepEqual(details.versions, [{ index: 0, label: '4K · HEVC · 58 Mbps' }, { index: 1, label: '1080p · H264 · 8.0 Mbps' }]);
    assert.deepEqual(details.audio.map((a) => [a.id, a.selected]), [['201', true], ['202', false]]);
    assert.deepEqual(details.subtitles.map((a) => [a.id, a.label, a.selected]), [['0', 'None', true], ['301', 'English (SRT)', false]]);
    assert.deepEqual(details.extras.map((e) => [e.kind, e.title, e.subtitle]), [['clip', 'Trailer', 'Trailer · 3 min']]);
    assert.ok(!JSON.stringify(details).includes(TOKEN));
  });

  test('a show says how much is left and which episode to carry on with', async () => {
    const { details } = await client().handle({ kind: 'details', id: '40' });
    assert.deepEqual(details.facts, ['8 unwatched']);
    assert.equal(details.next.id, '51');
    assert.equal(details.next.subtitle, "Bob's Show · S1 E2");
    assert.deepEqual(details.badges, []);
  });

  test('watched and unwatched are told to the server', async () => {
    seen.reports.length = 0;
    await client().handle({ kind: 'mark', id: '10', watched: true });
    await client().handle({ kind: 'mark', id: '10', watched: false });
    assert.deepEqual(seen.reports.map((r) => [r.path, r.query.key]), [['/:/scrobble', '10'], ['/:/unscrobble', '10']]);
  });

  test('what was chosen on the page is set on the server before it plays, and the version is named', async () => {
    seen.parts.length = 0;
    seen.commands.length = 0;
    await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true, audio: '202', subtitles: '0', version: 1 });
    // The second version's own part, since that is the file that will play.
    assert.deepEqual(seen.parts, [{ method: 'PUT', path: '/library/parts/902', query: { audioStreamID: '202', subtitleStreamID: '0', allParts: '1' } }]);
    assert.equal(seen.commands[0].query.mediaIndex, '1');
  });

  test("a track that is not this file's is not set, and Plex's own version stands", async () => {
    seen.parts.length = 0;
    seen.commands.length = 0;
    await client().handle({ kind: 'play', id: '10', target: 'plex:shield-id', resume: true, audio: '999', subtitles: '../1', version: 7 });
    assert.deepEqual(seen.parts, []);
    assert.equal(seen.commands[0].query.mediaIndex, undefined);
  });
});

/* ── Remote control ───────────────────────────────────────────────────────── */

describe('reading a timeline', () => {
  test('XML, as players send it', () => {
    const [music, video] = parseTimelines(timelineXml({ ...PILOT, key: '/library/metadata/50?a=1&amp;b=2' }));
    assert.equal(music.state, 'stopped');
    assert.equal(video.type, 'video');
    assert.equal(video.time, 720000);
    assert.equal(video.ratingKey, '50');
    assert.ok(video.controllable.has('seekTo'));
    assert.equal(video.subtitleStreamID, '77');
    // This one does not say how loud it is.
    assert.equal(video.volume, null);
  });

  test("a player's volume is a level from 0 to 100, or it is not one", () => {
    const volumeOf = (volume) => parseTimelines(timelineXml({ ...PILOT, volume }))[1].volume;
    assert.equal(volumeOf('38'), 38);
    assert.equal(volumeOf('0'), 0);
    assert.equal(volumeOf('100'), 100);
    assert.equal(volumeOf('37.6'), 38);
    assert.equal(volumeOf('140'), null);
    assert.equal(volumeOf('-1'), null);
    assert.equal(volumeOf('loud'), null);
  });

  test('JSON, from a player that answers that way, with the key standing in for the ratingKey', () => {
    const [video] = parseTimelines(JSON.stringify({ MediaContainer: { Timeline: [
      { type: 'video', state: 'paused', time: 5000, duration: 60000, key: '/library/metadata/123' },
    ] } }));
    assert.equal(video.state, 'paused');
    assert.equal(video.time, 5000);
    assert.equal(video.ratingKey, '123');
    assert.equal(video.controllable, null);
  });

  test('anything else is nothing playing, not an error', () => {
    assert.deepEqual(parseTimelines('<html>nope</html>'), []);
    assert.deepEqual(parseTimelines('{not json'), []);
    assert.deepEqual(parseTimelines(''), []);
  });
});

const TV = { id: 'living', name: 'Living Room', host: '127.0.0.1', shortcuts: [] };

/** What the server lists while the pilot plays on the Apple TV. */
const PILOT_SESSION = {
  sessionKey: '5', ratingKey: '50', type: 'episode', title: 'Pilot', grandparentTitle: "Bob's Show", parentIndex: 1, index: 1,
  duration: 1_800_000, viewOffset: 700_000, grandparentThumb: '/library/metadata/40/thumb/1',
  User: { title: 'spencer' },
  Player: { machineIdentifier: 'atv-plex-id', title: 'Living Room', product: 'Plex for Apple TV', state: 'playing', address: '127.0.0.1', local: true },
  Session: { id: 'abc' },
  TranscodeSession: { videoDecision: 'transcode', height: 1080 },
};

async function settle(plex) {
  // The episode after this one is looked up behind the first reading.
  await plex.refresh();
  await new Promise((resolve) => setTimeout(resolve, 30));
  return plex.refresh();
}

describe('what the players are doing', () => {
  test('an Apple TV with Plex open says exactly where it is, and what it will take', async () => {
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    try {
      const live = await settle(client({ appleTvs: [TV] }));
      const room = live.players.find((p) => p.id === 'atv:living');
      assert.equal(room.ready, true);
      assert.equal(room.name, 'Living Room');
      const now = room.playing;
      assert.equal(now.item.id, '50');
      assert.equal(now.item.subtitle, "Bob's Show · S1 E1");
      assert.equal(now.state, 'playing');
      // The player's own position, not the server's older one.
      assert.equal(now.position, 720);
      assert.equal(now.duration, 1800);
      assert.deepEqual(now.can, ['play', 'pause', 'stop', 'seek', 'back', 'forward', 'next', 'previous', 'audio', 'subtitles']);
      // What the player says is on, not what Plex would have chosen.
      assert.deepEqual(now.audio.map((a) => [a.id, a.selected]), [['70', false], ['71', true]]);
      assert.deepEqual(now.subtitles.filter((s) => s.selected).map((s) => s.id), ['77']);
      // Intro and credits; a commercial marker is not one to skip from here.
      assert.deepEqual(now.markers, [{ kind: 'intro', from: 30, to: 90 }, { kind: 'credits', from: 1700, to: 1790 }]);
      assert.deepEqual([now.next.id, now.next.title], ['51', 'S1 E2 · Second']);
      assert.equal(now.delivery, 'Transcoding to 1080p');
      assert.deepEqual(live.sessions.map((s) => [s.user, s.device, s.target, s.title, s.position]),
        [['spencer', 'Living Room', 'atv:living', 'Pilot', 720]]);
      assert.ok(!JSON.stringify(live).includes(TOKEN));
    } finally {
      playing.video = null;
      sessions = [];
    }
  });

  test('an Apple TV with nothing on is ready and idle; one that is asleep is not asked', async () => {
    seen.atPlayers.length = 0;
    const idle = await client({ appleTvs: [TV] }).refresh();
    assert.deepEqual(idle.players.map((p) => [p.id, p.ready, p.playing]), [['atv:living', true, null]]);
    seen.atPlayers.length = 0;
    const asleep = await client({ appleTvs: [TV], power: 'off' }).refresh();
    assert.deepEqual(asleep.players.map((p) => [p.id, p.ready, p.playing]), [['atv:living', false, null]]);
    assert.equal(seen.atPlayers.length, 0);
  });

  test('Plex that will not say what it is playing is still followed, through the server', async () => {
    playing.silent = true;
    sessions = [{ ...PILOT_SESSION, Player: { ...PILOT_SESSION.Player, state: 'paused' }, TranscodeSession: undefined }];
    try {
      const plex = client({ appleTvs: [TV] });
      const live = await settle(plex);
      const now = live.players[0].playing;
      assert.equal(live.players[0].ready, true, 'it answered who it is, so it can be sent commands');
      assert.equal(now.state, 'paused');
      assert.equal(now.position, 700);
      assert.equal(now.delivery, 'Direct Play');
      // The server's own record of which tracks are on.
      assert.deepEqual(now.audio.filter((a) => a.selected).map((a) => a.id), ['70']);
    } finally {
      playing.silent = false;
      sessions = [];
    }
  });

  test('an Apple TV whose Plex offers no remote control is found by its address, with the remote tvOS has', async () => {
    // Nothing listens for Plex there, but the server has a session from it.
    const tv = { ...TV, host: '127.0.0.2' };
    sessions = [{ ...PILOT_SESSION, Player: { ...PILOT_SESSION.Player, address: '127.0.0.2', machineIdentifier: 'other-id' } }];
    try {
      const calls = [];
      const plex = client({ appleTvs: [tv], calls });
      const live = await settle(plex);
      const room = live.players[0];
      assert.equal(room.ready, false);
      assert.equal(room.playing.item.id, '50');
      assert.deepEqual(room.playing.can, ['play', 'pause', 'stop', 'back', 'forward']);
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'play_pause' });
      assert.deepEqual(calls, [['command', 'living', 'pause']]);
      assert.equal(plex.live.players[0].playing.state, 'paused');
      await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 60 }), /not taking commands/);
    } finally {
      sessions = [];
    }
  });

  test('panels are told when something changes, and not when only the clock has', async () => {
    const lives = [];
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    try {
      const plex = client({ appleTvs: [TV], lives });
      await settle(plex);
      const told = lives.length;
      await plex.refresh();
      await plex.refresh();
      assert.equal(lives.length, told, 'the same reading twice is not news');
      playing.video = { ...PILOT, state: 'paused' };
      await plex.refresh();
      assert.equal(lives.length, told + 1);
      assert.equal(lives.at(-1).players[0].playing.state, 'paused');
    } finally {
      playing.video = null;
      sessions = [];
    }
  });

  test('a film that stops is gone at once, whatever the server still lists', async () => {
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    try {
      const plex = client({ appleTvs: [TV] });
      await settle(plex);
      playing.video = null;
      const live = await plex.refresh();
      assert.equal(live.players[0].playing, null);
    } finally {
      playing.video = null;
      sessions = [];
    }
  });
});

describe('the remote', () => {
  /** A client with the pilot playing on the Apple TV, already read. */
  async function watching(extra = {}) {
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    const plex = client({ appleTvs: [TV], ...extra });
    await settle(plex);
    seen.commands.length = 0;
    seen.atPlayers.length = 0;
    return plex;
  }
  const done = () => { playing.video = null; sessions = []; };

  test('pause goes to Plex on the player, with the transient token, and shows at once', async () => {
    const plex = await watching();
    try {
      assert.deepEqual(await plex.handle({ kind: 'control', target: 'atv:living', op: 'play_pause' }), { kind: 'ok' });
      const [command] = seen.commands;
      assert.equal(command.path, '/player/playback/pause');
      assert.equal(command.query.type, 'video');
      assert.equal(command.target, 'atv-plex-id');
      assert.equal(command.token, 'transient-abc');
      assert.ok(seen.atPlayers.every((r) => r.header !== TOKEN && r.query !== TOKEN));
      // Not waiting to hear it back.
      assert.equal(plex.live.players[0].playing.state, 'paused');
      assert.equal(plex.live.sessions[0].state, 'paused');
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'play_pause' });
      assert.equal(seen.commands[1].path, '/player/playback/play');
    } finally { done(); }
  });

  test('a Plex player that says how loud it is can be turned up and down, and shows it at once', async () => {
    const loud = { ...PILOT, controllable: `${PILOT.controllable},volume`, volume: '38' };
    playing.video = loud;
    sessions = [];
    try {
      const plex = client();
      const live = await settle(plex);
      const room = live.players.find((p) => p.id === 'plex:shield-id');
      assert.equal(room.playing.volume, 38);
      assert.ok(room.playing.can.includes('volume'));

      seen.commands.length = 0;
      assert.deepEqual(await plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume', value: 61.4 }), { kind: 'ok' });
      const [command] = seen.commands;
      assert.equal(command.path, '/player/playback/setParameters');
      assert.equal(command.query.volume, '61');
      assert.equal(command.query.type, 'video');
      // Not waiting to hear it back.
      assert.equal(plex.live.players.find((p) => p.id === 'plex:shield-id').playing.volume, 61);

      // Mute is a volume of nothing; past either end is the end.
      await plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume', value: 0 });
      await plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume', value: 250 });
      assert.deepEqual(seen.commands.slice(1).map((c) => c.query.volume), ['0', '100']);
      await assert.rejects(plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume' }), /Not a volume/);
      await assert.rejects(plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume', value: 'up' }), /Not a volume/);
    } finally { done(); }
  });

  test('a player that takes a volume but does not say what it is gets no slider to guess with', async () => {
    playing.video = { ...PILOT, controllable: `${PILOT.controllable},volume` };
    sessions = [];
    try {
      const plex = client();
      const live = await settle(plex);
      const now = live.players.find((p) => p.id === 'plex:shield-id').playing;
      assert.equal(now.volume, null);
      assert.ok(!now.can.includes('volume'));
      seen.commands.length = 0;
      await assert.rejects(plex.handle({ kind: 'control', target: 'plex:shield-id', op: 'volume', value: 40 }), /does not take a volume/);
      assert.equal(seen.commands.length, 0);
    } finally { done(); }
  });

  test("an Apple TV's sound is the television's: Plex there is never offered a volume", async () => {
    const plex = await watching();
    try {
      // Even when its Plex says it takes one.
      playing.video = { ...PILOT, controllable: `${PILOT.controllable},volume`, volume: '80' };
      const live = await settle(plex);
      const now = live.players.find((p) => p.id === 'atv:living').playing;
      assert.equal(now.volume, null);
      assert.ok(!now.can.includes('volume'));
      seen.commands.length = 0;
      await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'volume', value: 40 }), /does not take a volume/);
      assert.equal(seen.commands.length, 0);
    } finally { done(); }
  });

  test('seeking, stepping and skipping are all a position to go to', async () => {
    const plex = await watching();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 60 });
      assert.deepEqual([seen.commands[0].path, seen.commands[0].query.offset], ['/player/playback/seekTo', '60000']);
      assert.equal(plex.live.players[0].playing.position, 60);
      // Sixty seconds in is inside the intro, which ends at ninety.
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'skip' });
      assert.equal(seen.commands[1].query.offset, '90000');
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'back' });
      const back = Number(seen.commands[2].query.offset);
      assert.ok(back >= 80000 && back < 81000, `back went to ${back}`);
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'forward' });
      const forward = Number(seen.commands[3].query.offset);
      assert.ok(forward >= 110000 && forward < 111000, `forward went to ${forward}`);
      await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'skip' }), /nothing to skip/);
      await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 'soon' }), /Not a position/);
    } finally { done(); }
  });

  test('a seek past the end stops short of it', async () => {
    const plex = await watching();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 99999 });
      assert.equal(seen.commands[0].query.offset, '1799000');
    } finally { done(); }
  });

  test("audio and subtitles are chosen from the file's own, and nothing else", async () => {
    const plex = await watching();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'subtitles', value: '0' });
      assert.deepEqual([seen.commands[0].path, seen.commands[0].query.subtitleStreamID], ['/player/playback/setStreams', '0']);
      assert.deepEqual(plex.live.players[0].playing.subtitles.filter((s) => s.selected).map((s) => s.id), ['0']);
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '70' });
      assert.equal(seen.commands[1].query.audioStreamID, '70');
      await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'audio', value: '201' }), /not one of its tracks/);
      assert.equal(seen.commands.length, 2);
    } finally { done(); }
  });

  test('stop clears the card and the session without waiting', async () => {
    const plex = await watching();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
      assert.equal(seen.commands[0].path, '/player/playback/stop');
      assert.equal(plex.live.players[0].playing, null);
      assert.deepEqual(plex.live.sessions, []);
    } finally { done(); }
  });

  test('Up Next plays the episode it named, from its start', async () => {
    const plex = await watching();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'up_next' });
      const command = seen.commands.find((c) => c.path === '/player/playback/playMedia');
      assert.equal(command.query.key, '/library/metadata/51');
      assert.equal(command.query.offset, '0');
    } finally { done(); }
  });

  test('a command for nothing, or for nowhere, says so', async () => {
    const plex = client({ appleTvs: [TV] });
    await plex.refresh();
    await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'pause' }), /Nothing is playing on Living Room/);
    await assert.rejects(plex.handle({ kind: 'control', target: 'atv:nowhere', op: 'pause' }), /not available/);
    await assert.rejects(plex.handle({ kind: 'control', target: 'atv:living', op: 'explode' }), /Unknown Plex command/);
  });

  test('moving to another room starts it there where it has got to, then stops it here', async () => {
    // plex.tv has the Shield at an address of its own, so the two are told apart.
    resources = [
      { name: 'Bedroom Shield', product: 'Plex for Android (TV)', clientIdentifier: 'shield-id', provides: 'player',
        presence: true, connections: [{ address: '127.0.0.1', port: realPlayer.address().port, local: true }] },
    ];
    const plex = await watching();
    seen.realCommands.length = 0;
    try {
      assert.deepEqual(await plex.handle({ kind: 'move', from: 'atv:living', to: 'plex:shield-id' }), { kind: 'played', target: 'plex:shield-id' });
      const [start] = seen.realCommands;
      assert.equal(start.path, '/player/playback/playMedia');
      assert.equal(start.query.key, '/library/metadata/50');
      const offset = Number(start.query.offset);
      assert.ok(offset >= 720000 && offset < 722000, `it started at ${offset}`);
      assert.deepEqual(seen.commands.map((c) => c.path), ['/player/playback/stop']);
      await assert.rejects(plex.handle({ kind: 'move', from: 'atv:living', to: 'atv:living' }), /already playing there/);
    } finally {
      resources = [];
      done();
    }
  });

  test('a room that will not start leaves it playing where it was', async () => {
    const plex = await watching();
    try {
      await assert.rejects(plex.handle({ kind: 'move', from: 'atv:living', to: 'plex:nobody' }), /no longer available/);
      assert.deepEqual(seen.commands, []);
      assert.equal(plex.live.players[0].playing.state, 'playing');
    } finally { done(); }
  });
});

describe('showing a title on the television', () => {
  test("it goes to Plex that is open and idle, as the title's own page", async () => {
    seen.commands.length = 0;
    const calls = [];
    const plex = client({ appleTvs: [TV], calls });
    await plex.refresh();
    await plex.handle({ kind: 'show', id: '10', target: 'atv:living' });
    const [command] = seen.commands;
    assert.equal(command.path, '/player/mirror/details');
    assert.equal(command.query.key, '/library/metadata/10');
    assert.equal(command.query.machineIdentifier, MACHINE);
    assert.equal(command.query.token, 'transient-abc');
    assert.deepEqual(calls, [], 'nothing is woken or opened for it');
  });

  test('never over something that is playing, and never by waking anything', async () => {
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    try {
      const plex = client({ appleTvs: [TV] });
      await settle(plex);
      seen.commands.length = 0;
      await assert.rejects(plex.handle({ kind: 'show', id: '10', target: 'atv:living' }), /is playing something/);
      assert.deepEqual(seen.commands, []);
    } finally {
      playing.video = null;
      sessions = [];
    }
    const calls = [];
    const asleep = client({ appleTvs: [TV], power: 'off', calls });
    await asleep.refresh();
    await assert.rejects(asleep.handle({ kind: 'show', id: '10', target: 'atv:living' }), /Plex is not open on Living Room/);
    assert.deepEqual(calls, []);
  });
});

describe('the players check', () => {
  test('says what each part answered, for an Apple TV with Plex open', async () => {
    playing.video = PILOT;
    sessions = [PILOT_SESSION];
    try {
      const result = await client({ appleTvs: [TV] }).handle({ kind: 'check' });
      assert.equal(result.kind, 'check');
      assert.deepEqual(result.server.map((r) => [r.label, r.ok]), [
        ['Plex Media Server', true],
        ['Short-lived tokens', true],
        ['Players the server has heard advertising', null],
        ['Players plex.tv lists on this network', null],
      ]);
      assert.equal(result.server[0].detail, 'Basement');
      const [tv] = result.players;
      assert.equal(tv.name, 'Living Room');
      const by = Object.fromEntries(tv.rows.map((r) => [r.label, r]));
      assert.equal(by['Apple TV'].detail, 'On, showing Plex');
      assert.equal(by['Plex remote control at 127.0.0.1'].ok, true);
      assert.match(by['Plex remote control at 127.0.0.1'].detail, /Plex for Apple TV/);
      assert.equal(by['Says what it is playing'].ok, true);
      assert.match(by['Says what it is playing'].detail, /^playing, 720 s in · takes playPause/);
      assert.match(by['Session on the server'].detail, /Bob's Show – Pilot \(playing\) · Plex for Apple TV/);
      assert.ok(!JSON.stringify(result).includes(TOKEN));
      assert.ok(!JSON.stringify(result).includes('transient-abc'));
    } finally {
      playing.video = null;
      sessions = [];
    }
  });

  test('says which thing to fix when Plex is not answering', async () => {
    const tv = { ...TV, host: '127.0.0.2' };
    const front = await client({ appleTvs: [tv] }).handle({ kind: 'check' });
    const row = front.players[0].rows.find((r) => r.label.startsWith('Plex remote control'));
    assert.equal(row.ok, false);
    assert.match(row.detail, /nothing is listening on port \d+ — Plex is in front, so check "Advertise as player"/);
    const elsewhere = await client({ appleTvs: [tv], app: 'Netflix' }).handle({ kind: 'check' });
    assert.match(elsewhere.players[0].rows.find((r) => r.label.startsWith('Plex remote control')).detail, /open Plex on it and check again/);
    // With nothing known to ask, the timeline row is left out rather than failed.
    assert.equal(front.players[0].rows.some((r) => r.label === 'Says what it is playing'), false);
  });
});

/* ── Chapters, the preview strip, sleep timers, and subtitles a file lacks ── */

/** The pilot playing on the Apple TV, already read. `video` overrides what the player says. */
async function pilotOn(extra = {}, video = {}) {
  playing.video = { ...PILOT, ...video };
  sessions = [PILOT_SESSION];
  const plex = client({ appleTvs: [TV], ...extra });
  await settle(plex);
  seen.commands.length = 0;
  seen.parts.length = 0;
  return plex;
}
function pilotOff(plex) {
  plex?.stop();
  playing.video = null;
  playing.obeys = false;
  sessions = [];
  fetchedSubtitle = false;
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('chapters and the preview strip', () => {
  test("a film's chapters are listed in order, and one with no name is numbered", async () => {
    const plex = await pilotOn();
    try {
      const now = plex.live.players[0].playing;
      assert.deepEqual(now.chapters.map((c) => [c.title, c.from, c.to]), [
        ['Cold Open', 0, 30],
        ['Chapter 2', 30, 600],
        // No end of its own: it runs to the end of the film.
        ['Chapter 3', 600, 1800],
      ]);
      for (const chapter of now.chapters.slice(0, 2)) assert.match(chapter.art, /^\/img\/art\?k=[0-9a-f]{16}$/);
      assert.equal(now.chapters[2].art, null);
      assert.ok(seen.metaQueries.some((q) => q.includeChapters === '1' && q.includeMarkers === '1'));
    } finally { pilotOff(plex); }
  });

  test('a file with no chapters and no preview thumbnails says so with nothing', async () => {
    const plex = await pilotOn({}, { ratingKey: '10', key: '/library/metadata/10', duration: '5400000' });
    try {
      const now = plex.live.players[0].playing;
      assert.equal(now.item.id, '10');
      assert.deepEqual(now.chapters, []);
      assert.equal(now.previews, null);
    } finally { pilotOff(plex); }
  });

  /*
   * The strip is hundreds of pictures, so it is one key and a number. The
   * number is the only thing a panel chooses, and it has to stay a number:
   * anything else in that place would be the panel writing part of an
   * address this backend then fetches with the Plex token on it.
   */
  test('a frame is fetched from the server by its moment, and only a whole number names one', async () => {
    const art = new MediaArt();
    const plex = await pilotOn({ art });
    const proxy = await listen((req, res) => {
      const url = new URL(req.url, 'http://x');
      void art.serve(res, url.searchParams.get('k'), url.searchParams.get('n'));
    });
    const at = (path) => fetch(`http://127.0.0.1:${proxy.address().port}${path}`);
    try {
      const previews = plex.live.players[0].playing.previews;
      assert.match(previews, /^\/img\/art\?k=[0-9a-f]{16}$/);
      assert.ok(!JSON.stringify(plex.live).includes(TOKEN));

      seen.frames.length = 0;
      const frame = await at(`${previews}&n=720000`);
      assert.equal(frame.status, 200);
      assert.equal(frame.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(seen.frames, ['720000']);

      for (const bad of ['12/../../../clients', '1e3', '-5', '12?x=1', '', '12345678901']) {
        const refused = await at(`${previews}&n=${encodeURIComponent(bad)}`);
        assert.equal(refused.status, 400, `"${bad}" is not a moment`);
      }
      // A strip's key is not a picture without a moment, and a poster's key is not a strip.
      assert.equal((await at(previews)).status, 404);
      assert.equal((await at(`${plex.live.players[0].playing.item.art}&n=5`)).status, 404);
      assert.deepEqual(seen.frames, ['720000'], 'nothing else reached the server');
    } finally {
      proxy.close();
      pilotOff(plex);
    }
  });

  test('a run of pictures can only be registered where the number lands in a path', () => {
    const art = new MediaArt();
    assert.match(art.registerSeries('http://10.0.0.2:32400/library/parts/9/indexes/sd/', '?X-Plex-Token=t'), /^\/img\/art\?k=/);
    // The digits would become the port, or the end of the host name.
    assert.equal(art.registerSeries('http://10.0.0.2:3240'), null);
    assert.equal(art.registerSeries('http://10.0.0.'), null);
    assert.equal(art.registerSeries('file:///etc/'), null);
    assert.equal(art.registerSeries('not an address'), null);
  });
});

describe('a sleep timer', () => {
  test('is set in minutes, shown on the player, and taken off again', async () => {
    const lives = [];
    const plex = await pilotOn({ lives });
    try {
      const told = lives.length;
      const before = Date.now();
      assert.deepEqual(await plex.handle({ kind: 'sleep', target: 'atv:living', after: 30 }), { kind: 'ok' });
      const sleep = plex.live.players[0].sleep;
      assert.equal(sleep.kind, 'time');
      assert.ok(sleep.at >= before + 30 * 60_000 && sleep.at <= Date.now() + 30 * 60_000);
      assert.equal(lives.length, told + 1, 'panels are told at once');
      // Reading the players again does not lose it.
      assert.equal((await plex.refresh()).players[0].sleep.kind, 'time');
      await plex.handle({ kind: 'sleep', target: 'atv:living', after: null });
      assert.equal(plex.live.players[0].sleep, null);
      assert.deepEqual(seen.commands, [], 'nothing was stopped');
    } finally { pilotOff(plex); }
  });

  test('a length that is not one, or a player with nothing on, is refused', async () => {
    const plex = await pilotOn();
    try {
      for (const after of [0, -5, 1.5, 'soon', 100_000, undefined, {}]) {
        await assert.rejects(plex.handle({ kind: 'sleep', target: 'atv:living', after }), /Not a length of time/);
      }
      await assert.rejects(plex.handle({ kind: 'sleep', target: 'atv:nowhere', after: 30 }), /not available/);
      playing.video = null;
      await plex.refresh();
      await assert.rejects(plex.handle({ kind: 'sleep', target: 'atv:living', after: 30 }), /Nothing is playing/);
    } finally { pilotOff(plex); }
  });

  test('"at the end" stops it in the last seconds, before the next episode can start', async () => {
    // Three and a half seconds from the end of a thirty-minute episode.
    const plex = await pilotOn({}, { time: '1796500' });
    try {
      await plex.handle({ kind: 'sleep', target: 'atv:living', after: 'end' });
      assert.deepEqual(plex.live.players[0].sleep, { kind: 'end' });
      assert.deepEqual(seen.commands, []);
      await pause(900);
      assert.deepEqual(seen.commands.map((c) => c.path), ['/player/playback/stop']);
      assert.equal(plex.live.players[0].sleep, null);
      assert.equal(plex.live.players[0].playing, null);
    } finally { pilotOff(plex); }
  });

  test('"at the end" waits while it is paused, and for as long as there is left', async () => {
    const plex = await pilotOn({}, { time: '1796500', state: 'paused' });
    try {
      await plex.handle({ kind: 'sleep', target: 'atv:living', after: 'end' });
      await pause(900);
      assert.deepEqual(seen.commands, [], 'paused at the end is not the end');
      assert.deepEqual(plex.live.players[0].sleep, { kind: 'end' });
      // Wound back to the middle and playing: the end is a quarter of an hour off again.
      playing.video = { ...PILOT, time: '900000' };
      await plex.refresh();
      await pause(600);
      assert.deepEqual(seen.commands, []);
    } finally { pilotOff(plex); }
  });

  test('"at the end" stops the next episode if the player got to it first', async () => {
    const plex = await pilotOn();
    try {
      await plex.handle({ kind: 'sleep', target: 'atv:living', after: 'end' });
      // Skip Credits on the Siri Remote: the player is on the next one already.
      playing.video = { ...PILOT, ratingKey: '51', key: '/library/metadata/51', time: '2000' };
      sessions = [{ ...PILOT_SESSION, ratingKey: '51', title: 'Second', viewOffset: 2000 }];
      await plex.refresh();
      await pause(100);
      assert.deepEqual(seen.commands.map((c) => c.path), ['/player/playback/stop']);
      assert.equal(plex.live.players[0].sleep, null);
    } finally { pilotOff(plex); }
  });

  test('stopping it by hand takes the timer off with it', async () => {
    const plex = await pilotOn();
    try {
      await plex.handle({ kind: 'sleep', target: 'atv:living', after: 60 });
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'stop' });
      assert.equal(plex.live.players[0].sleep, null);
    } finally { pilotOff(plex); }
  });

  /*
   * The timers themselves, against a clock short enough to wait for. The
   * minutes above are validated in the client; here a "minute" is whatever
   * the test says it is.
   */
  test('a timer in minutes stops whatever is playing when it runs out, and only then', async () => {
    const stopped = [];
    let changes = 0;
    const film = { item: { id: '10' }, state: 'playing', position: 100, positionAt: Date.now(), duration: 5400 };
    const timers = new SleepTimers({
      playingAt: () => film,
      stop: async (target) => { stopped.push(target); },
      onChange: () => { changes += 1; },
    });
    timers.set('atv:living', 0.005, film);
    assert.equal(timers.armed, true);
    assert.equal(timers.of('atv:living').kind, 'time');
    timers.seen();
    assert.deepEqual(stopped, []);
    await pause(450);
    assert.deepEqual(stopped, ['atv:living']);
    assert.equal(timers.armed, false);
    assert.equal(changes, 2, 'once when set, once when it went off');
  });

  test('a timer that runs out over nothing stops nothing', async () => {
    const stopped = [];
    const timers = new SleepTimers({ playingAt: () => null, stop: async (t) => { stopped.push(t); }, onChange: () => {} });
    timers.set('atv:living', 0.002, { item: { id: '10' }, state: 'playing', position: 0, positionAt: Date.now(), duration: 60 });
    await pause(250);
    assert.deepEqual(stopped, []);
    assert.equal(timers.armed, false);
  });

  test('"at the end" needs an end', () => {
    const timers = new SleepTimers({ playingAt: () => null, stop: async () => {}, onChange: () => {} });
    assert.throws(
      () => timers.set('atv:living', 'end', { item: { id: '10' }, state: 'playing', position: 0, positionAt: Date.now(), duration: null }),
      /how long/,
    );
    assert.equal(timers.armed, false);
  });
});

describe('subtitles a file does not have', () => {
  test('the server is asked what it can fetch, and the panel is given names for them, not addresses', async () => {
    const plex = await pilotOn();
    try {
      seen.subtitleSearches.length = 0;
      const result = await plex.handle({ kind: 'subtitles', target: 'atv:living' });
      assert.equal(result.kind, 'subtitles');
      assert.deepEqual(seen.subtitleSearches, [{ language: 'en', hearingImpaired: '0', forced: '0' }]);
      assert.deepEqual(result.found.map((f) => [f.title, f.language, f.provider, f.hearingImpaired, f.forced]), [
        ['Bobs.Show.S01E01.1080p.WEB', 'English', 'OpenSubtitles', false, false],
        ['Bobs.Show.S01E01.SDH', 'English', 'OpenSubtitles', true, false],
      ]);
      for (const found of result.found) assert.match(found.key, /^[0-9a-f]{16}$/);
      assert.ok(!JSON.stringify(result).includes('/library/streams'));
      // A language is a couple of letters; anything else is English.
      await plex.handle({ kind: 'subtitles', target: 'atv:living', language: 'FR' });
      await plex.handle({ kind: 'subtitles', target: 'atv:living', language: 'en&key=/x' });
      assert.deepEqual(seen.subtitleSearches.slice(1).map((q) => q.language), ['fr', 'en']);
    } finally { pilotOff(plex); }
  });

  test('one is fetched by the server, chosen for the file, and put on the player', async () => {
    const plex = await pilotOn();
    playing.obeys = true;
    try {
      seen.subtitleFetches.length = 0;
      const { found } = await plex.handle({ kind: 'subtitles', target: 'atv:living' });
      const result = await plex.handle({ kind: 'subtitle', target: 'atv:living', key: found[0].key });
      assert.deepEqual(result, { kind: 'subtitle', label: 'English (SRT External)', restarted: false });
      assert.deepEqual(seen.subtitleFetches, [{
        key: '/library/streams/ondemand/abc', codec: 'srt', language: 'eng', hearingImpaired: '0', forced: '0', providerTitle: 'OpenSubtitles',
      }]);
      // Chosen on the server, as picking it in a Plex app would.
      assert.deepEqual(seen.parts.map((p) => [p.method, p.path, p.query.subtitleStreamID]), [['PUT', '/library/parts/950', '79']]);
      // And the player is told to show a track that was not there when it loaded the film.
      assert.deepEqual(seen.commands.map((c) => [c.path, c.query.subtitleStreamID]), [['/player/playback/setStreams', '79']]);
      const subtitles = plex.live.players[0].playing.subtitles;
      assert.deepEqual(subtitles.filter((s) => s.selected).map((s) => [s.id, s.label]), [['79', 'English (SRT External)']]);
    } finally { pilotOff(plex); }
  });

  test('a player that will not switch to a track it never loaded is started again where it was', async () => {
    const plex = await pilotOn();
    try {
      const { found } = await plex.handle({ kind: 'subtitles', target: 'atv:living' });
      const result = await plex.handle({ kind: 'subtitle', target: 'atv:living', key: found[0].key });
      assert.equal(result.restarted, true);
      assert.deepEqual(seen.commands.map((c) => c.path), ['/player/playback/setStreams', '/player/playback/playMedia']);
      const again = seen.commands[1];
      assert.equal(again.query.key, '/library/metadata/50');
      const offset = Number(again.query.offset);
      assert.ok(offset >= 720_000 && offset < 725_000, `it started again at ${offset}`);
    } finally { pilotOff(plex); }
  });

  test('a key the panel made up, or one found for another title, fetches nothing', async () => {
    const plex = await pilotOn();
    try {
      seen.subtitleFetches.length = 0;
      const { found } = await plex.handle({ kind: 'subtitles', target: 'atv:living' });
      await assert.rejects(plex.handle({ kind: 'subtitle', target: 'atv:living', key: '/library/streams/ondemand/abc' }), /Search for subtitles again/);
      await assert.rejects(plex.handle({ kind: 'subtitle', target: 'atv:living', key: '0123456789abcdef' }), /out of date/);
      // The same key, with something else on: it was found for the pilot.
      playing.video = { ...PILOT, ratingKey: '10', key: '/library/metadata/10', duration: '5400000' };
      await plex.refresh();
      await assert.rejects(plex.handle({ kind: 'subtitle', target: 'atv:living', key: found[0].key }), /out of date/);
      assert.deepEqual(seen.subtitleFetches, []);
    } finally { pilotOff(plex); }
  });

  test('a subtitle the server never delivers is said to have failed, not left spinning', async () => {
    const plex = await pilotOn();
    try {
      const { found } = await plex.handle({ kind: 'subtitles', target: 'atv:living' });
      // The second result is one this fake never fetches.
      await assert.rejects(plex.handle({ kind: 'subtitle', target: 'atv:living', key: found[1].key }), /did not add that subtitle/);
      assert.deepEqual(seen.commands, [], 'the player is told nothing when there is nothing to show');
      assert.deepEqual(seen.parts, []);
    } finally { pilotOff(plex); }
  });

  test('there is nothing to find for nothing', async () => {
    const plex = client({ appleTvs: [TV] });
    await plex.refresh();
    await assert.rejects(plex.handle({ kind: 'subtitles', target: 'atv:living' }), /Nothing is playing on Living Room/);
    await assert.rejects(plex.handle({ kind: 'subtitle', target: 'atv:living', key: '0123456789abcdef' }), /Nothing is playing/);
  });
});

describe('two panels pressing the same key', () => {
  test('a seek to where it already is, is not sent', async () => {
    const plex = await pilotOn();
    try {
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 90 });
      // The second panel's Skip Intro, a moment later.
      await plex.handle({ kind: 'control', target: 'atv:living', op: 'seek', value: 90 });
      assert.deepEqual(seen.commands.map((c) => c.query.offset), ['90000']);
    } finally { pilotOff(plex); }
  });
});
