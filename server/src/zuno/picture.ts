import type {
  AppleTvAbility,
  AppleTvState,
  PlexControl,
  PlexItem,
  PlexPlaying,
  ZunoLive,
  ZunoPlaying,
  ZunoSource,
} from '@shared/protocol.ts';
import { chaptersOf, deliveryOf, itemOf, markersOf, positionAt, streamSource, streamsOf } from '~/plex/items.ts';
import type { ArtOf } from '~/plex/items.ts';
import type { PlexMetadata } from '~/plex/server.ts';
import { sessionKeyOf, stateOf } from '~/zuno/sessions.ts';
import type { ZunoClaim } from '~/zuno/sessions.ts';
import type { ZunoCall } from '~/zuno/webhook.ts';

/**
 * What Zuno is playing on one Apple TV, put together from the three places
 * that each know a part of it.
 *
 *  - The Plex server's session says WHICH title: a rating key, and with it
 *    the markers, the chapters, the tracks and the episode after. Its
 *    position is only what the player last reported.
 *  - The Apple TV says WHERE it is and whether it is paused, a moment after
 *    it changes — when Zuno is the app it names as playing.
 *  - Zuno's webhook says that it started, paused, reached the credits or
 *    finished, with a title and a position as of that moment.
 *
 * Any one of them is enough for there to be something playing, and each is
 * missing on somebody's network. So every field has an order of preference
 * rather than a source, and `sources` says which of the three had a hand in
 * it. Where none names the title to the server's satisfaction there is still
 * a picture: a title and a position, `known: false`, and none of the things
 * only the server knows.
 *
 * Nothing here talks to anything or keeps anything.
 */

/** A title as the server describes it, asked for once while it plays. */
export interface Described {
  meta: PlexMetadata;
  /** The episode after it. Undefined until it has been looked up. */
  next: PlexPlaying['next'] | undefined;
}

/** Where a session's position, which only moves when the player reports it, was last seen to move. */
export interface Anchor {
  /** Which session and title it is of. */
  of: string;
  offset: number;
  state: string;
  position: number;
  at: number;
  /** When what the session reports last changed: what a webhook call has to be newer than. */
  changedAt: number;
}

export interface Sources {
  now: number;
  state: AppleTvState | undefined;
  /** The Apple TV is paired and answering. */
  ready: boolean;
  /** It names Zuno as the app playing. */
  open: boolean;
  claim: ZunoClaim | null;
  anchor: Anchor | null;
  /** The webhook's standing word: a `playing`, `paused` or `credits` that nothing has ended. */
  heard: ZunoCall | null;
  /** The server's description of the title, when the server or the Apple TV named it. */
  described: Described | null;
  /** When something was first seen playing here: where a position nobody gives is counted from. */
  since: number;
  art: ArtOf;
  previews: (meta: PlexMetadata) => string | null;
}

/** The order `can` is always given in. */
const CONTROLS: readonly PlexControl[] = ['play', 'pause', 'stop', 'seek', 'back', 'forward', 'next', 'previous', 'audio', 'subtitles'];
/** A position this close to where the bar already is, is not news. */
const DRIFT_S = 2;

/** Re-anchor a session's position when it reports a new one; leave it alone while it repeats the old. */
export function anchorOf(held: Anchor | null, session: PlexMetadata, now: number): Anchor {
  const of = `${sessionKeyOf(session)}:${session.ratingKey ?? ''}`;
  const offset = typeof session.viewOffset === 'number' ? session.viewOffset : 0;
  const state = session.Player?.state ?? '';
  if (held && held.of === of && held.offset === offset && held.state === state) return held;
  return { of, offset, state, position: Math.max(0, offset / 1000), at: now, changedAt: now };
}

/** What the Apple TV's own word for what it is doing means here. Idle and stopped mean nothing is on. */
function playbackOf(state: AppleTvState | undefined): PlexPlaying['state'] | null {
  switch (state?.playback) {
    case 'playing': return 'playing';
    case 'paused': return 'paused';
    case 'loading':
    case 'seeking': return 'buffering';
    default: return null;
  }
}

export function pictureOf(s: Sources): ZunoPlaying | null {
  const session = s.claim?.session ?? null;
  const fromSession = session ? stateOf(session.Player?.state) : null;
  const fromTv = s.open ? playbackOf(s.state) : null;
  if (!fromSession && !fromTv && !s.heard) return null;

  // Known only when the server's description makes a row: a rating key and a title.
  const meta = s.described?.meta ?? null;
  const item = meta ? itemOf(meta, s.art) : null;
  const title = meta && item ? { meta, item } : null;
  const film = title?.item.kind === 'movie' || title?.item.kind === 'episode';
  const streams = title ? streamsOf(streamSource(session, title.meta)) : { audio: [], subtitles: [] };
  const next = title ? (s.described?.next ?? null) : null;

  const { state, position, at } = placeOf(s, fromSession, fromTv);
  const duration = durationOf(s, title?.meta ?? null, session);

  const sources: ZunoSource[] = [];
  if (fromSession || title) sources.push('plex');
  if (s.open) sources.push('appletv');
  if (s.heard) sources.push('webhook');

  return {
    item: title?.item ?? standIn(s, session),
    state,
    position: Math.max(0, position),
    positionAt: at,
    duration,
    can: canOf({
      ready: s.ready,
      abilities: s.open ? s.state?.can : undefined,
      next: next !== null,
      known: title !== null,
      audio: streams.audio.length,
      subtitles: streams.subtitles.length,
    }),
    audio: streams.audio,
    subtitles: streams.subtitles,
    markers: title ? markersOf(title.meta) : [],
    // A trailer has neither chapters worth listing nor a strip.
    chapters: title && film ? chaptersOf(title.meta, s.art) : [],
    previews: title && film ? s.previews(title.meta) : null,
    next,
    delivery: session ? deliveryOf(session) : null,
    // The sound is the television's, and the Apple TV's own volume keys are what reach it.
    volume: null,
    known: title !== null,
    sources,
    credits: s.heard?.event === 'credits',
    profile: s.heard?.profile ?? null,
    dynamicRange: s.heard?.dynamicRange ?? null,
  };
}

/**
 * Whether it is playing or paused, and where — from the first of the three
 * that can say.
 *
 * The Apple TV is first: it reports a position a moment after it changes.
 * Zuno's webhook is next, when it is newer than anything the session has
 * reported: a pause it announces is five seconds old, and the session's is
 * older still. The session is last, and a position nobody gives is counted
 * from when something was first seen to play.
 */
function placeOf(
  s: Sources,
  fromSession: PlexPlaying['state'] | null,
  fromTv: PlexPlaying['state'] | null,
): { state: PlexPlaying['state']; position: number; at: number } {
  const tv = s.state;
  if (fromTv && tv && typeof tv.elapsed === 'number') {
    return { state: fromTv, position: tv.elapsed, at: tv.elapsedAt ?? s.now };
  }
  const anchor = fromSession ? s.anchor : null;
  if (s.heard && (!anchor || s.heard.at > anchor.changedAt)) {
    const state = s.heard.event === 'paused' ? 'paused' : 'playing';
    if (s.heard.position !== null) return { state, position: s.heard.position, at: s.heard.at };
    return anchor ? { state, position: anchor.position, at: anchor.at } : { state, position: 0, at: s.since };
  }
  if (fromSession && anchor) return { state: fromSession, position: anchor.position, at: anchor.at };
  return { state: fromTv ?? fromSession ?? 'playing', position: 0, at: s.since };
}

/** How long it is, in seconds: the Apple TV's word, else the title's, else the webhook's, else the session's. */
function durationOf(s: Sources, meta: PlexMetadata | null, session: PlexMetadata | null): number | null {
  const positive = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);
  const title = positive(meta?.duration);
  const listed = positive(session?.duration);
  return (s.open ? positive(s.state?.duration) : null)
    ?? (title !== null ? title / 1000 : null)
    ?? positive(s.heard?.duration)
    ?? (listed !== null ? listed / 1000 : null);
}

/**
 * Something to show for a title the server has not named: what the Apple TV
 * calls it, or failing that what Zuno's webhook did. It has no id, cannot be
 * opened, and carries nothing the server would have known.
 */
function standIn(s: Sources, session: PlexMetadata | null): PlexItem {
  const blank = { id: '', backdrop: null, summary: null, browsable: false, playable: false, duration: null, resume: null };
  const tv = s.open ? s.state : undefined;
  if (tv?.title) {
    const subtitle = tv.series ? join(tv.series, numbered(tv.season, tv.episode)) : join(tv.artist, tv.album);
    return { ...blank, kind: tv.series ? 'episode' : 'movie', title: tv.title, subtitle, art: tv.artwork };
  }
  if (s.heard?.title) {
    const episode = s.heard.show !== null || s.heard.type === 'episode';
    return {
      ...blank,
      kind: episode ? 'episode' : 'movie',
      title: s.heard.title,
      subtitle: join(s.heard.show, numbered(s.heard.season, s.heard.episode)),
      art: null,
    };
  }
  if (session?.title) {
    return {
      ...blank,
      kind: session.grandparentTitle ? 'episode' : 'movie',
      title: session.title,
      subtitle: join(session.grandparentTitle, numbered(session.parentIndex, session.index)),
      art: null,
    };
  }
  return { ...blank, kind: 'movie', title: 'Something in Zuno', subtitle: null, art: tv?.artwork ?? null };
}

/** "S1 E5", as a Plex row writes it. */
function numbered(season: number | null | undefined, episode: number | null | undefined): string | null {
  const s = typeof season === 'number' ? `S${season}` : '';
  const e = typeof episode === 'number' ? `E${episode}` : '';
  return s || e ? `${s}${s && e ? ' ' : ''}${e}` : null;
}

function join(...parts: (string | null | undefined)[]): string | null {
  const said = parts.filter((part): part is string => typeof part === 'string' && part !== '');
  return said.length ? said.join(' · ') : null;
}

/**
 * What can be done about what is playing, from here.
 *
 * `stop` always: there is a key a person would press, whatever Zuno offers.
 * Otherwise what Zuno has told the Apple TV it takes, when that can be read;
 * and when it cannot — or Zuno is only known to be playing by somebody else's
 * word — what players do: pause, and skip back and forward.
 */
export function canOf(input: {
  ready: boolean;
  /** What the app playing says it takes. Undefined when that cannot be read, or the app is not Zuno. */
  abilities: readonly AppleTvAbility[] | undefined;
  /** The episode after this one is known. */
  next: boolean;
  known: boolean;
  audio: number;
  subtitles: number;
}): PlexControl[] {
  if (!input.ready) return [];
  const can = new Set<PlexControl>(['stop']);
  const says = input.abilities;
  if (says) {
    const takes = (ability: AppleTvAbility): boolean => says.includes(ability);
    if (takes('play') || takes('pause')) can.add('play').add('pause');
    if (takes('seek')) can.add('seek');
    if (takes('seek') || takes('skip_backward')) can.add('back');
    if (takes('seek') || takes('skip_forward')) can.add('forward');
    if (takes('seek') || takes('previous')) can.add('previous');
    if (takes('next') || input.next) can.add('next');
  } else {
    can.add('play').add('pause').add('back').add('forward');
    if (input.next) can.add('next');
  }
  // In the only sense there is: chosen on the server, and the title started again.
  if (input.known && input.audio > 1) can.add('audio');
  if (input.known && input.subtitles > 0) can.add('subtitles');
  return CONTROLS.filter((control) => can.has(control));
}

/**
 * Whether two readings are the same picture: everything equal but the
 * positions, and each position where the other said it would be by now.
 */
export function sameLive(a: ZunoLive, b: ZunoLive, now: number): boolean {
  if (a.players.length !== b.players.length) return false;
  const still = (key: string, value: unknown): unknown => (key === 'position' || key === 'positionAt' ? 0 : value);
  if (JSON.stringify(a, still) !== JSON.stringify(b, still)) return false;
  const near = (x: ZunoPlaying | null, y: ZunoPlaying | null): boolean =>
    x === null || y === null ? x === y : Math.abs(positionAt(x, now) - positionAt(y, now)) < DRIFT_S;
  return a.players.every((p, i) => near(p.playing, b.players[i]?.playing ?? null));
}
