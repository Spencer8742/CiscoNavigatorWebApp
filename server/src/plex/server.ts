import { createHash } from 'node:crypto';
import { logger } from '~/lib/log.ts';
import { fetchText, FetchTimeoutError, jsonOf } from '~/lib/fetch.ts';
import type { MediaArt } from '~/http/media-art.ts';

const log = logger('plex');

/**
 * The Plex Media Server, and nothing else: one place that knows its address
 * and its token, and every request made to it.
 *
 * ## Tokens
 *
 * PLEX_TOKEN is the account: it outlives everything and opens every library.
 * It goes to the server and to plex.tv, and nowhere else. Anything that
 * leaves this backend as plain text — a command to a player, a link handed to
 * a Mac — carries a transient token from the server's `/security/token`
 * instead, which stops working on its own.
 *
 * A player is just an address, one the server heard in an unauthenticated
 * GDM broadcast any host on the LAN can send, or one plex.tv lists, and it is
 * spoken to in plain HTTP. `headers()` therefore takes the token as an
 * argument rather than defaulting to one, so that every call site has to say
 * which it sends.
 */

export const TIMEOUT_MS = 8_000;
/** ratingKeys and section keys are integers; nothing else is ever sent upstream. */
export const ID_RE = /^\d{1,12}$/;
export const MACHINE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * How long a transient token is reused before another is asked for.
 *
 * The server's are good for two days. This is much shorter than that, and
 * long enough that following what a player is doing — a question every few
 * seconds — does not mean a token request every few seconds too.
 */
const TOKEN_REUSE_MS = 10 * 60_000;

/** What each shape of artwork is resized to, by Plex, before it is fetched. */
const ART_SIZE = { poster: [320, 480], square: [240, 240], wide: [960, 540], face: [160, 160], still: [320, 180] } as const;
export type ArtShape = keyof typeof ART_SIZE;

export interface PlexEnv {
  url: string;
  token: string;
  enabled: boolean;
}

/** Plex's metadata, only the fields used here. */
export interface PlexMetadata {
  ratingKey?: string;
  key?: string;
  /** The library it is in, where a listing spans libraries: on deck, recently added, search. */
  librarySectionID?: number | string;
  type?: string;
  subtype?: string;
  title?: string;
  parentTitle?: string;
  grandparentTitle?: string;
  parentRatingKey?: string;
  grandparentRatingKey?: string;
  parentIndex?: number;
  index?: number;
  year?: number;
  thumb?: string;
  parentThumb?: string;
  grandparentThumb?: string;
  composite?: string;
  /** The wide picture behind a title; an episode or season carries its show's. */
  art?: string;
  parentArt?: string;
  grandparentArt?: string;
  summary?: string;
  parentSummary?: string;
  tagline?: string;
  studio?: string;
  contentRating?: string;
  rating?: number;
  audienceRating?: number;
  ratingImage?: string;
  audienceRatingImage?: string;
  duration?: number;
  viewOffset?: number;
  viewCount?: number;
  leafCount?: number;
  viewedLeafCount?: number;
  childCount?: number;
  playlistType?: string;
  playQueueItemID?: number;
  /** In `/status/sessions`. */
  sessionKey?: string;
  Player?: PlexSessionPlayer;
  User?: { title?: string };
  Session?: { id?: string; location?: string };
  TranscodeSession?: { videoDecision?: string; audioDecision?: string; height?: number };
  Genre?: { tag?: string }[];
  Director?: { tag?: string }[];
  Role?: { tag?: string; role?: string; thumb?: string }[];
  Media?: PlexMedia[];
  /** Intro and credits, when asked for with includeMarkers. Offsets in ms. */
  Marker?: { type?: string; startTimeOffset?: number; endTimeOffset?: number }[];
  /** With includeChapters. Offsets in ms; `tag` is the chapter's name, when it has one. */
  Chapter?: { tag?: string; index?: number; startTimeOffset?: number; endTimeOffset?: number; thumb?: string }[];
  /** With includeExtras. */
  Extras?: { Metadata?: PlexMetadata[] };
  /** With includeOnDeck, on a show. */
  OnDeck?: { Metadata?: PlexMetadata | PlexMetadata[] };
  /**
   * What the title is, as its agent names it: `plex://movie/…` from the
   * current agents, and the other database's own id from the ones before
   * (`com.plexapp.agents.themoviedb://603?lang=en`).
   */
  guid?: string;
  /** An episode's show, named the same way. */
  grandparentGuid?: string;
  /** With includeGuids: the same title in other databases, `tmdb://603`. */
  Guid?: { id?: string }[];
}

export interface PlexMedia {
  videoResolution?: string;
  videoCodec?: string;
  audioCodec?: string;
  audioChannels?: number;
  bitrate?: number;
  Part?: PlexPart[];
}

export interface PlexPart {
  id?: number;
  key?: string;
  /** "sd" when the server has made preview thumbnails for the file. */
  indexes?: string;
  Stream?: PlexStreamRaw[];
}

/** streamType 1 is video, 2 audio, 3 subtitles; a `key` means a file beside the media. */
export interface PlexStreamRaw {
  id?: number;
  streamType?: number;
  key?: string;
  selected?: boolean;
  displayTitle?: string;
  extendedDisplayTitle?: string;
  title?: string;
  language?: string;
  languageCode?: string;
  codec?: string;
  channels?: number;
  colorTrc?: string;
  DOVIPresent?: boolean;
  /** On a subtitle the server found but has not fetched: where it would come from. */
  providerTitle?: string;
  hearingImpaired?: boolean | number | string;
  forced?: boolean | number | string;
}

export interface PlexSessionPlayer {
  machineIdentifier?: string;
  title?: string;
  product?: string;
  platform?: string;
  version?: string;
  state?: string;
  address?: string;
  local?: boolean;
}

export interface PlexDirectory {
  key?: string;
  title?: string;
  type?: string;
  thumb?: string;
  composite?: string;
  /** How many titles are under it, in `firstCharacter`. */
  size?: number | string;
}

export interface MediaContainer {
  size?: number;
  totalSize?: number;
  offset?: number;
  friendlyName?: string;
  machineIdentifier?: string;
  version?: string;
  playQueueID?: number;
  playQueueSelectedItemID?: number;
  /** From `/security/token`. */
  token?: string;
  Metadata?: PlexMetadata[];
  /** From a search for subtitles: streams the server could fetch. */
  Stream?: PlexStreamRaw[];
  Directory?: PlexDirectory[];
  Hub?: { type?: string; title?: string; Metadata?: PlexMetadata[] }[];
  Server?: {
    name?: string;
    host?: string;
    address?: string;
    port?: number | string;
    machineIdentifier?: string;
    product?: string;
    protocol?: string;
  }[];
}

export class PlexServer {
  readonly env: PlexEnv;
  /** Stable per install, so players see one controller rather than a new one per restart. */
  readonly clientId: string;
  readonly #art: MediaArt;
  #machineId: string | null = null;
  #name = 'Plex';
  #version: string | null = null;
  #transient: { token: string; at: number } | null = null;

  constructor(env: PlexEnv, art: MediaArt) {
    this.env = env;
    this.#art = art;
    this.clientId = `navigator-panel-${createHash('sha256').update(env.url).digest('hex').slice(0, 16)}`;
  }

  get name(): string {
    return this.#name;
  }

  get version(): string | null {
    return this.#version;
  }

  /** The server's own identifier. Only after `identity()`. */
  get machineId(): string {
    return this.#machineId ?? '';
  }

  async identity(): Promise<void> {
    if (this.#machineId) return;
    const body = await this.get('/');
    if (!body.machineIdentifier) throw new Error('That does not look like a Plex Media Server');
    this.#machineId = body.machineIdentifier;
    this.#name = body.friendlyName || 'Plex';
    this.#version = body.version ?? null;
  }

  /**
   * Where the server is, as a player must be told: an address the PLAYER can
   * reach, which is why PLEX_URL has to be one.
   */
  where(): { address: string; port: string; protocol: string } {
    const url = new URL(this.env.url);
    return {
      address: url.hostname,
      port: url.port || (url.protocol === 'https:' ? '443' : '80'),
      protocol: url.protocol.replace(':', ''),
    };
  }

  async metadata(id: string, query: Record<string, string> = {}): Promise<PlexMetadata> {
    const body = await this.get(`/library/metadata/${id}`, query);
    const meta = body.Metadata?.[0];
    if (!meta) throw new Error('That is no longer in Plex');
    return meta;
  }

  /**
   * A play queue for one item: what a player is pointed at, and how the
   * episode after this one is found — the way Plex's own apps find it.
   */
  queue(source: { id: string } | { playlist: string }, continuous: boolean, audio = false): Promise<MediaContainer> {
    return this.post('/playQueues', {
      type: audio ? 'audio' : 'video',
      ...('playlist' in source
        ? { playlistID: source.playlist }
        : { uri: `server://${this.machineId}/com.plexapp.plugins.library/library/metadata/${source.id}` }),
      shuffle: '0',
      repeat: '0',
      continuous: continuous ? '1' : '0',
      includeChapters: '1',
    });
  }

  /** The episode after this one, or null when there is none. */
  async after(id: string): Promise<PlexMetadata | null> {
    await this.identity();
    const queue = await this.queue({ id }, true);
    const items = queue.Metadata ?? [];
    const at = items.findIndex((item) => item.playQueueItemID === queue.playQueueSelectedItemID);
    const next = items[(at >= 0 ? at : items.findIndex((item) => item.ratingKey === id)) + 1];
    if (!next || typeof next.ratingKey !== 'string' || !ID_RE.test(next.ratingKey) || next.ratingKey === id) return null;
    return next;
  }

  get(path: string, query: Record<string, string> = {}, timeoutMs = TIMEOUT_MS): Promise<MediaContainer> {
    return this.request('GET', path, query, timeoutMs);
  }

  post(path: string, query: Record<string, string>): Promise<MediaContainer> {
    return this.request('POST', path, query);
  }

  async request(method: string, path: string, query: Record<string, string>, timeoutMs = TIMEOUT_MS): Promise<MediaContainer> {
    const res = await this.raw(method, path, query, {}, timeoutMs);
    if (res.status === 401) throw new Error('Plex refused the token. Check PLEX_TOKEN.');
    if (res.status === 404) throw new Error('That is no longer in Plex');
    if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
    const body = jsonOf<{ MediaContainer?: MediaContainer }>(res);
    if (!body?.MediaContainer) throw new Error('Plex sent something unreadable');
    return body.MediaContainer;
  }

  /**
   * A request whose answer is only its status: setting which subtitles a
   * file plays with, marking something watched. Plex answers those with an
   * empty body, which `request` would call unreadable.
   */
  async send(method: string, path: string, query: Record<string, string>, timeoutMs = TIMEOUT_MS): Promise<void> {
    const res = await this.raw(method, path, query, {}, timeoutMs);
    if (res.status === 401) throw new Error('Plex refused the token. Check PLEX_TOKEN.');
    if (res.status === 404) throw new Error('That is no longer in Plex');
    if (!res.ok) throw new Error(`Plex answered HTTP ${res.status}`);
  }

  async raw(
    method: string,
    path: string,
    query: Record<string, string>,
    extra: Record<string, string> = {},
    timeoutMs = TIMEOUT_MS,
  ): Promise<Awaited<ReturnType<typeof fetchText>>> {
    const url = new URL(path, this.env.url);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    try {
      return await fetchText(
        url.href,
        plexInit({ method, headers: { ...this.headers(this.env.token), ...extra } }),
        timeoutMs,
      );
    } catch (error) {
      throw new Error(`Plex is not answering at ${this.env.url} (${messageOf(error)})`);
    }
  }

  /** A report to the server whose answer does not matter beyond its status. */
  async report(path: string, query: Record<string, string>, as: Record<string, string> = {}): Promise<void> {
    try {
      const res = await this.raw('GET', path, query, as);
      if (!res.ok) log.debug(`Plex answered ${path} with HTTP ${res.status}`);
    } catch (error) {
      log.debug(`Could not report ${path} to Plex: ${messageOf(error)}`);
    }
  }

  /**
   * A token that stops working on its own, for links that leave this backend
   * as plain text. Older servers without `/security/token` get the real one:
   * these links go to a Mac in `controls.ssh`, a host somebody configured by
   * name, not one that announced itself.
   */
  async transientToken(): Promise<string> {
    return (await this.delegationToken()) ?? this.env.token;
  }

  /**
   * A transient token from the server, or null when it will not issue one.
   *
   * Null rather than PLEX_TOKEN: this is what players get, and a player must
   * never be handed the permanent token. A server that answers with the
   * permanent token itself is treated as not issuing one.
   *
   * `fresh` asks for a new one regardless — for starting playback, where the
   * token has to outlast the film rather than the next few seconds.
   */
  async delegationToken(fresh = false): Promise<string | null> {
    const held = this.#transient;
    if (!fresh && held && Date.now() - held.at < TOKEN_REUSE_MS) return held.token;
    try {
      const body = await this.get('/security/token', { type: 'delegation', scope: 'all' });
      if (body.token && body.token !== this.env.token) {
        this.#transient = { token: body.token, at: Date.now() };
        return body.token;
      }
    } catch (error) {
      log.debug(`No transient token from Plex: ${messageOf(error)}`);
    }
    this.#transient = null;
    return null;
  }

  /**
   * A picture on the server, resized by the server, behind an opaque key.
   *
   * Films, shows and episodes come back at poster proportions (2:3) and large
   * enough to fill a poster card; music and libraries stay square.
   *
   * `wide` is the picture behind a title's own page. It fills the screen, but
   * under a scrim and behind everything on it, so it is asked for at half the
   * panel's width: a quarter of the bitmap a full-size one would cost a web
   * view that is killed when it runs out of memory (docs/ROOMOS.md §2), and
   * the softness of the upscale is what a backdrop should have anyway.
   *
   * `path` may also be an https address: Plex keeps a cast member's picture
   * on its own CDN and hands out the link. It still goes through the
   * server's transcoder, so this backend only ever fetches from the server.
   */
  artwork(path: string | undefined, shape: ArtShape = 'square'): string | null {
    if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('https://'))) return null;
    const [width, height] = ART_SIZE[shape];
    const url = new URL('/photo/:/transcode', this.env.url);
    url.searchParams.set('width', String(width));
    url.searchParams.set('height', String(height));
    url.searchParams.set('minSize', '1');
    url.searchParams.set('upscale', '1');
    url.searchParams.set('url', path);
    url.searchParams.set('X-Plex-Token', this.env.token);
    return this.#art.register(url.href);
  }

  /**
   * The frames of a film's preview strip, behind one opaque key that takes a
   * moment in milliseconds (`&n=`). Null when the server has made none.
   *
   * These are the "video preview thumbnails" the server generates when that
   * is turned on for the library: one small frame every couple of seconds,
   * kept in an index beside the file. The server answers for any moment with
   * the nearest frame, so the panel asks for round ones.
   */
  previews(meta: PlexMetadata): string | null {
    for (const media of meta.Media ?? []) {
      for (const part of media.Part ?? []) {
        if (typeof part.id !== 'number' || !(part.indexes ?? '').split(',').includes('sd')) continue;
        const url = new URL(`/library/parts/${part.id}/indexes/sd/`, this.env.url);
        return this.#art.registerSeries(url.href, `?X-Plex-Token=${encodeURIComponent(this.env.token)}`);
      }
    }
    return null;
  }

  /**
   * The headers every Plex request carries.
   *
   * The token is an argument, not a default: `this.env.token` for the server
   * and plex.tv, and a transient token (or null, for none) for anything that
   * is a player.
   */
  headers(token: string | null, target?: string): Record<string, string> {
    return {
      accept: 'application/json',
      ...(token ? { 'X-Plex-Token': token } : {}),
      'X-Plex-Client-Identifier': this.clientId,
      'X-Plex-Product': 'Navigator Panel',
      'X-Plex-Device-Name': 'Navigator Panel',
      'X-Plex-Platform': 'Node.js',
      'X-Plex-Version': '1.0',
      'X-Plex-Provides': 'controller',
      ...(target ? { 'X-Plex-Target-Client-Identifier': target } : {}),
    };
  }
}

/**
 * Every Plex request refuses redirects: a token in a header must not be
 * carried to wherever a server, plex.tv or a player points next.
 */
export function plexInit(init: RequestInit): RequestInit {
  return { ...init, redirect: 'error' };
}

export function messageOf(error: unknown): string {
  if (error instanceof FetchTimeoutError) return 'timed out';
  if (error instanceof Error) return error.name === 'AbortError' ? 'timed out' : error.message;
  return 'unknown error';
}

/** IPv6 literals need brackets in a URL. */
export function hostPart(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
