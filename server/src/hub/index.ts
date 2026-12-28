import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Server } from 'node:http';
import { logger } from '~/lib/log.ts';
import type { PanelAuth } from '~/http/auth.ts';
import type { ConfigStore } from '~/config/load.ts';
import { EMPTY_PLEX_LIVE, PANEL_ABOUT_TEXT_MAX, panelIdOf } from '@shared/protocol.ts';
import { panelConfig } from '~/config/panel.ts';
import type {
  BackendHealth,
  AppleTvCommand,
  AppleTvSwipe,
  AppleTvTouch,
  AppleTvState,
  AssistResult,
  BrowseRequest,
  BrowseResult,
  PlexLive,
  PlexRequest,
  PlexResult,
  SeerrRequest,
  SeerrResult,
  KeyLightState,
  TvState,
  RoomosState,
  DisplayState,
  Player,
  PlayerQueue,
  MusicCommand,
  MusicSource,
  ServiceLink,
  PanelAbout,
  PanelPrefs,
  PanelSummary,
  ClientMessage,
  EntityState,
  ServerMessage,
  StatePatch,
  DeviceSetupResult,
  RoomEditResult,
} from '@shared/protocol.ts';
import type { KeyLightOp } from '@shared/config.ts';

const log = logger('hub');

/**
 * How much may queue for one panel before it is cut loose.
 *
 * A panel whose Wi-Fi has stalled without dropping still has an open socket,
 * and everything broadcast to it piles up in this process until the liveness
 * sweep notices — up to a minute of every state change in the house. A
 * healthy panel's buffer is a frame or two; a hello is the largest thing ever
 * queued at once and is a fraction of this. Past it, the panel is not keeping
 * up and will be sent a fresh snapshot when it reconnects anyway.
 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * The panel hub: every connected Navigator's WebSocket.
 *
 * Responsibilities, in order of importance:
 *
 * 1. **Send a complete snapshot on connect.** The first frame a panel
 *    receives is `hello`, carrying the config, all entity states and current
 *    link health. This is what makes reconnection invisible: no auth round
 *    trip, no follow-up requests, one frame and the screen is correct. It
 *    matters more than it sounds, because RoomOS wipes the device's storage
 *    daily and the panel reconnects from scratch every morning.
 *
 * 2. **Fan out diffs.** One JSON serialisation per patch, reused across every
 *    connected panel, rather than serialising per socket.
 *
 * 3. **Never let a slow or dead panel affect anything else.** Sends are
 *    guarded, failures close that socket only, and a panel that stops
 *    responding to pings is dropped rather than accumulating a send buffer.
 */

export interface HubDeps {
  auth: PanelAuth;
  config: ConfigStore;
  /** Current entity states, owned by the HA store (phase 2). */
  getStates: () => Record<string, EntityState>;
  getHealth: () => BackendHealth;
  /** Handle a service call from a panel. Returns an error string, or null. */
  onCall?: (msg: Extract<ClientMessage, { t: 'call' }>) => Promise<string | null>;
  /** Supply the next batch of slideshow photos (phase 6). */
  onPhotos?: (count: number) => Promise<ServerMessage | null>;
  /** Answer a music browse request, or throw with a user-visible reason. */
  onBrowse?: (req: BrowseRequest) => Promise<BrowseResult>;
  /** Answer a Plex request, or throw with a user-visible reason. */
  onPlex?: (req: PlexRequest) => Promise<PlexResult>;
  /** Find, request, or connect Seerr. Throws with a sentence for the panel. */
  onSeerr?: (req: SeerrRequest) => Promise<SeerrResult>;
  /**
   * What every Plex player is doing, for the snapshot. Called once per
   * connecting panel, which is also how Plex learns somebody is looking.
   */
  getPlexLive?: () => PlexLive;
  /** Current speakers and queues, sent in `hello`. */
  getPlayers: () => { players: Player[]; queues: PlayerQueue[] };
  /**
   * Drive a speaker. Returns an error string, or null.
   *
   * Carries a verb rather than an upstream command name, which is what makes
   * "no other action exists" a property of the wire format rather than of an
   * allow-list somebody has to keep complete. See `MusicCommand`.
   */
  onMusic?: (cmd: MusicCommand) => Promise<string | null>;
  /** This panel's preferences, sent in `hello`. */
  getPrefs: (panelId: string | null) => PanelPrefs;
  /** Every panel with settings stored for it, connected or not. */
  getPanelIds?: () => string[];
  /** Apply a preference change, for the panel that asked. */
  onPref?: (key: string, value: unknown, panelId: string | null) => string | null;
  /** Switch a `controls.roomos` device or a display on or off. Returns an error, or null. */
  onDeviceEnabled?: (device: string, enabled: boolean, kind: 'roomos' | 'display') => string | null;
  /** Apply a player-layout change, for the panel that asked. */
  onLayout?: (layout: unknown, panelId: string | null) => string | null;
  /** Save or clear one page's free-placed layout and added keys, for the panel that asked. */
  onPageLayout?: (
    key: unknown,
    layout: unknown,
    panelId: string | null,
    buttons?: unknown,
  ) => string | null;
  /** Current Elgato Key Light states, sent in `hello`. */
  getKeyLights: () => KeyLightState[];
  getTvs: () => TvState[];
  getRoomos: () => RoomosState[];
  /** Samsung MDC displays, sent in `hello`. Optional so older test wiring still builds. */
  getDisplays?: () => DisplayState[];
  getAppleTvs: () => AppleTvState[];
  onAppleTv?: (device: string, op: AppleTvCommand) => Promise<string | null>;
  onAppleTvSwipe?: (device: string, gesture: AppleTvSwipe) => Promise<string | null>;
  /**
   * One step of a finger on an Apple TV's touch surface. Called in the order
   * the steps arrived, and has to pass each on before it first waits for
   * anything: that order is all that keeps a move behind its start.
   */
  onAppleTvTouch?: (device: string, touch: AppleTvTouch) => Promise<string | null>;
  onAppleTvApp?: (device: string, app: string) => Promise<string | null>;
  onAppleTvPair?: (device: string, op: 'begin' | 'pin' | 'cancel', pin?: string) => Promise<string | null>;
  /**
   * Find, add, rename or remove an Apple TV from Settings. Rejects with an
   * Error whose message is for the panel. The request is passed as it came
   * off the wire: see server/src/apple-tv/setup.ts, which checks it.
   */
  onDeviceSetup?: (request: unknown) => Promise<DeviceSetupResult>;
  /**
   * Add, change, reorder or remove a room from Settings. Rejects with an
   * Error whose message is for the panel. The request is passed as it came
   * off the wire: see server/src/config/room-editor.ts, which checks it.
   */
  onRoomEdit?: (request: unknown) => Promise<RoomEditResult>;
  /** Music services the household has, sent in `hello`. */
  getSources: () => MusicSource[];
  /**
   * Connect or disconnect a music service.
   *
   * Separate from `onMusic` because it is not a speaker command: nothing here
   * reaches a speaker, and the thing it changes is a stored credential.
   */
  onLink?: (sid: number, op: 'begin' | 'poll' | 'forget') => Promise<ServiceLink>;
  /** Run a macro button by id. Returns an error string, or null. */
  onControl?: (button: string) => Promise<string | null>;
  /** Send text to Home Assistant Assist. */
  onAssist?: (msg: Extract<ClientMessage, { t: 'assist' }>) => Promise<AssistResult>;
  /** Accept an authenticated wake-word audio socket. */
  onWake?: (socket: WebSocket, req: IncomingMessage) => void;
  /** Drive a key light. Returns an error string, or null. */
  onKeyLight?: (light: string, op: KeyLightOp, value?: number) => Promise<string | null>;
  /** Choose an input on a `sources:` key. Returns an error string, or null. */
  onSource?: (item: string, value: string) => Promise<string | null>;
  onRoomosVolume?: (
    item: string,
    op: 'level' | 'mute' | 'unmute',
    value?: number,
  ) => Promise<string | null>;
  /** Power, mute or set the volume of a `display:` card's display. */
  onDisplay?: (
    item: string,
    op: 'on' | 'off' | 'toggle' | 'level' | 'mute' | 'unmute',
    value?: number,
  ) => Promise<string | null>;
}

interface Panel {
  socket: WebSocket;
  /** Set by the pong handler; cleared before each ping sweep. */
  alive: boolean;
  id: number;
  /**
   * Which panel this is, from `?panel=` on its socket URL, or null when it
   * did not say. Null is a working state, not a degraded one — it means the
   * shared defaults, which is how every panel behaved before this existed.
   */
  panelId: string | null;
  /**
   * A browser setting the panel up (`&setup=1`), not the panel. It is given
   * the panel's settings and may change them like the panel itself, but it
   * is not the panel being connected.
   */
  setup: boolean;
  /** What the device said it is, once it has. */
  about: PanelAbout | null;
  /**
   * The list of panels as last sent to this connection, which asked for it
   * and is told when it changes. Null for a panel that never asked.
   */
  panelsSent: string | null;
}

export class Hub {
  readonly #wss: WebSocketServer;
  readonly #deps: HubDeps;
  readonly #panels = new Set<Panel>();
  #sweep: ReturnType<typeof setInterval> | undefined;
  #seq = 0;

  constructor(server: Server, deps: HubDeps) {
    this.#deps = deps;

    // noServer: we own the upgrade handshake so we can reject unauthenticated
    // upgrades before any WebSocket state is allocated.
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

    server.on('upgrade', (req, socket, head) => {
      const url = req.url ?? '';
      if (url.startsWith('/api/assist/wake')) {
        if (!deps.auth.check(req)) {
          log.warn('Rejected unauthenticated wake listener upgrade');
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        this.#wss.handleUpgrade(req, socket, head, (ws) => {
          if (deps.onWake) deps.onWake(ws, req);
          else ws.close(1011, 'Assist wake is not configured');
        });
        return;
      }

      if (!url.startsWith('/ws')) {
        socket.destroy();
        return;
      }
      if (!deps.auth.check(req)) {
        log.warn('Rejected unauthenticated WebSocket upgrade');
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, req));
    });

    // Push config changes to every panel. No reload — the panel applies the
    // new config to its signals and the affected parts of the UI update.
    deps.config.onChange((cfg) => {
      this.broadcast({ t: 'config', config: panelConfig(cfg) });
    });

    this.#startSweep();
  }

  get panelCount(): number {
    return this.#panels.size;
  }

  #accept(socket: WebSocket, req: IncomingMessage): void {
    this.#seq += 1;
    const named = panelIdFrom(req.url);
    const panel: Panel = {
      socket, alive: true, id: this.#seq, panelId: named.id, setup: named.setup, about: null, panelsSent: null,
    };
    this.#panels.add(panel);

    const from = req.socket.remoteAddress ?? 'unknown';
    const name = panel.panelId ? `"${panel.panelId}"` : panel.setup ? 'the shared settings' : 'unnamed';
    const who = panel.setup ? `setting up ${name}` : name;
    log.info(`Panel #${panel.id} (${who}) connected from ${from} (${this.#panels.size} total)`);
    if (named.rejected !== null) {
      log.warn(
        `Panel #${panel.id} asked to be "${named.rejected}", which is not a valid panel id ` +
          `(letters, digits, - and _, up to 32 characters). Using the shared settings instead — ` +
          `check the ?panel= value in this device's URL.`,
      );
    }

    // A panel coming on line is news to whoever is looking at the list.
    this.#panelsChanged();

    socket.on('pong', () => {
      panel.alive = true;
    });

    socket.on('message', (data) => void this.#onMessage(panel, data));

    socket.on('close', () => {
      this.#panels.delete(panel);
      log.info(`Panel #${panel.id} disconnected (${this.#panels.size} remaining)`);
      this.#panelsChanged();
    });

    socket.on('error', (err) => {
      log.warn(`Panel #${panel.id} socket error:`, err);
      // 'close' always follows; cleanup happens there.
    });

    // The snapshot. Everything the panel needs to paint, in one frame.
    const music = this.#deps.getPlayers();
    this.#send(panel, {
      t: 'hello',
      // Never the raw config: see config/panel.ts for what is held back.
      config: panelConfig(this.#deps.config.current),
      states: this.#deps.getStates(),
      health: this.#deps.getHealth(),
      now: Date.now(),
      prefs: this.#deps.getPrefs(panel.panelId),
      players: music.players,
      queues: music.queues,
      keylights: this.#deps.getKeyLights(),
      tvs: this.#deps.getTvs(),
      roomos: this.#deps.getRoomos(),
      displays: this.#deps.getDisplays?.() ?? [],
      appleTvs: this.#deps.getAppleTvs(),
      plex: this.#deps.getPlexLive?.() ?? EMPTY_PLEX_LIVE,
      sources: this.#deps.getSources(),
    });
  }

  async #onMessage(panel: Panel, data: RawData): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data.toString()) as ClientMessage;
    } catch {
      // Malformed input is not worth tearing down a working socket over.
      log.debug(`Panel #${panel.id} sent unparseable data`);
      return;
    }
    // Valid JSON is not necessarily a message: `null` or `3` would throw on
    // the first property read below.
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
      log.debug(`Panel #${panel.id} sent a frame that is not a message`);
      return;
    }

    try {
      await this.#dispatch(panel, msg);
    } catch (err) {
      /*
       * A handler that throws instead of returning its error string. Without
       * this the panel is never answered — a spinner that only its own
       * timeout clears — and the process-level handler logs an unhandled
       * rejection with no hint of which panel or request caused it.
       */
      log.error(`Panel #${panel.id} "${msg.t}" request failed:`, err);
      const ref = (msg as { id?: unknown }).id;
      if (typeof ref === 'number') {
        this.#send(panel, { t: 'error', ref, code: 'request_failed', message: 'That did not work' });
      }
    }
  }

  async #dispatch(panel: Panel, msg: ClientMessage): Promise<void> {
    switch (msg.t) {
      case 'ping':
        this.#send(panel, { t: 'pong', ref: msg.id });
        break;

      case 'about':
        panel.about = aboutOf(msg.about);
        this.#panelsChanged();
        break;

      case 'panels': {
        const panels = this.#panelList(panel);
        panel.panelsSent = JSON.stringify(panels);
        this.#send(panel, { t: 'panels', panels });
        break;
      }

      case 'reload': {
        // Logged at info because it blanks every screen in the building for a
        // moment: if someone asks why the wall panels flickered, the answer
        // should be in the log rather than a mystery.
        const who = panel.panelId ? `"${panel.panelId}"` : 'an unnamed panel';
        log.info(`Reload requested by ${who} — telling all ${this.#panels.size} panel(s) to reload`);
        this.broadcast({ t: 'reload' });
        break;
      }

      case 'layout': {
        if (!this.#deps.onLayout) return;
        const problem = this.#deps.onLayout(msg.layout, panel.panelId);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'layout_rejected', message: problem });
        }
        break;
      }

      case 'page-layout': {
        if (!this.#deps.onPageLayout) return;
        const problem = this.#deps.onPageLayout(msg.key, msg.layout, panel.panelId, msg.buttons);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'layout_rejected', message: problem });
        }
        break;
      }

      case 'device-enabled': {
        if (!this.#deps.onDeviceEnabled) return;
        const kind = msg.kind ?? 'roomos';
        if (
          typeof msg.device !== 'string' ||
          typeof msg.enabled !== 'boolean' ||
          (kind !== 'roomos' && kind !== 'display')
        ) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'device_rejected', message: 'Invalid device switch' });
          return;
        }
        const problem = this.#deps.onDeviceEnabled(msg.device, msg.enabled, kind);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'device_rejected', message: problem });
        }
        // Every panel, this one included, hears about it through the config
        // broadcast the store fires.
        break;
      }

      case 'pref': {
        if (!this.#deps.onPref) return;
        const problem = this.#deps.onPref(msg.key, msg.value, panel.panelId);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'pref_rejected', message: problem });
        }
        // The broadcast is driven by the store's change event rather than
        // sent from here, so a panel that changes a preference and one that
        // merely observes it both learn about it the same way.
        break;
      }

      case 'music': {
        if (!this.#deps.onMusic) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'music_unavailable',
            message: 'No music system is configured',
          });
          return;
        }
        const problem = await this.#deps.onMusic(msg.cmd);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'music_failed', message: problem });
        }
        break;
      }

      case 'apple-tv': {
        if (!this.#deps.onAppleTv) return;
        const problem = await this.#deps.onAppleTv(msg.appleTv, msg.op);
        if (problem) this.#send(panel, { t: 'error', ref: msg.id, code: 'apple_tv_failed', message: problem });
        break;
      }

      case 'apple-tv-swipe': {
        if (!this.#deps.onAppleTvSwipe) return;
        const problem = await this.#deps.onAppleTvSwipe(msg.appleTv, msg);
        if (problem) this.#send(panel, { t: 'error', ref: msg.id, code: 'apple_tv_swipe_failed', message: problem });
        break;
      }

      case 'apple-tv-touch': {
        if (!this.#deps.onAppleTvTouch) return;
        const problem = await this.#deps.onAppleTvTouch(msg.appleTv, msg);
        if (problem) this.#send(panel, { t: 'error', ref: msg.id, code: 'apple_tv_touch_failed', message: problem });
        break;
      }

      case 'apple-tv-app': {
        if (!this.#deps.onAppleTvApp) return;
        const problem = await this.#deps.onAppleTvApp(msg.appleTv, msg.app);
        if (problem) this.#send(panel, { t: 'error', ref: msg.id, code: 'apple_tv_app_failed', message: problem });
        break;
      }

      case 'apple-tv-pair': {
        if (!this.#deps.onAppleTvPair) return;
        const problem = await this.#deps.onAppleTvPair(msg.appleTv, msg.op, msg.pin);
        if (problem) this.#send(panel, { t: 'error', ref: msg.id, code: 'apple_tv_pair_failed', message: problem });
        break;
      }

      case 'device-setup': {
        if (!this.#deps.onDeviceSetup) return;
        try {
          const result = await this.#deps.onDeviceSetup(msg.request);
          this.#send(panel, { t: 'device-setup', ref: msg.id, result });
        } catch (err) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'device_setup_failed',
            message: err instanceof Error ? err.message : 'That did not work',
          });
        }
        // A device added, renamed or removed reaches every panel, this one
        // included, through the config broadcast the store fires.
        break;
      }

      case 'room-edit': {
        if (!this.#deps.onRoomEdit) return;
        try {
          const result = await this.#deps.onRoomEdit(msg.request);
          this.#send(panel, { t: 'room-edit', ref: msg.id, result });
        } catch (err) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'room_edit_failed',
            message: err instanceof Error ? err.message : 'That did not work',
          });
        }
        // The rooms themselves reach every panel, this one included, through
        // the config broadcast the store fires — before this answer does.
        break;
      }

      case 'link': {
        if (!this.#deps.onLink) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'link_unavailable',
            message: 'No music system is configured',
          });
          return;
        }
        /*
         * A link is the one panel request that can take minutes: somebody has
         * to pick up a phone. So each poll is its own request/reply and the
         * backend holds nothing open — a socket that dropped halfway through
         * costs the person one more tap, not a stuck flow.
         */
        try {
          const link = await this.#deps.onLink(msg.sid, msg.op);
          this.#send(panel, { t: 'link', ref: msg.id, link });
        } catch (err) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'link_failed',
            message: err instanceof Error ? err.message : 'That did not work',
          });
        }
        break;
      }

      case 'call': {
        if (!this.#deps.onCall) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'ha_unavailable',
            message: 'Home Assistant is not configured',
          });
          return;
        }
        const error = await this.#deps.onCall(msg);
        if (error) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'call_failed', message: error });
        }
        break;
      }

      case 'assist': {
        if (!this.#deps.onAssist) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'assist_unavailable',
            message: 'Assist is not configured',
          });
          return;
        }
        try {
          const result = await this.#deps.onAssist(msg);
          this.#send(panel, { t: 'assist', ref: msg.id, result });
        } catch (err) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'assist_failed',
            message: err instanceof Error ? err.message : 'Assist did not respond',
          });
        }
        break;
      }

      case 'control': {
        if (!this.#deps.onControl) return;
        const problem = await this.#deps.onControl(msg.button);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'control_failed', message: problem });
        }
        break;
      }

      case 'keylight': {
        if (!this.#deps.onKeyLight) return;
        const problem = await this.#deps.onKeyLight(msg.light, msg.op, msg.value);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'keylight_failed', message: problem });
        }
        break;
      }

      case 'source': {
        if (!this.#deps.onSource) return;
        const problem = await this.#deps.onSource(msg.item, msg.value);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'source_failed', message: problem });
        }
        break;
      }

      case 'roomos-volume': {
        if (!this.#deps.onRoomosVolume) return;
        const problem = await this.#deps.onRoomosVolume(msg.item, msg.op, msg.value);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'volume_failed', message: problem });
        }
        break;
      }

      case 'display': {
        if (!this.#deps.onDisplay) return;
        const problem = await this.#deps.onDisplay(msg.item, msg.op, msg.value);
        if (problem) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'display_failed', message: problem });
        }
        break;
      }

      case 'photos': {
        // Echo the id: the panel times a request out after ten seconds, and a
        // reply matched first-come would then answer the request after it.
        if (!this.#deps.onPhotos) {
          this.#send(panel, { t: 'photos', ref: msg.id, photos: [] });
          return;
        }
        const reply = await this.#deps.onPhotos(msg.count);
        if (reply?.t === 'photos') this.#send(panel, { ...reply, ref: msg.id });
        else if (reply) this.#send(panel, reply);
        break;
      }

      case 'browse': {
        if (!this.#deps.onBrowse) {
          this.#send(panel, {
            t: 'error',
            ref: msg.id,
            code: 'browse_failed',
            message: 'Music browsing is not available',
          });
          return;
        }
        try {
          const result = await this.#deps.onBrowse(msg.req);
          this.#send(panel, { t: 'browse', ref: msg.id, result });
        } catch (err) {
          // A browse always gets an answer of some kind: the panel is showing
          // a spinner and has no other way to learn the request died.
          const message = err instanceof Error ? err.message : 'Could not load';
          this.#send(panel, { t: 'error', ref: msg.id, code: 'browse_failed', message });
        }
        break;
      }

      case 'plex': {
        if (!this.#deps.onPlex) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'plex_failed', message: 'Plex is not available' });
          return;
        }
        try {
          const result = await this.#deps.onPlex(msg.req);
          this.#send(panel, { t: 'plex', ref: msg.id, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Plex request failed';
          this.#send(panel, { t: 'error', ref: msg.id, code: 'plex_failed', message });
        }
        break;
      }

      case 'seerr': {
        if (!this.#deps.onSeerr) {
          this.#send(panel, { t: 'error', ref: msg.id, code: 'seerr_failed', message: 'Seerr is not available' });
          return;
        }
        try {
          const result = await this.#deps.onSeerr(msg.req);
          this.#send(panel, { t: 'seerr', ref: msg.id, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Seerr request failed';
          this.#send(panel, { t: 'error', ref: msg.id, code: 'seerr_failed', message });
        }
        break;
      }
    }
  }

  /* ── Outbound ──────────────────────────────────────────────────────────*/

  /** Serialise once, send to all. */
  broadcast(msg: ServerMessage): void {
    if (this.#panels.size === 0) return;
    const frame = JSON.stringify(msg);
    for (const panel of this.#panels) {
      this.#raw(panel, frame);
    }
  }

  broadcastPatch(patch: StatePatch): void {
    if (!patch.add && !patch.chg && !patch.del) return;
    this.broadcast({ t: 'patch', patch });
  }

  broadcastHealth(health: BackendHealth): void {
    this.broadcast({ t: 'health', health });
  }

  /**
   * Send every connected panel the preferences that apply to IT.
   *
   * Not a broadcast: two panels resolve the same file to different answers.
   * Every panel is told on every change rather than only the ones whose scope
   * was touched, because a change to the shared block reaches any panel that
   * has not overridden that key — and deciding which those are is exactly the
   * resolution the store already does. Asking it per panel cannot drift from
   * what a fresh connection would receive.
   */
  refreshPrefs(): void {
    for (const panel of this.#panels) {
      this.#send(panel, { t: 'prefs', prefs: this.#deps.getPrefs(panel.panelId) });
    }
    // A panel given its first setting is a panel the list did not have.
    this.#panelsChanged();
  }

  /**
   * Every panel there is to set up: the ones connected now and the ones
   * with settings stored, under the settings they all share.
   *
   * A browser setting a panel up is not the panel: it is left out of the
   * count, and what it says about itself is not the panel's device. Nor is
   * the connection being answered (`asker`) — the list is of the panels
   * out on the walls, and a browser that opened it to look is not one of
   * them, whatever its address calls it.
   */
  #panelList(asker: Panel): PanelSummary[] {
    const rows = new Map<string | null, PanelSummary>();
    const row = (id: string | null): PanelSummary => {
      let found = rows.get(id);
      if (!found) {
        found = { id, online: 0, stored: false, about: null };
        rows.set(id, found);
      }
      return found;
    };
    row(null).stored = true;
    for (const id of this.#deps.getPanelIds?.() ?? []) row(id).stored = true;
    for (const panel of this.#panels) {
      if (panel.setup || panel === asker) continue;
      const entry = row(panel.panelId);
      entry.online += 1;
      // The set is in the order they connected, so the last word is the latest.
      if (panel.about) entry.about = panel.about;
    }
    return [...rows.values()].sort((a, b) =>
      a.id === null ? -1 : b.id === null ? 1 : a.id.localeCompare(b.id));
  }

  /** Tell whoever asked for the list of panels, if it is not what they have. */
  #panelsChanged(): void {
    for (const panel of this.#panels) {
      if (panel.panelsSent === null) continue;
      const panels = this.#panelList(panel);
      const frame = JSON.stringify(panels);
      if (frame === panel.panelsSent) continue;
      panel.panelsSent = frame;
      this.#send(panel, { t: 'panels', panels });
    }
  }

  broadcastPlayers(players: Player[], queues: PlayerQueue[]): void {
    this.broadcast({ t: 'players', players, queues });
  }

  broadcastSources(sources: MusicSource[]): void {
    this.broadcast({ t: 'sources', sources });
  }

  broadcastKeyLights(lights: KeyLightState[]): void {
    this.broadcast({ t: 'keylights', lights });
  }

  broadcastTvs(tvs: TvState[]): void {
    this.broadcast({ t: 'tvs', tvs });
  }

  broadcastRoomos(devices: RoomosState[]): void {
    this.broadcast({ t: 'roomos', devices });
  }

  broadcastDisplays(displays: DisplayState[]): void {
    this.broadcast({ t: 'displays', displays });
  }

  broadcastAppleTvs(appleTvs: AppleTvState[]): void {
    this.broadcast({ t: 'apple-tvs', appleTvs });
  }

  broadcastPlex(live: PlexLive): void {
    this.broadcast({ t: 'plex-live', live });
  }

  #send(panel: Panel, msg: ServerMessage): void {
    this.#raw(panel, JSON.stringify(msg));
  }

  #raw(panel: Panel, frame: string): void {
    if (panel.socket.readyState !== WebSocket.OPEN) return;
    if (panel.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      log.warn(
        `Panel #${panel.id} is not reading (${panel.socket.bufferedAmount} bytes queued) — dropping it; ` +
          'it will reconnect and receive a fresh snapshot',
      );
      panel.socket.terminate();
      this.#panels.delete(panel);
      return;
    }
    try {
      panel.socket.send(frame);
    } catch (err) {
      log.warn(`Send to panel #${panel.id} failed:`, err);
      panel.socket.terminate();
      this.#panels.delete(panel);
    }
  }

  /* ── Liveness ──────────────────────────────────────────────────────────
     Protocol-level ping/pong, separate from the application heartbeat the
     panel sends. This one catches panels that have gone away without a close
     frame — a Navigator that lost Wi-Fi, or whose web view RoomOS terminated
     for exceeding its memory budget. Without it, dead sockets accumulate in
     a process that is meant to run for months. */

  #startSweep(): void {
    this.#sweep = setInterval(() => {
      for (const panel of this.#panels) {
        if (!panel.alive) {
          log.info(`Panel #${panel.id} failed liveness check — terminating`);
          panel.socket.terminate();
          this.#panels.delete(panel);
          continue;
        }
        panel.alive = false;
        try {
          panel.socket.ping();
        } catch {
          panel.socket.terminate();
          this.#panels.delete(panel);
        }
      }
    }, 30_000);
  }

  close(): void {
    clearInterval(this.#sweep);
    for (const panel of this.#panels) panel.socket.close(1001, 'server shutting down');
    this.#panels.clear();
    this.#wss.close();
  }
}

/**
 * The panel id on a socket URL, or null.
 *
 * The id rides in the query string for the same reason the token does: the
 * browser WebSocket API cannot set request headers, and RoomOS reloads the
 * provisioned URL and nothing else.
 */
function panelIdFrom(url: string | undefined): { id: string | null; rejected: string | null; setup: boolean } {
  const q = (url ?? '').indexOf('?');
  if (q === -1) return { id: null, rejected: null, setup: false };
  const query = new URLSearchParams((url ?? '').slice(q + 1));
  const raw = query.get('panel');
  const setup = query.get('setup') === '1';
  const id = panelIdOf(raw);
  // A panel that ASKED for an id and was refused is a provisioning mistake --
  // almost always a stray character in a hand-typed URL. It has to look
  // different in the log from a panel that never asked, because the two
  // behave identically (both get the shared settings) and the only way to
  // tell them apart is to be told.
  return { id, rejected: id === null && raw ? raw : null, setup };
}

/**
 * What a device says it is, held to a shape: it is a client's word, sent to
 * every browser that lists the panels.
 */
function aboutOf(raw: unknown): PanelAbout | null {
  if (!raw || typeof raw !== 'object') return null;
  const given = raw as Record<string, unknown>;
  const text = (value: unknown): string =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, PANEL_ABOUT_TEXT_MAX) : '';
  const size = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 100_000 ? Math.round(value) : 0;
  return {
    version: text(given['version']),
    device: given['device'] === 'navigator' || given['device'] === 'roomos' ? given['device'] : 'browser',
    model: text(given['model']) || null,
    width: size(given['width']),
    height: size(given['height']),
  };
}
