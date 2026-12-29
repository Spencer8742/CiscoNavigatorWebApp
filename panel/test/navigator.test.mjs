import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export { App } from './app.tsx';
      export { Nav } from './components/Nav.tsx';
      export { deviceInfo } from './lib/device.ts';
      export { ready, screensaverActive, route } from './state/ui.ts';`,
    resolveDir: new URL('../src', import.meta.url).pathname,
  },
  tsconfig: new URL('../tsconfig.json', import.meta.url).pathname,
  bundle: true, write: false, format: 'esm', platform: 'browser',
  define: { __APP_VERSION__: '"test"' },
});
let moduleId = 0;
const navigatorUa = 'Mozilla/5.0 (Linux; RoomOS; Cisco Room Navigator) AppleWebKit/537.36 QtWebEngine/6.2 Chrome/102.0.0.0 Safari/537.36';
const echoUa = 'Mozilla/5.0 (Linux; Android 11; Echo Show 5; wv) AppleWebKit/537.36 Chrome/102.0.0.0 Mobile Safari/537.36';

async function setup(t, userAgent = navigatorUa, search = '') {
  const oldWindow = globalThis.window;
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.window = { location: { search }, AudioContext: class {} };
  let captures = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    userAgent, mediaDevices: { getUserMedia: async () => { captures += 1; throw new Error('Unexpected capture'); } },
  } });
  t.after(() => {
    globalThis.window = oldWindow;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
    else delete globalThis.navigator;
  });
  const app = await import('data:text/javascript;base64,'
    + Buffer.from(bundle.outputFiles[0].text).toString('base64') + `#${++moduleId}`);
  return { ...app, captures: () => captures };
}

function nodes(vnode) {
  if (!vnode || typeof vnode !== 'object') return [];
  if (Array.isArray(vnode)) return vnode.flatMap(nodes);
  return [vnode, ...nodes(vnode.props?.children)];
}
const contains = (tree, name) => nodes(tree).some((node) => node.type?.name === name);

/*
 * Voice is gone from every device, not switched off on some. The panel used
 * to carry a microphone key, an Assist popup and a wake listener everywhere
 * but a Room Navigator; an Echo Show and a desktop browser are the two that
 * had them, so they are the two worth asking. The Echo is asked with the
 * address its old Android app used, which a device may still have saved.
 */
test('no device has a microphone key, an Assist popup or a wake listener', async (t) => {
  for (const [name, ua, search] of [
    ['a Room Navigator', navigatorUa, ''],
    ['an Echo Show', echoUa, '?panel=echo-show&nativeWake=1'],
    ['a desktop browser', 'Mozilla/5.0 Chrome/125.0.0.0', ''],
  ]) {
    await t.test(name, async (child) => {
      const app = await setup(child, ua, search);
      app.ready.value = true;
      const keys = nodes(app.Nav()).map((node) => node.props?.ariaLabel).filter(Boolean);
      assert.equal(keys.some((label) => /assist|microphone/i.test(label)), false, `nav keys: ${keys.join(', ')}`);
      for (const route of ['home', 'media', 'controls']) {
        app.route.value = route;
        assert.equal(contains(app.App(), 'AssistSheet'), false);
        assert.equal(contains(app.App(), 'AssistWakeListener'), false);
        assert.equal(contains(app.App(), 'TimerSheet'), true, 'the timer popup is still on every page');
      }
      app.screensaverActive.value = true;
      assert.equal(contains(app.App(), 'TimerSheet'), true, 'and over the screensaver');
      assert.equal(app.captures(), 0, 'nothing asked for the microphone');
      assert.equal(globalThis.window.CiscoNavigatorNativeWake, undefined, 'no hook for a native wake word');
    });
  }
});

test('Navigator user agent variants are recognized without disabling other RoomOS devices', async (t) => {
  for (const [ua, expected] of [
    ['Mozilla/5.0 (Linux; RoomOS; Navigator)', true],
    ['Mozilla/5.0 (Linux; Cisco Webex Room Navigator)', true],
    ['Mozilla/5.0 (Linux; RoomOS; Cisco Desk Pro)', false],
    ['Mozilla/5.0 (Linux; RoomOS; Cisco Room Bar)', false],
    [echoUa, false],
  ]) {
    await t.test(ua, async (child) => {
      const app = await setup(child, ua);
      assert.equal(app.deviceInfo().isRoomNavigator, expected);
    });
  }
});

test('screensaver unmounts the covered page and waking restores the selected route', async (t) => {
  const app = await setup(t);
  app.ready.value = true;
  app.route.value = 'media';
  assert.equal(contains(app.App(), 'Screen'), true);
  app.screensaverActive.value = true;
  assert.equal(contains(app.App(), 'Screen'), false);
  assert.equal(contains(app.App(), 'Screensaver'), true);
  app.screensaverActive.value = false;
  assert.equal(app.route.value, 'media');
  assert.equal(contains(app.App(), 'Screen'), true);
  assert.equal(contains(app.App(), 'Screensaver'), false);
});
