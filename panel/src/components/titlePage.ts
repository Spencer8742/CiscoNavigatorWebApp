import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect } from 'preact/hooks';
import { stageArt } from '~/state/ui.ts';

/**
 * What a title's page does on the way in, shared by the two kinds of page a
 * title can have: one for something in the Plex library (PlexBrowser.tsx
 * `TitlePage`) and one for something that could be asked for
 * (PlexRequests.tsx `RequestPage`). Both grow out of the poster that was
 * pressed and both put the title's wide art behind the whole panel.
 */

/** Where something was on screen, in viewport pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function boxOf(el: Element | null | undefined): Box | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
}

/**
 * The title's wide art behind the whole panel while its page is open, and
 * whatever was there before once it is not: an episode opened from its
 * season's page hands the picture back to the season.
 */
export function useStageArt(backdrop: string | null): void {
  useEffect(() => {
    const before = stageArt.peek();
    stageArt.value = backdrop;
    return () => {
      stageArt.value = before;
    };
  }, [backdrop]);
}

/**
 * Grow the page's poster out of the card that was pressed.
 *
 * A FLIP: the poster is laid out where it ends up, moved back with a
 * transform to where the card was, and released. Only `transform` ever
 * animates (docs/ROOMOS.md §2), and with motion turned down in the config
 * the duration collapses and it simply appears.
 */
export function useGrowFrom(poster: RefObject<HTMLElement>, from: Box | null): void {
  useLayoutEffect(() => {
    const el = poster.current;
    if (!el || !from) return;
    const to = el.getBoundingClientRect();
    if (to.width <= 0 || to.height <= 0) return;
    // Centre to centre, one scale: a square thumbnail growing into a poster
    // must not be stretched into one on the way.
    const scale = Math.max(from.width / to.width, 0.05);
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
    // Read once so the starting position is committed before it is released.
    void el.offsetWidth;
    const frame = requestAnimationFrame(() => {
      el.style.transition = '';
      el.style.transform = '';
    });
    return () => cancelAnimationFrame(frame);
  }, []);
}
