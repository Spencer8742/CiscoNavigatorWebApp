/**
 * Which speaker the panel shows when nobody has picked one.
 *
 * Kept apart from the signals that drive it (state/selectors.ts) because the
 * rule is all timing, and timing is only testable with the clock passed in.
 */

/** What the rule needs to know about a speaker. */
export interface Shown {
  id: string;
  name: string;
  state: string;
  syncedTo: string | null;
}

/**
 * How much a speaker deserves the screen: 3 for leading something that is
 * playing, 2 for playing along with another, 1 for holding something paused,
 * 0 for idle.
 */
function standing(s: Shown | undefined): number {
  if (!s) return -1;
  if (s.state === 'playing') return s.syncedTo ? 2 : 3;
  if (s.state === 'paused' || s.state === 'buffering') return 1;
  return 0;
}

/**
 * The speaker `media.default` asks for, given the one being shown now.
 *
 * With a named default this is just that speaker. With `active` it is the
 * speaker most worth showing, and **the one already shown keeps the screen
 * whenever it is as good as any other**. Without that rule two rooms playing
 * at once is decided by the order of their names, and the screen changes
 * rooms under a finger when a second one starts.
 */
export function wantedPlayer(all: readonly Shown[], preference: string, shown: string): string {
  const first = all[0]?.id ?? '';

  if (preference !== 'active') {
    const named = all.find(
      (s) => s.id === preference || s.name.toLowerCase() === preference.toLowerCase(),
    );
    return named?.id ?? first;
  }

  let best: Shown | undefined;
  for (const s of all) {
    if (standing(s) > standing(best)) best = s;
  }
  const current = all.find((s) => s.id === shown);
  if (current && standing(current) >= standing(best)) return current.id;
  return best?.id ?? first;
}

/**
 * How long the shown speaker keeps the screen after it stops playing.
 *
 * Choosing a new song stops the speaker for a moment: the queue is emptied,
 * the new track is fetched, and only then does it play. For that second or
 * three it is "idle", and a screen that follows whatever is playing would
 * leave for another room: one paused on last night's album, say. The next tap
 * then goes to the wrong speaker, and what is on screen is not the song just
 * picked. So a speaker that has only just stopped is given this long to start
 * again before anything else is shown in its place.
 */
export const SETTLE_MS = 8000;

export interface ShownState {
  /** The speaker on screen. Empty before the first one is known. */
  id: string;
  /** Its standing when last looked at, to notice it dropping. */
  standing: number;
  /** When it last dropped. */
  droppedAt: number;
  /** Until when somebody is using its controls. */
  busyUntil: number;
}

export function newShownState(): ShownState {
  return { id: '', standing: -1, droppedAt: 0, busyUntil: 0 };
}

/**
 * Look at the speakers again and decide whether to show a different one.
 *
 * Changes `state.id` when the time has come. Otherwise returns how many
 * milliseconds to wait before looking again, or null when the speaker on
 * screen is the right one and there is nothing to wait for.
 */
export function followPlayers(
  state: ShownState,
  all: readonly Shown[],
  preference: string,
  now: number,
): number | null {
  const current = all.find((s) => s.id === state.id);
  const rank = standing(current);
  if (rank < state.standing) state.droppedAt = now;
  state.standing = rank;

  const wanted = wantedPlayer(all, preference, state.id);
  if (wanted === state.id) return null;

  // Nothing on screen yet, or what was there has left the household: no wait.
  const wait = current ? Math.max(state.droppedAt + SETTLE_MS, state.busyUntil) - now : 0;
  if (wait > 0) return wait;

  state.id = wanted;
  state.standing = standing(all.find((s) => s.id === wanted));
  return null;
}
