import { ControlDock, Nav, pagesDocked } from '~/components/Nav.tsx';
import { Backdrop } from '~/components/Backdrop.tsx';
import { DimVeil } from '~/components/DimVeil.tsx';
import { RevealCorner } from '~/components/RevealCorner.tsx';
import { Toast } from '~/components/Toast.tsx';
import { ErrorBoundary } from '~/components/ErrorBoundary.tsx';
import { Home } from '~/screens/Home.tsx';
import { Rooms } from '~/screens/Rooms.tsx';
import { Controls } from '~/screens/Controls.tsx';
import { AppleTv } from '~/screens/AppleTv.tsx';
import { Plex } from '~/screens/Plex.tsx';
import { Media } from '~/screens/Media.tsx';
import { TimerSheet } from '~/components/TimerSheet.tsx';
import { NavScrim } from '~/components/Sheet.tsx';
import { TimerAlerts } from '~/components/TimerAlerts.tsx';
import { Photos } from '~/screens/Photos.tsx';
import { Settings } from '~/screens/Settings.tsx';
import { Room } from '~/screens/Room.tsx';
import { ConnectionHelp } from '~/screens/ConnectionHelp.tsx';
import { Screensaver } from '~/screens/Screensaver.tsx';
import { Cast } from '~/screens/Cast.tsx';
import { EntitySheet } from '~/components/EntitySheet.tsx';
import { SourcesSheet } from '~/components/SourcesSheet.tsx';
import { DeviceSourceSheet } from '~/components/DeviceSourceSheet.tsx';
import { DeviceAlertsSheet } from '~/components/DeviceAlertsSheet.tsx';
import { AssistSheet } from '~/components/AssistSheet.tsx';
import { AssistWakeListener } from '~/components/AssistWakeListener.tsx';
import { MeetingAlerts } from '~/components/JoinPrompt.tsx';
import { castConfig, ui } from '~/config/index.ts';
import {
  connectionProblem,
  kiosk,
  narrow,
  navHidden,
  prefs,
  ready,
  roomModeRoom,
  route,
  screensaverActive,
} from '~/state/ui.ts';
import { isCastDashboard, isCastMode, startCastReceiver } from '~/lib/cast.ts';
import { deviceInfo } from '~/lib/device.ts';
import { isSetup } from '~/net/auth.ts';

/**
 * The shell.
 *
 * Two structural rules, both consequences of running in a kiosk web view that
 * the user cannot dismiss or reload:
 *
 * 1. **The shell never unmounts.** Screens are swapped inside it; the nav and
 *    the error boundary persist. No data-loading failure anywhere below can
 *    take the frame down.
 *
 * 2. **Only the active screen is mounted.** Keeping all five alive would mean
 *    five sets of subscriptions and timers running against a memory budget
 *    that terminates the web view when exceeded (docs/ROOMOS.md §2). Screens
 *    are cheap to rebuild — all their state lives in signals outside them —
 *    so mounting on demand is both lighter and simpler.
 */
/**
 * Cast mode is decided once, from the URL, and never changes.
 *
 * A signal would imply it can be toggled at runtime; it cannot, and reading a
 * constant keeps the Navigator's render path identical to what it was.
 */
const CAST = isCastMode();
/** `?cast=1&pane=dashboard` — the real dashboard, on a cast display. */
const CAST_DASHBOARD = CAST && isCastDashboard();
const NATIVE_WAKE = new URLSearchParams(window.location.search).get('nativeWake') === '1';
const VOICE_ENABLED = !deviceInfo().isRoomNavigator;

/*
 * Claim the Cast session as early as possible, for BOTH cast variants.
 *
 * Not inside a component: the receiver has to be claimed once per page, and
 * the timeout it is racing starts when the page loads, not when a component
 * happens to mount.
 */
if (CAST) void startCastReceiver();

export function App() {
  /*
   * Cast mode replaces the shell outright.
   *
   * No nav, no screensaver, no entity sheet — a cast display has nowhere to
   * navigate to and nothing to open. Mounting the full shell and hiding it
   * would leave every screen's timers and subscriptions running on a device
   * with less headroom than the Navigator.
   */
  if (CAST && !CAST_DASHBOARD) {
    return (
      <ErrorBoundary>
        {ready.value ? <Cast /> : <div id="boot"><span /></div>}
      </ErrorBoundary>
    );
  }

  /*
   * Whether the photo screensaver may take the screen.
   *
   * The Navigator: always. A cast display showing the dashboard: only when
   * `cast.screensaver` allows it, because the screensaver is dismissed by
   * touch and a Hub is not contractually obliged to deliver any — see
   * shared/config.ts. Read reactively so toggling it in dashboard.yaml lands
   * without re-casting anything.
   */
  const mayScreensave = !CAST || (CAST_DASHBOARD && castConfig.value.screensaver);
  const showScreensaver = screensaverActive.value && ready.value && mayScreensave;
  /* A panel kept on Controls has no navigation to draw, so in the Ambient
     look the dock carries that screen's pages instead; see `pagesDocked`. */
  const docked = pagesDocked.value && !kiosk.value;

  return (
    <ErrorBoundary>
      {/*
        Unmount the covered screen so its photo rotation, timers and
        subscriptions stop. The shell and route survive, and global voice
        and timer sheets remain available while the screensaver is showing.

        Waking is handled by the global activity listener in state/idle.ts, so
        a touch anywhere on the photo brings the panel back.
      */}
      {showScreensaver ? <Screensaver /> : null}

      {/* The Ambient landscape, behind the shell rather than inside it: it
          belongs to the panel, not to a screen, so it does not move or
          redraw when the screen in front of it changes. Not mounted under
          the screensaver, which covers it entirely. */}
      {prefs.value.look === 'ambient' && !showScreensaver ? <Backdrop /> : null}

      <div
        class="shell"
        data-nav={narrow.value ? 'bottom' : ui.value.navPosition}
        /* Kiosk collapses the nav track entirely rather than hiding the bar
           inside it — a hidden bar would leave its row in the grid and a
           strip of dead space along the bottom of the screen. */
        data-kiosk={kiosk.value ? '' : undefined}
        /* Same collapse, different reason: nowhere else to go. Kept apart
           from `data-kiosk` because that also makes a device tile take the
           screen, which is not what "one visible page" should mean. */
        data-nonav={navHidden.value && !docked ? '' : undefined}
        data-cast={CAST_DASHBOARD ? '' : undefined}
        data-hidden={showScreensaver ? '' : undefined}
      >
        {kiosk.value ? null : docked ? (
          <div class="shell-nav">
            <ControlDock />
          </div>
        ) : navHidden.value ? null : (
          <div class="shell-nav">
            <Nav />
          </div>
        )}
        <main class="shell-main">
          {showScreensaver ? null : <Screen />}
        </main>
      </div>
      {/* A meeting about to start, over every screen and the screensaver —
          only when Settings asks for it; see components/JoinPrompt.tsx. */}
      {ready.value ? <MeetingAlerts /> : null}
      {/* One sheet for the whole app, driven by the `openEntity` signal.
          Mounted here so any screen can open one by writing a value, and so
          only one can ever be open. */}
      {/* Only while something is actually hidden: a panel with its nav and
          Settings on screen has no dead corner. */}
      {!showScreensaver && !isSetup() && (navHidden.value || !prefs.value.showSettings) ? <RevealCorner /> : null}

      <EntitySheet />
      {/* Same reasoning as the entity sheet, and mounted beside it. Where a
          sheet is mounted no longer changes where it is drawn: one inside a
          screen is laid out against that screen, one out here is held to
          the same box (components.css, "Clear of the nav"). */}
      <SourcesSheet />
      <DeviceSourceSheet />
      <DeviceAlertsSheet />
      {/* Not while setting a panel up from here: "always listening" is the
          panel's setting, and must not open this computer's microphone. */}
      {VOICE_ENABLED && !CAST && !NATIVE_WAKE && !isSetup() ? <AssistWakeListener /> : null}
      {VOICE_ENABLED ? <AssistSheet /> : null}
      <TimerSheet />
      {/* The nav dims with the page behind any sheet, these or a screen's
          own. After the shell, which is how its styles find the nav. */}
      <NavScrim />
      <TimerAlerts />
      <Toast />
      {/* Last, and over all of it: the screen turned down while a film plays
          in this panel's room. Not on a cast display, which nobody can touch
          to bring it back, nor in a browser setting a panel up. */}
      {!CAST && !isSetup() ? <DimVeil /> : null}
    </ErrorBoundary>
  );
}

function Screen() {
  if (!ready.value) {
    // Once we know why we cannot connect, say so. A spinner that never
    // resolves is indistinguishable from a crash, and this device has no
    // address bar to investigate with.
    if (connectionProblem.value) return <ConnectionHelp />;

    // Hold the boot spinner until the backend's `hello` has landed. Flashing
    // an empty dashboard for a few hundred milliseconds and then filling it
    // in looks broken; a brief spinner does not.
    return (
      <div id="boot">
        <span />
      </div>
    );
  }

  // A panel in room mode is one screen, the room, standing where Home does
  // (state/ui.ts `visibleRoutes`). Settings is the only other place there is.
  if (roomModeRoom.value && route.value !== 'settings') return <Room />;

  switch (route.value) {
    case 'home':
      return <Home />;
    case 'rooms':
      return <Rooms />;
    case 'controls':
      return <Controls />;
    case 'apple-tv':
      return <AppleTv />;
    case 'plex':
      return <Plex />;
    case 'media':
      return <Media />;
    case 'photos':
      return <Photos />;
    case 'settings':
      return <Settings />;
    default:
      return <Home />;
  }
}
