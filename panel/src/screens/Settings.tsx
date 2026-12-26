import { useEffect, useState } from 'preact/hooks';
import { config, ui } from '~/config/index.ts';
import {
  devicePage,
  deviceShown,
  health,
  linkStatus,
  playbackDevices,
  prefs,
  shownDevicesAfter,
  socketState,
  type PlaybackDevice,
} from '~/state/ui.ts';
import { Pressable } from '~/components/Pressable.tsx';
import { WakeSettings } from '~/components/WakeSettings.tsx';
import { NotificationSettings } from '~/components/NotificationSettings.tsx';
import { PlexSettings } from '~/components/PlexSettings.tsx';
import { reloadAllPanels, setDeviceEnabled, setPref } from '~/net/socket.ts';
import { getPanelId, reloadPanel } from '~/net/auth.ts';
import {
  BACKDROP_SCENES,
  BOOLEAN_PREFS,
  PANEL_PAGES,
  THEME_DAY_HOURS,
  type BackdropScene,
  type PanelPage,
  type PanelPrefs,
} from '@shared/protocol.ts';
import { Scene } from '~/components/Backdrop.tsx';
import { SCENE_LABELS } from '~/lib/scenes.ts';
import { theme } from '~/state/theme.ts';
import { entityCount } from '~/state/entities.ts';
import { speakers } from '~/state/selectors.ts';
import { formatRelative } from '~/lib/format.ts';
import { deviceInfo, heapInfo } from '~/lib/device.ts';

/**
 * Settings and on-device diagnostics.
 *
 * Tap-only display preferences live here. Settings that need text input stay
 * in `config/dashboard.yaml`, where a real keyboard exists and changes can be
 * version-controlled.
 *
 * What this screen IS for: answering "why isn't it working?" while standing
 * in front of the panel. The viewport readout in particular is the fastest
 * way to confirm the CSS dimensions RoomOS actually hands us — a figure Cisco
 * does not publish for the Navigator, which is why the whole layout is fluid.
 */
export function Settings() {
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio,
  }));

  useEffect(() => {
    const onResize = () =>
      setViewport({
        w: window.innerWidth,
        h: window.innerHeight,
        dpr: window.devicePixelRatio,
      });
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const ambient = prefs.value.look === 'ambient';
  /* The landscape is the Ambient backdrop and it is the `landscape`
     screensaver, which either look can have. Which scene, and which part of
     it, are asked wherever one of the two will draw it. */
  const landscape = ambient || prefs.value.screensaverMode === 'landscape';

  /*
   * Re-read rather than sampled once. A panel runs for weeks and the failure
   * this guards against is a slow climb, which a single reading on mount
   * cannot show -- standing in front of the panel watching the number hold
   * steady is the actual test.
   */
  const [heap, setHeap] = useState(() => heapInfo());
  useEffect(() => {
    const id = setInterval(() => setHeap(heapInfo()), 2000);
    return () => clearInterval(id);
  }, []);

  const cfg = config.value;
  const h = health.value;
  const devices = playbackDevices.value;
  const dev = deviceInfo();

  /*
   * The panel and the backend are built from one APP_VERSION and shipped in
   * one image, so they agree until a new image is deployed. After that the
   * backend restarts on the new version while every already-open panel keeps
   * running the JavaScript of the old one — which is precisely the state a
   * reload fixes, and the only moment this screen can detect it.
   *
   * Both are 'dev' in a local checkout, so nothing false-alarms there.
   */
  const backendVersion = h?.version;
  const stale = backendVersion !== undefined && backendVersion !== __APP_VERSION__;

  return (
    <div class="screen screen-enter">
      <div class="screen-head">
        <h1 class="screen-title">Settings</h1>
        <span class="screen-sub">{__APP_VERSION__}</span>
      </div>

      <div class="screen-body scroll">
        <div class="section-head">
          <h2 class="section-title">Appearance</h2>
        </div>
        <div class="rows">
          <div class="rows-row">
            <span class="rows-key">Look</span>
            <div class="segmented" role="group" aria-label="Look">
              <LookItem value="ambient" label="Ambient" />
              <LookItem value="classic" label="Classic" />
            </div>
          </div>
          <div class="rows-row">
            <span class="rows-key">Theme</span>
            <div class="segmented" role="group" aria-label="Theme">
              <ThemeItem value="auto" label="Auto" />
              <ThemeItem value="light" label="Light" />
              <ThemeItem value="dark" label="Dark" />
            </div>
          </div>
          {landscape ? (
            <div class="rows-row">
              <span class="rows-key">Position</span>
              <div class="segmented" role="group" aria-label="Position in the row">
                <SlotItem value="solo" label="On its own" />
                <SlotItem value="1" label="1" />
                <SlotItem value="2" label="2" />
                <SlotItem value="3" label="3" />
                <SlotItem value="4" label="4" />
              </div>
            </div>
          ) : null}
        </div>
        <p class="settings-note">
          <strong>Auto</strong> is light from {hourLabel(THEME_DAY_HOURS.from)} to{' '}
          {hourLabel(THEME_DAY_HOURS.until)} and dark overnight, on this panel's clock
          — it is showing <strong>{theme.value}</strong> now.
          {ambient
            ? ' In Ambient the theme is also the time of day in the picture: light is the scene by day, dark the same scene at dusk.'
            : ' The photo and Now Playing screensavers stay dark either way.'}
        </p>

        {landscape ? (
          <>
            <div class="scene-picker" role="group" aria-label="Scene">
              {BACKDROP_SCENES.map((scene) => (
                <SceneItem key={scene} scene={scene} />
              ))}
            </div>
            <p class="settings-note">
              {ambient ? (
                <>
                  <strong>Ambient</strong> puts one landscape behind every screen.{' '}
                </>
              ) : null}
              Each scene is four panels wide. Panels standing in a row each show their own
              part of it: set <strong>Position</strong> to where this panel stands, counting
              from the left, and give every panel in the row the same scene, and the view
              runs on from one to the next whatever each is showing. A panel{' '}
              <strong>on its own</strong> gets the third part, where the sun is. The pictures
              above are this panel's part.
            </p>
          </>
        ) : null}

        {!dev.isRoomNavigator ? (
          <>
            <div class="section-head">
              <h2 class="section-title">Microphone</h2>
            </div>
            <div class="settings-page-grid" role="group" aria-label="Microphone">
              <OverlayToggle pref="alwaysListening" what="microphone" label="Always listening" />
            </div>
            <p class="settings-note">
              Listens for the wake word so you can talk to Assist hands-free. Turn it
              off and this panel stops using the microphone altogether — the Assist
              button in the navigation is disabled until it is turned back on.
            </p>
          </>
        ) : null}
        {prefs.value.alwaysListening ? <WakeSettings /> : null}
        <NotificationSettings />
        <div class="section-head">
          <h2 class="section-title">Home screen</h2>
        </div>
        <div class="rows">
          <div class="rows-row">
            <span class="rows-key">Side card</span>
            <div class="segmented" role="group" aria-label="Home side card">
              <SegItem value="media" label="Now Playing" />
              <SegItem value="photos" label="Photos" />
            </div>
          </div>
        </div>
        <p class="settings-note">
          What fills the space beside Favorites. <strong>Now Playing</strong> shows
          the photo instead whenever nothing is playing, so the panel never has a
          hole in it. Stored on the server, because RoomOS clears the browser's
          storage nightly.
        </p>

        <div class="section-head">
          <h2 class="section-title">Screensaver</h2>
        </div>
        <div class="rows">
          <div class="rows-row">
            <span class="rows-key">Show</span>
            <div class="segmented" role="group" aria-label="Screensaver contents">
              <SaverItem value="photos" label="Photos" />
              <SaverItem value="music" label="Music" />
              <SaverItem value="both" label="Both" />
              <SaverItem value="landscape" label="Landscape" />
            </div>
          </div>
        </div>
        <p class="settings-note">
          What the panel shows once it goes idle. <strong>Photos</strong> is the
          slideshow and nothing else — the current track never appears.{' '}
          <strong>Music</strong> gives the whole screen to the album art while
          something is playing, and falls back to the slideshow when nothing is.{' '}
          <strong>Both</strong> keeps the slideshow up and puts the track in a
          corner while it plays. <strong>Landscape</strong> is the drawn scene
          chosen under Appearance and nothing else: no photos and no track, and
          a row of panels idles as one view.{' '}
          {h?.plex === true ? (
            <>
              A film or a show playing in this panel's room counts as something playing, and
              comes before music: its poster in <strong>Music</strong>, its title in the corner
              in <strong>Both</strong>. The switch for that is under Plex below.
            </>
          ) : null}
        </p>

        <div class="section-head">
          <h2 class="section-title">Clock visibility</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Clock visibility">
          <OverlayToggle pref="homeTime" what="time" label="Home" />
          <OverlayToggle pref="nowPlayingScreensaverTime" what="time" label="Now Playing" />
          <OverlayToggle pref="photoScreensaverTime" what="time" label="Photo screensaver" />
        </div>
        <p class="settings-note">
          Hide the time independently on each full-screen view. The landscape
          screensaver follows the photo screensaver's switches, here and below.
        </p>

        <div class="section-head">
          <h2 class="section-title">Date visibility</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Date visibility">
          <OverlayToggle pref="homeDate" what="date" label="Home" />
          <OverlayToggle pref="nowPlayingScreensaverDate" what="date" label="Now Playing" />
          <OverlayToggle pref="photoScreensaverDate" what="date" label="Photo screensaver" />
        </div>
        <p class="settings-note">
          The same, for the date under the clock.
        </p>

        <div class="section-head">
          <h2 class="section-title">Weather visibility</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Weather visibility">
          <OverlayToggle pref="homeWeather" what="weather" label="Home" />
          <OverlayToggle pref="photoScreensaverWeather" what="weather" label="Photo screensaver" />
        </div>
        {/* No Now Playing entry: that view has never drawn weather, and a
            switch for something nothing renders is worse than a missing one
            because it looks like it works. */}
        <p class="settings-note">
          Needs a <code>weather:</code> entity in dashboard.yaml to show anything
          in the first place. The photo screensaver also honours its own{' '}
          <code>overlays:</code> settings, so a line turned off there stays off
          whatever is chosen here.
        </p>

        {cfg.controls.roomos.length + cfg.controls.displays.length > 0 ? (
          <>
            <div class="section-head">
              <h2 class="section-title">Devices</h2>
            </div>
            <div class="settings-page-grid" role="group" aria-label="Devices">
              {cfg.controls.roomos.map((dev) => (
                <DeviceToggle key={`roomos:${dev.id}`} id={dev.id} name={dev.name} enabled={dev.enabled} kind="roomos" />
              ))}
              {cfg.controls.displays.map((dev) => (
                <DeviceToggle key={`display:${dev.id}`} id={dev.id} name={dev.name} enabled={dev.enabled} kind="display" />
              ))}
            </div>
            <p class="settings-note">
              Turn a device <strong>Off</strong> while it is out of use — a Desk Pro
              swapped out for another screen, or a monitor that is away. The panel
              stops connecting to it, and its tile, card and key steps leave every
              page; a page with nothing else on it is hidden, and a key that also
              drives other things keeps doing those. Applies to every panel, and
              turning it back on puts everything back.
            </p>
          </>
        ) : null}

        <div class="section-head">
          <h2 class="section-title">Meetings</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Meeting prompt">
          <OverlayToggle
            pref="meetingPromptEverywhere"
            what="meeting prompt"
            label="Show over every screen"
          />
        </div>
        <p class="settings-note">
          The <strong>meeting about to start</strong> prompt for a Desk Pro or
          other RoomOS device normally appears only on that device's Controls
          page. Turn this on and it breaks through whatever is showing — any
          page, and the screensaver — from five minutes before the meeting until
          it is joined, dismissed or over.
        </p>

        <div class="section-head">
          <h2 class="section-title">Visible pages</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Visible pages">
          {PANEL_PAGES.filter((page) => page !== 'plex' || h?.plex === true).map((page) => (
            <PageToggle key={page} page={page} />
          ))}
        </div>
        <p class="settings-note">
          Choose which pages appear in the navigation bar. Leaving one page visible
          hides the bar entirely and gives its space back to the screen.
        </p>

        {devices.length > 0 ? (
          <>
            <div class="section-head">
              <h2 class="section-title">Playback devices</h2>
            </div>
            <div class="settings-page-grid" role="group" aria-label="Playback devices">
              {devices.map((device) => (
                <DeviceShownToggle key={device.key} device={device} all={devices.map((d) => d.key)} />
              ))}
              {h?.plex === true ? (
                <Pressable
                  class={prefs.value.plexOtherPlayers ? 'settings-page is-active' : 'settings-page'}
                  onPress={() => setPref('plexOtherPlayers', !prefs.value.plexOtherPlayers)}
                  ariaPressed={prefs.value.plexOtherPlayers}
                  ariaLabel={`Other Plex players ${prefs.value.plexOtherPlayers ? 'shown' : 'hidden'}`}
                >
                  <span class="truncate">Other Plex players</span>
                  <span class="settings-page-state">{prefs.value.plexOtherPlayers ? 'On' : 'Off'}</span>
                </Pressable>
              ) : null}
            </div>
            <p class="settings-note">
              Which Apple TVs this panel has. They share one page in the navigation
              {' '}— named after the device when there is only one — and a device switched off
              here is gone from this panel altogether: off that page, and not somewhere Plex
              offers to play, move things to, or show as a room. So a panel in the living room
              can be given the Living Room and nothing else, and one in the office all of them.
              Each panel keeps its own choice.
              {h?.plex === true ? (
                <>
                  {' '}<strong>Other Plex players</strong> is everything not listed here — Plex
                  HTPC on a computer, a phone, a tablet, a television's own Plex app; switch it off
                  as well to keep a room's panel to that room.
                </>
              ) : null}
            </p>
          </>
        ) : null}

        <div class="settings-page-grid" role="group" aria-label="Page memory">
          <OverlayToggle pref="rememberPage" what="last place" label="Remember page" />
        </div>
        <p class="settings-note">
          Come back to where this panel was last left after a restart, instead of
          starting on Home — including which room was open and which page of
          Controls. Each panel remembers its own. Settings and any open panel are
          never remembered.
        </p>

        {h?.plex === true ? <PlexSettings /> : null}

        <div class="section-head">
          <h2 class="section-title">Page layout</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Page layout">
          <OverlayToggle pref="layoutEditing" what="layout editor" label="Layout editing" />
        </div>
        <p class="settings-note">
          Rearrange any page by hand. With this on, open this panel's own
          address{getPanelId() ? <> (the one ending <code>?panel={getPanelId()}</code>)</> : null}{' '}
          in Chrome on a computer and press <strong>Edit layout</strong> on a page: drag
          an element to move it, drag a corner or a side to change its shape — text stays the same size (hold
          Shift to scale the whole thing, text included) — and Save. Elements pull onto nearby grid lines and
          each other's edges; hold Alt, or turn Snap off, to place them freely. On a
          Controls page, <strong>Add key</strong> puts a new key on it — any input or power
          setting of a television, display or Cisco device, a key light, an Apple TV key, a
          scene or light on the dashboard, or a key from another page — and the ✕ on an
          added key takes it off again. This panel picks the new layout up straight
          away. The button never appears on the Navigator itself.
          {Object.keys(prefs.value.pageLayouts).length > 0 ? (
            <>
              {' '}
              {Object.keys(prefs.value.pageLayouts).length === 1
                ? '1 page is arranged'
                : `${Object.keys(prefs.value.pageLayouts).length} pages are arranged`}{' '}
              on this panel; <strong>Reset page</strong> in the editor puts one back.
            </>
          ) : null}
        </p>

        <div class="section-head">
          <h2 class="section-title">Finish this panel</h2>
        </div>
        <div class="settings-page-grid" role="group" aria-label="Settings visibility">
          <OverlayToggle pref="showSettings" what="settings menu" label="Show Settings" />
        </div>
        <p class="settings-note">
          Turn this off once the panel is set up the way you want it, and Settings
          leaves the navigation — so nobody walking past can change it.{' '}
          <strong>To get back in, press and hold the top-right corner of the screen
          for two seconds.</strong> That gesture cannot be turned off, and it is the
          only way back, so it is worth trying once before you rely on it.
        </p>


        <div class="section-head">
          <h2 class="section-title">Connection</h2>
        </div>
        <div class="rows">
          <Row k="Panel → backend" v={socketState.value} tone={tone(socketState.value)} />
          <Row k="Backend → Home Assistant" v={h?.ha ?? '—'} tone={tone(h?.ha)} />
          <Row k="Backend → Immich" v={h?.immich ?? '—'} tone={tone(h?.immich)} />
          <Row
            k="Backend → Sonos"
            v={h?.sonos ?? '—'}
            tone={h?.sonos === 'disabled' ? undefined : tone(h?.sonos)}
          />
          {/* The specific reason, when there is one. A wrong address, a
              network that blocks discovery and UPnP switched off in the Sonos
              app all read as "disconnected", and each needs something
              different done about it. */}
          {/* Live or polled is the difference between a panel that keeps up
              with the house and one that lags behind it, and the cause is
              always deployment rather than anything on this screen. */}
          {h?.sonos === 'connected' ? (
            <Row
              k="Sonos updates"
              v={h.sonosUpdates === 'live' ? 'live' : 'polling'}
              tone={h.sonosUpdates === 'live' ? 'ok' : 'warn'}
            />
          ) : null}
          {h?.sonosError ? <Row k="Sonos says" v={h.sonosError} tone="danger" /> : null}
          <Row k="Overall" v={linkStatus.value} tone={tone(linkStatus.value)} />
          <Row
            k="Last HA message"
            v={h?.haLastMessage ? formatRelative(Date.parse(h.haLastMessage)) : '—'}
          />
          <Row k="Backend uptime" v={h ? formatUptime(h.uptime) : '—'} />
          <Row k="Backend version" v={h?.version ?? '—'} />
          {/* Which panel this is, and therefore whose settings the choices
              below are changing. Worth stating: the panels are identical to
              look at, and "Shared" versus a name is the difference between a
              tap that changes one wall and one that changes all of them. */}
          <Row k="This panel" v={getPanelId() ?? 'Shared (no id)'} />
        </div>

        <div class="section-head">
          <h2 class="section-title">Version</h2>
        </div>
        <div class="rows">
          <Row k="This panel is running" v={__APP_VERSION__} />
          <Row k="The backend is running" v={backendVersion ?? '—'} />
          {stale ? (
            <Row k="Status" v="Update available" tone="warn" />
          ) : (
            <Row k="Status" v="Up to date" tone={backendVersion ? 'ok' : undefined} />
          )}
        </div>
        <div class="settings-actions">
          <Pressable
            class={stale ? 'settings-action is-urgent' : 'settings-action'}
            onPress={() => reloadAllPanels()}
            ariaLabel="Reload every panel"
          >
            Reload all panels
          </Pressable>
          <Pressable
            class="settings-action"
            onPress={reloadPanel}
            ariaLabel="Reload only this panel"
          >
            Reload this one
          </Pressable>
        </div>

        <div class="section-head">
          <h2 class="section-title">Dashboard</h2>
        </div>
        <div class="rows">
          <Row k="Title" v={cfg.ui.title} />
          <Row k="Rooms" v={String(cfg.rooms.length)} />
          <Row k="Favorites" v={String(cfg.home.favorites.length)} />
          <Row k="Scenes" v={String(cfg.home.scenes.length)} />
          <Row k="Speakers" v={String(speakers.value.length)} />
          <Row k="Live entities" v={String(entityCount())} />
          <Row k="Immich" v={cfg.immich.enabled ? 'enabled' : 'disabled'} />
          <Row k="Idle timeout" v={secs(cfg.idle.timeoutSeconds)} />
        </div>

        <div class="section-head">
          <h2 class="section-title">Display</h2>
        </div>
        <div class="rows">
          {/*
            The important one. docs/ROOMOS.md §7: Cisco publishes 1920x1080 for
            room displays but nothing for the Navigator, so the layout is fully
            fluid. This shows what the device actually reports.
          */}
          <Row k="Viewport (CSS px)" v={`${viewport.w} × ${viewport.h}`} />
          <Row k="Device pixel ratio" v={viewport.dpr.toFixed(2)} />
          <Row k="Root font size" v={rootFontSize()} />
          <Row k="Navigation" v={ui.value.navPosition} />
          <Row k="Blur effects" v={ui.value.blur ? 'on' : 'off'} />
          <Row k="Motion scale" v={String(ui.value.motion)} />
        </div>

        <div class="section-head">
          <h2 class="section-title">Device</h2>
        </div>
        <div class="rows">
          <Row k="RoomOS" v={dev.isRoomOS ? 'yes' : 'no'} tone={dev.isRoomOS ? 'ok' : undefined} />
          <Row k="Model" v={dev.model ?? '—'} />
          <Row k="Chromium" v={dev.chromeVersion ?? '—'} tone={chromeTone(dev.chromeVersion)} />
          <Row k="JSXAPI available" v={dev.hasXapi ? 'yes' : 'no'} />
          {/* The figure Cisco does not publish, read off the engine itself.
              The limit varies by device and with system load, so it is worth
              reading here rather than assuming anything from a datasheet. */}
          <Row
            k="JS heap"
            v={heap ? `${heap.usedMb.toFixed(1)} MB of ${Math.round(heap.limitMb)} MB` : '—'}
            tone={heap && heap.usedMb / heap.limitMb > 0.8 ? 'warn' : undefined}
          />
          <Row k="Touch points" v={String(navigator.maxTouchPoints || 0)} />
          <Row k="Language" v={navigator.language} />
        </div>

        <div class="section-head">
          <h2 class="section-title">User agent</h2>
        </div>
        <div class="rows">
          <div class="rows-row settings-ua">{navigator.userAgent}</div>
        </div>

        <p class="settings-note">
          Configuration is edited in <code>config/dashboard.yaml</code> on the
          server and hot-reloads here. See <code>docs/DEPLOYMENT.md</code> for
          on-device debugging with remote Chrome DevTools.
        </p>
      </div>
    </div>
  );
}

const PAGE_LABELS: Record<PanelPage, string> = {
  home: 'Home',
  rooms: 'Rooms',
  controls: 'Controls',
  'apple-tv': 'Apple TV',
  plex: 'Plex',
  media: 'Media',
  photos: 'Photos',
};

function PageToggle({ page }: { page: PanelPage }) {
  const active = prefs.value.visiblePages.includes(page);
  // The device page goes by the name it has in the navigation, which is the
  // device's own on a panel that was given one.
  const label = page === 'apple-tv' ? devicePage.value.label : PAGE_LABELS[page];
  const toggle = () => {
    const visiblePages = active
      ? prefs.value.visiblePages.filter((item) => item !== page)
      : PANEL_PAGES.filter((item) => item === page || prefs.value.visiblePages.includes(item));
    setPref('visiblePages', visiblePages);
  };

  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={toggle}
      ariaPressed={active}
      ariaLabel={`${label} ${active ? 'visible' : 'hidden'}`}
    >
      <span class="truncate">{label}</span>
      <span class="settings-page-state">{active ? 'On' : 'Off'}</span>
    </Pressable>
  );
}

/** Whether this panel has one playback device. */
function DeviceShownToggle({ device, all }: { device: PlaybackDevice; all: string[] }) {
  const active = deviceShown(device.key);
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={() => setPref('shownDevices', shownDevicesAfter(prefs.value.shownDevices, all, device.key))}
      ariaPressed={active}
      ariaLabel={`${device.name} ${active ? 'shown' : 'hidden'}`}
    >
      <span class="truncate">{device.name}</span>
      <span class="settings-page-state">{active ? 'On' : 'Off'}</span>
    </Pressable>
  );
}

/** One device's on/off switch. Shared by every panel — see setDeviceEnabled. */
function DeviceToggle({
  id,
  name,
  enabled,
  kind,
}: {
  id: string;
  name: string;
  enabled: boolean;
  kind: 'roomos' | 'display';
}) {
  return (
    <Pressable
      class={enabled ? 'settings-page is-active' : 'settings-page'}
      onPress={() => setDeviceEnabled(id, !enabled, kind)}
      ariaPressed={enabled}
      ariaLabel={`${name} ${enabled ? 'on' : 'off'}`}
    >
      <span>{name}</span>
      <span class="settings-page-state">{enabled ? 'On' : 'Off'}</span>
    </Pressable>
  );
}

/**
 * One overlay switch: this line, on this view.
 *
 * Taken from the shared list rather than spelled out, so a preference added
 * to the protocol and forgotten here is a type error rather than a switch
 * that quietly does not exist.
 */
type OverlayPref = (typeof BOOLEAN_PREFS)[number];

function OverlayToggle({
  pref,
  what,
  label,
}: {
  pref: OverlayPref;
  /** Named for the screen reader: "Home time hidden" says more than "Home". */
  what: string;
  label: string;
}) {
  const active = prefs.value[pref];
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={() => setPref(pref, !active)}
      ariaPressed={active}
      ariaLabel={`${label} ${what} ${active ? 'visible' : 'hidden'}`}
    >
      <span>{label}</span>
      <span class="settings-page-state">{active ? 'On' : 'Off'}</span>
    </Pressable>
  );
}

/**
 * One option in the side-card picker.
 *
 * This screen is otherwise deliberately read-only — the RoomOS soft keyboard
 * has no numeric, date or colour modes and Cisco's own guidance is that it
 * "does not encourage a lot of text input" (docs/ROOMOS.md §6). A two-way
 * choice made by tapping is the one kind of setting that belongs on the
 * device rather than in the YAML.
 */
function SegItem({ value, label }: { value: PanelPrefs['homeSide']; label: string }) {
  const active = prefs.value.homeSide === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('homeSide', value)}
      ariaPressed={active}
      ariaLabel={label}
    >
      {label}
    </Pressable>
  );
}

/** One option in the theme picker. Same shape as the two pickers either side. */
function LookItem({ value, label }: { value: PanelPrefs['look']; label: string }) {
  const active = prefs.value.look === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('look', value)}
      ariaPressed={active}
      ariaLabel={`Look: ${label}`}
    >
      {label}
    </Pressable>
  );
}

/**
 * One scene in the picker: a picture of it, and its name.
 *
 * The picture is this panel's own part, in the tone on screen now, so what
 * is pressed is what appears. A picture and not a word because five names
 * for five landscapes tell nobody which one has the lighthouse.
 */
function SceneItem({ scene }: { scene: BackdropScene }) {
  const active = prefs.value.backdropScene === scene;
  return (
    <Pressable
      class={active ? 'scene-thumb is-active' : 'scene-thumb'}
      onPress={() => setPref('backdropScene', scene)}
      ariaPressed={active}
      ariaLabel={`Scene: ${SCENE_LABELS[scene]}`}
    >
      <Scene scene={scene} tone={theme.value} slot={prefs.value.backdropSlot} />
      <span>{SCENE_LABELS[scene]}</span>
    </Pressable>
  );
}

/** Where this panel stands in a row of four, for the landscape. */
function SlotItem({ value, label }: { value: PanelPrefs['backdropSlot']; label: string }) {
  const active = prefs.value.backdropSlot === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('backdropSlot', value)}
      ariaPressed={active}
      ariaLabel={value === 'solo' ? 'Position: on its own' : `Position: ${label} of 4`}
    >
      {label}
    </Pressable>
  );
}

function ThemeItem({ value, label }: { value: PanelPrefs['theme']; label: string }) {
  const active = prefs.value.theme === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('theme', value)}
      ariaPressed={active}
      ariaLabel={`Theme: ${label}`}
    >
      {label}
    </Pressable>
  );
}

/** "7 AM" / "07:00", in the clock style the panel is configured for. */
function hourLabel(hour: number): string {
  if (ui.value.clock !== '12h') return `${String(hour).padStart(2, '0')}:00`;
  return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
}

/**
 * One option in the screensaver picker.
 *
 * Separate from `SegItem` rather than generic over the key: two components of
 * six lines each read better than one with a type parameter, and the two
 * pickers are free to diverge.
 */
function SaverItem({
  value,
  label,
}: {
  value: PanelPrefs['screensaverMode'];
  label: string;
}) {
  const active = prefs.value.screensaverMode === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('screensaverMode', value)}
      ariaPressed={active}
      ariaLabel={`Screensaver: ${label}`}
    >
      {label}
    </Pressable>
  );
}

function Row({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div class="rows-row">
      <span class="rows-key">{k}</span>
      <span class="rows-val" data-tone={tone}>
        {v}
      </span>
    </div>
  );
}

function tone(state: string | undefined): string | undefined {
  if (state === 'connected') return 'ok';
  if (state === 'connecting') return 'warn';
  if (state === 'disconnected') return 'danger';
  return undefined;
}

/** Flags a device older than our build target, which would explain oddities. */
function chromeTone(version: string | null): string | undefined {
  if (!version) return undefined;
  const major = Number.parseInt(version, 10);
  if (!Number.isFinite(major)) return undefined;
  return major < 102 ? 'warn' : 'ok';
}

function rootFontSize(): string {
  return getComputedStyle(document.documentElement).fontSize;
}

function secs(n: number): string {
  if (n <= 0) return 'disabled';
  if (n < 60) return `${n} s`;
  const m = Math.floor(n / 60);
  const s = n % 60;
  return s === 0 ? `${m} min` : `${m} min ${s} s`;
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
