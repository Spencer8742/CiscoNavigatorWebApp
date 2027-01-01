import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { ServerResponse } from 'node:http';
import { logger } from '~/lib/log.ts';
import { Backoff } from '@shared/backoff.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import type { AppleTvApp, AppleTvCommand, AppleTvState, AppleTvSwipe, AppleTvTouch } from '@shared/protocol.ts';

const log = logger('apple-tv');

/**
 * The bridge bounds every pyatv call itself and buys one reconnect and one
 * retry when a session turns out to be dead, so the worst case for a device
 * command is a little under half a minute. These ceilings sit above that
 * budget on purpose: they are a backstop for a bridge that has stopped
 * answering at all, not the thing that decides how long a button press waits.
 * Set them below it and the panel reports "did not respond" for a command the
 * bridge is about to answer properly, with a reason worth reading.
 */
const DEVICE_TIMEOUT = 40_000;
const SETUP_TIMEOUT = 20_000;

/**
 * Restarting a bridge that died.
 *
 * It used to be a flat three seconds, for ever. A bridge that dies on start
 * — pyatv missing from the image, a Python that cannot import it, a storage
 * file it cannot read — then started, printed the same traceback and died
 * again every three seconds for as long as the container ran, burying
 * everything else in the log. Backing off turns that into a handful of tries
 * and then one every few minutes, which still picks up a fix without anyone
 * restarting the container.
 */
const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 5 * 60_000;
/**
 * A bridge that stayed up this long was healthy: its next exit is news, not
 * the latest in a crash loop, so it starts the backoff from the beginning.
 */
const STABLE_MS = 60_000;

interface BridgeReply {
  t: 'response';
  id: number;
  ok: boolean;
  error?: string;
  found?: unknown;
  apps?: unknown;
  /** On a link that failed: it was sent, and whether it opened is not known. */
  unsure?: boolean;
}

/**
 * What a link, a position and a skip may be. bridge.py holds each to the same
 * limits (is_link, POSITION_MOST, SKIP_MOST): checked here so that nothing
 * malformed is written to the bridge at all, and there because the bridge is
 * the last thing between a request and the Apple TV.
 *
 * A link is a scheme, `://` and the rest, with nothing in it that is a space
 * or a control character: it is handed to tvOS exactly as it stands.
 */
const LINK = /^[a-z][a-z0-9+.-]*:\/\//;
const LINK_MAX = 1024;
/** Two days, in seconds: past the end of anything that plays. */
const POSITION_MAX = 172_800;
/** An hour, either way. */
const SKIP_MAX = 3600;

function isLink(url: unknown): url is string {
  if (typeof url !== 'string' || url.length < 1 || url.length > LINK_MAX || !LINK.test(url)) return false;
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** An Apple TV a search found, as the bridge reports it. */
export interface DiscoveredAppleTv {
  address: string;
  name: string;
  model: string | null;
}

/**
 * A search of the network: the bridge listens for a few seconds
 * (DISCOVER_TIMEOUT in bridge.py), so this allows that and a margin.
 */
const DISCOVER_REPLY_TIMEOUT = 15_000;
interface BridgeState { t: 'state'; state: AppleTvState }
interface BridgeArtwork { t: 'artwork'; device: string; version: string | null; mimetype: string | null; data: string | null }
interface CachedArtwork { version: string; mimetype: string; bytes: Buffer }

export function swipeBridgeRequest(device: string, gesture: AppleTvSwipe): Record<string, unknown> {
  return {
    t: 'swipe',
    device,
    startX: gesture.startX,
    startY: gesture.startY,
    endX: gesture.endX,
    endY: gesture.endY,
    durationMs: gesture.durationMs,
  };
}

/**
 * One step of a touch, as the bridge is asked for it — or null for one that
 * is not a step of a touch. What a panel sends is checked here, field by
 * field, and nothing else of its message goes any further.
 */
export function touchBridgeRequest(device: string, touch: AppleTvTouch): Record<string, unknown> | null {
  const { phase, x, y, at } = touch;
  if (phase !== 'start' && phase !== 'move' && phase !== 'end') return null;
  if (![x, y].every((value) => Number.isInteger(value) && value >= 0 && value <= 1000)) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return null;
  return { t: 'touch', device, phase, x, y, at };
}

export class AppleTvBridge {
  readonly #storageFile: string;
  readonly #onState: (states: AppleTvState[]) => void;
  #process: ChildProcessWithoutNullStreams | null = null;
  #devices: AppleTvConfig[] = [];
  #states = new Map<string, AppleTvState>();
  #artworks = new Map<string, CachedArtwork>();
  #pending = new Map<number, {
    resolve: (error: string | null, reply?: BridgeReply) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  #sequence = 0;
  #restart: ReturnType<typeof setTimeout> | undefined;
  readonly #backoff = new Backoff({ baseMs: RESTART_BASE_MS, maxMs: RESTART_MAX_MS });
  /** When the running bridge was spawned; see STABLE_MS. */
  #startedAt = 0;
  #stopping = false;
  /** Searches in flight — see discover(). */
  #searching = 0;

  constructor(storageFile: string, onState: (states: AppleTvState[]) => void) {
    this.#storageFile = storageFile;
    this.#onState = onState;
  }

  get snapshot(): AppleTvState[] {
    return this.#devices.map((device) => this.#states.get(device.id) ?? {
      id: device.id, name: device.name, reachable: false, paired: false, pairing: 'idle',
      pairingTarget: null, power: 'unknown', playback: 'idle', mediaType: 'unknown', title: null, artist: null,
      album: null, app: null, artwork: null, elapsed: null, duration: null, elapsedAt: null,
      error: this.#process ? null : 'Apple TV bridge is starting',
    });
  }

  configure(devices: AppleTvConfig[]): void {
    this.#devices = devices;
    const ids = new Set(devices.map((d) => d.id));
    for (const id of this.#states.keys()) if (!ids.has(id)) this.#states.delete(id);
    this.#onState(this.snapshot);
    if (devices.length === 0) {
      this.#stopProcess();
      return;
    }
    this.#ensureProcess();
    void this.#request({ t: 'configure', devices }, SETUP_TIMEOUT);
  }

  command(device: string, op: AppleTvCommand): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    return this.#request({ t: 'command', device, op }, DEVICE_TIMEOUT);
  }

  swipe(device: string, gesture: AppleTvSwipe): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    const coordinates = [gesture.startX, gesture.startY, gesture.endX, gesture.endY];
    if (!coordinates.every((value) => Number.isInteger(value) && value >= 0 && value <= 1000)) {
      return Promise.resolve('Apple TV swipe coordinates are invalid');
    }
    if (!Number.isInteger(gesture.durationMs) || gesture.durationMs < 100 || gesture.durationMs > 2000) {
      return Promise.resolve('Apple TV swipe duration is invalid');
    }
    return this.#request(swipeBridgeRequest(device, gesture), DEVICE_TIMEOUT);
  }

  /**
   * One step of a live touch.
   *
   * Only the start waits for an answer: it is the one step that can usefully
   * be refused, with "it is not connected". The rest are written and
   * forgotten — sixty a second, each out of date before a reply could arrive
   * — and the bridge sends none of a touch whose start it turned down.
   */
  touch(device: string, touch: AppleTvTouch): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    const request = touchBridgeRequest(device, touch);
    if (!request) return Promise.resolve('Apple TV touch is invalid');
    if (touch.phase === 'start') return this.#request(request, DEVICE_TIMEOUT);
    // No id: the bridge answers only what carries one.
    this.#process?.stdin.write(`${JSON.stringify(request)}\n`);
    return Promise.resolve(null);
  }

  launchApp(device: string, bundleId: string): Promise<string | null> {
    const configured = this.#devices.find((item) => item.id === device);
    const shortcut = configured?.shortcuts.find((item) => item.bundleId === bundleId);
    if (!shortcut) return Promise.resolve('That Apple TV app is not configured as a shortcut');
    return this.#request({
      t: 'launch-app',
      device,
      app: shortcut.bundleId,
      name: shortcut.name,
    }, DEVICE_TIMEOUT);
  }

  /**
   * Open an app the BACKEND chose, not the panel.
   *
   * `launchApp` above only opens what dashboard.yaml lists as a shortcut,
   * because its bundle id arrives from a panel. This one is for features that
   * need a particular app — Plex, to play something in it — and is never
   * reachable with an id a panel supplied.
   */
  openApp(device: string, bundleId: string): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    return this.#request({ t: 'launch-app', device, app: bundleId, name: bundleId }, DEVICE_TIMEOUT);
  }

  /**
   * Open a link in an app, by handing the link to the Apple TV.
   *
   * Backend-only, like openApp: never reachable with a link a panel supplied.
   * `app` is the app the link is for, which has to be installed there — tvOS
   * is not asked to open a link nothing will take.
   *
   * `error` null = the Apple TV acknowledged it. `unsure` = it was sent and
   * not acknowledged (`error` holds the sentence): tvOS 26 and 27 leave some
   * commands unanswered, so a link that got no answer may be on the screen
   * all the same. The bridge never sends one twice to find out, and a caller
   * must not either.
   */
  async openUrl(device: string, url: string, app: AppleTvApp): Promise<{ error: string | null; unsure: boolean }> {
    const configured = this.#devices.find((item) => item.id === device);
    if (!configured) return { error: 'Apple TV is not configured', unsure: false };
    if (!isLink(url)) return { error: 'That link is invalid', unsure: false };
    const answer = await this.#ask({ t: 'launch-url', device, url, app: app.id, name: app.name }, DEVICE_TIMEOUT);
    if (answer.error === null) return { error: null, unsure: false };
    // The bridge says which of its failures came after the link had gone.
    if (answer.reply) return { error: answer.error, unsure: answer.reply.unsure === true };
    // No bridge to ask: the link went nowhere.
    if (answer.unsent) return { error: answer.error, unsure: false };
    // Asked, and never answered: the bridge took longer than DEVICE_TIMEOUT,
    // or stopped with the request in hand. Where the link had got to by then
    // is anybody's guess, so this is the bridge's own sentence for that.
    log.warn(`A link for ${configured.name} was sent to the bridge and never answered: ${answer.error}`);
    return {
      error: `${configured.name} did not confirm the link. It may still have opened: look at the television.`,
      unsure: true,
    };
  }

  /**
   * Go to a second of what is playing. Null = the Apple TV took it, which is
   * not the app having moved: an app that does not seek ignores this without
   * a word, and only the position it then reports says which happened.
   */
  seek(device: string, seconds: number): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > POSITION_MAX) {
      return Promise.resolve('Apple TV position is invalid');
    }
    return this.#request({ t: 'set-position', device, position: seconds }, DEVICE_TIMEOUT);
  }

  /**
   * Go on by so many whole seconds, or back by that many when negative. How
   * far it really goes is the app's to decide: one with a skip length of its
   * own may use that whatever is asked.
   */
  skipBy(device: string, seconds: number): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    const distance = typeof seconds === 'number' ? Math.abs(seconds) : Number.NaN;
    if (!Number.isFinite(distance) || distance < 1 || distance > SKIP_MAX) {
      return Promise.resolve('Apple TV skip is invalid');
    }
    return this.#request({ t: 'skip', device, seconds }, DEVICE_TIMEOUT);
  }

  /** The apps installed there, or a sentence saying why they could not be listed. */
  async apps(device: string): Promise<AppleTvApp[] | string> {
    if (!this.#devices.some((item) => item.id === device)) return 'Apple TV is not configured';
    const answer = await this.#ask({ t: 'apps', device }, DEVICE_TIMEOUT);
    if (answer.error !== null) return answer.error;
    // An answer with no list in it is not an Apple TV with no apps on it.
    if (!Array.isArray(answer.reply?.apps)) return 'The Apple TV bridge did not list the apps';
    const apps: AppleTvApp[] = [];
    for (const item of answer.reply.apps) {
      if (!item || typeof item !== 'object') continue;
      const { id, name } = item as Record<string, unknown>;
      if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) continue;
      apps.push({ id, name });
    }
    return apps;
  }

  pair(device: string, op: 'begin' | 'pin' | 'cancel', pin?: string): Promise<string | null> {
    if (!this.#devices.some((item) => item.id === device)) return Promise.resolve('Apple TV is not configured');
    return this.#request({ t: `pair-${op}`, device, ...(pin ? { pin } : {}) }, SETUP_TIMEOUT);
  }

  /**
   * Look for Apple TVs: on the backend's network, or at one address.
   *
   * For Settings, which adds an Apple TV by choosing one of these. The bridge
   * is started for the search when no Apple TV is configured yet — the first
   * one has to be findable too — and stopped again afterwards if there is
   * still nothing for it to do.
   */
  async discover(host?: string): Promise<{ found: DiscoveredAppleTv[]; error: string | null }> {
    this.#searching += 1;
    const reply = await this.#ask({ t: 'discover', ...(host ? { host } : {}) }, DISCOVER_REPLY_TIMEOUT);
    this.#searching -= 1;
    // Not while another search is still out: stopping the bridge under it
    // would fail that one for no reason of its own.
    if (this.#searching === 0 && this.#devices.length === 0) this.#stopProcess();
    if (reply.error !== null) return { found: [], error: reply.error };
    const list = Array.isArray(reply.reply?.found) ? reply.reply.found : [];
    const found: DiscoveredAppleTv[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const { address, name, model } = item as Record<string, unknown>;
      if (typeof address !== 'string' || !address) continue;
      found.push({
        address,
        name: typeof name === 'string' && name ? name : 'Apple TV',
        model: typeof model === 'string' && model ? model : null,
      });
    }
    return { found, error: null };
  }

  serveArtwork(res: ServerResponse, device: string | null): void {
    const artwork = device ? this.#artworks.get(device) : undefined;
    if (!artwork || !this.#devices.some((item) => item.id === device)) {
      res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('Artwork unavailable');
      return;
    }
    res.writeHead(200, {
      'content-type': artwork.mimetype,
      'content-length': String(artwork.bytes.length),
      'cache-control': 'private, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
    });
    res.end(artwork.bytes);
  }

  stop(): void {
    this.#stopping = true;
    clearTimeout(this.#restart);
    this.#stopProcess();
  }

  #ensureProcess(): void {
    // Not while a restart is pending: that timer is the backoff, and a button
    // press spawning a fresh bridge behind its back would defeat it.
    if (this.#process || this.#stopping || this.#restart) return;
    const script = fileURLToPath(new URL('./apple-tv-bridge.py', import.meta.url));
    const child = spawn(process.env['PYTHON'] || 'python3', [script, this.#storageFile], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#process = child;
    this.#startedAt = Date.now();

    // A bridge that is in a crash loop has already had its traceback logged
    // once, in full, at warn. The repeats go to debug, and the exit line
    // below carries the last thing it said — usually the exception — so the
    // log still names the problem on every attempt without the whole stack.
    // Only while the restart is young, though: one that comes up and stays
    // up is a working bridge again, and what it reports is worth reading.
    const startedAt = this.#startedAt;
    const restarted = this.#backoff.attempt > 0;
    let lastLine = '';
    child.stderr.setEncoding('utf8');
    createInterface({ input: child.stderr }).on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      lastLine = text;
      if (restarted && Date.now() - startedAt < STABLE_MS) log.debug(text);
      else log.warn(text);
    });
    createInterface({ input: child.stdout }).on('line', (line) => this.#handleLine(line));

    const lost = (why: string): void => this.#lost(child, why, lastLine);
    // Writing a request to a bridge that has just died fails with EPIPE, and
    // that arrives as an 'error' on stdin, not on the child. Without a
    // listener it is an unhandled 'error' event — only the process-wide
    // handler stood between it and the whole server.
    child.stdin.on('error', (error) => lost(`stopped reading requests (${error.message})`));
    // A python3 that is not there (ENOENT) emits 'error' and 'close' but
    // never 'exit', so any of the three has to count as the end of it.
    child.on('error', (error) => lost(`failed: ${error.message}`));
    child.on('exit', (code, signal) => lost(`exited (${code ?? signal ?? 'unknown'})`));
    child.on('close', (code, signal) => lost(`closed (${code ?? signal ?? 'unknown'})`));
  }

  /**
   * The bridge is gone, or no use any more. Idempotent: the same child can
   * report its end three ways, and only the first counts. A child that was
   * stopped on purpose is no longer `#process`, so it is ignored here too.
   */
  #lost(child: ChildProcessWithoutNullStreams, why: string, lastLine: string): void {
    if (this.#process !== child) return;
    this.#process = null;
    // Still running but unusable (its stdin broke): make sure it goes.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    this.#failPending('Apple TV bridge stopped');
    if (this.#stopping || this.#devices.length === 0) return;

    const uptime = Date.now() - this.#startedAt;
    if (uptime >= STABLE_MS) this.#backoff.reset();
    const delay = this.#backoff.next();
    log.warn(
      `Apple TV bridge ${why} after ${(uptime / 1000).toFixed(1)}s` +
        `${lastLine ? `: ${lastLine}` : ''}; restarting in ${(delay / 1000).toFixed(1)}s`,
    );
    this.#restart = setTimeout(() => {
      this.#restart = undefined;
      if (this.#stopping || this.#devices.length === 0) return;
      this.#ensureProcess();
      void this.#request({ t: 'configure', devices: this.#devices }, SETUP_TIMEOUT);
    }, delay);
    // A restart pending is no reason to keep the process alive on shutdown.
    this.#restart.unref();
  }

  #failPending(reason: string): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(reason);
    }
    this.#pending.clear();
  }

  #stopProcess(): void {
    const child = this.#process;
    this.#process = null;
    clearTimeout(this.#restart);
    this.#restart = undefined;
    this.#failPending('Apple TV bridge stopped');
    child?.kill('SIGTERM');
  }

  #handleLine(line: string): void {
    let message: BridgeReply | BridgeState | BridgeArtwork;
    try { message = JSON.parse(line) as BridgeReply | BridgeState | BridgeArtwork; }
    catch { log.warn('Ignored invalid Apple TV bridge response'); return; }
    if (message.t === 'artwork') {
      if (!message.data || !message.version || !message.mimetype || !/^image\/(jpeg|png|webp)$/.test(message.mimetype)) {
        this.#artworks.delete(message.device);
      } else {
        const bytes = Buffer.from(message.data, 'base64');
        if (bytes.length <= 4 * 1024 * 1024) {
          this.#artworks.set(message.device, { version: message.version, mimetype: message.mimetype, bytes });
        }
      }
      const state = this.#states.get(message.device);
      if (state) {
        this.#states.set(message.device, { ...state, artwork: this.#artworkPath(message.device) });
        this.#onState(this.snapshot);
      }
      return;
    }
    if (message.t === 'state') {
      this.#states.set(message.state.id, {
        ...message.state,
        artwork: this.#artworkPath(message.state.id),
      });
      this.#onState(this.snapshot);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(message.id);
    pending.resolve(message.ok ? null : (message.error || 'Apple TV command failed'), message);
  }

  #artworkPath(device: string): string | null {
    const artwork = this.#artworks.get(device);
    return artwork
      ? `/api/apple-tv-artwork?id=${encodeURIComponent(device)}&v=${encodeURIComponent(artwork.version)}`
      : null;
  }

  #request(payload: Record<string, unknown>, timeout = DEVICE_TIMEOUT): Promise<string | null> {
    return this.#ask(payload, timeout).then((answer) => answer.error);
  }

  /**
   * A request, with the bridge's whole reply for the few that carry more than
   * ok. `unsent` is a request that was never written to a bridge — which for
   * most is one more way to have failed, and for a link is the difference
   * between "it did not open" and "nobody knows". See openUrl().
   */
  #ask(
    payload: Record<string, unknown>,
    timeout: number,
  ): Promise<{ error: string | null; reply?: BridgeReply; unsent?: true }> {
    this.#ensureProcess();
    const child = this.#process;
    // Fail at once while the bridge is down. Queueing for a bridge that is
    // not there only turns "it is restarting" into forty seconds of nothing
    // followed by "did not respond".
    if (!child) {
      return Promise.resolve({
        error: this.#restart
          ? 'The Apple TV bridge stopped and is restarting. Try again in a moment.'
          : 'Apple TV bridge is unavailable',
        unsent: true,
      });
    }
    const id = ++this.#sequence;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve({ error: 'Apple TV did not respond' });
      }, timeout);
      this.#pending.set(id, {
        resolve: (error, reply) => resolve(reply ? { error, reply } : { error }),
        timer,
      });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });
  }
}
