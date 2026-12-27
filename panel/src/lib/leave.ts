import type { RefCallback } from 'preact';
import { useCallback, useRef } from 'preact/hooks';

/**
 * Let an overlay fade out after the component that drew it has gone.
 *
 * Fading in is one line of CSS. Fading out is not, because by the time
 * anything knows a sheet is closing, Preact has already been told not to
 * draw it: `{open ? <Sheet /> : null}` is how every one of them is shown,
 * in forty places, and each closes by its parent simply no longer rendering
 * it. Teaching forty parents to wait would be forty chances to leave a sheet
 * open, so the waiting is done here instead, to the DOM node, after the
 * component is finished with it.
 *
 * The node Preact removes is put straight back where it was, marked
 * `is-leaving`, and taken out for good when its leave animations end. It is
 * the same node rather than a copy, so what is fading is exactly what was on
 * screen: typed text and loaded covers included. It is put back in a
 * microtask, which runs after Preact's removal and before the next paint, so
 * there is never a frame without it.
 *
 * What makes that safe:
 *  - `is-leaving` turns pointer events off (components.css), so the handlers
 *    still attached to it, which close over a component that no longer
 *    exists, cannot be reached.
 *  - A node whose parent has left the document too is let go: the whole
 *    screen changed, and a sheet outliving its page would be drawn over the
 *    wrong one.
 *  - If the leave animations never report their end (a tab in the
 *    background), the node is removed anyway.
 */

/** The class the stylesheet hangs the leave animations on. */
const LEAVING = 'is-leaving';

/**
 * How a leave animation is told from any other: its `@keyframes` name ends
 * like this (`overlay-out`, `sheet-out`). The node goes when they are done.
 */
const OUT = '-out';

/** Longer than any leave animation: the node goes even if nothing says so. */
const GIVE_UP_MS = 1000;

/**
 * A ref for an overlay's outermost element. Whatever it is attached to fades
 * out when it stops being rendered, whether that is the whole component
 * unmounting or one branch of a component that stays.
 */
export function useLeave<T extends HTMLElement>(): RefCallback<T> {
  const shown = useRef<T | null>(null);
  // Stable, or Preact would detach and re-attach it on every render and each
  // render would look like a close. It is called with null BEFORE the node is
  // taken out, which is what lets leave() still see where the node was.
  return useCallback((node: T | null) => {
    if (node) {
      shown.current = node;
    } else if (shown.current) {
      leave(shown.current);
      shown.current = null;
    }
  }, []);
}

/** Fade out a node that is about to be removed from its parent. */
export function leave(node: HTMLElement): void {
  const parent = node.parentNode;
  if (!parent) return;

  // A scroller forgets where it was the moment it leaves the document, and
  // a list that jumps back to its top while fading is the one thing in the
  // picture that moves. These are read now, while they are still true.
  const scrolled: [Element, number][] = [];
  for (const el of node.querySelectorAll('.scroll')) {
    if (el.scrollTop > 0) scrolled.push([el, el.scrollTop]);
  }

  queueMicrotask(() => {
    // Still in the document: it was not removed after all. Parent gone: the
    // page it belonged to went with it.
    if (node.isConnected || !parent.isConnected) return;

    node.classList.add(LEAVING);
    node.setAttribute('aria-hidden', 'true');
    parent.appendChild(node);
    for (const [el, top] of scrolled) el.scrollTop = top;

    const leaving: Promise<unknown>[] = [];
    for (const animation of node.getAnimations({ subtree: true })) {
      const name = animation instanceof CSSAnimation ? animation.animationName : '';
      if (name.endsWith(OUT)) {
        leaving.push(animation.finished);
        continue;
      }
      // A node put back in the document plays its entrances again: the scrim
      // fades in, rows arrive one by one. Everything that is not part of
      // leaving is taken to its end, which is how it looked a moment ago.
      // One that has no end (a spinner) throws, and is left spinning.
      try {
        animation.finish();
      } catch {
        /* Runs for ever; nothing to settle. */
      }
    }

    const done = (): void => node.remove();
    if (leaving.length === 0) {
      done();
      return;
    }
    Promise.all(leaving).then(done, done);
    setTimeout(done, GIVE_UP_MS);
  });
}
