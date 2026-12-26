import { PLEX_PAGE, PLEX_QUERY_MAX } from '@shared/protocol.ts';
import type { PlexDetails, PlexFilter, PlexItem, PlexKind, PlexLetter, PlexResult, PlexSort } from '@shared/protocol.ts';
import { logger } from '~/lib/log.ts';
import { ID_RE } from '~/plex/server.ts';
import type { MediaContainer, PlexMetadata, PlexServer } from '~/plex/server.ts';
import { AUDIO, detailsOf, itemsOf, kindOf, libraryOf } from '~/plex/items.ts';
import type { ArtOf } from '~/plex/items.ts';

const log = logger('plex');

/**
 * Browsing a Plex library.
 *
 * Plain PMS REST with `Accept: application/json`. Nothing is cached: like the
 * Sonos browser, the panel never disagrees with Plex about what exists.
 * Artwork goes through `MediaArt`, so the panel gets an opaque key and never
 * sees the server's address or its token.
 *
 * Music is not offered. The page is for watching; music lives on the Sonos
 * screens.
 */

const LIBRARY_TYPES = new Set(['movie', 'show']);
/** How many a shelf on the front page holds. */
const SHELF = 20;
/** A rail is the alphabet and a few more; a library in another script has more first characters than fit one. */
const LETTERS_MAX = 64;
/** One character, or a pair that is one (a surrogate, a digraph Plex groups by). */
const LETTER_MAX = 4;
/**
 * How many shelves' worth is asked for when a panel has left libraries off,
 * so that a shelf is still a shelf once theirs are taken out.
 */
const FILTERED_REACH = 4;
/** How many of each kind a search shows. A wall panel is not a results page. */
const SEARCH_EACH = 12;

/** What a search hub is called on the panel, in the order they are shown. */
const SEARCH_HUBS: [type: string, title: string][] = [
  ['movie', 'Movies'],
  ['show', 'TV Shows'],
  ['episode', 'Episodes'],
  ['collection', 'Collections'],
];

/**
 * Plex's sort keys. A show library sorts by when an EPISODE arrived — a
 * show added years ago with an episode from last night belongs at the top
 * of "recently added", which is what Plex's own apps do.
 */
const SORT: Record<PlexSort, { movie: string; show: string }> = {
  title: { movie: 'titleSort', show: 'titleSort' },
  added: { movie: 'addedAt:desc', show: 'episode.addedAt:desc' },
  released: { movie: 'originallyAvailableAt:desc', show: 'originallyAvailableAt:desc' },
  rating: { movie: 'audienceRating:desc', show: 'audienceRating:desc' },
};

export class PlexLibrary {
  readonly #server: PlexServer;
  readonly #art: ArtOf;

  constructor(server: PlexServer) {
    this.#server = server;
    this.#art = (path, shape) => server.artwork(path, shape);
  }

  /**
   * The front page.
   *
   * `shown` is the libraries the asking panel has, or null for all of them.
   * With some left off, more is asked for than a shelf holds: what was added
   * lately may be mostly a library this panel does not show — a library of
   * trailers fills up daily — and a shelf cut to size first and filtered
   * afterwards would be a short one.
   *
   * `legacy` is a page from before the libraries were links across its top:
   * it finds them as the last section, so that is where they are put for it.
   */
  async home(shown: readonly string[] | null = null, legacy = false): Promise<PlexResult> {
    const size = shown === null ? SHELF : SHELF * FILTERED_REACH;
    const page = { 'X-Plex-Container-Start': '0', 'X-Plex-Container-Size': String(size) };
    const [identity, sections, onDeck, recent] = await Promise.allSettled([
      this.#server.identity(),
      this.#server.get('/library/sections'),
      this.#server.get('/library/onDeck', page),
      this.#server.get('/library/recentlyAdded', page),
    ]);
    // The libraries are the page. Without them there is nothing to show, and
    // the reason is almost always the server or the token, so say which.
    if (sections.status === 'rejected') throw sections.reason;
    if (identity.status === 'rejected') log.debug('Plex identity failed:', identity.reason);

    const out: { title: string; items: PlexItem[] }[] = [];
    const video = (item: PlexItem): boolean => !AUDIO.has(item.kind);
    const shelf = (list: PlexMetadata[] | undefined): PlexItem[] =>
      itemsOf(inLibraries(list, shown), this.#art).filter(video).slice(0, SHELF);
    const deck = onDeck.status === 'fulfilled' ? shelf(onDeck.value.Metadata) : [];
    if (deck.length) out.push({ title: 'Continue Watching', items: deck });
    const added = recent.status === 'fulfilled' ? shelf(recent.value.Metadata) : [];
    if (added.length) out.push({ title: 'Recently Added', items: added });
    const libraries = librariesOf(sections.value, this.#art)
      .filter((library) => shown === null || shown.includes(library.id));
    if (legacy) out.push({ title: 'Libraries', items: libraries });
    // The one to carry on with gets the top of the page to itself. It is
    // still first on its shelf here; the panel decides whether to say it twice.
    return { kind: 'home', server: this.#server.name, sections: out, hero: deck[0] ?? null, libraries };
  }

  /** Every movie and TV library, whatever any panel shows: what Settings chooses among. */
  async libraries(): Promise<PlexResult> {
    return { kind: 'libraries', libraries: librariesOf(await this.#server.get('/library/sections'), this.#art) };
  }

  /**
   * What is inside something.
   *
   * `of` decides where it is asked for, because Plex keeps each kind of
   * container somewhere different; the id alone does not say which.
   */
  async open(
    id: string,
    of: PlexKind,
    offset: number,
    view: 'collections' | undefined,
    filter: PlexFilter,
  ): Promise<PlexResult> {
    const query: Record<string, string> = {
      'X-Plex-Container-Start': String(offset),
      'X-Plex-Container-Size': String(PLEX_PAGE),
    };
    let path: string;
    switch (of) {
      case 'library':
        if (view === 'collections') {
          path = `/library/sections/${id}/collections`;
          break;
        }
        path = `/library/sections/${id}/all`;
        Object.assign(query, await this.#filterQuery(id, filter));
        break;
      case 'collection':
        path = `/library/collections/${id}/children`;
        break;
      case 'playlist':
        path = `/playlists/${id}/items`;
        break;
      default:
        path = `/library/metadata/${id}/children`;
    }
    const body = await this.#server.get(path, query);
    const items = itemsOf(body.Metadata, this.#art);
    const total = typeof body.totalSize === 'number' ? body.totalSize : offset + items.length;
    return { kind: 'list', items, offset, more: offset + items.length < total && items.length > 0, total };
  }

  /**
   * Where each letter starts in a library listed by title.
   *
   * Plex counts the titles under each first character of the sort title —
   * "The Abyss" under A, digits and symbols under "#" — in the order it
   * lists them, so running totals are how far in each letter begins. It is
   * asked under the listing's own filter, less the sort: with any other
   * order there are no letters to find, and the panel does not ask.
   */
  async letters(section: string, filter: PlexFilter): Promise<PlexResult> {
    const query = await this.#filterQuery(section, { ...filter, sort: undefined });
    const body = await this.#server.get(`/library/sections/${section}/firstCharacter`, query);
    const letters: PlexLetter[] = [];
    let offset = 0;
    for (const dir of body.Directory ?? []) {
      const size = Number(dir.size);
      const letter = typeof dir.title === 'string' ? dir.title.trim().slice(0, LETTER_MAX) : '';
      if (!letter || !Number.isInteger(size) || size <= 0) continue;
      letters.push({ letter, offset });
      offset += size;
      if (letters.length >= LETTERS_MAX) break;
    }
    return { kind: 'letters', letters, total: offset };
  }

  /**
   * A filter as Plex's query. The library's type decides how "unwatched" and
   * the sort are spelled, so it is looked up rather than sent by the panel.
   */
  async #filterQuery(section: string, filter: PlexFilter): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const wanted = filter.unwatched === true || filter.sort !== undefined;
    let show = false;
    if (wanted) {
      const sections = await this.#server.get('/library/sections');
      show = (sections.Directory ?? []).find((dir) => dir.key === section)?.type === 'show';
    }
    // A show is unwatched while any of its episodes is.
    if (filter.unwatched === true) out[show ? 'unwatchedLeaves' : 'unwatched'] = '1';
    if (filter.sort !== undefined && Object.prototype.hasOwnProperty.call(SORT, filter.sort)) {
      out['sort'] = SORT[filter.sort][show ? 'show' : 'movie'];
    }
    if (typeof filter.genre === 'string' && ID_RE.test(filter.genre)) out['genre'] = filter.genre;
    return out;
  }

  async genres(section: string): Promise<PlexResult> {
    const body = await this.#server.get(`/library/sections/${section}/genre`);
    const genres: { id: string; title: string }[] = [];
    for (const dir of body.Directory ?? []) {
      if (typeof dir.key !== 'string' || !ID_RE.test(dir.key) || !dir.title) continue;
      genres.push({ id: dir.key, title: dir.title });
    }
    return { kind: 'genres', genres };
  }

  async search(raw: string, shown: readonly string[] | null = null): Promise<PlexResult> {
    const query = raw.replace(/\s+/g, ' ').trim().slice(0, PLEX_QUERY_MAX);
    if (query.length < 2) return { kind: 'search', sections: [] };
    const body = await this.#server.get('/hubs/search', {
      query,
      limit: String(SEARCH_EACH),
      includeCollections: '1',
    });
    const sections: { title: string; items: PlexItem[] }[] = [];
    for (const [type, title] of SEARCH_HUBS) {
      const hub = (body.Hub ?? []).find((entry) => entry.type === type);
      const items = itemsOf(inLibraries(hub?.Metadata, shown), this.#art).filter((item) => item.kind === kindOf(type));
      if (items.length) sections.push({ title, items });
    }
    return { kind: 'search', sections };
  }

  async details(id: string): Promise<PlexDetails> {
    const meta = await this.#server.metadata(id, { includeExtras: '1', includeOnDeck: '1' });
    const details = detailsOf(meta, this.#art);
    if (!details) throw new Error('That is no longer in Plex');
    return details;
  }

  /**
   * Mark something watched or not. Works on a film, an episode, a season or
   * a whole show: Plex applies it to everything underneath.
   */
  async mark(id: string, watched: boolean): Promise<void> {
    await this.#server.send('GET', watched ? '/:/scrobble' : '/:/unscrobble', {
      key: id,
      identifier: 'com.plexapp.plugins.library',
    });
  }
}

/** The movie and TV libraries of a `/library/sections` answer, in the server's order. */
function librariesOf(sections: MediaContainer, art: ArtOf): PlexItem[] {
  return (sections.Directory ?? [])
    .filter((dir) => typeof dir.key === 'string' && ID_RE.test(dir.key) && LIBRARY_TYPES.has(dir.type ?? ''))
    .map((dir) => libraryOf(dir, art));
}

/**
 * What of a listing is from the libraries a panel has. A title that does not
 * say which library it is from is kept: leaving a library off is a matter of
 * tidiness, and an empty shelf on a server that does not say would be worse
 * than a title too many.
 */
function inLibraries(list: PlexMetadata[] | undefined, shown: readonly string[] | null): PlexMetadata[] | undefined {
  if (shown === null || !list) return list;
  return list.filter((meta) => meta.librarySectionID === undefined || shown.includes(String(meta.librarySectionID)));
}
