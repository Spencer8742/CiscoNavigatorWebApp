import { batch } from '@preact/signals';
import { Backoff } from '@shared/backoff.ts';
import { authHeaders, getPanelId, isSetup, reloadPanel, socketUrl } from '~/net/auth.ts';
import { applyPatch, applySnapshot, failCall } from '~/state/entities.ts';
import { failMusic, setPlayers, sources } from '~/state/players.ts';
import {
  appleTvs,
  clearPressed,
  displays,
  keyLights,
  markPressed,
  roomos,
  tvs,
} from '~/state/controls.ts';
import { plexLive } from '~/state/plex.ts';
import { setConfig } from '~/config/index.ts';
import { connectionProblem, health, prefs, ready, showToast, socketState } from '~/state/ui.ts';
import { diagnose } from '~/net/diagnose.ts';
import { deviceInfo } from '~/lib/device.ts';
import {
  drafted,
  panelLabel,
  panelList,
  setupDraft,
  setupSaved,
  setupSaving,
  unsaved,
} from '~/state/setup.ts';
import type { KeyLightOp } from '@shared/config.ts';
import {
  BOOLEAN_PREFS,
  EMPTY_PLEX_LIVE,
  HEARTBEAT_MS,
  HEARTBEAT_TIMEOUT_MS,
  type DeviceSetupRequest,
  type DeviceSetupResult,
  type RoomEditRequest,
  type RoomEditResult,
  type AssistResult,
  type BrowseRequest,
  type BrowseResult,
  type ServiceLink,
  type ClientMessage,
  type MusicCommand,
  type PanelAbout,
  type PanelPrefs,
  type PageButton,
  type PageLayout,
  type PlayerLayout,
  type PlexControlOp,
  type PlexRequest,
  type PlexResult,
  type SeerrRequest,
  type SeerrResult,
  type PhotoRef,
  type ServerMessage,
} from '@shared/protocol.ts';

/**
 * The panel's single connection to the backend.
 *
 * Requirements this has to meet, all of which come from the device being a
 * permanently mounted appliance rather than a browser tab:
 *
 *  - It runs for weeks. Every timer is cleared on teardown; nothing accretes.
 *  - It must survive Home Assistant restarts, backend restarts, Wi-Fi roams,
 *    and RoomOS's nightly storage wipe, with no user action. There is no user.
 *  - It must never surface a modal error or unmount the UI. A wall panel
 *    showing a stack trace is bricked until someone fetches a ladder.
 *  - Reconnection must not stampede: after a power cut everything on the LAN
 *    comes back at once (see lib/backoff.ts).
 */

let ws: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let connectTimer: ReturnType<typeof setTimeout> | undefined;
let closed = false;

/**
 * How long a socket may sit in CONNECTING. The heartbeat only starts once a
 * socket opens, so without this a SYN lost to a Wi-Fi roam, or a proxy that
 * accepts the TCP connection and never answers the upgrade, holds the panel
 * on "connecting" for as long as the engine cares to wait, which can be
 * minutes, with the backoff never consulted.
 */
const CONNECT_TIMEOUT_MS = 10_000;

const backoff = new Backoff({ baseMs: 500, maxMs: 30_000 });

let seq = 0;
const nextId = (): number => (seq += 1);

/**
 * Resolvers for in-flight photo requests, keyed by message id, in the order
 * they were sent. A reply is matched on its `ref`; one without (an older
 * backend) goes to the oldest.
 */
const photoWaiters = new Map<number, (photos: PhotoRef[]) => void>();

interface Waiter<T> {
  resolve(result: T): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * In-flight browse requests, keyed by message id.
 *
 * Keyed, like the photo waiters, because these are user-driven and overlap:
 * tapping through Albums → Artists → Search fast enough sends three requests
 * before the first replies, and the answers can arrive in any order.
 */
const browseWaiters = new Map<number, Waiter<BrowseResult>>();

/**
 * In-flight service-link requests, keyed the same way.
 *
 * Separate from the browse map only so the two resolve with their own types.
 * They share the error path below, which is what matters: a refused link and
 * a refused browse both arrive as `t: 'error'` carrying the same `ref`.
 */
const linkWaiters = new Map<number, Waiter<ServiceLink>>();
const assistWaiters = new Map<number, Waiter<AssistResult>>();
const plexWaiters = new Map<number, Waiter<PlexResult>>();
const seerrWaiters = new Map<number, Waiter<SeerrResult>>();
/** In-flight device setup requests from Settings: a search, an add, a rename. */
const setupWaiters = new Map<number, Waiter<DeviceSetupResult>>();
/** In-flight room edits from Settings: the list of things, a save, a removal. */
const roomWaiters = new Map<number, Waiter<RoomEditResult>>();

export function connect(): void {
  closed = false;
  open();
}

export function disconnect(): void {
  closed = true;
  clearTimers();
  ws?.close();
  ws = null;
}

function open(): void {
  if (closed) return;

  socketState.value = ws === null && backoff.attempt === 0 ? 'connecting' : socketState.value;

  let sock: WebSocket;
  try {
    sock = new WebSocket(socketUrl());
  } catch {
    // Malformed URL or the engine refused outright. Treat as a failed attempt
    // so we back off rather than spinning.
    scheduleReconnect();
    return;
  }

  ws = sock;

  clearTimeout(connectTimer);
  connectTimer = setTimeout(() => {
    connectTimer = undefined;
    if (sock !== ws || sock.readyState !== WebSocket.CONNECTING) return;
    // The same let-go as a missed pong: reconnect on the normal backoff now,
    // and let the abandoned socket's eventual onclose find it replaced.
    lost();
    try {
      sock.close();
    } catch {
      /* already closing */
    }
  }, CONNECT_TIMEOUT_MS);

  sock.onopen = () => {
    if (sock !== ws) return; // abandoned by the timeout above; its timer is not ours
    clearTimeout(connectTimer);
    connectTimer = undefined;
    // Not "connected" yet — that requires a `hello`. An open socket that
    // never authenticates would otherwise show a green dot forever.
    startHeartbeat();
  };

  sock.onmessage = (ev) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(ev.data as string) as ServerMessage;
    } catch {
      return; // ignore garbage rather than tearing down a working socket
    }
    if (!msg || typeof msg !== 'object') return;
    // One frame is one update: a patch touching twenty entities, or a hello
    // replacing everything, recomputes each derived value once rather than
    // once per signal written.
    try {
      batch(() => handle(msg));
    } catch (err) {
      // A frame this build cannot handle must not take the connection with it.
      console.error('[panel] could not apply', msg.t, err);
    }
  };

  sock.onerror = () => {
    // Deliberately silent. onerror is always followed by onclose, which is
    // where reconnection is handled; logging here would just be noise in a
    // console nobody is watching.
  };

  sock.onclose = () => {
    if (sock !== ws) return; // a stale socket we already replaced
    lost();
  };
}

/** The current socket is finished with: release what it held and reconnect. */
function lost(): void {
  ws = null;
  clearTimers();
  // Nothing outstanding can be answered now. Without this a browse started
  // just before a Wi-Fi roam leaves a spinner on screen for its full
  // timeout, on a panel that has already visibly reconnected.
  failBrowseWaiters();
  socketState.value = closed ? 'disconnected' : 'connecting';
  scheduleReconnect();
}

/**
 * Failed attempts since the last successful `hello`.
 *
 * Only counted before the first success. Once the panel has data, a dropped
 * connection is a status-dot matter, not something that should replace a
 * working dashboard with an error page.
 */
let failuresBeforeFirstConnect = 0;
let diagnosing = false;

/** Two failures is past "the backend is still booting" and into "broken". */
const DIAGNOSE_AFTER_FAILURES = 2;

function scheduleReconnect(): void {
  if (closed) return;

  // A panel that has never connected shows nothing but a spinner, which is
  // indistinguishable from a crash on a device with no address bar and no
  // console. Work out what is actually wrong and put it on screen.
  if (!ready.peek()) {
    failuresBeforeFirstConnect += 1;
    if (failuresBeforeFirstConnect >= DIAGNOSE_AFTER_FAILURES && !diagnosing) {
      diagnosing = true;
      void diagnose()
        .then((problem) => {
          // Re-check: a connection may have succeeded while we were probing.
          if (!ready.peek()) connectionProblem.value = problem;
        })
        .catch(() => {
          /* diagnosis is best-effort; never let it break reconnection */
        })
        .finally(() => {
          diagnosing = false;
        });
    }
  }

  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(open, backoff.next());
}

function handle(msg: ServerMessage): void {
  switch (msg.t) {
    case 'hello': {
      // A complete snapshot in one frame. This is what makes reconnecting —
      // including after RoomOS wipes storage overnight — invisible: no auth
      // round trip, no get_states, straight to a correct screen.
      setConfig(msg.config);
      applySnapshot(msg.states);
      health.value = msg.health;
      takePrefs(msg.prefs);
      setPlayers(msg.players, msg.queues);
      keyLights.value = msg.keylights;
      tvs.value = msg.tvs;
      roomos.value = msg.roomos ?? [];
      displays.value = msg.displays ?? [];
      appleTvs.value = msg.appleTvs;
      plexLive.value = msg.plex ?? EMPTY_PLEX_LIVE;
      sources.value = msg.sources;
      socketState.value = 'connected';
      ready.value = true;
      // Clear any diagnosis: whatever was wrong is now demonstrably fixed.
      connectionProblem.value = null;
      failuresBeforeFirstConnect = 0;
      // Only reset backoff once we have a WORKING connection, not merely an
      // open one. A backend that accepts sockets and immediately drops them
      // would otherwise defeat the backoff entirely.
      backoff.reset();
      // Once per connection, and not from a browser that is only setting a
      // panel up: what that browser is says nothing about the panel.
      if (!isSetup()) send({ t: 'about', id: nextId(), about: aboutThisDevice() });
      // The list is kept up for one connection; a new one has to ask again.
      if (wantPanels) send({ t: 'panels', id: nextId() });
      break;
    }

    case 'patch':
      applyPatch(msg.patch);
      break;

    case 'players':
      setPlayers(msg.players, msg.queues);
      break;

    case 'keylights':
      keyLights.value = msg.lights;
      break;

    case 'sources':
      sources.value = msg.sources;
      break;

    case 'tvs':
      tvs.value = msg.tvs;
      break;

    case 'roomos':
      roomos.value = msg.devices;
      break;

    case 'displays':
      displays.value = msg.displays;
      break;

    case 'apple-tvs':
      appleTvs.value = msg.appleTvs;
      break;

    case 'device-setup': {
      const waiter = setupWaiters.get(msg.ref);
      if (waiter) {
        setupWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'room-edit': {
      const waiter = roomWaiters.get(msg.ref);
      if (waiter) {
        roomWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'plex-live':
      plexLive.value = msg.live;
      break;

    case 'config':
      setConfig(msg.config);
      break;

    case 'health':
      health.value = msg.health;
      break;

    case 'prefs':
      takePrefs(msg.prefs);
      break;

    case 'panels':
      panelList.value = msg.panels;
      break;

    case 'photos': {
      // By `ref`, not first-come: a reply arriving after its request timed out
      // would otherwise answer the NEXT request, whose own reply then had
      // nobody to go to. A late reply with a ref is simply dropped.
      let id = msg.ref;
      if (id === undefined) {
        const oldest = photoWaiters.keys().next();
        if (!oldest.done) id = oldest.value;
      }
      const resolve = id === undefined ? undefined : photoWaiters.get(id);
      if (id !== undefined && resolve) {
        photoWaiters.delete(id);
        resolve(msg.photos);
      }
      break;
    }

    case 'browse': {
      const waiter = browseWaiters.get(msg.ref);
      if (waiter) {
        browseWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'plex': {
      const waiter = plexWaiters.get(msg.ref);
      if (waiter) {
        plexWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'seerr': {
      const waiter = seerrWaiters.get(msg.ref);
      if (waiter) {
        seerrWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'link': {
      const waiter = linkWaiters.get(msg.ref);
      if (waiter) {
        linkWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.link);
      }
      break;
    }

    case 'assist': {
      const waiter = assistWaiters.get(msg.ref);
      if (waiter) {
        assistWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.result);
      }
      break;
    }

    case 'pong':
      clearTimeout(pongTimer);
      pongTimer = undefined;
      break;

    case 'reload':
      // No confirmation and no delay. This only arrives because somebody
      // stood at a panel and asked for it, and a dashboard has no unsaved
      // work to lose.
      reloadPanel();
      break;

    case 'error': {
      // A failed browse is shown in the browser itself, where the user is
      // looking and where a Retry button can live. Toasting it as well would
      // put the same sentence on screen twice.
      const waiter =
        msg.ref === undefined
          ? undefined
          : (browseWaiters.get(msg.ref) ?? linkWaiters.get(msg.ref));
      const plexWaiter = msg.ref === undefined ? undefined : plexWaiters.get(msg.ref);
      if (plexWaiter && msg.ref !== undefined) {
        plexWaiters.delete(msg.ref);
        clearTimeout(plexWaiter.timer);
        plexWaiter.reject(new Error(msg.message));
        break;
      }
      // Seerr's refusals are said where the asking was done: under the
      // search, on the title's page, beside the form in Settings.
      const seerrWaiter = msg.ref === undefined ? undefined : seerrWaiters.get(msg.ref);
      if (seerrWaiter && msg.ref !== undefined) {
        seerrWaiters.delete(msg.ref);
        clearTimeout(seerrWaiter.timer);
        seerrWaiter.reject(new Error(msg.message));
        break;
      }
      // A refused search or add is said in Settings, beside the thing that
      // was asked for, not in a toast over it.
      const setupWaiter = msg.ref === undefined ? undefined : setupWaiters.get(msg.ref);
      if (setupWaiter && msg.ref !== undefined) {
        setupWaiters.delete(msg.ref);
        clearTimeout(setupWaiter.timer);
        setupWaiter.reject(new Error(msg.message));
        break;
      }
      // As for a device: a room that could not be saved says so in the
      // editor, where the room still is.
      const roomWaiter = msg.ref === undefined ? undefined : roomWaiters.get(msg.ref);
      if (roomWaiter && msg.ref !== undefined) {
        roomWaiters.delete(msg.ref);
        clearTimeout(roomWaiter.timer);
        roomWaiter.reject(new Error(msg.message));
        break;
      }
      const assistWaiter = msg.ref === undefined ? undefined : assistWaiters.get(msg.ref);
      if (assistWaiter && msg.ref !== undefined) {
        assistWaiters.delete(msg.ref);
        clearTimeout(assistWaiter.timer);
        assistWaiter.reject(new Error(msg.message));
        break;
      }
      if (waiter && msg.ref !== undefined) {
        browseWaiters.delete(msg.ref);
        linkWaiters.delete(msg.ref);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(msg.message));
        break;
      }
      // A macro button that failed must not keep showing its confirmation
      // tick while the toast says the far end was unreachable.
      if (msg.ref !== undefined) {
        const button = pendingControls.get(msg.ref);
        if (button !== undefined) clearPressed(button);
        // A refused call or music command: no state will follow to correct
        // the optimistic write, so undo it here.
        if (!failCall(msg.ref)) failMusic(msg.ref);
      }
      // A setting refused on Save: the draft keeps it, and nothing more is
      // coming that would end the wait.
      if (msg.code === 'pref_rejected' && setupSaving.peek()) {
        clearTimeout(saveTimer);
        setupSaving.value = false;
      }
      // Everything else: a transient toast, never a blocking dialog.
      showToast(msg.message, 'error');
      break;
    }
  }
}

/* ── Heartbeat ────────────────────────────────────────────────────────────
   A Wi-Fi roam or an AP reboot can leave a socket half-open: the panel thinks
   it is connected, no data ever arrives, and TCP will not notice for minutes.
   On a device that is supposed to respond to a light switch instantly, that
   is indistinguishable from broken. An application-level ping catches it in
   ~35 seconds. */

function startHeartbeat(): void {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(probe, HEARTBEAT_MS);
}

/**
 * Ping now, and give up on the socket if nothing answers.
 *
 * Also called when the device comes out of standby, which is exactly when a
 * socket is most likely to have died without anyone noticing — waiting for
 * the next interval would leave a freshly woken panel showing stale state for
 * up to half a minute.
 */
export function probe(): void {
  const sock = ws;
  if (!sock || sock.readyState !== WebSocket.OPEN) return;
  send({ t: 'ping', id: nextId() });
  if (pongTimer) return; // already awaiting one
  pongTimer = setTimeout(() => {
    pongTimer = undefined;
    if (sock !== ws) return;
    // No pong: the socket is dead even though the engine thinks otherwise.
    // Not close() and wait — on a half-open connection the closing handshake
    // has nobody to answer it, and onclose can be a long time coming. Let go
    // of it now and reconnect; its eventual onclose finds it already replaced.
    lost();
    try {
      sock.close();
    } catch {
      /* already closing */
    }
  }, HEARTBEAT_TIMEOUT_MS);
}

function failBrowseWaiters(): void {
  for (const map of [browseWaiters, linkWaiters, assistWaiters, plexWaiters, seerrWaiters] as Map<number, Waiter<unknown>>[]) {
    for (const [id, waiter] of map) {
      map.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Connection lost'));
    }
  }

  /*
   * Photo requests resolve empty rather than rejecting — an unanswered batch
   * is "nothing to show yet", not an error worth surfacing on a wall.
   *
   * They have to be released here even though they carry their own 10 s
   * timeout. `fill()` in media/photos.ts holds the in-flight promise so
   * concurrent callers share one batch, which means a request stranded by a
   * dropped socket also strands the next refill for those ten seconds — and
   * the slideshow, which by then has usually reconnected and could have had
   * photos. Their own timer still fires later and finds nothing to do.
   */
  for (const [id, resolve] of photoWaiters) {
    photoWaiters.delete(id);
    resolve([]);
  }
}

function clearTimers(): void {
  clearInterval(heartbeatTimer);
  clearTimeout(pongTimer);
  clearTimeout(connectTimer);
  heartbeatTimer = undefined;
  pongTimer = undefined;
  connectTimer = undefined;
}

/* ── Sending ─────────────────────────────────────────────────────────────*/

function send(msg: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

/**
 * Call a Home Assistant service.
 *
 * Fire-and-forget by design. The UI has already updated optimistically, and
 * the authoritative result arrives as a normal state push. Waiting for an ack
 * would add latency to every tap for no user-visible benefit.
 *
 * Returns the request id, which a refusal quotes back as `ref` so the
 * optimistic write can be undone, or 0 if the socket is down, so the caller
 * can show a hint rather than pretending the command landed.
 */
export function callService(
  domain: string,
  service: string,
  entity: string,
  data?: Record<string, unknown>,
): number {
  const id = nextId();
  return send({ t: 'call', id, domain, service, entity, data }) ? id : 0;
}

/**
 * Drive a speaker.
 *
 * Fire-and-forget for the same reason `callService` is: the UI has already
 * moved, and the speakers push the authoritative state a moment later.
 * Waiting for the ack would add a round trip to every tap. Returns the
 * request id, or 0 when not sent, as `callService` does.
 */
export function musicCommand(cmd: MusicCommand): number {
  const id = nextId();
  return send({ t: 'music', id, cmd }) ? id : 0;
}

/* ── Macro pages ──────────────────────────────────────────────────────────
   Which button each in-flight control message belongs to, so a failure can
   withdraw that button's confirmation. Bounded by the fact that entries are
   only added on a successful send and dropped when the confirmation ends,
   which is at most a second later. */

const pendingControls = new Map<number, string>();

/**
 * Run a macro button.
 *
 * Sends the button's ID and nothing else — the backend resolves it against
 * dashboard.yaml. A panel cannot ask for a command line, an xCommand or a
 * webhook it was not configured with; see server/src/controls/index.ts.
 *
 * Fire-and-forget, like every other command here: an error comes back as a
 * toast, and silence means the request was made.
 */
export function pressControl(button: string): boolean {
  const id = nextId();
  if (!send({ t: 'control', id, button })) return false;
  pendingControls.set(id, button);
  markPressed(button);
  setTimeout(() => pendingControls.delete(id), 5000);
  return true;
}

/**
 * Drive an Elgato Key Light.
 *
 * Not optimistic, unlike a Home Assistant light. The authoritative state
 * comes from the light's own reply to the command — about as fast as an HA
 * state change — and a key light that is switched off at the wall would
 * otherwise show as on for as long as the optimistic value survived.
 */
export function setKeyLight(light: string, op: KeyLightOp, value?: number): boolean {
  return send({ t: 'keylight', id: nextId(), light, op, value });
}

/** Set the level of, or mute, the device behind a `volume:` item. */
export function setRoomosVolume(
  item: string,
  op: 'level' | 'mute' | 'unmute',
  value?: number,
): boolean {
  return send({ t: 'roomos-volume', id: nextId(), item, op, value });
}

/** Power, mute or set the volume of the Samsung display behind a `display:` card. */
export function setDisplay(
  item: string,
  op: 'on' | 'off' | 'toggle' | 'level' | 'mute' | 'unmute',
  value?: number,
): boolean {
  return send({ t: 'display', id: nextId(), item, op, value });
}

export function appleTvCommand(appleTv: string, op: import('@shared/protocol.ts').AppleTvCommand): boolean {
  return send({ t: 'apple-tv', id: nextId(), appleTv, op });
}

export function appleTvTouch(appleTv: string, touch: import('@shared/protocol.ts').AppleTvTouch): boolean {
  return send({ t: 'apple-tv-touch', id: nextId(), appleTv, ...touch });
}

export function launchAppleTvApp(appleTv: string, app: string): boolean {
  return send({ t: 'apple-tv-app', id: nextId(), appleTv, app });
}

export function pairAppleTv(appleTv: string, op: 'begin' | 'pin' | 'cancel', pin?: string): boolean {
  return send({ t: 'apple-tv-pair', id: nextId(), appleTv, op, ...(pin ? { pin } : {}) });
}

/**
 * Find, add, rename or remove a device, from Settings.
 *
 * Answered rather than assumed: a search takes several seconds and returns
 * a list, and an add can be refused. What changes as a result — a new device
 * in the config, on every panel — arrives the ordinary way; the promise is
 * only this request's own answer.
 */
export function deviceSetup(request: DeviceSetupRequest): Promise<DeviceSetupResult> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'device-setup', id, request })) {
      reject(new Error('Not connected to the server'));
      return;
    }
    // A search listens for a few seconds on the backend, which allows itself
    // fifteen; this is the backstop behind that, not the deadline.
    const timer = setTimeout(() => {
      if (setupWaiters.delete(id)) reject(new Error('The server did not answer'));
    }, 25_000);
    setupWaiters.set(id, { resolve, reject, timer });
  });
}

/**
 * Add, change, reorder or remove a room, from Settings — or ask what Home
 * Assistant has that could go in one.
 *
 * Answered, like `deviceSetup`: a save can be refused, and the list is the
 * answer. The rooms themselves arrive the ordinary way, in a `config`, for
 * this panel and every other.
 */
export function roomEdit(request: RoomEditRequest): Promise<RoomEditResult> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'room-edit', id, request })) {
      reject(new Error('Not connected to the server'));
      return;
    }
    // The list has the backend ask Home Assistant for its registries, which
    // it gives ten seconds; this is the backstop behind that.
    const timer = setTimeout(() => {
      if (roomWaiters.delete(id)) reject(new Error('The server did not answer'));
    }, 20_000);
    roomWaiters.set(id, { resolve, reject, timer });
  });
}

/**
 * Choose an input on a `sources:` control key.
 *
 * Sends the control item's id and the chosen value — NOT a service call. The
 * backend resolves the entity from dashboard.yaml and checks the value
 * against the device's own source_list. Composing `media_player.select_source`
 * here is what the first version did, and it was both a rule violation and a
 * bug: it went through a generic helper wired to `input_select`.
 */
export function selectControlSource(item: string, value: string): boolean {
  return send({ t: 'source', id: nextId(), item, value });
}

/**
 * Change a panel preference.
 *
 * Applied optimistically so the setting responds to the tap immediately; the
 * backend's broadcast then confirms it, and corrects it if the value was
 * refused. Preferences are stored server-side because RoomOS clears web
 * storage nightly (docs/ROOMOS.md §3).
 */
/**
 * Ask every panel, including this one, to reload.
 *
 * The reload arrives back over the socket rather than being done locally
 * first: one code path, and the panel that asked reloads on the same message
 * as the rest, so if the broadcast did not go out this panel does not reload
 * either and the failure is visible instead of silent.
 */
export function reloadAllPanels(): boolean {
  return send({ t: 'reload', id: nextId() });
}

/**
 * Switch a Cisco device in `controls.roomos`, or a monitor in
 * `controls.displays`, on or off, for every panel.
 *
 * Not optimistic, unlike a preference: the answer is a new config, which
 * redraws the switch and, with the device off, takes its tiles and key steps
 * off every page. Waiting the round trip keeps the switch from claiming a
 * state the backend has not taken.
 */
export function setDeviceEnabled(
  device: string,
  enabled: boolean,
  kind: 'roomos' | 'display' = 'roomos',
): boolean {
  return send({ t: 'device-enabled', id: nextId(), device, enabled, kind });
}

/**
 * Every boolean preference, taken from the shared list rather than spelled
 * out again — a new toggle added to the protocol is then a type error here
 * until it is handled, instead of silently unsendable.
 */
type BooleanPref = (typeof BOOLEAN_PREFS)[number];

/**
 * The two places-within-a-page the panel remembers. Named from `PanelPrefs`
 * rather than spelled out, so a third one is a type error here rather than a
 * silently unsendable key.
 */
type RememberedId = {
  [K in keyof PanelPrefs]: K extends `last${string}`
    ? PanelPrefs[K] extends string | null
      ? K extends 'lastPage'
        ? never
        : K
      : never
    : never;
}[keyof PanelPrefs];

export function setPref(key: 'homeSide', value: PanelPrefs['homeSide']): boolean;
export function setPref(key: 'theme', value: PanelPrefs['theme']): boolean;
export function setPref(key: 'look', value: PanelPrefs['look']): boolean;
export function setPref(key: 'backdropSlot', value: PanelPrefs['backdropSlot']): boolean;
export function setPref(key: 'backdropScene', value: PanelPrefs['backdropScene']): boolean;
export function setPref(
  key: 'screensaverMode',
  value: PanelPrefs['screensaverMode'],
): boolean;
export function setPref(key: 'watchDim', value: PanelPrefs['watchDim']): boolean;
export function setPref(key: 'visiblePages', value: PanelPrefs['visiblePages']): boolean;
export function setPref(key: 'lastPage', value: PanelPrefs['lastPage']): boolean;
export function setPref(key: RememberedId, value: string | null): boolean;
export function setPref(
  key: 'plexRoom' | 'plexSound' | 'roomMode' | 'roomSpeaker',
  value: string | null,
): boolean;
export function setPref(
  key: 'shownDevices' | 'plexLibraries' | 'roomScenes',
  value: string[] | null,
): boolean;
export function setPref(key: BooleanPref, value: boolean): boolean;
export function setPref(
  key:
    | 'homeSide'
    | 'theme'
    | 'look'
    | 'backdropSlot'
    | 'backdropScene'
    | 'screensaverMode'
    | 'watchDim'
    | 'visiblePages'
    | 'lastPage'
    | RememberedId
    | 'plexRoom'
    | 'plexSound'
    | 'roomMode'
    | 'roomSpeaker'
    | 'shownDevices'
    | 'plexLibraries'
    | 'roomScenes'
    | BooleanPref,
  value:
    | PanelPrefs['homeSide']
    | PanelPrefs['theme']
    | PanelPrefs['look']
    | PanelPrefs['backdropSlot']
    | PanelPrefs['backdropScene']
    | PanelPrefs['screensaverMode']
    | PanelPrefs['watchDim']
    | PanelPrefs['visiblePages']
    | PanelPrefs['lastPage']
    | string
    | string[]
    | null
    | boolean,
): boolean {
  prefs.value = { ...prefs.value, [key]: value };
  // Setting a panel up from elsewhere: drawn here, sent when Save is pressed.
  if (isSetup()) {
    setupDraft.value = drafted(setupDraft.peek(), setupSaved.peek(), key, value);
    return true;
  }
  if (key === 'homeSide') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['homeSide'] });
  }
  if (key === 'theme') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['theme'] });
  }
  if (key === 'look') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['look'] });
  }
  if (key === 'backdropSlot') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['backdropSlot'] });
  }
  if (key === 'backdropScene') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['backdropScene'] });
  }
  if (key === 'screensaverMode') {
    return send({
      t: 'pref',
      id: nextId(),
      key,
      value: value as PanelPrefs['screensaverMode'],
    });
  }
  if (key === 'watchDim') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['watchDim'] });
  }
  if (key === 'visiblePages') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['visiblePages'] });
  }
  if (key === 'lastPage') {
    return send({ t: 'pref', id: nextId(), key, value: value as PanelPrefs['lastPage'] });
  }
  if (key === 'lastRoom' || key === 'lastControlPage' || key === 'lastDevice' || key === 'plexRoom') {
    return send({ t: 'pref', id: nextId(), key, value: value as string | null });
  }
  if (key === 'plexSound') {
    return send({ t: 'pref', id: nextId(), key, value: value as string | null });
  }
  if (key === 'shownDevices') {
    return send({ t: 'pref', id: nextId(), key, value: value as string[] | null });
  }
  if (key === 'plexLibraries') {
    return send({ t: 'pref', id: nextId(), key, value: value as string[] | null });
  }
  if (key === 'roomMode' || key === 'roomSpeaker') {
    return send({ t: 'pref', id: nextId(), key, value: value as string | null });
  }
  if (key === 'roomScenes') {
    return send({ t: 'pref', id: nextId(), key, value: value as string[] | null });
  }
  return send({ t: 'pref', id: nextId(), key, value: value as boolean });
}

/* ── Setting a panel up from elsewhere ───────────────────────────────────
   See state/setup.ts for what a draft is and why there is one. */

/**
 * The backend's word on this panel's settings.
 *
 * On a panel that is the whole of it. In a browser setting the panel up,
 * the draft stays on top: the panel itself may write a setting while this
 * is open — where it was left, say — and that must not undo what has been
 * chosen here and not yet saved.
 */
function takePrefs(next: PanelPrefs): void {
  if (!isSetup()) {
    prefs.value = next;
    return;
  }
  const draft = unsaved(setupDraft.peek(), next);
  const wasSaving = setupSaving.peek();
  batch(() => {
    setupSaved.value = next;
    setupDraft.value = draft;
    prefs.value = { ...next, ...draft };
    if (wasSaving && Object.keys(draft).length === 0) {
      clearTimeout(saveTimer);
      setupSaving.value = false;
    }
  });
  if (wasSaving && Object.keys(draft).length === 0) {
    showToast(`Saved to ${panelLabel(getPanelId())}`);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Send the draft to the backend, which stores it and passes it to the panel.
 *
 * Nothing is taken out of the draft here. It empties when the backend's own
 * copy comes back saying the same thing (`takePrefs`), so "saved" on the
 * screen means stored, not sent; a setting the backend refuses stays in the
 * draft with its reason in a toast.
 */
export function saveSetup(): boolean {
  const entries = Object.entries(setupDraft.peek());
  if (entries.length === 0) return true;
  for (const [key, value] of entries) {
    // Each key under its own name, exactly as a panel would have sent it,
    // so each is checked by the same rules.
    if (!send({ t: 'pref', id: nextId(), key, value } as ClientMessage)) {
      showToast('Not connected — nothing was saved', 'error');
      return false;
    }
  }
  setupSaving.value = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!setupSaving.peek()) return;
    setupSaving.value = false;
    showToast('Not everything was saved — what is left is still here', 'error');
  }, 6_000);
  return true;
}

/** Throw the draft away and show what the panel has. */
export function discardSetup(): void {
  const saved = setupSaved.peek();
  batch(() => {
    setupDraft.value = {};
    if (saved) prefs.value = saved;
  });
}

let wantPanels = false;

/** Ask for the list of panels, and for it to be kept up to date. */
export function watchPanels(): void {
  wantPanels = true;
  send({ t: 'panels', id: nextId() });
}

/** What this device is, for the list of panels. */
function aboutThisDevice(): PanelAbout {
  const dev = deviceInfo();
  return {
    version: __APP_VERSION__,
    device: dev.isRoomNavigator ? 'navigator' : dev.isRoomOS ? 'roomos' : 'browser',
    model: dev.model,
    width: window.innerWidth,
    height: window.innerHeight,
  };
}

/**
 * Rearrange the player list.
 *
 * Applied optimistically so a tap responds at once; the backend's broadcast
 * then confirms it. Sends the whole layout rather than a move, so retries and
 * races settle on one coherent arrangement instead of a merge nobody asked
 * for.
 */
export function setPlayerLayout(layout: PlayerLayout): boolean {
  prefs.value = { ...prefs.value, players: layout };
  return send({ t: 'layout', id: nextId(), layout });
}

/**
 * Save one page's free-placed layout, with the keys added to it in the
 * editor, or `null` to put the page back to its built-in arrangement — which
 * takes the added keys away with it.
 *
 * Optimistic like the player layout, so Save lands on screen at once; the
 * backend's prefs broadcast then confirms it on this panel and every other
 * panel with the same id — which is how a layout made in desktop Chrome
 * reaches the Navigator on the wall.
 */
export function setPageLayout(key: string, layout: PageLayout | null, buttons?: PageButton[]): boolean {
  const pageLayouts = { ...prefs.value.pageLayouts };
  const pageButtons = { ...prefs.value.pageButtons };
  if (layout) {
    pageLayouts[key] = layout;
    // Undefined leaves the page's added keys alone, as the backend does.
    if (buttons?.length) pageButtons[key] = buttons;
    else if (buttons) delete pageButtons[key];
  } else {
    // Back to the built-in arrangement, which has nowhere to put them.
    delete pageLayouts[key];
    delete pageButtons[key];
  }
  prefs.value = { ...prefs.value, pageLayouts, pageButtons };
  return send({ t: 'page-layout', id: nextId(), key, layout, ...(buttons ? { buttons } : {}) });
}

/**
 * Ask the backend for something to look at.
 *
 * The only call in this file the caller waits on. Rejects rather than
 * resolving empty, because "your library is empty" and "we could not reach
 * Sonos" must not look the same on a wall panel — the first is
 * information, the second is something to go and fix.
 */
export function browse(req: BrowseRequest): Promise<BrowseResult> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'browse', id, req })) {
      reject(new Error('Not connected'));
      return;
    }
    const timer = setTimeout(() => {
      if (browseWaiters.delete(id)) reject(new Error('Sonos did not respond'));
    }, 30_000);
    browseWaiters.set(id, { resolve, reject, timer });
  });
}

/**
 * Browse Plex, send something from it to a player, or ask a player to do
 * something to what it is playing.
 *
 * Anything that may have to open Plex on an Apple TV first — a `play`, a
 * `move` to another room, the next episode — waits for the app to come up,
 * so those are allowed longer than a browse before giving up. So is the
 * players check, which knocks on every Apple TV in turn.
 */
export function plex(req: PlexRequest): Promise<PlexResult> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'plex', id, req })) {
      reject(new Error('Not connected'));
      return;
    }
    const timer = setTimeout(() => {
      if (plexWaiters.delete(id)) reject(new Error('Plex did not respond'));
    }, plexSlow(req) ? 75_000 : 30_000);
    plexWaiters.set(id, { resolve, reject, timer });
  });
}

/**
 * Ask Seerr: find what is not in the library, request it, or — from Settings
 * — connect a Seerr in the first place.
 *
 * Allowed longer than a browse of the library. Seerr looks titles up on the
 * internet, a request is two questions, and connecting one tries the places
 * a Seerr usually is, one after another.
 */
export function seerr(req: SeerrRequest): Promise<SeerrResult> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'seerr', id, req })) {
      reject(new Error('Not connected'));
      return;
    }
    const timer = setTimeout(() => {
      if (seerrWaiters.delete(id)) reject(new Error('Seerr did not respond'));
    }, 45_000);
    seerrWaiters.set(id, { resolve, reject, timer });
  });
}

function plexSlow(req: PlexRequest): boolean {
  return (
    req.kind === 'play' ||
    req.kind === 'move' ||
    req.kind === 'check' ||
    // A subtitle search goes out to a provider on the internet, and fetching
    // one waits for the server to bring it back.
    req.kind === 'subtitles' ||
    req.kind === 'subtitle' ||
    (req.kind === 'control' && req.op === 'up_next')
  );
}

/**
 * A key on the Plex remote. Nothing comes back but a failure, which is said
 * once as a toast: the state that follows arrives on its own, pushed like
 * every other change to what a player is doing.
 */
export function plexControl(target: string, op: PlexControlOp, value?: number | string): void {
  plex({ kind: 'control', target, op, ...(value === undefined ? {} : { value }) }).catch((err: unknown) => {
    showToast(err instanceof Error ? err.message : 'Plex did not respond', 'error');
  });
}

/**
 * Connect or disconnect a music service.
 *
 * Long-lived by nature — `poll` is answered only once the person has confirmed
 * on their phone — but each call is its own short request. Holding one open
 * would mean a dropped socket lost the whole flow instead of one tap.
 */
export function link(sid: number, op: 'begin' | 'poll' | 'forget'): Promise<ServiceLink> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    if (!send({ t: 'link', id, sid, op })) {
      reject(new Error('Not connected'));
      return;
    }
    const timer = setTimeout(() => {
      if (linkWaiters.delete(id)) reject(new Error('The service did not respond'));
    }, 30_000);
    linkWaiters.set(id, { resolve, reject, timer });
  });
}

export function askAssist(req: {
  text: string;
  conversationId?: string | null;
  language?: string;
  agentId?: string;
}): Promise<AssistResult> {
  return new Promise((resolve, reject) => {
    const text = req.text.trim();
    if (!text) {
      reject(new Error('Nothing to send'));
      return;
    }

    const id = nextId();
    if (
      !send({
        t: 'assist',
        id,
        text,
        panelCommands: true,
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
        ...(req.language ? { language: req.language } : {}),
        ...(req.agentId ? { agentId: req.agentId } : {}),
      })
    ) {
      reject(new Error('Not connected'));
      return;
    }
    const timer = setTimeout(() => {
      if (assistWaiters.delete(id)) reject(new Error('Assist did not respond'));
    }, 30_000);
    assistWaiters.set(id, { resolve, reject, timer });
  });
}

export async function askAssistAudio(audio: ArrayBuffer, req: {
  conversationId?: string | null;
} = {}): Promise<AssistResult> {
  const query = new URLSearchParams();
  query.set('panelCommands', '1');
  if (req.conversationId) query.set('conversationId', req.conversationId);
  const res = await fetch(`/api/assist/audio${query.toString() ? `?${query}` : ''}`, {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'content-type': 'application/octet-stream',
    },
    body: audio,
  });
  const body = (await res.json().catch(() => null)) as { error?: unknown } | AssistResult | null;
  if (!res.ok) {
    const message =
      body && 'error' in body && typeof body.error === 'string'
        ? body.error
        : 'Assist did not respond';
    throw new Error(message);
  }
  return body as AssistResult;
}

export type AssistWakeAudioResponse =
  | { matched: false; text: string }
  | { matched: true; text: string; command: string; result: AssistResult };

/**
 * How long a wake clip may take to be answered. Transcribing a few seconds of
 * speech takes a second or two; this is for the request that never settles.
 */
const WAKE_AUDIO_TIMEOUT_MS = 30_000;

export async function askAssistWakeAudio(
  audio: ArrayBuffer,
  timeoutMs = WAKE_AUDIO_TIMEOUT_MS,
): Promise<AssistWakeAudioResponse> {
  // The always-listening loop sends one clip at a time and drops audio while
  // one is out. A request that never settles (a backend wedged mid-transcribe,
  // a half-open connection) would leave it waiting forever: the wake word
  // silently stops working on a panel nobody can reload.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch('/api/assist/wake-audio?panelCommands=1', {
      method: 'POST',
      headers: {
        ...authHeaders(),
        'content-type': 'application/octet-stream',
      },
      body: audio,
      signal: abort.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { error?: unknown }
      | AssistWakeAudioResponse
      | null;
    if (!res.ok || !body || abort.signal.aborted) {
      const message =
        body && 'error' in body && typeof body.error === 'string'
          ? body.error
          : 'Assist did not respond';
      throw new Error(message);
    }
    return body as AssistWakeAudioResponse;
  } catch (err) {
    // An abort surfaces as "The user aborted a request", which no user did.
    throw abort.signal.aborted ? new Error('Assist did not respond') : err;
  } finally {
    clearTimeout(timer);
  }
}

/** Request the next batch of slideshow photos. Resolves empty on timeout. */
export function requestPhotos(count: number): Promise<PhotoRef[]> {
  return new Promise((resolve) => {
    const id = nextId();
    if (!send({ t: 'photos', id, count })) {
      resolve([]);
      return;
    }
    photoWaiters.set(id, resolve);
    setTimeout(() => {
      if (photoWaiters.delete(id)) resolve([]);
    }, 10_000);
  });
}
