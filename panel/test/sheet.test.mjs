import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { build } from 'esbuild';

/**
 * Sheets: a card in the middle of the page that fades in and fades out.
 *
 * Fading out is the half with something to get wrong. A sheet closes by its
 * parent no longer rendering it, so by the time there is anything to fade,
 * Preact has removed the node; lib/leave.ts puts that node back for the
 * length of the fade and takes it out afterwards. Every way that can go
 * badly leaves something on a wall panel that nobody can dismiss: a sheet
 * that never goes, or a nav that stays dimmed. So the first half of this
 * file runs leave() against a document small enough to read in one go, and
 * checks each exit.
 *
 * The second half is source assertions, for the things that are true of the
 * stylesheet and the markup rather than of any function: there is no engine
 * here to lay a page out with, and what is worth preventing is the next
 * hand-built sheet quietly missing the ref that all of this hangs on.
 */

const bundle = await build({
  stdin: {
    contents: `export { leave } from './lib/leave.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { leave } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

/* ── A document with exactly the parts leave() touches ──────────────────── */

class CSSAnimation {
  constructor(animationName, { endless = false } = {}) {
    this.animationName = animationName;
    this.endless = endless;
    this.finishedEarly = false;
    this.finished = new Promise((resolve) => (this.end = resolve));
  }

  finish() {
    if (this.endless) throw new Error('InvalidStateError');
    this.finishedEarly = true;
  }
}
globalThis.CSSAnimation = CSSAnimation;

function page({ animations = [], scrollers = [] } = {}) {
  const parent = {
    isConnected: true,
    children: [],
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      child.isConnected = this.isConnected;
    },
  };
  const node = {
    parentNode: null,
    isConnected: false,
    classes: new Set(),
    attributes: {},
    classList: { add: (name) => node.classes.add(name) },
    setAttribute: (name, value) => (node.attributes[name] = value),
    querySelectorAll: (selector) => (selector === '.scroll' ? scrollers : []),
    // Asked for only after the class is on, as a real document would have
    // no leave animation to report before then.
    getAnimations: () => (node.classes.has('is-leaving') ? animations : []),
    remove() {
      const at = parent.children.indexOf(node);
      if (at !== -1) parent.children.splice(at, 1);
      node.parentNode = null;
      node.isConnected = false;
    },
  };
  parent.appendChild(node);
  /** What Preact does a moment after the ref is told the node is going. */
  const unmount = () => node.remove();
  return { parent, node, unmount };
}

/** Let the microtask leave() queued, and anything it awaited, run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a closed sheet is put back where it was, marked as leaving, and goes when the fade ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fade = new CSSAnimation('overlay-out');
  const { parent, node, unmount } = page({ animations: [fade] });

  leave(node);
  unmount();
  assert.equal(node.isConnected, false, 'Preact has taken it out');

  await settle();
  assert.deepEqual(parent.children, [node], 'and it is back, in the same parent');
  assert.ok(node.classes.has('is-leaving'), 'marked, so the stylesheet fades it and nothing in it can be pressed');
  assert.equal(node.attributes['aria-hidden'], 'true', 'and gone already as far as a screen reader is concerned');

  fade.end();
  await settle();
  assert.deepEqual(parent.children, [], 'removed for good once the fade has finished');
});

test('it waits for every leave animation, not the first to finish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scrim = new CSSAnimation('overlay-out');
  const card = new CSSAnimation('sheet-out');
  const { parent, node, unmount } = page({ animations: [scrim, card] });

  leave(node);
  unmount();
  await settle();
  scrim.end();
  await settle();
  assert.deepEqual(parent.children, [node], 'the card is still fading');
  card.end();
  await settle();
  assert.deepEqual(parent.children, []);
});

test('a node that was never removed is left exactly as it was', async () => {
  const { parent, node } = page({ animations: [new CSSAnimation('overlay-out')] });

  leave(node);
  await settle();

  assert.deepEqual(parent.children, [node]);
  assert.equal(node.classes.size, 0, 'no leaving mark on a sheet that is still open');
});

test('a sheet whose page went with it is let go rather than drawn over the next page', async () => {
  const { parent, node, unmount } = page({ animations: [new CSSAnimation('overlay-out')] });

  leave(node);
  unmount();
  parent.isConnected = false;
  await settle();

  assert.deepEqual(parent.children, [], 'not put back');
  assert.equal(node.classes.size, 0);
});

test('entrances do not play again on the way out; a spinner is left spinning', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // A node put back in a document restarts its animations. The scrim's own
  // fade-in running again under the fade-out is a flash of the page.
  const entrance = new CSSAnimation('scrim-in');
  const spinner = new CSSAnimation('spin', { endless: true });
  const fade = new CSSAnimation('overlay-out');
  const { node, unmount } = page({ animations: [entrance, spinner, fade] });

  leave(node);
  unmount();
  await settle();

  assert.equal(entrance.finishedEarly, true, 'taken straight to its last frame');
  assert.equal(fade.finishedEarly, false, 'the fade itself is left to run');
  assert.equal(spinner.finishedEarly, false, 'and one with no end is not an error');
});

test('with no leave animation to wait for, the node goes at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { parent, node, unmount } = page({ animations: [] });

  leave(node);
  unmount();
  await settle();

  assert.deepEqual(parent.children, [], 'nothing to wait for is not a reason to wait');
});

test('a fade that never reports its end does not leave the sheet up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // A tab in the background runs no animations and resolves no `finished`.
  const stuck = new CSSAnimation('overlay-out');
  const { parent, node, unmount } = page({ animations: [stuck] });

  leave(node);
  unmount();
  await settle();
  assert.deepEqual(parent.children, [node]);

  t.mock.timers.tick(1000);
  assert.deepEqual(parent.children, [], 'removed anyway after a second');
});

test('a list keeps its place while it fades', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // A scroller is back at its top the moment it re-enters a document, and a
  // list that jumps while fading is the one thing in the picture that moves.
  const list = { scrollTop: 340 };
  const untouched = { scrollTop: 0 };
  const { node, unmount } = page({ animations: [new CSSAnimation('overlay-out')], scrollers: [list, untouched] });

  leave(node);
  list.scrollTop = 0; // what leaving the document does to it
  unmount();
  await settle();

  assert.equal(list.scrollTop, 340);
  assert.equal(untouched.scrollTop, 0);
});

/* ── The stylesheet and the markup ──────────────────────────────────────── */

const css = Object.fromEntries(
  ['components', 'base', 'mobile'].map((name) => [
    name,
    readFileSync(new URL(`../src/styles/${name}.css`, import.meta.url), 'utf8'),
  ]),
);

/** Innermost `selector { body }` blocks, comments removed. See idle-cost.test.mjs. */
function rules(source) {
  const found = [];
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, selector, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const clean = selector.slice(selector.lastIndexOf('}') + 1).trim().replace(/\s+/g, ' ');
    if (clean) found.push({ selector: clean, body });
  }
  return found;
}

const declared = (body, property) =>
  body.split(';').map((line) => line.trim()).filter((line) => line.startsWith(`${property}:`)).map((line) => line.slice(property.length + 1).trim());

test('the card keeps no transform once it has arrived', () => {
  // A transform on the card makes it the box that every `position: fixed`
  // descendant is laid out against, and a picker opened from inside a sheet
  // is exactly that: it would be drawn inside the card instead of over the
  // page. So the entrance must end where the card's own style already is.
  const card = rules(css.components).find((rule) => rule.selector === '.sheet');
  const [animation] = declared(card.body, 'animation');
  assert.match(animation, /^sheet-in\b/);
  assert.doesNotMatch(animation, /\b(both|forwards)\b/, 'a fill mode would hold the last keyframe on the card for good');

  const frames = css.components.replace(/\/\*[\s\S]*?\*\//g, '').match(/@keyframes sheet-in\s*\{([\s\S]*?\})\s*\}/)[1];
  assert.doesNotMatch(frames, /\bto\b|100%/, 'no end keyframe: the animation ends on the card as styled');
});

test('everything a leaving sheet animates is named as a leave animation', () => {
  // lib/leave.ts waits for the animations whose names end `-out` and
  // finishes every other one on the spot. A leave animation under any other
  // name would be finished before it was seen, and the sheet would vanish.
  const leaving = rules(css.components).filter((rule) => rule.selector.includes('.is-leaving'));
  const names = leaving.flatMap((rule) => declared(rule.body, 'animation')).map((value) => value.split(/\s+/)[0]);

  assert.ok(names.length >= 3, 'the scrim, the card and the nav each fade');
  for (const name of names) assert.match(name, /-out$/);
});

test('nothing on its way out can be pressed', () => {
  // The handlers still attached to it belong to a component that is gone.
  const all = rules(css.components);
  for (const selector of ['.sheet-layer.is-leaving', '.nav-scrim.is-leaving']) {
    const rule = all.find((candidate) => candidate.selector === selector);
    assert.ok(rule, `${selector} has a rule`);
    assert.deepEqual(declared(rule.body, 'pointer-events'), ['none'], selector);
  }
});

test('where the bar changes height, a sheet and the nav scrim are told too', () => {
  // Both are siblings of the shell, not inside it, and meet at the bar. A
  // height the shell knows and they do not is a strip of undimmed page
  // between them, or a card that sits on the bar.
  for (const [name, source] of Object.entries(css)) {
    const heights = (who) =>
      rules(source)
        .filter((rule) => rule.selector.split(',').some((part) => part.trim() === who))
        .flatMap((rule) => declared(rule.body, '--bar-h'))
        .sort();
    assert.deepEqual(heights('.sheet-layer'), heights('.shell'), `${name}.css: .sheet-layer`);
    assert.deepEqual(heights('.nav-scrim'), heights('.shell'), `${name}.css: .nav-scrim`);
  }
});

test('every sheet in the app carries the ref that fades it out and counts it', () => {
  // The shared <Sheet> and the hand-built ones alike. One without it would
  // vanish where the rest fade, and the nav would not dim behind it.
  const sources = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const url = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
      if (entry.isDirectory()) walk(url);
      else if (entry.name.endsWith('.tsx')) sources.push([url.pathname, readFileSync(url, 'utf8')]);
    }
  };
  walk(new URL('../src/', import.meta.url));

  let layers = 0;
  for (const [path, source] of sources) {
    const tags = [...source.matchAll(/<div\s[^>]*sheet-layer[^>]*>/g)].map(([tag]) => tag);
    if (tags.length === 0) continue;
    assert.match(source, /useSheetLayer\(\)/, `${path} draws a sheet without useSheetLayer()`);
    for (const tag of tags) {
      layers += 1;
      assert.match(tag, /\sref=\{/, `${path}: ${tag}`);
    }
  }
  assert.ok(layers >= 8, `found ${layers} sheet layers; the search itself may have stopped matching`);
});
