import { effect } from '@preact/signals';
import { idleConfig } from '~/config/index.ts';
import type { IdleConfig } from '@shared/config.ts';
import { ringingTimers } from '~/state/timers.ts';
import {
  dimWanted,
  dimmed,
  lastActivity,
  lastTouch,
  markActivity,
  route,
  screensaverActive,
  seen,
  timersOpen,
} from '~/state/ui.ts';

/**
 * Idle behaviour.
 *
 * This is what makes a permanently mounted panel feel like an appliance
 * rather than a browser someone left open:
 *
 *     interaction ──▶ dashboard
 *          │
 *          └─ after `timeoutSeconds` ──▶ photo screensaver
 *                                          │
 *                           any touch ─────┘ (instant, no animation delay)
 *
 * …except on the Controls screen, which holds it off for
 * `controlsHoldSeconds`. See `holdingOnControls` below.
 *
 * A timer counting down does not hold it off. The idle screen shows the
 * countdown (components/TimerKey.tsx `IdleTimers`), so a panel left with a
 * timer running idles when it always would, and takes the timer popup down
 * as it goes: the popup is drawn over every screen, this one included, and
 * left open it would be the popup that idled, over a photograph. A timer
 * that is ringing is different. That is the panel asking for somebody, and
 * it stays lit, on the popup, until somebody answers.
 *
 * **The panel does not navigate on its own.** It used to return to Home after
 * `returnHomeSeconds`, which meant walking up to a panel you had left on
 * Apple TV and finding Home. A screen someone chose is the screen that should
 * be there when they come back, so the only thing idling now does is start
 * the screensaver -- and dismissing that puts you back exactly where you
 * were, not somewhere the panel decided on.
 *
 * Implementation notes that matter on this device:
 *
 * - **One timer, not per-event work.** Activity handlers do nothing but write
 *   a timestamp; a single 1 Hz timer decides what to do about it. Cisco's
 *   guidance is explicit — "avoid doing much work in event handlers"
 *   (docs/ROOMOS.md §2) — and a wall panel receives a lot of stray touches.
 *
 * - **Capture-phase, passive listeners on `window`.** Capture means we see
 *   the interaction even when a component calls `stopPropagation`. Passive
 *   means we can never delay a scroll.
 *
 * - **Waking is synchronous.** `markActivity()` clears the screensaver flag
 *   immediately on `pointerdown`, so the dashboard is already coming back
 *   before the finger lifts. Waiting for `pointerup` here would feel slow in
 *   exactly the moment the user is judging the device.
 *
 * **Dimming** is the same machinery pointed at a second question. While a
 * film plays in the panel's room and the panel is set to turn itself down
 * for it (`dimWanted`, kept by state/dim.ts), the screen is dimmed
 * `DIM_AFTER_MS` after the last touch, by the same timer, and lit again by
 * the same listener. It is independent of the screensaver: the panel dims
 * over whatever it is showing, and the idle screen arrives underneath when
 * its own time comes.
 */

/**
 * How long after the last touch a panel turns itself down, while its room's
 * television is playing.
 *
 * Long enough to read what was just pressed and press the next thing; short
 * enough that the panel is not what somebody is looking at when the film's
 * first scene is a dark one.
 */
export const DIM_AFTER_MS = 12_000;

let ticker: ReturnType<typeof setInterval> | undefined;
let disposeEffect: (() => void) | undefined;

const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'wheel', 'keydown'] as const;

/**
 * A touch, a key, a wheel: somebody is here.
 *
 * With one exception. The idle screen has a few keys of its own while a film
 * plays (screens/Screensaver.tsx) — pause it, play the next episode — and
 * pressing one is using the idle screen, not leaving it. Anything under
 * `data-idle-keys` is therefore let through without waking the panel. It is
 * only looked for while the screensaver is up, so a touch on the dashboard
 * costs what it always did: a timestamp.
 */
function onActivity(event: Event): void {
  if (wakeFromDim(event)) return;
  if (screensaverActive.peek() && onIdleKey(event.target)) {
    // Not a reason to leave the idle screen, but somebody is at it.
    seen();
    return;
  }
  markActivity();
}

/** True from the touch that lit a dimmed screen until the next one begins. */
let waking = false;

/**
 * A touch on a dimmed screen lights it, and does nothing else.
 *
 * Nothing under the finger is pressed: the veil is what was touched
 * (components/DimVeil.tsx), because a panel too dark to read is not one
 * anybody can aim at, and on a room's panel what is under the finger is as
 * likely as not the Apple TV's touch pad. And the idle screen, if that is
 * what was dimmed, stays: it is lit as it was, with its Pause key where it
 * was, rather than swapped for the dashboard by the act of looking at it.
 *
 * The second half needs the rest of the same touch ignored as well. A finger
 * is a `pointerdown` and then a run of `pointermove`s, and by the first of
 * those the screen is lit and the move would read as a second touch that
 * dismisses the idle screen. So the moves are let go until something begins
 * again: the next press, key or scroll is a new gesture and means what it
 * always did.
 *
 * Returns whether the event has been dealt with.
 */
function wakeFromDim(event: Event): boolean {
  if (dimmed.peek()) {
    waking = true;
    lit();
    return true;
  }
  if (!waking) return false;
  if (event.type === 'pointermove') {
    lit();
    return true;
  }
  waking = false;
  return false;
}

/**
 * Light the screen for somebody who touched it while it was dimmed.
 *
 * With the dashboard under the veil this is ordinary activity: the idle
 * clock starts again, or the screensaver would arrive a moment after the
 * screen came up. With the idle screen under it, it is only light.
 */
function lit(): void {
  if (screensaverActive.peek()) seen();
  else markActivity();
}

function onIdleKey(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element && target.closest('[data-idle-keys]') !== null;
}

export function startIdleMonitor(): void {
  if (ticker !== undefined) return;

  for (const type of ACTIVITY_EVENTS) {
    window.addEventListener(type, onActivity, { passive: true, capture: true });
  }

  // Coming back from RoomOS standby counts as activity: the user just woke
  // the device, so dropping them straight into the screensaver would be
  // perverse.
  document.addEventListener('visibilitychange', onVisibility);

  ticker = setInterval(tick, 1000);

  // Re-evaluate immediately when the config changes, so editing
  // dashboard.yaml takes effect without waiting for the next tick. The same
  // goes for the film stopping: the screen comes back then, not a second on.
  disposeEffect = effect(() => {
    void idleConfig.value;
    void dimWanted.value;
    tick();
  });
}

export function stopIdleMonitor(): void {
  clearInterval(ticker);
  ticker = undefined;
  for (const type of ACTIVITY_EVENTS) {
    window.removeEventListener(type, onActivity, { capture: true });
  }
  document.removeEventListener('visibilitychange', onVisibility);
  disposeEffect?.();
  disposeEffect = undefined;
  waking = false;
}

function onVisibility(): void {
  if (document.visibilityState === 'visible') markActivity();
}

/**
 * Whether the Controls screen is currently holding idle off.
 *
 * The Controls screen is the one screen that is doing its job while nobody
 * touches it. You are in a call; hang up and mute are on screen; the panel
 * deciding that three minutes of quiet means you want photographs is the
 * panel being wrong about what it is for.
 *
 * It expires, because the panel has no way to know when you are finished —
 * RoomOS gives a web page no call state (docs/ROOMOS.md §8) — and a panel
 * parked on a static grid of keys indefinitely is a burn-in risk on a device
 * that runs for months, and one that never shows a photo again.
 */
function holdingOnControls(cfg: IdleConfig, idleMs: number): boolean {
  if (route.value !== 'controls') return false;
  if (cfg.controlsHoldSeconds <= 0) return false;
  return idleMs < cfg.controlsHoldSeconds * 1000;
}

/**
 * Turn the screen down, or back up.
 *
 * Down only by this timer, once the panel has been left alone for
 * `DIM_AFTER_MS`. Up here as well, for the film stopping; the touch that
 * lights it does not wait for a timer (see `seen`).
 */
function decideDim(now: number): void {
  const wanted = dimWanted.value;
  // A ringing timer is the panel asking for somebody. It is not asked dark.
  if (wanted === 'no' || ringingTimers.value.length > 0) {
    if (dimmed.peek()) dimmed.value = false;
    return;
  }
  // `hold` changes nothing either way: see `dimWanted`.
  if (wanted === 'go' && !dimmed.peek() && now - lastTouch.peek() >= DIM_AFTER_MS) dimmed.value = true;
}

function tick(): void {
  const cfg = idleConfig.value;
  const now = Date.now();
  const idleMs = now - lastActivity.value;

  decideDim(now);

  // Once the screensaver is showing there is nothing left to decide; waking
  // is markActivity()'s job, on the first touch.
  if (screensaverActive.value) return;

  const holding = holdingOnControls(cfg, idleMs) || ringingTimers.value.length > 0;

  // Starting the screensaver is the only thing left to decide. The route is
  // deliberately untouched: the panel screensaves from wherever it is and
  // wakes back onto it.
  if (!holding && cfg.timeoutSeconds > 0 && idleMs >= cfg.timeoutSeconds * 1000) {
    // The countdown carries on, on the idle screen: see the note above.
    timersOpen.value = false;
    screensaverActive.value = true;
  }
}
