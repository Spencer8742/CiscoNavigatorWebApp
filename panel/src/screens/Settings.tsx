import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { config, controlPages, ui } from '~/config/index.ts';
import {
  controlPageShown,
  controlsPage,
  devicePage,
  deviceShown,
  health,
  linkStatus,
  playbackDevices,
  prefs,
  roomModeRoom,
  shownDevicesAfter,
  socketState,
  type PlaybackDevice,
  route,
  visiblePagesAfter,
} from '~/state/ui.ts';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { DeviceSettings } from '~/components/DeviceSettings.tsx';
import { NotificationSettings } from '~/components/NotificationSettings.tsx';
import { PlexSettings } from '~/components/PlexSettings.tsx';
import { PanelSettings } from '~/components/PanelSettings.tsx';
import { RoomSettings, RoomSetup, roomSetupStep } from '~/components/RoomSetup.tsx';
import { RoomEditor, RoomsSettings, roomEditing } from '~/components/RoomEditor.tsx';
import { reloadAllPanels, setDeviceEnabled, setPref } from '~/net/socket.ts';
import { getPanelId, isSetup, reloadPanel } from '~/net/auth.ts';
import { panelLabel, panelList } from '~/state/setup.ts';
import { pushStatus } from '~/net/push.ts';
import {
  BACKDROP_SCENES,
  BOOLEAN_PREFS,
  PANEL_PAGES,
  THEME_DAY_HOURS,
  type BackdropScene,
  type PanelPage,
  type PanelPrefs,
  type PanelSummary,
} from '@shared/protocol.ts';
import { Scene } from '~/components/Backdrop.tsx';
import { SCENE_LABELS } from '~/lib/scenes.ts';
import { theme } from '~/state/theme.ts';
import { entityCount } from '~/state/entities.ts';
import { plexHome, plexTargetName } from '~/state/plex.ts';
import { zunoEnabled } from '~/state/zuno.ts';
import { speakers } from '~/state/selectors.ts';
import { formatRelative } from '~/lib/format.ts';
import { deviceInfo, heapInfo } from '~/lib/device.ts';

/**
 * Settings and on-device diagnostics.
 *
 * Tap-only display preferences live here. Settings that need text input stay
 * in `config/dashboard.yaml`, where a real keyboard exists and changes can be
 * version-controlled — with three exceptions, each a name and a search box
 * and nothing more: a new panel (components/PanelSettings.tsx), a device
 * (components/DeviceSettings.tsx), which the server finds by itself, and a
 * room (components/RoomEditor.tsx), whose things are chosen from a list the
 * server reads out of Home Assistant.
 *
 * What this screen IS for: answering "why isn't it working?" while standing
 * in front of the panel. The viewport readout in particular is the fastest
 * way to confirm the CSS dimensions RoomOS actually hands us — a figure Cisco
 * does not publish for the Navigator, which is why the whole layout is fluid.
 *
 * One part at a time. This was a single list of everything, twenty headings
 * and a paragraph under each: ten screens of it on a Navigator, and the one
 * switch somebody came for somewhere in the middle. The parts are now named
 * down the side (across the top on a phone) and only the chosen one is drawn
 * beside them, each about a screen long; what a group of switches means is
 * behind the key at the end of its heading (`SettingsSection`).
 */

type SettingsTab = 'look' | 'idle' | 'pages' | 'rooms' | 'room' | 'devices' | 'plex' | 'notify' | 'panels' | 'status';

interface TabSpec {
  id: SettingsTab;
  label: string;
  icon: string;
  /** Something in this part wants looking at: said aloud, and drawn as a dot. */
  flag?: { says: string; tone: 'warn' | 'danger' };
}

/**
 * Which part is open. Kept while the panel runs rather than reset each time
 * the screen is opened: setting up an idle screen is a walk to Home and back
 * a few times over, and each return should be to the switches, not to the
 * first part of the list.
 */
const settingsTab = signal<SettingsTab>('look');

/** Open Settings on the list of panels, from wherever this is. */
export function showPanels(): void {
  settingsTab.value = 'panels';
  route.value = 'settings';
}

/**
 * The panel being set up from here, as the backend lists it — or undefined
 * on a panel that is simply itself, and until the list has arrived.
 */
function remotePanel(): PanelSummary | undefined {
  if (!isSetup()) return undefined;
  const id = getPanelId();
  return panelList.value?.find((panel) => panel.id === id);
}

export function Settings() {
  const h = health.value;
  const dev = deviceInfo();
  const plex = h?.plex === true;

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
  const link = linkStatus.value;

  // A part with nothing in it is not listed. Notifications are a device's
  // own: a wall panel is the screen rather than something to notify, and
  // permission to notify can only be given on the device itself, so neither
  // RoomOS nor a browser setting another panel up has the part at all.
  const notify = !isSetup() && pushStatus.value !== 'unsupported';

  const tabs: TabSpec[] = [
    { id: 'look', label: 'Appearance', icon: 'sun' },
    { id: 'idle', label: 'Home & idle', icon: 'clock' },
    { id: 'pages', label: 'Pages', icon: 'grid' },
    // The house's rooms, added and changed here; see components/RoomEditor.tsx.
    { id: 'rooms', label: 'Rooms', icon: 'rooms' },
    // One room's panel rather than a set of pages; see components/RoomSetup.tsx.
    { id: 'room', label: 'Room mode', icon: 'sofa' },
    { id: 'devices', label: 'Devices', icon: 'tv' },
    ...(plex ? [{ id: 'plex' as const, label: 'Plex', icon: 'plex' }] : []),
    ...(notify ? [{ id: 'notify' as const, label: 'Notifications', icon: 'bell' }] : []),
    // Every panel, and the way in to set one up from here. A browser's part:
    // see components/PanelSettings.tsx for why a RoomOS device has none.
    ...(dev.isRoomOS ? [] : [{ id: 'panels' as const, label: 'Panels', icon: 'desktop' }]),
    {
      id: 'status',
      label: 'Status',
      icon: 'link',
      // The reload key and the connection rows are no longer on the way past,
      // so the part that holds them says when it has something to show.
      ...(stale
        ? { flag: { says: 'update available', tone: 'warn' as const } }
        : link !== 'connected'
          ? { flag: { says: link, tone: link === 'disconnected' ? ('danger' as const) : ('warn' as const) } }
          : {}),
    },
  ];
  // A part that has gone — Plex taken out of the config — is the first one.
  const tab = tabs.find((entry) => entry.id === settingsTab.value)?.id ?? 'look';

  // On a phone the parts are a strip that scrolls sideways, and the one that
  // is open may be the one off its end: coming back to Settings on Status
  // would otherwise show a strip with nothing lit.
  const strip = useRef<HTMLElement>(null);
  useEffect(() => {
    strip.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  // The room setup is a question at a time, and takes the whole screen while
  // it is open: the other parts of Settings are not what is being asked.
  if (roomSetupStep.value !== null) return <RoomSetup />;
  // So does a room being edited: the room and what could go in it, side by side.
  if (roomEditing.value !== null) return <RoomEditor key={roomEditing.value.room ?? ''} />;

  return (
    <div class="screen screen-enter">
      <div class="screen-head">
        <h1 class="screen-title">Settings</h1>
        <span class="screen-sub">{__APP_VERSION__}</span>
      </div>

      <div class="settings-split">
        <nav ref={strip} class="settings-tabs" aria-label="Settings">
          {tabs.map((entry) => (
            <Pressable
              key={entry.id}
              class={entry.id === tab ? 'settings-tab is-active' : 'settings-tab'}
              onPress={() => {
                settingsTab.value = entry.id;
              }}
              ariaPressed={entry.id === tab}
              ariaLabel={`${entry.label} settings${entry.flag ? `, ${entry.flag.says}` : ''}`}
            >
              <Icon name={entry.icon} size="1.3rem" weight={1.8} />
              <span class="truncate">{entry.label}</span>
              {entry.flag ? <span class="settings-tab-flag" data-tone={entry.flag.tone} /> : null}
            </Pressable>
          ))}
        </nav>

        {/* Keyed, so each part is its own list and opens at its top. */}
        <div key={tab} class="screen-body settings-pane scroll">
          {tab === 'look' ? (
            <LookPane />
          ) : tab === 'idle' ? (
            <IdlePane plex={plex} />
          ) : tab === 'pages' ? (
            <PagesPane plex={plex} />
          ) : tab === 'rooms' ? (
            <RoomsSettings />
          ) : tab === 'room' ? (
            <RoomSettings />
          ) : tab === 'devices' ? (
            <DevicesPane plex={plex} />
          ) : tab === 'plex' ? (
            <PlexSettings />
          ) : tab === 'notify' ? (
            <NotificationSettings />
          ) : tab === 'panels' ? (
            <PanelSettings />
          ) : (
            <StatusPane stale={stale} />
          )}
        </div>
      </div>
    </div>
  );
}

/** The look, the theme, and the landscape behind them. */
function LookPane() {
  const ambient = prefs.value.look === 'ambient';
  /* The landscape is the Ambient backdrop and it is the `landscape`
     screensaver, which either look can have. Which scene, and which part of
     it, are asked wherever one of the two will draw it. */
  const landscape = ambient || prefs.value.screensaverMode === 'landscape';

  return (
    <>
      <Section
        title="Look and theme"
        help={
          <p>
            <strong>Auto</strong> is light from {hourLabel(THEME_DAY_HOURS.from)} to{' '}
            {hourLabel(THEME_DAY_HOURS.until)} and dark overnight, on this panel's clock — it is
            showing <strong>{theme.value}</strong> now.
            {ambient
              ? ' In Ambient the theme is also the time of day in the picture: light is the scene by day, dark the same scene at dusk.'
              : ' The photo and Now Playing screensavers stay dark either way.'}
          </p>
        }
      >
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
      </Section>

      {landscape ? (
        <Section
          title="Scene"
          help={
            <p>
              {ambient ? (
                <>
                  <strong>Ambient</strong> puts one landscape behind every screen.{' '}
                </>
              ) : null}
              Each scene is four panels wide. Panels standing in a row each show their own part of
              it: set <strong>Position</strong> to where this panel stands, counting from the left,
              and give every panel in the row the same scene, and the view runs on from one to the
              next whatever each is showing. A panel <strong>on its own</strong> gets the third
              part, where the sun is. The pictures are this panel's part.
            </p>
          }
        >
          <div class="scene-picker" role="group" aria-label="Scene">
            {BACKDROP_SCENES.map((scene) => (
              <SceneItem key={scene} scene={scene} />
            ))}
          </div>
        </Section>
      ) : null}
    </>
  );
}

/** What Home has beside Favorites, what the panel idles on, and what is written over both. */
function IdlePane({ plex }: { plex: boolean }) {
  return (
    <>
      <Section
        title="Home screen"
        help={
          <p>
            What fills the space beside Favorites. <strong>Now Playing</strong> shows the photo
            instead whenever nothing is playing, so the panel never has a hole in it. Stored on the
            server, because RoomOS clears the browser's storage nightly.
          </p>
        }
      >
        <div class="rows">
          <div class="rows-row">
            <span class="rows-key">Side card</span>
            <div class="segmented" role="group" aria-label="Home side card">
              <SegItem value="media" label="Now Playing" />
              <SegItem value="photos" label="Photos" />
            </div>
          </div>
        </div>
      </Section>

      <Section
        title="Screensaver"
        help={
          <p>
            What the panel shows once it goes idle. <strong>Photos</strong> is the slideshow and
            nothing else — the current track never appears. <strong>Music</strong> gives the whole
            screen to the album art while something is playing, and falls back to the slideshow
            when nothing is. <strong>Both</strong> keeps the slideshow up and puts the track in a
            corner while it plays. <strong>Landscape</strong> is the drawn scene chosen under
            Appearance and nothing else: no photos and no track, and a row of panels idles as one
            view.
            {plex ? (
              <>
                {' '}A film or a show playing in this panel's room counts as something playing, and
                comes before music: its poster in <strong>Music</strong>, its title in the corner in{' '}
                <strong>Both</strong>. The switch for that is under Plex.
              </>
            ) : null}
          </p>
        }
      >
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
      </Section>

      <WatchDimSection />

      {/* Three groups of switches that were the same switch three times: one
          line of a full-screen view, on or off. As a grid they are one group
          the size of a single one, and a column reads down as one view. */}
      <Section
        title="Clock, date, weather and timer"
        help={
          <>
            <p>
              Hide the time, the date under it and the weather independently on each full-screen
              view. The landscape screensaver follows the photo screensaver's switches. Now Playing
              has never drawn the weather, so it has no switch for it.
            </p>
            <p>
              The weather needs a <code>weather:</code> entity in dashboard.yaml to show anything
              in the first place. The photo screensaver also honours its own{' '}
              <code>overlays:</code> settings, so a line turned off there stays off whatever is
              chosen here.
            </p>
            <p>
              Timer is the key on Home that sets a timer by hand. It has no switch for the idle
              views: a countdown is only drawn there while a timer is running, and it is always
              drawn then.
            </p>
          </>
        }
      >
        <div class="settings-matrix" role="group" aria-label="Clock, date, weather and timer visibility">
          <span />
          <span class="settings-matrix-col">Home</span>
          <span class="settings-matrix-col">Now Playing</span>
          <span class="settings-matrix-col">Photo screensaver</span>

          <span class="settings-matrix-row">Time</span>
          <OverlayToggle pref="homeTime" what="time" label="Home" bare />
          <OverlayToggle pref="nowPlayingScreensaverTime" what="time" label="Now Playing" bare />
          <OverlayToggle pref="photoScreensaverTime" what="time" label="Photo screensaver" bare />

          <span class="settings-matrix-row">Date</span>
          <OverlayToggle pref="homeDate" what="date" label="Home" bare />
          <OverlayToggle pref="nowPlayingScreensaverDate" what="date" label="Now Playing" bare />
          <OverlayToggle pref="photoScreensaverDate" what="date" label="Photo screensaver" bare />

          <span class="settings-matrix-row">Weather</span>
          <OverlayToggle pref="homeWeather" what="weather" label="Home" bare />
          {/* No Now Playing entry: that view has never drawn weather, and a
              switch for something nothing renders is worse than a missing one
              because it looks like it works. */}
          <span />
          <OverlayToggle pref="photoScreensaverWeather" what="weather" label="Photo screensaver" bare />

          <span class="settings-matrix-row">Timer</span>
          <OverlayToggle pref="homeTimer" what="timer key" label="Home" bare />
          {/* Nothing to switch on the idle views: a countdown there is not
              furniture, it is a timer somebody set, and hiding it would hide
              the one thing they are looking at the panel for. */}
          <span />
          <span />
        </div>
      </Section>
    </>
  );
}

/** Which pages the panel has, and how it behaves as a panel. */
function PagesPane({ plex }: { plex: boolean }) {
  const arranged = Object.keys(prefs.value.pageLayouts).length;
  const panel = getPanelId();
  const room = roomModeRoom.value;
  const controls = controlPages.value;
  // A page the backend has nothing behind is not one to switch on.
  const offered = PANEL_PAGES.filter((page) => (page !== 'plex' || plex) && (page !== 'zuno' || zunoEnabled.value));

  return (
    <>
      {/* The switches below still work and are still kept; they are just not
          what the panel is showing, and a switch that appears to do nothing
          needs saying. */}
      {room ? (
        <div class="settings-note">
          This panel is in room mode, so it shows <strong>{room.name}</strong> in place of these
          pages. They are kept as they are, for when room mode is turned off.
        </div>
      ) : null}
      <Section
        title="Visible pages"
        help={
          <p>
            Choose which pages appear in the navigation bar. Leaving one page visible hides the bar
            entirely and gives its space back to the screen.
          </p>
        }
      >
        <div class="settings-page-grid" role="group" aria-label="Visible pages">
          {offered.map((page) => (
            <PageToggle key={page} page={page} offered={offered} />
          ))}
        </div>
      </Section>

      {/* One page is not a choice: there is nothing to keep a panel to. */}
      {controls.length > 1 ? (
        <Section
          title="Controls pages on this panel"
          help={
            <>
              <p>
                Which pages of Controls this panel has. A page switched off here is gone from this
                panel: off the strip across the top of Controls, off the dock, and not somewhere a
                notification or a restart can bring it back to. Each panel keeps its own choice, and
                the pages themselves are untouched for every other panel.
              </p>
              <p>
                <strong>To keep a panel to one device</strong> — a Navigator beside a Desk Pro, say —
                leave that page on here and <strong>Controls</strong> the only one on under Visible
                pages. The panel is then that page and nothing else: no strip of pages, no
                navigation bar, nowhere to wander to. Turn <strong>Show Settings</strong> off as
                well and it is full screen from then on, without the full-screen key, and the
                only way out is the press-and-hold described below.
              </p>
            </>
          }
        >
          <div class="settings-page-grid" role="group" aria-label="Controls pages">
            {controls.map((page) => (
              <ControlPageToggle key={page.id} id={page.id} name={page.name} all={controls.map((p) => p.id)} />
            ))}
          </div>
          {/* Every page off takes Controls out of the navigation, and a switch
              that makes another switch do nothing needs saying. */}
          {controls.some((page) => controlPageShown(page.id)) ? null : (
            <p class="settings-note">
              With every page off, this panel has no Controls page at all, whatever Visible pages
              says.
            </p>
          )}
        </Section>
      ) : null}

      <Section
        title="This panel"
        help={
          <>
            <p>
              <strong>Remember page.</strong> Come back to where this panel was last left after a
              restart, instead of starting on Home — including which room was open and which page
              of Controls. Each panel remembers its own. Settings and any open panel are never
              remembered.
            </p>
            <p>
              <strong>Layout editing.</strong> Rearrange any page by hand. With this on, open this
              panel's own address{panel ? <> (the one ending <code>?panel={panel}</code>)</> : null}{' '}
              in Chrome on a computer and press <strong>Edit layout</strong> on a page: drag an
              element to move it, drag a corner or a side to change its shape — text stays the same
              size (hold Shift to scale the whole thing, text included) — and Save. Elements pull
              onto nearby grid lines and each other's edges; hold Alt, or turn Snap off, to place
              them freely. On a Controls page, <strong>Add key</strong> puts a new key on it — any
              input or power setting of a television, display or Cisco device, a key light, an
              Apple TV key, a scene or light on the dashboard, or a key from another page — and the
              ✕ on an added key takes it off again. This panel picks the new layout up straight
              away. The button never appears on the Navigator itself.
              {arranged > 0 ? (
                <>
                  {' '}
                  {arranged === 1 ? '1 page is arranged' : `${arranged} pages are arranged`} on this
                  panel; <strong>Reset page</strong> in the editor puts one back.
                </>
              ) : null}
            </p>
            <p>
              <strong>Show Settings.</strong> Turn this off once the panel is set up the way you
              want it, and Settings leaves the navigation — so nobody walking past can change it.
              The way back in cannot be turned off, and it is the only one, so it is worth trying
              once before you rely on it.
            </p>
          </>
        }
      >
        <div class="settings-page-grid" role="group" aria-label="This panel">
          <OverlayToggle pref="rememberPage" what="last place" label="Remember page" />
          <OverlayToggle pref="layoutEditing" what="layout editor" label="Layout editing" />
          <OverlayToggle pref="showSettings" what="settings menu" label="Show Settings" />
        </div>
        {/* Not behind the key: it is the only way back, and it has to have
            been read before the switch above it is turned off. */}
        <p class="settings-note">
          With <strong>Show Settings</strong> off, press and hold the top-right corner of the screen
          for two seconds to get back in.
        </p>
      </Section>
    </>
  );
}

/** What this panel plays to, what the house has switched on, and the meeting prompt. */
function DevicesPane({ plex }: { plex: boolean }) {
  const cfg = config.value;
  const devices = playbackDevices.value;

  return (
    <>
      {/* First, and whether or not there is one of a kind yet: this is where
          the first one comes from. */}
      <DeviceSettings />

      {devices.length > 0 ? (
        <Section
          title="Playback devices on this panel"
          help={
            <p>
              Which Apple TVs this panel has. They share one page in the navigation — named after
              the device when there is only one — and a device switched off here is gone from this
              panel altogether: off that page, and not somewhere Plex offers to play, move things
              to, or show as a room. So a panel in the living room can be given the Living Room and
              nothing else, and one in the office all of them. Each panel keeps its own choice.
              {plex ? (
                <>
                  {' '}<strong>Other Plex players</strong> is everything not listed here — Plex HTPC
                  on a computer, a phone, a tablet, a television's own Plex app; switch it off as
                  well to keep a room's panel to that room.
                </>
              ) : null}
            </p>
          }
        >
          <div class="settings-page-grid" role="group" aria-label="Playback devices">
            {devices.map((device) => (
              <DeviceShownToggle key={device.key} device={device} all={devices.map((d) => d.key)} />
            ))}
            {plex ? (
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
        </Section>
      ) : null}

      {cfg.controls.appleTvs.length > 0 ? (
        <Section
          title="Apple TV remote on this panel"
          help={
            <p>
              The remote moves around the Apple TV with <strong>four arrows and OK</strong>: one
              press is one step, and a held arrow keeps stepping. <strong>Swipe pad</strong> swaps
              them for a pad you swipe across, as on Apple's own remote. It is quicker over a long
              list on a screen that follows a finger smoothly, a phone or a tablet, and hard to
              place on one that does not, which is why a wall panel starts with the arrows. Each
              panel keeps its own choice.
            </p>
          }
        >
          <div class="settings-page-grid" role="group" aria-label="Apple TV remote">
            <Pressable
              class={prefs.value.appleTvSwipePad ? 'settings-page is-active' : 'settings-page'}
              onPress={() => setPref('appleTvSwipePad', !prefs.value.appleTvSwipePad)}
              ariaPressed={prefs.value.appleTvSwipePad}
              ariaLabel={`Swipe pad ${prefs.value.appleTvSwipePad ? 'on' : 'off'}`}
            >
              <span class="truncate">Swipe pad</span>
              <span class="settings-page-state">{prefs.value.appleTvSwipePad ? 'On' : 'Off'}</span>
            </Pressable>
          </div>
        </Section>
      ) : null}

      {cfg.controls.roomos.length + cfg.controls.displays.length > 0 ? (
        <Section
          title="Devices in use, on every panel"
          help={
            <p>
              Turn a device <strong>Off</strong> while it is out of use — a Desk Pro swapped out for
              another screen, or a monitor that is away. The panel stops connecting to it, and its
              tile, card and key steps leave every page; a page with nothing else on it is hidden,
              and a key that also drives other things keeps doing those. Applies to every panel,
              and turning it back on puts everything back.
            </p>
          }
        >
          <div class="settings-page-grid" role="group" aria-label="Devices">
            {cfg.controls.roomos.map((dev) => (
              <DeviceToggle key={`roomos:${dev.id}`} id={dev.id} name={dev.name} enabled={dev.enabled} kind="roomos" />
            ))}
            {cfg.controls.displays.map((dev) => (
              <DeviceToggle key={`display:${dev.id}`} id={dev.id} name={dev.name} enabled={dev.enabled} kind="display" />
            ))}
          </div>
        </Section>
      ) : null}

      <Section
        title="Meetings"
        help={
          <p>
            The <strong>meeting about to start</strong> prompt for a Desk Pro or other RoomOS device
            normally appears only on that device's Controls page. Turn this on and it breaks
            through whatever is showing — any page, and the screensaver — from five minutes before
            the meeting until it is joined, dismissed or over.
          </p>
        }
      >
        <div class="settings-page-grid" role="group" aria-label="Meeting prompt">
          <OverlayToggle pref="meetingPromptEverywhere" what="meeting prompt" label="Show over every screen" />
        </div>
      </Section>
    </>
  );
}

/**
 * What is connected, what is running, and what the device says about itself.
 *
 * Nothing here is pressed but the two reload keys, so the rows are as tight
 * as text allows and stand in two columns where there is the width.
 */
function StatusPane({ stale }: { stale: boolean }) {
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
  const dev = deviceInfo();
  const backendVersion = h?.version;
  // Setting a panel up from elsewhere: this browser's screen and engine are
  // not the panel's, so what the panel last said of itself stands in for them.
  const setup = isSetup();
  const remote = remotePanel();

  return (
    <div class="settings-cols">
      {setup ? (
        <Section title={getPanelId() === null ? 'Shared settings' : 'The panel'}>
          <div class="rows">
            <Row k="Setting up" v={panelLabel(getPanelId())} />
            {getPanelId() === null ? (
              <Row k="Panels without a name" v={remote ? `${remote.online} connected` : '—'} />
            ) : (
              <Row
                k="Connected"
                v={!remote ? '—' : remote.online === 0 ? 'no' : remote.online === 1 ? 'yes' : `yes, in ${remote.online} places`}
                tone={remote && remote.online > 0 ? 'ok' : undefined}
              />
            )}
            {remote?.about ? (
              <>
                <Row
                  k="Device"
                  v={
                    remote.about.device === 'navigator'
                      ? (remote.about.model ?? 'Room Navigator')
                      : remote.about.device === 'roomos'
                        ? (remote.about.model ?? 'RoomOS device')
                        : 'Browser'
                  }
                />
                <Row k="Viewport (CSS px)" v={`${remote.about.width} × ${remote.about.height}`} />
                <Row
                  k="It is running"
                  v={remote.about.version || '—'}
                  tone={backendVersion && remote.about.version !== backendVersion ? 'warn' : undefined}
                />
              </>
            ) : null}
          </div>
        </Section>
      ) : null}

      <Section title="Connection">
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
              on this screen are changing. Worth stating: the panels are
              identical to look at, and "Shared" versus a name is the
              difference between a tap that changes one wall and one that
              changes all of them. */}
          {setup ? null : <Row k="This panel" v={getPanelId() ?? 'Shared (no id)'} />}
        </div>
      </Section>

      <Section title="Version">
        <div class="rows">
          <Row k={setup ? 'This browser is running' : 'This panel is running'} v={__APP_VERSION__} />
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
      </Section>

      <Section
        title="Dashboard"
        help={
          <p>
            Configuration is edited in <code>config/dashboard.yaml</code> on the server and
            hot-reloads here. See <code>docs/DEPLOYMENT.md</code> for on-device debugging with
            remote Chrome DevTools.
          </p>
        }
      >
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
      </Section>

      <Section title={setup ? "This browser's display" : 'Display'}>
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
      </Section>

      <Section title={setup ? 'This browser' : 'Device'}>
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
      </Section>

      <Section title="User agent">
        <div class="rows">
          <div class="rows-row settings-ua">{navigator.userAgent}</div>
        </div>
      </Section>
    </div>
  );
}

const PAGE_LABELS: Record<PanelPage, string> = {
  home: 'Home',
  rooms: 'Rooms',
  controls: 'Controls',
  'apple-tv': 'Apple TV',
  plex: 'Plex',
  zuno: 'Zuno',
  media: 'Media',
  photos: 'Photos',
};

function PageToggle({ page, offered }: {
  page: PanelPage;
  /** Every page there is a switch for: what is stored depends on how many of them are left on. */
  offered: readonly PanelPage[];
}) {
  const active = prefs.value.visiblePages.includes(page);
  // The device page goes by the name it has in the navigation, which is the
  // device's own on a panel that was given one. Controls likewise, on a
  // panel that was given one page of it.
  const label =
    page === 'apple-tv' ? devicePage.value.label
    : page === 'controls' ? controlsPage.value.label
    : PAGE_LABELS[page];
  const toggle = () => setPref('visiblePages', visiblePagesAfter(prefs.value.visiblePages, offered, page));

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

/** Whether this panel has one of the pages of Controls. */
function ControlPageToggle({ id, name, all }: { id: string; name: string; all: string[] }) {
  const active = controlPageShown(id);
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      // The same list rule as the playback devices: every page on is stored
      // as no list, so a page added to the config later arrives switched on.
      onPress={() => setPref('shownControlPages', shownDevicesAfter(prefs.value.shownControlPages, all, id))}
      ariaPressed={active}
      ariaLabel={`${name} ${active ? 'shown' : 'hidden'}`}
    >
      <span class="truncate">{name}</span>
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
  bare = false,
}: {
  pref: OverlayPref;
  /** Named for the screen reader: "Home time hidden" says more than "Home". */
  what: string;
  label: string;
  /** In the grid, where the column and the row are the label: only On or Off is drawn. */
  bare?: boolean;
}) {
  const active = prefs.value[pref];
  return (
    <Pressable
      class={active ? 'settings-page is-active' : 'settings-page'}
      onPress={() => setPref(pref, !active)}
      ariaPressed={active}
      ariaLabel={`${label} ${what} ${active ? 'visible' : 'hidden'}`}
    >
      {bare ? null : <span>{label}</span>}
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

/**
 * How far this panel turns its screen down while its room's television
 * plays (state/dim.ts).
 *
 * Says which television, because that is the thing that goes wrong: a panel
 * that was never told its room works one out, and a panel dimming for the
 * film in the next room is a fault somebody would look for everywhere but
 * here. A panel with no television to follow says that instead, and keeps
 * the keys: the setting is still the panel's, and a television may be
 * chosen for it tomorrow.
 */
function WatchDimSection() {
  const level = prefs.value.watchDim;
  const tv = plexTargetName(plexHome.value);
  return (
    <Section
      title="While the TV is playing"
      help={
        <>
          <p>
            Turns this panel's screen down while something is playing on the television in its
            room, so it is not the brightest thing beside the sofa. It dims a few seconds after it
            was last touched, and comes back when the film is paused or stops.
          </p>
          <p>
            Touch it and it lights at once. That first touch only lights it: nothing is pressed.{' '}
            <strong>Dim</strong> can still be read, <strong>Very dim</strong> is a faint glow, and{' '}
            <strong>Black</strong> shows nothing. The screen's own backlight stays on, so black is
            as dark as a black picture. Music does not dim the panel, only the television.
          </p>
        </>
      }
    >
      <div class="rows">
        <div class="rows-row">
          <span class="rows-key">Screen</span>
          <div class="segmented" role="group" aria-label="Screen while the TV is playing">
            <WatchDimItem value="off" label="As it is" />
            <WatchDimItem value="dim" label="Dim" />
            <WatchDimItem value="low" label="Very dim" />
            <WatchDimItem value="black" label="Black" />
          </div>
        </div>
      </div>
      {tv === null ? (
        <p class="settings-note">
          This panel has no television to follow yet. Give it one in the Room mode setup, or under
          Plex as the room this panel is in.
        </p>
      ) : level !== 'off' ? (
        <p class="settings-note">
          Following <strong>{tv}</strong>. If that is not the television in this panel's room,
          choose the right one in the Room mode setup, or under Plex.
        </p>
      ) : null}
    </Section>
  );
}

function WatchDimItem({ value, label }: { value: PanelPrefs['watchDim']; label: string }) {
  const active = prefs.value.watchDim === value;
  return (
    <Pressable
      class={active ? 'seg-item is-active' : 'seg-item'}
      onPress={() => setPref('watchDim', value)}
      ariaPressed={active}
      ariaLabel={`Screen while the TV is playing: ${label}`}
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
