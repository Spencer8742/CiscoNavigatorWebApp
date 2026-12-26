import { computed } from '@preact/signals';
import { hasIcon, Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { controlPages, ui } from '~/config/index.ts';
import { deviceInfo } from '~/lib/device.ts';
import {
  activeDevice,
  controlPage,
  linkStatus,
  markActivity,
  narrow,
  navHidden,
  navItems,
  navigate,
  openAssistAndListen,
  openDevice,
  prefs,
  route,
  type PlaybackDevice,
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
      {navItems.value.map(({ route: r, device }) => {
        // A device's screen is the device page showing that device.
        const here = r === active && (!device || device.key === activeDevice.value?.key);
        const label = device ? device.name : LABELS[r];
        return (
          <Pressable
            key={device ? `device:${device.key}` : r}
            class={here ? 'nav-item is-active' : 'nav-item'}
            onPress={() => (device ? openDevice(device.key) : navigate(r))}
            ariaLabel={label}
            ariaPressed={here}
          >
            <span class="nav-item-marker" />
            {device ? (
              <DeviceGlyph device={device} size="1.55rem" weight={here ? 2 : 1.7} />
            ) : (
              <Icon name={ICONS[r]} size="1.55rem" weight={here ? 2 : 1.7} />
            )}
            <span class="nav-item-label">{label}</span>
          </Pressable>
        );
      })}

      {!deviceInfo().isRoomNavigator ? (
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
 * Two letters to tell one television from another: the initials of a name of
 * several words ("Living Room" is LR), the start of a name of one ("Office"
 * is Of).
 */
export function deviceMonogram(name: string): string {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (words.length === 0) return '';
  const letters = words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : (words[0] ?? '').slice(0, 2);
  return letters.charAt(0).toUpperCase() + (words.length > 1 ? letters.charAt(1).toUpperCase() : letters.charAt(1).toLowerCase());
}

/**
 * A playback device's mark: a screen with its initials on it.
 *
 * In the Ambient dock the icon is the whole label, and three televisions
 * would be three identical icons. A name is too long to print at that size
 * and a number says nothing, so the screen carries the room's initials — a
 * television for an Apple TV, a monitor on its stand for a Mac. Drawn on the
 * same 24-unit grid and with the same stroke as every other icon, so it sits
 * in the dock as one of them.
 */
export function DeviceGlyph({ device, size, weight = 1.7 }: { device: PlaybackDevice; size: string; weight?: number }) {
  const mac = device.kind === 'mac';
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width={weight}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15.5z" />
      <path d={mac ? 'M9 20.5h6M12 17v3.5' : 'M8 20.5h8'} />
      <text
        x="12"
        y="13.3"
        text-anchor="middle"
        fill="currentColor"
        stroke="none"
        font-size="7.2"
        font-weight="700"
        letter-spacing="0.2"
      >
        {deviceMonogram(device.name)}
      </text>
    </svg>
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
