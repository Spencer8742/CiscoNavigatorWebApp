/**
 * What Settings → Video playback says, in the words it says it in.
 *
 * Apart from the screen because these lines are the result. Whoever runs the
 * test on a wall reads them back to whoever decides what to build, so "played
 * as a stream only" has to mean exactly one thing, and the cases that look
 * like success and are not — a film with its sound dropped, a picture that
 * arrives a frame in three — have to be said rather than shown in green.
 */
import {
  FORMATS,
  PLAY_SECONDS,
  type FormatId,
  type FormatReport,
  type FormatSupport,
  type PlaybackAttempt,
  type PlaybackDevice,
  type PlaybackProgress,
} from './playback-test.ts';

export interface Reading {
  text: string;
  /** `data-tone` for the value: ok, warn or danger. Plain where absent. */
  tone?: 'ok' | 'warn' | 'danger';
}

export interface Verdict extends Reading {
  /** What the engine said of a way that failed, a line each. */
  notes: string[];
}

/** What the engine says of a format before anything is played. */
export function claimed({ file, stream }: FormatSupport): Reading {
  if (file && stream) return { text: 'supported', tone: 'ok' };
  if (file) return { text: 'supported as a file only', tone: 'warn' };
  if (stream) return { text: 'supported as a stream only', tone: 'warn' };
  return { text: 'not supported', tone: 'danger' };
}

/** The step under way, in words that follow "playing". */
export function how({ step }: Pick<PlaybackProgress, 'step'>): string {
  return step === 'film' ? 'at film rate' : `as a ${step}`;
}

/**
 * One format's result across both ways of playing it.
 *
 * A clip that reached its end is not thereby played: played from its
 * address, a track the engine cannot decode is dropped and the rest plays
 * without a word. So each way is also asked whether it had a picture and
 * whether any sound was decoded.
 */
export function verdict({ stream, file }: Pick<FormatReport, 'stream' | 'file'>): Verdict {
  const ways = [
    ['stream', stream],
    ['file', file],
  ] as const;
  const played = ways.flatMap(([way, result]) => (result?.completed ? [{ way, lacks: lacking(result) }] : []));
  // Tried, and did not play. A test that was left says nothing of the format.
  const failed = ways.flatMap(([way, result]) =>
    result && !result.completed && result.fault !== 'stopped' ? [{ way, result }] : [],
  );

  if (played.length === 0) {
    const [first, second] = failed;
    if (!first) return { text: 'stopped', tone: 'warn', notes: [] };
    // Two different failures are two findings, and each keeps its name.
    if (second && !alike(first.result, second.result)) {
      return { text: 'did not play', tone: 'danger', notes: failed.map(labelled) };
    }
    // A format the engine has no decoder for fails both ways alike: said once.
    const { fault, problem, detail } = first.result;
    return { text: problem ?? 'failed', tone: toneOf(fault), notes: detail ? [detail] : [] };
  }

  const notes = failed.map(labelled);
  // Not tried as a stream is the engine having said it takes no such stream.
  if (!stream) notes.push('As a stream: not taken by Media Source');

  const [first, second] = played;
  if (first && second) {
    const whole = !first.lacks && !second.lacks;
    return {
      text: whole ? 'played as a stream and as a file' : `played as a stream${first.lacks}, as a file${second.lacks}`,
      tone: whole ? 'ok' : 'warn',
      notes,
    };
  }
  // "Only" is a statement about the engine: said where it will not play the
  // format the other way, not where the server lacked the clip, the browser
  // wanted a touch first, or the test stopped short.
  const only = !stream || failed[0]?.result.fault === 'playback' ? ' only' : '';
  const lacks = first?.lacks ? `,${first.lacks}` : '';
  return { text: `played as a ${first?.way ?? 'file'}${only}${lacks}`, tone: 'warn', notes };
}

function alike(a: PlaybackAttempt, b: PlaybackAttempt): boolean {
  return a.problem === b.problem && a.detail === b.detail;
}

function labelled({ way, result }: { way: 'stream' | 'file'; result: PlaybackAttempt }): string {
  const { fault, problem, detail } = result;
  // The engine's message says the most, except of a clip that never arrived:
  // there it is what the engine made of the part it got, and comes second.
  const account = fault === 'clip' && problem && detail ? `${problem} (${detail})` : (detail ?? problem ?? 'failed');
  return `As a ${way}: ${account}`;
}

/** Red is for a format that failed. A browser wanting a touch, or a test that was left, is neither. */
function toneOf(fault: PlaybackAttempt['fault']): 'warn' | 'danger' {
  return fault === 'blocked' || fault === 'stopped' ? 'warn' : 'danger';
}

/** What a clip that reached its end lacked, if anything. */
function lacking(result: PlaybackAttempt): string {
  if (!hasPicture(result)) return ' with no picture';
  return result.audioBytes === 0 ? ' without sound' : '';
}

function hasPicture(result: PlaybackAttempt): boolean {
  return result.width > 0 && result.height > 0 && result.frames !== 0;
}

/** How the film-rate second went: frames shown and lost, and any waiting. */
export function smoothness(film: PlaybackAttempt): Reading {
  if (!film.completed) return { text: film.problem ?? 'failed', tone: toneOf(film.fault) };
  if (!hasPicture(film)) return { text: 'played, with no picture', tone: 'danger' };
  if (film.frames === null) return { text: 'played' };

  const dropped = film.dropped ?? 0;
  const slow = film.took !== null && film.took > PLAY_SECONDS + 1;
  const parts = [`${film.frames} frames`, `${dropped} dropped`];
  if (film.stalls > 0) parts.push(film.stalls === 1 ? 'stalled once' : `stalled ${film.stalls} times`);
  // A second longer than the clip is: the decoder set the pace, not the clock.
  if (slow) parts.push(`took ${(film.took ?? 0).toFixed(1)} s`);
  // A tenth of the frames lost, or any waiting, is a film that would judder.
  const rough = dropped > film.frames / 10 || film.stalls > 0 || slow;
  return { text: parts.join(' · '), tone: rough ? 'warn' : 'ok' };
}

/** One answer for the tone, which every five-second clip carries alike. Null until one has played. */
export function soundTrack(reports: readonly FormatReport[]): Reading | null {
  const played = reports.flatMap((r) => [r.stream, r.file]).filter((result) => result?.completed);
  if (played.length === 0) return null;
  if (played.every((result) => result?.audioBytes === 0)) return { text: 'not decoded', tone: 'danger' };
  const counted = played.some((result) => result?.audioBytes != null);
  return { text: counted ? 'decoded — did you hear the tone?' : 'played — did you hear the tone?' };
}

/** Whether the engine lists anything to play sound through. Null where it will not say. */
export function soundOutput({ outputs }: Pick<PlaybackDevice, 'outputs'>): Reading | null {
  if (outputs === null) return null;
  return outputs > 0 ? { text: 'listed by the engine' } : { text: 'none listed by the engine', tone: 'warn' };
}

/**
 * The formats this engine both plays and decodes in hardware, by name:
 * "none" where it decodes everything in software, null where it will not say.
 */
export function hardwareDecoding(
  { hardware }: Pick<PlaybackDevice, 'hardware'>,
  formats: Record<FormatId, FormatSupport>,
): string | null {
  if (FORMATS.every((format) => hardware[format.id] === null)) return null;
  const names = FORMATS.filter((f) => hardware[f.id] && (formats[f.id].file || formats[f.id].stream)).map((f) => f.name);
  return names.length > 0 ? names.join(', ') : 'none';
}
