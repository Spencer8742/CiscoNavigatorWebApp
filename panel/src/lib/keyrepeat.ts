/**
 * A key that repeats while it is held, the way an arrow on a remote does.
 *
 * It presses once as the finger comes down, waits `REPEAT_AFTER_MS` to see
 * whether the finger means to stay, and then presses again every
 * `REPEAT_EVERY_MS` until it is released. One tap is one step, always; a
 * hold is how a long row is crossed without twenty taps.
 *
 * **It stops by itself.** A wall panel does not promise that every finger
 * that came down is reported lifting (docs/ROOMOS.md §6), and a key that
 * never heard its release would walk focus across the television for as
 * long as the panel was on. So a hold is `REPEAT_MOST` presses at the most,
 * which is longer than any row and short enough to be a stumble rather than
 * a runaway.
 */

/** How long a finger rests on a key before the key starts to repeat. */
export const REPEAT_AFTER_MS = 450;

/**
 * How often a held key presses. About six a second: quick enough to cross a
 * row, slow enough that each press has reached the device before the next is
 * sent, so letting go stops where the eye says it should.
 */
export const REPEAT_EVERY_MS = 170;

/** The most a single hold presses, the first press included: about eight seconds. */
export const REPEAT_MOST = 45;

/** The clock a held key repeats by. A test brings its own. */
export interface KeyTimer {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface HeldKey {
  /** The finger lifted, or is gone some other way. Safe to call twice. */
  release(): void;
}

const TIMER: KeyTimer = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Hold a key down from now. `press` is called at once, and for each repeat. */
export function holdKey(press: () => void, timer: KeyTimer = TIMER): HeldKey {
  let sent = 0;
  let waiting: unknown = null;
  let over = false;

  const again = (): void => {
    waiting = null;
    if (over) return;
    press();
    sent += 1;
    if (sent < REPEAT_MOST) waiting = timer.set(again, REPEAT_EVERY_MS);
  };

  press();
  sent = 1;
  waiting = timer.set(again, REPEAT_AFTER_MS);

  return {
    release() {
      over = true;
      if (waiting !== null) timer.clear(waiting);
      waiting = null;
    },
  };
}
