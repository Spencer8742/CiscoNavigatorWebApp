import { ZUNO_BUNDLE_ID } from '@shared/protocol.ts';
import type { AppleTvState, PlexPlaying } from '@shared/protocol.ts';
import type { PlexMetadata } from '~/plex/server.ts';
import { alike, plainAddress, sameText } from '~/zuno/words.ts';

/**
 * Which of the Plex server's sessions is Zuno on which Apple TV.
 *
 * The server lists everything being played from it, by anyone, on anything.
 * Zuno is in that list as whatever it tells the server it is — a product
 * name, a device name and an address — and none of the three is documented.
 * So a session is put to an Apple TV by the strongest thing that ties it
 * there, and how it was tied is kept, for the Check to show:
 *
 *  - `address`  it is played from the Apple TV's own address;
 *  - `name`     it calls itself Zuno, on a device named as the Apple TV is;
 *  - `only`     it is the only Zuno session, and there is one Apple TV it
 *               could be;
 *  - `title`    the Apple TV says Zuno is playing a title, and one session
 *               has that title.
 *
 * Getting this wrong puts somebody else's film on the wall with keys under
 * it, so each rule gives way rather than guesses: Plex's own app at the same
 * address is not Zuno, and a session is nobody's while the Apple TV names
 * another app as the one playing.
 *
 * Nothing here talks to anything.
 */

export type ZunoMatch = 'address' | 'name' | 'only' | 'title';

/** An Apple TV as the matching sees it. */
export interface ZunoSeatView {
  /** Its id in `controls.appleTvs`. */
  id: string;
  name: string;
  host: string;
  /** It names Zuno as the app playing. */
  open: boolean;
  /** It names some other app as the one playing — which is not the same as naming none. */
  other: boolean;
  /** What it says is playing, when it says. */
  title: string | null;
}

export interface ZunoClaim {
  session: PlexMetadata;
  how: ZunoMatch;
}

/** Whether the Apple TV names Zuno as the app that is playing. */
export function openOf(state: AppleTvState | undefined): boolean {
  if (!state) return false;
  // A bridge that cannot read the bundle id still has the name to go on.
  return state.appId !== undefined ? state.appId === ZUNO_BUNDLE_ID : /zuno/i.test(state.app ?? '');
}

/** Whether it names an app that is not Zuno. Naming none, or not being able to say, is not that. */
export function otherOf(state: AppleTvState | undefined): boolean {
  if (!state) return false;
  if (state.appId !== undefined) return state.appId !== null && state.appId !== ZUNO_BUNDLE_ID;
  return typeof state.app === 'string' && state.app !== '' && !/zuno/i.test(state.app);
}

export function viewOf(tv: { id: string; name: string; host: string }, state: AppleTvState | undefined): ZunoSeatView {
  return { id: tv.id, name: tv.name, host: tv.host, open: openOf(state), other: otherOf(state), title: state?.title ?? null };
}

/** A session's state, when it is one in which something is on. */
export function stateOf(raw: string | undefined): PlexPlaying['state'] | null {
  return raw === 'playing' || raw === 'paused' || raw === 'buffering' ? raw : null;
}

/** The server's own key for a session: what changes when the same title is started afresh. */
export function sessionKeyOf(session: PlexMetadata): string {
  return session.sessionKey ?? session.Session?.id ?? '';
}

/** The session each Apple TV's Zuno is, by Apple TV id. A session is claimed by at most one. */
export function attribute(tvs: readonly ZunoSeatView[], sessions: readonly PlexMetadata[]): Map<string, ZunoClaim> {
  const claims = new Map<string, ZunoClaim>();
  const taken = new Set<PlexMetadata>();
  const free = (session: PlexMetadata): boolean => !taken.has(session);
  const claim = (tv: ZunoSeatView, session: PlexMetadata | undefined, how: ZunoMatch): void => {
    if (!session) return;
    claims.set(tv.id, { session, how });
    taken.add(session);
  };

  // From the Apple TV's own address. Zuno by name is believed outright;
  // anything else there is believed unless it is Plex's own app, or the
  // Apple TV says a different app is playing — and even Plex's name is
  // believed when the Apple TV says the app playing is Zuno.
  for (const tv of tvs) {
    const host = plainAddress(tv.host);
    claim(tv, best(sessions.filter((session) => {
      const address = session.Player?.address;
      if (!free(session) || typeof address !== 'string' || address === '' || plainAddress(address) !== host) return false;
      return isZuno(session) || tv.open || (!isPlex(session) && !tv.other);
    })), 'address');
  }

  // By name: the very same one first, then one inside the other.
  for (const same of [sameText, alike]) {
    for (const tv of tvs) {
      if (claims.has(tv.id) || tv.other) continue;
      claim(tv, best(sessions.filter((session) => free(session) && isZuno(session) && same(session.Player?.title, tv.name))), 'name');
    }
  }

  // One Zuno session left over, and one Apple TV it could be on.
  const spare = sessions.filter((session) => free(session) && isZuno(session));
  if (spare.length === 1) {
    const open = tvs.filter((tv) => tv.open);
    const one = open.length === 1 ? open[0] : tvs.length === 1 ? tvs[0] : undefined;
    if (one && !claims.has(one.id) && !one.other) claim(one, spare[0], 'only');
  }

  // Whatever it calls itself: the one session with the title Zuno is showing.
  for (const tv of tvs) {
    if (claims.has(tv.id) || !tv.open || !tv.title) continue;
    const titled = sessions.filter((session) => free(session) && sameText(session.title, tv.title));
    if (titled.length === 1) claim(tv, titled[0], 'title');
  }
  return claims;
}

function isZuno(session: PlexMetadata): boolean {
  return /zuno/i.test(session.Player?.product ?? '');
}

function isPlex(session: PlexMetadata): boolean {
  return /^plex/i.test((session.Player?.product ?? '').trim());
}

/** Of several that fit equally, the one that calls itself Zuno, and the one that is playing. */
function best(sessions: PlexMetadata[]): PlexMetadata | undefined {
  const rank = (session: PlexMetadata): number => {
    const state = session.Player?.state;
    return (isZuno(session) ? 0 : 4) + (state === 'playing' ? 0 : state === 'buffering' ? 1 : state === 'paused' ? 2 : 3);
  };
  return [...sessions].sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * A title's TMDB id, or null when Plex does not have one for it.
 *
 * The current agents list every database a title is in (`tmdb://603`); the
 * one before named a single database in the title's own `guid`. The same as
 * the Plex module's, which keeps its own to itself.
 */
export function tmdbOf(meta: PlexMetadata): number | null {
  for (const guid of meta.Guid ?? []) {
    const match = typeof guid.id === 'string' ? /^tmdb:\/\/(\d{1,10})$/.exec(guid.id) : null;
    if (match) return Number(match[1]);
  }
  const legacy = typeof meta.guid === 'string' ? /^com\.plexapp\.agents\.themoviedb:\/\/(\d{1,10})(?:\?|$)/.exec(meta.guid) : null;
  return legacy ? Number(legacy[1]) : null;
}
