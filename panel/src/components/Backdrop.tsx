import { useEffect, useState } from 'preact/hooks';
import { artUrl } from '~/components/Artwork.tsx';
import { prefs, route, stageArt, type Route } from '~/state/ui.ts';

/**
 * The Ambient look's landscape: one dusk scene, four screens wide.
 *
 * Panels standing in a row each show the part at their own position
 * (`backdropSlot`), so the row reads as one view through four windows: peaks
 * on the left, a ridge, the sun going down behind the hills, and a lake on
 * the right. One sky and one light throughout, which is what lets four
 * different pictures look like one.
 *
 * Drawn, not photographed, and on purpose:
 *
 *  - It is a few hundred bytes of path data in the bundle. A photo this size
 *    is a decode and a few megabytes of bitmap in a web view that is killed
 *    when it runs out of memory (docs/ROOMOS.md §2).
 *  - It is static. Nothing here animates, so it is rasterised once and then
 *    costs the compositor a single texture.
 *  - Type stays legible over it. Every colour is dark enough for white text,
 *    and the bright band of the sky is kept to the middle of the height,
 *    above where a screen's title and controls sit.
 *
 * The scene is laid out in a fixed 800-unit-high space. Each slot is a
 * 1280-wide window onto it, and consecutive windows are `GAP` apart: the
 * panels' bezels and the space between them hide that much of the view, so
 * a ridge leaving one screen arrives on the next where the eye expects it
 * rather than jumping sideways.
 */

const SLOT_W = 1280;
const HEIGHT = 800;
/** A tenth of a screen: two bezels and a finger's width of desk. */
const GAP = 128;
const STEP = SLOT_W + GAP;
const WIDTH = SLOT_W * 4 + GAP * 3;
/** The hills were drawn 5120 wide; stretched to the scene's real width. */
const STRETCH = WIDTH / 5120;

/** Which window a slot looks through, counted from the left. */
const WINDOW: Record<string, number> = { '1': 0, '2': 1, '3': 2, '4': 3, solo: 2 };

/**
 * A fixed scatter of stars across the upper sky.
 *
 * Seeded rather than random: four panels and every reload must agree on
 * where the stars are, or the row stops being one sky.
 */
const STARS = (() => {
  const out: [number, number, number][] = [];
  let seed = 11;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let i = 0; i < 28; i += 1) {
    out.push([Math.round(20 + next() * (WIDTH - 40)), Math.round(30 + next() * 220), 1.2 + Math.round(next() * 3) * 0.2]);
  }
  return out;
})();

/**
 * Screens that are mostly words, and get the picture turned down behind them.
 *
 * A screen of keys and cards carries its own dark glass, so the landscape can
 * run at full strength behind it. A screen of running text cannot: a line of
 * small grey type crossing the bright band of the sky is not readable, and
 * boxing every paragraph to fix it would make the page all boxes.
 */
const QUIET: Partial<Record<Route, 'more' | 'most'>> = {
  media: 'more',
  photos: 'more',
  settings: 'most',
};

function pine(x: number, y: number, h: number): string {
  const w = Math.round(h * 0.32);
  return `M${x - w} ${y}L${x} ${y - h}L${x + w} ${y}z`;
}

const PINES = [
  [250, 666, 80], [300, 666, 110], [352, 666, 70],
  [1480, 668, 70], [1530, 668, 96], [1590, 668, 60],
  [1900, 634, 84], [1950, 634, 58],
  [2990, 652, 72], [3040, 650, 100],
].map(([x, y, h]) => pine(x as number, y as number, h as number)).join('');

export function Backdrop() {
  const x = (WINDOW[prefs.value.backdropSlot] ?? 2) * STEP;
  return (
    <div class="backdrop" aria-hidden="true" data-quiet={QUIET[route.value]}>
      <svg
        class="backdrop-scene"
        viewBox={`${x} 0 ${SLOT_W} ${HEIGHT}`}
        preserveAspectRatio="xMidYMid slice"
        focusable="false"
      >
        <defs>
          <linearGradient id="backdrop-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#151939" />
            <stop offset="0.3" stop-color="#3a2d5c" />
            <stop offset="0.46" stop-color="#9c5369" />
            <stop offset="0.56" stop-color="#f0a36b" />
          </linearGradient>
          <linearGradient id="backdrop-lake" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#b9767a" />
            <stop offset="1" stop-color="#3f2f5e" />
          </linearGradient>
        </defs>
        <rect width={WIDTH} height={HEIGHT} fill="url(#backdrop-sky)" />
        {STARS.map(([cx, cy, r]) => (
          <circle key={`${cx}.${cy}`} cx={cx} cy={cy} r={r} fill="#ffffff" opacity="0.7" />
        ))}
        {/* The moon and the sun sit outside the stretched group, so they stay round. */}
        <circle cx="860" cy="150" r="24" fill="#f1ead6" />
        <circle cx="3410" cy="392" r="50" fill="#ffe3ad" />
        <g transform={`scale(${STRETCH} 1)`}>
          <path
            fill="#3b3059"
            d="M0 520L140 400L220 450L360 300L470 410L560 360L700 470L820 420L960 500L1100 450L1240 478C1400 500 1560 450 1760 446S2200 400 2500 452S2860 470 3020 430S3320 380 3460 440S3700 470 3840 430C3980 400 4120 440 4260 484H5120V800H0z"
          />
          <path fill="url(#backdrop-lake)" d="M4260 484C4180 520 4110 570 4040 640H5120V484z" />
          <path
            fill="none"
            stroke="#ffd9a8"
            stroke-width="3"
            stroke-linecap="round"
            opacity="0.75"
            d="M4440 502h230M4350 518h140M4500 536h180M4400 556h160"
          />
          <path
            fill="#272544"
            d="M0 600C200 540 380 590 600 560S960 600 1240 566S1640 556 1840 520S2180 560 2360 512S2700 548 2900 524S3300 560 3520 516S3800 548 4000 572S4300 560 4480 596S4860 636 5120 600V800H0z"
          />
          <path
            fill="#15182b"
            d={`${PINES}M0 680C240 620 480 690 760 650S1140 630 1340 650S1700 660 1920 620S2320 606 2560 636S2980 650 3200 610S3620 596 3840 636S4300 650 4560 680S4900 700 5120 670V800H0z`}
          />
          <path fill="#0b0d18" d="M0 740C600 700 1400 750 2560 720S4400 750 5120 716V800H0z" />
        </g>
      </svg>
      {/* Darkens the lower half, where titles and controls sit, without
          touching the sky. A gradient on its own element: it is composited
          over the scene once and never repainted. */}
      <StageArt />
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
