import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadEnv } from '~/env.ts';
import { logger } from '~/lib/log.ts';
import { ConfigStore } from '~/config/load.ts';
import { DEVICE_LISTS } from '~/config/added.ts';
import { panelConfig } from '~/config/panel.ts';
import { StaticFiles } from '~/http/static.ts';
import { applySecurityHeaders } from '~/http/headers.ts';
import { PanelAuth } from '~/http/auth.ts';
import { MediaArt } from '~/http/media-art.ts';
import { Hub } from '~/hub/index.ts';
import { HaClient } from '~/ha/client.ts';
import { HaStore, isEmptyPatch } from '~/ha/store.ts';
import { MeetingRefresher } from '~/ha/meetings.ts';
import { ServiceGuard } from '~/ha/services.ts';
import { SonosClient } from '~/sonos/client.ts';
import { SonosStore } from '~/sonos/store.ts';
import { SonosEvents } from '~/sonos/events.ts';
import { SonosCommands } from '~/sonos/commands.ts';
import { SonosBrowser } from '~/sonos/browse.ts';
import { SpotifySearch } from '~/sonos/spotify.ts';
import { UriRegistry } from '~/sonos/uris.ts';
import { MediaShelf } from '~/sonos/shelf.ts';
import { MusicServices } from '~/sonos/music.ts';
import { canSearch } from '~/sonos/services.ts';
import { CastKeeper } from '~/cast/keeper.ts';
import { Controls } from '~/controls/index.ts';
import { AppleTvBridge } from '~/apple-tv/index.ts';
import { DeviceSetup } from '~/config/setup.ts';
import { RoomEditor } from '~/config/room-editor.ts';
import { cachedEntityRegistry } from '~/ha/registry.ts';
import { keyLightFinder, mdcFinder, webosFinder } from '~/config/finders.ts';
import { PrefsStore } from '~/config/prefs.ts';
import { ImmichClient } from '~/immich/client.ts';
import { PlexClient } from '~/plex/client.ts';
import { SeerrClient } from '~/seerr/client.ts';
import { ZunoClient } from '~/zuno/client.ts';
import { ImmichImages } from '~/immich/images.ts';
import { Playlist } from '~/immich/playlist.ts';
import { PushNotifier, PushRequestError } from '~/push/index.ts';
import { NotificationRules } from '~/push/rules.ts';
import { MUSIC_VERBS } from '@shared/protocol.ts';
import type {
  BackendHealth,
  MusicSource,
  Player,
  PlayerQueue,
  ServiceLink,
} from '@shared/protocol.ts';

const log = logger('server');

const VERSION = process.env['APP_VERSION'] ?? 'dev';
const STARTED_AT = Date.now();
/** A subscription is ~500 bytes and a notification is capped well under this. */
const MAX_PUSH_BODY_BYTES = 16 * 1024;
/** What Zuno's webhook sends is a few hundred bytes: a title, a position and who is watching. */
const MAX_ZUNO_BODY_BYTES = 8 * 1024;

/** One second of 8 kHz mono silence, as a WAV. See the /silence.wav route. */
const SILENCE = silentWav(8000);

function silentWav(samples: number): Buffer {
  const buf = Buffer.alloc(44 + samples);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); // PCM header size
  buf.writeUInt16LE(1, 20); // format: PCM
  buf.writeUInt16LE(1, 22); // channels: mono
  buf.writeUInt32LE(samples, 24); // sample rate
  buf.writeUInt32LE(samples, 28); // byte rate (8-bit mono = rate)
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(samples, 40);
  // 8-bit PCM is unsigned: silence is 128, not 0.
  buf.fill(128, 44);
  return buf;
}

/**
 * Backend entry point.
 *
 * Wires: environment, config (with hot reload), static serving, the panel
 * WebSocket hub, the Home Assistant bridge, and health reporting. The Immich
 * client (phase 6) plugs into the remaining `HubDeps` hook without changing
 * anything else here.
 */

async function main(): Promise<void> {
  const env = loadEnv();

  const config = new ConfigStore(env.configPath);
  const loaded = await config.load();
  if (!loaded) {
    log.warn(
      `No usable config at ${config.path}. Starting with defaults — ` +
        'copy config/dashboard.example.yaml to get going.',
    );
  }
  config.watch();

  const auth = new PanelAuth(env.panelToken);

  /* Web Push to devices that have the panel on their home screen. Keys and
     subscriptions live beside the config; see push/index.ts.

     Awaited HERE, before anything below starts a timer or a request: the
     callbacks those schedule reach for `hub`, which is not declared until
     much further down, and an await after them lets them run first. */
  const push = new PushNotifier({
    dir: dirname(env.configPath),
    subject: env.push.subject,
    keys: env.push.publicKey ? { publicKey: env.push.publicKey, privateKey: env.push.privateKey } : null,
  });
  await push.start();
  const mediaArt = new MediaArt();

  /*
   * Seerr: requesting what the Plex library does not have. Its address and
   * key come from .env or from Settings, and what Settings stored is read
   * here — with the other await, before anything below starts a timer.
   *
   * Plex and the hub are built further down, so both are reached for when
   * they are needed rather than now.
   */
  const seerr = new SeerrClient(env.seerr, {
    art: mediaArt,
    file: join(dirname(env.configPath), 'seerr.json'),
    plex: {
      locate: (wanted, query, libraries) => plexClient?.locate(wanted, query, libraries) ?? Promise.resolve(new Map()),
      seasons: (show) => plexClient?.seasons(show) ?? Promise.resolve(new Map()),
    },
    // A Seerr connected on one panel turns requesting on for all of them.
    onChange: () => hub?.broadcastHealth(getHealth()),
  });
  await seerr.load();

  /* ── Immich ──────────────────────────────────────────────────────────────
     The playlist holds the slideshow position server-side, so RoomOS wiping
     the panel's storage overnight does not restart the slideshow. */
  const immich = new ImmichClient(env.immich);
  const immichImages = new ImmichImages(env.immich);
  const playlist = new Playlist(immich, config.current);

  /** Liveness for the health report, refreshed on a slow timer. */
  let immichReachable = false;
  let lastImmichError: string | null = null;

  /**
   * Publish the current Immich status if it has changed.
   *
   * Called after every Immich interaction, not just the slow poll — a
   * slideshow refill that fails at 03:00 should light up the panel then,
   * rather than up to a minute later when the timer next fires.
   */
  const noteImmichStatus = (ok: boolean): void => {
    const err = immich.lastError?.message ?? null;
    // Re-publish when the *reason* changes too, not only the up/down bit:
    // going from a bad API key to a bad album id keeps health "disconnected"
    // while completely changing what the user has to go and fix.
    if (ok === immichReachable && err === lastImmichError) return;
    immichReachable = ok;
    lastImmichError = err;
    log.info(`Immich link: ${ok ? 'connected' : `disconnected — ${err ?? 'unknown'}`}`);
    hub.broadcastHealth(getHealth());
  };

  if (env.immich.enabled) {
    const pingImmich = async (): Promise<void> => {
      noteImmichStatus(await immich.ping());
    };
    void pingImmich();
    // Slow on purpose: Immich is used on demand, so this only feeds the
    // Settings screen. A tight poll would be pure noise.
    setInterval(() => void pingImmich(), 60_000).unref();
  }

  const panelRoot = resolvePanelRoot();
  log.info(`Serving panel from ${panelRoot}`);
  const files = new StaticFiles(panelRoot);

  /* ── Home Assistant bridge ───────────────────────────────────────────────
     The store is constructed before the client so it is ready to absorb the
     first snapshot, which arrives within milliseconds of authenticating. */

  const prefs = new PrefsStore(env.configPath);

  const store = new HaStore(config.current);

  /** Pending "we have genuinely lost touch" timer. See onStateChange below. */
  let unavailableTimer: ReturnType<typeof setTimeout> | undefined;

  /** Set when Sonos subscriptions exist but no event has ever arrived. */
  let sonosSilence: string | null = null;

  /**
   * The household's music services, as the panel needs to see them.
   *
   * Three booleans rather than the service record: the panel decides whether
   * to draw a search chip and whether to offer to connect, and neither of
   * those is helped by knowing a SMAPI endpoint or an auth policy name.
   */
  const musicSourceList = (): MusicSource[] =>
    musicServices.list().map((service) => {
      const lastError = musicServices.lastLinkError(service.sid);
      const spotifySearchReady = env.spotify.enabled && service.name.toLowerCase() === 'spotify';
      return {
        sid: service.sid,
        name: service.name,
        ready:
          spotifySearchReady || service.auth === 'Anonymous' || musicServices.linked(service.sid),
        searchable: spotifySearchReady || canSearch(service),
        linkable: service.auth === 'DeviceLink' || service.auth === 'AppLink',
        ...(service.auth === 'UserId'
          ? { blocked: `${service.name} requires a password sign-in that this panel does not support. Add favourites in the Sonos app to play them here.` }
          : service.auth === 'Anonymous'
            ? { blocked: `${service.name} does not offer account linking here. Try browsing again, or add favourites in the Sonos app to play them here.` }
            : {}),
        ...(lastError === null ? {} : { lastError }),
      };
    });

  /**
   * Connect or disconnect a music service.
   *
   * Every outcome ends with the panels being told, because linking Plex on the
   * kitchen panel should light Plex up on the hallway one without anybody
   * having to go and prod it.
   */
  const linkService = async (
    sid: number,
    op: 'begin' | 'poll' | 'forget',
  ): Promise<ServiceLink> => {
    if (op === 'forget') {
      await musicServices.unlink(sid);
      hub.broadcastSources(musicSourceList());
      return { sid, state: 'waiting' };
    }

    if (op === 'begin') {
      const prompt = await musicServices.beginLink(sid);
      return {
        sid,
        state: 'prompt',
        url: prompt.url,
        ...(prompt.code ? { code: prompt.code } : {}),
      };
    }

    const done = await musicServices.pollLink(sid);
    if (done) hub.broadcastSources(musicSourceList());
    return { sid, state: done ? 'linked' : 'waiting' };
  };

  const getHealth = (): BackendHealth => ({
    ha: env.ha.enabled ? haClient.state : 'disconnected',
    immich: env.immich.enabled ? (immichReachable ? 'connected' : 'disconnected') : 'disconnected',
    immichError: env.immich.enabled ? (immich.lastError?.message ?? null) : null,
    plex: env.plex.enabled,
    seerr: seerr.enabled,
    zuno: env.zuno.enabled,
    sonos: env.sonos.enabled ? sonosClient.state : 'disabled',
    // A household we can reach but whose events never arrive is a specific,
    // actionable problem, and it outranks a stale connection error.
    sonosError: env.sonos.enabled ? (sonosSilence ?? sonosClient.lastError) : null,
    sonosUpdates: env.sonos.enabled ? sonosStore.updates : 'off',
    haLastMessage: haClient.lastMessageAt ? new Date(haClient.lastMessageAt).toISOString() : null,
    uptime: Math.floor((Date.now() - STARTED_AT) / 1000),
    version: VERSION,
  });

  const server = createServer((req, res) => {
    /*
     * Every route catches what it expects to go wrong. This is for what it
     * does not: an unexpected throw used to surface only as a logged
     * unhandled rejection, with the request left open until the client gave
     * up. Answer it instead. The query string is not logged — it can carry
     * the panel token.
     */
    handleRequest(req, res).catch((err: unknown) => {
      log.error(`${req.method ?? '?'} ${(req.url ?? '').split('?')[0]} failed:`, err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } else {
        res.destroy();
      }
    });
  });

  const haClient = new HaClient(env.ha, {
    onEntityEvent(event) {
      const patch = store.apply(event);
      if (!isEmptyPatch(patch)) hub.broadcastPatch(patch);
      meetingRefresher.check();
      notificationRules.check();
    },

    onResubscribe() {
      // The whole world is about to be re-sent. Tell the store so it diffs
      // rather than repaints — see ha/store.ts.
      store.beginResync();
    },

    onStateChange(state) {
      log.info(`Home Assistant link: ${state}`);

      /*
       * Losing the link does NOT immediately grey out the dashboard.
       *
       * Home Assistant restarting for an update is a ten-to-thirty second
       * event that happens regularly. Marking every entity unavailable the
       * instant the socket drops would make each of those a visible,
       * full-screen flicker: everything greys out, then everything repaints.
       * It also defeats the resync diff in ha/store.ts entirely — if we mark
       * everything unavailable on the way down, then every entity genuinely
       * differs on the way back up and the "diff" is a full repaint.
       *
       * So: keep showing last-known state, and let the connection indicator
       * carry the honest signal that we are not currently in touch. Only
       * after the grace period — when this has stopped being a blip and
       * started being an outage — do we admit we no longer know, because at
       * that point continuing to claim a light is on would be a lie the user
       * might act on.
       */
      if (state === 'connected') {
        clearTimeout(unavailableTimer);
        unavailableTimer = undefined;
      } else if (unavailableTimer === undefined) {
        unavailableTimer = setTimeout(() => {
          unavailableTimer = undefined;
          log.warn(
            `Home Assistant unreachable for ${env.ha.unavailableGraceMs}ms — ` +
              'marking entities unavailable',
          );
          const patch = store.markUnavailable();
          if (!isEmptyPatch(patch)) hub.broadcastPatch(patch);
        }, env.ha.unavailableGraceMs);
      }

      hub.broadcastHealth(getHealth());
    },
  });

  /* Presses each RoomOS device's refresh_meetings when a call starts or ends
     and on the half hour, so the tile's meeting list needs no refresh key.
     See ha/meetings.ts. */
  const meetingRefresher = new MeetingRefresher({
    getConfig: () => config.current,
    getState: (id) => store.get(id),
    press: (id) => haClient.callService('button', 'press', id),
  });

  /* `notifications:` in dashboard.yaml — meeting warnings and the
     nobody-home watch, read off the store and sent through `push`. */
  const notificationRules = new NotificationRules({
    getConfig: () => config.current,
    peek: (id) => store.peek(id),
    send: (message, target) => push.send(message, target),
  });

  /*
   * A preference change re-sends every panel ITS OWN preferences.
   *
   * Not a broadcast of one value: a change to the shared default reaches
   * panels that have not overridden it, and must not overwrite the ones that
   * have. See PrefsStore for how the two scopes resolve.
   */
  prefs.onChange(() => hub.refreshPrefs());

  const services = new ServiceGuard(haClient, store);

  /* ── Sonos ───────────────────────────────────────────────────────────────
     The music half of the panel, and the only upstream besides Home Assistant
     this app opens. Everything about music — which speakers exist, what they
     are playing, the queue, the library — comes off the speakers themselves
     on the LAN. See docs/SONOS.md. */

  const sonosClient = new SonosClient(env.sonos, {
    onStateChange() {
      // No grace period, unlike Home Assistant: a speaker whose state we
      // cannot verify should stop claiming to be playing, and there is no
      // equivalent of "the light is probably still on".
      hub.broadcastHealth(getHealth());
    },
    onExpectationLapsed() {
      // A regroup was asked for and the household never announced it: draw
      // the groups as they really are again.
      sonosStore.regrouped();
    },
  });

  /*
   * Event subscriptions. One of the two upstreams that connect INWARD — the
   * other is Zuno's webhook, when ZUNO_ENABLED is on, which has a route and a
   * gate of its own below. A speaker POSTs NOTIFY to a callback URL we hand
   * it, which is why there is an unauthenticated route below and why the
   * callback address has to be one the speakers can actually reach.
   */
  const sonosEvents = new SonosEvents({
    onEvent: (event) => void sonosStore.applyEvent(event),

    onSilence(message) {
      // Subscribed, but nothing is arriving — almost always Docker bridge
      // networking. The store falls back to polling; this is what tells
      // somebody why the panel is a few seconds behind the house.
      log.warn(message);
      sonosSilence = message;
      hub.broadcastHealth(getHealth());
    },

    callbackHost: env.sonos.callbackHost,
    port: env.port,
  });

  const sonosStore = new SonosStore({
    client: sonosClient,
    events: sonosEvents,
    art: mediaArt,
    listeners: {
      onChange() {
        hub.broadcastPlayers(...musicSnapshot());
      },

      onUpdatesChange(mode) {
        // Recovering from polling back to live is otherwise invisible, and
        // somebody who has just set SONOS_CALLBACK_HOST wants to see it work.
        if (mode === 'live') sonosSilence = null;
        hub.broadcastHealth(getHealth());
      },
    },
    hasPanels: () => hub.panelCount > 0,
  });

  /*
   * The panel never holds a URI a speaker would fetch — only a key this
   * process minted from something a browse produced. Same rule, and the same
   * reasoning, as the artwork registry beside it. See sonos/uris.ts.
   */
  const sonosUris = new UriRegistry();
  const mediaShelf = new MediaShelf(join(dirname(env.configPath), 'media-shelf.json'), sonosUris);
  const sonosCommands = new SonosCommands(sonosClient, sonosStore, sonosUris, mediaShelf);

  /*
   * The household's music services, and the tokens that let us call them.
   *
   * Stored beside the config with the TV pairing keys — service credentials
   * that must survive a redeploy, or every service would have to be linked
   * again each time the container restarts.
   */
  const musicServices = new MusicServices(
    sonosClient,
    join(dirname(env.configPath), 'music-services.json'),
  );
  const spotify = new SpotifySearch(env.spotify, sonosClient, sonosUris, mediaArt, musicServices);

  const sonosBrowser = new SonosBrowser({
    client: sonosClient,
    store: sonosStore,
    uris: sonosUris,
    art: mediaArt,
    spotify,
    music: musicServices,
    shelf: mediaShelf,
  });

  /**
   * Every speaker.
   *
   * A tuple rather than an object so it spreads straight into
   * `broadcastPlayers`.
   */
  const musicSnapshot = (): [Player[], PlayerQueue[]] => {
    const { players, queues } = sonosStore.snapshot();
    return [players, queues];
  };

  let hub!: Hub;
  // Built further down, once the things it needs exist; until then there is
  // nobody to tell.
  let plexClient: PlexClient | undefined;
  let zunoClient: ZunoClient | undefined;
  const appleTv = new AppleTvBridge(
    join(dirname(env.configPath), 'apple-tv.json'),
    (states) => {
      hub?.broadcastAppleTvs(states);
      // Plex opening or closing on an Apple TV shows up here first.
      plexClient?.appleTvsChanged(states);
      // So does Zuno, and where it has got to: the freshest of what is known of it.
      zunoClient?.appleTvsChanged(states);
    },
  );

  // Settings' "Add a device": each kind has its own way of being looked
  // for, and the config store does the keeping.
  const deviceSetup = new DeviceSetup({
    find: {
      appleTv: (host) => appleTv.discover(host),
      keylight: keyLightFinder(),
      tv: webosFinder(),
      display: mdcFinder(),
    },
    devices: (kind) => config.current.controls[DEVICE_LISTS[kind]],
    add: (kind, name, host, extra) => config.addDevice(kind, name, host, extra),
    rename: (kind, id, name) => config.renameDevice(kind, id, name),
    remove: (kind, id) => config.removeDevice(kind, id),
    learn: (kind, id, extra) => config.learnDevice(kind, id, extra),
    setTvMac: (id, mac) => config.setTvMac(id, mac),
    pairTv: (id) => controls.pairTv(id),
  });

  // Settings' rooms: the config store does the keeping, and Home Assistant
  // is asked what there is to put in one.
  const roomEditor = new RoomEditor({
    rooms: () => config.current.rooms,
    fileEntities: () => config.fileEntities,
    states: () => store.all(),
    state: (entity) => store.peek(entity),
    registry: cachedEntityRegistry((type) => haClient.command(type)),
    save: (room, edit) => config.saveRoom(room, edit),
    remove: (room) => config.removeRoom(room),
    order: (rooms) => config.orderRooms(rooms),
    reset: () => config.resetRooms(),
  });

  const plex = new PlexClient(env.plex, {
    art: mediaArt,
    appleTvs: () => config.current.controls.appleTvs,
    appleTvStates: () => appleTv.snapshot,
    appleTvCommand: (device, op) => appleTv.command(device, op),
    openApp: (device, bundleId) => appleTv.openApp(device, bundleId),
    onLive: (live) => hub?.broadcastPlex(live),
    // Players are only asked what they are doing while a panel can show it.
    watching: () => (hub?.panelCount ?? 0) > 0,
  });
  plexClient = plex;

  /*
   * Zuno: the same Plex library in another app on the same Apple TVs. It
   * does not take commands from the Plex server, so it is driven through the
   * Apple TV bridge instead — links opened there, and the remote's own keys
   * — and watched through the bridge, the server's sessions and the webhook
   * further down. See zuno/client.ts.
   *
   * Always constructed, like Plex; without ZUNO_ENABLED it builds nothing,
   * asks nothing and refuses every request with a sentence saying how to
   * switch it on.
   */
  const zuno = new ZunoClient(env.zuno, {
    // The one /img/art serves from, so artwork it names is artwork a panel can fetch.
    art: mediaArt,
    plex: env.plex,
    appleTvs: () => config.current.controls.appleTvs,
    appleTvStates: () => appleTv.snapshot,
    appleTvCommand: (device, op) => appleTv.command(device, op),
    openApp: (device, bundleId) => appleTv.openApp(device, bundleId),
    openUrl: (device, url, app) => appleTv.openUrl(device, url, app),
    seek: (device, seconds) => appleTv.seek(device, seconds),
    skipBy: (device, seconds) => appleTv.skipBy(device, seconds),
    apps: (device) => appleTv.apps(device),
    onLive: (live) => hub?.broadcastZuno(live),
    // As for Plex: the server is only asked what is playing while a panel can show it.
    watching: () => (hub?.panelCount ?? 0) > 0,
    // What Zuno starts or stops is a session on the Plex page too.
    onChanged: () => plex.poke(),
  });
  zunoClient = zuno;

  /**
   * Whether the Up next drawn over an Apple TV's session is Zuno's to act on.
   *
   * The Plex page shows what Zuno is playing — it is a session on the server
   * like any other — with an Up next when there is another episode. Plex's
   * own `up_next` starts that episode in the Plex app, which would pull the
   * television out of Zuno. So where Plex is not what is open and answering,
   * and Zuno is playing something with a next episode, the key is Zuno's.
   */
  const upNextIsZunos = (target: string): boolean => {
    if (plex.live.players.find((player) => player.id === target)?.ready) return false;
    return Boolean(zuno.live.players.find((player) => player.id === target)?.playing?.next);
  };

  /**
   * How a panel has its links to Zuno sent: which of Zuno's two, and whether
   * OK is pressed on the Apple TV after one. Read when the panel asks for
   * something, so a switch changed on the Zuno page holds from the next key.
   */
  const zunoHow = (panelId: string | null): { item: boolean; answer: boolean; press: boolean } => {
    const { zunoItemLink, zunoAnswer, zunoPress } = prefs.for(panelId);
    return { item: zunoItemLink, answer: zunoAnswer, press: zunoPress };
  };

  hub = new Hub(server, {
    auth,
    config,
    getStates: () => store.snapshot(),
    getHealth,
    onCall: (msg) =>
      services.call({
        domain: msg.domain,
        service: msg.service,
        entity: msg.entity,
        data: msg.data,
      }),
    getPrefs: (panelId) => prefs.for(panelId),
    getPanelIds: () => prefs.panelIds(),
    onPref: (key, value, panelId) => prefs.set(key, value, panelId),
    onDeviceEnabled: (device, enabled, kind) => config.setDeviceEnabled(device, enabled, kind),
    onLayout: (layout, panelId) =>
      prefs.setLayout(layout, config.current.media.sections, panelId),
    onPageLayout: (key, layout, panelId, buttons) => prefs.setPageLayout(key, layout, panelId, buttons),

    getPlayers: () => {
      const [players, queues] = musicSnapshot();
      return { players, queues };
    },

    onMusic: async (cmd) => {
      // The union is exhaustive in our code; this is about what arrives on a
      // socket from a device anyone in the room can touch.
      if (!cmd || typeof cmd.player !== 'string' || !MUSIC_VERBS.includes(cmd.verb)) {
        log.warn(`Refused music command: "${String(cmd?.verb)}" is not a verb`);
        return 'Not permitted';
      }
      return sonosCommands.run(cmd);
    },

    onBrowse: (req) => sonosBrowser.browse(req),
    onPlex: async (req, panelId) => {
      // `req` is as it came off the socket, so it is looked at before it is
      // believed. Everything but this one key goes to Plex exactly as it came.
      if (req?.kind === 'control' && req.op === 'up_next' && typeof req.target === 'string' && upNextIsZunos(req.target)) {
        await zuno.handle({ kind: 'control', target: req.target, op: 'up_next' }, zunoHow(panelId));
        return { kind: 'ok' };
      }
      return plex.handle(req);
    },
    onSeerr: (req) => seerr.handle(req),
    getPlexLive: () => {
      // A panel connecting is the moment to look: the last reading may be
      // from before the last one left.
      plex.poke();
      return plex.live;
    },
    onZuno: (req, panelId) => zuno.handle(req, zunoHow(panelId)),
    getZunoLive: () => {
      // The same moment, for the same reason. Empty, and nothing is looked
      // at, while Zuno is off.
      zuno.poke();
      return zuno.live;
    },

    getSources: () => musicSourceList(),
    onLink: (sid, op) => linkService(sid, op),

    getKeyLights: () => controls.snapshot(),
    getTvs: () => controls.tvSnapshot(),
    getRoomos: () => controls.roomosSnapshot(),
    getDisplays: () => controls.displaySnapshot(),
    getAppleTvs: () => appleTv.snapshot,
    onAppleTv: (device, op) => appleTv.command(device, op),
    onAppleTvSwipe: (device, gesture) => appleTv.swipe(device, gesture),
    onAppleTvTouch: (device, touch) => appleTv.touch(device, touch),
    onAppleTvApp: (device, app) => appleTv.launchApp(device, app),
    onAppleTvPair: (device, op, pin) => appleTv.pair(device, op, pin),
    onDeviceSetup: (request) => deviceSetup.handle(request),
    onRoomEdit: (request) => roomEditor.handle(request),
    onControl: (button) => controls.press(button),
    onKeyLight: (light, op, value) => controls.keyLight(light, op, value),
    onSource: (item, value) => controls.selectSource(item, value),
    onRoomosVolume: (item, op, value) => controls.roomosVolume(item, op, value),
    onDisplay: (item, op, value) => controls.displayControl(item, op, value),

    onPhotos: async (count) => {
      const photos = await playlist.take(count);
      // The refill that just ran is the most authoritative signal we have
      // about Immich, and it is the one the user is actually waiting on.
      if (env.immich.enabled) noteImmichStatus(immich.lastError === null);
      return { t: 'photos', photos };
    },
  });

  /* ── Macro pages ─────────────────────────────────────────────────────────
     The Controls screen: RoomOS xAPI, webOS, Samsung MDC, Apple TV, SSH, Home Assistant
     and Elgato Key Lights, each spoken to directly, driven from
     dashboard.yaml. This is what replaced the on-device RoomOS macro and
     Bitfocus Companion — see controls/index.ts.

     Declared AFTER the hub because its first reload can already broadcast a
     key light list, and because the two reference each other the annotations
     on both are load-bearing rather than decorative. */

  const controls: Controls = new Controls({
    getConfig: () => config.current,
    haUrl: env.ha.url,
    // The same guard the dashboard tiles go through: a macro button that
    // calls a service gets no more reach than a tile that calls the same one.
    callService: (call) => services.call(call),
    getEntity: (entityId) => store.get(entityId),
    onLights: (lights) => hub.broadcastKeyLights(lights),
    onTvs: (tvs) => hub.broadcastTvs(tvs),
    onRoomos: (devices) => hub.broadcastRoomos(devices),
    onDisplays: (displays) => hub.broadcastDisplays(displays),
    // Secure MDC only; most displays need no PIN at all.
    mdcPin: (id, own) =>
      process.env[`MDC_PIN_${id.toUpperCase()}`] || (own ? '' : process.env['MDC_PIN']) || '',
    // Per device first, so two devices with different passwords can coexist;
    // the shared one covers the usual case of a single device.
    roomosPassword: (id) =>
      process.env[`ROOMOS_PASSWORD_${id.toUpperCase()}`] || process.env['ROOMOS_PASSWORD'] || '',
    appleTvCommand: (device, op) => appleTv.command(device, op),
    sshCredential: async (id) => {
      const keyFile = process.env[`SSH_KEY_FILE_${id.toUpperCase()}`];
      const password = process.env[`SSH_PASSWORD_${id.toUpperCase()}`];
      if (keyFile) {
        try {
          return { privateKey: await readFile(keyFile, 'utf8') };
        } catch (err) {
          log.warn(`Could not read SSH_KEY_FILE_${id.toUpperCase()} (${keyFile}):`, err);
        }
      }
      return password ? { password } : {};
    },
    sshKnownHostsFile: join(dirname(env.configPath), 'ssh-known-hosts.json'),
    // Nothing is polled while no panel is connected. A wall panel that has
    // gone to sleep, or a container running before the device is provisioned,
    // should not be talking to the lights every fifteen seconds.
    hasPanels: () => hub.panelCount > 0,
    // Beside the config, like panel-prefs.json — that directory is already
    // the one thing a deployment is expected to persist.
    tvKeyFile: join(dirname(env.configPath), 'tv-keys.json'),
    // Home Assistant usually runs on the host network, so its broadcast
    // reaches a TV that this container's (on a Docker bridge) cannot once
    // the set has been asleep long enough to drop out of the ARP cache.
    // Needs `wake_on_lan:` in HA's configuration.yaml; without it the call
    // fails, is logged once, and the packets sent from here still go.
    ...(env.ha.enabled
      ? {
          wakeOnLan: async (mac: string, broadcast?: string) => {
            await haClient.callService('wake_on_lan', 'send_magic_packet', undefined, {
              mac,
              ...(broadcast ? { broadcast_address: broadcast } : {}),
            });
          },
        }
      : {}),
  });
  appleTv.configure(config.current.controls.appleTvs);
  config.onChange((next) => appleTv.configure(next.controls.appleTvs));

  /* ── Google Nest Hubs ────────────────────────────────────────────────────
     Optional, and inert unless `cast.displays` names something. A Hub loses
     whatever it was showing on every reboot, timer and voice answer, so this
     checks each one and casts the dashboard back. See cast/keeper.ts for why
     that job is in here rather than in a helper container beside it. */

  const castKeeper = new CastKeeper({
    getConfig: () => config.current,
    // The token comes from the environment and stops here: this is what
    // saves it from being copied into a script or a second container.
    token: env.panelToken,
  });

  // A config edit changes which entities are visible. The store already holds
  // every entity Home Assistant knows about, so newly referenced ones can be
  // pushed immediately rather than waiting for them to change state.
  config.onChange((cfg) => {
    const patch = store.setConfig(cfg);
    if (!isEmptyPatch(patch)) hub.broadcastPatch(patch);
    playlist.setConfig(cfg);
    castKeeper.reload();
    controls.reload();
  });

  haClient.start();
  plex.start();
  zuno.start();
  meetingRefresher.start();
  notificationRules.start();
  sonosClient.start();
  sonosStore.start();
  // Reads stored service tokens. Discovery of the services themselves is
  // lazy — it needs a household, which arrives with the first topology.
  void musicServices.start();
  // The catalog loads on first use, after `hello` has already been sent.
  musicServices.onChange(() => hub.broadcastSources(musicSourceList()));

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const path = rawUrl.split('?')[0] ?? '/';

    /*
     * Cast mode relaxes exactly one thing: the CSP gains gstatic.com, because
     * holding a Nest Hub's screen requires Google's receiver SDK and that is
     * the only place it is served from. Keyed off the URL the device was
     * given, so an ordinary page load — and the Navigator — never sees it.
     */
    const q = rawUrl.indexOf('?');
    const query = new URLSearchParams(q === -1 ? '' : rawUrl.slice(q + 1));
    applySecurityHeaders(res, query.get('cast') === '1');

    /*
     * Sonos events: a route that is neither GET nor given the panel token —
     * both by necessity. A speaker POSTs `NOTIFY` here when something changes
     * and has nowhere to put a bearer token, so the checks that replace one
     * live in sonos/events.ts: a per-boot secret in the path (which is why
     * this is matched before the method check rather than after a 405), the
     * source address having to be a household member, and the SID having to
     * name a subscription this process created.
     *
     * It is one of two routes here that something other than a panel or Home
     * Assistant calls. The other is Zuno's webhook, further down, which is
     * gated by a token of its own or by the Apple TV's address.
     */
    if (req.method === 'NOTIFY' && path === sonosEvents.path) {
      sonosEvents.handle(req, res);
      return;
    }

    /*
     * Push notifications: subscribe, unsubscribe and test from the panel's
     * Settings, and `/api/notify` for anything outside this process — a Home
     * Assistant `rest_command` with the panel token as its bearer — to send
     * one. Small JSON bodies, authenticated like the rest of /api.
     */
    if (req.method === 'POST' && (path === '/api/notify' || path.startsWith('/api/push/'))) {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };

      let body: unknown;
      try {
        body = JSON.parse((await readLimitedBody(req, MAX_PUSH_BODY_BYTES)).toString('utf8'));
      } catch (err) {
        const tooLarge = err instanceof Error && err.message === 'Request body too large';
        reply(tooLarge ? 413 : 400, { error: tooLarge ? err.message : 'Expected a JSON body' });
        return;
      }

      try {
        switch (path) {
          case '/api/push/subscribe':
            await push.subscribe(body);
            reply(200, { ok: true });
            return;
          case '/api/push/unsubscribe':
            await push.unsubscribe(body);
            reply(200, { ok: true });
            return;
          case '/api/push/test':
            reply(200, await push.test(body));
            return;
          case '/api/notify':
            reply(200, await push.notify(body));
            return;
          default:
            reply(404, { error: 'not found' });
            return;
        }
      } catch (err) {
        if (err instanceof PushRequestError) {
          reply(400, { error: err.message });
        } else {
          log.error(`${path} failed:`, err);
          reply(500, { error: 'Notification could not be sent' });
        }
      }
      return;
    }

    /*
     * Press a key from outside the panel — Home Assistant, with a
     * `rest_command` and the panel token as its bearer, as for /api/notify.
     *
     *   POST /api/controls/<key id>/press
     *
     * The key is named by its `id:` in dashboard.yaml and runs exactly as a
     * tap on the panel does: the same steps, in the same order, with the
     * Settings switches applied. Nothing in the request can add to it.
     *
     * Answered at once (202) and run in the background: a key that wakes a
     * Mac or a television can take most of a minute, and Home Assistant
     * gives a rest_command ten seconds before calling it a failure. The
     * outcome is logged. `?wait=1` waits instead and answers with it:
     * { ok: true }, or { ok: false, error } when a step failed — still a
     * 200, because the key ran and every step that could run did.
     */
    const pressing = /^\/api\/controls\/([^/]+)\/press$/.exec(path);
    if (req.method === 'POST' && pressing) {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!auth.check(req)) {
        reply(401, { error: 'unauthorized' });
        return;
      }
      let id: string;
      try {
        id = decodeURIComponent(pressing[1]!);
      } catch {
        reply(400, { error: 'Not a key id' });
        return;
      }
      if (!controls.isButton(id)) {
        reply(404, { error: `No key "${id}" in dashboard.yaml — give the key an id: and use that` });
        return;
      }
      const from = req.socket.remoteAddress ?? 'unknown';
      log.info(`Key "${id}" pressed over HTTP from ${from}`);
      const run = controls.press(id).then((problem) => {
        if (problem) log.warn(`Key "${id}" (pressed over HTTP): ${problem}`);
        return problem;
      });
      if (query.get('wait') === '1') {
        const problem = await run;
        reply(200, problem ? { ok: false, error: problem } : { ok: true });
      } else {
        reply(202, { ok: true, started: true });
      }
      return;
    }

    /*
     * Zuno's webhook. Zuno on an Apple TV is given this address under its
     * Settings → Zuno Connect → Smart Home, and calls it when something
     * starts, pauses, reaches its credits or finishes. See zuno/webhook.ts.
     *
     *   POST /api/zuno/webhook
     *   POST /api/zuno/webhook/<event>
     *
     * PUT is taken as well: Zuno's documentation does not say which it
     * sends. The last segment is for somebody who gives each of Zuno's four
     * fields its own address; what the call itself says it is wins over it.
     *
     * Matched before the method check, like the Sonos route, and NOT behind
     * the panel token: whatever Zuno is given is kept on the Apple TV. The
     * gate is zuno.admits() — a Bearer token of its own (ZUNO_WEBHOOK_TOKEN)
     * or, with none set, the call having to come from a configured Apple
     * TV's address. That address is the socket's and nothing else: nothing
     * in this server trusts a proxy, and a header any caller can write
     * (X-Forwarded-For, Forwarded) must not decide who is let in. The token
     * is read from the Authorization header alone, never the query string.
     *
     * With Zuno off the route does not exist. A call that is turned away is
     * told that and nothing more; what to do about it is written to the Zuno
     * page, where somebody who is allowed to know can read it.
     */
    const zunoHook = /^\/api\/zuno\/webhook(?:\/([a-z]{1,16}))?$/.exec(path);
    if (zunoHook && (req.method === 'POST' || req.method === 'PUT')) {
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
        res.end(JSON.stringify(body));
      };
      if (!zuno.enabled) {
        reply(404, { error: 'not found' });
        return;
      }
      if (!zuno.admits(req.headers.authorization, req.socket.remoteAddress)) {
        reply(401, { error: 'unauthorized' });
        return;
      }
      // Turned down on what it says its length is, before any of it is read,
      // and the connection with it: what was on its way is not waited for.
      if (Number(req.headers['content-length']) > MAX_ZUNO_BODY_BYTES) {
        reply(413, { error: 'Request body too large' }, { connection: 'close' });
        return;
      }
      let text: string;
      try {
        text = (await readLimitedBody(req, MAX_ZUNO_BODY_BYTES)).toString('utf8');
      } catch {
        // Longer than it said, or cut short. readLimitedBody has closed the
        // connection on the first, and there is nobody left to answer.
        res.destroy();
        return;
      }
      // Nothing at all is what a bare test call may well be: a call, saying nothing.
      let body: unknown = {};
      if (text.trim() !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          // Still handed over, as nothing: that Zuno called and could not be
          // read is worth a line on its page.
          body = null;
        }
      }
      if (!zuno.heard(body, { address: req.socket.remoteAddress ?? null, hint: zunoHook[1] ?? null })) {
        reply(400, { error: 'Expected a JSON object' });
        return;
      }
      // Answered at once: Zuno is not kept waiting on anything a call sets off.
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }

    // Everything that takes a body has been matched by now: a speaker's
    // NOTIFY, the POSTs for push and for a key pressed over HTTP, and Zuno's
    // webhook.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return;
    }

    /*
     * /api/health is deliberately UNAUTHENTICATED and deliberately minimal.
     * It is the Docker healthcheck target, so it must work before any panel
     * has connected and must not require a token that a healthcheck would
     * have to be given. It exposes only liveness — no config, no entity
     * names, no versions of upstream services.
     */
    if (path === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, uptime: getHealth().uptime, panels: hub.panelCount }));
      return;
    }

    // Everything else under /api requires the panel token.
    if (path.startsWith('/api/') && !auth.check(req)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    /*
     * A second of silence, for cast mode's optional audio keep-alive.
     *
     * Generated rather than committed: it is 8 KB of zeroes and a 44-byte
     * header, and a binary blob in the repo that nobody can diff is worse
     * than four lines that say exactly what it is.
     */
    if (path === '/silence.wav') {
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(SILENCE.length),
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(req.method === 'HEAD' ? undefined : SILENCE);
      return;
    }

    if (path === '/api/config') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(panelConfig(config.current)));
      return;
    }

    if (path === '/api/push') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(push.info(query.get('endpoint'))));
      return;
    }

    if (path === '/api/apple-tv-artwork') {
      appleTv.serveArtwork(res, query.get('id'));
      return;
    }

    /*
     * Cover art for browsing. `?k=` is a key this backend minted from a URL
     * an upstream gave us — the panel cannot name a URL. See
     * http/media-art.ts for why that distinction is the whole design.
     */
    if (path === '/img/art') {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      await mediaArt.serve(res, query.get('k'), query.get('n'));
      return;
    }

    /*
     * There is deliberately no route that takes a Home Assistant PATH.
     *
     * One existed (`/img/ha?p=/api/…`) and nothing ever called it. It fetched
     * any image under HA's /api/ with the admin token — every camera in the
     * house, not just the ones on the dashboard — and its `..` check could be
     * walked past with a doubly encoded `%252e%252e`. If HA artwork is needed,
     * mint a key for it the way /img/art does, so the panel names something
     * this process handed it rather than a path on the far side.
     */

    /*
     * Immich images. `/img/<asset-uuid>?s=grid|full`.
     *
     * The panel cannot name an Immich size here — see immich/images.ts. `s`
     * maps onto `thumbnail` and `preview` only, so there is no request the
     * panel can make that pulls a full-resolution original onto a device
     * that gets killed for using too much memory.
     */
    if (path.startsWith('/img/')) {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      const assetId = path.slice('/img/'.length);
      await immichImages.serve(req, res, assetId, query.get('s'));
      return;
    }

    await files.serve(req, res, path);
  }

  /*
   * A listen failure is unrecoverable, and must be FATAL.
   *
   * The process-level uncaughtException handler further down deliberately
   * keeps the backend alive through unexpected errors — one bad request must
   * never take every panel in the house down. But it would also swallow
   * EADDRINUSE, leaving a process that is running, healthy-looking to
   * `docker ps`, and bound to nothing. Docker's restart policy would never
   * fire because nothing crashed.
   *
   * Exiting instead means the container restarts, the healthcheck reports it,
   * and the log says which port. A port clash is a realistic first-run
   * problem on a NAS already running a dozen containers.
   */
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      log.error(
        `Port ${env.port} is already in use on ${env.host}. ` +
          'Another container or service has it — change PORT, or stop the other one.',
      );
    } else if (err.code === 'EACCES') {
      log.error(`Not permitted to bind ${env.host}:${env.port}.`);
    } else {
      log.error('HTTP server error:', err);
    }
    process.exit(1);
  });

  server.on('clientError', (err, socket) => {
    // A malformed request must never take the process down.
    log.debug('Client error:', err.message);
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else socket.destroy();
  });

  server.listen(env.port, env.host, () => {
    log.info(`Listening on http://${env.host}:${env.port} (version ${VERSION})`);
    log.info(`Panel authentication: ${auth.enabled ? 'enabled' : 'DISABLED'}`);
    log.info(`Home Assistant: ${env.ha.enabled ? env.ha.url : 'not configured'}`);
    log.info(`Immich: ${env.immich.enabled ? env.immich.url : 'not configured'}`);
    log.info(`Plex: ${env.plex.enabled ? env.plex.url : 'not configured'}`);
    // Said only when it is on: a deployment that never asked for Zuno hears nothing of it.
    if (zuno.enabled) {
      log.info(
        `Zuno: on — its webhook is let in by ${env.zuno.webhookToken ? 'ZUNO_WEBHOOK_TOKEN' : "a configured Apple TV's address"}`,
      );
    }
    log.info(`Seerr: ${seerr.url ? `${seerr.url} (${seerr.source === 'env' ? 'from .env' : 'connected in Settings'})` : 'not connected'}`);
    log.info(`Push notifications: ${push.info().enabled ? `${push.count} device(s)` : 'unavailable'}`);
    log.info(
      `Sonos: ${env.sonos.host || (env.sonos.discovery ? 'discovering' : 'not configured')}`,
    );
    // Started here rather than above so the first cast cannot land on a
    // display before there is anything for it to load.
    castKeeper.start();
  });

  // Compress the panel bundle now, so the first load after a deploy does not wait for it.
  void files.warm();

  /* ── Shutdown ────────────────────────────────────────────────────────────
     Docker sends SIGTERM and waits ten seconds before SIGKILL. Closing panel
     sockets cleanly means each Navigator sees a close frame and reconnects
     immediately on the new container, instead of sitting on a dead socket
     until its heartbeat times out. That is the difference between a deploy
     users notice and one they do not. */

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received — shutting down`);

    haClient.stop();
    notificationRules.stop();
    sonosClient.stop();
    sonosStore.dispose();
    // Tear the subscriptions down rather than letting them lapse. A speaker
    // whose subscriber vanished keeps POSTing at a dead endpoint until the
    // subscription ages out, and a container that restarts a few times a day
    // accumulates those — Home Assistant has a filed bug for exactly this.
    // Awaited below: exiting as soon as the HTTP server closed could cut the
    // UNSUBSCRIBE requests off before they were sent.
    const unsubscribed = sonosEvents.stop().catch((err: unknown) => {
      log.warn('Sonos unsubscribe did not finish:', err);
    });
    castKeeper.stop();
    controls.stop();
    appleTv.stop();
    plex.stop();
    zuno.stop();
    hub.close();
    config.close();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    void Promise.all([closed, unsubscribed]).then(() => process.exit(0));

    // Do not hang forever on a stuck connection or a speaker that never
    // answers. Docker sends SIGKILL at ten seconds; this is well inside it.
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  /*
   * Last-resort handlers. A backend that exits takes every panel in the house
   * down with it, so an unexpected error is logged and survived rather than
   * being allowed to kill the process. Anything that genuinely cannot be
   * recovered from will fail again on the next request, visibly.
   */
  process.on('uncaughtException', (err) => {
    log.error('Uncaught exception:', err);
  });

  process.on('unhandledRejection', (reason) => {
    log.error('Unhandled rejection:', reason);
  });
}

/**
 * Locate the built panel.
 *
 * The layout differs between the container and a local checkout, and getting
 * this wrong produces a 404 that looks like a broken build rather than a
 * misconfigured path — so all three cases are handled explicitly:
 *
 *   Docker      /app/dist/server.js          →  /app/panel
 *   Local build server/dist/server.js        →  panel/dist
 *   Override    PANEL_DIR=/somewhere/else
 *
 * In `npm run dev` the panel is served by Vite instead and none of these
 * exist; StaticFiles then returns a message saying what to run.
 */
function resolvePanelRoot(): string {
  const override = process.env['PANEL_DIR'];
  if (override) return resolve(override);

  const candidates = [
    fileURLToPath(new URL('../panel', import.meta.url)), // container
    fileURLToPath(new URL('../../panel/dist', import.meta.url)), // local build
  ];

  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return candidates[0] as string;
}

function readLimitedBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

main().catch((err: unknown) => {
  log.error('Fatal startup error:', err);
  process.exit(1);
});
