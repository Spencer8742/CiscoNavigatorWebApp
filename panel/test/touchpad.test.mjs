import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The Apple TV pad's gesture: what a finger on the panel is sent on as.
 *
 * It used to be one message, after the finger lifted, for a swipe the Apple
 * TV then replayed. What is pinned here is the stream that replaced it: when
 * it starts, that it is the same in every direction and on every shape of
 * pad, and how it ends — including the two endings that are easy to get
 * wrong, a tap and a finger that runs off the edge of the surface.
 */

const bundle = await build({
  entryPoints: [new URL('../src/lib/touchpad.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { padTouch, SURFACE_PX, TAP_SLOP_PX } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

/** A wall panel's pad: far wider than it is tall. */
const WIDE = { left: 100, top: 50, width: 750, height: 300 };
/** Its middle. */
const MID = { x: 475, y: 200 };
/** Surface units to one pixel of travel. */
const GAIN = 1000 / SURFACE_PX;

function finger(rect, downX, downY, downAt = 1000) {
  const sent = [];
  return { sent, touch: padTouch(rect, downX, downY, downAt, (step) => sent.push(step)) };
}

describe('Apple TV pad', () => {
  it('sends nothing for a tap, and says it was one', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x + 3, MID.y - 2, 1030);
    assert.equal(touch.end(MID.x + 4, MID.y - 2, 1090), true);
    assert.deepEqual(sent, []);
  });

  it('is a tap however long the finger rests', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    assert.equal(touch.end(MID.x, MID.y, 4000), true);
    assert.deepEqual(sent, []);
  });

  it('is not a tap once the finger has travelled, even if it comes back', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x + TAP_SLOP_PX + 5, MID.y, 1040);
    touch.move(MID.x, MID.y, 1080);
    assert.equal(touch.end(MID.x, MID.y, 1100), false);
    assert.deepEqual(sent.map((step) => step.phase), ['start', 'move', 'end']);
  });

  it('follows the finger while it is still down', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x + 30, MID.y, 1016);
    assert.deepEqual(sent, [{ phase: 'start', x: 600, y: 500, at: 16 }], 'sent before the finger has lifted');
    touch.move(MID.x + 60, MID.y, 1032);
    touch.move(MID.x + 90, MID.y, 1048.4);
    assert.equal(touch.end(MID.x + 90, MID.y, 1055), false);
    assert.deepEqual(sent.slice(1), [
      { phase: 'move', x: 700, y: 500, at: 32 },
      { phase: 'move', x: 800, y: 500, at: 48.4 },
      { phase: 'end', x: 800, y: 500, at: 55 },
    ]);
  });

  it('counts travel the same across and down, whatever the shape of the pad', () => {
    for (const rect of [WIDE, { left: 0, top: 0, width: 320, height: 520 }, { left: 0, top: 0, width: 400, height: 400 }]) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const across = finger(rect, cx, cy);
      across.touch.move(cx + 60, cy, 1016);
      const down = finger(rect, cx, cy);
      down.touch.move(cx, cy + 60, 1016);
      assert.equal(across.sent[0].x - 500, Math.round(60 * GAIN), JSON.stringify(rect));
      assert.equal(down.sent[0].y - 500, Math.round(60 * GAIN), JSON.stringify(rect));
    }
  });

  it('lets a pad smaller than a remote be the whole surface', () => {
    const small = { left: 0, top: 0, width: 200, height: 120 };
    const { sent, touch } = finger(small, 10, 60);
    touch.move(110, 60, 1016);
    assert.equal(sent[0].x, 50 + 500, 'half the pad is half the surface');
  });

  it('puts the finger down on the surface where it came down on the pad', () => {
    const left = finger(WIDE, WIDE.left + 15, MID.y);
    left.touch.move(WIDE.left + 15 + 12, MID.y, 1016);
    assert.equal(left.sent[0].x, Math.round(20 + 12 * GAIN), 'the left of the pad is the left of the surface');

    // Which is what gives a swipe from one side the whole surface to cross.
    const sweep = finger(WIDE, WIDE.left, MID.y);
    sweep.touch.move(WIDE.left + SURFACE_PX - 3, MID.y, 1200);
    assert.equal(sweep.sent.at(-1).x, 990);
  });

  it('lifts a finger that runs off the edge, where and when it crossed', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    // From the middle the edge is half a surface away: 150 px.
    touch.move(MID.x + 120, MID.y, 1100);
    touch.move(MID.x + 180, MID.y + 12, 1116);
    assert.deepEqual(sent.map((step) => step.phase), ['start', 'end']);
    // Half-way through that last step, in place and in time: the speed the
    // finger left at is the speed the Apple TV coasts from.
    assert.deepEqual(sent[1], { phase: 'end', x: 1000, y: 520, at: 108 });

    // Still on the panel, still moving away: nothing more to say.
    touch.move(MID.x + 240, MID.y + 12, 1132);
    assert.equal(touch.end(MID.x + 260, MID.y + 12, 1150), false);
    assert.equal(sent.length, 2);
  });

  it('puts the finger down again when it comes back on to the surface', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x, MID.y - 100, 1100);
    touch.move(MID.x, MID.y - 200, 1116);
    touch.move(MID.x, MID.y - 120, 1200);
    touch.move(MID.x, MID.y - 60, 1216);
    touch.end(MID.x, MID.y - 60, 1220);
    assert.deepEqual(
      sent.map((step) => [step.phase, step.y]),
      [['start', 167], ['end', 0], ['start', 100], ['move', 300], ['end', 300]],
    );
  });

  it('never has the finger in two places at one time', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x + 30, MID.y, 1016);
    touch.move(MID.x + 40, MID.y, 1016);
    touch.move(MID.x + 50, MID.y, 1010);
    touch.end(MID.x + 50, MID.y, 1010);
    const times = sent.map((step) => step.at);
    assert.deepEqual(times, [16, 17, 18, 19]);
  });

  it('lifts the finger when the pad goes away under it', () => {
    const { sent, touch } = finger(WIDE, MID.x, MID.y);
    touch.move(MID.x + 30, MID.y, 1016);
    touch.cancel();
    touch.cancel();
    assert.deepEqual(sent.slice(1), [{ phase: 'end', x: 600, y: 500, at: 17 }]);

    const still = finger(WIDE, MID.x, MID.y);
    still.touch.cancel();
    assert.deepEqual(still.sent, [], 'a finger that never moved was never down on the Apple TV');
  });

  it('only ever sends whole positions on the surface', () => {
    const { sent, touch } = finger(WIDE, WIDE.left + 1, WIDE.top + 1);
    for (let i = 1; i <= 40; i += 1) touch.move(WIDE.left + 1 + i * 7.3, WIDE.top + 1 + i * 3.1, 1000 + i * 16.7);
    touch.end(WIDE.left + 400, WIDE.top + 200, 1700);
    assert.ok(sent.length > 10);
    for (const step of sent) {
      assert.ok(Number.isInteger(step.x) && step.x >= 0 && step.x <= 1000, JSON.stringify(step));
      assert.ok(Number.isInteger(step.y) && step.y >= 0 && step.y <= 1000, JSON.stringify(step));
    }
  });
});
