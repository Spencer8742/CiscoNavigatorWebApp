/**
 * The Apple TV pad: a finger on the panel, turned into a finger on the Apple
 * TV's own touch surface.
 *
 * Every step is sent as it happens, so the television follows the finger and
 * works out its own coasting from how the finger left. What this file decides
 * is what the Apple TV is told the finger did, and the rule is that it is told
 * about one finger doing one thing: it comes down once, it is somewhere on the
 * surface the whole time it is down, and it lifts once, when the finger on the
 * panel does.
 *
 * **The pad is the surface.** The Apple TV's surface is a square, 1000 by
 * 1000, and the longer side of the pad is laid across the whole of it, the
 * way the touch area of Apple's own remote app is. Travel counts the same
 * across and down, so the shorter side covers a band through the middle.
 * Where the finger is on the pad is where it is on the surface.
 *
 * The surface used to be a fixed 300 px however big the pad was, and a finger
 * that ran off it was lifted at its edge and put down again if it came back.
 * On a wall panel the pad is 516 px wide, so a long swipe always ran off: the
 * Apple TV saw a finger leave at speed half-way through the swipe and coasted
 * from that, saw nothing of the rest, and was handed a second touch if the
 * finger's arc brought it back inside. Focus flew and came back — the longer
 * the swipe, the worse. A finger that stays on the pad cannot leave the
 * surface now.
 *
 * **A finger that runs off the surface has lifted.** It lifts where it
 * crossed the edge, at the moment it crossed and with the speed it had, the
 * way a finger sliding off a trackpad does, and if it comes back it is a new
 * touch. It is not held at the edge until the real finger lifts: to the Apple
 * TV that is a swipe that stopped dead, and it would not coast. Nor is the
 * edge itself a place a finger can be told to be: an Apple TV sent a touch at
 * the very edge of its surface moves focus back the way it came, so the
 * bridge lays the pad over the middle of the surface and what is the edge
 * here is short of the edge there. See `on_surface()` in bridge.py.
 *
 * **A finger that has stopped lifts cleanly.** A fingertip rolls as it leaves
 * the glass, and the panel reports the roll as a last few pixels of travel,
 * in whatever direction the finger was pointing. After a slow drag that hook
 * is the fastest thing the finger did, and passed on as it stood it was a
 * flick: focus that had been placed with care flew off as the finger let go.
 * So travel made while the finger is slow is kept back for `HOLD_MS` before
 * it is sent. If the finger lifts in that time the travel was the lift, and
 * is dropped: the Apple TV is told the finger lifted from where it last
 * stood, at rest. A finger that is travelling is sent at once, and a flick
 * still leaves with its speed.
 *
 * **A tap is a finger that never moved.** Nothing is sent until the finger
 * has travelled `TAP_SLOP_PX`; one that lifts before then is a tap, and the
 * caller presses Select.
 */

import type { AppleTvTouch } from '@shared/protocol.ts';

/** How far a finger may wander and still be a tap. */
export const TAP_SLOP_PX = 10;

/**
 * The least travel, in CSS pixels, that crosses the Apple TV's whole touch
 * surface: about 40 mm, the width of the glass on Apple's remote. A pad is
 * the whole surface along its longer side; one smaller than this is only the
 * middle of it, so that a small pad is not a twitchy one.
 */
export const MIN_SURFACE_PX = 240;

/**
 * How long travel made by a slow finger waits before it is sent, in
 * milliseconds. Long enough for the three or four reports a lifting finger
 * makes; at the speeds it applies to, short enough to put the television
 * a few pixels behind the finger at most.
 */
export const HOLD_MS = 60;

/** Slower than this, in CSS pixels a second, a finger is placing, not swiping. */
export const SLOW_PX_S = 250;

/**
 * More travel than this within `HOLD_MS` is not a finger lifting, however
 * still it was before: about 3 mm, and a fingertip does not roll that far.
 */
export const HOOK_PX = 20;

/**
 * How far back onto the surface a finger that ran off it must come before it
 * is a touch again. A finger running along an edge wanders over it and back;
 * that is not a string of touches.
 */
export const BACK_PX = 16;

/** The stretches a finger's recent speed is judged over: five, of 20 ms. */
const SPAN_MS = 20;
const SPANS = 5;
/** A finger younger than this many stretches has too little past to judge. */
const YOUNG = 3;
/** Two reports closer together than this are one moment, not a speed. */
const MIN_STEP_MS = 4;
/**
 * Two further apart than this are a finger that rested in between: a frame
 * and a half, where a finger on the move is reported every frame.
 */
const REPORT_MS = 25;

export interface PadRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PadTouch {
  /** The finger moved. `now` is the event's own time, in milliseconds. */
  move(clientX: number, clientY: number, now: number): void;
  /** The finger lifted. True when it never moved: a tap. */
  end(clientX: number, clientY: number, now: number): boolean;
  /** The finger is gone without lifting: the pad closed, or was taken over. */
  cancel(): void;
}

/** The clock travel is kept back by. A test brings its own. */
export interface PadTimer {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const TIMER: PadTimer = {
  now: () => performance.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Where the finger was, in CSS pixels, and when, in its own milliseconds. */
interface Point {
  x: number;
  y: number;
  at: number;
}

const clamp = (value: number): number => Math.max(0, Math.min(1000, value));

/**
 * Follow one finger, from the moment it came down at (`downX`, `downY`).
 *
 * `rect` is the pad's box and `downAt` the time of the event that put the
 * finger down, on the same clock `move` and `end` are given. `send` is called
 * with each step, as it is known.
 */
export function padTouch(
  rect: PadRect,
  downX: number,
  downY: number,
  downAt: number,
  send: (touch: AppleTvTouch) => void,
  timer: PadTimer = TIMER,
): PadTouch {
  const gain = 1000 / Math.max(rect.width, rect.height, MIN_SURFACE_PX);
  const centreX = rect.left + rect.width / 2;
  const centreY = rect.top + rect.height / 2;

  /** Everything the finger has lately done, told to the Apple TV or not. */
  const trail: Point[] = [{ x: downX, y: downY, at: 0 }];
  /** Travel that may yet turn out to be the finger lifting, oldest first. */
  let held: Array<{ point: Point; due: number }> = [];
  let waiting: unknown = null;
  /** The last place the Apple TV was told of; null while no finger is down there. */
  let told: Point | null = null;
  /** The finger ran off the surface and was lifted there. It is still on the glass. */
  let gone = false;
  let moved = false;
  let over = false;

  /** Where on the surface a place on the glass is. Off the pad it may be off the surface. */
  const across = (point: Point): number => 500 + (point.x - centreX) * gain;
  const down = (point: Point): number => 500 + (point.y - centreY) * gain;
  /** Is it on the surface, and at least `px` in from every edge of it? */
  const within = (point: Point, px = 0): boolean => {
    const least = px * gain;
    const x = across(point);
    const y = down(point);
    return x >= least && x <= 1000 - least && y >= least && y <= 1000 - least;
  };

  const tell = (phase: AppleTvTouch['phase'], point: Point): void => {
    send({
      phase,
      x: Math.round(clamp(across(point))),
      y: Math.round(clamp(down(point))),
      // A tenth of a millisecond is finer than any clock this comes from.
      at: Math.round(point.at * 10) / 10,
    });
  };
  const say = (point: Point): void => {
    tell(told ? 'move' : 'start', point);
    told = point;
  };

  const stop = (): void => {
    if (waiting !== null) timer.clear(waiting);
    waiting = null;
  };
  /** Send what has waited its time, and wait for the rest. */
  const release = (): void => {
    stop();
    const now = timer.now();
    while (held.length && held[0]!.due <= now) say(held.shift()!.point);
    if (held.length) waiting = timer.set(release, held[0]!.due - now);
  };
  const hold = (point: Point): void => {
    held.push({ point, due: timer.now() + HOLD_MS });
    if (waiting === null) waiting = timer.set(release, HOLD_MS);
  };
  /** It was travel after all: send it, in the order it was made. */
  const flush = (): void => {
    stop();
    for (const { point } of held) say(point);
    held = [];
  };
  const drop = (): void => {
    stop();
    held = [];
  };

  const isTap = (clientX: number, clientY: number): boolean => {
    if (!moved && Math.hypot(clientX - downX, clientY - downY) >= TAP_SLOP_PX) moved = true;
    return !moved;
  };

  /**
   * Note where the finger is. Null for a report that is no later than the
   * last: two places at one moment are not a movement, they are a speed
   * without limit, and the next report says where the finger went anyway.
   */
  const note = (clientX: number, clientY: number, now: number): Point | null => {
    const at = now - downAt;
    if (!(at >= trail[trail.length - 1]!.at + MIN_STEP_MS)) return null;
    const point = { x: clientX, y: clientY, at };
    trail.push(point);
    // Only the last stretch is ever asked about, and one point before it.
    while (trail.length > 2 && trail[1]!.at < at - (SPANS + 1) * SPAN_MS - HOLD_MS) trail.shift();
    return point;
  };

  /**
   * Where the finger was at a moment between two reports.
   *
   * A finger is only reported when it moves. Two reports a frame apart are a
   * finger that went steadily from one to the other; two a second apart are
   * one that sat at the first and then moved, in the last `REPORT_MS` of it.
   */
  const where = (at: number): Point => {
    let next = trail.length - 1;
    while (next > 0 && trail[next - 1]!.at >= at) next -= 1;
    const after = trail[next]!;
    const before = trail[next - 1];
    if (!before || at >= after.at) return after;
    const set = setOut(before, after);
    if (at <= set) return before;
    const part = (at - set) / (after.at - set);
    return { x: before.x + (after.x - before.x) * part, y: before.y + (after.y - before.y) * part, at };
  };
  /** When the finger left `before` on its way to `after`. */
  const setOut = (before: Point, after: Point): number => Math.max(before.at, after.at - REPORT_MS);
  const apart = (from: Point, to: Point): number => Math.hypot(to.x - from.x, to.y - from.y);

  /**
   * Was the finger travelling at `at`, or might this be it lifting?
   *
   * A lifting finger is one that was slow and then moved a little. So it is
   * travelling if it has gone further in the last `HOLD_MS` than a fingertip
   * rolls, or if it kept its speed up through the stretches before: all of
   * them but one, which leaves room for a single uneven report and still
   * catches a hook, which is fast for three stretches at most. A finger that
   * has only just come down has no "before" to have been slow in.
   */
  const travelling = (at: number): boolean => {
    if (apart(where(at - HOLD_MS), where(at)) > HOOK_PX) return true;
    if (at < YOUNG * SPAN_MS) return true;
    let slow = 0;
    for (let index = 0; index < SPANS; index += 1) {
      const from = at - (index + 1) * SPAN_MS;
      if (from < 0) break;
      const speed = (apart(where(from), where(from + SPAN_MS)) / SPAN_MS) * 1000;
      if (speed < SLOW_PX_S) slow += 1;
    }
    return slow <= 1;
  };

  /**
   * Lift the Apple TV's finger, as the real one was at `at`. `from` is where
   * the real one was reported last before then.
   */
  const lift = (at: number, from: Point): void => {
    if (travelling(at)) {
      // Lifted in mid-travel: the speed it left at is the Apple TV's to coast from.
      flush();
      // A flick so short that nothing of it had been sent is still a flick.
      if (!told && from.at < at && apart(from, where(at)) >= 1) say(from);
      if (told) {
        const when = Math.max(at, told.at + MIN_STEP_MS);
        tell('end', { ...where(when), at: when });
      }
    } else {
      // Lifted at rest. Whatever it did on the way up is not passed on.
      drop();
      if (told) tell('end', { x: told.x, y: told.y, at: Math.max(at, told.at + MIN_STEP_MS) });
    }
    told = null;
  };

  /**
   * When the finger crossed the edge of the surface, between a report that
   * was on it and the next, which was not.
   */
  const crossed = (before: Point, after: Point): number => {
    let part = 1;
    for (const [from, to] of [
      [across(before), across(after)],
      [down(before), down(after)],
    ] as const) {
      if (to > 1000) part = Math.min(part, (1000 - from) / (to - from));
      else if (to < 0) part = Math.min(part, from / (from - to));
    }
    const set = setOut(before, after);
    return set + part * (after.at - set);
  };

  /** The finger went from `before`, on the surface, to somewhere off it. */
  const leave = (before: Point, after: Point): void => {
    gone = true;
    // One that was never on the surface has no edge it crossed: it left from
    // where it was.
    lift(within(before) ? crossed(before, after) : before.at, before);
  };

  return {
    move(clientX, clientY, now) {
      if (over) return;
      const tap = isTap(clientX, clientY);
      const before = trail[trail.length - 1]!;
      const point = note(clientX, clientY, now);
      if (tap || !point) return;
      release();
      if (gone) {
        if (!within(point, BACK_PX)) return;
        // Back on the surface: a new touch, which begins here.
        gone = false;
      } else if (!within(point)) {
        leave(before, point);
        return;
      }
      if (travelling(point.at)) {
        flush();
        say(point);
      } else {
        hold(point);
      }
    },
    end(clientX, clientY, now) {
      if (over) return false;
      over = true;
      if (isTap(clientX, clientY)) {
        drop();
        return true;
      }
      const last = trail[trail.length - 1]!;
      // A lift whose time did not move on is a lift from where the finger was.
      const point = note(clientX, clientY, now) ?? { ...last, at: last.at + MIN_STEP_MS };
      release();
      if (gone) {
        // It had already lifted, as far as the Apple TV knows.
        drop();
      } else if (!within(point)) {
        leave(last, point);
      } else {
        lift(point.at, last);
      }
      return false;
    },
    cancel() {
      if (over) return;
      over = true;
      drop();
      if (told) tell('end', { x: told.x, y: told.y, at: told.at + 1 });
    },
  };
}
