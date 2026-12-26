/**
 * Where things land in a Controls page's key grid.
 *
 * The grid itself is CSS (`.macro-grid` in screens.css): as many columns as
 * the page asks for, fewer when they would be narrower than a key. A card —
 * a volume, a display, a television, a key light — is wider than a key, and
 * how wide depends on where its row has got to, which CSS cannot say. So the
 * count is worked out here and written on each card.
 *
 * No DOM in this file: it is arithmetic, and it is tested as arithmetic
 * (panel/test/control-grid.test.mjs).
 */

/** One thing in the grid, in the order it is drawn. */
export interface GridCell {
  id: string;
  /**
   * Columns it asks for. A key asks for 1, a `wide` key for 2. A card asks
   * for the width written on it, or 0 for "the rest of my row".
   */
  width: number;
  card: boolean;
}

/** What the grid in screens.css falls back to when a page names no count. */
export const DEFAULT_COLUMNS = 4;

/**
 * How many columns the grid has at this width.
 *
 * The same sum the stylesheet does. A page's `columns:` is a maximum: each
 * column is at least a key wide, so a page written for six across is six on
 * a Navigator and two on a phone.
 *
 * 0 when the width is not known yet — before the grid has been measured.
 */
export function columnsThatFit(width: number, gap: number, minKey: number, columns: number): number {
  if (!(width > 0) || !(minKey > 0)) return 0;
  const asked = columns > 0 ? columns : DEFAULT_COLUMNS;
  // Half a pixel of slack: the browser rounds each track, and a count one
  // short here would put a card on a row of its own that it shares on screen.
  if ((width - (asked - 1) * gap) / asked >= minKey - 0.5) return asked;
  return Math.max(1, Math.min(asked, Math.floor((width + gap + 0.5) / (minKey + gap))));
}

/**
 * How many columns each card spans. 0 means the whole row.
 *
 * `columns` is what the page asks for (0: no count), `fit` what the screen
 * has room for (0: not measured, so the page's count is taken at its word).
 *
 * A card with a width keeps it, capped at the row: a `span: 3` on a phone
 * with two columns is two, not a third column pushed off the screen. One
 * that would not fit in what is left of its row starts the next. A card
 * without a width takes the rest of the row it starts in — the whole row,
 * when it starts one — and on a page with no count, the whole row always:
 * where a row ends there is the screen's business, so "the rest" would be a
 * different card on every panel.
 */
export function cardSpans(cells: readonly GridCell[], columns: number, fit = 0): Map<string, number> {
  const spans = new Map<string, number>();
  const count = columns > 0 ? (fit > 0 ? Math.min(columns, fit) : columns) : fit;
  let at = 0;

  for (const cell of cells) {
    if (count <= 0) {
      // Nothing known about the rows at all: every card takes one.
      if (cell.card) spans.set(cell.id, 0);
      continue;
    }

    const used = at % count;
    if (cell.card && cell.width <= 0) {
      if (columns <= 0) {
        spans.set(cell.id, 0);
        at += (used > 0 ? count - used : 0) + count;
        continue;
      }
      const span = count - used;
      spans.set(cell.id, span);
      at += span;
      continue;
    }

    const width = Math.max(1, Math.min(cell.width, count));
    // Too wide for what is left: it wraps, and so does the count.
    if (used + width > count) at += count - used;
    if (cell.card) spans.set(cell.id, width);
    at += width;
  }

  return spans;
}
