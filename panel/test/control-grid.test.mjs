import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [new URL('../src/layout/grid.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { cardSpans, columnsThatFit } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const key = (id, width = 1) => ({ id, width, card: false });
const card = (id, width = 0) => ({ id, width, card: true });
const spans = (cells, columns, fit) => Object.fromEntries(cardSpans(cells, columns, fit));

test('a card with no width takes the rest of the row it starts in', () => {
  // Two keys, then a card: the other two of four columns.
  assert.deepEqual(spans([key('a'), key('b'), card('vol')], 4), { vol: 2 });
  // A card that starts a row takes all of it.
  assert.deepEqual(spans([key('a'), key('b'), card('vol'), card('tv')], 4), { vol: 2, tv: 4 });
  // A wide key counts as two, and wraps when two are not left.
  assert.deepEqual(spans([key('a'), key('b'), key('c'), key('join', 2), card('vol')], 4), { vol: 2 });
});

test('a card with a width keeps it, so several share a row', () => {
  const page = [key('on'), key('off'), card('dell', 2), card('lg', 2), card('samsung', 3), card('kit', 3)];
  assert.deepEqual(spans(page, 6), { dell: 2, lg: 2, samsung: 3, kit: 3 });
  // One that does not fit in what is left starts the next row, and what
  // follows is counted from there.
  assert.deepEqual(spans([key('a'), card('wide', 4), card('rest')], 4), { wide: 4, rest: 4 });
  assert.deepEqual(spans([key('a'), key('b'), card('three', 3), card('rest')], 4), { three: 3, rest: 1 });
});

test('a width is capped at the columns the screen really has', () => {
  const page = [key('on'), key('off'), card('dell', 2), card('lg', 2), card('samsung', 3), card('kit', 3), card('lights', 6)];
  // Written for six across, on a phone with room for two.
  assert.deepEqual(spans(page, 6, 2), { dell: 2, lg: 2, samsung: 2, kit: 2, lights: 2 });
  // Four fit: a card three wide still shares nothing, a card of two shares.
  assert.deepEqual(spans(page, 6, 4), { dell: 2, lg: 2, samsung: 3, kit: 3, lights: 4 });
  // More room than the page asked for changes nothing.
  assert.deepEqual(spans(page, 6, 9), { dell: 2, lg: 2, samsung: 3, kit: 3, lights: 6 });
  // And "the rest of the row" is the rest of the real row.
  assert.deepEqual(spans([key('a'), key('b'), key('c'), card('vol')], 6, 2), { vol: 1 });
});

test('a page with no column count gives a card the whole row, unless it has a width', () => {
  assert.deepEqual(spans([key('a'), card('vol')], 0), { vol: 0 });
  assert.deepEqual(spans([key('a'), card('vol')], 0, 4), { vol: 0 });
  assert.deepEqual(spans([key('a'), card('dell', 2), card('vol')], 0, 4), { dell: 2, vol: 0 });
  // Not measured yet, and no count to go on: nothing is known about the rows.
  assert.deepEqual(spans([key('a'), card('dell', 2)], 0, 0), { dell: 0 });
});

test('the grid has as many columns as fit, and never more than the page asks for', () => {
  const gap = 12;
  const minKey = 128;
  // A Navigator: six fit with room to spare.
  assert.equal(columnsThatFit(1216, gap, minKey, 6), 6);
  // Exactly enough for six at the minimum; a pixel a column short of it.
  assert.equal(columnsThatFit(6 * 128 + 5 * 12, gap, minKey, 6), 6);
  assert.equal(columnsThatFit(6 * 128 + 5 * 12 - 6, gap, minKey, 6), 5);
  // A phone.
  assert.equal(columnsThatFit(342, gap, minKey, 6), 2);
  assert.equal(columnsThatFit(100, gap, minKey, 6), 1);
  // No count on the page: the stylesheet's own default of four.
  assert.equal(columnsThatFit(1216, gap, minKey, 0), 4);
  assert.equal(columnsThatFit(342, gap, minKey, 0), 2);
  // Not laid out yet.
  assert.equal(columnsThatFit(0, gap, minKey, 6), 0);
});
