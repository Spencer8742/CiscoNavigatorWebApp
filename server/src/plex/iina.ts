import { logger } from '~/lib/log.ts';
import type { SshHostConfig } from '@shared/config.ts';
import type { IinaListener, IinaStatus } from '~/iina/index.ts';
import type { IinaNext, PlexKind } from '@shared/protocol.ts';
import { SINGLE, episodeLabel, kindOf } from '~/plex/items.ts';
import { messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexServer } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Plex on a Mac, in IINA.
 *
 * A Mac in `controls.ssh` marked `iina: true` does not depend on a Plex app
 * offering remote control at all: the backend logs in over SSH and opens the
 * file itself, as an `iina://` link handed to `open`. IINA plays the original
 * file straight from the server — no transcoding, any container mpv reads.
 *
 * The command is built here from nothing but the item's part key, which must
 * look like one, and values that are percent-encoded; the panel only ever
 * names an item and a Mac. The link carries a transient token from the
 * server rather than PLEX_TOKEN, so what lands in IINA's history expires.
 *
 * IINA does not tell Plex how far it got, so the backend does. After opening
 * the file it follows IINA's mpv socket (see `~/iina`) and reports the
 * position to the server's `/:/timeline` as any Plex player would — so resume
 * points move and the item shows under Now Playing — and scrobbles it as
 * watched once 90% has been seen, Plex's own threshold. That needs IINA's
 * `input-ipc-server` set; without it playback still works and Plex simply is
 * not told.
 */

/** A Plex part key: the original file, as the server serves it. */
const PART_RE = /^\/library\/parts\/\d{1,12}(\/\d{1,12})?\/file(\.[A-Za-z0-9]{1,8})?$/;
/** A Plex sidecar stream: a subtitle file kept beside the media. */
const STREAM_RE = /^\/library\/streams\/\d{1,12}$/;
/** Without a credits marker, how near the end the next episode is offered. */
const NEXT_OFFER_S = 120;
/** A file closed this near its end was watched to the end. */
const ENDED_WITHIN_S = 15;
/** How often a position is reported while it plays. Pauses report at once. */
const REPORT_MS = 15_000;
/** Plex's own default for "watched". */
const WATCHED_AT = 0.9;

export interface IinaDeps {
  /** Hosts in `controls.ssh`, current as of now. Those marked `iina` are Plex targets. */
  sshHosts?: () => SshHostConfig[];
  /** Run a command on one of them. Null on success. */
  runSsh?: (host: string, command: string) => Promise<string | null>;
  /** Follow IINA on a Mac after something is opened there, for watch state. */
  iinaWatch?: (host: string, listener: IinaListener) => void;
  /** Send mpv in IINA one command — to add Plex's subtitle files. */
  iinaMpv?: (host: string, args: (string | number | boolean)[]) => Promise<string | null>;
}

export class PlexIina {
  readonly #server: PlexServer;
  readonly #deps: IinaDeps;

  constructor(server: PlexServer, deps: IinaDeps) {
    this.#server = server;
    this.#deps = deps;
  }

  macs(): SshHostConfig[] {
    return (this.#deps.sshHosts?.() ?? []).filter((host) => host.iina);
  }

  /**
   * Open the item's file in IINA on a Mac, over SSH.
   *
   * `caffeinate -u` first, so a Mac with its display asleep shows the film
   * rather than playing it to a dark screen. `open` exits non-zero when no
   * app takes `iina://` links, which is the one failure worth naming.
   *
   * `at` is a place to start, in seconds, that overrides Plex's saved one —
   * for something carried over from another room, which is further on than
   * the server has yet been told.
   */
  async play(id: string, macId: string, resume: boolean, at?: number): Promise<void> {
    const mac = this.macs().find((host) => host.id === macId);
    if (!mac || !this.#deps.runSsh) throw new Error('That Mac is not set up to play Plex. Mark it iina: true under controls.ssh.');
    // Markers are the intro and credits Plex found, for Skip.
    const meta = await this.#server.metadata(id, { includeMarkers: '1' });
    const kind = kindOf(meta.type);
    if (!SINGLE.has(kind)) {
      const one = kind === 'season' || kind === 'show' ? 'an episode' : kind === 'album' || kind === 'artist' ? 'a track' : 'a single item';
      throw new Error(`IINA plays one file at a time. Choose ${one}.`);
    }
    const part = meta.Media?.[0]?.Part?.[0]?.key;
    if (!part || !PART_RE.test(part)) throw new Error(`Plex has no playable file for ${meta.title ?? 'that'}`);

    const token = await this.#server.transientToken();
    const media = new URL(part, this.#server.env.url);
    media.searchParams.set('X-Plex-Token', token);
    const start = at !== undefined ? Math.max(0, Math.floor(at))
      : resume && typeof meta.viewOffset === 'number' ? Math.floor(meta.viewOffset / 1000) : 0;
    const problem = await this.#deps.runSsh(mac.id, iinaCommand(media.href, start));
    if (problem) {
      throw new Error(/exited 1$/.test(problem)
        ? `${mac.name} could not open IINA. Is it installed, and is someone logged in to the Mac?`
        : `Could not reach ${mac.name}: ${problem}`);
    }
    log.info(`Playing "${meta.title ?? id}" in IINA on ${mac.name}`);
    this.#deps.iinaWatch?.(mac.id, this.#sync(id, part, meta, mac, kind, token));
  }

  /**
   * Follow what IINA plays, for one item: report it back to Plex, and add
   * what Plex knows that IINA does not.
   *
   * It is recognised by its part path in what mpv opened, so something else
   * opened in the same IINA afterwards ends this item's reporting rather
   * than being reported as it. Reports are fire-and-forget: a server that
   * misses one hears the position again a few seconds later.
   *
   * On top of the reports:
   *  - Plex's intro and credits markers become a Skip button while each is
   *    on screen.
   *  - An episode looks up the one after it (a continuous play queue, the
   *    way Plex's own apps find it), offers it from the credits — or the
   *    last two minutes, without markers — and plays it when this one ends.
   *  - Subtitles Plex keeps beside the file, which IINA cannot see in a
   *    stream, are added to it once the file is open.
   */
  #sync(id: string, part: string, meta: PlexMetadata, mac: SshHostConfig, kind: PlexKind, token: string): IinaListener {
    const marker = part.slice(0, part.lastIndexOf('/') + 1);
    const title = meta.grandparentTitle ? `${meta.grandparentTitle} – ${meta.title ?? ''}` : meta.title ?? null;
    // An episode shows its show's poster, as the Plex page does.
    const poster = meta.grandparentThumb ?? meta.thumb ?? meta.parentThumb;
    const type = kind === 'track' ? 'music' : 'video';
    const markers = (meta.Marker ?? []).filter(
      (m): m is { type: 'intro' | 'credits'; startTimeOffset: number; endTimeOffset: number } =>
        (m.type === 'intro' || m.type === 'credits') &&
        typeof m.startTimeOffset === 'number' && typeof m.endTimeOffset === 'number' &&
        m.endTimeOffset > m.startTimeOffset,
    );
    const as = {
      'X-Plex-Client-Identifier': `${this.#server.clientId}-iina-${mac.id}`,
      'X-Plex-Product': 'IINA',
      'X-Plex-Device-Name': mac.name,
      'X-Plex-Platform': 'macOS',
      'X-Plex-Provides': 'player',
    };
    let seen = false;
    let done = false;
    let watched = false;
    let advanced = false;
    let subtitles = false;
    let last: IinaStatus | null = null;
    let lastState = '';
    let lastSent = 0;
    let next: IinaNext | null = null;
    if (kind === 'episode') {
      this.#server.after(id)
        .then((found) => {
          next = found?.ratingKey
            ? {
                id: found.ratingKey,
                title: episodeLabel(found),
                art: this.#server.artwork(found.grandparentThumb ?? found.thumb, 'poster'),
              }
            : null;
        })
        .catch((error: unknown) => log.debug(`No next episode for ${id}: ${messageOf(error)}`));
    }

    const timeline = (state: 'playing' | 'paused' | 'stopped', status: IinaStatus): void => {
      if (status.position === null) return;
      const query: Record<string, string> = {
        ratingKey: id,
        key: `/library/metadata/${id}`,
        identifier: 'com.plexapp.plugins.library',
        type,
        state,
        time: String(Math.round(status.position * 1000)),
      };
      if (status.duration) query['duration'] = String(Math.round(status.duration * 1000));
      void this.#server.report('/:/timeline', query, as);
    };
    const finish = (): void => {
      if (done) return;
      done = true;
      if (seen && last) timeline('stopped', last);
    };
    const mine = (status: IinaStatus): boolean => status.path.includes(marker);
    const playNext = async (): Promise<string | null> => {
      if (!next) return 'There is no next episode';
      advanced = true;
      try {
        await this.play(next.id, mac.id, true);
        return null;
      } catch (error) {
        return messageOf(error);
      }
    };
    /** The marker on screen now. A second from its end it has nothing left to skip. */
    const markerAt = (position: number | null): { type: 'intro' | 'credits'; endTimeOffset: number } | null => {
      if (position === null) return null;
      const ms = position * 1000;
      return markers.find((m) => ms >= m.startTimeOffset && ms < m.endTimeOffset - 1000) ?? null;
    };
    /** Close enough to the end to offer what comes next. */
    const ending = (status: IinaStatus): boolean => {
      if (status.position === null) return false;
      const credits = markers.find((m) => m.type === 'credits');
      if (credits) return status.position * 1000 >= credits.startTimeOffset;
      return Boolean(status.duration && status.position >= status.duration - NEXT_OFFER_S);
    };
    const addSubtitles = (): void => {
      const mpv = this.#deps.iinaMpv;
      if (!mpv) return;
      for (const stream of meta.Media?.[0]?.Part?.[0]?.Stream ?? []) {
        if (stream.streamType !== 3 || typeof stream.key !== 'string' || !STREAM_RE.test(stream.key)) continue;
        const url = new URL(stream.key, this.#server.env.url);
        url.searchParams.set('X-Plex-Token', token);
        const name = stream.displayTitle ?? stream.title ?? 'Plex subtitles';
        void mpv(mac.id, ['sub-add', url.href, 'auto', name, stream.languageCode ?? '']).then((problem) => {
          if (problem) log.debug(`Could not add Plex subtitles "${name}": ${problem}`);
        });
      }
    };

    return {
      status: (status) => {
        if (done) return;
        if (!mine(status)) {
          // IINA closes the file at its end: if that is where it was, this
          // was watched to the end rather than replaced.
          const ended = seen && last?.position !== null && last?.duration
            ? (last.position ?? 0) >= last.duration - ENDED_WITHIN_S : false;
          if (seen) finish();
          if (ended && next && !advanced) void playNext();
          return;
        }
        seen = true;
        last = status;
        if (!subtitles) {
          subtitles = true;
          addSubtitles();
        }
        const state = status.paused ? 'paused' : 'playing';
        const now = Date.now();
        if (state !== lastState || now - lastSent >= REPORT_MS) {
          lastState = state;
          lastSent = now;
          timeline(state, status);
        }
        if (!watched && status.position !== null && status.duration && status.position / status.duration >= WATCHED_AT) {
          watched = true;
          void this.#server.report('/:/scrobble', { key: id, identifier: 'com.plexapp.plugins.library' }, as);
          log.info(`Marked "${meta.title ?? id}" watched in Plex (IINA on ${mac.name})`);
        }
        // IINA set to keep the last frame holds at the end instead of
        // closing the file; that is an end too.
        if (status.eof && next && !advanced) {
          finish();
          void playNext();
        }
      },
      describe: (status) => {
        if (!mine(status)) return null;
        const on = markerAt(status.position);
        return {
          title,
          // Registered on every reading rather than once: the art registry
          // evicts oldest-first, and a film outlasts a lot of browsing.
          art: this.#server.artwork(poster, 'poster'),
          skip: on ? { kind: on.type, to: on.endTimeOffset / 1000 } : null,
          next: next && ending(status) ? next : null,
        };
      },
      playNext,
      end: finish,
    };
  }
}

/**
 * The shell command that opens a file in IINA.
 *
 * No title is sent: IINA only accepts the mpv options on its own safe list
 * from a link, and `force-media-title` is not one of them.
 *
 * Every value is percent-encoded — including the `!'()*` that
 * encodeURIComponent leaves alone — so the link is plain URL characters and
 * a single-quoted argument cannot be broken out of. Checked again anyway,
 * because this string reaches a shell.
 */
export function iinaCommand(media: string, startSeconds: number): string {
  const query = [`url=${encodeAll(media)}`];
  if (startSeconds > 0) query.push(`mpv_start=${Math.floor(startSeconds)}`);
  const link = `iina://open?${query.join('&')}`;
  if (!/^[A-Za-z0-9%._~:/?&=-]+$/.test(link)) throw new Error('Refusing an unsafe link');
  return `caffeinate -u -t 1; open '${link}'`;
}

function encodeAll(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
