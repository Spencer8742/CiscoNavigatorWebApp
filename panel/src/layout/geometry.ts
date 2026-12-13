import type { LayoutBox, PageLayout } from '@shared/protocol.ts';

/**
 * The arithmetic behind free placement, kept apart from the DOM so it can be
 * tested on its own. Every number is a percentage of the page.
 */

/** A resize handle: the four corners and the four sides. */
export type Corner = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 'e' | 's' | 'w';

/** Two decimals: a tenth of a pixel on any panel, and what the server keeps. */
function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** A box pulled back onto the page, at least `min` in each direction. */
export function clampBox(box: LayoutBox, min = 2): LayoutBox {
  const w = clamp(box.w, min, 100);
  const h = clamp(box.h, min, 100);
  const out: LayoutBox = {
    x: round(clamp(box.x, 0, 100 - w)),
    y: round(clamp(box.y, 0, 100 - h)),
    w: round(w),
    h: round(h),
  };
  if (box.hidden) out.hidden = true;
  if (box.bw && box.bh) {
    out.bw = round(box.bw);
    out.bh = round(box.bh);
  }
  return out;
}

/** The box moved by (dx, dy), stopped at the page edges without changing size. */
export function moveBox(box: LayoutBox, dx: number, dy: number): LayoutBox {
  return clampBox({ ...box, x: box.x + dx, y: box.y + dy });
}

/**
 * The box with one handle dragged by (dx, dy), SCALING the element.
 *
 * The opposite corner (or side) stays where it is and the box grows or
 * shrinks by one factor in both directions, with the natural size left
 * alone — so the whole element, text and icons included, gets bigger or
 * smaller. The factor follows whichever direction the pointer has moved
 * further, and is held to what fits on the page. This is the Shift-drag,
 * and the way to make a clock larger; a plain drag is `reshapeBox`.
 */
export function resizeBox(box: LayoutBox, corner: Corner, dx: number, dy: number, min = 2): LayoutBox {
  const west = corner.includes('w');
  const north = corner.includes('n');
  const right = box.x + box.w;
  const bottom = box.y + box.h;

  // A side handle only reads its own axis.
  const wantW = corner === 'n' || corner === 's' ? box.w : box.w + (west ? -dx : dx);
  const wantH = corner === 'e' || corner === 'w' ? box.h : box.h + (north ? -dy : dy);
  // Whichever axis asks for the bigger change leads.
  const fw = wantW / box.w;
  const fh = wantH / box.h;
  let f = Math.abs(fw - 1) >= Math.abs(fh - 1) ? fw : fh;

  const roomW = west ? right : 100 - box.x;
  const roomH = north ? bottom : 100 - box.y;
  f = clamp(f, Math.max(min / box.w, min / box.h), Math.min(roomW / box.w, roomH / box.h));

  const w = box.w * f;
  const h = box.h * f;
  return clampBox({ ...box, x: west ? right - w : box.x, y: north ? bottom - h : box.y, w, h }, min);
}

/**
 * The box with one handle dragged freely, to any shape.
 *
 * The element changes SHAPE, not size: text and icons stay exactly as big as
 * they were, and the element — a key's face, a card, a tile — stretches or
 * shrinks around them to fill the new box. That is what resizing a button
 * means to somebody arranging a control surface: a wider or taller button,
 * with the same label on it.
 *
 * So the natural size simply follows the box in both directions, which
 * leaves the scale where it was. Scaling the whole element, text included,
 * is `resizeBox` — the Shift-drag.
 */
export function reshapeBox(box: LayoutBox, corner: Corner, dx: number, dy: number, min = 2): LayoutBox {
  let left = box.x;
  let top = box.y;
  let right = box.x + box.w;
  let bottom = box.y + box.h;

  if (corner.includes('w')) left = clamp(left + dx, 0, right - min);
  else if (corner.includes('e')) right = clamp(right + dx, left + min, 100);

  if (corner.includes('n')) top = clamp(top + dy, 0, bottom - min);
  else if (corner.includes('s')) bottom = clamp(bottom + dy, top + min, 100);

  const w = right - left;
  const h = bottom - top;
  const out: LayoutBox = { ...box, x: left, y: top, w, h };
  if (box.bw && box.bh) {
    out.bw = (box.bw * w) / box.w;
    out.bh = (box.bh * h) / box.h;
  }
  return clampBox(out, min);
}

/**
 * How much to scale a box's content so its natural size fits the box.
 *
 * One factor for both directions — the smaller — so nothing is stretched
 * when the panel's shape differs a little from the one the layout was made
 * on. 1 for a box with no natural size.
 */
export function contentScale(box: LayoutBox, pageWidth: number, pageHeight: number, rem: number): number {
  if (!box.bw || !box.bh || pageWidth <= 0 || pageHeight <= 0 || rem <= 0) return 1;
  const sx = ((box.w / 100) * pageWidth) / (box.bw * rem);
  const sy = ((box.h / 100) * pageHeight) / (box.bh * rem);
  const scale = Math.min(sx, sy);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/** Give a box its natural size from the size it is drawn at now (scale 1). */
export function withBase(box: LayoutBox, pageWidth: number, pageHeight: number, rem: number): LayoutBox {
  if ((box.bw && box.bh) || pageWidth <= 0 || pageHeight <= 0 || rem <= 0) return box;
  return {
    ...box,
    bw: roomy(((box.w / 100) * pageWidth) / rem),
    bh: roomy(((box.h / 100) * pageHeight) / rem),
  };
}

/**
 * A natural size, rounded UP with a sliver to spare (under a pixel).
 *
 * Text that exactly fits its line when measured wraps onto a second line if
 * it is then given a hundredth of a rem less — which is what plain rounding
 * does half the time.
 */
function roomy(value: number): number {
  return Math.ceil(value * 100) / 100 + 0.05;
}

/**
 * The id a layout keeps its own page under.
 *
 * A layout is a picture of a page of one particular shape. That shape — the
 * arranged area's size in rem when the layout was made — is stored as a box
 * like any other (`bw` x `bh`), under an id no element can have, so it
 * travels and validates with the rest.
 */
export const PAGE_BOX_ID = '_page';

/** The page box for an area `width` x `height` pixels. */
export function pageBox(width: number, height: number, rem: number): LayoutBox {
  const box: LayoutBox = { x: 0, y: 0, w: 100, h: 100 };
  if (width > 0 && height > 0 && rem > 0) {
    box.bw = round(width / rem);
    box.bh = round(height / rem);
  }
  return box;
}

/**
 * Where the layout's page sits inside the area it is shown in.
 *
 * The largest rectangle of the layout's own shape that fits, centred. Every
 * box is a percentage of THIS, not of the area — so on a screen of another
 * shape the whole arrangement is one picture, smaller and with a margin,
 * rather than each element drifting by a different amount. With no stored
 * shape the page is the whole area.
 */
export function fitPage(
  page: LayoutBox | undefined,
  width: number,
  height: number,
): { left: number; top: number; width: number; height: number } {
  if (!page?.bw || !page.bh || width <= 0 || height <= 0) return { left: 0, top: 0, width, height };
  const ratio = page.bw / page.bh;
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  return { left: (width - w) / 2, top: (height - h) / 2, width: w, height: h };
}

/** A rectangle the way the DOM reports one. */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Where each element sits now, as boxes on the container.
 *
 * An element may be drawn by several nodes — a section title and its grid —
 * so every node carrying its id is measured and the boxes are joined. An
 * element with nothing on screen gets no box, and the editor offers it in
 * its tray instead.
 */
export function boxesFromRects(
  container: Rect,
  rects: Record<string, Rect[]>,
  rem = 0,
): PageLayout {
  const width = container.right - container.left;
  const height = container.bottom - container.top;
  const out: PageLayout = {};
  if (width <= 0 || height <= 0) return out;

  for (const [id, list] of Object.entries(rects)) {
    const seen = list.filter((r) => r.right > r.left && r.bottom > r.top);
    if (seen.length === 0) continue;
    const left = Math.min(...seen.map((r) => r.left));
    const top = Math.min(...seen.map((r) => r.top));
    const right = Math.max(...seen.map((r) => r.right));
    const bottom = Math.max(...seen.map((r) => r.bottom));
    out[id] = withBase(
      clampBox({
        x: ((left - container.left) / width) * 100,
        y: ((top - container.top) / height) * 100,
        w: ((right - left) / width) * 100,
        h: ((bottom - top) / height) * 100,
      }),
      width,
      height,
      rem,
    );
  }
  return out;
}

/** Measure the elements tagged `data-layout-id` inside `container`. */
export function measureBoxes(container: HTMLElement, ids: string[]): PageLayout {
  const rects: Record<string, Rect[]> = {};
  for (const id of ids) {
    rects[id] = Array.from(
      container.querySelectorAll(`[data-layout-id="${CSS.escape(id)}"]`),
      (node) => node.getBoundingClientRect(),
    );
  }
  return boxesFromRects(container.getBoundingClientRect(), rects, rootRem());
}

/** The root font size in pixels — what one rem is on this screen right now. */
export function rootRem(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/** A line the dragged element is held to, drawn across the page while it is. */
export interface Guide {
  axis: 'x' | 'y';
  /** Where, as a percentage of the page's width (x) or height (y). */
  at: number;
}

export interface SnapOptions {
  /** The other elements on the page: their edges and centres attract. */
  others: readonly LayoutBox[];
  /** How close, in percent of the width, an edge has to come to be caught. */
  thresholdX?: number;
  /** The same for the height. */
  thresholdY?: number;
  /** The spacing of the grid lines that also attract, in percent. 0 for none. */
  grid?: number;
}

/** The grid the editor draws: a line every 5% of the page, each way. */
export const SNAP_GRID = 5;
const SNAP_THRESHOLD = 0.75;

/** The lines one axis offers: the page's edges and middle, and each neighbour's. */
function linesOf(others: readonly LayoutBox[], axis: 'x' | 'y'): number[] {
  const lines = [0, 50, 100];
  for (const o of others) {
    if (o.hidden) continue;
    const start = axis === 'x' ? o.x : o.y;
    const size = axis === 'x' ? o.w : o.h;
    lines.push(start, start + size / 2, start + size);
  }
  return lines;
}

/**
 * How far to shift so one of `values` lands on a line — or not at all.
 *
 * Magnetic, not a lattice: a value is only caught when it comes within
 * `threshold` of a neighbour's edge or centre, the page's, or a drawn grid
 * line. Anywhere else the element stays exactly where it was put. The
 * nearest catch wins and comes back as the guide to draw.
 */
function snapAxis(
  values: readonly number[],
  lines: readonly number[],
  threshold: number,
  grid: number,
): { delta: number; at: number | null } {
  let best: { delta: number; at: number } | null = null;
  const offer = (value: number, line: number) => {
    const delta = line - value;
    if (Math.abs(delta) <= threshold && (!best || Math.abs(delta) < Math.abs(best.delta))) {
      best = { delta, at: line };
    }
  };
  for (const value of values) {
    for (const line of lines) offer(value, line);
    if (grid > 0) offer(value, Math.round(value / grid) * grid);
  }
  return best ?? { delta: 0, at: null };
}

/**
 * `moveBox`, with a gentle pull: toward the edges and centres of the other
 * elements and of the page, and the drawn grid lines, when one is within
 * reach. The guides are the lines it was caught by, for the editor to draw.
 */
export function snapMove(
  box: LayoutBox,
  dx: number,
  dy: number,
  options: SnapOptions,
): { box: LayoutBox; guides: Guide[] } {
  const { others, thresholdX = SNAP_THRESHOLD, thresholdY = SNAP_THRESHOLD, grid = SNAP_GRID } = options;
  const moved = moveBox(box, dx, dy);
  const sx = snapAxis([moved.x, moved.x + moved.w / 2, moved.x + moved.w], linesOf(others, 'x'), thresholdX, grid);
  const sy = snapAxis([moved.y, moved.y + moved.h / 2, moved.y + moved.h], linesOf(others, 'y'), thresholdY, grid);
  const out = moveBox(moved, sx.delta, sy.delta);
  return { box: out, guides: guidesOf(sx.at, sy.at) };
}

/**
 * `reshapeBox`, with the same pull applied to the edge or edges being dragged.
 * The edges that are not moving stay exactly where they were.
 */
export function snapReshape(
  box: LayoutBox,
  corner: Corner,
  dx: number,
  dy: number,
  options: SnapOptions,
  min = 2,
): { box: LayoutBox; guides: Guide[] } {
  const { others, thresholdX = SNAP_THRESHOLD, thresholdY = SNAP_THRESHOLD, grid = SNAP_GRID } = options;
  const shaped = reshapeBox(box, corner, dx, dy, min);
  let sx: { delta: number; at: number | null } = { delta: 0, at: null };
  let sy: { delta: number; at: number | null } = { delta: 0, at: null };
  if (corner.includes('w')) sx = snapAxis([shaped.x], linesOf(others, 'x'), thresholdX, grid);
  else if (corner.includes('e')) sx = snapAxis([shaped.x + shaped.w], linesOf(others, 'x'), thresholdX, grid);
  if (corner.includes('n')) sy = snapAxis([shaped.y], linesOf(others, 'y'), thresholdY, grid);
  else if (corner.includes('s')) sy = snapAxis([shaped.y + shaped.h], linesOf(others, 'y'), thresholdY, grid);
  // Measured from the box as it now is, so a drag stopped by the page edge or
  // the minimum size is not pushed past it.
  const edgeDx = corner.includes('w') ? shaped.x - box.x : shaped.x + shaped.w - (box.x + box.w);
  const edgeDy = corner.includes('n') ? shaped.y - box.y : shaped.y + shaped.h - (box.y + box.h);
  const out = reshapeBox(box, corner, edgeDx + sx.delta, edgeDy + sy.delta, min);
  return { box: out, guides: guidesOf(sx.at, sy.at) };
}

function guidesOf(x: number | null, y: number | null): Guide[] {
  const guides: Guide[] = [];
  if (x !== null) guides.push({ axis: 'x', at: round(x) });
  if (y !== null) guides.push({ axis: 'y', at: round(y) });
  return guides;
}

/** The part of the page a search for room is held to, in percent. */
export interface Region {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The first place, reading left to right and top to bottom, where a `w` x
 * `h` box fits without touching any other — with `gap` clear around it, so a
 * new key does not land flush against its neighbour.
 *
 * Looked for inside `within` first: the margins the page's own elements
 * keep, so a new key lines up with them rather than with the bare edge of
 * the page. Then anywhere. Null when the page is too full; the caller then
 * puts it somewhere and lets it overlap.
 */
export function freeSpot(
  others: readonly LayoutBox[],
  w: number,
  h: number,
  { gap = 1, step = 0.5, within }: { gap?: number; step?: number; within?: Region } = {},
): { x: number; y: number } | null {
  const shown = others.filter((o) => !o.hidden);
  const fits = (x: number, y: number) =>
    !shown.some((o) => x < o.x + o.w + gap && x + w + gap > o.x && y < o.y + o.h + gap && y + h + gap > o.y);
  const search = (r: Region) => {
    // Whole steps, counted rather than accumulated, so 0.5 never drifts to
    // 0.49999 and lets a box hang a hair off the page.
    for (let j = 0; r.top + j * step + h <= r.bottom; j++) {
      for (let i = 0; r.left + i * step + w <= r.right; i++) {
        const x = r.left + i * step;
        const y = r.top + j * step;
        if (fits(x, y)) return { x: round(x), y: round(y) };
      }
    }
    return null;
  };
  return (within && search(within)) || search({ left: 0, top: 0, right: 100, bottom: 100 });
}

/**
 * The margins the page's elements keep: from the leftmost, topmost and
 * rightmost of them to the bottom of the page. Undefined with nothing shown.
 */
export function contentRegion(boxes: readonly LayoutBox[]): Region | undefined {
  const shown = boxes.filter((b) => !b.hidden);
  if (shown.length === 0) return undefined;
  return {
    left: Math.min(...shown.map((b) => b.x)),
    top: Math.min(...shown.map((b) => b.y)),
    right: Math.max(...shown.map((b) => b.x + b.w)),
    bottom: 100,
  };
}
