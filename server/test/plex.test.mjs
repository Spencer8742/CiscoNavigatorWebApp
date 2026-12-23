import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';

/**
 * The Plex tab: browsing a Plex Media Server, and sending what was picked to
 * a player — a configured Apple TV (opened into Plex first) or any other Plex
 * player the server or plex.tv knows about.
 *
 * Three fakes stand in for the three parties: the server, plex.tv and a
 * player listening on its Companion port. The Apple TV bridge and the SSH
 * runner are stubs that record what they were asked to do.
 */

const { PlexClient, MediaArt, iinaCommand, infuseCommand } = await import(fileURLToPath(new URL('../dist/testkit.js', import.meta.url)));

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
const seen = { queues: [], commands: [], relayed: [], reports: [], metaQueries: [], atPlayers: [], realCommands: [] };
let pmsUrl;
let playerPort;
/** What plex.tv lists. Changed per test. */
let resources = [];
/** Whether the server hands out transient tokens, as servers since 2016 do. */
let issuesTokens = true;

/** A Plex player: answers who it is, records every command and every token it is sent. */
function fakePlayer(commands) {
  return listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.atPlayers.push({ path: url.pathname, header: req.headers['x-plex-token'] ?? null, query: url.searchParams.get('token') });
    if (url.pathname === '/resources') {
      res.writeHead(200, { 'content-type': 'text/xml' });
      res.end('<MediaContainer><Player title="Living Room" machineIdentifier="atv-plex-id" product="Plex for Apple TV" /></MediaContainer>');
      return;
    }
    if (url.pathname === '/player/playback/playMedia') {
      commands.push({
        query: Object.fromEntries(url.searchParams),
        target: req.headers['x-plex-target-client-identifier'],
        token: req.headers['x-plex-token'] ?? null,
      });
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

before(async () => {
  player = await fakePlayer(seen.commands);
  playerPort = player.address().port;
  // The same player as plex.tv lists it, for a GDM entry that claims its id.
  realPlayer = await fakePlayer(seen.realCommands);

  pms = await listen((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.headers['x-plex-token'] !== TOKEN) return json(res, {}, 401);
    switch (url.pathname) {
      case '/':
        return json(res, { MediaContainer: { machineIdentifier: MACHINE, friendlyName: 'Basement' } });
      case '/library/sections':
        return json(res, { MediaContainer: { Directory: [
          { key: '1', title: 'Films', type: 'movie' },
          { key: '2', title: 'TV', type: 'show' },
          { key: '3', title: 'Holiday Photos', type: 'photo' },
          { key: '4', title: 'Music', type: 'artist' },
        ] } });
      case '/library/onDeck':
        return json(res, { MediaContainer: { Metadata: [
          { ratingKey: '50', type: 'episode', title: 'Pilot', grandparentTitle: 'Some Show', parentIndex: 1, index: 1,
            duration: 1_800_000, viewOffset: 600_000, grandparentThumb: '/library/metadata/40/thumb/1',
            grandparentArt: '/library/metadata/40/art/1', summary: `  It begins.\n\n${'A long evening follows. '.repeat(40)}` },
        ] } });
      case '/library/recentlyAdded':
        // Only music was added lately, and music is not offered.
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '70', type: 'album', title: 'An Album' }] } });
      case '/:/timeline':
      case '/:/scrobble':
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
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '10', type: 'movie', title: 'A Film', viewOffset: 120_000,
          thumb: '/library/metadata/10/thumb/9', Media: [{ Part: [{ key: '/library/parts/901/1700000000/file.mkv' }] }] }] } });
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
          grandparentTitle: "Bob's Show",
          Marker: [
            { type: 'intro', startTimeOffset: 30_000, endTimeOffset: 90_000 },
            { type: 'credits', startTimeOffset: 1_700_000, endTimeOffset: 1_790_000 },
            { type: 'commercial', startTimeOffset: 500_000, endTimeOffset: 600_000 },
          ],
          Media: [{ Part: [{ key: '/library/parts/902/1700000000/file.mp4', Stream: [
            { streamType: 2, key: '/library/streams/70' },
            { streamType: 3, displayTitle: 'English (embedded)' },
            { streamType: 3, key: '/library/streams/77', displayTitle: "Bob's English (SRT)", languageCode: 'eng' },
            { streamType: 3, key: '/elsewhere/78' },
          ] }] }] }] } });
      case '/library/metadata/51':
        return json(res, { MediaContainer: { Metadata: [{ ratingKey: '51', type: 'episode', title: 'Second', grandparentTitle: "Bob's Show",
          Media: [{ Part: [{ key: '/library/parts/903/1700000000/file.mp4' }] }] }] } });
      case '/playQueues':
        assert.equal(req.method, 'POST');
        seen.queues.push(Object.fromEntries(url.searchParams));
        // A continuous queue from the pilot runs on into the next episode.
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
      case '/player/playback/playMedia':
        seen.relayed.push(Object.fromEntries(url.searchParams));
        res.writeHead(200);
        return res.end();
      default:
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

const MAC = { id: 'mac_studio', host: '10.0.0.5', username: 'spencer', name: 'Mac Studio', iina: true };

function client({ appleTvs = [], power = 'on', calls = [], ssh = [], sshAnswer = null, listeners = [], mpv = [] } = {}) {
  return new PlexClient({ url: pmsUrl, token: TOKEN, enabled: true }, {
    art: new MediaArt(),
    appleTvs: () => appleTvs,
    appleTvStates: () => appleTvs.map((tv) => ({ id: tv.id, power })),
    appleTvCommand: async (device, op) => { calls.push(['command', device, op]); return null; },
    openApp: async (device, bundle) => { calls.push(['open', device, bundle]); return null; },
    sshHosts: () => ssh,
    runSsh: async (host, command) => { calls.push(['ssh', host, command]); return sshAnswer; },
    iinaWatch: (host, listener) => listeners.push({ host, listener }),
    iinaMpv: async (host, args) => { mpv.push({ host, args }); return null; },
    plexTv: `http://127.0.0.1:${plexTv.address().port}`,
    playerPort,
    readyMs: 3_000,
  });
}

describe('browsing', () => {
  test('the front page has Continue Watching and the video libraries, and no token', async () => {
    const result = await client().handle({ kind: 'home' });
    assert.equal(result.kind, 'home');
    assert.equal(result.server, 'Basement');
    assert.deepEqual(result.sections.map((s) => s.title), ['Continue Watching', 'Libraries']);
    const deck = result.sections[0].items[0];
    assert.equal(deck.kind, 'episode');
    assert.equal(deck.subtitle, 'Some Show · S1 E1');
    assert.equal(deck.resume, 600);
    assert.match(deck.art, /^\/img\/art\?k=[0-9a-f]{16}$/);
    // Photos cannot be played on a TV from here, and music is not wanted on
    // this page, so neither library is offered — nor a recently added album.
    assert.deepEqual(result.sections[1].items.map((i) => i.title), ['Films', 'TV']);
    assert.ok(!JSON.stringify(result).includes(TOKEN), 'the Plex token must never reach the panel');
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
    assert.equal(result.sections[1].items[0].backdrop, null);
    assert.equal(result.sections[1].items[0].summary, null);
  });

  test('a library pages, and says there is more', async () => {
    const result = await client().handle({ kind: 'open', id: '1', library: true });
    assert.equal(result.kind, 'list');
    assert.equal(result.more, true);
    assert.deepEqual(result.items[0], {
      id: '10', kind: 'movie', title: 'A Film', subtitle: '1999 · 90 min', art: result.items[0].art,
      backdrop: null, summary: null,
      browsable: false, playable: true, duration: 5400, resume: null, watched: true,
    });
  });

  test('an id the panel made up is refused before anything is fetched', async () => {
    await assert.rejects(client().handle({ kind: 'open', id: '../../clients' }), /Not a Plex item/);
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

describe('playing on a Mac in IINA', () => {
  test('a Mac marked iina is listed after the Apple TVs; one that is not, is not', async () => {
    resources = [];
    const other = { ...MAC, id: 'laptop', name: 'Laptop', iina: false };
    const result = await client({ ssh: [MAC, other], appleTvs: [{ id: 'living', name: 'Living Room', host: '10.9.9.9', shortcuts: [] }] })
      .handle({ kind: 'targets' });
    assert.deepEqual(result.targets.map((t) => t.id), ['atv:living', 'mac:mac_studio', 'plex:shield-id']);
    assert.equal(result.targets[1].product, 'IINA on Mac');
    assert.equal(result.targets[1].name, 'Mac Studio');
  });

  test('the file is opened in IINA over SSH, resuming, with a transient token', async () => {
    const calls = [];
    const result = await client({ ssh: [MAC], calls }).handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true });
    assert.deepEqual(result, { kind: 'played', target: 'mac:mac_studio' });
    assert.equal(calls.length, 1);
    const [, host, command] = calls[0];
    assert.equal(host, 'mac_studio');
    const link = command.match(/^caffeinate -u -t 1; open '(iina:\/\/open\?[^']+)'$/)?.[1];
    assert.ok(link, command);
    const query = new URL(link).searchParams;
    const media = new URL(query.get('url'));
    assert.equal(media.origin, pmsUrl);
    assert.equal(media.pathname, '/library/parts/901/1700000000/file.mkv');
    assert.equal(media.searchParams.get('X-Plex-Token'), 'transient-abc');
    assert.ok(!command.includes(TOKEN), 'the long-lived token must not reach the Mac');
    assert.equal(query.get('mpv_start'), '120');
  });

  test('start over leaves the start out', async () => {
    const calls = [];
    await client({ ssh: [MAC], calls }).handle({ kind: 'play', id: '50', target: 'mac:mac_studio', resume: false });
    const query = new URL(calls[0][2].match(/open '([^']+)'/)[1]).searchParams;
    assert.equal(query.get('mpv_start'), null);
    assert.equal(new URL(query.get('url')).pathname, '/library/parts/902/1700000000/file.mp4');
  });

  test('a season is refused with what to pick instead', async () => {
    await assert.rejects(
      client({ ssh: [MAC] }).handle({ kind: 'play', id: '60', target: 'mac:mac_studio', resume: true }),
      /one file at a time\. Choose an episode/,
    );
  });

  test('a part key that is not one is refused before anything runs', async () => {
    const calls = [];
    await assert.rejects(
      client({ ssh: [MAC], calls }).handle({ kind: 'play', id: '61', target: 'mac:mac_studio', resume: true }),
      /no playable file/,
    );
    assert.deepEqual(calls, []);
  });

  test('a Mac that is not marked iina is refused', async () => {
    const calls = [];
    await assert.rejects(
      client({ ssh: [{ ...MAC, iina: false }], calls }).handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true }),
      /not set up to play Plex/,
    );
    assert.deepEqual(calls, []);
  });

  test('open failing says to check IINA and the login', async () => {
    await assert.rejects(
      client({ ssh: [MAC], sshAnswer: 'mac_studio: command exited 1' })
        .handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true }),
      /could not open IINA/,
    );
  });

  test('nothing in the media link can leave the quoted argument', () => {
    const command = iinaCommand("http://pms/library/parts/1/2/file.mkv?X-Plex-Token=it's'; rm -rf ~; echo (x)! *", 5);
    const quoted = command.slice(command.indexOf("'"));
    assert.match(quoted, /^'[^']*'$/);
    assert.ok(!/[\s;$`\\]/.test(quoted), quoted);
  });
});

describe('playing on a Mac in Infuse', () => {
  const INFUSE = { ...MAC, iina: false, infuse: true };
  const linkOf = (command) => {
    const link = command.match(/^caffeinate -u -t 1; open '(infuse:\/\/x-callback-url\/play\?[^']+)'$/)?.[1];
    assert.ok(link, command);
    return new URL(link).searchParams;
  };

  test('a Mac marked infuse is listed before IINA on the same Mac', async () => {
    resources = [];
    const result = await client({ ssh: [{ ...MAC, infuse: true }] }).handle({ kind: 'targets' });
    assert.deepEqual(result.targets.map((t) => t.id), ['infuse:mac_studio', 'mac:mac_studio', 'plex:shield-id']);
    assert.equal(result.targets[0].product, 'Infuse on Mac');
  });

  test('the file is opened in Infuse, resuming, named, with a transient token', async () => {
    const calls = [];
    const listeners = [];
    const result = await client({ ssh: [INFUSE], calls, listeners }).handle({ kind: 'play', id: '10', target: 'infuse:mac_studio', resume: true });
    assert.deepEqual(result, { kind: 'played', target: 'infuse:mac_studio' });
    const [, host, command] = calls[0];
    assert.equal(host, 'mac_studio');
    const query = linkOf(command);
    const media = new URL(query.get('url'));
    assert.equal(media.pathname, '/library/parts/901/1700000000/file.mkv');
    assert.equal(media.searchParams.get('X-Plex-Token'), 'transient-abc');
    assert.ok(!command.includes(TOKEN), 'the long-lived token must not reach the Mac');
    assert.equal(query.get('position'), '120');
    assert.equal(query.get('filename'), 'A Film.mkv');
    assert.equal(query.get('sub'), null);
    assert.deepEqual(listeners, [], 'Infuse is not followed');
  });

  test("Plex's subtitle file goes with it; start over leaves the position out", async () => {
    const calls = [];
    await client({ ssh: [INFUSE], calls }).handle({ kind: 'play', id: '50', target: 'infuse:mac_studio', resume: false });
    const query = linkOf(calls[0][2]);
    assert.equal(query.get('position'), null);
    const sub = new URL(query.get('sub'));
    assert.equal(sub.pathname, '/library/streams/77');
    assert.equal(sub.searchParams.get('X-Plex-Token'), 'transient-abc');
  });

  test('a season is refused, and so is a Mac not marked infuse', async () => {
    await assert.rejects(
      client({ ssh: [INFUSE] }).handle({ kind: 'play', id: '60', target: 'infuse:mac_studio', resume: true }),
      /one file at a time\. Choose an episode/,
    );
    const calls = [];
    await assert.rejects(
      client({ ssh: [MAC], calls }).handle({ kind: 'play', id: '10', target: 'infuse:mac_studio', resume: true }),
      /Mark it infuse: true/,
    );
    assert.deepEqual(calls, []);
  });

  test('open failing says to check Infuse and the login', async () => {
    await assert.rejects(
      client({ ssh: [INFUSE], sshAnswer: 'mac_studio: command exited 1' })
        .handle({ kind: 'play', id: '10', target: 'infuse:mac_studio', resume: true }),
      /could not open Infuse/,
    );
  });

  test('nothing in the link can leave the quoted argument', () => {
    const bad = "http://pms/x?t=it's'; rm -rf ~; echo (x)! *";
    const command = infuseCommand(bad, 5, "Bob's Film: (1999)!.mkv", bad);
    const quoted = command.slice(command.indexOf("'"));
    assert.match(quoted, /^'[^']*'$/);
    assert.ok(!/[\s;$`\\]/.test(quoted), quoted);
  });
});

describe('IINA watch state reaches Plex', () => {
  const PATH = `${'http://127.0.0.1'}/library/parts/901/1700000000/file.mkv?X-Plex-Token=transient-abc`;
  const status = (over = {}) => ({ position: 120, duration: 5400, paused: false, volume: 100, muted: false, path: PATH, title: 'file.mkv', ...over });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  test('the Mac is followed after playing, and its position is reported as a timeline', async () => {
    seen.reports.length = 0;
    const listeners = [];
    await client({ ssh: [MAC], listeners }).handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true });
    assert.equal(listeners.length, 1);
    assert.equal(listeners[0].host, 'mac_studio');
    const { listener } = listeners[0];
    const about = listener.describe(status());
    assert.equal(about.title, 'A Film');
    assert.match(about.art, /^\/img\/art\?k=[0-9a-f]{16}$/, 'the poster, proxied, never the server');
    // A film with no markers and no next episode has nothing to skip or offer.
    assert.equal(about.skip, null);
    assert.equal(listener.describe(status({ position: 5390 })).next, null);

    listener.status(status());
    await settle();
    assert.equal(seen.reports.length, 1);
    const [report] = seen.reports;
    assert.equal(report.path, '/:/timeline');
    assert.equal(report.query.ratingKey, '10');
    assert.equal(report.query.key, '/library/metadata/10');
    assert.equal(report.query.state, 'playing');
    assert.equal(report.query.time, '120000');
    assert.equal(report.query.duration, '5400000');
    assert.match(report.client, /-iina-mac_studio$/);
    assert.equal(report.device, 'Mac Studio');

    // The same state again within the interval is not sent again; a pause is.
    listener.status(status({ position: 125 }));
    listener.status(status({ position: 126, paused: true }));
    await settle();
    assert.deepEqual(seen.reports.map((r) => r.query.state), ['playing', 'paused']);
  });

  test('90% watched is scrobbled once, and stopping reports where it stopped', async () => {
    seen.reports.length = 0;
    const listeners = [];
    await client({ ssh: [MAC], listeners }).handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true });
    const { listener } = listeners[0];
    listener.status(status({ position: 4900 }));
    listener.status(status({ position: 4905 }));
    listener.end();
    listener.end();
    await settle();
    const scrobbles = seen.reports.filter((r) => r.path === '/:/scrobble');
    assert.equal(scrobbles.length, 1);
    assert.equal(scrobbles[0].query.key, '10');
    const timelines = seen.reports.filter((r) => r.path === '/:/timeline');
    assert.deepEqual(timelines.map((r) => r.query.state), ['playing', 'stopped']);
    assert.equal(timelines.at(-1).query.time, '4905000');
  });

  test('something else opened in IINA ends the report rather than being reported', async () => {
    seen.reports.length = 0;
    const listeners = [];
    await client({ ssh: [MAC], listeners }).handle({ kind: 'play', id: '10', target: 'mac:mac_studio', resume: true });
    const { listener } = listeners[0];
    // Before the file is open, IINA may still show the last one: ignored.
    listener.status(status({ path: 'http://127.0.0.1/library/parts/5/1/file.mp4' }));
    listener.status(status({ position: 300 }));
    listener.status(status({ position: 9999, path: '/Users/me/holiday.mov' }));
    listener.status(status({ position: 400 }));
    await settle();
    assert.deepEqual(seen.reports.map((r) => [r.query.state, r.query.time]), [['playing', '300000'], ['stopped', '300000']]);
    assert.equal(listener.describe(status({ path: '/Users/me/holiday.mov' })), null);
  });
});

describe('an episode in IINA', () => {
  const EP = 'http://127.0.0.1/library/parts/902/1700000000/file.mp4?X-Plex-Token=transient-abc';
  const status = (over = {}) => ({
    position: 45, duration: 1800, paused: false, volume: 100, muted: false, eof: false, fullscreen: false, speed: 1,
    path: EP, title: 'file.mp4', ...over,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));
  const MAC = { id: 'mac_studio', host: '10.0.0.5', username: 'spencer', name: 'Mac Studio', iina: true, screens: [] };

  async function playPilot() {
    const listeners = [];
    const mpv = [];
    const calls = [];
    seen.metaQueries.length = 0;
    await client({ ssh: [MAC], listeners, mpv, calls }).handle({ kind: 'play', id: '50', target: 'mac:mac_studio', resume: true });
    await settle();
    return { listener: listeners[0].listener, listeners, mpv, calls };
  }

  test('markers are asked for, and become Skip Intro and Skip Credits while on screen', async () => {
    const { listener } = await playPilot();
    assert.equal(seen.metaQueries[0].includeMarkers, '1');
    assert.deepEqual(listener.describe(status({ position: 45 })).skip, { kind: 'intro', to: 90 });
    assert.equal(listener.describe(status({ position: 89.5 })).skip, null, 'nothing left to skip in the last second');
    assert.equal(listener.describe(status({ position: 550 })).skip, null, 'a commercial marker is not offered');
    assert.deepEqual(listener.describe(status({ position: 1750 })).skip, { kind: 'credits', to: 1790 });
  });

  test('the next episode comes from a continuous queue and is offered from the credits', async () => {
    const { listener } = await playPilot();
    assert.equal(listener.describe(status({ position: 600 })).next, null);
    const next = listener.describe(status({ position: 1750 })).next;
    assert.equal(next.id, '51');
    assert.equal(next.title, 'S1 E2 · Second');
    assert.match(next.art, /^\/img\/art\?k=[0-9a-f]{16}$/);
  });

  test("Plex's subtitle files are added once the file is open, and only those", async () => {
    const { listener, mpv } = await playPilot();
    assert.equal(mpv.length, 0, 'not before IINA has the file');
    listener.status(status());
    listener.status(status({ position: 50 }));
    assert.equal(mpv.length, 1);
    const [cmd, url, flag, title, lang] = mpv[0].args;
    assert.equal(cmd, 'sub-add');
    assert.equal(new URL(url).pathname, '/library/streams/77');
    assert.equal(new URL(url).searchParams.get('X-Plex-Token'), 'transient-abc');
    assert.deepEqual([flag, title, lang], ['auto', "Bob's English (SRT)", 'eng']);
  });

  test('IINA closing the file at its end plays the next episode', async () => {
    const { listener, listeners, calls } = await playPilot();
    listener.status(status({ position: 1795 }));
    listener.status(status({ path: '', position: null, duration: null }));
    await settle();
    const opened = calls.filter(([what]) => what === 'ssh').map(([, , command]) => command);
    assert.equal(opened.length, 2);
    assert.match(decodeURIComponent(opened[1]), /\/library\/parts\/903\//);
    assert.equal(listeners.length, 2, 'the next episode is followed in turn');
  });

  test('a file replaced mid-episode does not jump to the next one', async () => {
    const { listener, calls } = await playPilot();
    listener.status(status({ position: 700 }));
    listener.status(status({ path: '/Users/me/holiday.mov', position: 3 }));
    await settle();
    assert.equal(calls.filter(([what]) => what === 'ssh').length, 1);
  });

  test('Play next from the panel goes straight there', async () => {
    const { listener, calls } = await playPilot();
    listener.status(status({ position: 300 }));
    assert.equal(await listener.playNext(), null);
    const opened = calls.filter(([what]) => what === 'ssh').map(([, , command]) => command);
    assert.match(decodeURIComponent(opened.at(-1)), /\/library\/parts\/903\//);
  });
});

