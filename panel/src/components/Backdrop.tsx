import { useEffect, useState } from 'preact/hooks';
import type { BackdropScene, BackdropSlot } from '@shared/protocol.ts';
import { artUrl } from '~/components/Artwork.tsx';
import { SCENE_H, SLOT_W, sceneMarkup, slotX, type Tone } from '~/lib/scenes.ts';
import { theme } from '~/state/theme.ts';
import { prefs, route, stageArt, type Route } from '~/state/ui.ts';

/**
 * The landscape behind every screen of the Ambient look.
 *
 * ## One picture across the row
 *
 * A scene is drawn once, four screens wide with the gaps between them
 * included, and each panel shows the part at its own position. Set the
 * panels' positions 1 to 4 from the left and the row is a single view
 * through four windows; see `lib/scenes.ts` for how that is drawn.
 *
 * The part is the PANEL's, not the screen's. It does not change when the
 * panel changes page, which is what keeps the row consistent whatever each
 * panel happens to be showing.
 *
 * ## By day and at dusk
 *
 * The theme picks the colouring: the light theme is the scene by day, the
 * dark one the same scene at dusk. On `auto` the picture's day ends when the
 * theme's does.
 *
 * ## Why it is an inline drawing
 *
 * Vector, so it is sharp at any panel size and there is nothing to download
 * or decode. It is static: once drawn it is a single texture, and what moves
 * in front of it is composited over it (docs/ROOMOS.md §2).
 */

/**
 * Screens that are mostly words, and get the picture turned down behind them.
 *
 * A screen of keys and cards carries its own glass, so the landscape can run
 * at full strength behind it. A screen of running text cannot: a line of
 * small grey type crossing the bright band of the sky is not readable, and
 * boxing every paragraph to fix it would make the page all boxes.
 */
const QUIET: Partial<Record<Route, 'more' | 'most'>> = {
  media: 'more',
  photos: 'more',
  // Mostly words, like Settings: what was sent, what came of it, what to check.
  zuno: 'most',
  settings: 'most',
};

/**
 * One panel's window onto a scene: the backdrop, the landscape screensaver,
 * and the pictures in the Settings picker are all this.
 *
 * The drawing goes in as markup. It is built entirely from numbers in
 * `lib/scenes.ts` and never from anything typed, configured or fetched.
 */
export function Scene({
  scene,
  tone,
  slot,
  class: className,
}: {
  scene: BackdropScene;
  tone: Tone;
  slot: BackdropSlot;
  class?: string;
}) {
  return (
    <svg
      class={className}
      viewBox={`${slotX(slot)} 0 ${SLOT_W} ${SCENE_H}`}
      preserveAspectRatio="xMidYMid slice"
      focusable="false"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: sceneMarkup(scene, tone) }}
    />
  );
}

export function Backdrop() {
  return (
    <div class="backdrop" aria-hidden="true" data-quiet={QUIET[route.value]}>
      <Scene
        class="backdrop-scene"
        scene={prefs.value.backdropScene}
        tone={theme.value}
        slot={prefs.value.backdropSlot}
      />
      <StageArt />
      {/* Evens out the lower half, where titles and controls sit, without
          touching the sky. A gradient on its own element: it is composited
          over the scene once and never repainted. */}
      <div class="backdrop-shade" />
      <div class="backdrop-quiet" />
    </div>
  );
}

/**
 * A title's own picture, faded in over the landscape while its page is open.
 *
 * One image at a time, and never two decoded at once for longer than a fade:
 * the picture is only shown once it has loaded, and is taken out of the
 * document once it has faded away, not merely hidden. The landscape under it
 * is vectors and costs nothing to keep.
 */
export function StageArt() {
  const wanted = stageArt.value;
  const [held, setHeld] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (wanted) {
      if (wanted !== held) setLoaded(false);
      setHeld(wanted);
      return undefined;
    }
    // Long enough for the fade at full motion; the image is invisible by then.
    const timer = setTimeout(() => setHeld(null), 700);
    return () => clearTimeout(timer);
  }, [wanted]);

  return (
    <div class="stage-art" data-on={wanted && wanted === held && loaded ? '' : undefined}>
      {held ? (
        <img
          key={held}
          src={artUrl(held)}
          alt=""
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setHeld(null)}
        />
      ) : null}
    </div>
  );
}
