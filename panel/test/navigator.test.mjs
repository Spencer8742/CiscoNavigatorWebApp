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
 * The panel has no voice assistant. It had one: a microphone key in the
 * navigation, a sheet, and a listener for the wake word, on every device but
 * a Room Navigator, which has no microphone to give it. It was taken out
 * whole, and what is checked here is that it stays out on each kind of
 * device it used to appear on: nothing draws it, and nothing asks the
 * browser for a microphone.
 */
for (const [device, userAgent, search] of [
  ['a Room Navigator', navigatorUa, ''],
  ['an Echo Show in the Android wrapper', echoUa + ' CiscoNavigatorAndroid/2.2', '?panel=echo-show&nativeWake=1'],
  ['a desktop browser', 'Mozilla/5.0 Chrome/125.0.0.0', ''],
]) {
  test(`${device} has no microphone key, no voice sheet and never asks for the microphone`, async (t) => {
    const app = await setup(t, userAgent, search);
    app.ready.value = true;
    const labels = nodes(app.Nav()).map((node) => node.props?.ariaLabel).filter(Boolean);
    assert.equal(labels.some((label) => /assist|microphone|voice/i.test(label)), false, labels.join(', '));
    for (const route of ['home', 'media', 'controls']) {
      app.route.value = route;
      assert.equal(contains(app.App(), 'AssistSheet'), false);
      assert.equal(contains(app.App(), 'AssistWakeListener'), false);
    }
    app.screensaverActive.value = true;
    assert.equal(contains(app.App(), 'AssistSheet'), false);
    // The timer sheet is the panel's own, and is still there.
    assert.equal(contains(app.App(), 'TimerSheet'), true);
    assert.equal(app.captures(), 0);
  });
}

test('Navigator user agent variants are recognized without disabling other RoomOS devices', async (t) => {
  for (const [ua, expected] of [
    ['Mozilla/5.0 (Linux; RoomOS; Navigator)', true],
    ['Mozilla/5.0 (Linux; Cisco Webex Room Navigator)', true],
    ['Mozilla/5.0 (Linux; RoomOS; Cisco Desk Pro)', false],
    ['Mozilla/5.0 (Linux; RoomOS; Cisco Room Bar)', false],
    [echoUa + ' CiscoNavigatorAndroid/2.2', false],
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
