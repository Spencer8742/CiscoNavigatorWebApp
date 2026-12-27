import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PLEX_QUERY_MAX, SEERR_KEY_MAX, SEERR_SEASONS_MAX, SEERR_URL_MAX } from '@shared/protocol.ts';
import type {
  SeerrDetails,
  SeerrItem,
  SeerrMedia,
  SeerrRequest,
  SeerrResult,
  SeerrSeason,
  SeerrState,
  SeerrStatus,
} from '@shared/protocol.ts';
import { fetchText, FetchTimeoutError, jsonOf } from '~/lib/fetch.ts';
import type { FetchedText } from '~/lib/fetch.ts';
import { logger } from '~/lib/log.ts';
import type { MediaArt } from '~/http/media-art.ts';
import { summaryOf } from '~/plex/items.ts';
import type { PlexLocated, PlexWanted } from '~/plex/library.ts';

const log = logger('seerr');

/**
 * Seerr on the panel: find a film or a show that is not in the library, and
 * ask for it.
 *
 * Seerr is the request manager that came of Overseerr and Jellyseerr, and it
 * speaks their API: `/api/v1`, an API key in `X-Api-Key`. It looks titles up
 * at TMDB, knows — from its own scans — which of them the Plex server
 * already has, and hands a request on to Radarr or Sonarr.
 *
 * ## What the panel is told
 *
 * A title's TMDB number, its name, where it stands, and pictures behind an
 * opaque key (`MediaArt`). Never Seerr's address in a search answer, and
 * never the key anywhere: Settings shows the address to whoever connected it
 * and that is all.
 *
 * ## Where the connection comes from
 *
 * `SEERR_URL` and `SEERR_API_KEY` in the server's `.env`, or — the one place
 * in this app a panel types in a credential — Settings. Like the devices
 * Settings adds (config/setup.ts), the typed address is kept only once it
 * has answered one harmless question the way a Seerr does (`/api/v1/status`,
 * asked with no key and no redirect followed), and then taken the key. What
 * is kept lives beside the config, readable by this process alone. The file
 * wins: with both, `.env` is used and Settings can only look.
 *
 * ## Who is asking
 *
 * A request made with the API key is made as the account that owns Seerr,
 * which usually means it is approved the moment it is made. That is why a
 * panel can have requests turned off (`plexRequests`): a wall is not a
 * person, and anybody in the hallway is the owner as far as Seerr can tell.
 *
 * ## What is "in Plex"
 *
 * Seerr's word first — its own status for the title — and then the Plex
 * server's, asked directly (`PlexLibrary.locate`), because Seerr only knows
 * what its last scan saw. A title either of them has is marked, and the one
 * Plex itself has can be opened.
 */

/** TMDB lookups go through Seerr, and a cold one takes a while. */
const TIMEOUT_MS = 15_000;
/** One question to an address somebody typed: answer soon or not at all. */
const PROBE_MS = 6_000;
/** A page of search results is tens of kilobytes; a show with every season, a few hundred. */
const MAX_BYTES = 4 * 1024 * 1024;
/** How many of each kind a search shows: the same as the library's own. */
const SEARCH_EACH = 12;
/** TMDB's numbers are well under this; nothing else is ever put in a path. */
const ID_MAX = 1_000_000_000;
/** What Seerr answers on when nobody says otherwise. */
const DEFAULT_PORT = 5055;
/** TMDB's own picture host, which is where Seerr's web page gets them too. */
const IMAGES = 'https://image.tmdb.org/t/p';
const POSTER = 'w342';
const BACKDROP = 'w780';
/** A picture's name as TMDB writes one. Anything else is not put in an address. */
const IMAGE_RE = /^\/[A-Za-z0-9_-]{1,64}\.(?:jpg|jpeg|png|webp)$/;
/** An API key is printable and has no spaces. Seerr's own are 68 characters. */
const KEY_RE = new RegExp(`^[\\x21-\\x7e]{8,${SEERR_KEY_MAX}}$`);
const VERSION_RE = /^[\w.+-]{1,40}$/;
const NAME_MAX = 60;
const MESSAGE_MAX = 200;

/** Seerr's MediaStatus. 1 is "unknown" and 7 "deleted": both mean nobody has it. */
const STATUS: Record<number, SeerrState> = { 2: 'pending', 3: 'processing', 4: 'partial', 5: 'available' };
const BLOCKLISTED = 6;
/** Seerr's MediaRequestStatus. */
const REQUEST_PENDING = 1;
const REQUEST_DECLINED = 3;
const REQUEST_COMPLETED = 5;

/** Strongest last: what a season is when two sources disagree. */
const RANK: readonly SeerrState[] = ['none', 'pending', 'processing', 'partial', 'available'];

export interface SeerrEnv {
  url: string;
  apiKey: string;
  enabled: boolean;
}

/** What the Plex side answers for Seerr. `PlexClient` is one. */
export interface SeerrPlex {
  /** Which of some titles are on the server. `libraries` is as the panel sent it. */
  locate(wanted: readonly PlexWanted[], query: string | null, libraries: unknown): Promise<Map<string, PlexLocated>>;
  /** How many episodes of each season of a show are there. */
  seasons(show: string): Promise<Map<number, number>>;
}

export interface SeerrDeps {
  art: MediaArt;
  /** Where a connection made in Settings is kept. */
  file: string;
  plex?: SeerrPlex;
  /** Told when a Seerr is connected or forgotten: the panels' health changes. */
  onChange?: () => void;
}

interface Link {
  url: string;
  apiKey: string;
}

/** Seerr's record of a title, only the fields used here. */
interface RawMediaInfo {
  status?: number;
  ratingKey?: string | null;
  seasons?: { seasonNumber?: number; status?: number }[];
  requests?: { status?: number; is4k?: boolean; seasons?: { seasonNumber?: number; status?: number }[] }[];
}

/** A film or a show as Seerr describes one, in a search and on its own. */
interface RawTitle {
  id?: number;
  mediaType?: string;
  title?: string;
  name?: string;
  releaseDate?: string;
  firstAirDate?: string;
  posterPath?: string | null;
  backdropPath?: string | null;
  overview?: string;
  tagline?: string;
  voteAverage?: number;
  runtime?: number;
  status?: string;
  genres?: { name?: string }[];
  seasons?: { seasonNumber?: number; episodeCount?: number; name?: string }[];
  mediaInfo?: RawMediaInfo | null;
}

export class SeerrClient {
  readonly #deps: SeerrDeps;
  /** From `.env`. Wins over what Settings stored. */
  readonly #env: Link | null;
  #stored: Link | null = null;

  constructor(env: SeerrEnv, deps: SeerrDeps) {
    this.#deps = deps;
    this.#env = env.enabled ? { url: env.url, apiKey: env.apiKey } : null;
  }

  /** There is a Seerr to ask. Not whether it answers. */
  get enabled(): boolean {
    return this.#link !== null;
  }

  /** Where it is, for the log. Null when there is none. */
  get url(): string | null {
    return this.#link?.url ?? null;
  }

  get source(): 'env' | 'settings' | null {
    return this.#env ? 'env' : this.#stored ? 'settings' : null;
  }

  get #link(): Link | null {
    return this.#env ?? this.#stored;
  }

  /** Read what Settings stored, once, at startup. A missing file is the usual case. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#deps.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Could not read ${this.#deps.file} (${(error as NodeJS.ErrnoException).code ?? 'unreadable'}). Connect Seerr again in Settings.`);
      }
      return;
    }
    try {
      const given = (JSON.parse(text) ?? {}) as Record<string, unknown>;
      this.#stored = { url: addressesOf(given['url'])[0] as string, apiKey: keyOf(given['apiKey']) };
    } catch {
      log.warn(`${this.#deps.file} does not hold a Seerr address and key. Connect Seerr again in Settings.`);
    }
  }

  /** Answer a panel request, or throw with a sentence meant for the panel. */
  async handle(req: SeerrRequest): Promise<SeerrResult> {
    switch (req?.kind) {
      case 'status':
        return { kind: 'status', status: await this.status() };
      case 'connect':
        return { kind: 'status', status: await this.#connect(req.url, req.apiKey) };
      case 'disconnect':
        return { kind: 'status', status: await this.#disconnect() };
      case 'search':
        if (typeof req.query !== 'string') throw new Error('Nothing to search for');
        return this.#search(this.#need(), req.query, req.libraries);
      case 'details':
        return {
          kind: 'details',
          details: await this.#details(this.#need(), idOf(req.id), mediaOf(req.media), req.libraries),
        };
      case 'request':
        return this.#request(this.#need(), idOf(req.id), mediaOf(req.media), req.seasons, req.libraries);
      default:
        throw new Error('Unknown Seerr request');
    }
  }

  #need(): Link {
    const link = this.#link;
    if (!link) throw new Error('Seerr is not connected. Add it in Settings, under Plex.');
    return link;
  }

  /* ── The connection ──────────────────────────────────────────────────── */

  /** Whether there is a Seerr and whether it answers, asked now. */
  async status(): Promise<SeerrStatus> {
    const link = this.#link;
    const source = this.source;
    if (!link) return { configured: false, source, url: null, ok: false, version: null, user: null, error: null };
    try {
      const { version, user } = await this.#probe(link);
      return { configured: true, source, url: link.url, ok: true, version, user, error: null };
    } catch (error) {
      return { configured: true, source, url: link.url, ok: false, version: null, user: null, error: wordsOf(error) };
    }
  }

  /**
   * Connect the Seerr at an address somebody typed.
   *
   * A bare name or number is tried where Seerr usually is — its own port,
   * then the ports a reverse proxy would have it on — because a wall panel's
   * keyboard is no place to type a scheme and a port. Each is asked one
   * thing, with no key; the first that answers as Seerr is then given the
   * key, and kept only if it takes it.
   */
  async #connect(rawUrl: unknown, rawKey: unknown): Promise<SeerrStatus> {
    if (this.#env) throw new Error('Seerr is set in the server’s .env file (SEERR_URL), which wins. Change it there.');
    const candidates = addressesOf(rawUrl);
    const apiKey = keyOf(rawKey);
    let problem: unknown = null;
    for (const url of candidates) {
      let version: string;
      try {
        version = await this.#version(url);
      } catch (error) {
        problem ??= error;
        continue;
      }
      // It is a Seerr. Whatever happens now is about the key, and is said.
      const user = await this.#owner({ url, apiKey });
      this.#stored = { url, apiKey };
      await this.#save();
      log.info(`Seerr connected from Settings: ${url} (version ${version})`);
      this.#deps.onChange?.();
      return { configured: true, source: 'settings', url, ok: true, version, user, error: null };
    }
    throw problem instanceof Error ? problem : new Error('Nothing answered there');
  }

  async #disconnect(): Promise<SeerrStatus> {
    if (this.#env) throw new Error('Seerr is set in the server’s .env file (SEERR_URL). Remove it there.');
    if (this.#stored) {
      this.#stored = null;
      await rm(this.#deps.file, { force: true });
      log.info('Seerr disconnected from Settings');
      this.#deps.onChange?.();
    }
    return this.status();
  }

  /** Written then renamed, so a crash mid-write cannot leave half a key; readable by this process alone. */
  async #save(): Promise<void> {
    const file = this.#deps.file;
    const tmp = `${file}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(this.#stored, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  }

  async #probe(link: Link): Promise<{ version: string; user: string | null }> {
    const version = await this.#version(link.url);
    return { version, user: await this.#owner(link) };
  }

  /**
   * Whether a Seerr answers at an address, by the one thing it tells anybody:
   * its version. No key is sent — it is not yet known what is there — and no
   * redirect is followed, so the question goes where it was addressed and
   * nowhere else. Nothing the address answers is repeated to the panel.
   */
  async #version(url: string): Promise<string> {
    let res: FetchedText;
    try {
      res = await fetchText(
        `${url}/api/v1/status`,
        { headers: { accept: 'application/json' }, redirect: 'manual' },
        PROBE_MS,
        MAX_BYTES,
      );
    } catch (error) {
      throw new Error(`Seerr is not answering (${reasonOf(error)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new Error(
        'That address sends browsers on to another one. Enter the address Seerr itself answers at — starting with https:// if that is where it is.',
      );
    }
    const version = res.ok ? jsonOf<{ version?: unknown }>(res)?.version : undefined;
    if (typeof version !== 'string' || !VERSION_RE.test(version)) {
      throw new Error(`Something answered, but not the way Seerr does${res.ok ? '' : ` (HTTP ${res.status})`}`);
    }
    return version;
  }

  /** Whose key it is. Throws when Seerr does not take it. */
  async #owner(link: Link): Promise<string | null> {
    const me = await this.#get<Record<string, unknown>>(link, '/auth/me');
    for (const field of ['displayName', 'username', 'plexUsername', 'jellyfinUsername']) {
      const name = me[field];
      if (typeof name === 'string' && clean(name, NAME_MAX)) return clean(name, NAME_MAX);
    }
    return null;
  }

  /* ── Asking Seerr ────────────────────────────────────────────────────── */

  /**
   * One request, with the key. Redirects are refused rather than followed: a
   * key in a header must not be carried to wherever the answer points.
   */
  async #ask(link: Link, method: 'GET' | 'POST', path: string, body?: unknown): Promise<FetchedText> {
    try {
      return await fetchText(
        `${link.url}/api/v1${path}`,
        {
          method,
          headers: {
            accept: 'application/json',
            'X-Api-Key': link.apiKey,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
        },
        TIMEOUT_MS,
        MAX_BYTES,
      );
    } catch (error) {
      throw new Error(`Seerr is not answering (${reasonOf(error)})`);
    }
  }

  async #get<T>(link: Link, path: string): Promise<T> {
    const res = await this.#ask(link, 'GET', path);
    // Seerr answers a key it does not know with 403, not 401: without one it
    // has nobody to be, and nobody may do nothing.
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Seerr refused the API key. ${this.#env ? 'Check SEERR_API_KEY.' : 'Check it in Seerr’s settings, under General.'}`);
    }
    if (res.status === 404) throw new Error('Seerr does not know that title');
    if (!res.ok) throw new Error(saidBy(res) ?? `Seerr answered HTTP ${res.status}`);
    const body = jsonOf<T>(res);
    if (body === null || typeof body !== 'object') throw new Error('Seerr sent something unreadable');
    return body;
  }

  /* ── Search ──────────────────────────────────────────────────────────── */

  /**
   * Every film and show that matches, a shelf of each.
   *
   * People are left out — there is nothing to request of one — and so is
   * anything on Seerr's blocklist, which is its owner saying not to offer it.
   */
  async #search(link: Link, raw: string, libraries: unknown): Promise<SeerrResult> {
    const query = raw.replace(/\s+/g, ' ').trim().slice(0, PLEX_QUERY_MAX);
    if (query.length < 2) return { kind: 'search', sections: [] };
    const body = await this.#get<{ results?: RawTitle[] }>(link, `/search?query=${strict(query)}&page=1`);

    const found: { raw: RawTitle; media: SeerrMedia }[] = [];
    const count: Record<SeerrMedia, number> = { movie: 0, tv: 0 };
    for (const result of Array.isArray(body.results) ? body.results : []) {
      const media = result?.mediaType;
      if (media !== 'movie' && media !== 'tv') continue;
      if (!validId(result.id) || !titleOf(result, media)) continue;
      if (result.mediaInfo?.status === BLOCKLISTED) continue;
      if (count[media] >= SEARCH_EACH) continue;
      count[media]++;
      found.push({ raw: result, media });
    }

    const located = await this.#locate(found.map((entry) => wantedOf(entry.raw, entry.media)), query, libraries);
    const shelf = (media: SeerrMedia): SeerrItem[] =>
      found.filter((entry) => entry.media === media)
        .map((entry) => this.#item(entry.raw, media, located.get(`${media}:${entry.raw.id}`)));
    const sections: { title: string; items: SeerrItem[] }[] = [];
    const movies = shelf('movie');
    if (movies.length) sections.push({ title: 'Request a movie', items: movies });
    const shows = shelf('tv');
    if (shows.length) sections.push({ title: 'Request a TV show', items: shows });
    return { kind: 'search', sections };
  }

  async #locate(wanted: PlexWanted[], query: string | null, libraries: unknown): Promise<Map<string, PlexLocated>> {
    if (!this.#deps.plex || wanted.length === 0) return new Map();
    try {
      return await this.#deps.plex.locate(wanted, query, libraries);
    } catch (error) {
      log.debug('Could not ask Plex what it has:', error);
      return new Map();
    }
  }

  #item(raw: RawTitle, media: SeerrMedia, located: PlexLocated | undefined): SeerrItem {
    return {
      id: raw.id as number,
      media,
      title: titleOf(raw, media),
      year: yearOf(media === 'movie' ? raw.releaseDate : raw.firstAirDate),
      art: this.#picture(raw.posterPath, POSTER),
      backdrop: this.#picture(raw.backdropPath, BACKDROP),
      summary: summaryOf({ ...(typeof raw.overview === 'string' ? { summary: raw.overview } : {}) }),
      state: withPlex(stateOf(raw.mediaInfo), media, located !== undefined),
      plex: located?.item ?? null,
    };
  }

  /** A TMDB picture behind an opaque key, or null when the name is not one. */
  #picture(path: unknown, size: string): string | null {
    if (typeof path !== 'string' || !IMAGE_RE.test(path)) return null;
    return this.#deps.art.register(`${IMAGES}/${size}${path}`);
  }

  /* ── A title's page ──────────────────────────────────────────────────── */

  async #details(link: Link, id: number, media: SeerrMedia, libraries: unknown): Promise<SeerrDetails> {
    const raw = await this.#get<RawTitle>(link, `/${media}/${id}`);
    raw.id = id;
    const title = titleOf(raw, media);
    if (!title) throw new Error('Seerr does not know that title');

    // Asked for by name as well as by Seerr's own key for it: a title Seerr
    // has not scanned yet is found by what it is called.
    const located = (await this.#locate([wantedOf(raw, media)], title, libraries)).get(`${media}:${id}`);
    const item = this.#item(raw, media, located);

    const facts: string[] = [];
    let seasons: SeerrSeason[] = [];
    if (media === 'movie') {
      if (typeof raw.runtime === 'number' && raw.runtime > 0) facts.push(lengthOf(raw.runtime));
    } else {
      const here = located?.item && this.#deps.plex ? await this.#deps.plex.seasons(located.item.id).catch(() => null) : null;
      seasons = seasonsOf(raw, here);
      if (seasons.length) facts.push(`${seasons.length} season${seasons.length === 1 ? '' : 's'}`);
      const status = typeof raw.status === 'string' ? clean(raw.status, 30) : '';
      if (status) facts.push(status);
      item.state = showState(item.state, seasons);
    }

    const genres: string[] = [];
    for (const genre of Array.isArray(raw.genres) ? raw.genres : []) {
      const name = typeof genre?.name === 'string' ? clean(genre.name, 30) : '';
      if (name && genres.length < 4) genres.push(name);
    }

    return {
      item,
      tagline: typeof raw.tagline === 'string' ? clean(raw.tagline, 160) || null : null,
      facts,
      ratings: typeof raw.voteAverage === 'number' && raw.voteAverage > 0
        ? [{ source: 'TMDB', value: raw.voteAverage.toFixed(1) }]
        : [],
      genres,
      seasons,
    };
  }

  /* ── Requesting ──────────────────────────────────────────────────────── */

  /**
   * Ask for a title.
   *
   * A show is asked for by season, and the seasons are always named: a
   * request for a show that names none is refused here, not sent as "all of
   * it". Twenty seasons should be something somebody chose, not what one
   * press does. Seerr leaves out, of the ones named, those it has or has
   * been asked for already.
   *
   * Seerr says why when it will not — a quota, a duplicate, a title its
   * owner has blocked — and that is passed on as it said it.
   */
  async #request(link: Link, id: number, media: SeerrMedia, rawSeasons: unknown, libraries: unknown): Promise<SeerrResult> {
    const body: Record<string, unknown> = { mediaType: media, mediaId: id };
    if (media === 'tv') body['seasons'] = seasonListOf(rawSeasons);

    const res = await this.#ask(link, 'POST', '/request', body);
    if (res.status === 202) throw new Error(saidBy(res) ?? 'Every season of that is in Plex or has been requested already');
    if (res.status === 401) throw new Error('Seerr refused the API key');
    if (res.status === 409) throw new Error(saidBy(res) ?? 'That has already been requested');
    if (!res.ok) throw new Error(saidBy(res) ?? `Seerr would not take the request (HTTP ${res.status})`);

    const made = jsonOf<{ status?: unknown }>(res);
    const state: SeerrState = made?.status === REQUEST_PENDING ? 'pending' : 'processing';
    log.info(`Requested ${media} ${id} from Seerr (${state === 'pending' ? 'waiting for approval' : 'approved'})`);

    // The page as it now stands. The request is made either way, so a second
    // question that goes unanswered is not a failure of the first.
    let details: SeerrDetails | null = null;
    try {
      details = await this.#details(link, id, media, libraries);
      // Seerr can answer this before it has finished writing the request down.
      if (details.item.state === 'none') details.item.state = state;
    } catch (error) {
      log.debug('Requested, but could not read the title again:', error);
    }
    return { kind: 'requested', state, details };
  }
}

/* ── What a panel sent ─────────────────────────────────────────────────── */

function idOf(raw: unknown): number {
  if (!validId(raw)) throw new Error('Not a title Seerr knows');
  return raw;
}

function validId(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw < ID_MAX;
}

function mediaOf(raw: unknown): SeerrMedia {
  if (raw !== 'movie' && raw !== 'tv') throw new Error('Not a film or a show');
  return raw;
}

/** The seasons a request names: whole numbers from 1, each once. */
function seasonListOf(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length > SEERR_SEASONS_MAX) throw new Error('Choose which seasons to request');
  const out: number[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1 || entry > 9_999) {
      throw new Error('Choose which seasons to request');
    }
    if (!out.includes(entry)) out.push(entry);
  }
  if (out.length === 0) throw new Error('Choose which seasons to request');
  return out.sort((a, b) => a - b);
}

/**
 * The addresses a typed one could mean, most likely first.
 *
 * With a scheme it means what it says. Without one, a port settles it; with
 * neither, it is Seerr's own port, or wherever a reverse proxy has it.
 */
function addressesOf(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Enter the address of Seerr');
  const text = raw.trim();
  if (text.length > SEERR_URL_MAX) throw new Error('That address is too long');
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const one = (address: string): { url: URL; port: boolean } => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      throw new Error('That is not an address');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('The address has to start with http:// or https://');
    }
    if (url.username || url.password) throw new Error('Leave the user name and password out of the address');
    if (url.search || url.hash) throw new Error('Leave everything after the address out: no “?” and no “#”');
    if (!url.hostname) throw new Error('That is not an address');
    return { url, port: url.port !== '' };
  };
  const hrefOf = (url: URL): string => `${url.origin}${url.pathname.replace(/\/+$/, '')}`;

  const first = one(schemed ? text : `http://${text}`);
  if (schemed || first.port) return [hrefOf(first.url)];
  const host = first.url.host;
  const path = first.url.pathname.replace(/\/+$/, '');
  return [`http://${host}:${DEFAULT_PORT}${path}`, `https://${host}${path}`, `http://${host}${path}`];
}

function keyOf(raw: unknown): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!KEY_RE.test(key)) throw new Error('That does not look like a Seerr API key. It is in Seerr’s settings, under General.');
  return key;
}

/* ── What Seerr said ───────────────────────────────────────────────────── */

function titleOf(raw: RawTitle, media: SeerrMedia): string {
  const title = media === 'movie' ? raw.title : raw.name;
  return typeof title === 'string' ? clean(title, 200) : '';
}

function yearOf(date: unknown): number | null {
  const match = typeof date === 'string' ? /^(\d{4})-/.exec(date) : null;
  return match ? Number(match[1]) : null;
}

function stateOf(info: RawMediaInfo | null | undefined): SeerrState {
  return (typeof info?.status === 'number' ? STATUS[info.status] : undefined) ?? 'none';
}

function wantedOf(raw: RawTitle, media: SeerrMedia): PlexWanted {
  const key = raw.mediaInfo?.ratingKey;
  return {
    id: raw.id as number,
    media,
    title: titleOf(raw, media),
    year: yearOf(media === 'movie' ? raw.releaseDate : raw.firstAirDate),
    key: typeof key === 'string' && key ? key : null,
  };
}

/**
 * Where a title stands once Plex has been asked too.
 *
 * Seerr saying it is there is believed as it stands. A title only Plex knows
 * of is there: a film wholly, and a show at least in part — "available"
 * until its seasons are counted, and "partial" when more of it is on its way.
 */
function withPlex(state: SeerrState, media: SeerrMedia, inPlex: boolean): SeerrState {
  if (!inPlex || state === 'available' || state === 'partial') return state;
  if (media === 'movie' || state === 'none') return 'available';
  return 'partial';
}

function stronger(a: SeerrState, b: SeerrState): SeerrState {
  return RANK.indexOf(a) >= RANK.indexOf(b) ? a : b;
}

/**
 * A show's seasons, each with where it stands.
 *
 * Three things say so and the strongest wins: Seerr's record of the season,
 * a request somebody has made that names it, and how many of its episodes
 * the Plex server has (`here`, by season number). Specials are not listed —
 * Seerr does not take requests for them unless told to — and neither is a
 * season nothing has been announced for.
 */
function seasonsOf(raw: RawTitle, here: Map<number, number> | null): SeerrSeason[] {
  const states = new Map<number, SeerrState>();
  const note = (number: unknown, state: SeerrState): void => {
    if (typeof number !== 'number') return;
    states.set(number, stronger(states.get(number) ?? 'none', state));
  };
  const info = raw.mediaInfo;
  for (const season of Array.isArray(info?.seasons) ? info.seasons : []) {
    note(season?.seasonNumber, (typeof season?.status === 'number' ? STATUS[season.status] : undefined) ?? 'none');
  }
  for (const request of Array.isArray(info?.requests) ? info.requests : []) {
    if (!request || request.is4k === true) continue;
    if (request.status === REQUEST_DECLINED || request.status === REQUEST_COMPLETED) continue;
    for (const season of Array.isArray(request.seasons) ? request.seasons : []) {
      const status = typeof season?.status === 'number' ? season.status : request.status;
      if (status === REQUEST_DECLINED || status === REQUEST_COMPLETED) continue;
      note(season?.seasonNumber, status === REQUEST_PENDING ? 'pending' : 'processing');
    }
  }

  const out: SeerrSeason[] = [];
  for (const season of Array.isArray(raw.seasons) ? raw.seasons : []) {
    const number = season?.seasonNumber;
    const episodes = season?.episodeCount;
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > 9_999) continue;
    if (typeof episodes !== 'number' || !Number.isInteger(episodes) || episodes < 1) continue;
    if (out.some((entry) => entry.number === number)) continue;
    const have = here?.get(number) ?? 0;
    const plex: SeerrState = have <= 0 ? 'none' : have >= episodes ? 'available' : 'partial';
    out.push({
      number,
      title: (typeof season.name === 'string' && clean(season.name, 60)) || `Season ${number}`,
      episodes,
      state: stronger(states.get(number) ?? 'none', plex),
    });
    if (out.length >= SEERR_SEASONS_MAX) break;
  }
  return out.sort((a, b) => a.number - b.number);
}

/** A show is what its seasons are: all there, some there, or whatever Seerr said. */
function showState(state: SeerrState, seasons: readonly SeerrSeason[]): SeerrState {
  if (seasons.length === 0) return state;
  if (seasons.every((season) => season.state === 'available')) return 'available';
  if (seasons.some((season) => season.state === 'available' || season.state === 'partial')) return 'partial';
  return state;
}

function lengthOf(minutes: number): string {
  const whole = Math.round(minutes);
  const hours = Math.floor(whole / 60);
  const rest = whole % 60;
  return hours === 0 ? `${rest} min` : rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** One line of plain text, no longer than it is drawn. */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Why Seerr would not, in its own words: its errors carry a `message`, its refusals an `error`. */
function saidBy(res: FetchedText): string | null {
  const body = jsonOf<{ message?: unknown; error?: unknown }>(res);
  for (const said of [body?.message, body?.error]) {
    if (typeof said === 'string' && clean(said, MESSAGE_MAX)) return `Seerr: ${clean(said, MESSAGE_MAX)}`;
  }
  return null;
}

/**
 * A search as Seerr takes one. It checks every request against its API
 * description, which allows no reserved character in a query unescaped —
 * `encodeURIComponent` leaves five of them alone.
 */
function strict(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function wordsOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Seerr did not answer';
}

/** Why a request did not get there, in a few words. `fetch` says only "fetch failed"; the reason is underneath. */
function reasonOf(error: unknown): string {
  if (error instanceof FetchTimeoutError) return 'timed out';
  if (!(error instanceof Error)) return 'unknown error';
  // Tried at more than one address, the failures come as a list: the first says it.
  const outer = (error as { cause?: unknown }).cause;
  const cause = Array.isArray((outer as { errors?: unknown })?.errors) ? (outer as { errors: unknown[] }).errors[0] : outer;
  const code = typeof (cause as { code?: unknown })?.code === 'string' ? (cause as { code: string }).code : '';
  switch (code) {
    case 'ECONNREFUSED': return 'nothing is listening there';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'no such name';
    case 'EHOSTUNREACH': case 'ENETUNREACH': case 'EHOSTDOWN': return 'cannot be reached';
    case 'ECONNRESET': case 'UND_ERR_SOCKET': return 'the connection was dropped';
    case 'UND_ERR_CONNECT_TIMEOUT': case 'ETIMEDOUT': return 'timed out';
    default: break;
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return 'its certificate is not trusted';
  if (cause instanceof Error && /redirect/i.test(cause.message)) return 'it sends requests on to another address';
  if (cause instanceof Error && /bad port/i.test(cause.message)) return 'that port is not one a web page can be on';
  if (cause instanceof Error && /SSL|TLS|wrong version/i.test(cause.message)) return 'it does not speak HTTPS there';
  return error.name === 'AbortError' ? 'timed out' : 'no answer';
}
