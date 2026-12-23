import type { BackdropScene, BackdropSlot } from '@shared/protocol.ts';

/**
 * The landscapes behind the Ambient look and the landscape screensaver.
 *
 * ## One picture, four screens wide
 *
 * Every scene is drawn `SCENE_W` wide: four screens and the three gaps
 * between them. A panel shows one screen's width of it, picked by where the
 * panel stands (`slotX`), so a row of four reads as a single view. The gap
 * between two windows is a piece of the picture too, and simply is not
 * shown; that is why a ridge leaving one panel arrives on the next at the
 * right height. Anything that should be seen whole (a sun, a lighthouse, a
 * balloon) is drawn inside a window and never across a gap.
 *
 * The top corners of every window are kept clear, clouds included: that is
 * where the landscape screensaver puts its clock, and a bar of cloud behind
 * a line of type reads as a line through it. `CLOCK` below is that corner,
 * and panel/test/scenes.test.mjs holds every disc and cloud to it.
 *
 * ## Drawn once, coloured twice
 *
 * A scene is its shapes; a tone is a palette. `light` is the place by day
 * and `dark` is the same place at dusk, so the theme changing over at
 * sunset is the day ending in the picture, not a different picture.
 *
 * ## Markup, not components
 *
 * `sceneMarkup` returns the inside of an `<svg>` as a string. It is static
 * (every number in it is in this file, and the stars come from a seeded
 * generator, so four panels and every reload agree on where they are) and
 * several hundred shapes a framework has no reason to diff. Nothing here
 * reads a preference, the configuration or anything a person typed.
 *
 * Vector on purpose: it is sharp at any size, there is nothing to download
 * or decode, and once drawn it is a single texture (docs/ROOMOS.md §2).
 */

export type Tone = 'dark' | 'light';

export const SLOT_W = 1280;
export const SCENE_H = 800;
/** A tenth of a screen: two bezels and a finger's width of desk. */
const GAP = 128;
const STEP = SLOT_W + GAP;
export const SCENE_W = SLOT_W * 4 + GAP * 3;

/**
 * The part of each window the screensaver's clock can occupy: this far in
 * from either side, and this far down. Nothing brighter than a star goes in
 * it.
 */
export const CLOCK = { side: 500, depth: 220 } as const;

/** Which window a slot looks through, counted from the left. */
const WINDOW: Record<BackdropSlot, number> = { '1': 0, '2': 1, '3': 2, '4': 3, solo: 2 };

/** The left edge of the part of the scene a slot shows. */
export function slotX(slot: BackdropSlot): number {
  return (WINDOW[slot] ?? 2) * STEP;
}

/** What Settings calls each scene. */
export const SCENE_LABELS: Record<BackdropScene, string> = {
  mountains: 'Mountains',
  desert: 'Desert',
  coast: 'Coast',
  city: 'City',
  hills: 'Hills',
};

/* ── Drawing kit ─────────────────────────────────────────────────────────── */

type Pt = readonly [number, number];
type Draw = (tone: Tone, id: string) => string;

const n = Math.round;

/** The generator the stars have always used; the seed is the whole sky. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

const fill = (d: string, colour: string, extra = ''): string =>
  `<path d="${d}" fill="${colour}"${extra}/>`;

const stroke = (d: string, colour: string, width: number, extra = ''): string =>
  `<path d="${d}" fill="none" stroke="${colour}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${extra}/>`;

const disc = (cx: number, cy: number, r: number, colour: string, extra = ''): string =>
  `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${colour}"${extra}/>`;

/** A top-to-bottom gradient. Offsets are fractions of the box it fills. */
function gradient(id: string, stops: readonly (readonly [number, string])[]): string {
  const inner = stops.map(([at, colour]) => `<stop offset="${at}" stop-color="${colour}"/>`).join('');
  return `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${inner}</linearGradient>`;
}

const backing = (id: string): string =>
  `<rect width="${SCENE_W}" height="${SCENE_H}" fill="url(#${id})"/>`;

function stars(seed: number, count: number, depth: number, opacity = 0.7): string {
  const next = seeded(seed);
  let out = '';
  for (let i = 0; i < count; i += 1) {
    const cx = n(20 + next() * (SCENE_W - 40));
    const cy = n(30 + next() * depth);
    const r = 1.2 + n(next() * 3) * 0.2;
    out += disc(cx, cy, r, '#ffffff', ` opacity="${opacity}"`);
  }
  return out;
}

/**
 * Cloud as a few stacked bars with round ends: `[x, y, length]` each.
 *
 * Flat like everything else here, and one stroked path however many there
 * are, where a cloud of circles would be a dozen shapes apiece.
 */
function bars(list: readonly (readonly [number, number, number])[]): string {
  return list.map(([x, y, w]) => `M${x} ${y}h${w}`).join('');
}

interface Line {
  /** The path, closed down to the bottom edge. */
  d: string;
  /** The line's height at `x`, for standing things on it. */
  at: (x: number) => number;
}

/**
 * Rolling ground: a smooth line that runs from the first point to the last,
 * bending toward each point between.
 *
 * Quadratic curves through the midpoints, the cheapest construction that
 * cannot produce a corner: every join has the same tangent on both sides.
 */
function ground(pts: readonly Pt[]): Line {
  const first = pts[0] as Pt;
  const segments: [Pt, Pt, Pt][] = [];
  let d = `M${first[0]} ${first[1]}`;
  let from: Pt = first;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const via = pts[i] as Pt;
    const next = pts[i + 1] as Pt;
    const to: Pt =
      i === pts.length - 2 ? next : [n((via[0] + next[0]) / 2), n((via[1] + next[1]) / 2)];
    d += `Q${via[0]} ${via[1]} ${to[0]} ${to[1]}`;
    segments.push([from, via, to]);
    from = to;
  }
  return {
    d: `${d}V${SCENE_H}H0z`,
    at(x) {
      const seg = segments.find(([a, , b]) => x >= a[0] && x <= b[0]) ?? segments[0];
      if (!seg) return first[1];
      const [a, c, b] = seg;
      // x(t) rises with t for points given left to right, so bisect on it.
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 18; i += 1) {
        const t = (lo + hi) / 2;
        const xt = (1 - t) * (1 - t) * a[0] + 2 * (1 - t) * t * c[0] + t * t * b[0];
        if (xt < x) lo = t;
        else hi = t;
      }
      const t = (lo + hi) / 2;
      return n((1 - t) * (1 - t) * a[1] + 2 * (1 - t) * t * c[1] + t * t * b[1]);
    },
  };
}

/* ── Mountains ───────────────────────────────────────────────────────────
   Peaks on the left, a long ridge, the sun going down behind it and a lake
   on the right. The first scene, and by dusk exactly as it has always been. */

/** The hills were drawn 5120 wide; stretched to the scene's real width. */
const STRETCH = SCENE_W / 5120;

function pine(x: number, y: number, h: number): string {
  const w = n(h * 0.32);
  return `M${x - w} ${y}L${x} ${y - h}L${x + w} ${y}z`;
}

const PINES = [
  [250, 666, 80], [300, 666, 110], [352, 666, 70],
  [1480, 668, 70], [1530, 668, 96], [1590, 668, 60],
  [1900, 634, 84], [1950, 634, 58],
  [2990, 652, 72], [3040, 650, 100],
].map(([x, y, h]) => pine(x as number, y as number, h as number)).join('');

const mountains: Draw = (tone, id) => {
  const dusk = tone === 'dark';
  const c = dusk
    ? {
        sky: ['#151939', '#3a2d5c', '#9c5369', '#f0a36b'],
        lake: ['#b9767a', '#3f2f5e'],
        moon: '#f1ead6',
        sun: '#ffe3ad',
        glint: '#ffd9a8',
        land: ['#3b3059', '#272544', '#15182b', '#0b0d18'],
      }
    : {
        sky: ['#74b0e6', '#a9d0f0', '#dfeaf0', '#fdebd2'],
        lake: ['#d5e9f3', '#86b3da'],
        moon: '#ffffff',
        sun: '#fffbe8',
        glint: '#ffffff',
        land: ['#a7bddb', '#7c9ac4', '#55769f', '#3b5a85'],
      };
  const [sky0, sky1, sky2, sky3] = c.sky as [string, string, string, string];
  const [far, mid, near, front] = c.land as [string, string, string, string];
  return (
    `<defs>${gradient(`${id}s`, [[0, sky0], [0.3, sky1], [0.46, sky2], [0.56, sky3]])}` +
    `${gradient(`${id}l`, [[0, c.lake[0] as string], [1, c.lake[1] as string]])}</defs>` +
    backing(`${id}s`) +
    (dusk
      ? stars(11, 28, 220)
      : stroke(
          bars([
            [300, 236, 190], [360, 262, 250], [1720, 232, 220], [1660, 258, 170],
            [2980, 240, 240], [3060, 266, 150], [4520, 236, 260], [4600, 262, 170],
          ]),
          '#ffffff',
          22,
          ' opacity="0.7"',
        )) +
    // The moon and the sun sit outside the stretched group, so they stay round.
    disc(650, 150, 24, c.moon, dusk ? '' : ' opacity="0.55"') +
    (dusk ? '' : disc(3410, 392, 120, '#fff6d0', ' opacity="0.35"')) +
    disc(3410, 392, 50, c.sun) +
    `<g transform="scale(${STRETCH} 1)">` +
    fill(
      'M0 520L140 400L220 450L360 300L470 410L560 360L700 470L820 420L960 500L1100 450L1240 478C1400 500 1560 450 1760 446S2200 400 2500 452S2860 470 3020 430S3320 380 3460 440S3700 470 3840 430C3980 400 4120 440 4260 484H5120V800H0z',
      far,
    ) +
    fill('M4260 484C4180 520 4110 570 4040 640H5120V484z', `url(#${id}l)`) +
    stroke('M4440 502h230M4350 518h140M4500 536h180M4400 556h160', c.glint, 3, ' opacity="0.75"') +
    fill(
      'M0 600C200 540 380 590 600 560S960 600 1240 566S1640 556 1840 520S2180 560 2360 512S2700 548 2900 524S3300 560 3520 516S3800 548 4000 572S4300 560 4480 596S4860 636 5120 600V800H0z',
      mid,
    ) +
    fill(
      `${PINES}M0 680C240 620 480 690 760 650S1140 630 1340 650S1700 660 1920 620S2320 606 2560 636S2980 650 3200 610S3620 596 3840 636S4300 650 4560 680S4900 700 5120 670V800H0z`,
      near,
    ) +
    fill('M0 740C600 700 1400 750 2560 720S4400 750 5120 716V800H0z', front) +
    '</g>'
  );
};

/* ── Desert ──────────────────────────────────────────────────────────────
   Mesas along the horizon, a big sun half down between two of them, dunes
   and saguaros in front. */

/** A flat-topped rock: a skirt of scree, then a cliff, then the top. */
function butte(x: number, w: number, h: number, base: number): string {
  const skirt = n(Math.min(70, w * 0.22));
  const knee = base - n(h * 0.38);
  const top = base - h;
  return `L${x} ${base}L${x + skirt} ${knee}L${x + skirt + 8} ${top}L${x + w - skirt - 8} ${top}L${x + w - skirt} ${knee}L${x + w} ${base}`;
}

/** A saguaro, as one thick line: the trunk and an arm either side. */
function saguaro(x: number, y: number, h: number, colour: string): string {
  const a = n(h * 0.24);
  const b = n(h * 0.22);
  return stroke(
    `M${x} ${y}v${-h}M${x} ${y - n(h * 0.36)}h${-a}v${-n(h * 0.3)}M${x} ${y - n(h * 0.52)}h${b}v${-n(h * 0.26)}`,
    colour,
    n(h * 0.17),
  );
}

const DESERT_BUTTES: readonly (readonly [number, number, number])[] = [
  [110, 430, 150], [640, 90, 190], [820, 230, 118],
  [1500, 560, 108], [2170, 270, 172], [2500, 72, 128],
  [2880, 250, 138], [3620, 390, 184],
  [4300, 200, 112], [4580, 84, 204], [4770, 500, 132], [5330, 174, 92],
];

const DESERT_MID = ground([
  [0, 556], [350, 528], [800, 574], [1300, 538], [1800, 584], [2300, 544], [2800, 580],
  [3300, 548], [3800, 586], [4300, 550], [4800, 582], [5200, 548], [5504, 564],
]);

const DESERT_NEAR = ground([
  [0, 640], [400, 610], [900, 660], [1500, 620], [2100, 668], [2700, 628], [3300, 665],
  [3900, 625], [4500, 668], [5000, 630], [5504, 650],
]);

const DESERT_FRONT = ground([
  [0, 742], [700, 716], [1600, 750], [2600, 720], [3600, 752], [4600, 722], [5504, 744],
]);

const DESERT_CACTI: readonly (readonly [number, number])[] = [
  [250, 128], [336, 84], [1100, 96], [1700, 136], [1790, 88], [2460, 104],
  [3020, 92], [3980, 124], [4060, 78], [4900, 110], [5290, 90],
];

const desert: Draw = (tone, id) => {
  const dusk = tone === 'dark';
  const c = dusk
    ? {
        sky: ['#1a1033', '#4a1f52', '#b5475a', '#ff9a5a'],
        sun: '#ffd08a',
        halo: '#ff9a5a',
        moon: '#f4ead2',
        bird: '#2c1733',
        land: ['#6b2f55', '#4a2347', '#2c1733', '#170d20'],
      }
    : {
        sky: ['#8cc8ec', '#c2e2f2', '#f1ecdc', '#fbe3c2'],
        sun: '#fffbe8',
        halo: '#fff1c4',
        moon: '#ffffff',
        bird: '#8a5a45',
        land: ['#e6bc9f', '#d59a74', '#bc744e', '#96532f'],
      };
  const [sky0, sky1, sky2, sky3] = c.sky as [string, string, string, string];
  const [far, mid, near, front] = c.land as [string, string, string, string];
  const mesas = DESERT_BUTTES.map(([x, w, h]) => butte(x, w, h, 500)).join('');
  return (
    `<defs>${gradient(`${id}s`, [[0, sky0], [0.3, sky1], [0.5, sky2], [0.62, sky3]])}</defs>` +
    backing(`${id}s`) +
    (dusk
      ? stars(23, 30, 200)
      : stroke(
          bars([
            [520, 236, 230], [600, 262, 150], [1560, 240, 250], [1500, 266, 170],
            [3760, 232, 220], [3840, 258, 140], [4700, 244, 240],
          ]),
          '#ffffff',
          22,
          ' opacity="0.7"',
        )) +
    // A crescent by dusk; by day the same moon, pale and whole.
    (dusk
      ? fill('M640 118A32 32 0 0 1 640 182A20 32 0 0 0 640 118z', c.moon)
      : disc(640, 150, 24, c.moon, ' opacity="0.5"')) +
    disc(3330, 436, 160, c.halo, ` opacity="${dusk ? 0.22 : 0.4}"`) +
    disc(3330, 436, 96, c.sun) +
    stroke('M1880 232q8 -10 16 0q8 -10 16 0M1960 262q7 -9 14 0q7 -9 14 0M2050 222q6 -8 12 0q6 -8 12 0', c.bird, 3) +
    fill(`M0 500${mesas}L${SCENE_W} 500V${SCENE_H}H0z`, far) +
    fill(DESERT_MID.d, mid) +
    DESERT_CACTI.map(([x, h]) => saguaro(x, DESERT_NEAR.at(x) + 8, h, near)).join('') +
    fill(DESERT_NEAR.d, near) +
    fill(DESERT_FRONT.d, front)
  );
};

/* ── Coast ───────────────────────────────────────────────────────────────
   A straight sea horizon the whole way across: a headland and its
   lighthouse on the left, sea stacks, the sun on the water, a boat. */

const COAST_SHORE = ground([
  [0, 738], [800, 716], [1800, 756], [3000, 726], [4200, 762], [5000, 728], [5504, 740],
]);

/** Short bright lines on the water, longer and fewer the nearer they are. */
const COAST_WAVES = (() => {
  const next = seeded(7);
  let d = '';
  for (let i = 0; i < 46; i += 1) {
    const y = n(492 + next() * next() * 220);
    const x = n(next() * (SCENE_W - 200));
    d += `M${x} ${y}h${n(30 + (y - 480) * 0.5 + next() * 60)}`;
  }
  return d;
})();

const coast: Draw = (tone, id) => {
  const dusk = tone === 'dark';
  const c = dusk
    ? {
        sky: ['#0b1634', '#1c3263', '#5d5c93', '#f0a987'],
        sea: ['#5a6d9c', '#101d40'],
        sun: '#ffdca6',
        halo: '#f0a987',
        glint: '#ffd9a8',
        cloud: '#8f86b8',
        far: '#3b4f82',
        rock: '#1b2a4e',
        cliff: '#141f3d',
        tower: '#cfd6e6',
        cap: '#141f3d',
        sail: '#e8dccb',
        hull: '#141f3d',
        shore: '#080e22',
      }
    : {
        sky: ['#6fbdee', '#a9dcf5', '#dff2f5', '#f8f6e6'],
        sea: ['#7cc8de', '#2c7fb0'],
        sun: '#fffbe8',
        halo: '#fff3c4',
        glint: '#ffffff',
        cloud: '#ffffff',
        far: '#a9c8d8',
        rock: '#63829b',
        cliff: '#7390a6',
        tower: '#ffffff',
        cap: '#d9534f',
        sail: '#ffffff',
        hull: '#2f4d66',
        shore: '#ecdcb9',
      };
  const [sky0, sky1, sky2, sky3] = c.sky as [string, string, string, string];
  return (
    `<defs>${gradient(`${id}s`, [[0, sky0], [0.26, sky1], [0.46, sky2], [0.6, sky3]])}` +
    `${gradient(`${id}w`, [[0, c.sea[0] as string], [1, c.sea[1] as string]])}` +
    `<linearGradient id="${id}b" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ffe9a8" stop-opacity="0.34"/><stop offset="1" stop-color="#ffe9a8" stop-opacity="0"/></linearGradient></defs>` +
    backing(`${id}s`) +
    (dusk ? stars(41, 30, 190) : '') +
    stroke(
      bars([
        [820, 240, 260], [900, 268, 180], [1640, 232, 240], [1580, 260, 190], [2300, 290, 200],
        [3780, 236, 250], [3860, 264, 150], [4420, 250, 220], [5060, 232, 230], [5120, 260, 150],
      ]),
      c.cloud,
      24,
      ` opacity="${dusk ? 0.32 : 0.85}"`,
    ) +
    disc(3456, 400, 150, c.halo, ` opacity="${dusk ? 0.3 : 0.45}"`) +
    disc(3456, 400, 58, c.sun) +
    // The far shore, low on the horizon at either end.
    fill('M2150 472Q2300 418 2480 440Q2580 448 2650 472z', c.far) +
    fill('M5030 472L5120 444L5250 436L5330 406L5440 398L5504 380V472z', c.far) +
    `<rect y="470" width="${SCENE_W}" height="330" fill="url(#${id}w)"/>` +
    stroke('M3340 492h232M3390 512h132M3310 536h290M3370 564h170M3290 598h330', c.glint, 4, ' opacity="0.7"') +
    stroke(COAST_WAVES, '#ffffff', 3, ` opacity="${dusk ? 0.12 : 0.3}"`) +
    // Sea stacks, standing in the water this side of the horizon.
    fill('M1810 510L1822 372L1850 352L1884 366L1898 510zM1940 506L1950 420L1976 408L1996 424L2004 506z', c.rock) +
    // The headland, stepping down to the water, and the light on it.
    (dusk ? `<path d="M563 217L1240 116V276z" fill="url(#${id}b)"/>` : '') +
    fill('M545 348L553 236H573L581 348z', c.tower) +
    fill('M546 228h34v8h-34zM549 206L563 188L577 206z', c.cap) +
    fill('M553 206h20v22h-20z', dusk ? '#ffe9a8' : '#fff7d6') +
    fill('M0 300L180 296L262 318L420 322L472 342L640 348L704 380L824 392L872 432L962 442L1010 474H0z', c.cliff) +
    // A boat under sail.
    fill('M4756 400V508H4698zM4766 424V508H4816z', c.sail) +
    fill('M4692 514h132l-20 24h-92z', c.hull) +
    fill(COAST_SHORE.d, c.shore)
  );
};

/* ── City ────────────────────────────────────────────────────────────────
   Two rows of towers against a low sun, a bridge off to the right, water
   in front. The buildings are generated: the seed is the city. */

interface Skyline {
  d: string;
  windows: string;
  /** The tops of the tallest towers, for the lights on them. */
  tops: Pt[];
}

/** How built-up the city is at `x`, 0 to 1: two downtowns and the outskirts. */
function density(x: number): number {
  const hump = (at: number, wide: number, tall: number): number =>
    tall * Math.exp(-(((x - at) / wide) ** 2));
  return Math.min(1, 0.16 + hump(640, 420, 0.5) + hump(2050, 520, 0.84) + hump(3740, 460, 0.74));
}

function skyline(seed: number, base: number, low: number, high: number, upTo: number): Skyline {
  const next = seeded(seed);
  const tops: Pt[] = [];
  let d = '';
  let windows = '';
  let x = -20;
  while (x < upTo) {
    const w = n(48 + next() * 74);
    const h = n(low + (high - low) * density(x + w / 2) * (0.4 + 0.6 * next()));
    const top = base - h;
    d += `M${x} ${base}V${top}h${w}V${base}z`;
    const roof = next();
    let crown = top;
    if (roof < 0.3 && w > 70) {
      // A setback: a narrower block on top.
      const inset = n(w * 0.22);
      const extra = n(18 + next() * 40);
      crown = top - extra;
      d += `M${x + inset} ${top}v${-extra}h${w - inset * 2}v${extra}z`;
    } else if (roof < 0.42) {
      d += `M${x} ${top}l${n(w / 2)} ${-n(w * 0.3)}l${w - n(w / 2)} ${n(w * 0.3)}z`;
    }
    if (h > (high - low) * 0.62 + low) {
      const mast = n(26 + next() * 44);
      d += `M${x + n(w / 2) - 2} ${crown}v${-mast}h4v${mast}z`;
      tops.push([x + n(w / 2), crown - mast]);
    }
    for (let wy = top + 14; wy < base - 16; wy += 22) {
      for (let wx = x + 9; wx < x + w - 12; wx += 16) {
        if (next() < 0.34) windows += `M${wx} ${wy}h7v10h-7z`;
      }
    }
    x += w + n(next() * 5);
  }
  return { d, windows, tops };
}

const CITY_FAR = skyline(5, 600, 60, 330, SCENE_W);
/** The near row stops short of the bridge, which needs the sky behind it. */
const CITY_NEAR = skyline(19, 650, 40, 250, 4070);

const CITY_BRIDGE =
  // Towers, the deck, the cables, and a hanger every forty.
  'M4120 604H5504M4120 604Q4420 584 4560 456Q4870 700 5180 456Q5360 580 5504 560' +
  [4620, 4660, 4700, 4740, 4780, 4820, 4860, 4900, 4940, 4980, 5020, 5060, 5100, 5140]
    .map((x) => {
      // The main cable is a parabola between the towers; hang from it.
      const t = (x - 4560) / 620;
      const y = n((1 - t) * (1 - t) * 456 + 2 * (1 - t) * t * 700 + t * t * 456);
      return `M${x} ${Math.min(y, 600)}V604`;
    })
    .join('');

const city: Draw = (tone, id) => {
  const dusk = tone === 'dark';
  const c = dusk
    ? {
        sky: ['#0e1030', '#2a1b5a', '#7b3b86', '#f08a6e'],
        water: ['#2a2054', '#0b0b22'],
        sun: '#ffc98f',
        halo: '#f08a6e',
        moon: '#f1ead6',
        far: '#3f2f6e',
        near: '#17163a',
        lit: '#ffd98a',
        glint: '#ffb98a',
        cloud: '#a56a9c',
      }
    : {
        sky: ['#8ec5f0', '#c2e0f6', '#e8f1f6', '#fdf0dc'],
        water: ['#a8cde8', '#6c9cc8'],
        sun: '#fffbe8',
        halo: '#ffffff',
        moon: '#ffffff',
        far: '#b4c5dd',
        near: '#7387a9',
        lit: '#dfe8f4',
        glint: '#ffffff',
        cloud: '#ffffff',
      };
  const [sky0, sky1, sky2, sky3] = c.sky as [string, string, string, string];
  return (
    `<defs>${gradient(`${id}s`, [[0, sky0], [0.3, sky1], [0.52, sky2], [0.72, sky3]])}` +
    `${gradient(`${id}w`, [[0, c.water[0] as string], [1, c.water[1] as string]])}</defs>` +
    backing(`${id}s`) +
    (dusk ? stars(53, 26, 170) : '') +
    stroke(
      bars([
        [260, 232, 240], [340, 258, 160], [1500, 236, 220], [2520, 244, 200], [2460, 270, 150],
        [3900, 232, 230], [4700, 240, 250], [4780, 266, 160],
      ]),
      c.cloud,
      22,
      ` opacity="${dusk ? 0.3 : 0.8}"`,
    ) +
    disc(640, 130, 24, c.moon, dusk ? '' : ' opacity="0.5"') +
    disc(3190, 440, 210, c.halo, ` opacity="${dusk ? 0.22 : 0.4}"`) +
    disc(3190, 440, 122, c.sun) +
    fill(CITY_FAR.d, c.far) +
    (dusk ? fill(CITY_FAR.windows, c.lit, ' opacity="0.3"') : '') +
    `<rect y="600" width="${SCENE_W}" height="200" fill="${c.far}"/>` +
    stroke(CITY_BRIDGE, c.near, 5) +
    stroke('M4560 650V452M5180 650V452', c.near, 16) +
    fill(CITY_NEAR.d, c.near) +
    fill(CITY_NEAR.windows, c.lit, ` opacity="${dusk ? 0.85 : 0.5}"`) +
    (dusk
      ? CITY_NEAR.tops.concat(CITY_FAR.tops).map(([x, y]) => disc(x, y, 3.5, '#ff6b6b')).join('') +
        disc(4560, 448, 4, '#ff6b6b') +
        disc(5180, 448, 4, '#ff6b6b')
      : '') +
    `<rect y="650" width="${SCENE_W}" height="150" fill="url(#${id}w)"/>` +
    stroke(
      'M300 676h170M620 700h120M1820 672h210M2080 696h150M2300 680h110M3090 674h220M3140 698h140M3040 724h250M4500 680h160M5100 700h190',
      c.glint,
      3,
      ' opacity="0.5"',
    )
  );
};

/* ── Hills ───────────────────────────────────────────────────────────────
   Rolling farmland: four folds of it, trees along the ridges, a house with
   a light on, a windmill, and balloons going over. */

const HILLS_FAR = ground([
  [0, 500], [300, 450], [760, 510], [1250, 455], [1800, 505], [2350, 440], [2900, 500],
  [3450, 452], [4000, 508], [4550, 446], [5100, 500], [5504, 470],
]);

const HILLS_MID = ground([
  [0, 560], [420, 600], [900, 530], [1450, 590], [2000, 528], [2600, 596], [3150, 536],
  [3700, 592], [4250, 530], [4800, 590], [5504, 548],
]);

const HILLS_NEAR = ground([
  [0, 650], [500, 612], [1100, 672], [1700, 618], [2300, 676], [2900, 622], [3500, 672],
  [4100, 616], [4700, 668], [5504, 630],
]);

const HILLS_FRONT = ground([
  [0, 736], [800, 712], [1700, 748], [2700, 716], [3700, 750], [4700, 718], [5504, 740],
]);

/** A round tree: `[x, radius]`, standing on a line. */
function tree(line: Line, x: number, r: number): string {
  const y = line.at(x);
  return `M${x - 3} ${y + 6}v${-n(r * 1.5)}h6v${n(r * 1.5)}zM${x - r} ${y - n(r * 1.7)}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0z`;
}

/** A poplar: a tall narrow crown. */
function poplar(line: Line, x: number, h: number): string {
  const y = line.at(x) + 6;
  const w = n(h * 0.16);
  return `M${x - w} ${y - n(h * 0.5)}a${w} ${n(h * 0.5)} 0 1 0 ${w * 2} 0a${w} ${n(h * 0.5)} 0 1 0 ${-w * 2} 0z`;
}

const HILLS_TREES_MID =
  [[236, 22], [286, 30], [1010, 26], [1060, 18], [2120, 28], [2170, 20], [3260, 24], [4360, 28], [4410, 20], [5210, 24]]
    .map(([x, r]) => tree(HILLS_MID, x as number, r as number))
    .join('') +
  [[1500, 96], [1540, 120], [1582, 88], [3770, 110], [3812, 84], [4900, 100], [4940, 124]]
    .map(([x, h]) => poplar(HILLS_MID, x as number, h as number))
    .join('');

const HILLS_TREES_NEAR = [
  [640, 34], [700, 44], [1760, 40], [1830, 30], [2960, 42], [3030, 32], [4180, 38], [5320, 42], [5390, 30],
]
  .map(([x, r]) => tree(HILLS_NEAR, x as number, r as number))
  .join('');

/** A balloon: the envelope, a lighter gore down the middle, the basket. */
function balloon(cx: number, cy: number, r: number, body: string, gore: string, basket: string): string {
  const envelope = (k: number): string =>
    `M${cx - n(r * k)} ${cy}A${n(r * k)} ${r} 0 1 1 ${cx + n(r * k)} ${cy}Q${cx + n(r * k * 0.86)} ${cy + n(r * 0.86)} ${cx + n(r * k * 0.24)} ${cy + n(r * 1.42)}H${cx - n(r * k * 0.24)}Q${cx - n(r * k * 0.86)} ${cy + n(r * 0.86)} ${cx - n(r * k)} ${cy}z`;
  return (
    fill(envelope(1), body) +
    fill(envelope(0.42), gore) +
    fill(`M${cx - n(r * 0.17)} ${cy + n(r * 1.62)}h${n(r * 0.34)}v${n(r * 0.22)}h${-n(r * 0.34)}z`, basket)
  );
}

const hills: Draw = (tone, id) => {
  const dusk = tone === 'dark';
  const c = dusk
    ? {
        sky: ['#0a1030', '#18245a', '#34478c', '#7a78b6'],
        orb: '#f4efdc',
        halo: '#7a78b6',
        cloud: '#5f6aa8',
        land: ['#2f447a', '#223566', '#17274f', '#0c1630'],
        wall: '#17274f',
        lamp: '#ffd98a',
        balloons: [['#f2a65a', '#ffd9a0'], ['#e8795a', '#ffc08a'], ['#f2c55a', '#fff0b8']],
        basket: '#0c1630',
      }
    : {
        sky: ['#6db8ef', '#a9d9f6', '#dbf0f4', '#f4f8df'],
        orb: '#fffbe8',
        halo: '#ffffff',
        cloud: '#ffffff',
        land: ['#c3e6a8', '#96d188', '#64b46e', '#3f8f58'],
        wall: '#fbf6ea',
        lamp: '#7a5a3a',
        balloons: [['#ff7a59', '#ffe08a'], ['#4f8fe6', '#ffffff'], ['#f5b83d', '#ffffff']],
        basket: '#6b4a2f',
      };
  const [sky0, sky1, sky2, sky3] = c.sky as [string, string, string, string];
  const [far, mid, near, front] = c.land as [string, string, string, string];
  const [b0, b1, b2] = c.balloons as [string[], string[], string[]];
  // The house sits on the middle fold; the windmill on the next one along.
  const hx = 884;
  const hy = HILLS_MID.at(hx) + 4;
  const mx = 2440;
  const my = HILLS_MID.at(mx) + 4;
  return (
    `<defs>${gradient(`${id}s`, [[0, sky0], [0.28, sky1], [0.48, sky2], [0.62, sky3]])}</defs>` +
    backing(`${id}s`) +
    (dusk ? stars(67, 34, 260) : '') +
    stroke(
      bars([
        [180, 240, 250], [260, 268, 160], [1620, 236, 240], [1560, 264, 180], [2560, 300, 190],
        [3020, 246, 230], [4300, 236, 260], [4380, 264, 170], [5160, 290, 180],
      ]),
      c.cloud,
      24,
      ` opacity="${dusk ? 0.3 : 0.9}"`,
    ) +
    disc(3456, 160, 124, c.halo, ` opacity="${dusk ? 0.16 : 0.45}"`) +
    disc(3456, 160, dusk ? 40 : 56, c.orb) +
    balloon(3840, 310, 64, b0[0] as string, b0[1] as string, c.basket) +
    balloon(4760, 300, 46, b1[0] as string, b1[1] as string, c.basket) +
    balloon(640, 196, 38, b2[0] as string, b2[1] as string, c.basket) +
    balloon(2060, 330, 26, b1[0] as string, b1[1] as string, c.basket) +
    fill(HILLS_FAR.d, far) +
    fill(HILLS_TREES_MID, mid) +
    // The windmill: a tapering tower and four sails.
    fill(`M${mx - 13} ${my}L${mx - 7} ${my - 78}h14L${mx + 13} ${my}z`, c.wall) +
    stroke(`M${mx - 44} ${my - 108}L${mx + 44} ${my - 48}M${mx - 30} ${my - 34}L${mx + 30} ${my - 122}`, c.wall, 7) +
    // The house: walls, a roof, and one window.
    fill(`M${hx - 40} ${hy}v-44h80v44z`, c.wall) +
    fill(`M${hx - 50} ${hy - 44}L${hx} ${hy - 80}L${hx + 50} ${hy - 44}z`, dusk ? '#0c1630' : '#c8574a') +
    fill(`M${hx + 10} ${hy - 34}h16v18h-16z`, c.lamp) +
    fill(HILLS_MID.d, mid) +
    fill(HILLS_TREES_NEAR, near) +
    fill(HILLS_NEAR.d, near) +
    fill(HILLS_FRONT.d, front)
  );
};

/* ── The set ─────────────────────────────────────────────────────────────── */

const SCENES: Record<BackdropScene, Draw> = { mountains, desert, coast, city, hills };

const drawn = new Map<string, string>();

/**
 * The inside of an `<svg viewBox="x 0 SLOT_W SCENE_H">` for a scene.
 *
 * Kept once drawn: there are ten of them at most, a few kilobytes each, and
 * the screensaver asks for the same one the backdrop just had.
 */
export function sceneMarkup(scene: BackdropScene, tone: Tone): string {
  const key = `${scene}-${tone}`;
  let markup = drawn.get(key);
  if (markup === undefined) {
    // Gradient ids are per scene and tone: two scenes can be in the document
    // at once (Settings shows all of them), and an id is document-wide.
    markup = (SCENES[scene] ?? SCENES.mountains)(tone, `sc-${key}-`);
    drawn.set(key, markup);
  }
  return markup;
}
