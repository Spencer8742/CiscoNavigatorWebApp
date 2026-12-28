/**
 * The shape of `config/dashboard.yaml`, after the server has validated it.
 *
 * Shared verbatim between backend and panel so the two can never drift.
 * The backend is the only thing that parses YAML; the panel receives this
 * already-validated object over the wire.
 */

export type NavPosition = 'left' | 'bottom';
export type ClockFormat = '24h' | '12h';

export interface UiConfig {
  title: string;
  navPosition: NavPosition;
  clock: ClockFormat;
  timezone: string;
  locale: string;
  /** backdrop-filter. Off by default — see docs/ROOMOS.md §2. */
  blur: boolean;
  /** Global animation scale, 0..1. 0 disables all motion. */
  motion: number;
  /** Plain hex. Chromium 102 has no color-mix()/oklch(). */
  accent: string;
}

/**
 * What the photo screensaver draws over the picture.
 *
 * The clock, the date and the weather are NOT here: each is a per-panel
 * switch on the Settings screen instead. They were config once, and a line
 * with two switches — one in a file, one on the wall — is a line that
 * mysteriously will not come back on. The panel wins; see
 * `PanelPrefs.photoScreensaverTime` and its siblings.
 *
 * These two remain config because nothing on the panel toggles them.
 */
export interface IdleOverlays {
  nowPlaying: boolean;
  photoInfo: boolean;
}

export interface IdleConfig {
  /** Seconds of inactivity before the screensaver. 0 disables. */
  timeoutSeconds: number;
  /** Seconds of inactivity before returning to Home. 0 disables. */
  /**
   * How long the Controls screen holds BOTH of the above off. 0 disables the
   * hold, so Controls idles like any other screen.
   *
   * The Controls screen is the one place on the panel that is useful while
   * nobody is touching it: you are in a call, the hang-up and mute keys are
   * on screen, and the panel wandering off to a photo of a beach is the panel
   * being wrong. Everywhere else, going quiet is correct.
   *
   * It is a HOLD rather than an exemption because the panel cannot know when
   * you are finished. RoomOS gives a web page no call state (docs/ROOMOS.md
   * §8), so "stay awake until the call ends" is not available — and a panel
   * left showing a static grid of keys forever is a burn-in risk on a device
   * that runs for months, and never shows photos again. So it holds
   * generously, then resumes normal behaviour.
   */
  controlsHoldSeconds: number;
  overlays: IdleOverlays;
  burnInProtection: boolean;
}

export type ImmichSource =
  | { type: 'random' }
  | { type: 'favorites' }
  | { type: 'album'; id: string; name?: string }
  | { type: 'recent'; days: number };

export interface ImmichConfig {
  enabled: boolean;
  intervalSeconds: number;
  transitionMs: number;
  sources: ImmichSource[];
  imagesOnly: boolean;
  maxAgeYears?: number;
  /**
   * Show two portrait photos side by side instead of one centred with empty
   * bars beside it.
   *
   * A portrait photo on a 16:9 panel uses about a third of the screen; the
   * rest is filler. Pairing fills it with a second photo instead. Landscape
   * photos are never paired — they already fill the screen.
   */
  pairPortraits: boolean;
  /**
   * How often the Home screen's photo card changes, in seconds. 0 holds one
   * photo until you leave the screen.
   *
   * Separate from `intervalSeconds` because they are different jobs: the
   * slideshow is the thing you are looking at, while this is a card you
   * glance past. A 45-second slideshow cadence is restless on a card, and a
   * 15-second card cadence is frantic full-screen.
   */
  homeCardSeconds: number;
}

/**
 * A reference to one Home Assistant entity, with an optional display name.
 *
 * In YAML this may be written either way:
 *
 *   entities:
 *     - light.kitchen_ceiling                    # use HA's friendly_name
 *     - entity: light.kitchen_under_cabinet      # override it
 *       name: Under Cabinet
 *
 * The override exists because Home Assistant's friendly names are generated
 * for a list, not for a tile: "Living Room Ceiling Light Bulb 3" is accurate
 * and useless on a 13rem card. The backend normalises both forms to this
 * shape, so the panel never has to care which was written.
 */
export interface EntityRef {
  entity: string;
  /** Overrides HA's friendly_name when present. */
  name?: string;
}

export interface RoomConfig {
  id: string;
  name: string;
  icon: string;
  entities: EntityRef[];
}

export interface StatusItem {
  entity: string;
  /** Overrides HA's friendly_name. `name:` is accepted as an alias. */
  label?: string;
}

export interface AlertRule {
  entity: string;
  /** Alert when the entity's state equals this string. */
  when: string;
  label: string;
}

export interface HomeConfig {
  favorites: EntityRef[];
  scenes: EntityRef[];
  status: StatusItem[];
  weather?: string;
  alerts: AlertRule[];
}

export interface MediaPlayerConfig {
  entity: string;
  name?: string;
}

export interface MediaConfig {
  players: MediaPlayerConfig[];
  /** 'active' picks whatever is playing, else the first entry. */
  default: string;
  volumeStep: number;
  /**
   * Section headings for the player list, in the order they appear.
   *
   * Names live here rather than being typed at the panel because naming is a
   * typing job and the RoomOS soft keyboard has no numeric, date or colour
   * modes and, in Cisco's own words, "does not encourage a lot of text input"
   * (docs/ROOMOS.md §6). Which speaker goes in which section IS a tapping job,
   * so that is done on the panel and stored in panel-prefs.json.
   */
  sections: string[];
}

export interface AssistConfig {
  /** Phrases that arm hands-free Assist after STT hears them. */
  wakePhrases: string[];
}

/**
 * Cast mode: what a Google Nest Hub shows.
 *
 * A Nest Hub cannot run this dashboard — Fuchsia has no browser — so the only
 * way onto that screen is to cast a page to it, and a cast page is a display
 * rather than a control surface. Cast mode is therefore a separate, simpler
 * view: a few panes that rotate on their own, sized to be read from across the
 * room rather than tapped.
 */
export interface CastConfig {
  /**
   * How a Cast display reaches this dashboard — scheme, host and port, with
   * no path: `http://192.168.1.71:8099`.
   *
   * It cannot be inferred. The backend knows the port it bound and nothing
   * else; `localhost` is the container, and a `.local` name is resolved by a
   * Nest Hub through Google rather than over your LAN. So the one address
   * that works is the LAN address of the machine running this, written down.
   *
   * Empty means the backend never casts anything. Cast mode still works — you
   * can always point something at `/?cast=1` yourself.
   */
  baseUrl: string;
  /**
   * Displays to keep the dashboard on. Empty means the backend casts nothing.
   */
  displays: CastDisplay[];
  /**
   * Seconds between checks. 0 turns the keeper off without deleting the
   * display list.
   *
   * A display already showing the dashboard is left strictly alone, so this
   * costs one short connection per display per interval and never causes a
   * visible reload.
   */
  checkSeconds: number;
  /**
   * Let a `pane: dashboard` display fall into the photo screensaver when it
   * has been idle for `idle.timeoutSeconds`, exactly as the Navigator does.
   *
   * Only affects displays showing the full dashboard. The rotating panes have
   * their own idea of what to show, and `photos` is already a slideshow.
   *
   * The reason this is a switch rather than simply always on: the screensaver
   * is dismissed by touch. A Hub delivers touch today, but Google has never
   * promised to, and on one that stopped, a display that has gone to photos
   * would stay there. That is a slideshow rather than a disaster — but if a
   * Hub is your wall control panel, you may want it to always be one.
   */
  screensaver: boolean;
  /** Panes to rotate through, in order. An empty list disables cast mode. */
  panes: CastPane[];
  /** Seconds each pane holds before the next one. */
  rotateSeconds: number;
  /**
   * Skip straight to whatever is playing when music starts, and stay there.
   *
   * A display in the kitchen showing the weather while someone is choosing
   * music is showing the wrong thing.
   */
  followMusic: boolean;
  /**
   * Play a silent audio loop to hold the cast session open.
   *
   * OFF by default, and worth understanding before turning on: it takes the
   * device's audio focus, which on a Nest Hub that is ALSO a
   * speaker may interrupt or block playback on that speaker. Only reach for
   * it if `disableIdleTimeout` alone is not holding the session.
   */
  audioKeepAlive: boolean;
}

export type CastPane = 'clock' | 'status' | 'media' | 'photos';

export const CAST_PANES: readonly CastPane[] = ['clock', 'status', 'media', 'photos'];

/**
 * What a single display shows: one pinned pane, or the whole dashboard.
 *
 * `dashboard` is the real, interactive UI rather than the cast panes — a Nest
 * Hub's touchscreen works on a cast page, so a Hub can be a small Navigator
 * instead of a slideshow. The panes remain the better choice for a display
 * that is glanced at from across a room.
 */
export type CastTarget = CastPane | 'dashboard';

export const CAST_TARGETS: readonly CastTarget[] = [...CAST_PANES, 'dashboard'];

/**
 * One Google Nest Hub (or any Cast display) that the backend keeps the
 * dashboard on.
 *
 * A Hub cannot be told to remember anything: every reboot, voice answer and
 * timer takes the screen back, and the cast session that was showing the
 * dashboard is simply gone. Listing a display here means the backend notices
 * and casts it again.
 */
export interface CastDisplay {
  /**
   * The device's address on your LAN, optionally with a port —
   * `192.168.1.42`, or `192.168.1.42:8009`.
   *
   * Prefer an IP. Cast devices are normally found by name over mDNS, and mDNS
   * does not cross a Docker bridge network; an IP needs no discovery at all,
   * which is what lets this run in the ordinary container rather than a
   * host-networked one. The port is only ever worth writing for a test
   * double — real devices all listen on 8009.
   */
  host: string;
  /** A label for the log. Cosmetic; the host is what is connected to. */
  name?: string;
  /**
   * What this display shows. Omit for the rotation configured in `panes`.
   */
  pane?: CastTarget;
  /**
   * Which panel this display counts as, for the settings held per panel —
   * the Home side card, which pages appear, whether the clock and date and
   * weather are drawn. Without one, every Hub shares the same block, and
   * changing the kitchen changes the bedroom.
   *
   * Only reaches anything on a `pane: dashboard` display. The rotating panes
   * draw their own layout and read no preferences at all, so an id on one of
   * those is accepted and does nothing — which is worth knowing before
   * wondering why a setting had no effect.
   */
  panel?: string;
}

/* ── Controls ──────────────────────────────────────────────────────────────

   The old Room Navigator macro's UI Extension panels, rebuilt as config.

   A Room Bar previously ran a JavaScript macro that mapped Navigator widget
   taps onto HTTP calls: Bitfocus Companion button presses, Home Assistant
   webhooks, and Elgato Key Lights. Companion has since gone too: every key
   now speaks to the device it drives, over that device's own protocol. A factory reset destroyed all of it —
   macro, panel XML and HttpClient config all live on the device and none of
   it has a single artefact to reapply.

   So the buttons live here instead. The device holds one URL; this file holds
   the button map; and a reset costs a re-provision rather than an evening.

   The important structural rule: a button is identified to the backend by
   ITS ID, never by the request it makes. The panel cannot ask the backend to
   run an xCommand or an SSH command of its choosing — it can only ask it to run
   `deskpro.hangup`, which the backend then looks up here. Same reasoning as
   the Home Assistant entity allow-list in allReferencedEntities() below: a
   panel on a wall is trusted to drive the dashboard, not to compose
   arbitrary requests to things on the LAN. */

/**
 * What a button does when tapped.
 *
 * Deliberately small. Each variant is one HTTP call whose shape is fixed by
 * the far end, so there is nothing to configure beyond which one.
 */
export type ControlAction = (
  /**
   * Fire a Home Assistant webhook: `POST /api/webhook/<id>`.
   *
   * Webhooks are unauthenticated by design — the id IS the secret — so this
   * needs no token beyond the HA base URL the backend already holds. It is
   * also the only way to reach an automation that has no entity to call.
   */
  | { kind: 'webhook'; id: string }
  /** Drive an Elgato Key Light listed in `controls.keylights`. */
  | { kind: 'keylight'; light: string; op: KeyLightOp; value?: number }
  /**
   * Drive a television listed in `controls.tvs`, over its own protocol.
   *
   * `power` decides its direction from whether the set answers; `input`
   * switches to a named socket, and `next` cycles the configured inputs,
   * which is what a two-input room actually wants from one key.
   */
  | { kind: 'tv'; tv: string; op: 'on' | 'off' | 'toggle' | 'input' | 'next'; input?: string }
  /**
   * Drive the presentation on a Cisco device listed in `controls.roomos`,
   * over its own xAPI.
   *
   * `next` steps through the configured inputs — HDMI, then USB-C, then back
   * — `input` presents one connector, and `stop` ends the presentation. The
   * device reports what it is actually presenting, so a key carrying `next`
   * can show it, including when somebody changed it on the device itself.
   */
  | { kind: 'roomos'; device: string; op: 'next' | 'input' | 'stop'; connector?: number }
  /**
   * Any other xCommand on a device in `controls.roomos` — `Standby
   * Deactivate`, `Audio Volume Increase` with `{ Steps: 5 }`.
   *
   * General on purpose: the xAPI has hundreds of commands and each one a key
   * could want is a line of YAML, not a release. It is no wider a door than
   * the rest of this file — the command is written here, and the panel can
   * only name the key.
   */
  | { kind: 'xcommand'; device: string; command: string[]; params: Record<string, unknown> }
  /**
   * Drive a Samsung commercial display listed in `controls.displays`, over
   * MDC (Samsung's Multiple Display Control protocol) on its own IP — the
   * same protocol the Home Assistant `ha-samsungtv-mdc` integration speaks,
   * with Home Assistant no longer in between.
   *
   * `toggle` reads the display's power state and does the opposite; `input`
   * switches to a named MDC source (HDMI1, DISPLAY_PORT_1...), `next` cycles
   * the configured inputs.
   */
  | {
      kind: 'display';
      display: string;
      op: 'on' | 'off' | 'toggle' | 'input' | 'next' | 'mute' | 'unmute' | 'volume';
      input?: string;
      value?: number;
    }
  /**
   * Run a command over SSH on a host in `controls.ssh` — `caffeinate -u -t 1`
   * on the Mac, to light its display after it wakes.
   *
   * The command is fixed here for the same reason as everything else: the
   * panel names a key, never a command line.
   */
  | { kind: 'ssh'; host: string; run: string }
  /** A command to an Apple TV in `controls.appleTvs`, over its own protocols. */
  | { kind: 'appletv'; device: string; op: AppleTvKeyOp }
  /**
   * Call a Home Assistant service, exactly as a dashboard tile does.
   *
   * Goes through the same ServiceGuard as everything else, and the entity is
   * added to the allow-list by allReferencedEntities(), so putting a scene on
   * a macro page grants no more than putting it on Home does.
   */
  | { kind: 'entity'; entity: string; service: string; data?: Record<string, unknown> }
) &
  ControlStepOrder;

/**
 * Where a step waits its turn.
 *
 * A key's steps start at once, except that steps on the same device run in
 * the order they are written. A DDC monitor counts as the Mac it is driven
 * from, so its steps queue with that Mac's `ssh:` steps.
 */
export interface ControlStepOrder {
  /**
   * Queue this step with another device's steps, by that device's id — for
   * a step that is ABOUT the device without being sent to it. A Home
   * Assistant script that puts the Mac to sleep, written after the steps
   * that turn the Mac's monitors off, with `with: mac_studio`, waits for
   * them instead of racing them.
   */
  with?: string;
}

/** What a key may ask an Apple TV to do. The remote's own commands, less the swipes. */
export type AppleTvKeyOp =
  | 'power_on'
  | 'power_off'
  | 'play_pause'
  | 'play'
  | 'pause'
  | 'stop'
  | 'next'
  | 'previous'
  | 'volume_up'
  | 'volume_down'
  | 'home'
  | 'menu'
  | 'screensaver';

export const APPLE_TV_KEY_OPS: readonly AppleTvKeyOp[] = [
  'power_on',
  'power_off',
  'play_pause',
  'play',
  'pause',
  'stop',
  'next',
  'previous',
  'volume_up',
  'volume_down',
  'home',
  'menu',
  'screensaver',
];

export type KeyLightOp = 'toggle' | 'on' | 'off' | 'brightness' | 'temperature';

export const KEY_LIGHT_OPS: readonly KeyLightOp[] = [
  'toggle',
  'on',
  'off',
  'brightness',
  'temperature',
];

/**
 * Colour weight of a button. `danger` is for hang-up and all-off, and
 * `green` for the key opposite it: the one that turns a room on.
 *
 * `green` is a colour where the others are roles, on purpose. `accent` is
 * whatever the look's accent is, so a key written `accent` to be the "on"
 * beside a red "off" changes colour with the look and the theme; green is
 * what was meant, and the one name nobody has to look up.
 */
export type ControlTone = 'default' | 'accent' | 'green' | 'danger';

export const CONTROL_TONES: readonly ControlTone[] = ['default', 'accent', 'green', 'danger'];

export interface ControlButton {
  type: 'button';
  /**
   * Stable within the whole config. Generated from the page id and position
   * when not written by hand — but write one for any button you might later
   * reorder, because the generated form moves with the button.
   */
  id: string;
  name: string;
  icon: string;
  tone: ControlTone;
  /** Twice the width in the grid, for a primary action like Join. */
  wide: boolean;
  /**
   * What the press does. More than one runs in order, and EVERY step runs
   * even when an earlier one fails; the key then reports the first failure.
   *
   * A list because one key is often one INTENTION carried out in several
   * places: "power the office on" is a Desk Pro, a television, the lights, an
   * Apple TV and a Mac. Carrying on past a failure is what a person pressing
   * "Shut Down" means — the lights should go off even when the Desk Pro is
   * not answering — and the key still says what did not happen.
   */
  actions: ControlAction[];
}

/**
 * A full Elgato Key Light control: power, brightness, colour temperature.
 *
 * Not expressible as buttons, because it shows state. The old macro's slider
 * sent a 0–255 widget value that the macro rescaled; here brightness is 0–100
 * end to end, which is what the light actually speaks.
 */
export interface ControlLight {
  type: 'light';
  id: string;
  /** A key light id from `controls.keylights`, or `all` for every one. */
  light: string;
  name: string;
  /**
   * Columns in the key grid, or 0 for the full card under the keys.
   *
   * The full card is the default because it is the better control: two
   * sliders with room to drag. Given a width, the light joins the grid where
   * it is written, as one row the height of a key — power, brightness and
   * temperature side by side — for a page that carries a whole room and
   * cannot give one light a third of the screen.
   */
  span: number;
}

/**
 * A key that opens a picker of a media player's inputs.
 *
 * The list is NOT configured. It comes from the entity's own `source_list`,
 * so it is whatever Home Assistant currently believes the device offers —
 * rename an input on the TV and the panel follows without an edit here. A
 * hand-written list would be a second copy of something the device already
 * knows, and second copies go stale.
 */
export interface ControlSources {
  type: 'sources';
  id: string;
  name: string;
  icon: string;
  /** A `media_player` entity that publishes `source_list`. */
  entity: string;
  /**
   * The inputs to offer, in order, optionally renamed. Empty = offer
   * whatever the device currently reports.
   *
   * Two things a raw `source_list` cannot do. It lists everything the TV
   * knows about — Live TV, every streaming app — when the question being
   * asked is "which box am I looking at". And it names them the way the
   * HDMI spec does rather than the way the room does: "HDMI 3" is only
   * meaningful if you remember what is plugged into it.
   *
   * Curating also makes the picker work while the TV is OFF, which is
   * exactly when you want it: source_list is usually empty then, but a list
   * written here is an assertion that does not depend on the device
   * answering.
   */
  inputs: SourceRef[];
}

/**
 * One input, optionally renamed for the room rather than the cable.
 *
 * In YAML, either form, mixed freely — the same shape as `EntityRef`:
 *
 *   inputs:
 *     - HDMI 1                              # shown as-is
 *     - { source: HDMI 3, name: Mac Studio }
 */
export interface SourceRef {
  /** Must match the device's own source name exactly. */
  source: string;
  /** What the key says. Defaults to `source`. */
  name?: string;
}

/**
 * A whole RoomOS device, as one full-width tile.
 *
 * The Room Bar and the Desk Pro are the one thing on this panel that a grid
 * of keys genuinely cannot express: they have a meeting list, live occupancy
 * and noise, four independent mute states, a volume, and a share source —
 * and unlike a Companion key, every one of those reports back. So this is a
 * tile with real state rather than a page of fire-and-forget buttons, and it
 * replaces the Companion call keys rather than sitting beside them.
 *
 * Every slot is optional and independent. A device missing an entity simply
 * does not render that control, which is what lets the same tile describe a
 * Desk Pro with a calendar and a Room Kit Mini without one.
 *
 * Entity ids come from Spencer8742/HomeAssistantCiscoRoomOS. Writing 25 of
 * them by hand is nobody's idea of a good time, so `prefix:` derives the lot
 * from the device's slug and any slot may still be written out to override
 * the guess — see deviceEntities() in the loader.
 */
export interface ControlDevice {
  type: 'device';
  id: string;
  /** Shown as the tile's heading. */
  name: string;
  entities: DeviceEntities;
  /**
   * The `controls.roomos` device this tile is, when it is one: `roomos:` on
   * the tile, or its `prefix:` when that names a device. Turning that device
   * off in Settings hides the tile.
   */
  roomos?: string;
  /**
   * Extra keys drawn in the tile's toggle row.
   *
   * For the things the RoomOS integration does not expose but the device can
   * still be made to do another way — an `xcommand:` on a `controls.roomos`
   * device, typically. They belong in the row because that is where someone
   * looks for them, not at the bottom of the page with the room macros.
   *
   * They are ordinary buttons and they look it: no state, a confirmation tick
   * on press. A fire-once command has no feedback, and a key that borrowed
   * the lit-up look of the real toggles beside it would be claiming to know
   * something it cannot.
   */
  keys: ControlButton[];
}

/**
 * The entities a device tile reads and drives. All optional.
 *
 * Grouped the way the tile is: what it shows, what it toggles, what it
 * presses.
 */
export interface DeviceEntities {
  /* ── Read ──────────────────────────────────────────────────────────────*/
  /** `sensor.*_standby_state` — Awake / Standby / Halfwake. */
  standby?: string;
  /** `sensor.*_ambient_noise`, in dBA. */
  noise?: string;
  /** `sensor.*_people_count`. */
  people?: string;
  /**
   * `sensor.*_next_meeting`. Its `meetings` attribute carries the whole list:
   * title, start_time, end_time, organizer, joinable.
   */
  meetings?: string;
  /** `sensor.*_uptime`, in seconds. */
  uptime?: string;
  /** `sensor.*_ip_address`. */
  ip?: string;
  /** `sensor.*_software_version`. */
  version?: string;
  /** `sensor.*_active_alerts`. */
  alerts?: string;
  /** `binary_sensor.*_in_call` — decides which share button is offered. */
  inCall?: string;
  /** `binary_sensor.*_sharing_content`. */
  sharing?: string;

  /* ── Toggle ────────────────────────────────────────────────────────────*/
  /** `switch.*_microphone_mute`. ON means MUTED, as the integration reports it. */
  mic?: string;
  /** `switch.*_speaker_mute`. ON means MUTED. */
  speaker?: string;
  /** `switch.*_do_not_disturb`. */
  dnd?: string;
  /**
   * `switch.*_camera_mute` — the OUTGOING camera.
   *
   * Not `selfview`, which is the local preview: turning that off leaves the
   * camera running and the room on screen at the far end. Requires the
   * integration's camera mute switch (0.6.0+); before that there was no
   * entity for this and the only way to drive a camera was a Companion key.
   */
  camera?: string;
  /** `switch.*_selfview` — the local preview picture, not the camera. */
  selfview?: string;

  /* ── Set ───────────────────────────────────────────────────────────────*/
  /** `number.*_volume`. */
  volume?: string;
  /** `select.*_share_source`. */
  shareSource?: string;

  /* ── Press ─────────────────────────────────────────────────────────────*/
  /** `button.*_wake_up`. */
  wake?: string;
  /** `button.*_standby`. */
  sleep?: string;
  /** `button.*_answer_call`. */
  answer?: string;
  /** `button.*_hang_up`. */
  hangUp?: string;
  /**
   * `button.*_join_next_meeting`.
   *
   * The integration offers no per-booking join, so this joins whichever
   * meeting is next — which is why the tile puts Join on the next meeting's
   * row alone rather than on every row.
   */
  join?: string;
  /** `button.*_refresh_meetings`. */
  refreshMeetings?: string;
  /** `button.*_share_locally`. */
  shareLocal?: string;
  /** `button.*_share_to_call`. */
  shareToCall?: string;
  /** `button.*_stop_sharing`. */
  stopSharing?: string;
}

/**
 * A volume slider and mute key for a device in `controls.roomos`, read back
 * from the device itself.
 *
 * Three keys — up, down, mute — say nothing about where the volume IS, and
 * take six presses to cross the room's usual range. The device reports its
 * level and mute state over the same xAPI connection, so this is drawn as a
 * control with live state, like a key light, rather than a row of keys.
 */
export interface ControlVolume {
  type: 'volume';
  id: string;
  /** A device id from `controls.roomos`. */
  device: string;
  name: string;
  /** Columns in the key grid. 0 takes the rest of the row. See `ControlDisplay.span`. */
  span: number;
}

/**
 * A Samsung MDC display as one card: a power toggle, a mute key and a
 * volume slider, all read back from the display itself.
 *
 * Drawn like a `volume:` card — it is the same kind of control — with the
 * display's power where the volume card has nothing, because "is the screen
 * on" is the first thing anybody walking into the room wants to change.
 */
export interface ControlDisplay {
  type: 'display';
  id: string;
  /** A display id from `controls.displays`. */
  display: string;
  name: string;
  /**
   * Columns in the key grid. 0 takes the rest of the row.
   *
   * The rest of the row is right for one card beside a few keys. A page
   * with three screens wants them side by side, and "the rest" gives the
   * first one everything; a width says how many share the row.
   */
  span: number;
  /**
   * Draw the display's listed inputs in the card, the current one lit.
   *
   * On unless the page says `inputs: false`. A card that shows which input
   * is up, beside two keys that choose it, says the same thing three times.
   */
  inputs: boolean;
}

/**
 * An LG webOS television as one card: its power, read back from the set, and
 * what it is showing — the same card a `display:` is, so a TV and a monitor
 * on one page have the same power key.
 *
 * No volume: webOS will not say what the level is without a subscription
 * this backend does not hold, and a slider that cannot show where it is
 * would be a guess drawn as a fact.
 */
export interface ControlTv {
  type: 'tv';
  id: string;
  /** A television id from `controls.tvs`. */
  tv: string;
  name: string;
  /** Columns in the key grid. 0 takes the rest of the row. See `ControlDisplay.span`. */
  span: number;
  /** Draw the set's listed inputs in the card. See `ControlDisplay.inputs`. */
  inputs: boolean;
}

export type ControlItem =
  | ControlButton
  | ControlLight
  | ControlSources
  | ControlDevice
  | ControlVolume
  | ControlDisplay
  | ControlTv;

export interface ControlPage {
  id: string;
  name: string;
  icon: string;
  /**
   * Keys across. 0 lets the grid fit as many as the panel holds.
   *
   * Worth setting whenever a page's keys come in pairs. Auto-fitting packs
   * as many 8rem keys per row as fit and wraps wherever it runs out, which
   * on an eight-key page left seven on one row and one stranded on the next
   * — and put Shut Down next to Vol +, which are not related to each other.
   * Naming the count puts the wrap where the meaning is.
   */
  columns: number;
  /**
   * Key height. `lg` roughly doubles it.
   *
   * A page of eight keys on a 10.1" panel has room to spare, and a bigger
   * target is a better target on a screen someone stabs at mid-call without
   * looking straight at it.
   *
   * `fit` shares the page's height between its rows: every key and card as
   * tall as will still leave the whole page on screen, between the standard
   * height and `lg`. For a page that carries a room — several rows of keys
   * and cards — where a fixed height either leaves a third of the panel
   * empty or runs the last row under the nav, depending on the panel.
   */
  size: ControlSize;
  items: ControlItem[];
}

export type ControlSize = 'md' | 'lg' | 'fit';

export const CONTROL_SIZES: readonly ControlSize[] = ['md', 'lg', 'fit'];

/**
 * One Elgato Key Light on the LAN.
 *
 * Addressed rather than discovered, for the same reason cast displays are:
 * these are found by mDNS, mDNS does not cross a Docker bridge network, and
 * an IP needs no discovery at all.
 */
export interface KeyLightConfig {
  id: string;
  name: string;
  /** `192.168.1.201` or `192.168.1.201:9123`. Port defaults to 9123. */
  host: string;
  /** Added in Settings rather than written here; see AppleTvConfig.added. */
  added?: true;
}

/**
 * An LG webOS television, spoken to directly rather than through Home
 * Assistant.
 *
 * Same reasoning as the key lights above: this is a transport control on a
 * panel sitting in front of the thing it controls, and every hop is somewhere
 * the press can die. The TV speaks a documented protocol on its own IP, so
 * there is nothing to gain by asking something else to ask it.
 */
export interface TvConfig {
  id: string;
  name: string;
  /**
   * The TV's address. webOS listens on 3000, so `192.168.1.67` is enough;
   * `192.168.1.67:3000` is accepted too, like the key lights and cast
   * displays.
   */
  host: string;
  /**
   * The TV's MAC, needed ONLY to turn it on.
   *
   * A webOS set that is off has its network stack down, so there is nothing
   * to send a command to — the only way back on is a Wake-on-LAN packet.
   * Without this, power off works and power on cannot. The TV also has to be
   * set to listen for it: "Quick Start+", or Network > "TV On with Mobile"
   * on older sets.
   */
  mac?: string;
  /**
   * Broadcast address for that packet. Defaults to 255.255.255.255, which is
   * right unless the panel's host is on a different subnet from the TV — in
   * which case a directed broadcast like 192.168.1.255 is what reaches it.
   */
  broadcast?: string;
  /**
   * The inputs to offer, in order, optionally renamed.
   *
   * webOS names inputs by socket id — HDMI_2, not "HDMI 2" — and reports
   * every one whether anything is plugged in or not. Curating here answers
   * "which box am I looking at" instead, and keeps the picker useful while
   * the TV is off, when it cannot be asked.
   */
  inputs: SourceRef[];
  /** Added in Settings rather than written here; see AppleTvConfig.added. */
  added?: true;
}

/**
 * A Cisco RoomOS device (Desk Pro, Room Bar, ...) spoken to over its own
 * xAPI WebSocket, for the things Home Assistant cannot tell us.
 *
 * The RoomOS integration's share source is a stored CHOICE, not a report of
 * what is on screen: it never changes when somebody plugs a laptop in and the
 * device starts presenting it. This connection subscribes to the device's
 * presentation status instead, so a key can say what is actually showing.
 *
 * The password is not here. This whole object is sent to every panel in
 * `hello`, so it comes from the environment — ROOMOS_PASSWORD, or
 * ROOMOS_PASSWORD_<ID> for one device — and never leaves the backend.
 */
export interface RoomosConfig {
  id: string;
  name: string;
  /** A bare LAN address. The xAPI is served on wss://<host>/ws. */
  host: string;
  /** A local user on the device with the integrator or admin role. */
  username: string;
  /**
   * The connectors a `next` key steps through, in order, optionally renamed.
   * Empty = every input connector the device reports, except cameras.
   */
  inputs: RoomosInputRef[];
  /**
   * Whether this device is in use. When false the backend holds no
   * connection to it, and every tile, card and key step that drives it is
   * left out of `controls.pages` — so the panel, the meeting refresher and
   * the notifications all stop seeing it at once.
   *
   * `enabled:` in dashboard.yaml sets the default; the Devices switch in the
   * panel's Settings overrides it (device-switches.json, beside the YAML),
   * because "the Desk Pro is out of the room this week" is a tap, not an edit.
   */
  enabled: boolean;
}

/** One video input connector, by the device's own id. */
export interface RoomosInputRef {
  /** `Video Input Connector` id — on a Desk Pro, 2 is HDMI and 3 is USB-C. */
  connector: number;
  /** What the key says. Defaults to the connector's type, e.g. HDMI. */
  name?: string;
}

/**
 * A Samsung commercial display (QM/QB/QH series, Smart Signage, the Flip...)
 * spoken to over MDC on TCP 1515.
 *
 * This replaces the Home Assistant `ha-samsungtv-mdc` integration: the
 * protocol is a handful of fixed binary frames, so there is nothing Home
 * Assistant adds except a hop where a press can die.
 *
 * The display must have MDC enabled over the network (Menu > System >
 * MDC / "Connection" set to RJ45/LAN on most models), and "Network Standby"
 * ON, or it stops listening once it is turned off and cannot be turned back
 * on over the network.
 *
 * Secure MDC's PIN is not here — this object is sent to every panel — but in
 * the environment: MDC_PIN_<ID>, or MDC_PIN for every display.
 */
export interface DisplayConfig {
  id: string;
  name: string;
  /**
   * `192.168.1.159` or `192.168.1.159:1515`. Port defaults to 1515. Empty
   * for a monitor driven over DDC (`ddc` below), which has no address of its
   * own on the network.
   */
  host: string;
  /**
   * A desktop monitor reached over DDC/CI from the computer it is plugged
   * into — `m1ddc` on a Mac, over SSH — rather than a Samsung over MDC. Same
   * card, same keys; only the way the commands travel differs.
   */
  ddc?: DdcConfig;
  /**
   * The display's MDC ID (Menu > System > ID Settings). 0 on most sets out
   * of the box, 1 on some. Wrong, and the display ignores every frame.
   */
  displayId: number;
  /**
   * Optional MAC, for a Wake-on-LAN packet before power on. Only needed on a
   * set whose Network Standby is off — with it on, MDC itself turns the
   * display on.
   */
  mac?: string;
  broadcast?: string;
  /**
   * The inputs a `next` key steps through, in order, optionally renamed. MDC
   * source names: HDMI1, HDMI2, HDMI3, HDMI4, DISPLAY_PORT_1, DVI, PC...
   */
  inputs: SourceRef[];
  /**
   * Whether this display is in use. Off: no connection or polling, and its
   * card and key steps leave `controls.pages`. Set by `enabled:` in the YAML
   * and overridden by the switch in Settings — see RoomosConfig.enabled.
   */
  enabled: boolean;
  /**
   * Whether the card offers a volume slider / a mute key. Off for a monitor
   * that shows its volume over DDC but ignores writes to it — a slider that
   * moves and changes nothing is worse than none.
   */
  volume: boolean;
  mute: boolean;
  /**
   * Added in Settings rather than written here; see AppleTvConfig.added. One
   * of these is never sent the shared `MDC_PIN`, only an `MDC_PIN_<ID>` of
   * its own: its address came from a panel, not from this file.
   */
  added?: true;
}

/** How a DDC monitor is reached. See DisplayConfig.ddc. */
export interface DdcConfig {
  /** The `controls.ssh` host the monitor is plugged into. */
  ssh: string;
  /** m1ddc on that host. Default /opt/homebrew/bin/m1ddc. */
  m1ddc: string;
  /** m1ddc's display selector (`1`, `serial=ABC123`) when the host has several. */
  display?: string;
  /** VCP 0xD6 value for off: 4 standby (default), 5 off. */
  standby: number;
  /**
   * Turn off by switching to this input instead of DDC standby, and on by
   * switching back. For a monitor that drops off the DDC bus in standby (the
   * Dell P4326QEB does) but sleeps by itself on an input with no signal, and
   * stays reachable there. Canonical name: USB_C, HDMI1...
   *
   * It is also the WAKE input: asleep, that Dell ignores a switch to HDMI
   * but wakes for USB-C, so switching to any other input while it is asleep
   * goes by way of this one first.
   */
  offInput?: string;
  /** Seconds to let the monitor wake on `offInput` before switching on. Default 3. */
  wakeSeconds?: number;
}

/**
 * A host the backend may run fixed commands on over SSH.
 *
 * The credential is not here — this object is sent to every panel. It comes
 * from the environment: SSH_KEY_FILE_<ID> (a private key file mounted into
 * the container), or SSH_PASSWORD_<ID>. The host's key is pinned on first
 * contact in ssh-known-hosts.json beside dashboard.yaml, and a host that
 * later presents a different key is refused.
 */
export interface SshHostConfig {
  id: string;
  /** Bare address, optionally with `:port`. */
  host: string;
  username: string;
  /** What the panel calls it, where it is named. Defaults to the id. */
  name: string;
}

/** One launchable app deliberately exposed as a shortcut on the wall panel. */
export interface AppleTvShortcutConfig {
  name: string;
  /** The bundle identifier reported by Apple TV, such as com.plexapp.plex. */
  bundleId: string;
}

/** An Apple TV controlled locally with Apple's Companion/MRP protocols. */
export interface AppleTvConfig {
  id: string;
  name: string;
  /** A bare LAN address. A fixed DHCP lease is strongly recommended. */
  host: string;
  /** Optional pyatv identifier when more than one device answers at this address. */
  identifier?: string;
  /** Apps shown directly below this Apple TV's remote controls. */
  shortcuts: AppleTvShortcutConfig[];
  /**
   * Added in Settings rather than written in dashboard.yaml.
   *
   * Only ever `true`, and only set by the backend (server/src/config/added.ts):
   * it is what tells Settings which devices it may rename or remove. One
   * from the YAML is the file's, and is changed there. Key lights, LG
   * televisions and Samsung displays carry the same mark.
   */
  added?: true;
}

export interface ControlsConfig {
  pages: ControlPage[];
  keylights: KeyLightConfig[];
  tvs: TvConfig[];
  roomos: RoomosConfig[];
  displays: DisplayConfig[];
  ssh: SshHostConfig[];
  appleTvs: AppleTvConfig[];
  /**
   * Seconds between key light state polls. 0 stops polling.
   *
   * Elgato lights push nothing, so the only way to know a light was turned
   * off at the light is to ask. Polling only runs while a panel is connected,
   * and every command refreshes immediately regardless of this — so this is
   * about noticing changes made elsewhere, not about the panel's own
   * controls feeling responsive.
   */
  pollSeconds: number;
}

/**
 * Push notifications the backend sends on its own, from what it can see.
 *
 * Each rule is off until its block exists. `to` is a list of panel ids: a
 * phone is addressed by the `&panel=` it was added to the home screen with,
 * so "Spencer's phone" is whichever device subscribed as `spencer-phone`.
 * An empty `to` means every device subscribed to that category. Either way a
 * device can still switch the category off in its own Settings.
 */
export interface NotificationsConfig {
  /**
   * Household quiet hours, as `HH:MM` on `ui.timezone`, crossing midnight if
   * `from` is later than `until`. Only rules marked `urgent` send inside it;
   * the others are dropped rather than held, because a late warning about
   * something that has already happened is noise.
   */
  quiet: { from: string; until: string } | null;
  /** Warn before each booking on a RoomOS device tile's meeting list. */
  meetings: {
    leadMinutes: number;
    to: string[];
    /** Device tile ids to watch. Empty: every tile with a `meetings` entity. */
    devices: string[];
    urgent: boolean;
  } | null;
  /** Tell somebody when the house is empty and something is left open. */
  away: {
    /**
     * What says the house is empty: `zone.home` (a count of people home, the
     * default), an `alarm_control_panel` armed away, or a `person`, `group`
     * or `device_tracker` that is not home.
     */
    presence: string;
    /**
     * How long after the last person leaves before checking what is open —
     * time for a garage door to finish closing behind the car.
     */
    afterSeconds: number;
    to: string[];
    urgent: boolean;
    /** Locks, covers and binary sensors (doors, windows, leaks). */
    watch: string[];
  } | null;
}

export interface DashboardConfig {
  version: 1;
  ui: UiConfig;
  idle: IdleConfig;
  immich: ImmichConfig;
  rooms: RoomConfig[];
  /**
   * Set by the backend, never read from the file: the rooms above are not
   * exactly dashboard.yaml's, because some were added, changed, reordered or
   * removed in Settings (server/src/config/rooms.ts). It is how Settings
   * knows there is something to put back.
   */
  roomsEdited?: true;
  home: HomeConfig;
  media: MediaConfig;
  assist: AssistConfig;
  cast: CastConfig;
  controls: ControlsConfig;
  notifications: NotificationsConfig;
}

/**
 * Every entity ID the config references, from every section.
 *
 * This is the backend's service allow-list: a `call_service` naming an entity
 * outside this set is refused. It means a tampered or compromised panel can
 * only reach things you deliberately put on the dashboard — it cannot, for
 * example, discover and unlock a door that was never configured.
 */
export function allReferencedEntities(cfg: DashboardConfig): Set<string> {
  const out = new Set<string>();
  const add = (id?: string | null) => {
    if (typeof id === 'string' && id.includes('.')) out.add(id);
  };

  for (const room of cfg.rooms) room.entities.forEach((e) => add(e.entity));
  cfg.home.favorites.forEach((e) => add(e.entity));
  cfg.home.scenes.forEach((e) => add(e.entity));
  cfg.home.status.forEach((s) => add(s.entity));
  cfg.home.alerts.forEach((a) => add(a.entity));
  add(cfg.home.weather);
  cfg.media.players.forEach((p) => add(p.entity));

  // A macro button that calls a service is subject to the same allow-list as
  // a tile — putting a scene on a Scenes page is what grants the panel
  // permission to fire it, and nothing else does.
  for (const page of cfg.controls.pages) {
    for (const item of page.items) {
      if (item.type === 'button') {
        for (const action of item.actions) {
          if (action.kind === 'entity') add(action.entity);
        }
      }
      // A source picker both READS the entity (for source_list) and calls
      // select_source on it, so it needs the same allow-listing as a tile.
      if (item.type === 'sources') add(item.entity);
      // A device tile reads a dozen entities and drives another dozen. All of
      // them go on the allow-list — the ones it only reads as well, because
      // the store filters the panel's snapshot by this same set and the tile
      // would otherwise have nothing to display.
      if (item.type === 'device') {
        Object.values(item.entities).forEach(add);
        // A tile's own keys are keys: one calling a service needs the same
        // allow-listing as one sitting in the grid below.
        for (const key of item.keys) {
          for (const action of key.actions) {
            if (action.kind === 'entity') add(action.entity);
          }
        }
      }
    }
  }

  return out;
}
