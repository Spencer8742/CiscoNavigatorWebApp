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
 *  - so the page can say what was seen, and after how long — or that nothing
 *    was, which on a test bench is the finding;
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

export interface Start {
  /** The rating key the link named. */
  key: string;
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
    plex: { after: number; key: string | null; product: string; device: string; how: ZunoMatch } | null;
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

export function startOf(key: string, before: Before, now: number): Start {
  return {
    key,
    sentAt: now,
    before,
    sent: false,
    away: false,
    steady: false,
    seen: { appletv: null, plex: null, webhook: null },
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
    if (start.away && playing && start.seen.appletv === null) start.seen.appletv = after;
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
 * Whether the title the link named has been seen to start. The server's word
 * counts only when it is for that title; the other two cannot say which
 * title, and are believed.
 */
export function started(start: Start): boolean {
  return start.seen.appletv !== null
    || start.seen.webhook !== null
    || (start.seen.plex !== null && start.seen.plex.key === start.key);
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
