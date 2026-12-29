import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Keeping a panel to a page of Controls.
 *
 * `visiblePages` could already keep a panel to Controls. This is the step
 * inside it: a Navigator beside a Desk Pro that has the Desk Pro's page and
 * no other, so there is no strip of pages to wander along.
 *
 * It is a lock, so what matters is every way round it, and each of those
 * fails without an error anywhere:
 *
 *  - the strip across the top of Controls, and the dock that replaces it on
 *    a panel with no navigation, still offering a page that was taken away;
 *  - the page the panel was left on, remembered from before the choice was
 *    made, coming back after a restart;
 *  - the link in a notification opening a page by name;
 *  - a meeting prompt for a device on somebody else's page.
 *
 * Components are called as the functions they are and their output read as
 * a tree. Nothing is stubbed: the signals, `visibleRoutes`, the place memory
 * and the defaults are the real modules, with no socket behind them.
 */

const bundle = await build({
  stdin: {
    contents: `export { App } from './app.tsx';
      export { Controls } from './screens/Controls.tsx';
      export { ControlDock, Nav, pagesDocked } from './components/Nav.tsx';
      export { MeetingAlerts } from './components/JoinPrompt.tsx';
      export { openDeepLink, resetPlaceMemory, startPlaceMemory } from './state/place.ts';
      export {
        controlPage, controlPageShown, controlsPage, fullScreen, kiosk, navHidden, panelControlPages,
        pinnedToPage, prefs, ready, revealed, route, shownDevicesAfter, socketState, visibleRoutes,
      } from './state/ui.ts';
      export { config } from './config/index.ts';
      export { DEFAULT_PREFS } from '@shared/protocol.ts';`,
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

// A Room Navigator, which is the panel that gets stood beside one device.
const before = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
const WINDOW = { location: { search: '', origin: 'https://panel.test', href: 'https://panel.test/?panel=desk' } };
globalThis.window = WINDOW;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Mozilla/5.0 (Linux; RoomOS; Cisco Room Navigator) AppleWebKit/537.36 Chrome/102.0.0.0 Safari/537.36' },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = before.window;
if (before.navigator) Object.defineProperty(globalThis, 'navigator', before.navigator);
else delete globalThis.navigator;

/* ── A house with three pages of Controls ─────────────────────────────── */

const device = (id, name) => ({
  type: 'device',
  id,
  name,
  span: 0,
  entities: { join: `button.${id}_join`, meetings: `sensor.${id}_meetings` },
});

const PAGES = [
  { id: 'desk-pro', name: 'Desk Pro', icon: 'video', columns: 0, size: 'md', items: [device('desk', 'Desk Pro')] },
  { id: 'lights', name: 'Lights', icon: 'light', columns: 0, size: 'md', items: [] },
  { id: 'board', name: 'Board Room', icon: 'tv', columns: 0, size: 'md', items: [device('board', 'Board')] },
];
const ALL = PAGES.map((page) => page.id);
const EVERY_PAGE = ['home', 'rooms', 'controls', 'apple-tv', 'plex', 'media', 'photos'];

function reset({ shown = null, pages = EVERY_PAGE, settings = true, config = PAGES, look = 'classic', ...rest } = {}) {
  mod.config.value = { ...mod.config.peek(), controls: { ...mod.config.peek().controls, pages: config } };
  mod.kiosk.value = false;
  mod.revealed.value = false;
  mod.controlPage.value = null;
  mod.route.value = 'controls';
  mod.prefs.value = {
    ...mod.DEFAULT_PREFS,
    visiblePages: pages,
    showSettings: settings,
    shownControlPages: shown,
    look,
    ...rest,
  };
}

/* ── Reading a tree ───────────────────────────────────────────────────── */

/** Every node under a vnode, the props a component was handed included. */
function nodes(vnode) {
  if (!vnode || typeof vnode !== 'object') return [];
  if (Array.isArray(vnode)) return vnode.flatMap(nodes);
  return [vnode, ...nodes(vnode.props?.children), ...nodes(vnode.props?.flow)];
}

/** The text a tree would draw, in order. */
function text(vnode) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return '';
  if (typeof vnode !== 'object') return String(vnode);
  if (Array.isArray(vnode)) return vnode.map(text).join('');
  return text(vnode.props?.children);
}

const named = (tree, name) => nodes(tree).filter((node) => node.type?.name === name);
const ids = (pages) => pages.map((page) => page.id);
/** The pages the strip across the top of Controls offers, or null with no strip. */
const strip = (tree) => {
  const tabs = named(tree, 'PageTabs');
  return tabs.length === 0 ? null : ids(tabs[0].props.pages);
};
/** The page Controls is drawing. */
const drawn = (tree) => named(tree, 'Page')[0]?.props.page.id ?? null;
/** The heading of the "nothing here" card, which is a prop rather than text. */
const empty = (tree) => named(tree, 'Empty')[0]?.props.title ?? null;
/** What the keys of a nav say. */
const keys = (tree) => nodes(tree).map((node) => node.props?.ariaLabel).filter(Boolean);

/* ── Which pages a panel has ──────────────────────────────────────────── */

test('a panel nobody set up has every page of Controls, and the strip to choose among them', () => {
  reset();
  assert.deepEqual(ids(mod.panelControlPages.value), ALL);
  assert.deepEqual(mod.controlsPage.value, { label: 'Controls', icon: null });

  const tree = mod.Controls();
  assert.deepEqual(strip(tree), ALL);
  assert.equal(drawn(tree), 'desk-pro', 'opening on the first');
  assert.ok(keys(mod.Nav()).includes('Controls'));
});

test('a panel given one page is that page: no strip, and nothing else to open', () => {
  reset({ shown: ['desk-pro'] });
  assert.deepEqual(ids(mod.panelControlPages.value), ['desk-pro']);
  assert.equal(mod.controlPageShown('lights'), false);

  const tree = mod.Controls();
  assert.equal(strip(tree), null, 'one page is not a choice');
  assert.equal(drawn(tree), 'desk-pro');
});

test('it is the page shown whatever was open before the choice was made', () => {
  // The signal outlives the choice: somebody was on Lights when the panel
  // was given the Desk Pro's page from another browser.
  reset({ shown: ['desk-pro'] });
  mod.controlPage.value = 'lights';
  assert.equal(drawn(mod.Controls()), 'desk-pro');

  reset({ shown: ['board'] });
  mod.controlPage.value = 'desk-pro';
  assert.equal(drawn(mod.Controls()), 'board');
});

test('the navigation calls Controls by the one page it is', () => {
  reset({ shown: ['board'] });
  assert.deepEqual(mod.controlsPage.value, { label: 'Board Room', icon: 'tv' });
  const nav = keys(mod.Nav());
  assert.ok(nav.includes('Board Room'));
  assert.equal(nav.includes('Controls'), false);

  // A config with only one page was never a choice, so nothing is renamed.
  reset({ config: [PAGES[0]] });
  assert.deepEqual(mod.controlsPage.value, { label: 'Controls', icon: null });
});

test('given two of three, the strip is those two', () => {
  reset({ shown: ['desk-pro', 'board'] });
  assert.deepEqual(strip(mod.Controls()), ['desk-pro', 'board']);
  // Still "Controls": there is more than one thing behind it.
  assert.deepEqual(mod.controlsPage.value, { label: 'Controls', icon: null });

  mod.controlPage.value = 'board';
  assert.equal(drawn(mod.Controls()), 'board');
  // The page between them is not somewhere the strip leads, or the signal.
  mod.controlPage.value = 'lights';
  assert.equal(drawn(mod.Controls()), 'desk-pro');
});

test('a page that has left the config is not shown, and the order is the config\'s', () => {
  reset({ shown: ['board', 'gone', 'desk-pro'] });
  assert.deepEqual(ids(mod.panelControlPages.value), ['desk-pro', 'board']);
});

/* ── The panel that is only Controls ──────────────────────────────────── */

test('kept to Controls and to one page of it, the panel has no navigation and no dock', () => {
  for (const look of ['classic', 'ambient']) {
    reset({ shown: ['desk-pro'], pages: ['controls'], settings: false, look });
    assert.deepEqual(mod.visibleRoutes.value, ['controls'], look);
    assert.equal(mod.navHidden.value, true, look);
    // The dock stands in for the strip, and there is no strip to stand in for.
    assert.equal(mod.pagesDocked.value, false, look);
    assert.equal(strip(mod.Controls()), null, look);
  }
});

test('kept to Controls with two pages, the dock lists those two and no third', () => {
  reset({ shown: ['desk-pro', 'board'], pages: ['controls'], settings: false, look: 'ambient' });
  assert.equal(mod.pagesDocked.value, true);
  assert.deepEqual(keys(mod.ControlDock()), ['Desk Pro', 'Board Room']);
  // The dock is the strip, moved: Controls does not draw a second one.
  assert.equal(strip(mod.Controls()), null);
});

test('with every page off there is no Controls page, and the panel is not left with nothing', () => {
  reset({ shown: [] });
  assert.deepEqual(ids(mod.panelControlPages.value), []);
  assert.equal(mod.visibleRoutes.value.includes('controls'), false);
  assert.ok(mod.visibleRoutes.value.includes('home'));

  // Controls was the only page: Settings comes back, as it does whenever a
  // panel would otherwise have nowhere at all to be.
  reset({ shown: [], pages: ['controls'], settings: false });
  assert.deepEqual(mod.visibleRoutes.value, ['settings']);

  // And a list naming only pages the config no longer has is the same.
  reset({ shown: ['gone'] });
  assert.equal(mod.visibleRoutes.value.includes('controls'), false);
});

test('with no page in the config Controls stays, to say what to add', () => {
  reset({ config: [], shown: ['desk-pro'] });
  assert.equal(mod.visibleRoutes.value.includes('controls'), true);
  const tree = mod.Controls();
  assert.equal(empty(tree), 'No control pages configured');
  assert.match(text(tree), /dashboard\.yaml/);
});

test('a screen left up while its last page is taken away says where to choose one', () => {
  reset({ shown: [] });
  const tree = mod.Controls();
  assert.equal(empty(tree), 'No Controls page on this panel');
  // The config is fine; it is this panel's choice that left it with nothing.
  assert.match(text(tree), /Settings → Pages/);
  assert.doesNotMatch(text(tree), /dashboard\.yaml/);
});

/* ── Full screen, without the key ─────────────────────────────────────── */

/** Whether Controls draws the full-screen key. */
const lockKey = (tree) => named(tree, 'FullScreenLock').length > 0;
/** Whether the shell is drawn full screen: the tile takes the screen. */
function shellFullScreen() {
  mod.ready.value = true;
  const shell = nodes(mod.App()).find((node) => node.props?.class === 'shell');
  mod.ready.value = false;
  return shell.props['data-kiosk'] === '';
}

test('a panel that is one page of Controls is full screen from the start, with no key for it', () => {
  reset({ shown: ['desk-pro'], pages: ['controls'], settings: false });
  assert.equal(mod.pinnedToPage.value, true);
  assert.equal(mod.fullScreen.value, true);
  assert.equal(shellFullScreen(), true, 'drawn as the lock draws it');
  assert.equal(lockKey(mod.Controls()), false, 'there is nothing left for the key to hide');
  // Nobody pressed anything: the lock itself is not on, so nothing is held shut.
  assert.equal(mod.kiosk.value, false);

  // A config with one page in all is the same panel, list or no list.
  reset({ config: [PAGES[0]], pages: ['controls'], settings: false });
  assert.equal(mod.pinnedToPage.value, true);
  assert.equal(lockKey(mod.Controls()), false);
});

test('a panel with anywhere else to go keeps the key, and is not full screen until it is pressed', () => {
  const cases = {
    'other pages in the navigation': { shown: ['desk-pro'] },
    'Settings in the navigation': { shown: ['desk-pro'], pages: ['controls'], settings: true },
    'two pages of Controls': { shown: ['desk-pro', 'board'], pages: ['controls'], settings: false },
    'every page of Controls': { pages: ['controls'], settings: false },
  };
  for (const [name, options] of Object.entries(cases)) {
    reset(options);
    assert.equal(mod.pinnedToPage.value, false, name);
    assert.equal(shellFullScreen(), false, name);
    assert.equal(lockKey(mod.Controls()), true, name);

    // And the key still does what it did.
    mod.kiosk.value = true;
    assert.equal(shellFullScreen(), true, name);
    assert.equal(lockKey(mod.Controls()), true, `${name}: the way back out of the lock stays`);
  }
});

test('holding the corner brings the navigation and the key back', () => {
  reset({ shown: ['desk-pro'], pages: ['controls'], settings: false });
  assert.equal(lockKey(mod.Controls()), false);

  // What components/RevealCorner.tsx does after two seconds.
  mod.revealed.value = true;
  assert.deepEqual(mod.visibleRoutes.value, ['controls', 'settings']);
  assert.equal(mod.navHidden.value, false);
  assert.equal(mod.pinnedToPage.value, false);
  assert.equal(shellFullScreen(), false);
  assert.equal(lockKey(mod.Controls()), true);
});

test('a lock pressed before the panel was given its one page does not shut it in', () => {
  // Locked by hand on a panel with several pages...
  reset({ shown: ['desk-pro'], settings: false });
  mod.kiosk.value = true;
  // ...then kept to Controls from a computer. The key is gone, so the lock
  // must be too: under it the corner could bring nothing back.
  mod.prefs.value = { ...mod.prefs.peek(), visiblePages: ['controls'] };
  assert.equal(mod.pinnedToPage.value, true);
  assert.equal(mod.kiosk.value, false, 'the lock was taken off');
  assert.equal(shellFullScreen(), true, 'and the panel is full screen all the same');

  mod.revealed.value = true;
  assert.equal(mod.navHidden.value, false);
  assert.equal(shellFullScreen(), false, 'so the corner really does bring the navigation back');
});

test('a one-page panel on another page is left as it was', () => {
  // Only Photos, say: there never was a key, and nothing is stretched.
  reset({ pages: ['photos'], settings: false });
  mod.route.value = 'photos';
  assert.equal(mod.navHidden.value, true);
  assert.equal(mod.pinnedToPage.value, false);
  assert.equal(shellFullScreen(), false);
});

/* ── The ways round it ────────────────────────────────────────────────── */

/** Signals settle synchronously; a turn of the loop is enough to be sure. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function withPlaceMemory(t, run) {
  const saved = globalThis.window;
  globalThis.window = { ...WINDOW, history: { replaceState() {} } };
  t.after(() => {
    mod.resetPlaceMemory();
    mod.ready.value = false;
    mod.socketState.value = 'connecting';
    globalThis.window = saved;
  });
  mod.startPlaceMemory();
  await run();
}

/** What `hello` does, in the order net/socket.ts does it. */
function hello(overrides) {
  mod.prefs.value = { ...mod.prefs.peek(), ...overrides };
  mod.socketState.value = 'connected';
  mod.ready.value = true;
}

test('a restart does not bring back a page the panel no longer has', async (t) => {
  reset({ shown: ['desk-pro'] });
  mod.route.value = 'home';
  await withPlaceMemory(t, async () => {
    // Left on Lights last week; given the Desk Pro's page since.
    hello({ lastPage: 'controls', lastControlPage: 'lights' });
    await flush();
    assert.equal(mod.route.value, 'controls');
    assert.equal(mod.controlPage.value, null, 'Lights was not restored');
    assert.equal(drawn(mod.Controls()), 'desk-pro');
  });
});

test('a restart still brings back a page the panel does have', async (t) => {
  reset({ shown: ['desk-pro', 'board'] });
  mod.route.value = 'home';
  await withPlaceMemory(t, async () => {
    hello({ lastPage: 'controls', lastControlPage: 'board' });
    await flush();
    assert.equal(mod.controlPage.value, 'board');
    assert.equal(drawn(mod.Controls()), 'board');
  });
});

test('the link in a notification cannot open a page the panel does not have', async (t) => {
  reset({ shown: ['desk-pro', 'board'] });
  mod.route.value = 'home';
  await withPlaceMemory(t, async () => {
    hello({});
    await flush();

    mod.openDeepLink('https://panel.test/?go=controls:lights');
    assert.equal(mod.controlPage.value, null, 'Lights is not this panel\'s');
    assert.equal(drawn(mod.Controls()), 'desk-pro');

    mod.openDeepLink('https://panel.test/?go=controls:board');
    assert.equal(mod.controlPage.value, 'board', 'the Board Room is');
  });
});

test('the meeting prompt over every screen is for the devices on this panel\'s pages', () => {
  const prompts = () => named(mod.MeetingAlerts(), 'JoinPrompt').map((node) => node.props.entities.join);

  reset({ meetingPromptEverywhere: true });
  assert.deepEqual(prompts(), ['button.desk_join', 'button.board_join'], 'every device, with every page');

  reset({ shown: ['desk-pro'], meetingPromptEverywhere: true });
  assert.deepEqual(prompts(), ['button.desk_join'], 'the Board\'s meetings are not the Desk Pro panel\'s business');

  reset({ shown: ['lights'], meetingPromptEverywhere: true });
  assert.deepEqual(prompts(), []);
});

/* ── What Settings stores ─────────────────────────────────────────────── */

test('switching pages off and on stores a list, and "all" as no list', () => {
  // The same arithmetic as the playback devices, on the pages' ids.
  assert.deepEqual(mod.shownDevicesAfter(null, ALL, 'lights'), ['desk-pro', 'board']);
  assert.deepEqual(mod.shownDevicesAfter(['desk-pro', 'board'], ALL, 'board'), ['desk-pro']);
  // Every page back on is "no list", so a page added later arrives switched on.
  assert.equal(mod.shownDevicesAfter(['desk-pro', 'board'], ALL, 'lights'), null);
  // Down to none is an empty list — not "no list", which would be all of them.
  assert.deepEqual(mod.shownDevicesAfter(['desk-pro'], ALL, 'desk-pro'), []);
});
