/**
 * The small things every part of the Zuno module says the same way: how two
 * names are compared, how untrusted text is made fit to show, how a position
 * is written in a sentence.
 *
 * Nothing here talks to anything.
 */

/**
 * Characters that are not part of any word somebody typed: the control codes,
 * and the invisible ones that turn text round or hide in it. A title or a
 * device name arrives from the network and ends up on every panel, so none of
 * these goes through.
 */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * Text from outside, made fit to keep and to show: a string and nothing
 * else, with control characters gone, whitespace collapsed, and no longer
 * than `max` characters. Null when nothing is left.
 */
export function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // By character rather than by code unit, so that a cut never lands inside one.
  const letters = Array.from(text);
  return letters.length <= max ? text : letters.slice(0, max).join('').trimEnd();
}

/** The same, for a sentence of this module's own that quotes something: cut with an ellipsis. */
export function clip(text: string, max: number): string {
  const letters = Array.from(text.replace(UNSEEN, ' ').replace(/\s+/g, ' ').trim());
  return letters.length <= max ? letters.join('') : `${letters.slice(0, max - 1).join('').trimEnd()}…`;
}

function fold(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** The same words, whatever the case. Nothing is never the same as nothing. */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = fold(a);
  return x !== '' && x === fold(b);
}

/**
 * The same name, or one inside the other: "Living Room" is what a panel calls
 * the Apple TV that calls itself "Living Room Apple TV".
 */
export function alike(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = fold(a);
  const y = fold(b);
  return x !== '' && y !== '' && (x === y || x.includes(y) || y.includes(x));
}

/** "12:03", "1:02:03": a position as it is written on the bar. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const two = (n: number): string => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
}

/**
 * An address as it is compared: an IPv4 address that arrived over a socket
 * listening for both families is written `::ffff:192.168.1.40`, and is the
 * same place as `192.168.1.40`. Anything else is left exactly as it is.
 */
export function plainAddress(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped?.[1] ?? address;
}
