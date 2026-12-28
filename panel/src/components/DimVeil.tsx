import { DIM_LEFT } from '~/state/dim.ts';
import { dimmed, lastTouch, prefs } from '~/state/ui.ts';

/**
 * The screen, turned down: black over everything the panel draws, for a
 * panel set to dim itself while its room's television plays (state/dim.ts).
 *
 * It is a picture of a dimmer screen rather than a dimmer screen. A web page
 * has no say over the backlight on RoomOS, so this is as dark as the panel
 * can make itself: on an LCD, black still glows a little.
 *
 * Over everything, the idle screen and the sheets included, and while it is
 * up it is what a finger touches. That is the point of it being an element
 * and not a filter on the page: the touch that lights the panel lands here,
 * and nothing underneath is pressed by somebody who could not see it.
 *
 * It goes down slowly and comes up at once. Down is the panel getting out of
 * the way, and should not be an event. Up is somebody reaching for it. The
 * one time it comes up slowly is when nobody touched it: the film stopped,
 * and a dark room is not flash-lit for that.
 */
export function DimVeil() {
  const level = prefs.value.watchDim;
  if (level === 'off') return null;

  const on = dimmed.value;
  // Lit by a touch, as against by the television stopping: `seen` stamps
  // the touch just before it clears `dimmed`, so at this render it is now.
  const touched = !on && Date.now() - lastTouch.peek() < 500;

  return (
    <div
      class={on ? 'dim-veil is-on' : touched ? 'dim-veil is-snapped' : 'dim-veil'}
      style={{ '--dim': String(1 - DIM_LEFT[level]) }}
      aria-hidden="true"
    />
  );
}
