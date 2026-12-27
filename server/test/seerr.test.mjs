import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netCreateServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { WebSocket } from 'ws';

/**
 * Seerr: finding what the Plex library does not have, saying where each
 * title stands, and asking for it.
 *
 * Two fakes stand in for the two parties: a Seerr, which looks titles up and
 * takes requests, and the Plex server, which is asked directly what it has
 * so that a title Seerr has not scanned yet is still marked as in Plex.
 *
 * The cases that matter are the ones nothing else would notice:
 *
 *  - a title marked "In Plex" that is not, or not marked when it is
 *  - a request that asks for more than was chosen, or for the wrong thing
 *  - an API key sent to an address before it has answered as a Seerr, or
 *    sent back to a panel at all
 */

const { SeerrClient, PlexClient, MediaArt } = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));
const SERVER = fileURLToPath(new URL('../dist/server.js', import.meta.url));

const KEY = 'c2VlcnItdGVzdC1hcGkta2V5LW5vdC1hLXJlYWwtb25l';
const PLEX_TOKEN = 'plex-secret-token';
const PANEL_TOKEN = 'seerr-test-panel-token';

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

function bodyOf(req) {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => resolve(text));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(check, description, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await check();
    if (v) return v;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = netCreateServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/* ── The fakes ─────────────────────────────────────────────────────────── */

let seerr;
let seerrUrl;
let pms;
let pmsUrl;
let elsewhere;
let redirector;
let dir;

const seen = {
  /** Every request Seerr got: its path with the query as sent, and the key it carried. */
  seerr: [],
  /** The bodies of the requests made. */
  requests: [],
  /** Every request the Plex server got. */
  pms: [],
  /** Everything a server that is not Seerr was asked, and what it was sent. */
  elsewhere: [],
};

/** What has been asked for since the fixture was made: Seerr says so afterwards. */
const asked = { movies: new Set(), seasons: new Map() };

const POSTER = '/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg';

const SEARCH = {
  matrix: [
    // In Plex, and Seerr knows it: its scan found it under ratingKey 10.
    { id: 603, mediaType: 'movie', title: 'The Matrix', releaseDate: '1999-03-31', posterPath: POSTER,
      backdropPath: '/back_drop-1.jpg', overview: `  A hacker learns the truth.\n\n${'It goes on. '.repeat(60)}`,
      mediaInfo: { status: 5, ratingKey: '10' } },
    // In Plex since this morning; Seerr has not scanned since.
    { id: 604, mediaType: 'movie', title: 'The Matrix Reloaded', releaseDate: '2003-05-15', posterPath: '/reloaded.jpg' },
    // Asked for and on its way.
    { id: 605, mediaType: 'movie', title: 'The Matrix Revolutions', releaseDate: '2003-11-05', mediaInfo: { status: 3 } },
    // Asked for, waiting for somebody to say yes.
    { id: 14543, mediaType: 'movie', title: 'The Matrix Revisited', releaseDate: '2001-11-20', mediaInfo: { status: 2 } },
    // Nobody has it and nobody has asked.
    { id: 624860, mediaType: 'movie', title: 'The Matrix Resurrections', releaseDate: '2021-12-16',
      posterPath: '../../../etc/passwd', mediaInfo: { status: 1 } },
    // The owner of Seerr said never to offer this one.
    { id: 999, mediaType: 'movie', title: 'The Blocked Matrix', releaseDate: '2010-01-01', mediaInfo: { status: 6 } },
    // Not something that can be asked for.
    { id: 6384, mediaType: 'person', name: 'Keanu Reeves' },
    { id: 77, mediaType: 'collection', title: 'The Matrix Collection' },
    // From a library whose agent predates TMDB ids: matched on its name and year.
    { id: 700, mediaType: 'movie', title: 'Matrix: The Old Agent', releaseDate: '1985-06-01' },
    // The same name, another year: a remake, and not what Plex has.
    { id: 701, mediaType: 'movie', title: 'Matrix: The Old Agent', releaseDate: '2019-06-01' },
    // In a library some panels are not given.
    { id: 800, mediaType: 'movie', title: 'The Hidden Matrix', releaseDate: '2010-02-02' },
    // A show with some of its seasons in Plex.
    { id: 1399, mediaType: 'tv', name: 'Matrix: The Series', firstAirDate: '2011-04-17', posterPath: '/series.png',
      mediaInfo: { status: 4, ratingKey: '20' } },
    { id: 1400, mediaType: 'tv', name: 'Matrix Kids', firstAirDate: '2020-01-01' },
    // Nothing anybody could name.
    { id: 0, mediaType: 'movie', title: 'No id' },
    { id: 42, mediaType: 'movie' },
  ],
  many: Array.from({ length: 20 }, (_, i) => ({ id: 2000 + i, mediaType: 'movie', title: `Many ${i}`, releaseDate: '2000-01-01' })),
};

function movieOf(id) {
  const found = SEARCH.matrix.find((entry) => entry.id === id && entry.mediaType === 'movie');
  if (!found) return null;
  return {
    ...found,
    runtime: 136,
    tagline: 'Free your mind.',
    voteAverage: 8.223,
    genres: [{ id: 1, name: 'Action' }, { id: 2, name: 'Science Fiction' }],
    mediaInfo: asked.movies.has(id) ? { status: 3 } : found.mediaInfo,
  };
}

function showOf(id) {
  if (id !== 1399 && id !== 1400) return null;
  const requested = [...(asked.seasons.get(id) ?? [])];
  return {
    id,
    name: id === 1399 ? 'Matrix: The Series' : 'Matrix Kids',
    firstAirDate: '2011-04-17',
    posterPath: '/series.png',
    overview: 'The series.',
    status: 'Returning Series',
    voteAverage: 7.5,
    genres: [{ name: 'Drama' }],
    seasons: [
      { seasonNumber: 0, episodeCount: 5, name: 'Specials' },
      { seasonNumber: 1, episodeCount: 10, name: 'Season 1' },
      { seasonNumber: 2, episodeCount: 10, name: 'Season 2' },
      { seasonNumber: 3, episodeCount: 8, name: 'Season 3' },
      // Announced, with nothing in it yet.
      { seasonNumber: 4, episodeCount: 0, name: 'Season 4' },
      { seasonNumber: 5, episodeCount: 6, name: 'The Last One' },
    ],
    mediaInfo: id === 1399 ? {
      status: 4,
      ratingKey: '20',
      seasons: [{ seasonNumber: 1, status: 5 }, { seasonNumber: 5, status: 1 }],
      requests: [
        { status: 2, is4k: false, seasons: [{ seasonNumber: 2, status: 2 }] },
        // Somebody said no to this one: it can be asked for again.
        { status: 3, is4k: false, seasons: [{ seasonNumber: 5, status: 3 }] },
        // The 4K copy is another matter.
        { status: 2, is4k: true, seasons: [{ seasonNumber: 5, status: 2 }] },
        ...(requested.length ? [{ status: 1, is4k: false, seasons: requested.map((n) => ({ seasonNumber: n, status: 1 })) }] : []),
      ],
    } : requested.length ? {
      status: 2,
      requests: [{ status: 1, is4k: false, seasons: requested.map((n) => ({ seasonNumber: n, status: 1 })) }],
    } : undefined,
  };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'navigator-seerr-test-'));

  seerr = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const key = req.headers['x-api-key'] ?? null;
    seen.seerr.push({ method: req.method, raw: req.url, path: url.pathname, key });
    // The one thing Seerr tells anybody.
    if (url.pathname === '/api/v1/status') return json(res, { version: '2.7.3', commitTag: 'abc', updateAvailable: false });
    // Without a key it knows, Seerr has nobody to be, and nobody may do nothing.
    if (key !== KEY) return json(res, { status: 403, error: 'You do not have permission to access this endpoint' }, 403);
    if (url.pathname === '/api/v1/auth/me') {
      return json(res, { id: 1, displayName: 'spencer', username: 'spencer', email: 'owner@example.com' });
    }
    if (url.pathname === '/api/v1/search') {
      const query = url.searchParams.get('query') ?? '';
      if (query === 'broken') return json(res, { message: 'TMDB is having a day' }, 500);
      return json(res, { page: 1, totalPages: 1, results: SEARCH[query.toLowerCase()] ?? [] });
    }
    const movie = /^\/api\/v1\/movie\/(\d+)$/.exec(url.pathname);
    if (movie) {
      const found = movieOf(Number(movie[1]));
      return found ? json(res, found) : json(res, { message: 'Movie not found.' }, 404);
    }
    const show = /^\/api\/v1\/tv\/(\d+)$/.exec(url.pathname);
    if (show) {
      const found = showOf(Number(show[1]));
      return found ? json(res, found) : json(res, { message: 'Series not found.' }, 404);
    }
    if (url.pathname === '/api/v1/request' && req.method === 'POST') {
      const body = JSON.parse(await bodyOf(req));
      seen.requests.push({ body, type: req.headers['content-type'] });
      if (body.mediaId === 605) return json(res, { message: 'Request for this media already exists.' }, 409);
      if (body.mediaId === 14543) return json(res, { message: 'Movie Quota exceeded.' }, 403);
      if (body.mediaType === 'tv' && Array.isArray(body.seasons) && body.seasons.includes(1)) {
        return json(res, { message: 'No seasons available to request' }, 202);
      }
      if (body.mediaType === 'movie') asked.movies.add(body.mediaId);
      else asked.seasons.set(body.mediaId, body.seasons === 'all' ? [1, 2, 3, 5] : body.seasons);
      // The owner's requests are approved as they are made; a show's wait here.
      return json(res, { id: 31, status: body.mediaType === 'movie' ? 2 : 1 }, 201);
    }
    return json(res, { message: 'Not found' }, 404);
  });
  seerrUrl = `http://127.0.0.1:${seerr.address().port}`;

  pms = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.pms.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), key: req.headers['x-api-key'] ?? null });
    if (req.headers['x-plex-token'] !== PLEX_TOKEN) return json(res, {}, 401);
    if (url.pathname === '/') return json(res, { MediaContainer: { machineIdentifier: 'machine', friendlyName: 'Basement' } });
    if (url.pathname === '/hubs/search') {
      const query = (url.searchParams.get('query') ?? '').toLowerCase();
      const has = (title) => title.toLowerCase().includes(query) || query.includes('matrix');
      return json(res, { MediaContainer: { Hub: [
        { type: 'movie', Metadata: [
          { ratingKey: '11', type: 'movie', title: 'The Matrix Reloaded', year: 2003 },
          { ratingKey: '12', type: 'movie', title: 'Matrix - The Old Agent!', year: 1985 },
          { ratingKey: '13', type: 'movie', title: 'The Hidden Matrix', year: 2010 },
        ].filter((meta) => has(meta.title)) },
        { type: 'show', Metadata: [] },
        // An episode is not a film, whatever it is called.
        { type: 'episode', Metadata: [{ ratingKey: '55', type: 'episode', title: 'The Matrix Resurrections', year: 2021 }] },
      ] } });
    }
    const batch = /^\/library\/metadata\/([\d,]+)$/.exec(url.pathname);
    if (batch) {
      const all = {
        10: { ratingKey: '10', type: 'movie', title: 'The Matrix', year: 1999, librarySectionID: 1, duration: 8_160_000,
          thumb: '/library/metadata/10/thumb/1', art: '/library/metadata/10/art/1',
          guid: 'plex://movie/5d776825880197001ec9038c', Guid: [{ id: 'imdb://tt0133093' }, { id: 'tmdb://603' }] },
        11: { ratingKey: '11', type: 'movie', title: 'The Matrix Reloaded', year: 2003, librarySectionID: 1,
          guid: 'plex://movie/abc', Guid: [{ id: 'tmdb://604' }] },
        // The agent before the current one: one database, named in the title's own guid, and not TMDB.
        12: { ratingKey: '12', type: 'movie', title: 'Matrix - The Old Agent!', year: 1985, librarySectionID: 1,
          guid: 'com.plexapp.agents.imdb://tt0000001?lang=en' },
        13: { ratingKey: '13', type: 'movie', title: 'The Hidden Matrix', year: 2010, librarySectionID: 9,
          guid: 'com.plexapp.agents.themoviedb://800?lang=en' },
        20: { ratingKey: '20', type: 'show', title: 'Matrix: The Series', year: 2011, librarySectionID: 2, childCount: 2,
          guid: 'plex://show/def', Guid: [{ id: 'tvdb://121361' }, { id: 'tmdb://1399' }] },
      };
      const list = batch[1].split(',').map((id) => all[id]).filter(Boolean);
      return list.length ? json(res, { MediaContainer: { Metadata: list } }) : json(res, {}, 404);
    }
    if (url.pathname === '/library/metadata/20/children') {
      return json(res, { MediaContainer: { Metadata: [
        { ratingKey: '21', type: 'season', index: 1, leafCount: 10 },
        // Four of season three's eight episodes are here.
        { ratingKey: '23', type: 'season', index: 3, leafCount: 4 },
      ] } });
    }
    return json(res, {}, 404);
  });
  pmsUrl = `http://127.0.0.1:${pms.address().port}`;

  // Something on the network that is not a Seerr, at an address somebody typed.
  elsewhere = await listen((req, res) => {
    seen.elsewhere.push({ path: req.url, key: req.headers['x-api-key'] ?? null });
    if (req.url === '/api/v1/status') return json(res, { secret: 'the admin password is hunter2' }, 200);
    return json(res, {}, 404);
  });

  // An address that sends browsers on somewhere else — to that not-a-Seerr.
  redirector = await listen((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}${req.url}` });
    res.end();
  });
});

after(() => {
  for (const server of [seerr, pms, elsewhere, redirector]) server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function plexClient(art = new MediaArt()) {
  return new PlexClient({ url: pmsUrl, token: PLEX_TOKEN, enabled: true }, {
    art,
    appleTvs: () => [],
    appleTvStates: () => [],
    appleTvCommand: async () => null,
    openApp: async () => null,
  });
}

let files = 0;

/** A client that was given its Seerr in `.env`, with the fake Plex beside it. */
function client(extra = {}) {
  const art = new MediaArt();
  files += 1;
  return new SeerrClient({ url: seerrUrl, apiKey: KEY, enabled: true }, {
    art,
    file: join(dir, `env-${files}.json`),
    plex: plexClient(art),
    ...extra,
  });
}

/** One of a search's titles, by its TMDB id. */
function titleIn(result, id) {
  for (const section of result.sections) {
    const found = section.items.find((item) => item.id === id);
    if (found) return found;
  }
  return undefined;
}

/* ── Search ────────────────────────────────────────────────────────────── */

describe('Seerr: searching beyond the library', () => {
  test('a shelf of films and a shelf of shows, and nothing that cannot be asked for', async () => {
    const result = await client().handle({ kind: 'search', query: '  Matrix ' });
    assert.equal(result.kind, 'search');
    assert.deepEqual(result.sections.map((s) => s.title), ['Request a movie', 'Request a TV show']);
    const [movies, shows] = result.sections;
    assert.deepEqual(
      movies.items.map((i) => i.id),
      [603, 604, 605, 14543, 624860, 700, 701, 800],
      'in Seerr\'s order, without the person, the collection, the blocked one or anything with no id or name',
    );
    assert.deepEqual(shows.items.map((i) => i.id), [1399, 1400]);
    assert.ok(movies.items.every((i) => i.media === 'movie') && shows.items.every((i) => i.media === 'tv'));
  });

  test('each title says where it stands', async () => {
    const result = await client().handle({ kind: 'search', query: 'matrix' });
    const state = (id) => titleIn(result, id).state;
    assert.equal(state(603), 'available', 'Seerr says it is in Plex');
    assert.equal(state(605), 'processing', 'asked for and approved');
    assert.equal(state(14543), 'pending', 'asked for, waiting');
    assert.equal(state(624860), 'none', 'Seerr\'s "unknown" is nobody having it');
    assert.equal(state(1399), 'partial', 'some of its seasons');
    assert.equal(state(1400), 'none');
  });

  test('a film Plex has that Seerr has not scanned yet is still marked as in Plex', async () => {
    const result = await client().handle({ kind: 'search', query: 'matrix' });
    const reloaded = titleIn(result, 604);
    assert.equal(reloaded.state, 'available', 'the Plex server was asked directly');
    assert.equal(reloaded.plex?.id, '11', 'and it opens as what it is there');
    assert.equal(reloaded.plex.kind, 'movie');

    const first = titleIn(result, 603);
    assert.equal(first.plex?.id, '10', 'found under the ratingKey Seerr had for it');
    assert.equal(first.plex.title, 'The Matrix');
    assert.match(first.plex.art, /^\/img\/art\?k=[0-9a-f]{16}$/, 'Plex\'s picture, behind a key');

    const series = titleIn(result, 1399);
    assert.equal(series.plex?.id, '20');
    assert.equal(series.plex.kind, 'show');
  });

  test('a title is matched on its TMDB id, or — from an agent that has none — on its name and year', async () => {
    const result = await client().handle({ kind: 'search', query: 'matrix' });
    assert.equal(titleIn(result, 700).state, 'available', 'the same name and the same year, whatever the punctuation');
    assert.equal(titleIn(result, 700).plex?.id, '12');
    assert.equal(titleIn(result, 701).state, 'none', 'the remake of another year is not what Plex has');
    assert.equal(titleIn(result, 701).plex, null);
    assert.equal(titleIn(result, 624860).state, 'none', 'and an episode of that name is not the film');

    const lookup = seen.pms.filter((r) => r.path.startsWith('/library/metadata/') && r.path.includes(',')).pop();
    assert.equal(lookup.query.includeGuids, '1', 'Plex was asked what each title is in other databases');
  });

  test('a title in a library the panel was not given is marked, but not opened', async () => {
    const all = await client().handle({ kind: 'search', query: 'matrix', libraries: null });
    assert.equal(titleIn(all, 800).plex?.id, '13', 'a panel with every library opens it');

    const some = await client().handle({ kind: 'search', query: 'matrix', libraries: ['1', '2'] });
    assert.equal(titleIn(some, 800).state, 'available', 'it is in Plex all the same');
    assert.equal(titleIn(some, 800).plex, null, 'but there is nothing for this panel to open');
    assert.equal(titleIn(some, 603).plex?.id, '10', 'what is in its own libraries still opens');
  });

  test('pictures are TMDB\'s, behind a key, and a name that is not a picture\'s is not fetched', async () => {
    const result = await client().handle({ kind: 'search', query: 'matrix' });
    const first = titleIn(result, 603);
    assert.match(first.art, /^\/img\/art\?k=[0-9a-f]{16}$/);
    assert.match(first.backdrop, /^\/img\/art\?k=[0-9a-f]{16}$/);
    assert.notEqual(first.art, first.backdrop);
    assert.equal(titleIn(result, 624860).art, null, 'a path that climbs out of TMDB\'s pictures is no picture');
    assert.equal(titleIn(result, 605).art, null);
    assert.equal(first.year, 1999);
    assert.ok(first.summary.length <= 361 && first.summary.endsWith('…'), 'a paragraph, not a page');
    assert.ok(!JSON.stringify(result).includes('image.tmdb.org'), 'no address the picture comes from');
    assert.ok(!JSON.stringify(result).includes(seerrUrl) && !JSON.stringify(result).includes(KEY));
  });

  test('a search is sent as Seerr takes one: every reserved character escaped', async () => {
    seen.seerr.length = 0;
    await client().handle({ kind: 'search', query: "it's (a) test! *+&page=9" });
    const sent = seen.seerr.find((r) => r.path === '/api/v1/search');
    assert.equal(sent.raw, '/api/v1/search?query=it%27s%20%28a%29%20test%21%20%2A%2B%26page%3D9&page=1');
    assert.equal(sent.key, KEY, 'with the key in its header');
  });

  test('no more of each kind than a shelf holds, and nothing asked for under two letters', async () => {
    const many = await client().handle({ kind: 'search', query: 'many' });
    assert.equal(many.sections.length, 1);
    assert.equal(many.sections[0].items.length, 12);

    seen.seerr.length = 0;
    assert.deepEqual(await client().handle({ kind: 'search', query: ' a ' }), { kind: 'search', sections: [] });
    assert.equal(seen.seerr.length, 0, 'Seerr was not asked');
    await assert.rejects(client().handle({ kind: 'search', query: 42 }), /Nothing to search for/);
  });

  test('with no Plex to ask, Seerr\'s own word stands', async () => {
    const alone = new SeerrClient({ url: seerrUrl, apiKey: KEY, enabled: true }, { art: new MediaArt(), file: join(dir, 'alone.json') });
    const result = await alone.handle({ kind: 'search', query: 'matrix' });
    assert.equal(titleIn(result, 603).state, 'available');
    assert.equal(titleIn(result, 603).plex, null);
    assert.equal(titleIn(result, 604).state, 'none');
  });

  test('a Plex server that is down costs the marks it would have added, not the search', async () => {
    const art = new MediaArt();
    const down = new PlexClient({ url: 'http://127.0.0.1:1', token: PLEX_TOKEN, enabled: true }, {
      art, appleTvs: () => [], appleTvStates: () => [], appleTvCommand: async () => null, openApp: async () => null,
    });
    const result = await client({ plex: down }).handle({ kind: 'search', query: 'matrix' });
    assert.equal(titleIn(result, 603).state, 'available');
    assert.equal(titleIn(result, 604).state, 'none');
  });

  test('what Seerr says when it fails is passed on, and a refused key is called that', async () => {
    await assert.rejects(client().handle({ kind: 'search', query: 'broken' }), /Seerr: TMDB is having a day/);
    const wrong = new SeerrClient({ url: seerrUrl, apiKey: 'not-the-right-key', enabled: true }, { art: new MediaArt(), file: join(dir, 'wrong.json') });
    await assert.rejects(wrong.handle({ kind: 'search', query: 'matrix' }), /refused the API key.*SEERR_API_KEY/);
    // A port that was free a moment ago: nothing answers there.
    const gone = new SeerrClient({ url: `http://127.0.0.1:${await freePort()}`, apiKey: KEY, enabled: true }, { art: new MediaArt(), file: join(dir, 'gone.json') });
    await assert.rejects(gone.handle({ kind: 'search', query: 'matrix' }), (error) => {
      assert.match(error.message, /Seerr is not answering \(nothing is listening there\)/);
      assert.ok(!error.message.includes('127.0.0.1'), 'without saying where Seerr is');
      return true;
    });
  });

  test('without a Seerr there is nothing to ask', async () => {
    const none = new SeerrClient({ url: '', apiKey: '', enabled: false }, { art: new MediaArt(), file: join(dir, 'none.json') });
    assert.equal(none.enabled, false);
    await assert.rejects(none.handle({ kind: 'search', query: 'matrix' }), /Seerr is not connected/);
    await assert.rejects(none.handle({ kind: 'request', id: 603, media: 'movie' }), /Seerr is not connected/);
    await assert.rejects(none.handle({ kind: 'nonsense' }), /Unknown Seerr request/);
    await assert.rejects(none.handle(null), /Unknown Seerr request/);
  });
});

/* ── A title's page ────────────────────────────────────────────────────── */

describe('Seerr: a title\'s page', () => {
  test('a film: what it is, how long, and where it stands', async () => {
    const { details } = await client().handle({ kind: 'details', id: 603, media: 'movie' });
    assert.equal(details.item.title, 'The Matrix');
    assert.equal(details.item.state, 'available');
    assert.equal(details.item.plex?.id, '10');
    assert.deepEqual(details.facts, ['2 h 16 min']);
    assert.deepEqual(details.ratings, [{ source: 'TMDB', value: '8.2' }]);
    assert.deepEqual(details.genres, ['Action', 'Science Fiction']);
    assert.equal(details.tagline, 'Free your mind.');
    assert.deepEqual(details.seasons, []);
  });

  test('a show: each season says where it stands, from Seerr, from requests and from Plex', async () => {
    const { details } = await client().handle({ kind: 'details', id: 1399, media: 'tv' });
    assert.deepEqual(details.seasons, [
      { number: 1, title: 'Season 1', episodes: 10, state: 'available' },
      { number: 2, title: 'Season 2', episodes: 10, state: 'processing' },
      // Seerr has no word on it; Plex has four of its eight episodes.
      { number: 3, title: 'Season 3', episodes: 8, state: 'partial' },
      // Declined once, and asked for in 4K: neither is a request for it now.
      { number: 5, title: 'The Last One', episodes: 6, state: 'none' },
    ], 'without the specials, and without the season nothing has been announced for');
    assert.equal(details.item.state, 'partial');
    assert.equal(details.item.plex?.id, '20');
    assert.deepEqual(details.facts, ['4 seasons', 'Returning Series']);
  });

  test('a show nobody has: every season is there to be asked for', async () => {
    const { details } = await client().handle({ kind: 'details', id: 1400, media: 'tv' });
    assert.ok(details.seasons.every((season) => season.state === 'none'));
    assert.equal(details.item.state, 'none');
    assert.equal(details.item.plex, null);
  });

  test('only a TMDB number and a kind are ever put in an address', async () => {
    seen.seerr.length = 0;
    const one = client();
    for (const id of ['603', 603.5, -1, 0, 1e12, '../status', null, undefined]) {
      await assert.rejects(one.handle({ kind: 'details', id, media: 'movie' }), /Not a title Seerr knows/);
    }
    for (const media of ['person', 'movie/../user', '', undefined]) {
      await assert.rejects(one.handle({ kind: 'details', id: 603, media }), /Not a film or a show/);
    }
    assert.equal(seen.seerr.length, 0, 'none of it reached Seerr');
    await assert.rejects(one.handle({ kind: 'details', id: 123456, media: 'movie' }), /Seerr does not know that title/);
  });
});

/* ── Requesting ────────────────────────────────────────────────────────── */

describe('Seerr: requesting', () => {
  test('a film is asked for whole, and the page comes back as it now stands', async () => {
    seen.requests.length = 0;
    const result = await client().handle({ kind: 'request', id: 624860, media: 'movie' });
    assert.equal(seen.requests.length, 1);
    assert.deepEqual(seen.requests[0].body, { mediaType: 'movie', mediaId: 624860 }, 'no seasons, no 4K, no user: nothing but what it is');
    assert.match(seen.requests[0].type, /application\/json/);
    assert.equal(result.kind, 'requested');
    assert.equal(result.state, 'processing', 'approved as it was made');
    assert.equal(result.details.item.state, 'processing', 'and Seerr was asked again for the page');
  });

  test('a show is asked for by the seasons chosen, each once and in order', async () => {
    seen.requests.length = 0;
    const result = await client().handle({ kind: 'request', id: 1399, media: 'tv', seasons: [5, 3, 5] });
    assert.deepEqual(seen.requests[0].body, { mediaType: 'tv', mediaId: 1399, seasons: [3, 5] });
    assert.equal(result.state, 'pending', 'this one waits for somebody to approve it');
    assert.equal(result.details.seasons.find((s) => s.number === 5).state, 'pending');
    assert.equal(result.details.seasons.find((s) => s.number === 3).state, 'partial', 'what Plex has of it still counts for more');
    assert.equal(result.details.seasons.find((s) => s.number === 1).state, 'available');
  });

  test('a show with no seasons named is not asked for at all, rather than all of it', async () => {
    seen.requests.length = 0;
    await assert.rejects(client().handle({ kind: 'request', id: 1400, media: 'tv' }), /Choose which seasons/);
    assert.equal(seen.requests.length, 0, 'nothing was sent to Seerr');

    const result = await client().handle({ kind: 'request', id: 1400, media: 'tv', seasons: [2] });
    assert.deepEqual(seen.requests[0].body, { mediaType: 'tv', mediaId: 1400, seasons: [2] });
    assert.equal(result.details.item.state, 'pending');
  });

  test('why Seerr would not is said as Seerr said it', async () => {
    const one = client();
    await assert.rejects(one.handle({ kind: 'request', id: 605, media: 'movie' }), /Seerr: Request for this media already exists\./);
    await assert.rejects(one.handle({ kind: 'request', id: 14543, media: 'movie' }), /Seerr: Movie Quota exceeded\./);
    await assert.rejects(one.handle({ kind: 'request', id: 1399, media: 'tv', seasons: [1] }), /Seerr: No seasons available to request/);
  });

  test('a request that is not for a title, or names seasons that are not seasons, is never sent', async () => {
    seen.requests.length = 0;
    const one = client();
    await assert.rejects(one.handle({ kind: 'request', id: '603', media: 'movie' }), /Not a title Seerr knows/);
    await assert.rejects(one.handle({ kind: 'request', id: 603, media: 'collection' }), /Not a film or a show/);
    for (const seasons of [undefined, null, [], ['1'], [0], [1.5], [-2], 'all', [1, null], Array.from({ length: 101 }, (_, i) => i + 1), { 0: 1 }]) {
      await assert.rejects(one.handle({ kind: 'request', id: 1399, media: 'tv', seasons }), /Choose which seasons/);
    }
    assert.equal(seen.requests.length, 0);
  });
});

/* ── Connecting from Settings ──────────────────────────────────────────── */

describe('Seerr: connecting it in Settings', () => {
  const fresh = (name, extra = {}) => {
    const file = join(dir, name);
    const changes = [];
    const made = new SeerrClient({ url: '', apiKey: '', enabled: false }, {
      art: new MediaArt(), file, onChange: () => changes.push(Date.now()), ...extra,
    });
    return { made, file, changes };
  };

  test('nothing connected is said plainly', async () => {
    const { made } = fresh('unset.json');
    await made.load();
    assert.deepEqual(await made.handle({ kind: 'status' }), {
      kind: 'status',
      status: { configured: false, source: null, url: null, ok: false, version: null, user: null, error: null },
    });
  });

  test('an address and a key that work are kept, readable by the server alone', async () => {
    const { made, file, changes } = fresh('connect.json');
    seen.seerr.length = 0;
    // As somebody would type it on a wall: no scheme, a stray space.
    const result = await made.handle({ kind: 'connect', url: ` 127.0.0.1:${seerr.address().port}/ `, apiKey: ` ${KEY} ` });
    assert.deepEqual(result.status, {
      configured: true, source: 'settings', url: seerrUrl, ok: true, version: '2.7.3', user: 'spencer', error: null,
    });
    assert.ok(!JSON.stringify(result).includes(KEY), 'the key does not come back');
    assert.ok(!JSON.stringify(result).includes('owner@example.com'), 'nor does the owner\'s address');
    assert.equal(made.enabled, true);
    assert.equal(changes.length, 1, 'the panels are told there is a Seerr now');

    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { url: seerrUrl, apiKey: KEY });
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const [first, second] = seen.seerr;
    assert.equal(first.path, '/api/v1/status');
    assert.equal(first.key, null, 'the first question carries no key: it is not yet known what is there');
    assert.equal(second.path, '/api/v1/auth/me');
    assert.equal(second.key, KEY);

    // And it is used from then on.
    const found = await made.handle({ kind: 'search', query: 'matrix' });
    assert.equal(titleIn(found, 603).state, 'available');
  });

  test('what was connected is there after a restart, and can be forgotten', async () => {
    const { made, file } = fresh('persist.json');
    await made.handle({ kind: 'connect', url: seerrUrl, apiKey: KEY });

    const { made: again, changes } = fresh('persist.json');
    assert.equal(again.enabled, false, 'not before the file is read');
    await again.load();
    assert.equal(again.enabled, true);
    assert.equal(again.source, 'settings');
    assert.equal((await again.handle({ kind: 'status' })).status.user, 'spencer');

    const gone = await again.handle({ kind: 'disconnect' });
    assert.equal(gone.status.configured, false);
    assert.equal(again.enabled, false);
    assert.equal(existsSync(file), false, 'the key is not left lying about');
    assert.equal(changes.length, 1);
    await assert.rejects(again.handle({ kind: 'search', query: 'matrix' }), /Seerr is not connected/);
  });

  test('a key Seerr does not take is not kept', async () => {
    const { made, file, changes } = fresh('badkey.json');
    await assert.rejects(
      made.handle({ kind: 'connect', url: seerrUrl, apiKey: 'a-key-seerr-has-never-seen' }),
      /Seerr refused the API key\. Check it in Seerr’s settings/,
    );
    assert.equal(made.enabled, false);
    assert.equal(existsSync(file), false);
    assert.equal(changes.length, 0);
  });

  test('an address that is not a Seerr is never sent the key, and what it said is not repeated', async () => {
    const { made, file } = fresh('elsewhere.json');
    seen.elsewhere.length = 0;
    await assert.rejects(
      made.handle({ kind: 'connect', url: `http://127.0.0.1:${elsewhere.address().port}`, apiKey: KEY }),
      (error) => {
        assert.match(error.message, /Something answered, but not the way Seerr does/);
        assert.ok(!error.message.includes('hunter2'), 'a panel cannot read the LAN through this');
        return true;
      },
    );
    assert.deepEqual(seen.elsewhere, [{ path: '/api/v1/status', key: null }], 'one question, with no key');
    assert.equal(existsSync(file), false);
  });

  test('a redirect is not followed: the question goes where it was addressed and nowhere else', async () => {
    const { made } = fresh('redirect.json');
    seen.elsewhere.length = 0;
    await assert.rejects(
      made.handle({ kind: 'connect', url: `http://127.0.0.1:${redirector.address().port}`, apiKey: KEY }),
      /sends browsers on to another one/,
    );
    assert.equal(seen.elsewhere.length, 0, 'where it pointed was not asked anything');
  });

  test('nothing but a web address and a printable key is tried', async () => {
    const { made } = fresh('invalid.json');
    seen.seerr.length = 0;
    const bad = [
      ['', /Enter the address of Seerr/],
      [42, /Enter the address of Seerr/],
      ['ftp://127.0.0.1', /http:\/\/ or https:\/\//],
      ['file:///etc/passwd', /http:\/\/ or https:\/\/|not an address/],
      [`http://admin:hunter2@127.0.0.1:${seerr.address().port}`, /user name and password/],
      [`${seerrUrl}/?next=1`, /Leave everything after the address out/],
      [`${seerrUrl}/#x`, /Leave everything after the address out/],
      ['http://', /not an address/],
      [`http://${'a'.repeat(250)}`, /too long/],
    ];
    for (const [url, why] of bad) {
      await assert.rejects(made.handle({ kind: 'connect', url, apiKey: KEY }), why, String(url));
    }
    for (const apiKey of ['', 'short', 'has a space in it', `${'k'.repeat(201)}`, 'line\nbreak-in-the-key', 42, null]) {
      await assert.rejects(made.handle({ kind: 'connect', url: seerrUrl, apiKey }), /does not look like a Seerr API key/);
    }
    assert.equal(seen.seerr.length, 0, 'none of it was sent anywhere');
    assert.equal(made.enabled, false);
  });

  test('a bare name is tried where Seerr usually is, and nothing answering is said', async () => {
    const { made } = fresh('bare.json');
    // Nothing here listens on Seerr's port; whatever is on 80 or 443 is not a Seerr.
    await assert.rejects(made.handle({ kind: 'connect', url: '127.0.0.1', apiKey: KEY }), /Seerr is not answering|not the way Seerr does|another one/);
    assert.equal(made.enabled, false);
  });

  test('a Seerr named in .env wins, and Settings can only look', async () => {
    const file = join(dir, 'env-wins.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:1', apiKey: 'a-key-from-settings-long-ago' }));
    const changes = [];
    const made = new SeerrClient({ url: seerrUrl, apiKey: KEY, enabled: true }, {
      art: new MediaArt(), file, onChange: () => changes.push(1),
    });
    await made.load();
    const { status } = await made.handle({ kind: 'status' });
    assert.equal(status.source, 'env');
    assert.equal(status.url, seerrUrl, 'the file\'s, not the one Settings stored');
    assert.equal(status.ok, true);
    await assert.rejects(made.handle({ kind: 'connect', url: seerrUrl, apiKey: KEY }), /\.env file.*Change it there/);
    await assert.rejects(made.handle({ kind: 'disconnect' }), /\.env file.*Remove it there/);
    assert.equal(changes.length, 0);
    assert.ok(existsSync(file), 'and what Settings stored is left alone');
  });

  test('a Seerr that has stopped answering is said in Settings, with why', async () => {
    const down = new SeerrClient({ url: 'http://127.0.0.1:1', apiKey: KEY, enabled: true }, { art: new MediaArt(), file: join(dir, 'down.json') });
    const { status } = await down.handle({ kind: 'status' });
    assert.equal(status.configured, true);
    assert.equal(status.ok, false);
    assert.match(status.error, /Seerr is not answering/);

    const wrong = new SeerrClient({ url: seerrUrl, apiKey: 'no-longer-the-right-key', enabled: true }, { art: new MediaArt(), file: join(dir, 'down2.json') });
    assert.match((await wrong.handle({ kind: 'status' })).status.error, /refused the API key/);
  });

  test('a stored file that is not an address and a key is ignored', async () => {
    for (const [name, text] of [
      ['junk-1.json', 'not json'],
      ['junk-2.json', JSON.stringify({ url: 'ftp://x', apiKey: KEY })],
      ['junk-3.json', JSON.stringify({ url: seerrUrl })],
      ['junk-4.json', 'null'],
    ]) {
      writeFileSync(join(dir, name), text);
      const { made } = fresh(name);
      await made.load();
      assert.equal(made.enabled, false, name);
    }
  });
});

/* ── Through the real backend ──────────────────────────────────────────── */

describe('Seerr: over the panel protocol', () => {
  let home;
  let port;
  let child;

  /** A panel: what it was told on connecting, and every answer since. */
  class Panel {
    constructor() {
      this.health = null;
      this.prefs = null;
      this.answers = [];
    }

    async connect() {
      this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws?t=${PANEL_TOKEN}`);
      this.ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.t === 'hello') {
          this.health = msg.health;
          this.prefs = msg.prefs;
        } else if (msg.t === 'health') this.health = msg.health;
        else if (msg.t === 'prefs') this.prefs = msg.prefs;
        else if (msg.t === 'seerr' || msg.t === 'error') this.answers.push(msg);
      });
      await new Promise((res, rej) => {
        this.ws.once('open', res);
        this.ws.once('error', rej);
      });
      await waitFor(() => this.health !== null, 'hello');
    }

    async ask(id, req) {
      this.ws.send(JSON.stringify({ t: 'seerr', id, req }));
      return waitFor(() => this.answers.find((msg) => msg.ref === id), `an answer to ${req.kind}`);
    }

    close() {
      this.ws?.close();
    }
  }

  async function start(env = {}) {
    port = await freePort();
    child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        PANEL_TOKEN,
        CONFIG_PATH: join(home, 'dashboard.yaml'),
        HA_URL: '',
        HA_TOKEN: '',
        IMMICH_URL: '',
        IMMICH_API_KEY: '',
        SONOS_HOST: '',
        PLEX_URL: pmsUrl,
        PLEX_TOKEN,
        SEERR_URL: '',
        SEERR_API_KEY: '',
        LOG_LEVEL: 'error',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (d) => process.stderr.write(`[seerr backend] ${d}`));
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
      } catch {
        return false;
      }
    }, 'backend to listen');
  }

  async function stop() {
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((r) => {
      child.once('exit', r);
      setTimeout(r, 3000);
    });
  }

  before(() => {
    home = mkdtempSync(join(tmpdir(), 'navigator-seerr-backend-'));
    writeFileSync(join(home, 'dashboard.yaml'), 'version: 1\nui: { title: Seerr Test, timezone: UTC }\nmedia: { players: [] }\n');
  });

  after(async () => {
    await stop();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('connected on one panel, it is there for every panel, and still there after a restart', async () => {
    await start();
    const kitchen = new Panel();
    const hall = new Panel();
    await kitchen.connect();
    await hall.connect();
    try {
      assert.equal(kitchen.health.seerr, false, 'nothing to ask yet');
      assert.equal(kitchen.prefs.plexRequests, true, 'a panel may ask unless it is told not to');

      const refused = await kitchen.ask(1, { kind: 'search', query: 'matrix' });
      assert.equal(refused.t, 'error');
      assert.equal(refused.code, 'seerr_failed');
      assert.match(refused.message, /Seerr is not connected/);

      const connected = await kitchen.ask(2, { kind: 'connect', url: seerrUrl, apiKey: KEY });
      assert.equal(connected.t, 'seerr');
      assert.equal(connected.result.status.ok, true);
      assert.ok(!JSON.stringify(connected).includes(KEY));
      await waitFor(() => hall.health.seerr === true, 'the other panel to hear of it');
      assert.equal(kitchen.health.seerr, true);

      const stored = join(home, 'seerr.json');
      assert.deepEqual(JSON.parse(readFileSync(stored, 'utf8')), { url: seerrUrl, apiKey: KEY }, 'kept beside the config');
      assert.equal(statSync(stored).mode & 0o777, 0o600);

      // The other panel searches: Seerr's titles, marked by this backend's own Plex.
      const found = await hall.ask(3, { kind: 'search', query: 'matrix', libraries: ['1', '2'] });
      assert.equal(found.t, 'seerr');
      assert.equal(titleIn(found.result, 604).state, 'available');
      assert.equal(titleIn(found.result, 604).plex.id, '11');
      assert.equal(titleIn(found.result, 800).plex, null);

      const garbage = await hall.ask(4, { kind: 'request', id: 'DROP TABLE', media: 'movie' });
      assert.equal(garbage.t, 'error');
      assert.equal(garbage.code, 'seerr_failed');

      // A panel in a hallway can be told not to ask.
      hall.ws.send(JSON.stringify({ t: 'pref', id: 5, key: 'plexRequests', value: false }));
      await waitFor(() => hall.prefs.plexRequests === false, 'the preference to be stored');
    } finally {
      kitchen.close();
      hall.close();
    }

    await stop();
    await start();
    const later = new Panel();
    await later.connect();
    try {
      assert.equal(later.health.seerr, true, 'read back from beside the config');
      const status = await later.ask(1, { kind: 'status' });
      assert.equal(status.result.status.source, 'settings');
      assert.equal(status.result.status.version, '2.7.3');
    } finally {
      later.close();
    }
  });

  test('named in .env, it is on from the start and wins over what Settings stored', async () => {
    await stop();
    writeFileSync(join(home, 'seerr.json'), JSON.stringify({ url: 'http://127.0.0.1:1', apiKey: 'what-settings-stored-before' }));
    await start({ SEERR_URL: `${seerrUrl}/`, SEERR_API_KEY: KEY });
    const panel = new Panel();
    await panel.connect();
    try {
      assert.equal(panel.health.seerr, true);
      const status = await panel.ask(1, { kind: 'status' });
      assert.equal(status.result.status.source, 'env');
      assert.equal(status.result.status.url, seerrUrl);
      assert.equal(status.result.status.ok, true);
      const refused = await panel.ask(2, { kind: 'disconnect' });
      assert.equal(refused.t, 'error');
      assert.match(refused.message, /\.env/);
    } finally {
      panel.close();
    }
  });
});
