import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export * from './lib/scenes.ts'; export { BACKDROP_SCENES } from '@shared/protocol.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
});
const { BACKDROP_SCENES, CLOCK, SCENE_H, SCENE_LABELS, SCENE_W, SLOT_W, sceneMarkup, slotX } =
  await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  );

const TONES = ['dark', 'light'];
const SLOTS = ['1', '2', '3', '4'];

test('every scene the protocol names is drawn, by day and at dusk', () => {
  assert.deepEqual(Object.keys(SCENE_LABELS).sort(), [...BACKDROP_SCENES].sort());
  for (const scene of BACKDROP_SCENES) {
    const [dusk, day] = TONES.map((tone) => sceneMarkup(scene, tone));
    assert.ok(dusk.length > 500 && day.length > 500, `${scene} has a picture in both tones`);
    assert.notEqual(dusk, day, `${scene} by day is not ${scene} at dusk`);
  }
});

test('the markup is a drawing and nothing else', () => {
  // It goes into the page as markup, so what it may contain is pinned: the
  // handful of shapes the kit draws, and no number that failed to compute.
  for (const scene of BACKDROP_SCENES) {
    for (const tone of TONES) {
      const markup = sceneMarkup(scene, tone);
      const tags = new Set([...markup.matchAll(/<([a-zA-Z]+)/g)].map((m) => m[1]));
      for (const tag of tags) {
        assert.ok(
          ['defs', 'linearGradient', 'stop', 'rect', 'circle', 'path', 'g'].includes(tag),
          `${scene}/${tone} draws a <${tag}>`,
        );
      }
      assert.doesNotMatch(markup, /NaN|undefined|Infinity/, `${scene}/${tone} has a number that is not one`);
      assert.doesNotMatch(markup, /\son[a-z]+=|href|url\((?!#)/i, `${scene}/${tone} reaches outside itself`);
    }
  }
});

test('gradients are named per scene and tone, so two can share a page', () => {
  // Settings shows all five at once, over the backdrop: an id is
  // document-wide, and a second scene reusing the first one's would be
  // painted with the first one's sky.
  const seen = new Map();
  for (const scene of BACKDROP_SCENES) {
    for (const tone of TONES) {
      const markup = sceneMarkup(scene, tone);
      const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      assert.ok(ids.length > 0, `${scene}/${tone} has a sky`);
      for (const id of ids) {
        assert.equal(seen.get(id), undefined, `${id} is used by ${seen.get(id)} and ${scene}/${tone}`);
        seen.set(id, `${scene}/${tone}`);
      }
      // And everything a scene points at is its own.
      for (const [, ref] of markup.matchAll(/url\(#([^)]+)\)/g)) {
        assert.ok(ids.includes(ref), `${scene}/${tone} points at ${ref}, which it does not define`);
      }
    }
  }
});

test('the same scene is the same picture every time', () => {
  // The stars and the city are generated. Four panels and every reload have
  // to agree on them or the row stops being one view.
  assert.equal(sceneMarkup('city', 'dark'), sceneMarkup('city', 'dark'));
  assert.match(sceneMarkup('mountains', 'dark'), /<circle cx="\d+" cy="\d+" r="1\.\d" fill="#ffffff"/);
});

test('four positions are four windows side by side, with the gaps left out', () => {
  const xs = SLOTS.map(slotX);
  assert.equal(xs[0], 0);
  for (let i = 1; i < xs.length; i += 1) {
    assert.ok(xs[i] - xs[i - 1] > SLOT_W, 'a gap is skipped between two windows, not shown');
    assert.equal(xs[i] - xs[i - 1], xs[1] - xs[0], 'and it is the same gap each time');
  }
  assert.equal(xs[3] + SLOT_W, SCENE_W, 'the last window ends where the scene does');
  assert.equal(slotX('solo'), slotX('3'), 'a panel on its own gets the window with the sun in it');
});

/**
 * The parts of the sky a clock may be standing in: the top corners of each
 * window, `CLOCK.side` in from either edge and `CLOCK.depth` down.
 */
function inAClockCorner(left, right, top) {
  if (top >= CLOCK.depth) return false;
  return SLOTS.some((slot) => {
    const x = slotX(slot);
    const visible = right > x && left < x + SLOT_W;
    return visible && (left < x + CLOCK.side || right > x + SLOT_W - CLOCK.side);
  });
}

test('nothing brighter than a star sits where the screensaver puts its clock', () => {
  for (const scene of BACKDROP_SCENES) {
    for (const tone of TONES) {
      const markup = sceneMarkup(scene, tone);
      // Suns, moons and their glow. Stars and beacons are specks; type over
      // them is fine.
      for (const [, cx, cy, r] of markup.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)) {
        if (Number(r) < 6) continue;
        assert.ok(
          !inAClockCorner(Number(cx) - Number(r), Number(cx) + Number(r), Number(cy) - Number(r)),
          `${scene}/${tone}: the disc at ${cx},${cy} is under the clock`,
        );
      }
      // Clouds: the bars of the one thick stroke.
      for (const [, d, width] of markup.matchAll(/<path d="((?:M\d+ \d+h\d+)+)" fill="none" stroke="[^"]+" stroke-width="(\d+)"/g)) {
        if (Number(width) < 16) continue;
        for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)/g)) {
          const half = Number(width) / 2;
          assert.ok(
            !inAClockCorner(Number(x) - half, Number(x) + Number(w) + half, Number(y) - half),
            `${scene}/${tone}: the cloud at ${x},${y} is under the clock`,
          );
        }
      }
    }
  }
});

test('a scene fills its frame', () => {
  for (const scene of BACKDROP_SCENES) {
    for (const tone of TONES) {
      assert.match(
        sceneMarkup(scene, tone),
        new RegExp(`<rect width="${SCENE_W}" height="${SCENE_H}" fill="url\\(#`),
        `${scene}/${tone} has a sky from edge to edge`,
      );
    }
  }
});
