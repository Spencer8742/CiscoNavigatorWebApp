import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * One order for the input keys on a screen's card.
 *
 * A `display:` card and a `tv:` card each draw their screen's inputs as keys.
 * Each screen lists its own inputs, so two that share a laptop and a desktop
 * could be drawn "Mac Studio | Laptop" and "Laptop | Mac Studio" side by
 * side. A name has one place on every card: the order the names first come
 * up in, reading the pages from the first and each page's cards from the top.
 *
 * What can go wrong without an error anywhere:
 *
 *  - a key ending up with another key's input behind it, which would switch
 *    the screen to the wrong socket;
 *  - the lit key following the position rather than the input;
 *  - a card that draws no keys deciding the order for the ones that do.
 *
 * The cards are called as the functions they are and their output read as a
 * tree. The config and the screens' state are the real signals.
 */

const bundle = await build({
  stdin: {
    contents: `export { DisplayCard, TvCard } from './screens/Controls.tsx';
      export { cardInputs, displays, tvs } from './state/controls.ts';
      export { config } from './config/index.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { __APP_VERSION__: '"test"' },
});

const before = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
globalThis.window = { location: { search: '', origin: 'https://panel.test', href: 'https://panel.test/' } };
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Mozilla/5.0 (Linux; RoomOS; Cisco Room Navigator) AppleWebKit/537.36 Chrome/102.0.0.0 Safari/537.36' },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = before.window;
if (before.navigator) Object.defineProperty(globalThis, 'navigator', before.navigator);
else delete globalThis.navigator;

/* ── An office with a monitor and a television on the same two computers ── */

const DELL_INPUTS = [
  { source: 'HDMI1', name: 'Mac Studio' },
  { source: 'USB-C', name: 'Laptop' },
];
// The other way round, as a config written on another day has them.
const LG_INPUTS = [
  { source: 'HDMI_2', name: 'Laptop' },
  { source: 'HDMI_3', name: 'Mac Studio' },
];

const dellCard = (extra = {}) => ({ type: 'display', id: 'office.dell', display: 'dell', name: 'Dell', span: 3, inputs: true, ...extra });
const lgCard = (extra = {}) => ({ type: 'tv', id: 'office.lg', tv: 'lg', name: 'LG', span: 3, inputs: true, ...extra });
const page = (id, items) => ({ id, name: id, icon: 'tv', columns: 0, size: 'md', items });

function house({ pages, dell = DELL_INPUTS, lg = LG_INPUTS }) {
  const current = mod.config.peek();
  mod.config.value = {
    ...current,
    controls: {
      ...current.controls,
      pages,
      displays: [{ id: 'dell', name: 'Dell', host: '192.0.2.10', displayId: 0, inputs: dell, enabled: true, volume: false, mute: false }],
      tvs: [{ id: 'lg', name: 'LG', host: '192.0.2.11', inputs: lg }],
    },
  };
  mod.displays.value = [{ id: 'dell', reachable: true, power: true, volume: null, muted: null, input: 'USB-C' }];
  mod.tvs.value = [{ id: 'lg', input: 'HDMI_2', confirmed: true, power: true }];
}

/* ── Reading a card ───────────────────────────────────────────────────── */

function nodes(vnode) {
  if (!vnode || typeof vnode !== 'object') return [];
  if (Array.isArray(vnode)) return vnode.flatMap(nodes);
  return [vnode, ...nodes(vnode.props?.children)];
}

/** The keys a card draws: what each says, what it presses and whether it is lit. */
function keysOf(card) {
  const group = nodes(card).find((node) => node.type?.name === 'InputKeys');
  if (!group) return null;
  const { inputs, current, actionId } = group.props;
  return inputs.map((input) => ({
    says: input.name ?? input.source,
    presses: actionId(input.source),
    lit: input.source === current,
  }));
}
const says = (card) => keysOf(card)?.map((key) => key.says) ?? null;

const dell = (item = dellCard()) => mod.DisplayCard({ item, span: 3, large: false });
const lg = (item = lgCard()) => mod.TvCard({ item, span: 3 });

/* ── The same place on every card ─────────────────────────────────────── */

test('two screens that list the same inputs the other way round draw them the same way round', () => {
  house({ pages: [page('office', [dellCard(), lgCard()])] });

  assert.deepEqual(says(dell()), ['Mac Studio', 'Laptop']);
  assert.deepEqual(says(lg()), ['Mac Studio', 'Laptop'], 'the television follows the card before it');
});

test('a key keeps its own input behind it, and the lit one is the input the screen is on', () => {
  house({ pages: [page('office', [dellCard(), lgCard()])] });

  // The television's two keys changed places. Each still presses its own
  // socket, and the lit one is still the one the set says it is on.
  assert.deepEqual(keysOf(lg()), [
    { says: 'Mac Studio', presses: '@tv:lg:input:HDMI_3', lit: false },
    { says: 'Laptop', presses: '@tv:lg:input:HDMI_2', lit: true },
  ]);
  assert.deepEqual(keysOf(dell()), [
    { says: 'Mac Studio', presses: '@display:dell:input:HDMI1', lit: false },
    { says: 'Laptop', presses: '@display:dell:input:USB-C', lit: true },
  ]);
});

test('the first card decides: with the television first, both read the way it does', () => {
  house({ pages: [page('office', [lgCard(), dellCard()])] });

  assert.deepEqual(says(lg()), ['Laptop', 'Mac Studio']);
  assert.deepEqual(says(dell()), ['Laptop', 'Mac Studio']);
});

test('the order is one for the whole house, not one a page', () => {
  // The monitor is on the first page, the television alone on the second:
  // a name is where it was on the page before.
  house({ pages: [page('desk', [dellCard()]), page('wall', [lgCard()])] });

  assert.deepEqual(says(lg()), ['Mac Studio', 'Laptop']);
});

test("a later screen's own inputs follow the ones it shares", () => {
  house({
    pages: [page('office', [dellCard(), lgCard()])],
    lg: [{ source: 'HDMI_1', name: 'Apple TV' }, ...LG_INPUTS],
  });

  assert.deepEqual(says(dell()), ['Mac Studio', 'Laptop']);
  assert.deepEqual(says(lg()), ['Mac Studio', 'Laptop', 'Apple TV']);
});

test('a name is the same name however it was typed', () => {
  house({
    pages: [page('office', [dellCard(), lgCard()])],
    lg: [
      { source: 'HDMI_2', name: 'laptop' },
      { source: 'HDMI_3', name: ' Mac  Studio ' },
    ],
  });

  // Placed by the name, drawn as written.
  assert.deepEqual(says(lg()), [' Mac  Studio ', 'laptop']);
});

test('inputs with no name are placed by what they are called on the card', () => {
  house({
    pages: [page('office', [dellCard(), lgCard()])],
    dell: [{ source: 'HDMI1' }, { source: 'HDMI2' }],
    lg: [{ source: 'HDMI2' }, { source: 'HDMI1' }, { source: 'HDMI_3', name: 'Console' }],
  });

  assert.deepEqual(says(lg()), ['HDMI1', 'HDMI2', 'Console']);
});

test('a card that draws no keys has no say in the order', () => {
  // `inputs: false` on the monitor's card: the television is the first card
  // with keys, so it is the one that decides.
  house({ pages: [page('office', [dellCard({ inputs: false }), lgCard()])] });
  assert.equal(says(dell(dellCard({ inputs: false }))), null);
  assert.deepEqual(says(lg()), ['Laptop', 'Mac Studio']);

  // A monitor with one input shows no keys either.
  house({ pages: [page('office', [dellCard(), lgCard()])], dell: [{ source: 'HDMI1', name: 'Mac Studio' }] });
  assert.equal(says(dell()), null);
  assert.deepEqual(says(lg()), ['Laptop', 'Mac Studio']);
});

test('screens that share no names are each left as listed', () => {
  house({
    pages: [page('office', [dellCard(), lgCard()])],
    lg: [
      { source: 'HDMI_2', name: 'Console' },
      { source: 'HDMI_1', name: 'Apple TV' },
    ],
  });

  assert.deepEqual(says(dell()), ['Mac Studio', 'Laptop']);
  assert.deepEqual(says(lg()), ['Console', 'Apple TV']);
});

test("the screen's own list is left as it was written", () => {
  house({ pages: [page('office', [dellCard(), lgCard()])] });
  const listed = mod.config.peek().controls.tvs[0].inputs;

  const drawn = mod.cardInputs(listed);
  assert.deepEqual(drawn.map((input) => input.name), ['Mac Studio', 'Laptop']);
  assert.notEqual(drawn, listed);
  // What a `next` key steps through, in the backend, is this list.
  assert.deepEqual(listed.map((input) => input.name), ['Laptop', 'Mac Studio']);
});
