import { signal, computed, effect } from '@preact/signals';
import {
  DEFAULT_PREFS,
  PANEL_PAGES,
  type AssistResult,
  type BackendHealth,
  type LinkState,
  type PanelPage,
  type PanelPrefs,
} from '@shared/protocol.ts';
import type { ConnectionProblem } from '~/net/diagnose.ts';
import { deviceInfo } from '~/lib/device.ts';
import { appleTvs, iinaPlayers, selectedAppleTv } from '~/state/controls.ts';

/**
 * UI-level state: which screen is showing, how healthy the link is, whether
 * we are idle.
 *
 * All of it is signals. Nothing here triggers a component re-render — writing
 * `route.value` updates exactly the subscribers that read it.
 */

/**
 * Is the viewport too narrow for a left rail?
 *
 * 34rem matches the breakpoint in base.css, and the two must agree: the CSS
 * moves the nav to the bottom row of the shell grid, and this decides that
 * the nav should be DRAWN as a bottom bar.
 *
 * It is a signal rather than a media query alone because the difference is
 * not cosmetic. The rail and the bar size their items by opposite axes, and
 * restyling one into the other from CSS produced seven items 375px wide laid
 * out in a row inside a 390px screen -- every destination but the first off
 * the right edge. The component already models both layouts as first-class;
 * this picks the one that fits instead of describing a third.
 */
export const narrow = signal(false);

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const mq = window.matchMedia('(max-width: 34rem)');
  narrow.value = mq.matches;
  // addEventListener on a MediaQueryList is Chrome 39+, so it is safe on the
  // RoomOS floor of 102 -- no addListener fallback needed.
  mq.addEventListener('change', (e) => {
    narrow.value = e.matches;
  });
}

export type Route = PanelPage | 'settings';

export const ROUTES: readonly Route[] = [...PANEL_PAGES, 'settings'];

/* ── Navigation ──────────────────────────────────────────────────────────
   No History API and no hash routing. RoomOS runs this in a kiosk web view
   with no back button and no address bar, and `window.open` replaces the page
   (docs/ROOMOS.md §1) — so a URL-driven router would buy nothing and could
   only cause a navigation we cannot recover from. A signal IS the router. */

export const route = signal<Route>('home');

/** Room drill-down. null = the room list. */
export const activeRoom = signal<string | null>(null);

/** Entity whose detail sheet is open. null = closed. */
export const openEntity = signal<string | null>(null);

/**
 * Which macro page the Controls screen is showing. null = the first one.
 *
 * A signal rather than screen-local state so the page survives the screen
 * being unmounted — which happens on every trip to Home and back, because
 * only the active screen is mounted (see app.tsx). Coming back to the
 * Controls screen on a different page than you left it is exactly the kind of
 * small wrongness that makes a panel feel like a web page.
 */
export const controlPage = signal<string | null>(null);

/**
 * The `sources:` CONTROL ITEM whose input picker is open. null = closed.
 *
 * The item id, not the entity id: the panel names controls, and the backend
 * resolves what they point at. Separate from `openEntity` because that opens
 * the full entity sheet, which for a TV is transport and volume — the whole
 * point of this key is that it goes straight to the input list.
 */
export const openSources = signal<string | null>(null);

/**
 * The `select` entity whose option picker is open, from a device tile.
 * null = closed.
 *
 * Holds the ENTITY id rather than a control item id, unlike `openSources`:
 * a device tile's share source is one slot of a tile, not a control of its
 * own, and there is nothing else to name it by. It is allow-listed the same
 * way — the tile's entities all go into allReferencedEntities().
 */
export const openDeviceSource = signal<string | null>(null);

/**
 * The alerts entity whose detail sheet is open, or null.
 *
 * The tile's footer shows a count; this is how the count becomes readable.
 * Holds the entity id rather than a boolean so a page with two device tiles
 * opens the right one.
 */
export const openDeviceAlerts = signal<string | null>(null);

/** Whether the Home Assistant Assist sheet is open. */
export const assistOpen = signal(false);
export const timersOpen = signal(false);

export function openTimerPopup(): void {
  assistOpen.value = false;
  openEntity.value = null;
  openSources.value = null;
  openDeviceSource.value = null;
  openDeviceAlerts.value = null;
  timersOpen.value = true;
  markActivity();
}

/** Incremented by any UI affordance that should open Assist and record now. */
export const assistListenRequests = signal(0);

/** Result supplied by the wake listener, which lives outside the Assist sheet. */
export const assistWakeResult = signal<{ seq: number; result: AssistResult } | null>(null);

/** Pauses wake listening during manual capture, request handling, and playback. */
export const assistWakePaused = signal(false);

export function openAssistAndListen(): void {
  // Covers the Assist button and the Android wrapper's own wake word alike:
  // with the microphone turned off in Settings, neither may start a capture.
  if (deviceInfo().isRoomNavigator || !prefs.value.alwaysListening) return;
  timersOpen.value = false;
  assistWakePaused.value = true;
  assistOpen.value = true;
  assistListenRequests.value += 1;
  markActivity();
}

/**
 * Kiosk lock: the nav bar is hidden and the panel stays on the page it is on.
 *
 * For the one thing a Navigator on a desk is usually doing — being a call
 * controller — where the five other destinations are a way to end up
 * somewhere you did not mean to be, and where a guest should not be able to
 * wander into Settings.
 *
 * Deliberately NOT persisted. It survives navigation but not a reload, so a
 * panel that is somehow stuck in it is one refresh away from normal. On a
 * device with no address bar and no way to force-quit, an unlock that only
 * exists as a button in the UI is one bad render away from a brick.
 */
export const kiosk = signal(false);

/**
 * The meeting whose join prompt has been waved away, by `start_time|title`.
 *
 * One at a time is enough: the prompt only ever offers the next meeting, so
 * dismissing one and being shown the one after it is the wanted behaviour.
 * Not persisted — a dismissal should not outlive the meeting it was about,
 * and tomorrow's 9am is a different meeting with the same name.
 */
export const dismissedJoin = signal<string | null>(null);

export function navigate(to: Route): void {
  // Belt and braces: the nav is hidden under the kiosk lock, but nothing else
  // should be able to move the panel off the page it is locked to either.
  if (kiosk.value) return;
  if (!isRouteVisible(to)) return;
  if (route.value === to) return;
  // Leaving Rooms always resets the drill-down, so coming back lands on the
  // list rather than a room the user has forgotten they were in.
  if (to !== 'rooms') activeRoom.value = null;
  openEntity.value = null;
  assistOpen.value = false;
  timersOpen.value = false;
  route.value = to;
  markActivity();
}

/* ── Connection ──────────────────────────────────────────────────────────*/

/** Panel -> backend socket. */
export const socketState = signal<LinkState>('connecting');

/** Backend -> HA / Immich, as reported by the backend. */
export const health = signal<BackendHealth | null>(null);

/**
 * Settings chosen at the panel, held by the backend.
 *
 * Server-side because RoomOS deletes web storage daily (docs/ROOMOS.md §3) —
 * a preference kept here would quietly revert overnight.
 */
export const prefs = signal<PanelPrefs>({ ...DEFAULT_PREFS });

/**
 * Settings and the nav, brought back temporarily on a finished panel.
 *
 * Set by a long press in the corner (components/RevealCorner.tsx). NOT
 * persisted and never written to the server: it is the way back in, and a way
 * back in that can itself be turned off is not one.
 */
export const revealed = signal(false);

/**
 * The wide art of the title whose page is open, or null.
 *
 * Set by the Plex title page (components/PlexBrowser.tsx) and drawn by
 * whatever owns the picture behind the screen: the Ambient backdrop swaps its
 * landscape for it, so the dock and the glass stay exactly where they were
 * and only the view through them changes.
 */
export const stageArt = signal<string | null>(null);

/* ── Playback devices ────────────────────────────────────────────────────
   Every Apple TV, and every Mac with IINA, is somewhere something plays, and
   each has a screen of its own. They all live on the one `apple-tv` route:
   which device that route is showing is `selectedAppleTv`, so a device is a
   place within a page exactly as a room is within Rooms — and the page list,
   the remembered page and the layout editor all go on meaning what they did. */

export interface PlaybackDevice {
  /** An Apple TV's config id, or `iina:<id>` for a Mac. */
  key: string;
  name: string;
  kind: 'apple-tv' | 'mac';
  /** Reachable, for an Apple TV; playing something, for a Mac. */
  live: boolean;
}

/** Every playback device in the config: the Apple TVs, then the Macs. */
export const playbackDevices = computed<PlaybackDevice[]>(() => [
  ...appleTvs.value.map((tv) => ({ key: tv.id, name: tv.name, kind: 'apple-tv' as const, live: tv.reachable })),
  ...iinaPlayers.value.map((mac) => ({ key: `iina:${mac.id}`, name: mac.name, kind: 'mac' as const, live: mac.active })),
]);

/**
 * Whether a device has a screen on this panel.
 *
 * The `apple-tv` page is the switch for the whole set, as it always was; the
 * list picks among them, and no list is all of them.
 */
export function deviceShown(key: string): boolean {
  if (!prefs.value.visiblePages.includes('apple-tv')) return false;
  const chosen = prefs.value.deviceScreens;
  return chosen === null || chosen.includes(key);
}

/**
 * What to store when one device's screen is switched on or off in Settings.
 *
 * The answer is both prefs, because the two together are the truth: the page
 * has to be on for any device to show, so switching one on turns the page
 * on, and every device on is stored as "no list" so that a device added to
 * the config later arrives switched on, as it does on a panel nobody set up.
 * Ids no longer in the config drop out of the list here.
 */
export function deviceScreensAfter(
  current: Pick<PanelPrefs, 'visiblePages' | 'deviceScreens'>,
  all: readonly string[],
  key: string,
): Pick<PanelPrefs, 'visiblePages' | 'deviceScreens'> {
  const pageOn = current.visiblePages.includes('apple-tv');
  const chosen = current.deviceScreens;
  const shown = all.filter((id) => pageOn && (chosen === null || chosen.includes(id)));
  const next = shown.includes(key)
    ? shown.filter((id) => id !== key)
    : all.filter((id) => id === key || shown.includes(id));
  return {
    visiblePages:
      next.length > 0 && !pageOn
        ? PANEL_PAGES.filter((page) => page === 'apple-tv' || current.visiblePages.includes(page))
        : current.visiblePages,
    deviceScreens: next.length === all.length ? null : next,
  };
}

/** The devices that have a screen on this panel, in config order. */
export const deviceScreens = computed<PlaybackDevice[]>(() =>
  playbackDevices.value.filter((device) => deviceShown(device.key)),
);

/**
 * The device the `apple-tv` route is showing: the one last opened, while it
 * still has a screen here, and otherwise the first that does.
 */
export const activeDevice = computed<PlaybackDevice | null>(() => {
  const screens = deviceScreens.value;
  return screens.find((device) => device.key === selectedAppleTv.value) ?? screens[0] ?? null;
});

/** Go to one device's screen. */
export function openDevice(key: string): void {
  if (kiosk.value) return;
  selectedAppleTv.value = key;
  navigate('apple-tv');
  markActivity();
}

export const visibleRoutes = computed<readonly Route[]>(() => {
  // Plex is a destination only when the backend has a server to browse.
  // Configured, not reachable: a Plex that is down says so on its page.
  const plexEnabled = health.value?.plex === true;
  // The device page is one only while some device has a screen here. With no
  // device in the config at all it stays, to say what to add.
  const devices = playbackDevices.value.length === 0 || deviceScreens.value.length > 0;
  const pages = PANEL_PAGES.filter(
    (page) =>
      prefs.value.visiblePages.includes(page) &&
      (page !== 'plex' || plexEnabled) &&
      (page !== 'apple-tv' || devices),
  );
  const routes: Route[] =
    prefs.value.showSettings || revealed.value ? [...pages, 'settings'] : [...pages];

  /*
   * Never nothing. Hiding every page AND Settings would leave a panel with no
   * destination and no control that could give it one — recoverable only by
   * editing a JSON file inside the container. Settings comes back instead.
   */
  return routes.length > 0 ? routes : ['settings'];
});

/**
 * What the navigation lists: a page, or one playback device's screen.
 *
 * The device page is the one route that is several destinations, so here it
 * becomes one item per device. Not on a phone: a bar across 390px holds the
 * pages and no more, so there the page stays one item and the devices are a
 * row of tabs at the top of it, as they were everywhere before.
 */
export type NavItem = { route: Route; device: PlaybackDevice | null };

export const navItems = computed<NavItem[]>(() => {
  const screens = deviceScreens.value;
  const each = !narrow.value && screens.length > 0;
  return visibleRoutes.value.flatMap((r): NavItem[] =>
    r === 'apple-tv' && each
      ? screens.map((device) => ({ route: r, device }))
      : [{ route: r, device: null }],
  );
});

/**
 * The nav track collapses when there is nowhere else to go.
 *
 * One destination means the bar or rail is a label for the screen you are
 * already looking at, costing ~7% of the width or ~12% of the height to say
 * so. The shell drops the whole grid track rather than hiding the bar inside
 * it, so the screen actually gets the space.
 */
export const navHidden = computed(() => navItems.value.length <= 1);

export function isRouteVisible(value: Route): boolean {
  return visibleRoutes.value.includes(value);
}

// A preference can arrive from another connected panel while this one is on
// the page being hidden. Move it somewhere usable immediately — to the first
// destination that still exists, which is only Settings when nothing else is.
effect(() => {
  if (!isRouteVisible(route.value)) route.value = visibleRoutes.value[0] ?? 'settings';
});

/**
 * What the connection dot shows. Deliberately conservative: we report the
 * WORST of the two links, because "connected" while Home Assistant is
 * unreachable would be a lie the user acts on.
 */
export const linkStatus = computed<LinkState>(() => {
  if (socketState.value !== 'connected') return socketState.value;
  const h = health.value;
  if (!h) return 'connecting';
  return h.ha;
});

/**
 * Why Immich is failing, if it is. Surfaced on the Photos screen so an empty
 * grid explains itself instead of sending the user to the container logs.
 */
export const immichError = computed<string | null>(() => health.value?.immichError ?? null);

/**
 * True once we have received a `hello` and have something real to draw.
 * Until then the boot spinner stays up rather than flashing an empty
 * dashboard.
 */
export const ready = signal(false);

/**
 * Why the panel cannot connect, once it has failed often enough that this is
 * clearly not a transient blip.
 *
 * Set only while `ready` is false — i.e. we have never successfully
 * connected, so there is nothing on screen but a spinner. Once the panel has
 * data, a dropped connection is handled by the status dot and cached state
 * instead; we do not replace a working dashboard with an error page.
 */
export const connectionProblem = signal<ConnectionProblem | null>(null);

/* ── Idle ────────────────────────────────────────────────────────────────
   The panel is permanently mounted and permanently on. Idle handling is not a
   nicety, it is most of what makes it feel like an appliance. */

/** Epoch ms of the last user interaction. */
export const lastActivity = signal(Date.now());

/** True when the screensaver has taken over. */
export const screensaverActive = signal(false);

/**
 * What a screensaver started by hand was started to show.
 *
 * Null when the panel went idle by itself, and `screensaverMode` decides. A
 * button that says "Slideshow" has to show photographs and one that says
 * "Now Playing" the track, whatever the idle screen is set to: with the mode
 * on `landscape` the first would otherwise open a picture of some hills.
 */
export const screensaverAsk = signal<'photos' | 'music' | null>(null);

export function markActivity(): void {
  lastActivity.value = Date.now();
  if (screensaverActive.value) {
    screensaverActive.value = false;
    screensaverAsk.value = null;
  }
}

/** Start the screensaver now, on what a button asked for. */
export function startScreensaver(ask: 'photos' | 'music'): void {
  markActivity();
  screensaverAsk.value = ask;
  screensaverActive.value = true;
}

/* ── Transient messages ──────────────────────────────────────────────────
   One slot, not a queue. A wall panel that stacks five toasts is a panel
   nobody reads. The newest message replaces the previous one. */

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
}

export const toast = signal<Toast | null>(null);

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(message: string, kind: Toast['kind'] = 'info'): void {
  toastSeq += 1;
  const id = toastSeq;
  toast.value = { id, message, kind };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    // Only clear if a newer toast has not replaced this one.
    if (toast.value?.id === id) toast.value = null;
  }, kind === 'error' ? 6000 : 3000);
}
