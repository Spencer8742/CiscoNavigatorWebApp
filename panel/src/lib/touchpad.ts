/**
 * The Apple TV pad: a finger on the panel, turned into a finger on the Apple
 * TV's own touch surface.
 *
 * The pad used to wait for the finger to lift and then send the whole swipe,
 * which the Apple TV was asked to replay at one even speed. Nothing on the
 * television moved until you let go; then it moved late, and without the
 * flick you had given it. Every step is sent as it happens instead, so the
 * television follows the finger and works out its own coasting from how the
 * finger left.
 *
 * **The surface is the size of a remote, not the size of the pad.** The Apple
 * TV's surface is a square, 1000 by 1000. Stretching that over the pad made a
 * swipe count by the pad's shape: on a wall panel, where the pad is more than
 * twice as wide as it is tall, a sideways swipe needed more than twice the
 * travel of the same swipe up or down. Travel now counts the same in every
 * direction and on every screen: `SURFACE_PX` of it crosses the whole surface.
 * Where the finger lands on the pad is where it lands on the surface — the
 * left of the pad is the left of the surface — so a swipe that starts at one
 * side has the whole surface ahead of it.
 *
 * **Running off the edge is a lift.** On the remote, a finger that reaches the
 * edge of the glass leaves it, still moving, and the television coasts. Here
 * the finger is still on the panel, so holding it at the edge would read as a
 * finger that stopped and kill the flick. It is lifted at the edge instead,
 * at the moment and place it crossed, and put down again if it comes back.
 *
 * **A tap is a finger that never moved.** Nothing is sent until the finger
 * has travelled `TAP_SLOP_PX`; one that lifts before then is a tap, and the
 * caller presses Select. It used to be anything shorter than a twelfth of
 * the pad, which turned a short flick into a press.
 */

import type { AppleTvTouch } from '@shared/protocol.ts';

/** How far a finger may wander and still be a tap. */
export const TAP_SLOP_PX = 10;

/**
 * The travel, in CSS pixels, that crosses the Apple TV's whole touch surface
 * — about 50 mm on a wall panel or a phone, a little more than the remote's
 * own glass, for a finger at arm's length rather than a thumb. A smaller
 * number makes the pad more sensitive.
 */
export const SURFACE_PX = 300;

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

interface Point {
  x: number;
  y: number;
  /** Milliseconds since the finger came down. */
  at: number;
}

const clamp = (value: number): number => Math.max(0, Math.min(1000, value));
const within = (point: Point): boolean =>
  point.x >= 0 && point.x <= 1000 && point.y >= 0 && point.y <= 1000;

/** How far along the way from `from` (on the surface) to `to` the edge is. */
function edge(from: number, to: number): number {
  if (to > 1000) return (1000 - from) / (to - from);
  if (to < 0) return from / (from - to);
  return 1;
}

/**
 * Follow one finger from the moment it comes down at `downX`, `downY`.
 *
 * `send` is given each step for the Apple TV, in order. Positions and times
 * are worked in fractions and rounded only as they are sent, so a slow drag
 * does not lose the parts of a unit it moves by.
 */
export function padTouch(
  rect: PadRect,
  downX: number,
  downY: number,
  downAt: number,
  send: (touch: AppleTvTouch) => void,
): PadTouch {
  const gain = 1000 / Math.min(SURFACE_PX, Math.max(rect.width, rect.height, 1));
  const x0 = clamp(((downX - rect.left) / (rect.width || 1)) * 1000);
  const y0 = clamp(((downY - rect.top) / (rect.height || 1)) * 1000);

  /** Past the slop: this is a swipe, not a tap. */
  let moved = false;
  /** A finger is down on the Apple TV. */
  let live = false;
  /** Where the finger was last seen, and when. */
  let last: Point = { x: x0, y: y0, at: 0 };

  const emit = (phase: AppleTvTouch['phase'], point: Point): void => {
    send({
      phase,
      x: Math.round(clamp(point.x)),
      y: Math.round(clamp(point.y)),
      at: Math.round(point.at * 10) / 10,
    });
  };

  const isTap = (clientX: number, clientY: number): boolean => {
    if (!moved && Math.hypot(clientX - downX, clientY - downY) >= TAP_SLOP_PX) moved = true;
    return !moved;
  };

  const seen = (clientX: number, clientY: number, now: number): Point => ({
    x: x0 + (clientX - downX) * gain,
    y: y0 + (clientY - downY) * gain,
    // Two events can carry one timestamp, and a finger in two places at once
    // is infinitely fast.
    at: Math.max(now - downAt, last.at + 1),
  });

  /** Lift at `next` — or, if that is off the surface, where the edge was crossed. */
  const lift = (next: Point): void => {
    const part = Math.min(edge(last.x, next.x), edge(last.y, next.y));
    emit('end', {
      x: last.x + (next.x - last.x) * part,
      y: last.y + (next.y - last.y) * part,
      at: Math.max(last.at + (next.at - last.at) * part, last.at + 0.1),
    });
    live = false;
  };

  return {
    move(clientX, clientY, now) {
      if (isTap(clientX, clientY)) return;
      const next = seen(clientX, clientY, now);
      if (within(next)) {
        emit(live ? 'move' : 'start', next);
        live = true;
      } else if (live) {
        lift(next);
      }
      last = next;
    },

    end(clientX, clientY, now) {
      if (isTap(clientX, clientY)) return true;
      if (live) lift(seen(clientX, clientY, now));
      return false;
    },

    cancel() {
      if (live) lift({ ...last, at: last.at + 1 });
    },
  };
}
