import type { AppleTvState } from '@shared/protocol.ts';
import { openOf, sessionKeyOf, stateOf } from '~/zuno/sessions.ts';
import type { ZunoClaim, ZunoMatch } from '~/zuno/sessions.ts';
import { sameText } from '~/zuno/words.ts';

/**
 * What came of a play link.
 *
 * A link is sent and the Apple TV says, at best, that it took it. Whether
 * Zuno then played anything is only ever seen afterwards, in one of three
 * places: the Apple TV naming Zuno as the app playing, the Plex server
 * listing a session for it, Zuno's webhook saying so. Each is watched for
 * after a link, for two reasons:
 *
 *  - so a panel can say what was seen, and after how long — or that nothing
 *    was, which to somebody finding out what Zuno answers to is the finding;
 *  - because a seek may be owed to what is about to start. Zuno's link takes
 *    no position, so "from the beginning", "where the other room had got to"
 *    and "where it was before the subtitles were changed" are all a seek
 *    sent once the title is playing.
 *
 * The second is why this is strict. The title being restarted is usually
 * already playing when the link goes, and a seek sent to the copy that is
 * about to be replaced is a seek wasted: the new one starts wherever it
 * likes. So a start is only believed from a reading taken after the link
 * that differs from what was there before it — never from the reading that
 * was current when the link was sent.
 *
 * ## Whether it was the right title
 *
 * A title started from its page is started with a key — OK, pressed on
 * whatever is on the screen by then. On the page that is Play. On Zuno's
 * front page it is whatever was under the cursor, which plays at once. So
 * what is seen to start is also judged (`verdictOf`): the server names what
 * is playing by rating key, and that is the one word there is for WHICH
 * title started. The webhook says that a title did. The Apple TV says that
 * Zuno is playing something, which a trailer or a theme tune on a title's
 * page may be too — so it is believed of a title only when what it plays is
 * as long as the title that was asked for.
 *
 * Nothing here talks to anything: it is told what is seen, and remembers.
 */

/** What an Apple TV was doing when a link was sent to it. */
export interface Before {
  /** Zuno was the app playing there, with something on: playing, paused, or on its way to one of them. */
  playing: boolean;
  /** …and was loading it at that moment: the same reading again is then not a new start. */
  loading: boolean;
  /** What the Apple TV called it. */
  title: string | null;
  /** Where the Apple TV said it was, in seconds. */
  position: number | null;
  /** The server's session for it. */
  sessionKey: string | null;
  ratingKey: string | null;
}

/** A seek owed to what is about to start. */
export interface Owed {
  /** Seconds. */
  to: number;
  why: 'beginning' | 'move' | 'restart';
  /** It has been sent, or found not to be needed. */
  settled: boolean;
}

/** What was asked for, closely enough to tell it from anything else that starts. */
export interface Wanted {
  /** The film or the episode. */
  key: string;
  /** What Plex's agent calls it: the same for another copy of it, in another library. */
  guid: string | null;
  /** The show it is an episode of, when it is one. */
  show: { key: string; guid: string | null } | null;
  /** A show was what was asked for: any episode of it is then what was wanted. */
  anyEpisode: boolean;
  /** How long it is, in seconds, when the server says: what the Apple TV's word for a start is checked by. */
  duration: number | null;
  /** What to call it when it does not start. */
  title: string;
}

/**
 * What came of it, as far as can be told: the title asked for, another one,
 * something nobody has named yet, or nothing at all.
 */
export type Verdict = 'right' | 'wrong' | 'unsure' | 'nothing';

export interface Start {
  /** The rating key that was asked for. */
  key: string;
  /** More of what was asked for, when what starts is to be judged by it. */
  wanted: Wanted | null;
  /**
   * Somebody is still deciding whether what started is what was asked for
   * (play.ts): until they have, no seek is paid to it — it may be another
   * title — and it is not let go of.
   */
  checking: boolean;
  /** Why it did not start has been written down already: "nothing was seen" is not said as well. */
  said: boolean;
  /** Just before the link went. */
  sentAt: number;
  before: Before;
  /** The link has gone, and was not refused. Until then what is seen is kept and not yet said. */
  sent: boolean;
  /** Since the link, the Apple TV has been seen idle, loading, stopped or on another title. */
  away: boolean;
  /** Since the link, Zuno has been seen playing or paused: what was loading when the link went has finished loading. */
  steady: boolean;
  /** How long after the link each was first seen, in ms. Null until it is. */
  seen: {
    appletv: number | null;
    /**
     * Whether what the Apple TV was playing was as long as what was asked
     * for. Null while it has not said how long, or there is nothing to
     * compare it with.
     */
    fits: boolean | null;
    plex: {
      after: number;
      key: string | null;
      /** What the server says it is, for telling another copy of the title from another title. */
      guid: string | null;
      show: string | null;
      showGuid: string | null;
      /** What to call it. */
      title: string;
      product: string;
      device: string;
      how: ZunoMatch;
    } | null;
    webhook: number | null;
  };
  /** Which of the three have been written to the activity list. */
  told: Set<'appletv' | 'plex' | 'webhook'>;
  /** Until when what is seen is written down. Zero once that is over. */
  followUntil: number;
  owed: Owed | null;
  timers: ReturnType<typeof setTimeout>[];
  /**
   * The link that was being followed when this one was sent, kept until this
   * one is known to have gone: if the Apple TV refuses this one, that one is
   * followed again.
   */
  displaced: Start | null;
  /** What fell due while it stood aside for another link, to be done if it is followed again. */
  overdue: (() => void)[];
}

/** What is there to see right now. */
export interface Reading {
  now: number;
  state: AppleTvState | undefined;
  claim: ZunoClaim | null;
  /** When the server was asked for the sessions the claim is from. */
  sessionsAskedAt: number | null;
  /** When Zuno's webhook last said `playing`. */
  startedAt: number | null;
}

export function beforeOf(state: AppleTvState | undefined, claim: ZunoClaim | null): Before {
  const playback = openOf(state) ? state?.playback : undefined;
  return {
    // Loading and seeking are something on its way to playing, and it will say
    // "playing" in a moment whatever the link does: that is not the link's doing.
    playing: playback === 'playing' || playback === 'paused' || playback === 'loading' || playback === 'seeking',
    loading: playback === 'loading',
    title: state?.title ?? null,
    position: typeof state?.elapsed === 'number' ? state.elapsed : null,
    sessionKey: claim ? sessionKeyOf(claim.session) : null,
    ratingKey: claim?.session.ratingKey ?? null,
  };
}

export function startOf(key: string, before: Before, now: number, wanted: Wanted | null = null): Start {
  return {
    key,
    wanted,
    checking: false,
    said: false,
    sentAt: now,
    before,
    sent: false,
    away: false,
    steady: false,
    seen: { appletv: null, fits: null, plex: null, webhook: null },
    told: new Set(),
    followUntil: 0,
    owed: null,
    timers: [],
    displaced: null,
    overdue: [],
  };
}

/** Take a reading into account. Only ever adds to what has been seen. */
export function witness(start: Start, reading: Reading): void {
  const after = Math.max(0, reading.now - start.sentAt);

  const tv = reading.state;
  if (tv) {
    const open = openOf(tv);
    if (!start.before.playing) {
      // Nothing of Zuno's was playing when the link went, so the first thing that is, is it.
      start.away = true;
    } else if (
      !open
      || tv.playback === 'idle' || tv.playback === 'stopped'
      // Loading is a new start — unless it is what was already loading when the link went, still at it.
      || (tv.playback === 'loading' && (!start.before.loading || start.steady))
      || (tv.title !== null && start.before.title !== null && !sameText(tv.title, start.before.title))
    ) {
      start.away = true;
    }
    const playing = open && (tv.playback === 'playing' || tv.playback === 'paused');
    if (playing) start.steady = true;
    if (start.away && playing) {
      if (start.seen.appletv === null) start.seen.appletv = after;
      // As it is now: how long something is arrives after the word that it is playing.
      const fits = fitOf(start.wanted, tv.duration);
      if (fits !== null) start.seen.fits = fits;
    }
  }

  // Only a list the server was asked for after the link went says anything about what the link did.
  const claim = reading.claim;
  if (claim && reading.sessionsAskedAt !== null && reading.sessionsAskedAt >= start.sentAt && start.seen.plex === null) {
    const session = claim.session;
    const key = session.ratingKey ?? null;
    const fresh = start.before.sessionKey === null
      || sessionKeyOf(session) !== start.before.sessionKey
      || key !== start.before.ratingKey;
    if (fresh && stateOf(session.Player?.state)) {
      start.seen.plex = {
        after,
        key,
        guid: textOf(session.guid),
        show: textOf(session.grandparentRatingKey),
        showGuid: textOf(session.grandparentGuid),
        title: [session.grandparentTitle, session.title].filter((part) => typeof part === 'string' && part !== '').join(' · ')
          || 'something it did not name',
        product: session.Player?.product ?? 'an unnamed app',
        device: session.Player?.title ?? 'an unnamed device',
        how: claim.how,
      };
    }
  }

  if (reading.startedAt !== null && reading.startedAt >= start.sentAt && start.seen.webhook === null) {
    start.seen.webhook = Math.max(0, reading.startedAt - start.sentAt);
  }
}

/**
 * Whether the title that was asked for has been seen to start. The server's
 * word counts only when it is for that title; the other two cannot say which
 * title, and are believed.
 */
export function started(start: Start): boolean {
  return start.seen.appletv !== null
    || start.seen.webhook !== null
    || (start.seen.plex !== null && isWanted(start, start.seen.plex));
}

/**
 * What came of it. The server's word settles which title it was, either
 * way. Without it, a title is known to have started — not which — when
 * Zuno's webhook says so, which it does not for a trailer or a theme tune,
 * or when the Apple TV is playing something as long as what was asked for.
 */
export function verdictOf(start: Start): Verdict {
  const plex = start.seen.plex;
  // A session the server cannot name says no more than the webhook does.
  if (plex && (plex.key !== null || plex.guid !== null)) return isWanted(start, plex) ? 'right' : 'wrong';
  if (plex || start.seen.webhook !== null) return 'unsure';
  return start.seen.appletv !== null && start.seen.fits === true ? 'unsure' : 'nothing';
}

/** Within this of the length asked for, in seconds, or this much of it: the same title, allowing for credits and rounding. */
const FITS_S = 90;
const FITS_SHARE = 0.15;

function fitOf(wanted: Wanted | null, seconds: number | null | undefined): boolean | null {
  const length = wanted?.duration;
  if (typeof length !== 'number' || length <= 0 || typeof seconds !== 'number' || seconds <= 0) return null;
  return Math.abs(seconds - length) <= Math.max(FITS_S, length * FITS_SHARE);
}

/**
 * Whether what started is an episode of the show that what was asked for
 * belongs to: the right page, then, whichever episode was under its Play.
 */
export function sameShow(start: Start): boolean {
  const plex = start.seen.plex;
  const show = start.wanted?.show;
  if (!plex || !show) return false;
  return plex.show === show.key || (show.guid !== null && plex.showGuid === show.guid);
}

/**
 * The title itself; another copy of it, which the server keeps under another
 * number and Zuno shows as one title; or, when a show was asked for, any
 * episode of it.
 */
function isWanted(start: Start, plex: NonNullable<Start['seen']['plex']>): boolean {
  if (plex.key === start.key) return true;
  const wanted = start.wanted;
  if (!wanted) return false;
  if (wanted.guid !== null && plex.guid === wanted.guid) return true;
  return wanted.anyEpisode && sameShow(start);
}

function textOf(raw: unknown): string | null {
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/** Whether anything at all was seen to come of it. */
export function anythingSeen(start: Start): boolean {
  return start.seen.appletv !== null || start.seen.plex !== null || start.seen.webhook !== null;
}

const HOW: Record<ZunoMatch, string> = {
  address: 'by its address',
  name: 'by its name',
  only: 'as the only Zuno session',
  title: 'by its title',
};

/** The lines for what has been seen and not yet said, oldest first. */
export function untold(start: Start): string[] {
  const lines: { after: number; text: string }[] = [];
  const secs = (ms: number): string => `${Math.max(1, Math.round(ms / 1000))} s after the link`;
  if (start.seen.appletv !== null && !start.told.has('appletv')) {
    start.told.add('appletv');
    lines.push({ after: start.seen.appletv, text: `Seen on the Apple TV: Zuno is the app playing, ${secs(start.seen.appletv)}` });
  }
  if (start.seen.plex !== null && !start.told.has('plex')) {
    start.told.add('plex');
    const { after, product, device, how } = start.seen.plex;
    lines.push({ after, text: `Seen on the Plex server: a session from ${product} on "${device}", matched ${HOW[how]}, ${secs(after)}` });
  }
  if (start.seen.webhook !== null && !start.told.has('webhook')) {
    start.told.add('webhook');
    lines.push({ after: start.seen.webhook, text: `Heard from Zuno's webhook that it is playing, ${secs(start.seen.webhook)}` });
  }
  return lines.sort((a, b) => a.after - b.after).map((line) => line.text);
}

/** What to say when a seek that was owed could not be paid. */
export function unpaid(owed: Owed): string {
  switch (owed.why) {
    case 'beginning':
      return 'Zuno was not seen to start it, or did not offer a seek, so it was not taken back to the beginning.';
    case 'move':
      return 'Zuno was not seen to start it, or did not offer a seek, so it carried on from where Plex had it, not from where the other room was.';
    default:
      return 'Zuno did not start it again, or did not offer a seek, so it carried on from where it had got to.';
  }
}
