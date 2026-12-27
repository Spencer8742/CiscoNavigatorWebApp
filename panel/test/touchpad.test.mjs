import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The Apple TV pad's gesture: what a finger on the panel is sent on as.
 *
 * The Apple TV is told about one finger doing one thing, and most of what is
 * pinned here is what that rules out. A long swipe used to run off a surface
 * smaller than the pad, be lifted at its edge still moving, and sometimes be
 * put down again: focus flew, and came back. A finger let go after a slow
 * drag used to have the roll of its tip passed on as a flick. Both were the
 * pad inventing movement the finger never made.
 *
 * A finger that does run off the pad's surface has lifted, there and then,
 * with the speed it had. It used to be held at the edge until the real one
 * lifted, which told the Apple TV of a swipe that stopped dead; and the edge
 * of its surface is where an Apple TV sends focus back the way it came.
 */

const bundle = await build({
  entryPoints: [new URL('../src/lib/touchpad.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { padTouch, BACK_PX, HOLD_MS, HOOK_PX, MIN_SURFACE_PX, SLOW_PX_S, TAP_SLOP_PX } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

/** A wall panel's pad: wider than it is tall, and two surface units to the pixel. */
const WIDE = { left: 100, top: 50, width: 500, height: 300 };
/** Its middle. */
const MID = { x: 350, y: 200 };
const GAIN = 2;
/** A panel reports a finger sixty times a second. */
const FRAME = 16;

/**
 * A finger, and the clock it moves by. The pad is given the time of each
 * event and keeps its own clock for what it holds back; here they are one,
 * and `at` moves it on, running whatever fell due on the way.
 */
function finger(rect, downX, downY) {
  let now = 0;
  const jobs = [];
  const sent = [];
  const timer = {
    now: () => now,
    set(run, ms) {
      const job = { run, due: now + ms };
      jobs.push(job);
      return job;
    },
    clear(job) {
      const index = jobs.indexOf(job);
      if (index >= 0) jobs.splice(index, 1);
    },
  };
  const at = (time) => {
    for (;;) {
      const next = jobs.filter((job) => job.due <= time).sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      jobs.splice(jobs.indexOf(next), 1);
      now = next.due;
      next.run();
    }
    now = time;
  };
  const touch = padTouch(rect, downX, downY, 0, (step) => sent.push({ ...step, sentAt: now }), timer);
  return {
    sent,
    at,
    waiting: () => jobs.length,
    move(x, y, time) {
      at(time);
      touch.move(x, y, time);
    },
    end(x, y, time) {
      at(time);
      return touch.end(x, y, time);
    },
    cancel: () => touch.cancel(),
    /** Travel in a straight line: `speed` px a second along x, a report a frame. */
    drag(fromX, y, speed, from, until) {
      let x = fromX;
      for (let time = from + FRAME; time <= until; time += FRAME) {
        x = fromX + (speed * (time - from)) / 1000;
        this.move(x, y, time);
      }
      return x;
    },
  };
}

const phases = (sent) => sent.map((step) => step.phase);
const plain = (sent) => sent.map(({ phase, x, y, at }) => ({ phase, x, y, at }));

describe('Apple TV pad', () => {
  it('sends nothing for a tap, and says it was one', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    pad.move(MID.x + 3, MID.y - 2, 30);
    assert.equal(pad.end(MID.x + 4, MID.y - 2, 90), true);
    assert.deepEqual(pad.sent, []);
  });

  it('is a tap however long the finger rests', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    assert.equal(pad.end(MID.x, MID.y, 4000), true);
    assert.deepEqual(pad.sent, []);
  });

  it('is not a tap once the finger has travelled, even if it comes back', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    pad.move(MID.x + TAP_SLOP_PX + 20, MID.y, 20);
    pad.move(MID.x, MID.y, 40);
    assert.equal(pad.end(MID.x, MID.y, 50), false);
    assert.deepEqual(phases(pad.sent), ['start', 'move', 'end']);
  });

  it('follows the finger while it is still down', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    pad.move(MID.x + 30, MID.y, 16);
    assert.deepEqual(plain(pad.sent), [{ phase: 'start', x: 560, y: 500, at: 16 }], 'sent before the finger has lifted');
    pad.move(MID.x + 60, MID.y, 32);
    pad.move(MID.x + 90, MID.y, 48.4);
    assert.equal(pad.end(MID.x + 90, MID.y, 55), false);
    assert.deepEqual(plain(pad.sent).slice(1), [
      { phase: 'move', x: 620, y: 500, at: 32 },
      { phase: 'move', x: 680, y: 500, at: 48.4 },
      { phase: 'end', x: 680, y: 500, at: 55 },
    ]);
    assert.ok(pad.sent.every((step) => step.sentAt === step.at), 'a quick finger is not kept waiting');
  });

  describe('the pad is the surface', () => {
    it('lays its longer side across the whole of it', () => {
      const y = MID.y;
      const across = finger(WIDE, WIDE.left, y);
      across.move(WIDE.left + 50, y, 16);
      across.move(MID.x, y, 32);
      across.move(WIDE.left + WIDE.width, y, 48);
      assert.deepEqual(across.sent.map((step) => step.x), [100, 500, 1000]);

      const tall = { left: 0, top: 0, width: 216, height: 368 };
      const down = finger(tall, 108, 0);
      down.move(108, 46, 16);
      down.move(108, 184, 32);
      down.move(108, 368, 48);
      assert.deepEqual(down.sent.map((step) => step.y), [125, 500, 1000]);
    });

    it('counts travel the same across and down, whatever its shape', () => {
      for (const rect of [WIDE, { left: 0, top: 0, width: 216, height: 368 }, { left: 0, top: 0, width: 400, height: 400 }]) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const gain = 1000 / Math.max(rect.width, rect.height);
        const across = finger(rect, cx, cy);
        across.move(cx + 60, cy, 16);
        const down = finger(rect, cx, cy);
        down.move(cx, cy + 60, 16);
        assert.equal(across.sent[0].x - 500, Math.round(60 * gain), JSON.stringify(rect));
        assert.equal(down.sent[0].y - 500, Math.round(60 * gain), JSON.stringify(rect));
      }
    });

    it('gives its shorter side a band through the middle', () => {
      const pad = finger(WIDE, MID.x, WIDE.top);
      pad.move(MID.x, WIDE.top + 30, 16);
      pad.move(MID.x, WIDE.top + WIDE.height, 32);
      // 300 px at two units a pixel: 200 to 800.
      assert.deepEqual(pad.sent.map((step) => step.y), [260, 800]);
    });

    it('makes a small pad the middle of the surface, not a twitchy whole', () => {
      const small = { left: 0, top: 0, width: 120, height: 80 };
      const pad = finger(small, 0, 40);
      pad.move(60, 40, 16);
      pad.move(120, 40, 32);
      const reach = Math.round((60 * 1000) / MIN_SURFACE_PX);
      assert.deepEqual(pad.sent.map((step) => step.x), [500, 500 + reach]);
    });

    it('puts the finger on the surface where it is on the pad, wherever it came down', () => {
      // Two fingers that pass the same spot are at the same place on the
      // surface there, whichever side they set out from.
      const fromLeft = finger(WIDE, WIDE.left + 20, MID.y);
      fromLeft.move(MID.x + 40, MID.y, 16);
      const fromRight = finger(WIDE, WIDE.left + WIDE.width - 20, MID.y);
      fromRight.move(MID.x + 40, MID.y, 16);
      assert.equal(fromLeft.sent[0].x, 580);
      assert.equal(fromRight.sent[0].x, 580);
    });
  });

  describe('a long swipe', () => {
    it('is one touch from end to end of the pad', () => {
      // Edge to edge of a wall panel's pad, 480 px in a third of a second,
      // rising and falling as a hand does. The surface used to be 300 px
      // wide: this ran off it at 288 and was lifted there, still moving.
      const pad = finger(WIDE, WIDE.left + 10, MID.y);
      for (let step = 1; step <= 20; step += 1) {
        const arc = -40 * Math.sin((Math.PI * step) / 20);
        pad.move(WIDE.left + 10 + step * 24, MID.y + arc, step * FRAME);
      }
      pad.end(WIDE.left + 490, MID.y, 20 * FRAME + 4);

      assert.deepEqual(phases(pad.sent), ['start', ...Array(19).fill('move'), 'end'], 'down once, up once');
      const xs = pad.sent.map((step) => step.x);
      for (let index = 1; index < xs.length; index += 1) assert.ok(xs[index] >= xs[index - 1], 'never backwards');
      assert.equal(xs.at(-1), 980, 'all of its travel counted');
      assert.equal(pad.sent.at(-1).at, 324, 'and it lifts when the finger does');
    });
  });

  describe('a finger that runs off the surface', () => {
    const RIGHT = WIDE.left + WIDE.width;

    /** A quick swipe to the right, 40 px a frame, that leaves the pad between two reports. */
    function swipeOff() {
      const pad = finger(WIDE, 410, MID.y);
      for (const [x, time] of [[450, 16], [490, 32], [530, 48], [570, 64], [610, 80]]) pad.move(x, MID.y, time);
      return pad;
    }

    it('lifts where it crossed the edge, when it crossed, with the speed it had', () => {
      const pad = swipeOff();

      assert.deepEqual(plain(pad.sent), [
        { phase: 'start', x: 700, y: 500, at: 16 },
        { phase: 'move', x: 780, y: 500, at: 32 },
        { phase: 'move', x: 860, y: 500, at: 48 },
        { phase: 'move', x: 940, y: 500, at: 64 },
        // Three quarters of the way from one report to the next.
        { phase: 'end', x: 1000, y: 500, at: 76 },
      ]);
      const [before, lifted] = pad.sent.slice(-2);
      assert.equal((lifted.x - before.x) / (lifted.at - before.at), 5, 'as fast over its last stretch as over the rest');
      assert.equal(lifted.sentAt, 80, 'and told as soon as it was known');
    });

    it('is not held at the edge until the real finger lifts', () => {
      const pad = swipeOff();
      const told = pad.sent.length;

      pad.move(RIGHT + 60, MID.y, 96);
      pad.move(RIGHT + 90, MID.y - 10, 112);
      assert.equal(pad.end(RIGHT + 90, MID.y - 10, 130), false, 'and what it did was not a tap');

      assert.equal(pad.sent.length, told, 'nothing is sent of a finger that is off the surface');
      assert.equal(pad.waiting(), 0);
    });

    it('is a new touch when it comes back, once it is properly back', () => {
      const pad = swipeOff();
      const told = pad.sent.length;

      pad.move(RIGHT + 50, MID.y, 96);
      pad.move(RIGHT + 20, MID.y, 112);
      pad.move(RIGHT - 2, MID.y, 128);
      assert.equal(pad.sent.length, told, `not until it is ${BACK_PX} px back on`);

      pad.move(RIGHT - 20, MID.y, 144);
      pad.move(RIGHT - 40, MID.y, 160);
      pad.end(RIGHT - 40, MID.y, 166);

      assert.deepEqual(plain(pad.sent.slice(told)), [
        { phase: 'start', x: 960, y: 500, at: 144 },
        { phase: 'move', x: 920, y: 500, at: 160 },
        { phase: 'end', x: 920, y: 500, at: 166 },
      ]);
    });

    it('is one touch, not a string of them, when it runs along the edge', () => {
      // Down the right-hand side of the pad, wandering over its edge and back.
      const pad = finger(WIDE, RIGHT - 10, WIDE.top + 20);
      const drift = [-4, 2, -1, 3, -3, 4, -2, 3];
      drift.forEach((dx, index) => pad.move(RIGHT + dx, WIDE.top + 20 + (index + 1) * 30, (index + 1) * FRAME));
      pad.end(RIGHT + 3, WIDE.top + 260, 8 * FRAME + 6);

      assert.deepEqual(phases(pad.sent), ['start', 'end']);
      assert.ok(pad.sent[1].y > pad.sent[0].y, 'and it left going the way the finger was going');
    });

    it('lifts at rest when the finger was only wandering', () => {
      const pad = finger(WIDE, RIGHT - 40, MID.y);
      // 2 px a frame: it reaches the edge at 320 ms and is past it a frame on.
      pad.drag(RIGHT - 40, MID.y, SLOW_PX_S / 2, 0, 400);
      pad.end(RIGHT + 10, MID.y, 406);

      const [before, lifted] = pad.sent.slice(-2);
      assert.deepEqual(phases(pad.sent).filter((phase) => phase !== 'move'), ['start', 'end']);
      assert.deepEqual([lifted.x, lifted.y], [before.x, before.y], 'from where it last stood');
      assert.ok(lifted.x < 1000, 'which is short of the edge: what it had kept back was the leaving');
      assert.equal(lifted.at, 320, 'when it left');
      assert.equal(pad.waiting(), 0);
    });

    it('still has the surface under it past the shorter side of the pad', () => {
      // A wide pad is a band through the middle of the surface. A finger that
      // slides off the top of it is off the pad and still on the surface.
      const pad = finger(WIDE, MID.x, MID.y);
      pad.move(MID.x + 30, WIDE.top - 20, 16);
      pad.move(MID.x + 60, WIDE.top - 80, 32);
      assert.deepEqual(pad.sent.map((step) => [step.phase, step.y]), [['start', 160], ['move', 40]]);

      pad.move(MID.x + 90, WIDE.top - 140, 48);
      assert.deepEqual(phases(pad.sent), ['start', 'move', 'end'], 'until it has run off that too');
      assert.equal(pad.sent.at(-1).y, 0);
    });

    it('is still a flick when it was over before anything had been sent', () => {
      const pad = finger(WIDE, MID.x, MID.y);
      pad.move(MID.x + 6, MID.y, 8);
      assert.equal(pad.end(MID.x + 40, MID.y, 16), false);

      assert.deepEqual(plain(pad.sent), [
        { phase: 'start', x: 512, y: 500, at: 8 },
        { phase: 'end', x: 580, y: 500, at: 16 },
      ]);
    });
  });

  describe('a finger that has stopped', () => {
    /** A slow drag: 125 px a second, half the speed that counts as a swipe. */
    const SLOW = SLOW_PX_S / 2;

    it('keeps a slow finger\'s travel back a moment, and sends it as it was made', () => {
      const pad = finger(WIDE, MID.x, MID.y);
      pad.drag(MID.x, MID.y, SLOW, 0, 400);
      pad.at(400 + HOLD_MS);

      assert.equal(pad.sent[0].phase, 'start');
      assert.ok(pad.sent.length > 10);
      for (const step of pad.sent) {
        assert.equal(step.sentAt, step.at + HOLD_MS, `the step made at ${step.at} ms`);
      }
      const last = pad.sent.at(-1);
      assert.deepEqual([last.at, last.x], [400, 500 + (SLOW * 0.4) * GAIN], 'the television catches up with a finger at rest');
    });

    it('does not pass on what the fingertip does as it lifts', () => {
      const pad = finger(WIDE, MID.x, MID.y);
      const rest = pad.drag(MID.x, MID.y, SLOW, 0, 592);
      // The tip rolls back and up as it leaves the glass: 15 px in two
      // reports, six times the speed of the drag that came before it.
      pad.move(rest - 9, MID.y - 6, 608);
      pad.move(rest - 12, MID.y - 9, 624);
      assert.equal(pad.end(rest - 12, MID.y - 9, 630), false);

      const end = pad.sent.at(-1);
      const before = pad.sent.at(-2);
      assert.equal(end.phase, 'end');
      assert.deepEqual([end.x, end.y, end.at], [before.x, 500, 630], 'lifted from where it last stood, when it lifted');
      assert.ok(end.at - before.at >= HOLD_MS, 'having been still there for a moment');
      assert.ok(pad.sent.every((step) => step.y === 500), 'the roll never reached the Apple TV');
      const xs = pad.sent.map((step) => step.x);
      for (let index = 1; index < xs.length; index += 1) assert.ok(xs[index] >= xs[index - 1], 'nor anything backwards');
    });

    it('lifts at rest after a quick drag that stopped', () => {
      const pad = finger(WIDE, MID.x - 100, MID.y);
      const rest = pad.drag(MID.x - 100, MID.y, 1250, 0, 160);
      // Stopped, waited, and let go, with a hook on the way up.
      pad.move(rest + 8, MID.y + 5, 368);
      pad.move(rest + 13, MID.y + 8, 384);
      pad.end(rest + 13, MID.y + 8, 390);

      const stopped = 500 + (rest - MID.x) * GAIN;
      assert.deepEqual(plain(pad.sent).slice(-2), [
        { phase: 'move', x: stopped, y: 500, at: 160 },
        { phase: 'end', x: stopped, y: 500, at: 390 },
      ]);
    });

    it('lets a flick leave with its speed', () => {
      const pad = finger(WIDE, MID.x - 100, MID.y);
      const last = pad.drag(MID.x - 100, MID.y, 1500, 0, 96);
      pad.end(last, MID.y, 100);

      assert.deepEqual(phases(pad.sent), ['start', 'move', 'move', 'move', 'move', 'move', 'end']);
      assert.ok(pad.sent.every((step) => step.sentAt === step.at), 'nothing kept back');
      assert.deepEqual(plain(pad.sent).slice(-2), [
        { phase: 'move', x: 588, y: 500, at: 96 },
        { phase: 'end', x: 588, y: 500, at: 100 },
      ]);
    });

    it('knows a flick from a finger that was resting', () => {
      const pad = finger(WIDE, MID.x, MID.y);
      // Down, a third of a second of thought, then away.
      pad.move(MID.x + 30, MID.y, 316);
      pad.move(MID.x + 62, MID.y, 332);
      pad.end(MID.x + 62, MID.y, 336);
      assert.ok(30 > HOOK_PX, 'further than a fingertip rolls');
      assert.deepEqual(plain(pad.sent), [
        { phase: 'start', x: 560, y: 500, at: 316 },
        { phase: 'move', x: 624, y: 500, at: 332 },
        { phase: 'end', x: 624, y: 500, at: 336 },
      ]);
      assert.ok(pad.sent.every((step) => step.sentAt === step.at));
    });

    it('sends what it kept back the moment the finger picks up speed', () => {
      const pad = finger(WIDE, MID.x, MID.y);
      const slow = pad.drag(MID.x, MID.y, SLOW, 0, 304);
      pad.at(319);
      const kept = pad.sent.length;
      pad.move(slow + 30, MID.y, 320);

      const burst = pad.sent.slice(kept);
      assert.ok(burst.length >= 2, 'the travel that was waiting, then the new');
      assert.ok(burst.every((step) => step.sentAt === 320));
      const times = pad.sent.map((step) => step.at);
      for (let index = 1; index < times.length; index += 1) assert.ok(times[index] > times[index - 1], 'in the order it was made');
      assert.equal(burst.at(-1).at, 320);
    });

    it('sends nothing more once the finger has gone', () => {
      const lifted = finger(WIDE, MID.x, MID.y);
      lifted.drag(MID.x, MID.y, SLOW, 0, 304);
      lifted.end(MID.x + 38, MID.y, 310);
      const count = lifted.sent.length;
      assert.equal(lifted.sent.at(-1).phase, 'end');
      assert.equal(lifted.waiting(), 0, 'nothing left on the clock');
      lifted.at(1000);
      assert.equal(lifted.sent.length, count);

      const taken = finger(WIDE, MID.x, MID.y);
      taken.drag(MID.x, MID.y, SLOW, 0, 304);
      taken.cancel();
      assert.equal(taken.waiting(), 0);
      taken.at(1000);
      assert.equal(taken.sent.at(-1).phase, 'end');
    });
  });

  it('never has the finger in two places at one time', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    pad.move(MID.x + 30, MID.y, 16);
    // A second report for the same moment, and one from before it.
    pad.move(MID.x + 90, MID.y, 16);
    pad.move(MID.x + 120, MID.y, 10);
    pad.move(MID.x + 60, MID.y, 32);
    pad.end(MID.x + 60, MID.y, 32);
    assert.deepEqual(plain(pad.sent), [
      { phase: 'start', x: 560, y: 500, at: 16 },
      { phase: 'move', x: 620, y: 500, at: 32 },
      { phase: 'end', x: 620, y: 500, at: 36 },
    ]);
  });

  it('lifts the finger when the pad goes away under it', () => {
    const pad = finger(WIDE, MID.x, MID.y);
    pad.move(MID.x + 30, MID.y, 16);
    pad.cancel();
    pad.cancel();
    assert.deepEqual(plain(pad.sent).slice(1), [{ phase: 'end', x: 560, y: 500, at: 17 }]);
    pad.move(MID.x + 90, MID.y, 32);
    assert.equal(pad.end(MID.x + 90, MID.y, 40), false);
    assert.equal(pad.sent.length, 2, 'and it stays lifted');

    const still = finger(WIDE, MID.x, MID.y);
    still.cancel();
    assert.deepEqual(still.sent, [], 'a finger that never moved was never down on the Apple TV');
  });

  it('only ever sends whole positions on the surface', () => {
    const pad = finger(WIDE, WIDE.left + 1, WIDE.top + 1);
    for (let i = 1; i <= 40; i += 1) pad.move(WIDE.left + 1 + i * 17.3, WIDE.top + 1 + i * 9.1, i * 16.7);
    pad.end(WIDE.left + 700, WIDE.top + 380, 700);
    assert.ok(pad.sent.length > 10);
    for (const step of pad.sent) {
      assert.ok(Number.isInteger(step.x) && step.x >= 0 && step.x <= 1000, JSON.stringify(step));
      assert.ok(Number.isInteger(step.y) && step.y >= 0 && step.y <= 1000, JSON.stringify(step));
    }
  });
});
