import { logger } from '~/lib/log.ts';
import { fetchText } from '~/lib/fetch.ts';
import { PROBE_TIMEOUT_MS, reasonOf } from '~/plex/players.ts';
import type { Player } from '~/plex/players.ts';
import { TIMEOUT_MS, hostPart, messageOf, plexInit, sleep } from '~/plex/server.ts';
import type { PlexServer } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Plex Companion: the remote-control protocol one Plex app uses on another.
 *
 * Plex does not stream TO a player. It tells a player to go and fetch
 * something — `/player/playback/playMedia`, naming the server, a play queue
 * and a token — and from then on the same door takes everything a remote
 * does: pause, seek, the next episode, which subtitles. The player says what
 * it is doing in a "timeline", which a controller can ask for.
 *
 * Every command is tried twice: straight at the player, and then through the
 * server, which relays to players it heard advertising. The second covers a
 * player whose own port this container cannot reach.
 *
 * A player is only ever sent the transient token (see server.ts).
 */

const POLL_MS = 1_500;

/** What a player says about one kind of media. Times in milliseconds. */
export interface Timeline {
  type: string;
  state: string;
  time: number | null;
  duration: number | null;
  ratingKey: string | null;
  containerKey: string | null;
  playQueueItemID: string | null;
  /** What it will take a command for, when it says. */
  controllable: Set<string> | null;
  audioStreamID: string | null;
  subtitleStreamID: string | null;
  /** The player's own volume, 0 to 100, when it says. */
  volume: number | null;
}

export class Companion {
  readonly #server: PlexServer;
  #commandId = 0;

  constructor(server: PlexServer) {
    this.#server = server;
  }

  /**
   * Send one command, retrying until `retryMs` has passed.
   *
   * The retry is for an Apple TV still waking into Plex: a just-launched app
   * can be found (plex.tv remembers it from last time) a moment before it is
   * ready to take commands, and one refused command there is timing, not an
   * answer.
   */
  async command(
    player: Player,
    path: string,
    params: Record<string, string>,
    token: string | null,
    retryMs = 0,
  ): Promise<void> {
    const deadline = Date.now() + retryMs;
    let last: unknown = null;
    for (;;) {
      try {
        await this.#direct(player, path, params, token);
        return;
      } catch (error) {
        last = error;
      }
      try {
        await this.#relayed(player, path, params);
        return;
      } catch (error) {
        log.debug(`Relay through the server failed: ${messageOf(error)}`);
      }
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }
    throw new Error(`${player.name} did not accept the command (${messageOf(last)})`);
  }

  /** Straight to the player, which is only ever given the transient token. */
  async #direct(player: Player, path: string, params: Record<string, string>, token: string | null): Promise<void> {
    const url = new URL(`${player.scheme}://${hostPart(player.host)}:${player.port}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('commandID', String(++this.#commandId));
    const res = await fetchText(
      url.href,
      plexInit({ headers: this.#server.headers(token, player.id) }),
      PROBE_TIMEOUT_MS * 2,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  /** Through the server, which is entitled to PLEX_TOKEN; the params still carry the transient one. */
  async #relayed(player: Player, path: string, params: Record<string, string>): Promise<void> {
    const res = await this.#server.raw(
      'GET',
      path,
      { ...params, commandID: String(++this.#commandId) },
      { 'X-Plex-Target-Client-Identifier': player.id },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  /**
   * What a player is doing, or null when it will not say.
   *
   * `wait=0` answers at once with the current state rather than holding the
   * request open until something changes: the caller asks again in a few
   * seconds anyway, and a request per player held open for ever is one more
   * thing to leak.
   */
  async timeline(player: Player, token: string | null): Promise<Timeline[] | null> {
    return (await this.ask(player, token)).timelines;
  }

  /** `timeline`, saying how it went — for the players check. */
  async ask(
    player: Player,
    token: string | null,
  ): Promise<{ timelines: Timeline[] | null; via: 'direct' | 'server' | null; detail: string }> {
    const query = { wait: '0', commandID: String(++this.#commandId) };
    let direct: string;
    try {
      const url = new URL(`${player.scheme}://${hostPart(player.host)}:${player.port}/player/timeline/poll`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const res = await fetchText(
        url.href,
        plexInit({ headers: this.#server.headers(token, player.id) }),
        PROBE_TIMEOUT_MS,
      );
      if (res.ok) return { timelines: parseTimelines(res.text), via: 'direct', detail: 'answered' };
      direct = `HTTP ${res.status}`;
    } catch (error) {
      direct = reasonOf(error, player.port);
    }
    try {
      const res = await this.#server.raw(
        'GET',
        '/player/timeline/poll',
        query,
        { 'X-Plex-Target-Client-Identifier': player.id },
        TIMEOUT_MS,
      );
      if (res.ok) return { timelines: parseTimelines(res.text), via: 'server', detail: `direct: ${direct}` };
      return { timelines: null, via: null, detail: `direct: ${direct}; through the server: HTTP ${res.status}` };
    } catch (error) {
      return { timelines: null, via: null, detail: `direct: ${direct}; through the server: ${messageOf(error)}` };
    }
  }
}

/**
 * Read a timeline answer.
 *
 * Players answer in XML — one `<Timeline>` per kind of media, all attributes
 * — whatever was asked for; some answer in JSON when asked nicely. Both are
 * read, and anything that is neither is no timelines rather than an error:
 * a player that says nothing useful is one that is not playing.
 */
export function parseTimelines(text: string): Timeline[] {
  const trimmed = text.trim();
  const raw: Record<string, string>[] = [];
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed) as { MediaContainer?: { Timeline?: unknown } };
      const list = body.MediaContainer?.Timeline;
      for (const entry of Array.isArray(list) ? list : list ? [list] : []) {
        if (!entry || typeof entry !== 'object') continue;
        const attrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') attrs[k] = String(v);
        }
        raw.push(attrs);
      }
    } catch {
      return [];
    }
  } else {
    for (const tag of trimmed.matchAll(/<Timeline\b([^>]*)>/g)) {
      const attrs: Record<string, string> = {};
      for (const pair of (tag[1] ?? '').matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) {
        attrs[pair[1] as string] = decode(pair[2] as string);
      }
      raw.push(attrs);
    }
  }
  return raw.map(timelineOf);
}

function timelineOf(attrs: Record<string, string>): Timeline {
  const text = (key: string): string | null => {
    const value = attrs[key];
    return value !== undefined && value !== '' ? value : null;
  };
  const number = (key: string): number | null => {
    const value = Number(attrs[key]);
    return attrs[key] !== undefined && attrs[key] !== '' && Number.isFinite(value) ? value : null;
  };
  const controllable = text('controllable');
  return {
    type: text('type') ?? '',
    state: text('state') ?? 'stopped',
    time: number('time'),
    duration: number('duration'),
    ratingKey: text('ratingKey') ?? ratingKeyIn(text('key')),
    containerKey: text('containerKey'),
    playQueueItemID: text('playQueueItemID'),
    controllable: controllable === null ? null : new Set(controllable.split(',').map((s) => s.trim()).filter(Boolean)),
    audioStreamID: text('audioStreamID'),
    subtitleStreamID: text('subtitleStreamID'),
    volume: volumeOf(number('volume')),
  };
}

/** A volume as a level from 0 to 100, or null for anything that is not one. */
function volumeOf(value: number | null): number | null {
  return value !== null && value >= 0 && value <= 100 ? Math.round(value) : null;
}

/** `/library/metadata/123` → `123`, for a player that sends the key and not the ratingKey. */
function ratingKeyIn(key: string | null): string | null {
  return key ? /^\/library\/metadata\/(\d{1,12})$/.exec(key)?.[1] ?? null : null;
}

function decode(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** The timeline that is the video on screen, if there is one. */
export function videoOf(timelines: Timeline[] | null): Timeline | null {
  if (!timelines) return null;
  return timelines.find((t) => t.type === 'video' && t.state !== 'stopped' && t.ratingKey !== null) ?? null;
}
