import { signal, computed, effect } from '@preact/signals';
import {
  DEFAULT_PREFS,
  PANEL_PAGES,
  type BackendHealth,
  type LinkState,
  type PanelPage,
  type PanelPrefs,
} from '@shared/protocol.ts';
import type { ControlPage, RoomConfig } from '@shared/config.ts';
import type { ConnectionProblem } from '~/net/diagnose.ts';
import { controlPages, roomsById } from '~/config/index.ts';
import { isSetup } from '~/net/auth.ts';
import { appleTvs, selectedAppleTv } from '~/state/controls.ts';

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

/**
 * How many sheets are on screen, one inside another counted separately.
 *
 * Nothing opens or closes a sheet by writing this: it is a count of what
 * is there (components/Sheet.tsx keeps it), for the one thing that has to
 * know without having opened any of them. The nav is outside every sheet's
 * layer, and dims itself once for each (`NavScrim`).
 */
export const sheetsOpen = signal(0);

export const timersOpen = signal(false);

export function openTimerPopup(): void {
  openEntity.value = null;
  openSources.value = null;
  openDeviceSource.value = null;
  openDeviceAlerts.value = null;
  timersOpen.value = true;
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
   Every Apple TV in the config is somewhere something plays. They share
   ONE page — one item in the navigation — and which of them that
   page is showing is `selectedAppleTv`: a place within a page, as a room is
   within Rooms.

   Which of them a panel has at all is `prefs.shownDevices`, and that list is
   the whole answer. A device a panel does not show is not a tab on that
   page, not somewhere Plex on that panel offers to play or to move to, not
   a room in its row, and never the panel's own room. It is what lets a
   panel on a bedroom wall be the bedroom's and nothing else. */

export interface PlaybackDevice {
  /** The Apple TV's config id. */
  key: string;
  name: string;
  /** Whether the Apple TV answers. */
  live: boolean;
}

/** Every playback device in the config, in config order. */
export const playbackDevices = computed<PlaybackDevice[]>(() =>
  appleTvs.value.map((tv) => ({ key: tv.id, name: tv.name, live: tv.reachable })),
);

/**
 * Whether this panel has a device at all. No list is every device.
 *
 * Not the same question as whether the page is in the navigation: a panel
 * can leave the page off and still be somewhere Plex plays to the room.
 */
export function deviceShown(key: string): boolean {
  const chosen = prefs.value.shownDevices;
  return chosen === null || chosen.includes(key);
}

/**
 * What to store when one device is switched on or off in Settings.
 *
 * Every device on is stored as "no list", so that a device added to the
 * config later arrives switched on, as it does on a panel nobody set up; a
 * list is exactly that list. Ids no longer in the config drop out here.
 */
export function shownDevicesAfter(
  chosen: readonly string[] | null,
  all: readonly string[],
  key: string,
): string[] | null {
  const shown = all.filter((id) => chosen === null || chosen.includes(id));
  const next = shown.includes(key)
    ? shown.filter((id) => id !== key)
    : all.filter((id) => id === key || shown.includes(id));
  return next.length === all.length ? null : next;
}

/** The devices this panel has, in config order. */
export const panelDevices = computed<PlaybackDevice[]>(() =>
  playbackDevices.value.filter((device) => deviceShown(device.key)),
);

/**
 * The device the page is showing: the one last opened, while this panel
 * still has it, and otherwise the first it has.
 */
export const activeDevice = computed<PlaybackDevice | null>(() => {
  const devices = panelDevices.value;
  return devices.find((device) => device.key === selectedAppleTv.value) ?? devices[0] ?? null;
});

/**
 * What the device page is called in the navigation and in Settings.
 *
 * A panel with one device has, in effect, a page for that device, so it is
 * named after it — "Living Room". With several it is what they are.
 */
export const devicePage = computed<{ label: string; icon: string }>(() => {
  const devices = panelDevices.value;
  const only = devices.length === 1 ? devices[0] : undefined;
  return { label: only ? only.name : 'Apple TV', icon: 'tv' };
});

/* ── Controls pages ──────────────────────────────────────────────────────
   Controls is one item in the navigation and several pages behind it: the
   Desk Pro's, the lights', a television's. `visiblePages` can keep a panel
   to Controls; `prefs.shownControlPages` keeps it to a page of Controls,
   which is what a Navigator standing beside one device is for.

   The list is the whole answer, as it is for the playback devices above. A
   page this panel was not given is not on the strip across the top of
   Controls, not in the dock, and not somewhere the panel can be sent — by a
   remembered place, or by the link in a notification. */

/** Whether this panel has one of the Controls pages. No list is every page. */
export function controlPageShown(id: string): boolean {
  const chosen = prefs.value.shownControlPages;
  return chosen === null || chosen.includes(id);
}

/** The Controls pages this panel has, in config order. */
export const panelControlPages = computed<ControlPage[]>(() =>
  controlPages.value.filter((page) => controlPageShown(page.id)),
);

/**
 * What Controls is called in the navigation and in Settings.
 *
 * A panel given one page of Controls has, in effect, a page for that device,
 * so it is named after it — "Desk Pro" — exactly as the device page is. A
 * panel that was given no list keeps "Controls", however many pages the
 * config has: nothing was chosen there, so nothing is renamed.
 */
export const controlsPage = computed<{ label: string; icon: string | null }>(() => {
  const pages = panelControlPages.value;
  const only = prefs.value.shownControlPages !== null && pages.length === 1 ? pages[0] : undefined;
  return only ? { label: only.name, icon: only.icon } : { label: 'Controls', icon: null };
});

/**
 * Room mode: the room this panel has been given over to, or null.
 *
 * Null on an ordinary panel, and also on one whose room has since been taken
 * out of dashboard.yaml. The setting names a room; only the config can say
 * the room exists, and a panel pointed at one that does not is better off as
 * the panel it was than as an empty screen titled "Room".
 *
 * Here rather than with the rest of room mode (state/room.ts) because the
 * navigation below depends on it, and that file depends on nearly
 * everything.
 */
export const roomModeRoom = computed<RoomConfig | null>(() => {
  const id = prefs.value.roomMode;
  return id === null ? null : (roomsById.value.get(id) ?? null);
});

export const visibleRoutes = computed<readonly Route[]>(() => {
  // Somebody setting the panel up always has Settings, whatever the panel
  // shows: it is what they came for, and the panel's own switch is one of
  // the things they may be turning off.
  const settings = prefs.value.showSettings || revealed.value || isSetup();

  /*
   * A panel in room mode has one screen, the room (screens/Room.tsx), and it
   * stands where Home does: `home` is the route every panel can always
   * fall back to, so everything that already works for a one-page panel
   * works for this one. The nav collapses, the corner brings Settings back,
   * and a reload lands on the room. `visiblePages` is left exactly as it
   * was, for the day the mode is turned off.
   */
  if (roomModeRoom.value) return settings ? ['home', 'settings'] : ['home'];

  // Plex is a destination only when the backend has a server to browse.
  // Configured, not reachable: a Plex that is down says so on its page.
  const plexEnabled = health.value?.plex === true;
  // Zuno likewise, and it is the backend's to say: the page drives an app on
  // an Apple TV from the Plex library, and is there only when that is
  // switched on. What Zuno answers to on a given Apple TV is the page's own
  // business to find out.
  const zunoEnabled = health.value?.zuno === true;
  // The device page is one only while this panel has a device to put on it.
  // With no device in the config at all it stays, to say what to add.
  const devices = playbackDevices.value.length === 0 || panelDevices.value.length > 0;
  // Controls likewise: a route only while this panel has a page of it. With
  // no page in the config at all it stays, to say what to add.
  const controls = controlPages.value.length === 0 || panelControlPages.value.length > 0;
  const pages = PANEL_PAGES.filter(
    (page) =>
      prefs.value.visiblePages.includes(page) &&
      (page !== 'plex' || plexEnabled) &&
      (page !== 'zuno' || zunoEnabled) &&
      (page !== 'apple-tv' || devices) &&
      (page !== 'controls' || controls),
  );
  const routes: Route[] = settings ? [...pages, 'settings'] : [...pages];

  /*
   * Never nothing. Hiding every page AND Settings would leave a panel with no
   * destination and no control that could give it one — recoverable only by
   * editing a JSON file inside the container. Settings comes back instead.
   */
  return routes.length > 0 ? routes : ['settings'];
});

/**
 * The nav track collapses when there is nowhere else to go.
 *
 * One destination means the bar or rail is a label for the screen you are
 * already looking at, costing ~7% of the width or ~12% of the height to say
 * so. The shell drops the whole grid track rather than hiding the bar inside
 * it, so the screen actually gets the space.
 */
export const navHidden = computed(() => visibleRoutes.value.length <= 1);

/**
 * What to store when one page is switched on or off under Settings › Pages.
 *
 * `offered` is the pages Settings has a switch for: the ones the backend
 * has something behind. The list can hold more than those — every page is
 * in it until somebody takes one out — and a page with no switch cannot be
 * taken out by hand. For Plex that has always been so, and is left alone.
 *
 * For Zuno it is not harmless. A panel brought down to one page is drawn
 * without the navigation (`navHidden`), and a `zuno` nobody could see, left
 * in its list, would give it a second page and the navigation back on the
 * day Zuno is switched on. So while Zuno has no switch, a list with one
 * offered page left in it loses `zuno` as well — and so does a list with
 * none, or the last page switched off would store a panel that is the Zuno
 * page alone.
 *
 * With two or more left it stays: that panel has a navigation already, and
 * gets the Zuno page when there is one, as a panel nobody set up does. A
 * panel taken to one page and given a second later does not get it back
 * here: it is given Zuno from Settings › Pages, once Zuno is on.
 */
export function visiblePagesAfter(
  chosen: readonly PanelPage[],
  offered: readonly PanelPage[],
  page: PanelPage,
): PanelPage[] {
  const next = chosen.includes(page)
    ? chosen.filter((item) => item !== page)
    : PANEL_PAGES.filter((item) => item === page || chosen.includes(item));
  if (offered.includes('zuno')) return next;
  return next.filter((item) => offered.includes(item)).length <= 1 ? next.filter((item) => item !== 'zuno') : next;
}

/**
 * A panel kept to one page of Controls: nothing else in the navigation, and
 * one page behind Controls (Settings → Pages).
 *
 * That is the full-screen lock (`kiosk`) made permanent, so the panel is
 * drawn that way from the start — a device tile takes the height the
 * navigation gave back — and it has no full-screen key: there is nothing
 * left for the key to hide, and nowhere it could let anybody go.
 *
 * The way out is the one every finished panel has, the corner
 * (components/RevealCorner.tsx). It brings Settings and the navigation back,
 * and with them back this is false again and the key returns. Somebody
 * setting the panel up from a computer always has Settings, so this is
 * never true there.
 */
export const pinnedToPage = computed(
  () => navHidden.value && route.value === 'controls' && panelControlPages.value.length === 1,
);

/** Whether the screen is drawn full screen: the lock, or a panel that is one page anyway. */
export const fullScreen = computed(() => kiosk.value || pinnedToPage.value);

export function isRouteVisible(value: Route): boolean {
  return visibleRoutes.value.includes(value);
}

// A preference can arrive from another connected panel while this one is on
// the page being hidden. Move it somewhere usable immediately — to the first
// destination that still exists, which is only Settings when nothing else is.
effect(() => {
  if (!isRouteVisible(route.value)) route.value = visibleRoutes.value[0] ?? 'settings';
});

// The lock means nothing on a panel that is one page anyway, and its key is
// not drawn there. Left on — pressed before the panel was given its one page
// from another browser — it would outlive the corner bringing Settings back:
// the navigation stays hidden under the lock, and there is no key to leave it.
effect(() => {
  if (pinnedToPage.value && kiosk.peek()) kiosk.value = false;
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

/**
 * Whether this panel is to be dimmed once it is left alone, for a panel set
 * to turn itself down while its room's television plays (`watchDim`).
 *
 * `go`    something is playing: dim once nobody has touched the panel for a
 *         few seconds.
 * `hold`  it has just stopped or been paused: a panel that is dimmed stays
 *         dimmed, one that is lit stays lit. The gap between two episodes is
 *         this, and so is the moment after pressing Pause.
 * `no`    nothing is playing, or the panel is not set to: lit.
 *
 * Kept up to date by state/dim.ts, which is the thing that knows about
 * televisions; read by the idle monitor, which is the thing that knows about
 * touches.
 */
export const dimWanted = signal<'no' | 'hold' | 'go'>('no');

/**
 * True while the screen is turned down (components/DimVeil.tsx).
 *
 * Set by the idle monitor's timer, a few seconds after the last touch while
 * `dimWanted`. Cleared the moment anything says somebody is here.
 */
export const dimmed = signal(false);

/**
 * Epoch ms of the last time anybody touched the panel at all.
 *
 * Not `lastActivity`, which is "the last touch that was meant for the
 * dashboard": a press on the idle screen's own keys is deliberately not one
 * of those (state/idle.ts), but it is somebody looking at the screen, and
 * the screen must not go dark under their finger.
 */
export const lastTouch = signal(Date.now());

/** Somebody is looking at the screen: light it. The idle screen, if it is up, stays up. */
export function seen(): void {
  lastTouch.value = Date.now();
  if (dimmed.value) dimmed.value = false;
}

export function markActivity(): void {
  lastActivity.value = Date.now();
  seen();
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
