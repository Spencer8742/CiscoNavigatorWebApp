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
const { boxesFromRects, clampBox, moveBox, resizeBox } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('moving stops at the page edge without changing size', () => {
  assert.deepEqual(moveBox({ x: 10, y: 10, w: 30, h: 20 }, 5, -3), { x: 15, y: 7, w: 30, h: 20 });
  assert.deepEqual(moveBox({ x: 60, y: 70, w: 30, h: 20 }, 50, 50), { x: 70, y: 80, w: 30, h: 20 });
  assert.deepEqual(moveBox({ x: 5, y: 5, w: 30, h: 20 }, -50, -50), { x: 0, y: 0, w: 30, h: 20 });
});

test('resizing keeps the opposite corner fixed', () => {
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'se', 5, 5), { x: 10, y: 10, w: 35, h: 25 });
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'nw', 5, 5), { x: 15, y: 15, w: 25, h: 15 });
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'ne', 5, -5), { x: 10, y: 5, w: 35, h: 25 });
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'sw', -5, 5), { x: 5, y: 10, w: 35, h: 25 });
});

test('resizing cannot invert a box or leave the page', () => {
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'se', -100, -100), { x: 10, y: 10, w: 2, h: 2 });
  assert.deepEqual(resizeBox({ x: 10, y: 10, w: 30, h: 20 }, 'nw', 100, 100), { x: 38, y: 28, w: 2, h: 2 });
  assert.deepEqual(resizeBox({ x: 80, y: 80, w: 10, h: 10 }, 'se', 50, 50), { x: 80, y: 80, w: 20, h: 20 });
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
});
