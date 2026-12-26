import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The idle screen's own keys do not wake the panel.
 *
 * While a film plays in a panel's room, its idle screen has a Pause key and,
 * as an episode ends, the next one (screens/Screensaver.tsx). Every touch on
 * the page goes through one listener whose whole job is to end the idle
 * screen — so without an exception, pressing Pause would pause nothing and
 * show the dashboard instead. The exception is narrow on purpose: only
 * things marked `data-idle-keys`, and only while the idle screen is up.
 *
 * The listener is the real one, registered on a stand-in `window`; what is
 * faked is the element under the finger.
 */

const bundle = await build({
  stdin: {
    contents: `export { startIdleMonitor, stopIdleMonitor } from './state/idle.ts';
      export { lastActivity, screensaverActive, screensaverAsk } from './state/ui.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
});

const saved = globalThis.window;
globalThis.window = undefined;
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
globalThis.window = saved;

/** An element that is, or is not, inside something marked `data-idle-keys`. */
class FakeElement {
  constructor(inKeys) {
    this.inKeys = inKeys;
  }

  closest(selector) {
    assert.equal(selector, '[data-idle-keys]');
    return this.inKeys ? this : null;
  }
}

function withMonitor(run) {
  const handlers = new Map();
  const before = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
  globalThis.window = {
    addEventListener: (type, handler) => handlers.set(type, handler),
    removeEventListener: (type) => handlers.delete(type),
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
  globalThis.Element = FakeElement;
  mod.startIdleMonitor();
  try {
    run((type, target) => handlers.get(type)({ type, target }));
  } finally {
    mod.stopIdleMonitor();
    Object.assign(globalThis, before);
  }
}

test('a press on the idle screen\'s own keys leaves the idle screen up', () => {
  withMonitor((fire) => {
    mod.screensaverActive.value = true;
    for (const type of ['pointerdown', 'pointermove', 'keydown']) fire(type, new FakeElement(true));
    assert.equal(mod.screensaverActive.value, true);
  });
});

test('a touch anywhere else still wakes the panel', () => {
  withMonitor((fire) => {
    mod.screensaverActive.value = true;
    fire('pointerdown', new FakeElement(false));
    assert.equal(mod.screensaverActive.value, false);

    // The window itself, a text node's parent: anything that is not an element.
    mod.screensaverActive.value = true;
    fire('pointerdown', null);
    assert.equal(mod.screensaverActive.value, false);
  });
});

test('awake, a touch on the same keys counts as activity like any other', () => {
  withMonitor((fire) => {
    mod.screensaverActive.value = false;
    mod.lastActivity.value = 0;
    // Not looked for at all unless the idle screen is up.
    fire('pointerdown', { closest: () => assert.fail('the dashboard pays for no lookup') });
    assert.ok(mod.lastActivity.value > 0);
  });
});
