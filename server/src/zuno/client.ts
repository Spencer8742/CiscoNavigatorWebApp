import { logger } from '~/lib/log.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import { PLEX_SLEEP_MAX_MINUTES } from '@shared/protocol.ts';
import type {
  AppleTvApp,
  AppleTvCommand,
  AppleTvState,
  ZunoControlOp,
  ZunoLive,
  ZunoRequest,
  ZunoResult,
  ZunoWay,
} from '@shared/protocol.ts';
import type { MediaArt } from '~/http/media-art.ts';
import { ID_RE, PlexServer } from '~/plex/server.ts';
import type { PlexEnv } from '~/plex/server.ts';
import { ZunoChecks } from '~/zuno/check.ts';
import { screeningLink, searchLink, tmdbLink } from '~/zuno/links.ts';
import { ZunoWatcher } from '~/zuno/live.ts';
import type { Pace, Seat } from '~/zuno/live.ts';
import { STREAM_ID_RE, ZunoPlays } from '~/zuno/play.ts';
import { ZunoRemote } from '~/zuno/remote.ts';
import { admits, appleTvOf, parseWebhook } from '~/zuno/webhook.ts';
import { clip, plainAddress } from '~/zuno/words.ts';

const log = logger('zuno');

/**
 * Zuno: a Plex player for the Apple TV that is not Plex's own.
 *
 * Plex's app takes commands from the server it plays from; that is how the
 * Plex page drives it. Zuno does not. What it has instead was each made for
 * something else, and this module is what comes of putting them together:
 *
 *  - LINKS. `zuno://movie/…`, `zuno://play?ratingKey=…` and their kin, opened
 *    on the Apple TV the way an app shortcut is. They bring a page up or
 *    start a title; they take no position, and nothing comes back.
 *  - THE REMOTE. Whatever keys Zuno registers for with tvOS — pause, a seek,
 *    a skip — reach it as they would from the Siri Remote.
 *  - THREE WITNESSES to what it is doing: the Apple TV's now-playing, the
 *    Plex server's list of sessions, and a webhook Zuno calls for somebody's
 *    smart home.
 *
 * None of it is promised by Zuno to a remote like this one, and little of it
 * has been tried against an Apple TV. So the module is built to be
 * found out: everything it sends and everything it sees come of it is
 * written to a list the page shows, each control has a fallback for a Zuno
 * that does not take the first choice, and a Check and a Try say which of
 * the assumptions hold on the network it is actually on.
 *
 * A panel names ids and verbs. Every link is written here, from values that
 * have been checked; no panel sends an address or a link, and neither the
 * Plex token nor the webhook's ever leaves this process.
 *
 *  - `links.ts`     the links, written from checked values and nothing else
 *  - `webhook.ts`   who may call, what a call says, which Apple TV it is from
 *  - `sessions.ts`  which of the server's sessions is Zuno on which Apple TV
 *  - `picture.ts`   what is playing, put together from the three witnesses
 *  - `starts.ts`    what came of a play link, and the seek owed to what it starts
 *  - `live.ts`      the watcher: the loop, what is held, the activity list
 *  - `play.ts`      sending something to Zuno
 *  - `remote.ts`    what each key is turned into
 *  - `check.ts`     the Check and the Try
 *  - this file      the front door: what may be asked, and of which Apple TV
 */

export interface ZunoEnv {
  enabled: boolean;
  /** What Zuno's webhook has to present. Empty lets calls in by the Apple TV's address instead. */
  webhookToken: string;
}

export interface ZunoDeps {
  art: MediaArt;
  plex: PlexEnv;
  /** The configured Apple TVs, current as of now. */
  appleTvs: () => AppleTvConfig[];
  /** Their live state: power, the app playing, where it is. */
  appleTvStates: () => AppleTvState[];
  /** Ask the bridge to do something to an Apple TV. Null on success. */
  appleTvCommand: (device: string, op: AppleTvCommand) => Promise<string | null>;
  openApp: (device: string, bundleId: string) => Promise<string | null>;
  /** Open a link on an Apple TV. `unsure` is an Apple TV that never said whether it took it. */
  openUrl: (device: string, url: string, app: AppleTvApp) => Promise<{ error: string | null; unsure: boolean }>;
  seek: (device: string, seconds: number) => Promise<string | null>;
  skipBy: (device: string, seconds: number) => Promise<string | null>;
  /** The apps installed on an Apple TV, or why they could not be listed. */
  apps: (device: string) => Promise<AppleTvApp[] | string>;
  /** Told whenever what Zuno is doing changes. */
  onLive?: (live: ZunoLive) => void;
  /** Whether any panel is connected. */
  watching?: () => boolean;
  /** Something was started or stopped that the Plex page shows too. */
  onChanged?: () => void;
  /** Overridable for tests: pacing, in ms. */
  pace?: Partial<Pace>;
}

const OFF = 'Zuno is not switched on. Set ZUNO_ENABLED=true beside PLEX_URL and PLEX_TOKEN.';
const WAYS: readonly ZunoWay[] = ['page', 'ratingKey', 'item'];
const OPS: readonly ZunoControlOp[] = [
  'play', 'pause', 'play_pause', 'stop', 'seek', 'back', 'forward',
  'next', 'previous', 'skip', 'up_next', 'audio', 'subtitles',
];

/** Everything there is when Zuno is switched on, and nothing of when it is not. */
interface Parts {
  watcher: ZunoWatcher;
  plays: ZunoPlays;
  remote: ZunoRemote;
  checks: ZunoChecks;
}

export class ZunoClient {
  readonly #env: ZunoEnv;
  readonly #deps: ZunoDeps;
  readonly #parts: Parts | null;

  constructor(env: ZunoEnv, deps: ZunoDeps) {
    this.#env = env;
    this.#deps = deps;
    // Zuno plays from the Plex server: without one there is nothing to send it.
    if (!env.enabled || !deps.plex.enabled) {
      this.#parts = null;
      return;
    }
    // Its own, beside the Plex page's: what each remembers is its own, and
    // the artwork addresses the two hand out are the same.
    const server = new PlexServer(deps.plex, deps.art);
    // The watcher stops a player for a sleep timer with the remote's stop,
    // a title started from its page has what is playing stopped first, and
    // the remote reads the watcher and starts things: so the remote is made
    // last, and the other two are told of it afterwards.
    let remote: ZunoRemote | undefined;
    const watcher = new ZunoWatcher(server, env, deps, (target) => remote?.leave(target) ?? Promise.resolve());
    const plays = new ZunoPlays(server, deps, watcher, (seat) => remote?.halt(seat) ?? Promise.resolve());
    remote = new ZunoRemote(server, deps, watcher, plays);
    this.#parts = { watcher, plays, remote, checks: new ZunoChecks(server, env, deps, watcher) };
  }

  get enabled(): boolean {
    return this.#parts !== null;
  }

  /** What Zuno is doing on every Apple TV, as last put together. */
  get live(): ZunoLive {
    return this.#parts?.watcher.snapshot ?? { players: [], activity: [], webhook: this.#env.webhookToken ? 'token' : 'address' };
  }

  /** Begin watching. Nothing is asked of anything until a panel is connected. */
  start(): void {
    this.#parts?.watcher.start();
  }

  /** Stop watching, and drop every timer: sleep timers, links being followed, seeks owed. */
  stop(): void {
    this.#parts?.watcher.stop();
  }

  /** A panel connected, or something else happened that makes now a good time to look. */
  poke(): void {
    this.#parts?.watcher.poke();
  }

  /** The Apple TV bridge reported: Zuno may have just started, paused or been left. */
  appleTvsChanged(states: AppleTvState[]): void {
    this.#parts?.watcher.noticed(states);
  }

  /** Look at everything now and say what was found. */
  refresh(): Promise<ZunoLive> {
    return this.#parts ? this.#parts.watcher.refresh() : Promise.resolve(this.live);
  }

  /**
   * Answer a panel request, or throw with a sentence meant for the panel.
   *
   * `req` is whatever came off the socket, so nothing in it is taken for
   * what its type says: each field is looked at before it is used, and an id
   * before anything at all is asked of Plex — it goes into a request path.
   *
   * `way` is how the asking panel starts a title (`ZunoWay`). It is kept
   * with every Apple TV the request names, for whatever starts come of it.
   * Left out, it is the link Zuno documents for playing one, and nothing
   * pressed: what a panel does instead is its own setting, and is handed in.
   */
  async handle(req: ZunoRequest, way?: ZunoWay): Promise<ZunoResult> {
    const parts = this.#parts;
    if (!parts) throw new Error(OFF);
    const starting: ZunoWay = way !== undefined && WAYS.includes(way) ? way : 'ratingKey';
    const seatOf = (target: unknown): Seat => this.#seat(target, starting);
    switch (req?.kind) {
      case 'play': {
        const id = idOf(req.id);
        const seat = seatOf(req.target);
        if (req.via !== undefined && !WAYS.includes(req.via)) throw new Error('Unknown way of starting something in Zuno');
        return parts.plays.play(seat, id, {
          resume: req.resume !== false,
          ...(req.via ? { via: req.via } : {}),
          ...(typeof req.audio === 'string' && STREAM_ID_RE.test(req.audio) ? { audio: req.audio } : {}),
          ...(typeof req.subtitles === 'string' && STREAM_ID_RE.test(req.subtitles) ? { subtitles: req.subtitles } : {}),
        });
      }
      case 'show': {
        const id = idOf(req.id);
        const seat = seatOf(req.target);
        if (req.via !== undefined && req.via !== 'item' && req.via !== 'tmdb') throw new Error('Unknown kind of Zuno link');
        return parts.plays.show(seat, id, req.via);
      }
      case 'tmdb': {
        const link = tmdbLink(req.media, req.id);
        return parts.plays.send(seatOf(req.target), link);
      }
      case 'search': {
        const link = searchLink(req.query);
        // What somebody typed is theirs: the page is told a search went, not what for.
        return parts.plays.send(seatOf(req.target), link, { say: 'a search' });
      }
      case 'screening': {
        const link = screeningLink(req.code);
        return parts.plays.send(seatOf(req.target), link);
      }
      case 'open':
        await parts.plays.open(seatOf(req.target));
        return { kind: 'ok' };
      case 'control': {
        const seat = seatOf(req.target);
        if (!OPS.includes(req.op)) throw new Error('Unknown Zuno command');
        await parts.remote.control(seat, req.op, req.value);
        return { kind: 'ok' };
      }
      case 'move': {
        const from = seatOf(req.from);
        const to = seatOf(req.to);
        await parts.remote.move(from, to);
        return { kind: 'ok' };
      }
      case 'sleep': {
        const seat = seatOf(req.target);
        const after = req.after;
        const minutes = typeof after === 'number' && Number.isInteger(after) && after >= 1 && after <= PLEX_SLEEP_MAX_MINUTES;
        if (after !== null && after !== 'end' && !minutes) throw new Error('Not a length of time');
        parts.watcher.sleep(seat, after);
        return { kind: 'ok' };
      }
      case 'check':
        return { kind: 'check', rows: await parts.checks.check(seatOf(req.target)) };
      case 'try': {
        const seat = seatOf(req.target);
        if (req.what !== 'seek' && req.what !== 'skip') throw new Error('Choose a seek or a skip to try');
        return { kind: 'tried', row: await parts.checks.attempt(seat, req.what) };
      }
      default:
        throw new Error('Unknown Zuno request');
    }
  }

  /**
   * The Apple TV a request names: `atv:<id>` of one that is configured, and
   * nothing else. It is told how the panel asking starts a title there.
   */
  #seat(target: unknown, way: ZunoWay): Seat {
    if (typeof target !== 'string' || !target.startsWith('atv:')) throw new Error('Choose an Apple TV');
    const seat = this.#parts?.watcher.seat(target);
    if (!seat) throw new Error('That Apple TV is not configured');
    seat.way = way;
    return seat;
  }

  /**
   * Whether a webhook call may be believed. False when Zuno is off.
   *
   * A call that is turned away is written to the activity list — naming the
   * address it came from and what would let it in, once a minute at most in
   * all — because a webhook that is silently refused (Docker bridge
   * networking, a reverse proxy, a wrong token) is otherwise, from a panel,
   * indistinguishable from a Zuno that never called.
   */
  admits(authorization: string | undefined, address: string | null | undefined): boolean {
    const parts = this.#parts;
    if (!parts) return false;
    const token = this.#env.webhookToken;
    if (admits(token, authorization, address, this.#deps.appleTvs().map((tv) => tv.host))) return true;
    // An address is the one thing here an outsider chooses, so it is cut down to what an address is made of.
    const from = typeof address === 'string' && address !== ''
      ? clip(plainAddress(address).replace(/[^0-9A-Za-z.:%]/g, ''), 45) : 'an address that could not be read';
    parts.watcher.refusal(token
      ? `A webhook call from ${from} was turned away: it did not carry the token. Enter ZUNO_WEBHOOK_TOKEN in Zuno as the Bearer Token.`
      : `A webhook call from ${from} was turned away: that is not a configured Apple TV's address. Set ZUNO_WEBHOOK_TOKEN to let calls in by token.`);
    return false;
  }

  /**
   * A webhook call that was let in. False for a body that is not one, which
   * is also written down, under the same once-a-minute limit. Never throws:
   * whatever Zuno sent, the answer to it is a status and nothing more.
   */
  heard(body: unknown, from: { address: string | null; hint: string | null }): boolean {
    const parts = this.#parts;
    if (!parts) return false;
    try {
      const call = parseWebhook(body, from?.hint ?? null, Date.now());
      if (!call) {
        parts.watcher.refusal('Zuno called, but what it sent could not be read');
        return false;
      }
      parts.watcher.heard(call, appleTvOf(from?.address ?? null, call.device, this.#deps.appleTvs()));
      return true;
    } catch (error) {
      log.warn(`A webhook call could not be taken in: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}

function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID_RE.test(raw)) throw new Error('Not a Plex item');
  return raw;
}
