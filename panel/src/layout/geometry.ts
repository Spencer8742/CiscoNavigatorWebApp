import type { LayoutBox, PageLayout } from '@shared/protocol.ts';

/**
 * The arithmetic behind free placement, kept apart from the DOM so it can be
 * tested on its own. Every number is a percentage of the page.
 */

export type Corner = 'nw' | 'ne' | 'sw' | 'se';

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
 * The box with one corner dragged by (dx, dy), keeping its shape.
 *
 * The opposite corner stays where it is and the box grows or shrinks by one
 * factor in both directions, so the element inside scales as a whole. The
 * factor follows whichever direction the pointer has moved further, and is
 * held to what fits on the page.
 */
export function resizeBox(box: LayoutBox, corner: Corner, dx: number, dy: number, min = 2): LayoutBox {
  const west = corner === 'nw' || corner === 'sw';
  const north = corner === 'nw' || corner === 'ne';
  const right = box.x + box.w;
  const bottom = box.y + box.h;

  const wantW = box.w + (west ? -dx : dx);
  const wantH = box.h + (north ? -dy : dy);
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
 * The box with one corner dragged freely, changing its shape.
 *
 * The content keeps its current scale and is given more or less room to lay
 * itself out in, so a row of tiles can become a column. The natural size
 * follows the box for exactly that reason.
 */
export function reshapeBox(box: LayoutBox, corner: Corner, dx: number, dy: number, min = 2): LayoutBox {
  let left = box.x;
  let top = box.y;
  let right = box.x + box.w;
  let bottom = box.y + box.h;

  if (corner === 'nw' || corner === 'sw') left = clamp(left + dx, 0, right - min);
  else right = clamp(right + dx, left + min, 100);

  if (corner === 'nw' || corner === 'ne') top = clamp(top + dy, 0, bottom - min);
  else bottom = clamp(bottom + dy, top + min, 100);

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
    bw: round(((box.w / 100) * pageWidth) / rem),
    bh: round(((box.h / 100) * pageHeight) / rem),
  };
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
