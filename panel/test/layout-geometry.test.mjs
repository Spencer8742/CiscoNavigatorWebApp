import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [new URL('../src/layout/geometry.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { boxesFromRects, clampBox, contentRegion, contentScale, fitPage, freeSpot, moveBox, pageBox, reshapeBox, resizeBox, snapMove, snapReshape, withBase } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('moving stops at the page edge without changing size', () => {
  assert.deepEqual(moveBox({ x: 10, y: 10, w: 30, h: 20 }, 5, -3), { x: 15, y: 7, w: 30, h: 20 });
  assert.deepEqual(moveBox({ x: 60, y: 70, w: 30, h: 20 }, 50, 50), { x: 70, y: 80, w: 30, h: 20 });
  assert.deepEqual(moveBox({ x: 5, y: 5, w: 30, h: 20 }, -50, -50), { x: 0, y: 0, w: 30, h: 20 });
});

test('a corner scales the box as a whole, opposite corner fixed', () => {
  const box = { x: 10, y: 10, w: 30, h: 20 };
  assert.deepEqual(resizeBox(box, 'se', 15, 0), { x: 10, y: 10, w: 45, h: 30 });
  assert.deepEqual(resizeBox(box, 'se', 0, 10), { x: 10, y: 10, w: 45, h: 30 });
  assert.deepEqual(resizeBox(box, 'nw', 15, 10), { x: 25, y: 20, w: 15, h: 10 });
  assert.deepEqual(resizeBox(box, 'ne', 15, 0), { x: 10, y: 0, w: 45, h: 30 });
  assert.deepEqual(resizeBox(box, 'sw', -3, 0), { x: 7, y: 10, w: 33, h: 22 });
});

test('scaling stops at the page edge and at the minimum, keeping its shape', () => {
  // Room to the right is 60, below is 70: width runs out first, at x2.
  assert.deepEqual(resizeBox({ x: 40, y: 30, w: 30, h: 20 }, 'se', 500, 500), { x: 40, y: 30, w: 60, h: 40 });
  // The shorter side is what hits the minimum.
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'se', -500, -500), { x: 10, y: 10, w: 3, h: 2 });
});

test('Shift-scaling keeps the natural size, so text scales with the box; a side handle scales from its own axis', () => {
  const box = { x: 10, y: 10, w: 30, h: 20, bw: 24, bh: 10 };
  assert.deepEqual(resizeBox(box, 'se', 15, 0), { x: 10, y: 10, w: 45, h: 30, bw: 24, bh: 10 });
  assert.deepEqual(resizeBox(box, 'e', 15, 99), { x: 10, y: 10, w: 45, h: 30, bw: 24, bh: 10 });
  assert.deepEqual(resizeBox(box, 'n', 99, -10), { x: 10, y: 0, w: 45, h: 30, bw: 24, bh: 10 });
});

test('a free drag changes the shape and never the scale: text stays the size it was', () => {
  const box = { x: 10, y: 10, w: 30, h: 20, bw: 24, bh: 10 };
  // The natural size follows the box in each direction on its own.
  assert.deepEqual(reshapeBox(box, 'e', 15, 0), { x: 10, y: 10, w: 45, h: 20, bw: 36, bh: 10 });
  assert.deepEqual(reshapeBox(box, 's', 0, 20), { x: 10, y: 10, w: 30, h: 40, bw: 24, bh: 20 });
  assert.deepEqual(reshapeBox(box, 'se', 15, -10), { x: 10, y: 10, w: 45, h: 10, bw: 36, bh: 5 });
  // Side handles move one edge only, and the far edge stays put.
  assert.deepEqual(reshapeBox(box, 'w', -5, 50), { x: 5, y: 10, w: 35, h: 20, bw: 28, bh: 10 });
  assert.deepEqual(reshapeBox(box, 'n', 50, 10), { x: 10, y: 20, w: 30, h: 10, bw: 24, bh: 5 });
  // Whatever the drag, the scale on a 1000 x 500 page at 16px is what it was.
  const before = contentScale(box, 1000, 500, 16);
  for (const [corner, dx, dy] of [['se', 7, 13], ['nw', -4, 6], ['e', 21, 0], ['s', 0, -9]]) {
    const after = contentScale(reshapeBox(box, corner, dx, dy), 1000, 500, 16);
    assert.ok(Math.abs(after - before) < 0.01, `${corner} changed the scale: ${before} -> ${after}`);
  }
  assert.deepEqual(reshapeBox({ x: 10, y: 10, w: 30, h: 20 }, 'nw', 100, 100), { x: 38, y: 28, w: 2, h: 2 });
});

test('content scales by the tighter direction, and not at all without a natural size', () => {
  // 1000 x 500 page, 16px rem. Box is 320 x 100 px; content is 160 x 50 px.
  assert.equal(contentScale({ x: 0, y: 0, w: 32, h: 20, bw: 10, bh: 3.125 }, 1000, 500, 16), 2);
  // A slightly taller page must not stretch it: width still decides.
  assert.equal(contentScale({ x: 0, y: 0, w: 32, h: 20, bw: 10, bh: 3.125 }, 1000, 600, 16), 2);
  assert.equal(contentScale({ x: 0, y: 0, w: 32, h: 20 }, 1000, 500, 16), 1);
  assert.equal(contentScale({ x: 0, y: 0, w: 32, h: 20, bw: 10, bh: 3 }, 0, 0, 16), 1);
});

test('a box with no natural size takes the size it is drawn at', () => {
  assert.deepEqual(withBase({ x: 0, y: 0, w: 32, h: 20 }, 1000, 500, 16), { x: 0, y: 0, w: 32, h: 20, bw: 20.05, bh: 6.3 });
  const kept = { x: 0, y: 0, w: 32, h: 20, bw: 7, bh: 7 };
  assert.equal(withBase(kept, 1000, 500, 16), kept);
});

test('hidden survives clamping', () => {
  assert.deepEqual(clampBox({ x: -5, y: 0, w: 10, h: 10, hidden: true }), { x: 0, y: 0, w: 10, h: 10, hidden: true });
});

test('measured nodes become boxes in percent, joined per element', () => {
  const container = { left: 100, top: 50, right: 1100, bottom: 550 };
  const boxes = boxesFromRects(container, {
    clock: [{ left: 100, top: 50, right: 600, bottom: 150 }],
    favorites: [
      { left: 100, top: 200, right: 600, bottom: 230 },
      { left: 100, top: 240, right: 700, bottom: 450 },
    ],
    gone: [{ left: 0, top: 0, right: 0, bottom: 0 }],
    missing: [],
  });
  assert.deepEqual(boxes, {
    clock: { x: 0, y: 0, w: 50, h: 20 },
    favorites: { x: 0, y: 30, w: 60, h: 50 },
  });

  // With the rem known, each box also records its natural size.
  const sized = boxesFromRects(container, { clock: [{ left: 100, top: 50, right: 600, bottom: 150 }] }, 20);
  assert.deepEqual(sized, { clock: { x: 0, y: 0, w: 50, h: 20, bw: 25.05, bh: 5.05 } });
});

test('a layout is shown as one picture: its page fitted inside the area, centred', () => {
  const page = pageBox(1600, 1000, 20); // made on a 16:10 area
  assert.deepEqual(page, { x: 0, y: 0, w: 100, h: 100, bw: 80, bh: 50 });
  // Same shape, any size: the page is the whole area.
  assert.deepEqual(fitPage(page, 1280, 800), { left: 0, top: 0, width: 1280, height: 800 });
  // A wider area: full height, margins left and right.
  assert.deepEqual(fitPage(page, 2000, 1000), { left: 200, top: 0, width: 1600, height: 1000 });
  // A taller area: full width, margins above and below.
  assert.deepEqual(fitPage(page, 800, 1000), { left: 0, top: 250, width: 800, height: 500 });
  // A layout from before pages were recorded uses the whole area.
  assert.deepEqual(fitPage(undefined, 2000, 1000), { left: 0, top: 0, width: 2000, height: 1000 });
});

test('snapping is magnetic: it catches near a line and leaves the rest free', () => {
  const box = { x: 10, y: 10, w: 20, h: 11 };
  const other = { x: 52.3, y: 40, w: 25, h: 10 };
  const options = { others: [other], thresholdX: 0.75, thresholdY: 0.75 };

  // Nowhere near anything: exactly where it was dragged.
  let out = snapMove(box, 2.2, 2.3, options);
  assert.deepEqual(out, { box: { x: 12.2, y: 12.3, w: 20, h: 11 }, guides: [] });

  // Left edge near a neighbour's left edge, top near a grid line.
  out = snapMove(box, 42.6, 5.4, options);
  assert.deepEqual(out.box, { x: 52.3, y: 15, w: 20, h: 11 });
  assert.deepEqual(out.guides, [{ axis: 'x', at: 52.3 }, { axis: 'y', at: 15 }]);

  // Centres line up too.
  out = snapMove(box, 44.5, 22.2, { ...options, grid: 0 });
  assert.equal(out.box.x, 54.8);

  // A resize only moves the dragged edge: right edge onto the neighbour's left.
  out = snapReshape(box, 'e', 22.0, 0, options);
  assert.deepEqual(out.box, { x: 10, y: 10, w: 42.3, h: 11 });
  assert.deepEqual(out.guides, [{ axis: 'x', at: 52.3 }]);

  // And a free one stays free.
  out = snapReshape(box, 'se', 3.1, 2.2, options);
  assert.deepEqual(out, { box: { x: 10, y: 10, w: 23.1, h: 13.2 }, guides: [] });
});

test('a new key goes in the first free spot, clear of its neighbours', () => {
  assert.deepEqual(freeSpot([], 20, 20), { x: 0, y: 0 }, 'an empty page starts at the top left');
  // Beside a key, with the gap kept, before going down a row.
  assert.deepEqual(freeSpot([{ x: 0, y: 0, w: 50, h: 50 }], 20, 20), { x: 51, y: 0 });
  // A hidden element takes no room.
  assert.deepEqual(freeSpot([{ x: 0, y: 0, w: 100, h: 100, hidden: true }], 20, 20), { x: 0, y: 0 });
  // The top row is full: the next one down.
  assert.deepEqual(freeSpot([{ x: 0, y: 0, w: 100, h: 30 }], 20, 20), { x: 0, y: 31 });
  // Never off the page.
  const spot = freeSpot([{ x: 0, y: 0, w: 85, h: 100 }], 14, 20);
  assert.deepEqual(spot, { x: 86, y: 0 });
  assert.ok(spot.x + 14 <= 100);
});

test('a full page has no free spot', () => {
  assert.equal(freeSpot([{ x: 0, y: 0, w: 100, h: 100 }], 10, 10), null);
});

test("a new key keeps the margins the page's own keys keep", () => {
  const keys = [
    { x: 2.5, y: 0, w: 23, h: 15 },
    { x: 26.5, y: 0, w: 23, h: 18 },
    { x: 74.5, y: 0, w: 23, h: 15 },
  ];
  const within = contentRegion(keys);
  assert.deepEqual(within, { left: 2.5, top: 0, right: 97.5, bottom: 100 });
  // Under the first key, lined up with it — not at the bare page edge, and
  // not in the gap beside the third, which is clear of the margin too.
  assert.deepEqual(freeSpot(keys, 23, 15, { within }), { x: 50.5, y: 0 });
  assert.deepEqual(freeSpot([...keys, { x: 50.5, y: 0, w: 23, h: 15 }], 23, 15, { within }), { x: 2.5, y: 16 });
  // Too wide for the margins: anywhere on the page will do.
  assert.deepEqual(freeSpot(keys, 99, 10, { within }), { x: 0, y: 19 });
  assert.equal(contentRegion([{ x: 0, y: 0, w: 5, h: 5, hidden: true }]), undefined);
});
