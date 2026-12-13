import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadEnv } from '~/env.ts';
import { logger } from '~/lib/log.ts';
import { ConfigStore } from '~/config/load.ts';
import { panelConfig } from '~/config/panel.ts';
import { StaticFiles } from '~/http/static.ts';
import { applySecurityHeaders } from '~/http/headers.ts';
import { PanelAuth } from '~/http/auth.ts';
import { HaTtsProxy } from '~/http/ha-tts.ts';
import { panelCommandResult } from '~/assist/commands.ts';
import { MediaArt } from '~/http/media-art.ts';
import { Hub } from '~/hub/index.ts';
import { AssistPipelineError, HaClient } from '~/ha/client.ts';
import { HaStore, isEmptyPatch } from '~/ha/store.ts';
import { WeatherForecasts } from '~/ha/weather.ts';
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
import { PrefsStore } from '~/config/prefs.ts';
import { ImmichClient } from '~/immich/client.ts';
import { PlexClient } from '~/plex/client.ts';
import { HermesClient, HermesError, HERMES_MAX_INPUT } from '~/hermes/client.ts';
import { Iina } from '~/iina/index.ts';
import { ImmichImages } from '~/immich/images.ts';
import { Playlist } from '~/immich/playlist.ts';
import { PushNotifier, PushRequestError } from '~/push/index.ts';
import { NotificationRules } from '~/push/rules.ts';
import { MUSIC_VERBS, panelIdOf } from '@shared/protocol.ts';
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
const MAX_ASSIST_TEXT = 500;
const ASSIST_AUDIO_SAMPLE_RATE = 16_000;
const MAX_ASSIST_AUDIO_BYTES = ASSIST_AUDIO_SAMPLE_RATE * 2 * 20;
/** A subscription is ~500 bytes and a notification is capped well under this. */
const MAX_PUSH_BODY_BYTES = 16 * 1024;
/** A Hermes message plus its JSON wrapping. */
const MAX_HERMES_BODY_BYTES = 32 * 1024;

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
  const ttsAudio = new HaTtsProxy(env.ha);
  const mediaArt = new MediaArt();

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
    hermes: env.hermes.enabled,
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

  const weatherForecasts = new WeatherForecasts((entityId) =>
    haClient.callWithResponse('weather', 'get_forecasts', { entity_id: entityId }, { type: 'daily' }));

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
  });

  /*
   * Event subscriptions. This is the only upstream in the app that connects
   * INWARD: a speaker POSTs NOTIFY to a callback URL we hand it, which is why
   * there is an unauthenticated route below and why the callback address has
   * to be one the speakers can actually reach.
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
  const appleTv = new AppleTvBridge(
    join(dirname(env.configPath), 'apple-tv.json'),
    (states) => hub?.broadcastAppleTvs(states),
  );

  // IINA on the Macs in controls.ssh marked `iina: true`, over the same SSH
  // connections their keys use. `controls` is built below; none of this runs
  // until something is played or pressed.
  const iina = new Iina({
    sshHosts: () => config.current.controls.ssh,
    run: (host, command) => controls.runSsh(host, command),
    stream: (host, command, onLine, signal) => controls.streamSsh(host, command, onLine, signal),
    onChange: (players) => hub?.broadcastIina(players),
  });

  const hermes = new HermesClient(env.hermes);

  const plex = new PlexClient(env.plex, {
    art: mediaArt,
    appleTvs: () => config.current.controls.appleTvs,
    appleTvStates: () => appleTv.snapshot,
    appleTvCommand: (device, op) => appleTv.command(device, op),
    openApp: (device, bundleId) => appleTv.openApp(device, bundleId),
    // A Mac plays Plex in IINA over the same SSH connection its keys use.
    // `controls` is built below; this only runs when something is played.
    sshHosts: () => config.current.controls.ssh,
    runSsh: (host, command) => controls.runSsh(host, command),
    iinaWatch: (host, listener) => iina.watch(host, listener),
    iinaMpv: (host, args) => iina.mpv(host, args),
  });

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
    onAssist: async (msg) => {
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (text.length === 0) throw new Error('Nothing to send');
      if (text.length > MAX_ASSIST_TEXT) throw new Error('That request is too long');
      const local = msg.panelCommands ? panelCommandResult(text) : null;
      if (local) return local;

      if (msg.agentId) {
        return proxyAssistAudio(await haClient.processConversation({
          text,
          language: msg.language,
          agentId: msg.agentId,
          conversationId: msg.conversationId,
        }));
      }

      return proxyAssistAudio(await haClient.processAssistText({
        text,
        conversationId: msg.conversationId,
      }));
    },

    onWake: (socket) => {
      const stream = haClient.startAssistWake({ sampleRate: ASSIST_AUDIO_SAMPLE_RATE });
      let done = false;

      socket.on('message', (data) => {
        const chunk = rawAudio(data);
        if (!chunk) return;
        stream.write(chunk);
      });

      socket.on('close', () => {
        if (!done) stream.cancel();
      });

      socket.on('error', () => {
        if (!done) stream.cancel();
      });

      stream.result
        .then((result) => {
          done = true;
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ t: 'result', result: proxyAssistAudio(result) }));
            socket.close(1000, 'ok');
          }
        })
        .catch((err) => {
          done = true;
          if (socket.readyState !== 1) return;
          if (err instanceof AssistPipelineError && err.code === 'wake-word-timeout') {
            socket.send(JSON.stringify({ t: 'timeout' }));
            socket.close(1000, 'timeout');
            return;
          }
          const message = err instanceof Error ? err.message : 'Assist wake listener failed';
          socket.send(JSON.stringify({ t: 'error', message }));
          socket.close(1011, message.slice(0, 120));
        });
    },

    getPrefs: (panelId) => prefs.for(panelId),
    onPref: (key, value, panelId) => prefs.set(key, value, panelId),
    onDeviceEnabled: (device, enabled, kind) => config.setDeviceEnabled(device, enabled, kind),
    onLayout: (layout, panelId) =>
      prefs.setLayout(layout, config.current.media.sections, panelId),
    onPageLayout: (key, layout, panelId) => prefs.setPageLayout(key, layout, panelId),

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
    onPlex: (req) => plex.handle(req),

    getSources: () => musicSourceList(),
    onLink: (sid, op) => linkService(sid, op),

    getKeyLights: () => controls.snapshot(),
    getTvs: () => controls.tvSnapshot(),
    getRoomos: () => controls.roomosSnapshot(),
    getDisplays: () => controls.displaySnapshot(),
    getAppleTvs: () => appleTv.snapshot,
    onAppleTv: (device, op) => appleTv.command(device, op),
    onAppleTvSwipe: (device, gesture) => appleTv.swipe(device, gesture),
    onAppleTvApp: (device, app) => appleTv.launchApp(device, app),
    onAppleTvPair: (device, op, pin) => appleTv.pair(device, op, pin),
    getIina: () => iina.snapshot(),
    onIina: (mac, op, value) => iina.command(mac, op, value),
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
    mdcPin: (id) => process.env[`MDC_PIN_${id.toUpperCase()}`] || process.env['MDC_PIN'] || '',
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
     * Sonos events, and the ONE route in this app that is neither GET nor
     * authenticated — both by necessity. A speaker POSTs `NOTIFY` here when
     * something changes and has nowhere to put a bearer token, so the checks
     * that replace one live in sonos/events.ts: a per-boot secret in the path
     * (which is why this is matched before the method check rather than after
     * a 405), the source address having to be a household member, and the SID
     * having to name a subscription this process created.
     */
    if (req.method === 'NOTIFY' && path === sonosEvents.path) {
      sonosEvents.handle(req, res);
      return;
    }

    if (req.method === 'POST' && path === '/api/assist/audio') {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      try {
        const audio = await readLimitedBody(req, MAX_ASSIST_AUDIO_BYTES);
        if (audio.length < ASSIST_AUDIO_SAMPLE_RATE) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Record a little longer and try again' }));
          return;
        }
        const conversationId = query.get('conversationId') ?? undefined;
        // End STT before deciding whether intent may run: "stop" must never reach HA controls.
        const text = query.get('panelCommands') === '1' ? await haClient.transcribeAssistAudio({
          pcm: audio, sampleRate: ASSIST_AUDIO_SAMPLE_RATE,
        }) : null;
        if (text !== null && !text.trim()) throw new Error('I did not hear a command. Try again.');
        const result = text !== null
          ? panelCommandResult(text) ?? await haClient.processAssistText({ text, conversationId })
          : await haClient.processAssistAudio({ pcm: audio, sampleRate: ASSIST_AUDIO_SAMPLE_RATE, conversationId });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(proxyAssistAudio(result)));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Assist did not respond';
        const status = message === 'Request body too large' ? 413 : 502;
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    if (req.method === 'POST' && path === '/api/assist/wake-audio') {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      try {
        const audio = await readLimitedBody(req, MAX_ASSIST_AUDIO_BYTES);
        if (audio.length < ASSIST_AUDIO_SAMPLE_RATE / 2) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ matched: false, text: '' }));
          return;
        }

        const text = await haClient.transcribeAssistAudio({
          pcm: audio,
          sampleRate: ASSIST_AUDIO_SAMPLE_RATE,
        });
        const command = commandAfterWakePhrase(text, config.current.assist.wakePhrases);
        if (!command) {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ matched: false, text }));
          return;
        }

        const local = query.get('panelCommands') === '1' ? panelCommandResult(command) : null;
        const result = local ?? await haClient.processAssistText({ text: command });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          matched: true,
          text,
          command,
          result: proxyAssistAudio(result),
        }));
      } catch (err) {
        if (err instanceof AssistPipelineError && err.code === 'stt-no-text-recognized') {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ matched: false, text: '' }));
          return;
        }
        const message = err instanceof Error ? err.message : 'Assist did not respond';
        const status = message === 'Request body too large' ? 413 : 502;
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: message }));
      }
      return;
    }

    /*
     * Hermes Agent. `chat` answers with newline-delimited JSON, one
     * `HermesEvent` a line, for as long as the run goes on; the rest are
     * small JSON requests. The panel's id scopes the conversation, so two
     * panels do not talk over each other.
     */
    if (req.method === 'POST' && path.startsWith('/api/hermes/')) {
      if (!auth.check(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!hermes.enabled) {
        reply(404, { error: 'Hermes is not set up on the server' });
        return;
      }

      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse((await readLimitedBody(req, MAX_HERMES_BODY_BYTES)).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object');
        body = parsed as Record<string, unknown>;
      } catch (err) {
        const tooLarge = err instanceof Error && err.message === 'Request body too large';
        reply(tooLarge ? 413 : 400, { error: tooLarge ? err.message : 'Expected a JSON body' });
        return;
      }
      const panelId = panelIdOf(query.get('panel')) ?? 'default';
      const runId = typeof body['runId'] === 'string' ? body['runId'] : '';

      try {
        switch (path) {
          case '/api/hermes/chat': {
            const text = typeof body['text'] === 'string' ? body['text'].trim() : '';
            if (!text) {
              reply(400, { error: 'Say something first' });
              return;
            }
            if (text.length > HERMES_MAX_INPUT) {
              reply(413, { error: `Keep it under ${HERMES_MAX_INPUT} characters` });
              return;
            }
            res.writeHead(200, {
              'content-type': 'application/x-ndjson; charset=utf-8',
              'cache-control': 'no-store',
              // A reverse proxy must pass each line on as it comes.
              'x-accel-buffering': 'no',
            });
            res.flushHeaders();
            const gone = new AbortController();
            res.on('close', () => gone.abort());
            await hermes.chat(panelId, text, (event) => {
              if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
            }, gone.signal);
            res.end();
            return;
          }
          case '/api/hermes/approval': {
            const choice = typeof body['choice'] === 'string' ? body['choice'] : '';
            const requestId = typeof body['requestId'] === 'string' ? body['requestId'].slice(0, 256) : null;
            const generation = typeof body['generation'] === 'number' && Number.isInteger(body['generation'])
              ? body['generation'] : null;
            await hermes.approve(runId, choice, requestId, generation);
            reply(200, { ok: true });
            return;
          }
          case '/api/hermes/stop':
            await hermes.stop(runId);
            reply(200, { ok: true });
            return;
          case '/api/hermes/reset':
            hermes.reset(panelId);
            reply(200, { ok: true });
            return;
          default:
            reply(404, { error: 'not found' });
            return;
        }
      } catch (err) {
        if (res.headersSent) {
          res.end();
          return;
        }
        const status = err instanceof HermesError ? err.status : 502;
        reply(status, { error: err instanceof Error ? err.message : 'Hermes did not respond' });
      }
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

    if (path === '/api/assist/tts') {
      await ttsAudio.serve(res, query.get('p'));
      return;
    }

    if (path === '/api/weather/forecast') {
      const entityId = config.current.home.weather;
      const state = entityId ? store.get(entityId) : undefined;
      const unavailable = !entityId ? 'No home weather source is configured'
        : haClient.state !== 'connected' ? 'Home Assistant is not connected'
        : !state || state.s === 'unavailable' || state.s === 'unknown' ? 'Home weather is unavailable' : null;
      if (unavailable || !entityId || !state) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: unavailable }));
        return;
      }
      try {
        const unit = state.a['temperature_unit'];
        const forecast = await weatherForecasts.get({
          entityId, timezone: config.current.ui.timezone,
          temperatureUnit: typeof unit === 'string' ? unit.slice(0, 10) : '',
        });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(forecast));
      } catch (error) {
        log.warn(`Home forecast failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        res.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ error: 'Daily forecast is unavailable. Try again shortly.' }));
      }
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
      await mediaArt.serve(res, query.get('k'));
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

  function proxyAssistAudio<T extends { audioUrl?: string | null }>(result: T): T {
    if (!result.audioUrl) return result;
    return {
      ...result,
      audioUrl: ttsAudio.pathFor(result.audioUrl),
    };
  }

  function rawAudio(data: unknown): Buffer | null {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (Array.isArray(data) && data.every(Buffer.isBuffer)) return Buffer.concat(data);
    return null;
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
    log.info(`Hermes: ${env.hermes.enabled ? env.hermes.url : 'not configured'}`);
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

function commandAfterWakePhrase(text: string, phrases: string[]): string | null {
  const heard = normalizeSpokenText(text);
  if (!heard) return null;

  for (const phrase of phrases) {
    const wake = normalizeSpokenText(phrase);
    if (!wake) continue;
    if (heard === wake) return null;
    if (heard.startsWith(`${wake} `)) {
      const command = heard.slice(wake.length).trim();
      return command || null;
    }
  }

  return null;
}

function normalizeSpokenText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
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
