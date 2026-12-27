import { computed } from '@preact/signals';
import { hasIcon, Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { controlPages, ui } from '~/config/index.ts';
import { deviceInfo } from '~/lib/device.ts';
import { isSetup } from '~/net/auth.ts';
import {
  controlPage,
  devicePage,
  linkStatus,
  markActivity,
  narrow,
  navHidden,
  navigate,
  openAssistAndListen,
  prefs,
  roomModeRoom,
  route,
  visibleRoutes,
  type Route,
} from '~/state/ui.ts';

/**
 * Primary navigation.
 *
 * Position is configurable (`ui.navPosition`), defaulting to a LEFT RAIL.
 * The reasoning, for a 10.1" 16:10 panel:
 *
 *  - Vertical space is the scarce resource for card grids at 1280x800. A
 *    5.25rem rail costs ~7% of the width; the equivalent bottom bar costs
 *    ~12% of the height.
 *  - The rail does not move when the RoomOS soft keyboard slides up, which a
 *    bottom bar does — and the keyboard on this device is tall.
 *  - It reads like an appliance rather than a mobile app, which is the target.
 *
 * Set `navPosition: bottom` if the panel is table-mounted and thumb reach
 * matters more; both layouts are first-class and share this component.
 */

const LABELS: Record<Route, string> = {
  home: 'Home',
  rooms: 'Rooms',
  controls: 'Controls',
  'apple-tv': 'Apple TV',
  plex: 'Plex',
  media: 'Media',
  photos: 'Photos',
  settings: 'Settings',
};

const ICONS: Record<Route, string> = {
  home: 'home',
  rooms: 'rooms',
  controls: 'grid',
  'apple-tv': 'tv',
  plex: 'plex',
  media: 'media',
  photos: 'photos',
  settings: 'settings',
};

export function Nav() {
  // A narrow screen overrides the configured position. `navPosition` is
  // describing a preference for a wall panel; on a phone a left rail costs a
  // fifth of the width and cannot fit seven destinations across.
  const pos = narrow.value ? 'bottom' : ui.value.navPosition;
  const active = route.value;
  const status = linkStatus.value;
  const listening = prefs.value.alwaysListening;

  return (
    <nav class="nav" data-pos={pos} aria-label="Primary">
      {visibleRoutes.value.map((r) => {
        // The playback devices are one item, named for what this panel has:
        // the one device it was given, or the set.
        // And in room mode the first item is the room: it is the screen
        // that stands where Home does, and "Home" is not what it is.
        const room = r === 'home' ? roomModeRoom.value : null;
        const label = room ? room.name : r === 'apple-tv' ? devicePage.value.label : LABELS[r];
        const icon = room
          ? hasIcon(room.icon) ? room.icon : 'rooms'
          : r === 'apple-tv' ? devicePage.value.icon : ICONS[r];
        return (
          <Pressable
            key={r}
            class={r === active ? 'nav-item is-active' : 'nav-item'}
            onPress={() => navigate(r)}
            ariaLabel={label}
            ariaPressed={r === active}
          >
            <span class="nav-item-marker" />
            <Icon name={icon} size="1.55rem" weight={r === active ? 2 : 1.7} />
            <span class="nav-item-label">{label}</span>
          </Pressable>
        );
      })}

      {/* Not while setting a panel up from here, where it could only do
          nothing: this computer's microphone is not the panel's. */}
      {!deviceInfo().isRoomNavigator && !isSetup() ? (
        // Disabled, not hidden, when the microphone is off in Settings: a
        // missing button reads as a broken panel, a crossed-out one as a
        // choice somebody made.
        <Pressable
          class="nav-assist p-sm"
          onPress={openAssistAndListen}
          disabled={!listening}
          ariaLabel={listening ? 'Assist' : 'Assist (microphone off in Settings)'}
        >
          <Icon name={listening ? 'mic' : 'micOff'} size="1.45rem" weight={1.9} />
        </Pressable>
      ) : null}

      {/*
        Connection indicator. A dot, not a banner: the link is healthy
        99.9% of the time and a persistent status bar would be permanent
        clutter on a screen this size. When it goes red, Settings has the
        detail.
      */}
      <div
        class="nav-status"
        title={`Connection: ${status}`}
        role="status"
        aria-live="polite"
      >
        <span class="status-dot" data-state={status} />
        <span class="visually-hidden">Connection {status}</span>
      </div>
    </nav>
  );
}

/**
 * Whether the Controls pages are drawn in the dock.
 *
 * Only in the Ambient look, and only on a panel that has nowhere else to go:
 * with one visible page there is no navigation, the dock would be empty, and
 * the page strip across the top of Controls is the only way that panel ever
 * moves. Putting those pages where the navigation would have been gives a
 * panel kept on Controls the same dock as every other panel, and gives the
 * top of the screen back to the picture.
 *
 * A panel with real navigation keeps the strip: one rail cannot be both.
 */
export const pagesDocked = computed(
  () =>
    prefs.value.look === 'ambient' &&
    navHidden.value &&
    route.value === 'controls' &&
    controlPages.value.length > 1 &&
    !narrow.value,
);

/** The Controls pages, as the dock. See `pagesDocked`. */
export function ControlDock() {
  const pages = controlPages.value;
  const active = pages.find((p) => p.id === controlPage.value) ?? pages[0];
  const status = linkStatus.value;
  return (
    <nav class="nav" data-pos={ui.value.navPosition} aria-label="Control pages">
      {pages.map((page) => (
        <Pressable
          key={page.id}
          class={page.id === active?.id ? 'nav-item is-active' : 'nav-item'}
          onPress={() => {
            controlPage.value = page.id;
            markActivity();
          }}
          ariaLabel={page.name}
          ariaPressed={page.id === active?.id}
        >
          <span class="nav-item-marker" />
          <Icon name={hasIcon(page.icon) ? page.icon : 'grid'} size="1.55rem" weight={page.id === active?.id ? 2 : 1.7} />
          <span class="nav-item-label">{page.name}</span>
        </Pressable>
      ))}
      <div class="nav-status" title={`Connection: ${status}`} role="status" aria-live="polite">
        <span class="status-dot" data-state={status} />
        <span class="visually-hidden">Connection {status}</span>
      </div>
    </nav>
  );
}
