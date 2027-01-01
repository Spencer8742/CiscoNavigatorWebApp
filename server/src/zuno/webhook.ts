import { timingSafeEqual } from 'node:crypto';
import type { AppleTvConfig } from '@shared/config.ts';
import { alike, clean, clip, plainAddress, sameText } from '~/zuno/words.ts';

/**
 * Zuno's Smart Home webhook: the one thing Zuno says of its own accord.
 *
 * Zuno calls an address somebody typed into its settings when playback
 * starts, pauses, reaches the credits and finishes, with a few lines of JSON
 * saying what and where. It is the only inward route in this backend besides
 * Sonos events, and the only one a person configures by hand on a television,
 * so everything about it is treated as coming from anybody:
 *
 *  - who may call is decided here, by a token of its own or — without one —
 *    by the caller being a configured Apple TV's own address;
 *  - what a call says is cleaned field by field before any of it is kept,
 *    since a title it names ends up on every panel;
 *  - which Apple TV it is about is worked out from where it came from and
 *    what it calls itself, and a call that is about none is still written
 *    down, because "Zuno is calling, from a phone" is worth knowing.
 *
 * Nothing in this file keeps anything or talks to anything.
 */

/** What a call says happened. `test` is a call that named none of the four: Zuno's Send Test key. */
export type ZunoEvent = 'playing' | 'paused' | 'credits' | 'finished' | 'test';

/** One call, cleaned. Every field Zuno left out, or sent as something else, is null. */
export interface ZunoCall {
  event: ZunoEvent;
  /** When it came, in ms since the epoch. */
  at: number;
  /** What the device calls itself: "Living Room Apple TV", or literally "iPhone". */
  device: string | null;
  profile: string | null;
  title: string | null;
  type: 'movie' | 'episode' | null;
  show: string | null;
  season: number | null;
  episode: number | null;
  /** "Dolby Vision". */
  dynamicRange: string | null;
  /** Seconds. */
  position: number | null;
  duration: number | null;
}

const EVENTS: readonly ZunoEvent[] = ['playing', 'paused', 'credits', 'finished'];
/** The longest piece of text kept from a call. */
const TEXT_MAX = 200;
/** Ten days: longer than anything plays. */
const SECONDS_MAX = 864_000;
const NUMBER_MAX = 100_000;
/** How much of a title is quoted in a line of the activity list. */
const QUOTE_MAX = 60;

/**
 * Whether a call may be believed.
 *
 * With a token, the call must carry it as a Bearer token and where it came
 * from does not matter. Without one, it must come from a configured Apple
 * TV's own address — which is only as good as the network between them: a
 * reverse proxy or Docker's bridge makes every call arrive from the same
 * address, and an Apple TV configured by name has no address to compare. All
 * of those are refused rather than guessed at.
 *
 * Not `PanelAuth`: an empty token there admits everyone, and it reads the
 * token from the query string too, which is how tokens end up in logs.
 */
export function admits(
  token: string,
  authorization: string | undefined,
  address: string | null | undefined,
  hosts: readonly string[],
): boolean {
  if (token) {
    const bearer = typeof authorization === 'string' ? /^bearer[ \t]+(.+)$/i.exec(authorization.trim()) : null;
    return bearer !== null && sameSecret(bearer[1] ?? '', token);
  }
  if (typeof address !== 'string' || !address) return false;
  const from = plainAddress(address);
  return hosts.some((host) => typeof host === 'string' && host !== '' && plainAddress(host) === from);
}

/**
 * Constant-time comparison. `timingSafeEqual` throws on a length mismatch,
 * which would itself say how long the token is, so lengths are compared
 * first and a mismatch still burns a comparison (as http/auth.ts does).
 */
function sameSecret(candidate: string, expected: string): boolean {
  const given = Buffer.from(candidate, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  if (given.length !== wanted.length) {
    timingSafeEqual(wanted, wanted);
    return false;
  }
  return timingSafeEqual(given, wanted);
}

/**
 * A call's body, cleaned — or null when it is not an object at all.
 *
 * `hint` is the last piece of the address the call was made to, for somebody
 * who gave each of Zuno's four fields its own (`…/webhook/paused`): it names
 * the event when the body does not. A call that names none is a test.
 */
export function parseWebhook(body: unknown, hint: string | null, now: number): ZunoCall | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const given = body as Record<string, unknown>;
  const type = given['type'];
  return {
    event: eventOf(given['event']) ?? eventOf(hint) ?? 'test',
    at: now,
    device: clean(given['device'], TEXT_MAX),
    profile: clean(given['profile'], TEXT_MAX),
    title: clean(given['title'], TEXT_MAX),
    type: type === 'movie' || type === 'episode' ? type : null,
    show: clean(given['show'], TEXT_MAX),
    season: countOf(given['season']),
    episode: countOf(given['episode']),
    dynamicRange: clean(given['dynamic_range'], TEXT_MAX),
    position: secondsOf(given['position']),
    duration: secondsOf(given['duration']),
  };
}

function eventOf(raw: unknown): ZunoEvent | null {
  if (typeof raw !== 'string') return null;
  const word = raw.trim().toLowerCase();
  return EVENTS.find((event) => event === word) ?? null;
}

function secondsOf(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= SECONDS_MAX ? raw : null;
}

function countOf(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= NUMBER_MAX ? raw : null;
}

/**
 * Which Apple TV a call is from, or null when it cannot be put to one.
 *
 * By where it came from, when that is an Apple TV's own address. Otherwise by
 * what the device calls itself — "Living Room Apple TV" against the panel's
 * "Living Room" — when exactly one Apple TV answers to that. Otherwise, when
 * there is only one Apple TV, it is that one: unless the call says it is
 * from a phone or a tablet, which send the very same calls.
 */
export function appleTvOf(
  address: string | null | undefined,
  device: string | null,
  appleTvs: readonly AppleTvConfig[],
): AppleTvConfig | null {
  if (typeof address === 'string' && address) {
    const from = plainAddress(address);
    const at = appleTvs.find((tv) => plainAddress(tv.host) === from);
    if (at) return at;
  }
  // The very same name before a name inside another: "Living Room 2" is not "Living Room".
  const exact = appleTvs.filter((tv) => sameText(device, tv.name));
  if (exact.length === 1) return exact[0] ?? null;
  const named = appleTvs.filter((tv) => alike(device, tv.name));
  if (named.length === 1) return named[0] ?? null;
  if (named.length === 0 && appleTvs.length === 1 && !isHandheld(device)) return appleTvs[0] ?? null;
  return null;
}

/** Zuno names a phone or a tablet by what it is, not by what its owner called it. */
function isHandheld(device: string | null): boolean {
  const name = (device ?? '').trim().toLowerCase();
  return name === 'iphone' || name === 'ipad';
}

/**
 * A call as one line of the activity list. `placed` is whether it was put to
 * an Apple TV; one that was not says where it claims to be from instead.
 */
export function sayOf(call: ZunoCall, placed: boolean): string {
  const who = placed || !call.device ? 'Zuno' : `Zuno on "${clip(call.device, 40)}"`;
  const what = call.title ? `"${clip(call.title, QUOTE_MAX)}"` : 'something';
  switch (call.event) {
    case 'playing':
      return `${who} says ${what} is playing`;
    case 'paused':
      return `${who} says ${what} is paused`;
    case 'credits':
      return `${who} says the credits of ${what} have begun`;
    case 'finished':
      return `${who} says ${what} has finished`;
    default:
      return `${who} sent a test call`;
  }
}
