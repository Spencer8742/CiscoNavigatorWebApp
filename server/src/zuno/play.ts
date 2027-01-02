import { logger } from '~/lib/log.ts';
import { ZUNO_BUNDLE_ID } from '@shared/protocol.ts';
import type { PlexKind, ZunoResult } from '@shared/protocol.ts';
import { hasStream, kindOf } from '~/plex/items.ts';
import { ID_RE, messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexPart, PlexServer } from '~/plex/server.ts';
import type { ZunoDeps } from '~/zuno/client.ts';
import { itemLink, playLink, tmdbLink } from '~/zuno/links.ts';
import type { Seat, ZunoWatcher } from '~/zuno/live.ts';
import { tmdbOf } from '~/zuno/sessions.ts';
import type { Owed } from '~/zuno/starts.ts';

const log = logger('zuno');

/**
 * Sending something to Zuno: which title, with which tracks, by which link.
 *
 * Zuno is not told to play the way a Plex player is. It is handed a link —
 * opened on the Apple TV as an app shortcut is — and does the rest itself:
 * finds the title on the server, picks the copy, resumes where the server
 * says. So everything that can be decided is decided before the link goes:
 *
 *  - WHICH title. A show or a season is not something Zuno's link plays, so
 *    the episode Plex would carry on with is found here and named instead.
 *  - WHICH tracks. Chosen on the server, the way Plex's own apps do when one
 *    is picked before pressing play. Whether Zuno then starts with them is
 *    Zuno's to decide, and has not been seen.
 *  - WHERE from. The link takes no position, so anything but "where the
 *    server has it" is a seek owed to the title once it is playing
 *    (starts.ts).
 *
 * What the Apple TV makes of a link is one of three things — it took it, it
 * refused it, or it never said — and the third is not a failure: some
 * versions of tvOS take a command and leave it unanswered.
 */

/** A stream id as Plex writes one. `0` is "no subtitles". */
export const STREAM_ID_RE = /^\d{1,12}$/;

export type Sent = Extract<ZunoResult, { kind: 'sent' }>;

export interface PlayOptions {
  /** False is "from the beginning": a seek back to the start, owed when the title has a place saved. */
  resume: boolean;
  /** Which of Zuno's two links is written. Left out, it is the asking panel's choice (`seat.how`). */
  via?: 'ratingKey' | 'item';
  audio?: string;
  subtitles?: string;
  /** A seek owed to it whatever `resume` says: for carrying on from another room. */
  owed?: Pick<Owed, 'to' | 'why'>;
}

export class ZunoPlays {
  readonly #server: PlexServer;
  readonly #deps: ZunoDeps;
  readonly #watcher: ZunoWatcher;

  constructor(server: PlexServer, deps: ZunoDeps, watcher: ZunoWatcher) {
    this.#server = server;
    this.#deps = deps;
    this.#watcher = watcher;
  }

  /**
   * Open a link on an Apple TV, waking it first.
   *
   * `say` is what the activity list calls it when the link itself is not to
   * be repeated: a search is somebody's typing. `follow` is for a link that
   * plays something — what comes of it is watched for, and a seek may be
   * owed to it.
   */
  async send(
    seat: Seat,
    link: string,
    options: { say?: string; follow?: { key: string; owed: Pick<Owed, 'to' | 'why'> | null } } = {},
  ): Promise<Sent> {
    await this.wake(seat);
    // Before it goes, so that anything seen while the Apple TV is still
    // making up its mind about an answer counts as coming after.
    const start = options.follow ? this.#watcher.begin(seat, options.follow.key) : null;
    // What is to be pressed after it, where this panel has anything pressed (live.ts `followThrough`).
    const unpress = this.#watcher.followThrough(seat, start);
    let sent: { error: string | null; unsure: boolean };
    try {
      sent = await this.#deps.openUrl(seat.tv.id, link, { id: ZUNO_BUNDLE_ID, name: 'Zuno' });
    } catch (error) {
      sent = { error: messageOf(error), unsure: false };
    }
    const what = options.say ?? link;
    if (sent.error !== null && !sent.unsure) {
      // Nothing went, so there is nothing on the screen to press OK on.
      unpress();
      if (start) this.#watcher.abandon(seat, start);
      this.#watcher.note('problem', seat.id, sent.error);
      throw new Error(sent.error);
    }
    const confirmed = sent.error === null;
    log.info(`Sent ${what} to Zuno on ${seat.tv.name}${confirmed ? '' : ', which did not confirm it'}`);
    this.#watcher.note('link', seat.id, `Sent ${what}${confirmed ? '' : ' — the Apple TV did not confirm it'}`);
    if (start && options.follow) this.#watcher.sent(seat, start, options.follow.owed);
    this.#watcher.poke(this.#watcher.pace.settle);
    return { kind: 'sent', target: seat.id, link, confirmed };
  }

  /** Wake the Apple TV if it is asleep. Not fatal when it will not: what is sent next says so if it matters. */
  async wake(seat: Seat): Promise<void> {
    if (this.#watcher.stateOf(seat.tv.id)?.power !== 'off') return;
    // A bridge that throws is a bridge that did not wake it, and no more fatal than one that says so.
    const problem = await this.#deps.appleTvCommand(seat.tv.id, 'power_on').catch((error: unknown) => messageOf(error));
    if (problem) log.debug(`Waking ${seat.tv.name} before Zuno: ${problem}`);
  }

  /** Wake the Apple TV and bring Zuno to the front. */
  async open(seat: Seat): Promise<void> {
    await this.wake(seat);
    const problem = await this.#deps.openApp(seat.tv.id, ZUNO_BUNDLE_ID).catch((error: unknown) => messageOf(error));
    if (problem) {
      this.#watcher.note('problem', seat.id, problem);
      throw new Error(problem);
    }
    this.#watcher.note('key', seat.id, 'Opened Zuno');
    this.#watcher.poke(this.#watcher.pace.settle);
  }

  /** Play a title from the library: itself, or for a show or a season the episode to carry on with. */
  async play(seat: Seat, id: string, options: PlayOptions): Promise<Sent> {
    // First, always: the server's identifier goes into a play queue's address
    // and into an item link, and it is empty until it has been asked for.
    await this.#server.identity();
    const { key, meta } = await this.#pick(id);
    await this.choose(meta, options, null);
    const link = this.#link(key, options.via ?? (seat.how.item ? 'item' : 'ratingKey'));
    // With nothing to go back from, "from the beginning" is what it will do anyway.
    const saved = typeof meta.viewOffset === 'number' && meta.viewOffset > 0;
    const owed = options.owed ?? (!options.resume && saved ? { to: 0, why: 'beginning' as const } : null);
    return this.#start(seat, key, link, owed);
  }

  /**
   * Start what is already playing again, where it was: for a track chosen on
   * the server to take. When a seek is still owed to this very title — it
   * was started a moment ago, and has not been seen to start — that is the
   * place it is owed now too, not wherever it has got to in the meantime.
   */
  async again(seat: Seat, key: string, at: number): Promise<Sent> {
    // The same link it is started with, whichever that is here: the one that plays is the one to send again.
    if (seat.how.item) await this.#server.identity();
    const link = this.#link(key, seat.how.item ? 'item' : 'ratingKey');
    return this.#start(seat, key, link, this.#watcher.owedFor(seat, key) ?? { to: at, why: 'restart' });
  }

  /** Whichever of Zuno's two links for starting a title was asked for. */
  #link(key: string, via: 'ratingKey' | 'item'): string {
    return via === 'item' ? itemLink(this.#server.machineId, key, true) : playLink(key);
  }

  async #start(seat: Seat, key: string, link: string, owed: Pick<Owed, 'to' | 'why'> | null): Promise<Sent> {
    // What is there now is what a new start is told apart from, so it has to
    // be what is there NOW, not what was there a poll ago.
    await this.#watcher.upToDate();
    const sent = await this.send(seat, link, { follow: { key, owed } });
    this.#deps.onChanged?.();
    return sent;
  }

  /** The title to play for what was asked for, and the server's description of it. */
  async #pick(id: string): Promise<{ key: string; meta: PlexMetadata }> {
    const meta = await this.#server.metadata(id, { includeOnDeck: '1' });
    const kind: PlexKind = kindOf(meta.type);
    switch (kind) {
      case 'movie':
      case 'episode':
      case 'clip':
        return { key: id, meta };
      case 'show': {
        // The episode to carry on with is the server's to say; only a show
        // with none — never started, or finished — falls back to a queue.
        const deck = meta.OnDeck?.Metadata;
        const next = (Array.isArray(deck) ? deck : deck ? [deck] : [])
          .find((item) => typeof item.ratingKey === 'string' && ID_RE.test(item.ratingKey));
        const key = next?.ratingKey ?? (await this.#queued(id));
        return { key, meta: await this.#server.metadata(key) };
      }
      case 'season': {
        const key = await this.#queued(id);
        return { key, meta: await this.#server.metadata(key) };
      }
      default:
        throw new Error('Zuno can be sent a film or an episode, not that');
    }
  }

  /** What a play queue of something starts with: how Plex's own apps decide which episode a season plays. */
  async #queued(id: string): Promise<string> {
    const queue = await this.#server.queue({ id }, false);
    const selected = queue.Metadata?.find((item) => item.playQueueItemID === queue.playQueueSelectedItemID)
      ?? queue.Metadata?.[0];
    const key = selected?.ratingKey;
    if (typeof key !== 'string' || !ID_RE.test(key)) throw new Error('Plex did not create a play queue for that');
    return key;
  }

  /**
   * Choose the audio and the subtitles a title plays with, on the server.
   *
   * Every id is checked against what Plex lists for this very title first;
   * nothing a panel sent goes upstream on its say-so. The choice is made on
   * the part that lists the stream — a title with more than one copy has
   * more than one — and "no subtitles", which no part lists, on the part
   * `session` is playing, or the first.
   */
  async choose(meta: PlexMetadata, picks: { audio?: string; subtitles?: string }, session: PlexMetadata | null): Promise<void> {
    const parts = (meta.Media ?? []).flatMap((media) => media.Part ?? []).filter(hasId);
    const playing = session?.Media?.[0]?.Part?.[0]?.id;
    const chosen = new Map<number, Record<string, string>>();
    const pick = (type: 2 | 3, id: string | undefined, param: string): void => {
      if (id === undefined || !STREAM_ID_RE.test(id) || !hasStream(meta, type, id)) return;
      const part = type === 3 && id === '0'
        ? (parts.find((candidate) => candidate.id === playing) ?? parts[0])
        : parts.find((candidate) => (candidate.Stream ?? []).some((s) => s.streamType === type && String(s.id) === id));
      if (part) chosen.set(part.id, { ...(chosen.get(part.id) ?? {}), [param]: id });
    };
    pick(2, picks.audio, 'audioStreamID');
    pick(3, picks.subtitles, 'subtitleStreamID');
    for (const [part, query] of chosen) {
      await this.#server.send('PUT', `/library/parts/${part}`, { ...query, allParts: '1' });
    }
  }

  /**
   * Bring a title's page up without playing it.
   *
   * By its TMDB id when Plex has one for a film or a show — the link Zuno
   * documents for a page — and otherwise by server and rating key. A season
   * or an episode has no page of its own by TMDB id: asked for that way, it
   * is its show's.
   */
  async show(seat: Seat, id: string, via: 'item' | 'tmdb' | undefined): Promise<Sent> {
    if (via !== 'item') {
      const found = await this.#tmdbFor(id, via === 'tmdb');
      if (found) return this.send(seat, tmdbLink(found.media, found.id));
      if (via === 'tmdb') throw new Error('Plex has no TMDB id for that, so Zuno cannot be shown it that way');
    }
    await this.#server.identity();
    return this.send(seat, itemLink(this.#server.machineId, id, false));
  }

  async #tmdbFor(id: string, asked: boolean): Promise<{ media: 'movie' | 'tv'; id: number } | null> {
    const meta = await this.#server.metadata(id, { includeGuids: '1' });
    const kind = kindOf(meta.type);
    if (kind === 'movie' || kind === 'show') {
      const tmdb = tmdbOf(meta);
      return tmdb === null ? null : { media: kind === 'movie' ? 'movie' : 'tv', id: tmdb };
    }
    if (!asked || (kind !== 'season' && kind !== 'episode')) return null;
    const show = kind === 'season' ? meta.parentRatingKey : meta.grandparentRatingKey;
    // Plex's own answer, and still only ever a number in a path.
    if (typeof show !== 'string' || !ID_RE.test(show)) return null;
    const tmdb = tmdbOf(await this.#server.metadata(show, { includeGuids: '1' }));
    return tmdb === null ? null : { media: 'tv', id: tmdb };
  }
}

function hasId(part: PlexPart): part is PlexPart & { id: number } {
  return typeof part.id === 'number' && Number.isSafeInteger(part.id) && part.id >= 0;
}
