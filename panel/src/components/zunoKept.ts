import { signal } from '@preact/signals';
import { zuno } from '~/net/socket.ts';
import { markActivity, showToast } from '~/state/ui.ts';
import type { PlexCheckRow, ZunoActivity, ZunoPlaying, ZunoRequest, ZunoResult } from '@shared/protocol.ts';

/**
 * What the panel keeps of Zuno from one screen to the next, and the words
 * it puts to what it is told.
 *
 * Only the screen that is showing is mounted, so anything a component held
 * would be gone the moment somebody looked at another page — and Zuno's
 * check is run from Settings, something is put right on the Apple TV page,
 * and the check is what is looked at on coming back. So what the checks
 * said, which key is still waiting and what is being moved are kept here,
 * in signals, and the components read them.
 *
 * Nothing here is stored: a panel that reloads starts it again.
 */

/* ── Sending ──────────────────────────────────────────────────────────── */

/**
 * The key of Zuno's check that is waiting, by a name of its own
 * (`zunoKeyName`), or null.
 *
 * One at a time. A check wakes the Apple TV and a try moves the picture on
 * it: two of them out at once would each be reading what the other did.
 */
export const zunoBusy = signal<string | null>(null);

/**
 * A key's name in `zunoBusy`: what it does, and the Apple TV it does it on.
 *
 * Both, because the same three keys are drawn for each Apple TV: the name
 * is how a key tells that the request which is out is its own, and is not
 * the one that says "Checking…" for a check of the next television.
 */
export function zunoKeyName(what: 'check' | 'seek' | 'skip', target: string): string {
  return `${what}:${target}`;
}

/**
 * Ask something of Zuno for a key of its check.
 *
 * The key says it is waiting until this settles (`zunoBusy`), and a refusal
 * is said in the backend's own sentence. `then` is for what only the key
 * knows to do next: keep the rows that came back.
 */
export function zunoAsk(key: string, req: ZunoRequest, then?: (result: ZunoResult) => void): void {
  markActivity();
  if (zunoBusy.value !== null) return;
  zunoBusy.value = key;
  zuno(req)
    .then((result) => then?.(result))
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Zuno did not respond', 'error'))
    .finally(() => {
      zunoBusy.value = null;
    });
}

/* ── Moving it ────────────────────────────────────────────────────────── */

/** A title on its way from one Apple TV to another: asked for, and not yet answered. */
export interface ZunoMove {
  /** The Apple TV it is leaving, as a target id (`atv:<id>`). */
  from: string;
  /** Where it is going, with the name that is said while it is on its way. */
  to: { id: string; name: string };
}

/**
 * The move that is out, or null.
 *
 * Kept here rather than in the remote that asked (ZunoNow.tsx). The remote
 * is one component drawn for whichever Apple TV is being looked at, so what
 * it held would go with it to the next one, and the card of an Apple TV
 * nothing was leaving would say "Moving to". With where it is leaving
 * written down, only that Apple TV's card says so.
 *
 * It is also all that stops a second move while the first is out, and that
 * has to hold on every card: a move starts the title on one television and
 * stops it on another, and two of them crossing leave it on neither.
 */
export const zunoMoving = signal<ZunoMove | null>(null);

/**
 * Move what Zuno is playing from one Apple TV to another.
 *
 * Nothing is sent while another move is out (`zunoMoving`), wherever that
 * one was asked from. What came of it is said as a toast.
 */
export function zunoMove(from: string, to: ZunoMove['to']): void {
  if (zunoMoving.value !== null) return;
  markActivity();
  zunoMoving.value = { from, to };
  zuno({ kind: 'move', from, to: to.id })
    // "Sent", as for any link: it has been asked to start there, not seen to.
    .then(() => showToast(`Sent to Zuno on ${to.name}`))
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not move it', 'error'))
    .finally(() => {
      zunoMoving.value = null;
    });
}

/* ── What is playing ──────────────────────────────────────────────────── */

/**
 * The line over a title on Zuno's remote: the app, then whatever else is
 * known — that it is buffering, how it is getting here (for the panel of
 * whoever runs the server: `details` is `prefs.plexServerDetails`), and the
 * dynamic range and the profile when Zuno's webhook said them.
 */
export function zunoHeadLine(playing: ZunoPlaying, details: boolean): string {
  return [
    'Zuno',
    playing.state === 'buffering' ? 'Buffering' : null,
    details ? playing.delivery : null,
    playing.dynamicRange,
    playing.profile,
  ].filter(Boolean).join(' · ');
}

/* ── What Zuno answers to ─────────────────────────────────────────────── */

/** What the checks said of one Apple TV, since the panel was loaded. */
export interface ZunoBench {
  check?: PlexCheckRow[];
  seek?: PlexCheckRow;
  skip?: PlexCheckRow;
}

/** By target (`atv:<id>`). */
export const zunoBench = signal<Record<string, ZunoBench>>({});

/**
 * The Apple TV whose Zuno is being looked at under Settings › Plex, as a
 * target id, or null before one is picked: the check is one Apple TV's at a
 * time, and is still that one's after a look at another page.
 */
export const zunoChecked = signal<string | null>(null);

/** Keep what a check or a try said of a target, beside what the others said. */
export function zunoBenchKeep(target: string, said: ZunoBench): void {
  zunoBench.value = { ...zunoBench.value, [target]: { ...zunoBench.value[target], ...said } };
}

/* ── Activity ─────────────────────────────────────────────────────────── */

/** The word set beside a line of the activity list: what kind of thing it records. */
export const ZUNO_ACTIVITY_WORD: Record<ZunoActivity['kind'], string> = {
  link: 'Link',
  key: 'Key',
  heard: 'Heard',
  seen: 'Seen',
  problem: 'Problem',
};

/**
 * The lines of the activity list that belong to one Apple TV: its own, and
 * the ones that could not be put to any Apple TV — a call from Zuno that
 * named a device nobody recognised is exactly what somebody reading the
 * list is trying to find.
 */
export function zunoActivityFor(activity: readonly ZunoActivity[], target: string): ZunoActivity[] {
  return activity.filter((line) => line.target === target || line.target === null);
}
