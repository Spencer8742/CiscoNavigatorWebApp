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
  return out;
}

/** The box moved by (dx, dy), stopped at the page edges without changing size. */
export function moveBox(box: LayoutBox, dx: number, dy: number): LayoutBox {
  return clampBox({ ...box, x: box.x + dx, y: box.y + dy });
}

/**
 * The box with one corner dragged by (dx, dy). The opposite corner stays
 * where it is, and no edge crosses another or leaves the page.
 */
export function resizeBox(box: LayoutBox, corner: Corner, dx: number, dy: number, min = 2): LayoutBox {
  let left = box.x;
  let top = box.y;
  let right = box.x + box.w;
  let bottom = box.y + box.h;

  if (corner === 'nw' || corner === 'sw') left = clamp(left + dx, 0, right - min);
  else right = clamp(right + dx, left + min, 100);

  if (corner === 'nw' || corner === 'ne') top = clamp(top + dy, 0, bottom - min);
  else bottom = clamp(bottom + dy, top + min, 100);

  return clampBox({ ...box, x: left, y: top, w: right - left, h: bottom - top }, min);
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
    out[id] = clampBox({
      x: ((left - container.left) / width) * 100,
      y: ((top - container.top) / height) * 100,
      w: ((right - left) / width) * 100,
      h: ((bottom - top) / height) * 100,
    });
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
  return boxesFromRects(container.getBoundingClientRect(), rects);
}
