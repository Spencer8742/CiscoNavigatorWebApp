import { computed } from '@preact/signals';
import { health, prefs } from '~/state/ui.ts';
import type { SeerrItem, SeerrSeason, SeerrState } from '@shared/protocol.ts';

/**
 * Seerr on this panel: whether the Plex search also looks beyond the
 * library, and how what it finds is described.
 *
 * The words are worked out here rather than sent: the backend says where a
 * title stands (`SeerrState`), and what that is called on a poster the width
 * of a thumb is this panel's business.
 */

/**
 * Whether this panel's Plex search asks Seerr too.
 *
 * Both halves have to hold: there is a Seerr (the backend says so in its
 * health), and this panel has not had requests turned off — a panel in a
 * hallway asks as the owner of the house, and need not be able to.
 */
export const seerrOn = computed<boolean>(() => health.value?.seerr === true && prefs.value.plexRequests);

/** What is written across a poster. Null for a title nobody has and nobody has asked for. */
export function seerrMark(state: SeerrState): string | null {
  switch (state) {
    case 'available': return 'In Plex';
    case 'partial': return 'Partly in Plex';
    case 'processing': return 'Requested';
    case 'pending': return 'Awaiting approval';
    default: return null;
  }
}

/** The same, as the line a title's own page leads with. */
export function seerrLine(state: SeerrState): string {
  switch (state) {
    case 'available': return 'In Plex';
    case 'partial': return 'Some of it is in Plex';
    case 'processing': return 'Requested — on its way';
    case 'pending': return 'Requested — waiting for approval';
    default: return 'Not in Plex';
  }
}

/** The seasons there is still something to ask for: not here, and not already asked for. */
export function seerrOpenSeasons(seasons: readonly SeerrSeason[]): number[] {
  return seasons.filter((season) => season.state === 'none').map((season) => season.number);
}

/**
 * Which seasons a request names: the ones picked that can still be asked
 * for. Nothing is picked until somebody picks it — a show is never asked
 * for whole by default, because "all of it" can be twenty seasons.
 *
 * The one exception is no choice at all: a single season left to be had is
 * picked already, since asking for the show and asking for that season are
 * the same thing.
 */
export function seerrChosenSeasons(seasons: readonly SeerrSeason[], picked: readonly number[] | null): number[] {
  const open = seerrOpenSeasons(seasons);
  if (picked === null) return open.length === 1 ? open : [];
  return open.filter((number) => picked.includes(number));
}

/** What the request key says, for a show. */
export function seerrRequestLabel(seasons: readonly SeerrSeason[], chosen: readonly number[]): string {
  if (chosen.length === 0) return 'Choose seasons';
  if (chosen.length === 1) {
    const season = seasons.find((entry) => entry.number === chosen[0]);
    return `Request ${season?.title ?? `Season ${chosen[0]}`}`;
  }
  return chosen.length === seasons.length ? 'Request all seasons' : `Request ${chosen.length} seasons`;
}

/**
 * Whether pressing a result opens Plex's own page for it rather than a page
 * to ask for it from: it is all there, and it is somewhere this panel shows.
 * A show with seasons still to be had opens the page that can ask for them.
 */
export function seerrOpensPlex(item: SeerrItem): boolean {
  return item.state === 'available' && item.plex !== null;
}

/** A result's key, for remembering what was asked for since the search was made. */
export function seerrKey(item: Pick<SeerrItem, 'id' | 'media'>): string {
  return `${item.media}:${item.id}`;
}
