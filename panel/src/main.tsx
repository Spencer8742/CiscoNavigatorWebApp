import { render } from 'preact';
import { effect } from '@preact/signals';
import { setNativeWakePaused } from '~/assist/native.ts';
import { App } from '~/app.tsx';
import { SetupBar } from '~/components/SetupBar.tsx';
import { initAuth, isSetup } from '~/net/auth.ts';
import { connect, plex, probe } from '~/net/socket.ts';
import { refreshPush, startPush } from '~/net/push.ts';
import { deviceInfo } from '~/lib/device.ts';
import { installKineticScroll, prefersNativeTouchScroll } from '~/lib/kinetic.ts';
import { resyncClock, startClock } from '~/state/clock.ts';
import { startWatchDim } from '~/state/dim.ts';
import { startIdleMonitor } from '~/state/idle.ts';
import { startPlaceMemory } from '~/state/place.ts';
import { startPlexAutoSkip, startPlexPauseHold } from '~/state/plex.ts';
import { startTheme } from '~/state/theme.ts';
import { startTimers } from '~/state/timers.ts';
import { assistWakePaused, openAssistAndListen, prefs } from '~/state/ui.ts';

import '~/styles/tokens.css';
import '~/styles/base.css';
import '~/styles/components.css';
import '~/styles/screens.css';
import '~/styles/timers.css';
import '~/styles/layout.css';
import '~/styles/room.css';
import '~/styles/ambient.css';
// Last, so its phone-sized overrides win at equal specificity.
import '~/styles/mobile.css';

/**
 * Entry point.
 *
 * Boot order is deliberate: auth before the socket (the socket needs the
 * token), render before connect (so the first frame paints while the
 * WebSocket handshake is still in flight rather than after it).
 */

initAuth();
startTimers();
// Before the first render, so the first frame is already the right colour.
startTheme();

const root = document.getElementById('app');
if (root) {
  // Replaces the inline boot spinner from index.html.
  render(<App />, root);
}

/*
 * Setting a panel up from this browser (`&setup=1`): a strip across the top
 * says whose settings these are and holds Save. It is a root of its own,
 * beside the app rather than in it, so that the app below is laid out as
 * the panel lays it out — and so the layout editor's frame, which sizes
 * `#app`, frames the panel and not the panel plus a toolbar.
 */
if (root && isSetup()) {
  const bar = document.createElement('div');
  bar.id = 'setup-bar';
  document.body.insertBefore(bar, root);
  document.documentElement.dataset['setup'] = '';
  render(<SetupBar />, bar);
}

startClock();
startIdleMonitor();
// Every list in the app glides after a swipe; the Navigator's own touch
// scrolling stops dead on release. See lib/kinetic.ts.
//
// A phone or tablet browser scrolls better on its own than any emulation
// does, so there the finger goes back to the browser: `data-scroll` relaxes
// the scrollers' `touch-action` (base.css) and the module ignores touches.
const nativeTouchScroll = prefersNativeTouchScroll(deviceInfo().isRoomOS);
if (nativeTouchScroll) document.documentElement.dataset['scroll'] = 'native';
installKineticScroll({ touch: !nativeTouchScroll });
// Before connect(), so the effect is watching when the first `hello` lands
// and the panel restores where it was in the same tick rather than after a
// visible frame on Home.
startPlaceMemory();
// Quietly: a skip that did not land is an intro that plays, which needs no
// toast on a panel nobody is looking at.
// Not from a browser setting the panel up: the panel in the room does this
// itself, and a second skip from a computer elsewhere is a jump nobody asked for.
if (!isSetup()) {
  startPlexAutoSkip((target, seconds) => {
    plex({ kind: 'control', target, op: 'seek', value: seconds }).catch(() => undefined);
  });
}
// A film paused in this panel's room keeps the idle screen for a few minutes.
startPlexPauseHold();
// And one playing there turns the screen down, on a panel set to.
startWatchDim();
connect();
// After connect(): registering the worker is the least urgent thing at boot.
startPush();

function startAssistFromNativeWake(): void {
  const now = performance.now();
  if (now - lastNativeWake < 1000) return;
  lastNativeWake = now;
  openAssistAndListen();
}

let lastNativeWake = -Infinity;
// The Android wrapper listens for the wake word itself; turning the
// microphone off in Settings holds it paused for as long as it stays off.
effect(() => setNativeWakePaused(assistWakePaused.value || !prefs.value.alwaysListening || isSetup()));

declare global {
  interface Window {
    CiscoNavigatorNative?: boolean;
    CiscoNavigatorNativeWake?: () => void;
  }
}

window.CiscoNavigatorNativeWake = startAssistFromNativeWake;
window.addEventListener('navigator-native-wake', startAssistFromNativeWake);

/**
 * Wake handling.
 *
 * RoomOS puts the device into standby and brings it back. On resume, timers
 * armed before the sleep may be stale and the socket may be half-open without
 * TCP having noticed. Re-syncing the clock here means the time is correct in
 * the first frame after wake rather than up to a minute later.
 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    resyncClock();
    // A socket that went to sleep with the device may not have woken with it.
    probe();
    // Notification permission can be changed in the system settings while
    // the app is in the background, and the switch should say so on return.
    void refreshPush();
  }
});

/**
 * Global safety nets.
 *
 * These do not recover anything by themselves — that is the ErrorBoundary's
 * job — but on a kiosk device the remote DevTools console is the only place
 * anyone will ever see an error, so nothing may be swallowed silently.
 */
window.addEventListener('error', (e) => {
  console.error('[panel] uncaught', e.error ?? e.message);
});

window.addEventListener('unhandledrejection', (e) => {
  console.error('[panel] unhandled rejection', e.reason);
});

/**
 * Suppress pinch-zoom and double-tap zoom.
 *
 * Cisco warns specifically against a blanket preventDefault on `document`
 * because it breaks form elements (docs/ROOMOS.md §6). So this is narrow: it
 * cancels only MULTI-TOUCH gesture starts, and only outside form controls.
 * Single-finger interaction, scrolling and text fields are untouched.
 */
document.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length < 2) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
  },
  { passive: false },
);
