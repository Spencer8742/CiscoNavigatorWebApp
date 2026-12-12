import { isIP } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { WebSocket } from 'ws';
import { logger } from '~/lib/log.ts';
import { PinFileError, PinStore } from '~/lib/pins.ts';
import { splitHost } from '~/cast/keeper.ts';
import { Backoff } from '@shared/backoff.ts';
import type { RoomosState } from '@shared/protocol.ts';

const log = logger('roomos');

/** A device on the LAN answers in milliseconds, or it is not going to. */
const REQUEST_TIMEOUT_MS = 8000;
const CONNECT_TIMEOUT_MS = 8000;
/**
 * How long to let a burst of feedback settle before re-reading.
 *
 * Starting a presentation produces half a dozen events in a few tens of
 * milliseconds — the instance appears, its source is set, the mode changes.
 * Reading once after they stop costs one round trip instead of six.
 */
const SETTLE_MS = 120;
/**
 * How often the connection is asked something, to prove it is still there.
 *
 * It is held for weeks. A device that reboots or drops off the network
 * without closing it leaves it half-open: nothing arrives, nothing fails, the
 * key goes on claiming the last input it saw and "reachable" stays true. An
 * answer to a cheap read every half minute is what tells the two apart.
 */
const LIVENESS_MS = 30_000;
/**
 * Unanswered requests in a row — the liveness read or anything else — before
 * the connection is dropped and made again.
 */
const LIVENESS_MISSES = 2;
/** Read for liveness. Any reply proves the link, even an error. */
const LIVENESS = ['Status', 'SystemUnit', 'Uptime'];

/** The two subtrees whose changes decide what the key shows. */
const PRESENTATION = ['Status', 'Conference', 'Presentation'];
const VIDEO_INPUT = ['Status', 'Video', 'Input'];
/** Volume and mute, for a volume control's live state. */
const AUDIO_VOLUME = ['Status', 'Audio', 'Volume'];
const AUDIO_MUTE = ['Status', 'Audio', 'VolumeMute'];

export interface RoomosOptions {
  id: string;
  /** Bare address, optionally with `:port`. */
  host: string;
  username: string;
  password: string;
  /**
   * Where each device's certificate fingerprint is pinned, by device id:
   * roomos-certs.json beside dashboard.yaml. See `#secureConnect`.
   */
  pinFile: string;
  /** See LIVENESS_MS. Tests shorten it. */
  livenessMs?: number;
}

interface Rpc {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

type Pending = (reply: Rpc) => void;

/**
 * One Cisco RoomOS device, over the xAPI's own WebSocket (JSON-RPC 2.0).
 *
 * This replaces a Companion key for the one thing Companion cannot do: say
 * what the device is showing. A Companion press is fire-and-forget, so a key
 * that flipped a Desk Pro between HDMI and USB-C knew nothing about the
 * laptop that was plugged in afterwards, or the source somebody chose on the
 * device's own screen, and the key's idea of "current" drifted.
 *
 * Here the device tells us. `xFeedback/Subscribe` on the presentation status
 * delivers an event for every change, whoever made it, and each one is
 * answered by re-reading what matters (presentation, inputs, volume) rather than by merging
 * the event into a local copy. RoomOS signals a removed instance with a
 * `ghost` entry, and a merge that mishandles one is a key stuck on an input
 * that stopped presenting ten minutes ago; a re-read cannot get that wrong.
 *
 * Unlike a television, a RoomOS device keeps its network up in standby, so
 * the connection is held permanently and re-established with backoff.
 *
 * **The certificate is pinned on first use**, the same trust the SSH runner
 * gives a host key. A RoomOS device serves a self-signed certificate for a
 * name nobody configured, so there is nothing to verify it against — but
 * this connection carries an admin password, so it should at least go to the
 * same device every time. The first connection that logs in records the
 * certificate's SHA-256 fingerprint in `pinFile` under the device's id;
 * every later one must present the same certificate, checked before the
 * password is sent, or is refused. A device that was reset or given a new
 * certificate is fixed by deleting its line from that file.
 */
export class RoomosClient {
  readonly #opts: RoomosOptions;
  readonly #backoff = new Backoff({ baseMs: 1000, maxMs: 60_000 });
  readonly #pins: PinStore;
  #socket: WebSocket | undefined;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #stopped = true;
  /** Bumped by start and stop, so a connect that outlives either lets go. */
  #generation = 0;
  /** Requests unanswered in a row on the current socket; see LIVENESS_MISSES. */
  #misses = 0;
  #liveness: ReturnType<typeof setInterval> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #settle: ReturnType<typeof setTimeout> | undefined;
  #onChange: (() => void) | undefined;
  /** The last failure, logged once rather than on every retry. */
  #lastProblem = '';

  #reachable = false;
  #connector: number | null = null;
  /** The live instance's sending mode, kept so switching input keeps it. */
  #sendingMode: string | undefined;
  #instance: number | undefined;
  #connectors: RoomosState['connectors'] = [];
  #volume: number | null = null;
  #muted: boolean | null = null;

  constructor(opts: RoomosOptions) {
    this.#opts = opts;
    this.#pins = new PinStore(opts.pinFile);
  }

  get host(): string {
    return this.#opts.host;
  }

  /** True when this client would connect the same way as one built from `opts`. */
  matches(opts: RoomosOptions): boolean {
    const o = this.#opts;
    return (
      o.host === opts.host &&
      o.username === opts.username &&
      o.password === opts.password &&
      o.pinFile === opts.pinFile &&
      o.livenessMs === opts.livenessMs
    );
  }

  /** One listener; the runner owns it. */
  onChange(fn: () => void): void {
    this.#onChange = fn;
  }

  get state(): RoomosState {
    return {
      id: this.#opts.id,
      reachable: this.#reachable,
      connector: this.#reachable ? this.#connector : null,
      connectors: this.#connectors,
      volume: this.#reachable ? this.#volume : null,
      muted: this.#reachable ? this.#muted : null,
    };
  }

  /** The connector being presented, or null. */
  get connector(): number | null {
    return this.#reachable ? this.#connector : null;
  }

  /** Every input connector the device reports, cameras excluded. */
  get inputConnectors(): RoomosState['connectors'] {
    return this.#connectors;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#generation += 1;
    void this.#open();
  }

  stop(): void {
    this.#stopped = true;
    this.#generation += 1;
    clearTimeout(this.#retry);
    clearTimeout(this.#settle);
    clearInterval(this.#liveness);
    this.#socket?.close();
    this.#socket = undefined;
  }

  /* ── Commands ──────────────────────────────────────────────────────────*/

  /**
   * Present one connector.
   *
   * When something is already being presented, the new source REPLACES that
   * instance and keeps its sending mode. Without the instance, a device that
   * supports several local presentations would add a second one beside the
   * first; without the mode, switching from HDMI to USB-C in a call would
   * quietly stop sending it to the far end.
   *
   * With nothing presented it starts LocalOnly: a key on a wall panel should
   * never be the thing that shares a screen into a call nobody meant to
   * share it into.
   */
  async present(connector: number): Promise<string | null> {
    const params: Record<string, unknown> = {
      ConnectorId: connector,
      SendingMode: this.#connector !== null && this.#sendingMode ? this.#sendingMode : 'LocalOnly',
    };
    if (this.#connector !== null && this.#instance !== undefined) {
      params['Instance'] = this.#instance;
    }

    const failure = await this.#command('Presentation/Start', params);
    if (failure && 'Instance' in params) {
      // Older software has no `Instance` parameter, and refuses the whole
      // command rather than ignoring it. On those a plain start replaces.
      delete params['Instance'];
      return this.#command('Presentation/Start', params);
    }
    return failure;
  }

  async stopPresenting(): Promise<string | null> {
    return this.#command('Presentation/Stop', {});
  }

  /**
   * Any xCommand, as written in dashboard.yaml: `['Standby', 'Deactivate']`.
   *
   * Refused while the connection is down rather than queued. These are
   * transport commands — volume, standby — and one delivered a minute late,
   * when the connection comes back, is worse than one that never arrives.
   */
  async xcommand(words: string[], params: Record<string, unknown>): Promise<string | null> {
    return this.#command(words.join('/'), params);
  }

  async #command(path: string, params: Record<string, unknown>): Promise<string | null> {
    try {
      const reply = await this.#request(`xCommand/${path}`, params);
      if (reply.error) {
        const message = reply.error.message ?? `error ${reply.error.code ?? '?'}`;
        log.warn(`${this.#opts.id}: ${path} refused: ${message}`);
        return message;
      }
      // Read now rather than waiting for the feedback to arrive: the panel's
      // label should move with the press, not a moment after it.
      this.#scheduleRefresh(0);
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`${this.#opts.id}: ${path} failed: ${message}`);
      return message;
    }
  }

  /* ── Connection ────────────────────────────────────────────────────────*/

  async #open(): Promise<void> {
    if (this.#stopped) return;
    const generation = this.#generation;

    // TLS first, on its own, and the certificate checked, before anything
    // that carries the password is written. See `#secureConnect`.
    let secured: { tls: TLSSocket; fingerprint: string; pinned: boolean };
    try {
      secured = await this.#secureConnect();
    } catch (err) {
      if (generation !== this.#generation) return;
      this.#problem(err instanceof Error ? err.message : String(err));
      this.#retryLater();
      return;
    }
    if (generation !== this.#generation || this.#stopped) {
      secured.tls.destroy();
      return;
    }

    const auth = Buffer.from(`${this.#opts.username}:${this.#opts.password}`).toString('base64');
    const socket = new WebSocket(`wss://${this.#opts.host}/ws`, {
      headers: { Authorization: `Basic ${auth}` },
      handshakeTimeout: CONNECT_TIMEOUT_MS,
      // The connection checked above, already through its handshake, so the
      // upgrade request — and the password in it — can only go to the device
      // whose certificate was just checked.
      createConnection: () => secured.tls,
    });
    this.#socket = socket;
    this.#misses = 0;

    // Set once the handshake's own failure has been named, so the generic
    // "closed before the connection was established" that follows it does
    // not replace the useful message.
    let named = false;
    socket.on('message', (data) => this.#onMessage(String(data)));
    socket.on('unexpected-response', (_req, res) => {
      named = true;
      // 401 is the one case worth naming: it looks like the device being
      // down, and the fix is in .env rather than on the network.
      this.#problem(
        res.statusCode === 401
          ? 'the device refused the username or password (ROOMOS_PASSWORD)'
          : `the device answered HTTP ${res.statusCode ?? '?'}`,
      );
      socket.terminate();
    });
    socket.on('error', (err) => {
      if (!named) this.#problem(err.message);
    });
    socket.on('close', () => this.#onClose(socket));

    socket.once('open', () => {
      // Pinned only once the device has accepted the login, like an SSH host
      // key: whatever answered a wrong address is not worth remembering.
      if (!secured.pinned) void this.#pin(secured.fingerprint);
      void this.#onOpen(socket);
    });
  }

  /**
   * Open the TLS connection and check its certificate against the pin.
   *
   * Verification proper is impossible here (see the class comment), so this
   * is `rejectUnauthorized: false` plus a fingerprint check of our own. Node
   * only calls `checkServerIdentity` for a certificate that has ALREADY
   * verified, which a self-signed one never does — so the check cannot ride
   * inside the WebSocket's own handshake. It is done on a connection opened
   * here, which is then handed to the WebSocket as is: the upgrade request,
   * with the password in it, is only ever written to a socket whose
   * certificate has passed.
   */
  async #secureConnect(): Promise<{ tls: TLSSocket; fingerprint: string; pinned: boolean }> {
    let pinned: string | undefined;
    try {
      pinned = await this.#pins.get(this.#opts.id);
    } catch (err) {
      if (err instanceof PinFileError) {
        throw new Error(`${err.message}. Refusing to send the password until it can be read.`);
      }
      throw err;
    }

    const { host, port } = splitHost(this.#opts.host, 443);
    const tls = await new Promise<TLSSocket>((resolve, reject) => {
      const socket = tlsConnect({
        host,
        port,
        // SNI is a name, and a device configured by address has none to send.
        ...(isIP(host) ? {} : { servername: host }),
        rejectUnauthorized: false,
      });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('the device did not complete a TLS handshake'));
      }, CONNECT_TIMEOUT_MS);
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      // Stays attached: the socket can still fail between here and the
      // WebSocket taking it over, and an 'error' with no listener is a crash.
      socket.on('error', (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
    });

    const fingerprint = tls.getPeerCertificate()?.fingerprint256;
    if (!fingerprint) {
      tls.destroy();
      throw new Error('the device presented no certificate');
    }
    if (pinned !== undefined && pinned !== fingerprint) {
      tls.destroy();
      // One sentence with the fix in it, so `#problem` logs it once rather
      // than on every retry.
      throw new Error(
        `certificate changed (${fingerprint}, pinned ${pinned}) — refusing to send the ` +
          `password. If the device was reset or given a new certificate, delete ` +
          `"${this.#opts.id}" from ${this.#opts.pinFile}.`,
      );
    }
    return { tls, fingerprint, pinned: pinned !== undefined };
  }

  async #pin(fingerprint: string): Promise<void> {
    try {
      const inForce = await this.#pins.pin(this.#opts.id, fingerprint);
      if (inForce === fingerprint) {
        log.info(`${this.#opts.id}: pinned certificate ${fingerprint}`);
      } else {
        // Pinned differently in the meantime; the next connect refuses.
        this.#socket?.terminate();
      }
    } catch (err) {
      // Not fatal: the next connection pins again rather than checking.
      log.warn(`Could not write ${this.#opts.pinFile}:`, err);
    }
  }

  #retryLater(): void {
    if (this.#stopped) return;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => void this.#open(), this.#backoff.next());
    this.#retry.unref?.();
  }

  async #onOpen(socket: WebSocket): Promise<void> {
    try {
      for (const query of [PRESENTATION, VIDEO_INPUT, AUDIO_VOLUME, AUDIO_MUTE]) {
        const reply = await this.#request('xFeedback/Subscribe', {
          Query: query,
          NotifyCurrentValue: false,
        });
        // The presentation is what the connection is for; audio is only for
        // a volume control, and a device that will not report it should
        // still present. So only the first two are fatal.
        if (reply.error && (query === PRESENTATION || query === VIDEO_INPUT)) {
          throw new Error(reply.error.message ?? 'subscribe refused');
        }
      }
      await this.#refresh();
    } catch (err) {
      this.#problem(err instanceof Error ? err.message : String(err));
      socket.terminate();
      return;
    }

    if (this.#lastProblem) log.info(`${this.#opts.id}: connected to ${this.#opts.host}`);
    else log.debug(`${this.#opts.id}: connected to ${this.#opts.host}`);
    this.#lastProblem = '';
    this.#backoff.reset();
    this.#setReachable(true);
    this.#watchLiveness(socket);
  }

  /** Ask something every LIVENESS_MS; `#request` counts what goes unanswered. */
  #watchLiveness(socket: WebSocket): void {
    clearInterval(this.#liveness);
    const every = this.#opts.livenessMs ?? LIVENESS_MS;
    this.#liveness = setInterval(() => {
      if (this.#socket !== socket) {
        clearInterval(this.#liveness);
        return;
      }
      // Given until the next check to answer, so a reply on its way is not
      // overtaken by the question after it.
      this.#request('xGet', { Path: LIVENESS }, every).catch(() => undefined);
    }, every);
    this.#liveness.unref?.();
  }

  #onClose(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    clearInterval(this.#liveness);
    for (const [id, resolve] of this.#pending) {
      this.#pending.delete(id);
      resolve({ id, error: { message: 'The device closed the connection' } });
    }
    // What was being presented is no longer known. Showing the last value
    // would be claiming something nobody can check.
    this.#setReachable(false);
    this.#retryLater();
  }

  #problem(message: string): void {
    if (message === this.#lastProblem) return;
    this.#lastProblem = message;
    log.warn(`${this.#opts.id}: cannot reach ${this.#opts.host}: ${message}`);
  }

  #setReachable(reachable: boolean): void {
    if (this.#reachable === reachable) return;
    this.#reachable = reachable;
    this.#onChange?.();
  }

  #onMessage(text: string): void {
    let msg: Rpc;
    try {
      msg = JSON.parse(text) as Rpc;
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      this.#pending.get(msg.id)?.(msg);
      return;
    }
    // Any feedback at all is only a prompt to look; the re-read is the truth.
    if (msg.method === 'xFeedback/Event') this.#scheduleRefresh(SETTLE_MS);
  }

  #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Rpc> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`${this.#opts.id} is not connected`));
    }
    const id = this.#nextId++;
    return new Promise<Rpc>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#missed(socket);
        reject(new Error('The device did not answer'));
      }, timeoutMs);
      this.#pending.set(id, (reply) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        this.#misses = 0;
        resolve(reply);
      });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      });
    });
  }

  /**
   * A request on `socket` went unanswered. One is a slow device; several in
   * a row is a connection that is not there any more, whatever its state
   * says, and holding it open only keeps the key showing what it last saw.
   */
  #missed(socket: WebSocket): void {
    if (this.#socket !== socket) return;
    this.#misses += 1;
    if (this.#misses < LIVENESS_MISSES) return;
    this.#misses = 0;
    this.#problem('the device stopped answering; reconnecting');
    // terminate, not close: a polite close waits for an answer that a
    // half-open connection will never send.
    socket.terminate();
  }

  /* ── State ─────────────────────────────────────────────────────────────*/

  #scheduleRefresh(delayMs: number): void {
    clearTimeout(this.#settle);
    this.#settle = setTimeout(() => {
      this.#refresh().catch((err: unknown) => {
        log.debug(`${this.#opts.id}: refresh failed: ${err instanceof Error ? err.message : err}`);
      });
    }, delayMs);
    this.#settle.unref?.();
  }

  async #refresh(): Promise<void> {
    const [presentation, input, volume, mute] = await Promise.all([
      this.#get(PRESENTATION),
      this.#get(VIDEO_INPUT),
      this.#leaf(AUDIO_VOLUME),
      this.#leaf(AUDIO_MUTE),
    ]);
    const level = int(volume);
    const nextVolume = level === undefined ? null : level;
    const muteWord = leaf(mute);
    const nextMuted = muteWord === undefined ? null : muteWord.toLowerCase() === 'on';

    const sources = new Map<number, number>();
    for (const source of list(input['Source'])) {
      const id = int(source['id']);
      const connector = int(source['ConnectorId']);
      if (id !== undefined && connector !== undefined) sources.set(id, connector);
    }

    const connectors: RoomosState['connectors'] = [];
    for (const c of list(input['Connector'])) {
      const id = int(c['id']);
      const type = leaf(c['Type']) ?? '';
      if (id === undefined || /camera/i.test(type)) continue;
      const connected = leaf(c['Connected']);
      connectors.push({
        id,
        type: prettyType(type),
        connected: connected === undefined ? null : connected.toLowerCase() === 'true',
      });
    }
    connectors.sort((a, b) => a.id - b.id);

    // The lowest-numbered local instance is the one on screen; a device with
    // one presentation — which is every Desk Pro in practice — has only it.
    const instances = list(presentation['LocalInstance'])
      .filter((i) => leaf(i['ghost']) !== 'True' && i['Source'] !== undefined)
      .sort((a, b) => (int(a['id']) ?? 0) - (int(b['id']) ?? 0));
    const live = instances[0];

    let connector: number | null = null;
    if (live) {
      const source = int(live['Source']);
      // Source ids and connector ids coincide on every current device, but
      // the device publishes the mapping, so it is read rather than assumed.
      if (source !== undefined) connector = sources.get(source) ?? source;
    }

    this.#sendingMode = live ? leaf(live['SendingMode']) : undefined;
    this.#instance = live ? int(live['id']) : undefined;

    const changed =
      connector !== this.#connector ||
      nextVolume !== this.#volume ||
      nextMuted !== this.#muted ||
      JSON.stringify(connectors) !== JSON.stringify(this.#connectors);
    this.#connector = connector;
    this.#connectors = connectors;
    this.#volume = nextVolume;
    this.#muted = nextMuted;
    if (changed && this.#reachable) this.#onChange?.();
  }

  /** One leaf value — `Audio Volume` is a number, not a subtree. */
  async #leaf(path: string[]): Promise<unknown> {
    const reply = await this.#request('xGet', { Path: path });
    if (reply.error) return undefined;
    let node: unknown = reply.result;
    if (isObj(node) && path[0]! in node) {
      for (const key of path) node = isObj(node) ? node[key] : undefined;
    }
    return node;
  }

  /**
   * One subtree, or an empty object when the device has nothing there.
   *
   * xGet answers with the value AT the path. Some firmware wraps it in the
   * full path from the root instead, so both shapes are accepted.
   */
  async #get(path: string[]): Promise<Record<string, unknown>> {
    const reply = await this.#request('xGet', { Path: path });
    if (reply.error) return {};
    let node: unknown = reply.result;
    if (isObj(node) && path[0]! in node) {
      for (const key of path) node = isObj(node) ? node[key] : undefined;
    }
    return isObj(node) ? node : {};
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A multi-instance node: an array, or a single object when there is one. */
function list(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v.filter(isObj);
  return isObj(v) ? [v] : [];
}

/** A leaf, bare or `{Value: ...}`-wrapped, as a string. */
function leaf(v: unknown): string | undefined {
  if (isObj(v)) v = v['Value'];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s || undefined;
}

function int(v: unknown): number | undefined {
  const s = leaf(v);
  if (s === undefined) return undefined;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** `USBC` is how the xAPI spells it, and nobody in the room does. */
function prettyType(type: string): string {
  if (/^usb-?c$/i.test(type)) return 'USB-C';
  return type || 'Input';
}
