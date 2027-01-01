import { signal } from '@preact/signals';
import { zuno } from '~/net/socket.ts';
import { markActivity, showToast } from '~/state/ui.ts';
import { chooseZunoTarget, zunoTakes } from '~/state/zuno.ts';
import type {
  PlexCheckRow,
  PlexItem,
  ZunoActivity,
  ZunoPlaying,
  ZunoRequest,
  ZunoResult,
} from '@shared/protocol.ts';

/**
 * What the Zuno page keeps between visits, and the words it puts to what it
 * is told (screens/Zuno.tsx and the components it is made of).
 *
 * Only the screen that is showing is mounted, so anything a component held
 * would be gone the moment somebody looked at another page — and this page
 * is a test bench: a check is run, something is put right on the Apple TV
 * page, and the check is what is looked at on coming back. So what was
 * typed, what the library answered, what the checks said, which key is
 * still waiting and what is being moved are all kept here, in signals, and
 * the components read them.
 *
 * Nothing here is stored: it is a place within a page, and a panel that
 * reloads starts it again.
 */

/* ── Sending ──────────────────────────────────────────────────────────── */

/**
 * The key that is waiting on Zuno, by a name of its own (`zunoKeyName`), or
 * null.
 *
 * One at a time for the whole page. Nearly everything here is a link opened
 * on one television, which may have to be woken first: two on their way at
 * once would arrive in whichever order the Apple TV got round to them, and
 * what was then seen to play could not be put down to either.
 */
export const zunoBusy = signal<string | null>(null);

/**
 * A key's name in `zunoBusy`: what it does, the Apple TV it does it on and,
 * for a key of a title's sheet, the title.
 *
 * All of it, because the page draws the same key over again: Play for the
 * next title, Open Zuno and Check on the next Apple TV's tab. The name is
 * how a key tells that the request which is out is its own, and a name that
 * was only "play" made every title's Play the one that was sending — a
 * spinner on a key nobody had pressed, where it should have been a key that
 * cannot be pressed yet.
 */
export function zunoKeyName(
  what: 'play' | 'over' | 'show' | 'open' | 'search' | 'join' | 'check' | 'seek' | 'skip',
  target: string,
  id?: string,
): string {
  return id === undefined ? `${what}:${target}` : `${what}:${target}:${id}`;
}

/**
 * Send something to Zuno for a key of the page.
 *
 * The key says it is waiting until this settles (`zunoBusy`). A link that
 * went is said back word for word — on a page for finding out what Zuno
 * answers to, seeing exactly what was sent is the point — and a refusal is
 * the backend's own sentence. `then` is for what only the key knows to do
 * next: close its sheet, keep a check's rows.
 */
export function zunoAsk(key: string, req: ZunoRequest, then?: (result: ZunoResult) => void): void {
  markActivity();
  if (zunoBusy.value !== null) return;
  zunoBusy.value = key;
  zuno(req)
    .then((result) => {
      if (result.kind === 'sent') {
        // Said twice. The toast is one line for three seconds, wherever on
        // the page the key was; the link, which can be longer than a toast,
        // stays whole on the Apple TV's card until the next one goes.
        zunoSent.value = {
          ...zunoSent.value,
          [result.target]: { link: result.link, confirmed: result.confirmed, at: Date.now() },
        };
        showToast(zunoSentLine(result));
      }
      then?.(result);
    })
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Zuno did not respond', 'error'))
    .finally(() => {
      zunoBusy.value = null;
    });
}

/** A link that went to an Apple TV: what was sent, whether the Apple TV acknowledged it, and when. */
export interface ZunoSent {
  link: string;
  confirmed: boolean;
  at: number;
}

/** The last link this panel sent to each Apple TV, by target (`atv:<id>`), since the panel was loaded. */
export const zunoSent = signal<Record<string, ZunoSent>>({});

/**
 * What to say of a link that went, in the one line a toast has: the link
 * itself, or — when the Apple TV took it without answering — what to do
 * about that first, so that it is the link a narrow toast cuts short.
 *
 * Never "playing" and never "opened": the Apple TV was handed a link, and
 * what Zuno made of it is only known from what is then seen to play.
 */
export function zunoSentLine(sent: { link: string; confirmed: boolean }): string {
  return sent.confirmed
    ? `Sent ${sent.link}`
    : `Look at the television: the Apple TV did not confirm ${sent.link}`;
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
 * is one component drawn for whichever Apple TV the page is on, so what it
 * held went with it to the next tab, and the card of an Apple TV nothing
 * was leaving said "Moving to". With where it is leaving written down, only
 * that Apple TV's card says so.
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
    .then(() => {
      // The Zuno page follows the film to where it went. "Sent", as for
      // any link: it has been asked to start there, not seen to.
      chooseZunoTarget(to.id);
      showToast(`Sent to Zuno on ${to.name}`);
    })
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

/* ── Play something ───────────────────────────────────────────────────── */

/** What is in the search field, as it was typed. "Search in Zuno" sends it too. */
export const zunoSearch = signal('');

/** What the library was last asked for: the field, when Search was pressed. Empty is the front page. */
export const zunoSearched = signal('');

/**
 * Which of Zuno's two links a play is written as (shared/protocol.ts,
 * `ZunoRequest`). Kept for the page rather than for a title: somebody
 * finding out which one their Zuno takes tries it on several.
 */
export const zunoVia = signal<'ratingKey' | 'item'>('ratingKey');

/** A search as it is sent: one space between words and none at the ends, as the Plex page sends one. */
export function zunoQuery(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A row of posters: a shelf of the library's front page, or of a search. */
export interface ZunoShelf {
  title: string;
  items: PlexItem[];
}

/** How many posters a shelf is cut to. It is a place to start something from, not a library to page through. */
export const ZUNO_SHELF_MAX = 12;

/**
 * The shelves the page draws from what the library answered: only what Zuno
 * can be sent (state/zuno.ts `zunoTakes` — a collection, a playlist or a
 * trailer is left off rather than offered and refused), cut to a row, and
 * without the shelves that leaves empty.
 */
export function zunoShelves(sections: readonly ZunoShelf[]): ZunoShelf[] {
  return sections
    .map((section) => ({
      title: section.title,
      items: section.items.filter((item) => zunoTakes(item.kind)).slice(0, ZUNO_SHELF_MAX),
    }))
    .filter((section) => section.items.length > 0);
}

/** An answer of the library's, with what it was asked and when. */
export interface ZunoKept {
  key: string;
  at: number;
  shelves: ZunoShelf[];
}

/** The front page's shelves and the last search's, each as last answered. */
export const zunoKept = {
  home: signal<ZunoKept | null>(null),
  search: signal<ZunoKept | null>(null),
};

/**
 * What an answer is an answer to: the search, and which libraries this
 * panel has (`prefs.plexLibraries`). A panel whose libraries are changed in
 * Settings is asking a different question.
 */
export function zunoShelvesKey(query: string, libraries: readonly string[] | null): string {
  return JSON.stringify([query, libraries]);
}

/** How long an answer is shown without asking again: Continue Watching moves on as things are watched. */
export const ZUNO_SHELVES_FRESH_MS = 5 * 60_000;

/**
 * Whether the library should be asked: nothing is kept for this question,
 * or what is kept has gone stale. Coming back to the page a moment after
 * leaving it asks nothing.
 */
export function zunoShelvesWanted(kept: ZunoKept | null, key: string, now = Date.now()): boolean {
  return kept === null || kept.key !== key || now - kept.at >= ZUNO_SHELVES_FRESH_MS;
}

/* ── On the television ────────────────────────────────────────────────── */

/** The screening code in its field, as far as it has been typed. */
export const zunoJoin = signal('');

/** A screening's code as it is typed: letters and digits, in capitals, no longer than Zuno writes one. */
export function zunoCode(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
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
 * The lines of the activity list that belong on one Apple TV's page: its
 * own, and the ones that could not be put to any Apple TV — a call from
 * Zuno that named a device nobody recognised is exactly what somebody
 * looking at this page is trying to find.
 */
export function zunoActivityFor(activity: readonly ZunoActivity[], target: string): ZunoActivity[] {
  return activity.filter((line) => line.target === target || line.target === null);
}
