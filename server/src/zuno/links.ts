import { ZUNO_CODE_PATTERN, ZUNO_QUERY_MAX } from '@shared/protocol.ts';
import { ID_RE, MACHINE_RE } from '~/plex/server.ts';

/**
 * Zuno's links, and the only place one is written.
 *
 * A link is opened on the Apple TV by whatever is named in it, so what goes
 * into one matters more than most strings here. Each of these takes the raw
 * thing a panel named — a rating key, a TMDB id, a search, a screening's code
 * — checks that it is one, and writes the link round it. Nothing a panel
 * sends is placed in a link any other way, and a panel never sends a link.
 *
 * These are the links Zuno documents, and all of them: there is no position,
 * track, version or server on `play`, which is why starting from the
 * beginning and changing the subtitles are done the long way round.
 *
 * Each throws a sentence for the panel when what it was given is not what it
 * takes.
 */

/** As many digits as a TMDB id could ever have, and no more than a number holds exactly. */
const TMDB_MAX = 9_999_999_999;

/** Control characters, which have no business in a search and none in a link. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Start playing a title, by its rating key. */
export function playLink(ratingKey: unknown): string {
  return `zuno://play?ratingKey=${keyOf(ratingKey)}`;
}

/**
 * Open a title by server and rating key, playing it or not. The other way of
 * naming a title: for a Zuno signed in to more than one server, where a
 * rating key alone does not say whose it is.
 *
 * That `serverID` is the Plex server's machine identifier is an assumption;
 * Zuno's documentation does not say what it is.
 */
export function itemLink(serverId: unknown, ratingKey: unknown, play: boolean): string {
  if (typeof serverId !== 'string' || !MACHINE_RE.test(serverId)) {
    throw new Error('Plex has not said which server this is, so Zuno cannot be sent that link');
  }
  return `zuno://item?serverID=${encodeURIComponent(serverId)}&nativeID=${keyOf(ratingKey)}&play=${play ? '1' : '0'}`;
}

/** Open Zuno's search with something in it. */
export function searchLink(query: unknown): string {
  if (typeof query !== 'string') throw new Error('Nothing to search for');
  const text = query.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('Nothing to search for');
  if (text.length > ZUNO_QUERY_MAX) throw new Error('That is too long to search for');
  try {
    return `zuno://search?q=${encodeURIComponent(text)}`;
  } catch {
    // Half of a character that takes two: not something anybody typed.
    throw new Error('That cannot be searched for');
  }
}

/** Open the page of a film or a show by its TMDB id, in the library or not. */
export function tmdbLink(media: unknown, id: unknown): string {
  if (media !== 'movie' && media !== 'tv') throw new Error('Not a film or a show');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > TMDB_MAX) throw new Error('Not a TMDB id');
  return `zuno://${media === 'movie' ? 'movie' : 'show'}/${id}`;
}

/** Join a screening by its code. Zuno writes them in capitals. */
export function screeningLink(code: unknown): string {
  const text = typeof code === 'string' ? code.trim() : '';
  if (!ZUNO_CODE_PATTERN.test(text)) throw new Error('That is not a screening code');
  return `zuno://screening?code=${text.toUpperCase()}`;
}

function keyOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID_RE.test(raw)) throw new Error('Not a Plex item');
  return raw;
}
