/**
 * The panel <-> backend WebSocket protocol.
 *
 * Design notes:
 *
 * - The panel opens exactly ONE socket and never polls. Everything the panel
 *   needs arrives on it: config, entity state, media state, slideshow cues.
 *
 * - The first frame after connect is always `hello`, carrying a COMPLETE
 *   snapshot. The panel can therefore paint a correct screen from a cold
 *   start in one round trip, with no auth handshake and no follow-up
 *   requests. This is what makes recovery from RoomOS's daily storage wipe
 *   invisible to the user.
 *
 * - State updates reuse Home Assistant's own compressed `subscribe_entities`
 *   diff shape (added / changed / deleted). Keeping the wire format identical
 *   to HA's means the diff-application code is written and tested once and
 *   runs on both ends.
 *
 * See docs/ARCHITECTURE.md §6.
 */

import type { DashboardConfig, KeyLightOp } from './config.ts';

/* ── Entity state ──────────────────────────────────────────────────────── */

export interface EntityState {
  /** entity_id, e.g. "light.kitchen" */
  id: string;
  /** state string, e.g. "on" */
  s: string;
  /** attributes */
  a: Record<string, unknown>;
  /** last_changed, epoch ms */
  lc: number;
  /** last_updated, epoch ms */
  lu: number;
}

/** A partial update to one entity. Absent keys are unchanged. */
export interface EntityDiff {
  s?: string;
  /** attributes to set or replace */
  a?: Record<string, unknown>;
  /** attribute keys to delete */
  r?: string[];
  lc?: number;
  lu?: number;
}

export interface StatePatch {
  /** entities added (full state) */
  add?: Record<string, EntityState>;
  /** entities changed (diff only) */
  chg?: Record<string, EntityDiff>;
  /** entity ids removed */
  del?: string[];
}

/* ── Connection health ─────────────────────────────────────────────────── */

export type LinkState = 'connected' | 'connecting' | 'disconnected';

export interface BackendHealth {
  ha: LinkState;
  immich: LinkState;
  /**
   * Sonos, spoken to directly on the LAN. 'disabled' when SONOS_HOST is unset
   * and discovery is off.
   *
   * There is no socket to Sonos — control is stateless SOAP on port 1400 — so
   * 'connected' means the household answered a topology request recently.
   */
  sonos: LinkState | 'disabled';
  /**
   * Why Sonos is unhappy. A wrong address, a network that blocks discovery and
   * UPnP switched off in the Sonos app all present as an empty Media screen,
   * and they need three different things done about them.
   */
  sonosError: string | null;
  /**
   * How Sonos state is arriving.
   *
   * `live` means the speakers are pushing changes, which is what makes the
   * panel keep up with a volume knob turned anywhere else. `polling` is the
   * fallback for when those pushes cannot reach the backend — almost always
   * Docker bridge networking — and is shown rather than hidden because the
   * symptom (a panel that responds to taps but lags behind the house) is
   * otherwise impossible to attribute.
   */
  sonosUpdates: 'live' | 'polling' | 'off';
  /**
   * Why Immich is unhappy, if it is — already human-readable, and including
   * whatever Immich itself said. Null when the last request succeeded.
   *
   * This exists because an empty slideshow and an unreachable Immich look
   * identical on screen, and the panel is on a wall where nobody will think
   * to go and read the container logs.
   */
  immichError: string | null;
  /**
   * PLEX_URL and PLEX_TOKEN are set, so the panel has a Plex page.
   * Configured rather than reachable: a Plex server that is down should say
   * so on that page, not make the page disappear.
   */
  plex: boolean;
  /**
   * There is a Seerr to ask, so the Plex page's search also finds what is
   * not in the library, to request. Its address and key are in the server's
   * `.env` or were entered in Settings; like `plex`, configured rather than
   * reachable. Absent from a backend older than this.
   */
  seerr?: boolean;
  /**
   * ZUNO_ENABLED is on and there is a Plex server, so the panel has a Zuno
   * page: the same library, played in the Zuno app on an Apple TV instead of
   * in Plex's. Configured rather than working, like `plex` — whether Zuno is
   * installed on a given Apple TV, and what it answers to there, is what that
   * page's own checks are for. Absent from a backend older than this.
   */
  zuno?: boolean;
  /** ISO timestamp of the backend's last successful HA message. */
  haLastMessage: string | null;
  /** Backend uptime in seconds — useful for spotting container restarts. */
  uptime: number;
  version: string;
}

/* ── Photos ────────────────────────────────────────────────────────────── */

export interface PhotoRef {
  /** Immich asset id. Fetch via /img/{id}?s=preview — never the original. */
  id: string;
  /** Pixel dimensions of the ORIGINAL, used to pick contain vs cover. */
  w: number;
  h: number;
  /** ThumbHash, base64. ~25 bytes that decode to a blurred placeholder. */
  th?: string;
  /** Capture time, ISO. */
  taken?: string;
  city?: string;
  country?: string;
}

/* ── Speakers ──────────────────────────────────────────────────────────── */

/**
 * A speaker, as Sonos describes it.
 *
 * This replaces reading `media_player` entities from Home Assistant. Sonos
 * knows things that model has nowhere to put: which zone coordinates a group,
 * which speakers are following it, and whether two are bonded as one.
 *
 * Volume is 0-100, which is Sonos's own scale — converting it anywhere is how
 * a slider ends up setting a speaker to 1% of what was asked for.
 */
export interface Player {
  id: string;
  name: string;
  /** 'player' when it is one speaker, 'stereo_pair' when two are bonded. */
  type: string;
  available: boolean;
  /** 'playing' | 'paused' | 'buffering' | 'idle'. */
  state: string;
  /** Always null for Sonos, which has no power concept. */
  powered: boolean | null;
  /** 0-100, or null when the player has no volume control. */
  volume: number | null;
  muted: boolean;
  /** Everyone playing in sync with this player. Empty when ungrouped. */
  members: string[];
  /** The player this one is synced to, if it is a follower. */
  syncedTo: string | null;
  /** Speakers this one can group with — for Sonos, every other zone. */
  canGroupWith: string[];
  /** The queue driving this player — the id every queue command needs. */
  queueId: string | null;
  /**
   * The level of the group this player is in: the mean of its speakers' own
   * volumes, which for a speaker on its own is simply its own.
   */
  groupVolume: number | null;
  /** What is on it right now. */
  media: NowPlaying | null;
  /**
   * Tone, −10 to +10, and loudness. Null until the speaker has said.
   *
   * Per speaker rather than per group, like volume: they describe the room the
   * speaker stands in, and two grouped speakers in different rooms want
   * different bass and the same music.
   */
  bass: number | null;
  treble: number | null;
  loudness: boolean | null;
  /**
   * When the sleep timer will stop this group, as epoch ms. Null when none.
   *
   * An instant rather than a remaining duration, so the panel can count down
   * without the backend re-sending a number every second.
   */
  sleepAt: number | null;
}

export interface NowPlaying {
  title: string | null;
  artist: string | null;
  album: string | null;
  /** Proxied artwork path on this origin. */
  art: string | null;
  duration: number | null;
  /** Seconds into the track at `elapsedAt`. */
  elapsed: number | null;
  /** Epoch ms the elapsed time was measured, so the panel can extrapolate. */
  elapsedAt: number | null;
}

/** The state of a player's queue, minus the items themselves. */
export interface PlayerQueue {
  id: string;
  name: string;
  /** How many items the queue holds. */
  count: number;
  index: number | null;
  shuffle: boolean;
  /** 'off' | 'one' | 'all'. */
  repeat: string;
  /**
   * Changes whenever this backend alters what the queue holds.
   *
   * `count` and `index` both survive a reorder, and the rows of a queue are
   * named by POSITION (`Q:0/5`), so a list drawn before the reorder would go
   * on offering to play or remove whatever now sits at each old position.
   */
  rev: number;
}

/** One row of a queue. */
export interface QueueEntry {
  /** The queue object id, `Q:0/5` — what move and remove act on. */
  id: string;
  name: string;
  /** "Artist · Album". */
  sub: string | null;
  art: string | null;
  duration: number | null;
  /** Position in the queue, so the panel can show and jump to it. */
  index: number;
}

/* ── Music browsing ────────────────────────────────────────────────────── */

/** The kinds of thing that can appear in a browse result. */
export type MediaKind =
  | 'artist'
  | 'album'
  | 'track'
  | 'playlist'
  | 'radio'
  | 'podcast'
  | 'audiobook';

export const MEDIA_KINDS: readonly MediaKind[] = [
  'artist',
  'album',
  'track',
  'playlist',
  'radio',
  'podcast',
  'audiobook',
];

/**
 * One browsable thing.
 *
 * Short keys, and only the four fields a list row actually draws. A library
 * page is sixty of these and a DIDL entry carries a dozen fields apiece —
 * sending that raw would triple the frame for data the panel would
 * immediately discard, on a device with a hard memory ceiling.
 */
export interface MediaItem {
  /**
   * An opaque key this backend minted. The only thing needed to play it.
   *
   * NOT a URI: Sonos will fetch whatever URI it is handed, so the panel is
   * never given one. See server/src/sonos/uris.ts.
   */
  u: string;
  /** Name. */
  n: string;
  /** Kind. */
  k: MediaKind;
  /** Second line — artist, or "artist · album". */
  s?: string;
  /** Artwork path on THIS origin, already proxied. See http/media-art.ts. */
  a?: string;
  /** Favourited upstream. Absent when the state is unknown, which for Sonos
   *  is always — favourites are managed in the Sonos app, not from here. */
  f?: boolean;
  /** Pinned in this app's shared media shelf. */
  p?: boolean;
  /**
   * This row can be OPENED but not played.
   *
   * True for the browse root's sources — "Favourites" and "Music Library" are
   * places, not records — and for a service row the service itself marked
   * unplayable. Without it the panel draws a play button that produces a
   * refusal, which reads as a bug rather than as a category.
   */
  o?: true;
  /** False when a collection can be played but Sonos cannot expose its rows. */
  b?: false;
  /**
   * The music service this row IS, on the service list only.
   *
   * Present so the panel can tell "open this" from "connect this first"
   * without matching on the subtitle text, and so it has the id the link
   * flow needs. Absent on every other kind of row, including rows from
   * inside a service.
   */
  sid?: number;
}

/**
 * A music service this household has — Sonos Radio, Plex, SoundCloud…
 *
 * The panel gets these rather than discovering them, because which services
 * exist and whether each is usable are both facts about the household and its
 * stored credentials, neither of which a wall panel should be reasoning about.
 */
export interface MusicSource {
  /** Sonos's service id — the `sid` in every URI it produces. */
  sid: number;
  name: string;
  /** Browsable right now: it needs no login, or this app is linked to it. */
  ready: boolean;
  /** The service will answer a catalog search. */
  searchable: boolean;
  /**
   * Connecting is offerable. False for a service that needs a password, which
   * cannot be typed on a shared screen and is not asked for.
   */
  linkable: boolean;
  /** Why account linking is unavailable for this service's sign-in method. */
  blocked?: string;
  /** Last failed connection attempt. Retry remains available. */
  lastError?: string;
}

/** Where a device link has got to. */
export interface ServiceLink {
  sid: number;
  /** 'prompt' — go here and enter this; 'waiting' — not confirmed yet. */
  state: 'prompt' | 'waiting' | 'linked';
  /** Where to go. Shown as text: the panel has no second tab to open. */
  url?: string;
  /** The code to type there, when the service does not display its own. */
  code?: string;
}

/**
 * What the panel is asking to see.
 *
 * `library` is the workhorse: Favorites, Recently Played and each of the
 * category tabs are all the same call with different sort and filter, which is
 * why there is one request kind rather than six.
 */
export type BrowseRequest =
  | {
      kind: 'library';
      media: MediaKind;
      /** The Favourites container, which on Sonos is a place not a filter. */
      favorite?: boolean;
      /**
       * How many items to skip — an ITEM offset, as Sonos itself uses, not a
       * page number. Page size is fixed by the backend at `BROWSE_PAGE`, so a
       * caller pages by adding that.
       */
      offset?: number;
    }
  /**
   * A text search. The panel uses `all` to combine Sonos and Spotify; the
   * narrower forms remain available to the backend and protocol tests.
   */
  /**
   * `source` is `'library'` for what the speakers hold, or a service's `sid`
   * for its own catalog. A number rather than a name because the panel is
   * given the services in `hello` and echoes back what it was told.
   */
  | {
      kind: 'search';
      text: string;
      source?: 'all' | 'library' | number;
      /** Limit grouped results to one kind. */
      media?: MediaKind;
    }
  /**
   * A page of a music service's own tree.
   *
   * `id` is the service's id for a container, or absent for its top level.
   * These ids come from a previous page of the same service, so the panel
   * never composes one.
   */
  | { kind: 'service'; sid: number; id?: string; offset?: number }
  /**
   * Everywhere music can come from, as one list of rows to open.
   *
   * The top of the browser, and the reason there is no tab strip: which
   * sources a household HAS is a fact about that household, not something to
   * hard-code six of. A house with no NAS share has no Albums tab to offer,
   * and a house with Plex and SoundCloud should not have to find them behind
   * a tab called "Services".
   *
   * It is also how the Sonos app's own Browse screen works, and it means
   * opening Plex reuses the drill-down that opening an album already uses.
   */
  | { kind: 'sources' }
  /**
   * Every service Sonos offers, for adding one detection missed.
   *
   * Detection reads the household — its accounts, its favourites, its saved
   * stations — and a service that is set up but has none of those leaves no
   * trace to find. This is the deliberate way past that: a long list nobody
   * has to look at unless something they know they have is absent.
   */
  | { kind: 'catalog' }
  /**
   * The contents of one item — an album's tracks, an artist's albums, a
   * playlist's tracks.
   *
   * The reason browsing stopped being a flat list: tapping an album should be
   * able to mean "show me track 7", not only "play the whole thing".
   */
  | { kind: 'item'; uri: string; offset?: number }
  /** Content played or pinned through this app. */
  | { kind: 'shelf'; shelf: 'recent' | 'pinned' }
  /** The actual rows of a player's queue. */
  | { kind: 'queue'; queueId: string; offset?: number };

/** A single flat list — a library page, or one section of search results. */
export interface BrowseList {
  kind: 'list';
  items: MediaItem[];
  offset: number;
  /** Whether another page exists. */
  more: boolean;
  /**
   * This service needs connecting before it can answer, and its `sid`.
   *
   * The difference between an explanation and a button. "Connect SoundCloud
   * first" told somebody what was wrong and gave them nowhere to do anything
   * about it; carrying the id means the empty state can offer the pairing
   * flow where they are already looking.
   */
  connect?: number;
  /**
   * Why this list is empty, when it is.
   *
   * An empty list and a broken one look identical on a wall panel, and the
   * commonest empty list here is entirely correct — a household with no NAS
   * share has no Albums, and saying so is the difference between "this works
   * and you have none" and "this is broken".
   */
  note?: string;
}

/** Search results, grouped by media type in the order they should be shown. */
export interface BrowseGroups {
  kind: 'groups';
  groups: { name: string; items: MediaItem[] }[];
}

/**
 * A page of the actual queue.
 *
 * This is the thing the Home Assistant integration could not give us: a
 * summary with a current item and a count, but never the rows, nor the
 * commands that reorder and remove them. Those exist only on the speaker's
 * own API, which is why the backend talks to it directly.
 */
export interface QueuePage {
  kind: 'queuePage';
  queueId: string;
  entries: QueueEntry[];
  offset: number;
  /** Total items, so the panel can show "12 of 340" without walking it. */
  total: number;
  /** Which index is playing, so the current row can be marked. */
  current: number | null;
}

export type BrowseResult = BrowseList | BrowseGroups | QueuePage;

/* ── Music commands ────────────────────────────────────────────────────── */

/** What to do with the queue when playing something new. */
export type Enqueue = 'play' | 'replace' | 'next' | 'replace_next' | 'add';

/**
 * Everything the panel can ask of a speaker.
 *
 * A closed set of verbs, deliberately, and the reason is a safety property
 * rather than tidiness. Sonos's local API has no authentication, and the same
 * port that pauses a track can rename rooms, rewrite alarms and write
 * music-service credentials. With an upstream command name on the wire the
 * guarantee is "the allow-list is complete" — something that can be
 * overlooked into being false. With a verb it is "no other action exists",
 * which cannot.
 *
 * `player` is always a player id, never a queue id: a Sonos queue belongs to a
 * group rather than to a speaker, and resolving that is the backend's job.
 */
export type MusicCommand =
  | { verb: 'playPause' | 'play' | 'pause' | 'stop' | 'next' | 'previous'; player: string }
  /** Seconds from the start of the current track. */
  | { verb: 'seek'; player: string; seconds: number }
  /** 0-100. Both systems use that scale; converting anywhere is a bug. */
  | { verb: 'volume'; player: string; level: number }
  | { verb: 'mute'; player: string; muted: boolean }
  /** Accepted and refused: Sonos speakers have no power concept. */
  | { verb: 'power'; player: string; on: boolean }
  | { verb: 'shuffle'; player: string; on: boolean }
  | { verb: 'repeat'; player: string; mode: string }
  /** Set the group led by `player` to exactly these members. Absolute. */
  | { verb: 'group'; player: string; members: string[] }
  | { verb: 'ungroup'; player: string }
  | {
      verb: 'playItem';
      player: string;
      item: string;
      enqueue: Enqueue;
      radio?: boolean;
      media?: MediaItem;
    }
  | { verb: 'pin'; player: string; item: string; media: MediaItem; on: boolean }
  /** Move the current group and queue to another room. */
  | { verb: 'handoff'; player: string; target: string }
  | { verb: 'queueJump'; player: string; index: number }
  /** `by` is a position shift, not an index. */
  | { verb: 'queueMove'; player: string; item: string; by: number }
  | { verb: 'queueRemove'; player: string; item: string }
  | { verb: 'queueClear'; player: string }
  | { verb: 'favorite'; player: string; item: string; on: boolean }
  /**
   * Volume for the whole group at once, 0-100.
   *
   * Every speaker in the group moves and their balance is kept, which is what
   * makes it different from setting each one to the same number: that would
   * flatten a deliberately quiet speaker up to match the others. The
   * arithmetic is shared/volume.ts, the same the panel draws with.
   */
  | { verb: 'groupVolume'; player: string; level: number }
  /** Tone, −10 to +10. Per speaker, like volume. */
  | { verb: 'bass' | 'treble'; player: string; level: number }
  | { verb: 'loudness'; player: string; on: boolean }
  /** Blend the end of one track into the next. Per group. */
  | { verb: 'crossfade'; player: string; on: boolean }
  /**
   * Stop this group after `minutes`. Zero cancels a running timer.
   *
   * Sonos holds the timer itself, so it survives this backend restarting —
   * which is the whole reason not to implement it with a `setTimeout` here.
   */
  | { verb: 'sleep'; player: string; minutes: number }
  /**
   * Play a physical input instead of the queue.
   *
   * `tv` is a soundbar's optical or HDMI-ARC input and `line` an analogue one;
   * `queue` puts a speaker back on its own queue, which is how you leave.
   * A speaker without the named input refuses, and that refusal is the answer
   * rather than something to pre-empt with a capability table.
   */
  | { verb: 'input'; player: string; source: 'tv' | 'line' | 'queue' };

/**
 * Every verb, for the runtime check the type system cannot do.
 *
 * A panel is a device on a wall that anyone can touch, and the socket carries
 * JSON — so "the union is exhaustive" is a compile-time fact about our code,
 * not about what arrives. Checking membership here is what makes an
 * unrecognised verb a refusal rather than a silent no-op, and it is the
 * property the test suite asserts in place of the old allow-list of upstream
 * command names.
 */
export const MUSIC_VERBS: readonly string[] = [
  'playPause',
  'play',
  'pause',
  'stop',
  'next',
  'previous',
  'seek',
  'volume',
  'mute',
  'power',
  'shuffle',
  'repeat',
  'group',
  'ungroup',
  'playItem',
  'pin',
  'handoff',
  'queueJump',
  'queueMove',
  'queueRemove',
  'queueClear',
  'favorite',
  'groupVolume',
  'bass',
  'treble',
  'loudness',
  'crossfade',
  'sleep',
  'input',
];

/** How many items one library page holds. Fixed here so a panel cannot ask
 *  for five hundred rows and then be killed for the memory it took. */
export const BROWSE_PAGE = 60;
/** Per-type cap on search results. */
export const SEARCH_LIMIT = 12;

/* ── Server → panel ────────────────────────────────────────────────────── */

/* ── Elgato Key Lights ─────────────────────────────────────────────────── */

/**
 * One Key Light, as the panel sees it.
 *
 * Normalised away from Elgato's wire format on the backend: `on` is a
 * boolean rather than 0/1, and `temperature` is KELVIN rather than the mired
 * value the light actually speaks. The panel should never have to know that
 * 213 means 4700 K, and the conversion has exactly one home.
 */
/**
 * What a television in `controls.tvs` is doing, as far as the backend knows.
 *
 * `input` is the socket it is showing — HDMI_2 — or null when it is off, or
 * showing an app rather than an input. Null is a real answer and is drawn as
 * one: a key that keeps the last label would be confidently wrong exactly
 * when somebody has changed the input with the TV's own remote.
 */
export interface TvState {
  id: string;
  input: string | null;
  /**
   * True when the television itself said so, false when this is only the
   * input the panel last selected.
   *
   * The distinction is shown rather than smoothed over: a set that never
   * reports its foreground app leaves the panel with nothing but its own
   * last instruction, which somebody holding the remote can have made wrong.
   */
  confirmed: boolean;
  /**
   * True when the set says it is on, false when it is in standby, has its
   * screen off or does not answer, null until the backend has heard from it
   * — a set not yet paired is never asked.
   *
   * Off and unreachable are one state here, unlike a display's: a webOS set
   * that is off has no network to answer with unless Quick Start+ keeps it.
   */
  power: boolean | null;
  /**
   * Whether the set has accepted this backend — somebody pressed Yes on its
   * prompt, once. Until then Settings offers to pair it. False for a moment
   * after a restart too, until the stored key has been read.
   */
  paired: boolean;
}

/**
 * What a device in `controls.roomos` is presenting, as the device reports it.
 *
 * `connector` is the video input connector on screen as a presentation, or
 * null when nothing is being presented. Unlike a television this is never a
 * guess: the device pushes every change, so there is no "assumed" state.
 */
export interface RoomosState {
  id: string;
  /** False while the xAPI connection is down; `connector` is then null. */
  reachable: boolean;
  connector: number | null;
  /**
   * What the device calls each input connector, by id — `HDMI`, `USB-C`.
   * The fallback label for a connector the config does not rename.
   */
  connectors: { id: number; type: string; connected: boolean | null }[];
  /** `Audio Volume`, 0–100, or null when unknown or unreachable. */
  volume: number | null;
  /** `Audio VolumeMute`, or null when unknown or unreachable. */
  muted: boolean | null;
}

/**
 * A Samsung MDC display in `controls.displays`, as it last answered.
 *
 * Polled rather than pushed — MDC has no notifications — so this is at most
 * one poll interval stale for a change made with the display's own remote,
 * and exact for a change made from the panel, which re-reads after every
 * command.
 */
export interface DisplayState {
  id: string;
  /** False when the display did not answer; every other field is then last-known. */
  reachable: boolean;
  /** True on, false in standby, null when never read. */
  power: boolean | null;
  /** 0–100, or null when unknown or the model has no audio. */
  volume: number | null;
  muted: boolean | null;
  /** The MDC source name — HDMI1, DISPLAY_PORT_1 — or null when unknown. */
  input: string | null;
}

export type AppleTvPairingState = 'idle' | 'starting' | 'pin' | 'paired' | 'error';

/**
 * Something the app playing on an Apple TV will take a command for.
 *
 * These are the app's to offer, not the Apple TV's: tvOS passes a remote's
 * pause or seek on to whichever app is playing, and only the commands that
 * app registered for arrive anywhere. `seek` is "go to this second"; the two
 * skips are "go on, or back, by so many".
 */
export type AppleTvAbility =
  | 'play' | 'pause' | 'stop' | 'next' | 'previous'
  | 'seek' | 'skip_forward' | 'skip_backward';

/** An app installed on an Apple TV, as the Apple TV lists it. */
export interface AppleTvApp {
  /** Its bundle id: `com.ellisn.Zuno`. */
  id: string;
  name: string;
}

/** Live state from a configured Apple TV. Credentials never leave the backend. */
export interface AppleTvState {
  id: string;
  name: string;
  reachable: boolean;
  paired: boolean;
  pairing: AppleTvPairingState;
  /** Which protocol the current/next PIN enables. */
  pairingTarget: 'remote' | 'media' | null;
  power: 'on' | 'off' | 'unknown';
  playback: 'idle' | 'loading' | 'paused' | 'playing' | 'stopped' | 'seeking';
  mediaType: 'unknown' | 'video' | 'music' | 'tv';
  title: string | null;
  artist: string | null;
  album: string | null;
  app: string | null;
  /**
   * The bundle id of the app `app` names — the one that is playing, which is
   * not always the one in front. Null while no app is playing anything.
   * Absent, like `can`, when it cannot be told: from a bridge older than
   * this, and from an Apple TV connected without its now-playing channel.
   */
  appId?: string | null;
  /**
   * What that app takes a command for right now, in a fixed order. Empty
   * while nothing is playing, and for an app that registers for nothing —
   * which is not the same as absent, which is "this cannot be read".
   */
  can?: AppleTvAbility[];
  /** The series, season and episode, from an app that says which. */
  series?: string | null;
  season?: number | null;
  episode?: number | null;
  /**
   * The app's own name for what is playing, when it publishes one. What it
   * means is the app's business: a Plex client may well put a rating key
   * here, and nothing says it must.
   */
  contentId?: string | null;
  /** Authenticated path served by the backend; never a device address. */
  artwork: string | null;
  elapsed: number | null;
  duration: number | null;
  elapsedAt: number | null;
  error: string | null;
}

/**
 * The kinds of device Settings can add, each named for its list in
 * `controls`: `appleTv` is `controls.appleTvs`, `keylight` is
 * `controls.keylights`, `tv` (an LG television) is `controls.tvs` and
 * `display` (a Samsung display, over MDC) is `controls.displays`.
 *
 * Not here on purpose: a Cisco device and an SSH host, which need a password
 * from `.env` — a panel naming where that password is sent is exactly what
 * the file is there to prevent — and a monitor driven over DDC, which is
 * reached through another computer.
 */
export const ADDABLE_DEVICE_KINDS = ['appleTv', 'keylight', 'tv', 'display'] as const;
export type AddableDeviceKind = (typeof ADDABLE_DEVICE_KINDS)[number];

/**
 * Setting devices up from Settings, without an edit to dashboard.yaml.
 *
 * `find` has the BACKEND look for devices of one kind — on its network, or
 * at one address — and `add` names one of the addresses that search
 * returned. A panel never hands the backend an address to start talking to:
 * it can only pick from what the backend itself found answering as that kind
 * of device, which is the same rule every key press follows (an id, looked
 * up on the backend).
 *
 * `rename` and `remove` apply to devices added this way and to no others;
 * one written in dashboard.yaml is changed in dashboard.yaml. `pair` puts an
 * LG television's "allow this device?" prompt back on its screen.
 *
 * `mac` is the one thing a panel may say about a device beyond its name: the
 * MAC address of a television added here, for when the backend could not
 * read it. It is where a wake-up packet is broadcast to and nothing else —
 * nothing connects to it and no secret is sent to it.
 */
export type DeviceSetupRequest =
  | { op: 'find'; kind: AddableDeviceKind; host?: string }
  | { op: 'add'; kind: AddableDeviceKind; address: string; name: string }
  | { op: 'rename'; kind: AddableDeviceKind; device: string; name: string }
  | { op: 'remove'; kind: AddableDeviceKind; device: string }
  | { op: 'pair'; kind: 'tv'; device: string }
  | { op: 'mac'; kind: 'tv'; device: string; mac: string };

/** A device a search found. */
export interface DeviceFound {
  /** Where it answered. What `add` quotes back. */
  address: string;
  /** What the device calls itself: "Living Room", or just "Apple TV". */
  name: string;
  /** "Apple TV 4K (gen 3)", "Elgato Key Light", when it says. */
  model: string | null;
  /** The name of the configured device of this kind at this address, when there is one. */
  configured: string | null;
}

export type DeviceSetupResult =
  | { op: 'find'; found: DeviceFound[] }
  /** `device` is the id it has in its list in `controls`. */
  | { op: 'add' | 'rename' | 'remove' | 'mac'; device: string }
  /**
   * `waiting`: the television has its prompt up and is waiting for somebody
   * to accept it with the remote. False when it was paired already.
   */
  | { op: 'pair'; device: string; waiting: boolean };

/** The longest name Settings will give a device. */
export const DEVICE_NAME_MAX = 40;

/* ── Rooms, edited from Settings ───────────────────────────────────────── */

/**
 * Caps on a room made or changed in Settings, so that nothing connected to
 * the backend can grow the file it keeps them in without end. A room written
 * in dashboard.yaml has none of them.
 */
export const ROOM_LIMITS = {
  /** Rooms in the house, counting dashboard.yaml's. */
  rooms: 32,
  /** Things in one room. */
  entities: 64,
  nameMax: DEVICE_NAME_MAX,
  iconMax: 32,
  /** How many things `entities` offers at most. */
  choices: 3000,
} as const;

/**
 * A room as Settings sends it: everything about it but its id, which is the
 * backend's to give and never changes afterwards.
 */
export interface RoomEdit {
  name: string;
  /** An icon name from the panel's set. One the panel does not have draws as the plain room icon. */
  icon: string;
  /** Whole, and in order. `name` is what a tile calls it, in place of Home Assistant's own name. */
  entities: { entity: string; name?: string }[];
}

/**
 * Rooms, added, changed and removed from Settings without an edit to
 * dashboard.yaml.
 *
 * The same rule as `DeviceSetupRequest`, for the same reason: a panel never
 * names something for the backend to reach that the backend did not find for
 * itself. `entities` is the BACKEND listing what Home Assistant has that a
 * room could hold, and `save` takes only things from that list, things
 * dashboard.yaml already names, and things already in the room. A lock, or
 * a cover that is a door, a garage door or a gate, is never on that list:
 * those reach the dashboard by being written in the file, so that what a
 * panel can open is still exactly what somebody typed there.
 *
 * `save` carries the whole room (the same reasoning as `page-layout`: it is
 * idempotent, and two editors cannot interleave into a room neither made);
 * `room: null` makes a new one. `order` is every room's id in the order
 * wanted. `reset` forgets everything Settings changed and goes back to the
 * rooms as dashboard.yaml has them.
 */
export type RoomEditRequest =
  | { op: 'entities' }
  | { op: 'save'; room: string | null; edit: RoomEdit }
  | { op: 'remove'; room: string }
  | { op: 'order'; rooms: string[] }
  | { op: 'reset' };

/** Something Home Assistant has that could go in a room. */
export interface RoomEntityChoice {
  entity: string;
  /** What Home Assistant calls it. */
  name: string;
  /** The Home Assistant area it is in, when it has one and the backend could read it. */
  area: string | null;
}

export type RoomEditResult =
  | { op: 'entities'; entities: RoomEntityChoice[] }
  /** `room` is the id it has in `rooms`. */
  | { op: 'save' | 'remove'; room: string }
  | { op: 'order' | 'reset' };

export type AppleTvCommand =
  | 'up' | 'down' | 'left' | 'right' | 'select' | 'menu' | 'home'
  | 'play_pause' | 'play' | 'pause' | 'stop' | 'next' | 'previous'
  | 'skip_forward' | 'skip_backward' | 'volume_up' | 'volume_down'
  | 'power_on' | 'power_off' | 'screensaver';

export interface AppleTvSwipe {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  durationMs: number;
}

/**
 * One step of a finger on an Apple TV's touch surface, sent as it happens.
 *
 * A swipe used to be sent whole, once the finger had lifted, and replayed to
 * the Apple TV at one even speed: nothing moved until you let go, and then it
 * moved without the flick you had given it. These go while the finger is
 * still down, so the Apple TV follows it, and works out for itself how far to
 * coast from the way the finger left.
 */
export interface AppleTvTouch {
  phase: 'start' | 'move' | 'end';
  /** 0–1000 across and down the touch surface. Whole numbers. */
  x: number;
  y: number;
  /**
   * Milliseconds since the finger came down, by the panel's own clock: when
   * the finger was there, which is not when the message arrives.
   */
  at: number;
}

export interface KeyLightState {
  id: string;
  name: string;
  /** False when the light did not answer. Its last known values are kept. */
  reachable: boolean;
  on: boolean;
  /** 0–100, the light's own scale. */
  brightness: number;
  /** Kelvin, 2900–7000. */
  temperature: number;
}

/** The range every Elgato Key Light supports, in Kelvin. */
export const KEY_LIGHT_MIN_KELVIN = 2900;
export const KEY_LIGHT_MAX_KELVIN = 7000;

/* ── Plex ──────────────────────────────────────────────────────────────── */

/** What a Plex row is. Plex's own `type`, narrowed to what the panel draws. */
export type PlexKind =
  | 'library' | 'movie' | 'show' | 'season' | 'episode'
  | 'artist' | 'album' | 'track' | 'clip' | 'folder'
  | 'collection' | 'playlist';

/**
 * One row of the Plex browser.
 *
 * `id` is Plex's ratingKey for an item, or a library section key for a
 * library. It comes from a previous answer, so the panel never composes one,
 * and the backend only ever uses it as a path segment on its own Plex server.
 */
export interface PlexItem {
  id: string;
  kind: PlexKind;
  title: string;
  /** Second line: the show and episode number, the year, the artist. */
  subtitle: string | null;
  /** Authenticated artwork path on this origin (`/img/art?k=…`), never Plex's. */
  art: string | null;
  /**
   * The wide picture Plex keeps behind a title — a still from the film, the
   * show's key art — on this origin like `art`. For the page a title opens
   * into; null when Plex has none, and for music and libraries.
   */
  backdrop: string | null;
  /**
   * An episode's own frame, on this origin like `art`. An episode's `art` is
   * its show's poster, which is right on a shelf and says nothing down a
   * season, where every row would carry the same one. Episodes only.
   */
  still?: string | null;
  /** What it is about, in Plex's words, cut to a paragraph. */
  summary: string | null;
  /** Has children to open — a library, a show, a season, an album. */
  browsable: boolean;
  /** Can be sent to a player. */
  playable: boolean;
  /** Length in seconds, for a single playable item. */
  duration: number | null;
  /** Where it was left off, in seconds. Present when there is somewhere to resume. */
  resume: number | null;
  /**
   * Watched at least once — or, for a show or a season, all of it. Left out
   * for anything that cannot be watched, and where Plex did not say.
   */
  watched?: boolean;
}

/** Somewhere a Plex item can be sent. */
export interface PlexTarget {
  /**
   * `atv:<config id>` for a configured Apple TV, `plex:<machine id>` for any
   * other Plex player — Plex HTPC on a computer, a phone, a television's app.
   */
  id: string;
  name: string;
  /** What it is, for the second line: "Apple TV", "Plex for Android (TV)"… */
  product: string;
  /** A configured Apple TV — Plex is opened on it before anything is sent. */
  appleTv: string | null;
}

/**
 * An audio track or a set of subtitles, by Plex's own stream id.
 *
 * Subtitles always carry an entry with id `0`, which is "none" — Plex's own
 * way of saying it, so it goes back to Plex unchanged.
 */
export interface PlexStream {
  id: string;
  label: string;
  selected: boolean;
}

/** One file Plex holds for a title, when it holds more than one. */
export interface PlexVersion {
  /** Its place in Plex's list, which is what a player is told. */
  index: number;
  /** "4K · HEVC · 58 Mbps". */
  label: string;
}

export interface PlexPerson {
  name: string;
  /** The part they play. Null for crew. */
  role: string | null;
  art: string | null;
}

/**
 * Everything a title's own page shows beyond the row it was opened from.
 *
 * Asked for when the page opens rather than sent with every row: it is a
 * second request to Plex per title, and a library page has sixty of them.
 */
export interface PlexDetails {
  item: PlexItem;
  tagline: string | null;
  /** "PG-13", "Warner Bros." — facts the row's subtitle does not carry. */
  facts: string[];
  /** "4K", "Dolby Vision", "Atmos": what the file is, in the words on the box. */
  badges: string[];
  /** "Critics 92%", "Audience 8.4". */
  ratings: { source: string; value: string }[];
  genres: string[];
  directors: string[];
  cast: PlexPerson[];
  /** Empty unless there is a choice to make. */
  versions: PlexVersion[];
  audio: PlexStream[];
  subtitles: PlexStream[];
  /** Trailers and extras, playable like anything else. */
  extras: PlexItem[];
  /** For a show or a season: the episode to carry on with. */
  next: PlexItem | null;
}

/** A letter of a library listed by title: "#" for digits and symbols, then A to Z. */
export interface PlexLetter {
  letter: string;
  /** How many titles come before its first one. */
  offset: number;
}

/** How a library is ordered. Plex has dozens of these; a wall panel has four. */
export type PlexSort = 'title' | 'added' | 'released' | 'rating';

/** What narrows a library listing. All optional; none is the whole library. */
export interface PlexFilter {
  unwatched?: boolean;
  sort?: PlexSort;
  /** A genre id from a `genres` answer. */
  genre?: string;
}

/** Something a player can be asked to do right now — a button to draw. */
export type PlexControl =
  | 'play' | 'pause' | 'stop' | 'seek' | 'back' | 'forward'
  | 'next' | 'previous' | 'audio' | 'subtitles' | 'volume';

/**
 * What a panel asks of a player.
 *
 * `value` is seconds for `seek`, a `PlexStream.id` for `audio` and
 * `subtitles`, and a level from 0 to 100 for `volume`. `skip` jumps past
 * whichever marker is on screen; `up_next` goes to the episode being offered.
 */
export type PlexControlOp =
  | 'play' | 'pause' | 'play_pause' | 'stop' | 'seek' | 'back' | 'forward'
  | 'next' | 'previous' | 'skip' | 'up_next' | 'audio' | 'subtitles' | 'volume';

/** How far `back` and `forward` move, in seconds. */
export const PLEX_STEP_BACK = 10;
export const PLEX_STEP_FORWARD = 30;

/** An intro or the credits, as Plex found them. Seconds from the start. */
export interface PlexMarker {
  kind: 'intro' | 'credits';
  from: number;
  to: number;
}

/**
 * A chapter of a film, as Plex has it. Seconds from the start.
 *
 * Sent only when there is more than one: a film that is a single chapter has
 * nowhere to jump to.
 */
export interface PlexChapter {
  title: string;
  from: number;
  to: number;
  /** A still from where it starts, on this origin like every other picture. */
  art: string | null;
}

/** How far apart the frames of a film's preview strip are asked for, in seconds. */
export const PLEX_PREVIEW_STEP = 10;

/**
 * A sleep timer on a player: stop at a time, or when what is playing ends.
 *
 * `at` is the backend's clock, like every other moment it sends.
 */
export type PlexSleep = { kind: 'time'; at: number } | { kind: 'end' };

/** The lengths a sleep timer is offered in, in minutes. */
export const PLEX_SLEEP_MINUTES = [15, 30, 45, 60, 90] as const;
/** The longest one the backend will hold. */
export const PLEX_SLEEP_MAX_MINUTES = 12 * 60;

/** A subtitle the server can fetch for a title that does not have it yet. */
export interface PlexFoundSubtitle {
  /** From a `subtitles` answer, and only good for the title it was found for. */
  key: string;
  /** What the provider calls it — usually the release it was timed to. */
  title: string;
  /** "English". */
  language: string;
  /** "OpenSubtitles"; null when the server does not say. */
  provider: string | null;
  /** Written for the deaf and hard of hearing: sounds as well as speech. */
  hearingImpaired: boolean;
  /** Only the lines spoken in another language. */
  forced: boolean;
}

/**
 * What a player is playing through Plex.
 *
 * The position is sent with the moment it was read, like every other
 * position on the panel (components/Progress.tsx): the panel moves the bar
 * itself and only hears again when something actually changes.
 *
 * Markers are sent whole rather than as "skip is on screen now", for the same
 * reason — which one applies depends on a position the panel is computing.
 */
export interface PlexPlaying {
  item: PlexItem;
  state: 'playing' | 'paused' | 'buffering';
  /** Seconds, as of `positionAt`. */
  position: number;
  positionAt: number;
  duration: number | null;
  /** What it can be asked to do right now. */
  can: PlexControl[];
  audio: PlexStream[];
  subtitles: PlexStream[];
  markers: PlexMarker[];
  /** Empty when the file has none, or only one. */
  chapters: PlexChapter[];
  /**
   * Where a frame of the film is found, for the picture over the scrub bar:
   * an artwork path on this origin that takes `&n=<milliseconds>`. Null when
   * the server has made no preview thumbnails for the file.
   */
  previews: string | null;
  /** The episode after this one. */
  next: { id: string; title: string; art: string | null } | null;
  /** "Direct Play", "Transcoding to 1080p"; null when the server does not say. */
  delivery: string | null;
  /**
   * The player's own volume, 0–100, when it reports one and takes a new one
   * (`can` then has `volume`). Null for a player that leaves sound to the
   * television — an Apple TV, whose volume keys are the Apple TV's.
   */
  volume: number | null;
}

/**
 * One place Plex plays, and what it is doing: every configured Apple TV,
 * whether or not Plex is open on it, and any other Plex player on the LAN
 * that is answering.
 */
export interface PlexPlayerState {
  /** A `PlexTarget.id`. */
  id: string;
  name: string;
  product: string;
  appleTv: string | null;
  /**
   * Plex is open there and answering remote control. False for an Apple TV
   * that is asleep or showing something else — it can still be played TO,
   * since opening Plex is part of that.
   */
  ready: boolean;
  playing: PlexPlaying | null;
  /** A sleep timer set on it, by any panel. */
  sleep: PlexSleep | null;
}

/** Something being watched from this server, on any device, by anyone. */
export interface PlexSession {
  /** The server's own key for the session. */
  id: string;
  user: string | null;
  /** The device's name — "Living Room", "Sam's iPhone". */
  device: string;
  product: string;
  /** A `PlexPlayerState.id`, when it is one of the players above. */
  target: string | null;
  title: string;
  subtitle: string | null;
  art: string | null;
  state: 'playing' | 'paused' | 'buffering';
  position: number;
  positionAt: number;
  duration: number | null;
  delivery: string | null;
  /** On this network rather than away from home. */
  local: boolean;
}

/** Plex as it is right now. Pushed whenever it changes. */
export interface PlexLive {
  players: PlexPlayerState[];
  sessions: PlexSession[];
}

export const EMPTY_PLEX_LIVE: PlexLive = { players: [], sessions: [] };

/** One line of the Plex players check: what was asked, and what answered. */
export interface PlexCheckRow {
  label: string;
  /** Null for a line that is information rather than a pass or a fail. */
  ok: boolean | null;
  detail: string;
}

export interface PlexCheck {
  id: string;
  name: string;
  rows: PlexCheckRow[];
}

/** Page size for Plex listings. Same reasoning as `BROWSE_PAGE`. */
export const PLEX_PAGE = 60;

/** The longest search worth sending. */
export const PLEX_QUERY_MAX = 80;

export type PlexRequest =
  /**
   * Continue Watching, Recently Added and the libraries, as one front page.
   *
   * `libraries` is which libraries this panel has (`PanelPrefs.plexLibraries`):
   * a list is exactly those, by id, and everything from any other library is
   * left off the page; null is every library. A page that sends no
   * `libraries` at all is one from before panels chose, and is answered as
   * it used to be, with the libraries as the last of `sections`.
   */
  | { kind: 'home'; libraries?: string[] | null }
  /** Every movie and TV library the server has, whatever this panel shows: for Settings, to choose among. */
  | { kind: 'libraries' }
  /**
   * What is inside something: a library's titles, a show's seasons, a
   * collection's films, a playlist's items.
   *
   * `of` is the kind of the thing being opened, from the row it was opened
   * from. `view: 'collections'` lists a library's collections rather than
   * its titles. `filter` only applies to a library.
   */
  | { kind: 'open'; id: string; of: PlexKind; view?: 'collections'; offset?: number; filter?: PlexFilter }
  /** The genres a library has anything in, for the filter. */
  | { kind: 'genres'; id: string }
  /**
   * Where each letter starts in a library listed by title, under the same
   * `filter` as the listing — for the rail down its side. Only by title: the
   * order of any other sort has no letters in it.
   */
  | { kind: 'letters'; id: string; filter?: PlexFilter }
  /** `libraries` as for `home`: a panel that left a library off does not find its titles either. */
  | { kind: 'search'; query: string; libraries?: string[] | null }
  /** A title's own page. */
  | { kind: 'details'; id: string }
  /** Everywhere this could be played right now. */
  | { kind: 'targets' }
  /**
   * Play an item somewhere.
   *
   * `target` is a `PlexTarget.id` from a `targets` answer. `resume` false
   * starts from the beginning even when Plex has a place saved. `audio`,
   * `subtitles` and `version` are choices made on the title's page, from its
   * `details`; left out, Plex's own choice stands.
   */
  | {
      kind: 'play';
      id: string;
      target: string;
      resume: boolean;
      of?: PlexKind;
      audio?: string;
      subtitles?: string;
      version?: number;
    }
  /** Ask a player to do something to what it is playing. */
  | { kind: 'control'; target: string; op: PlexControlOp; value?: number | string }
  /** Carry on watching in another room: start it there at the same place, stop it here. */
  | { kind: 'move'; from: string; to: string }
  /**
   * Bring a title's page up on a player that has Plex open and idle. Never
   * wakes anything or opens the app: it is for a television somebody is
   * already sitting in front of.
   */
  | { kind: 'show'; id: string; target: string }
  | { kind: 'mark'; id: string; watched: boolean }
  /**
   * Stop a player later: in `after` minutes, or `'end'` for when what it is
   * playing finishes. Null takes the timer off. Held by the backend, so it
   * fires whether or not a panel is still connected.
   */
  | { kind: 'sleep'; target: string; after: number | 'end' | null }
  /**
   * Subtitles the server can fetch for what a player is playing, in one
   * language (a two- or three-letter code; English when left out).
   */
  | { kind: 'subtitles'; target: string; language?: string }
  /** Fetch one of them and put it on. `key` is from the `subtitles` answer. */
  | { kind: 'subtitle'; target: string; key: string }
  /** Ask every configured Apple TV's Plex what it answers, for Settings. */
  | { kind: 'check' };

export type PlexResult =
  | {
      kind: 'home';
      /** Server name, for the header. */
      server: string;
      sections: { title: string; items: PlexItem[] }[];
      /**
       * The one to carry on with: the first of Continue Watching, which is
       * also still the first item of the first section. Null when nothing
       * is part-way through or next in line.
       */
      hero: PlexItem | null;
      /** The libraries this panel has, in the server's order: the links across the top of the page. */
      libraries: PlexItem[];
    }
  /** Every movie and TV library the server has. */
  | { kind: 'libraries'; libraries: PlexItem[] }
  /** `total` is how many there are in all, of which `items` is one page from `offset`. */
  | { kind: 'list'; items: PlexItem[]; offset: number; more: boolean; total: number }
  | { kind: 'genres'; genres: { id: string; title: string }[] }
  /**
   * Each letter that has titles under it, in the library's own order, with
   * how far into the listing it starts. `total` is how many titles the
   * letters cover between them — the same number as the listing's, or the
   * two were not counting the same thing and the offsets are not to be used.
   */
  | { kind: 'letters'; letters: PlexLetter[]; total: number }
  | { kind: 'search'; sections: { title: string; items: PlexItem[] }[] }
  | { kind: 'details'; details: PlexDetails }
  | { kind: 'targets'; targets: PlexTarget[] }
  /** Where it ended up playing, for the confirmation. */
  | { kind: 'played'; target: string }
  | { kind: 'ok' }
  | { kind: 'subtitles'; found: PlexFoundSubtitle[] }
  /**
   * A fetched subtitle is on. `restarted` when the player would not switch
   * to a track it had not seen and was started again where it was instead.
   */
  | { kind: 'subtitle'; label: string; restarted: boolean }
  | { kind: 'check'; server: PlexCheckRow[]; players: PlexCheck[] };

/* ── Seerr ─────────────────────────────────────────────────────────────── */

/** What Seerr deals in: a film or a show. Its own `mediaType`. */
export type SeerrMedia = 'movie' | 'tv';

/**
 * Where a title stands between "nobody has asked" and "it is in Plex".
 *
 * `partial` is a show with some of its seasons in Plex. `pending` has been
 * asked for and is waiting for somebody to approve it; `processing` is
 * approved and on its way.
 */
export type SeerrState = 'available' | 'partial' | 'processing' | 'pending' | 'none';

/**
 * One film or show Seerr found — anything there is, in the library or not.
 *
 * `id` is TMDB's number for it, which with `media` is what a request names.
 * It comes from a search answer, so the panel never composes one.
 */
export interface SeerrItem {
  id: number;
  media: SeerrMedia;
  title: string;
  /** The year it came out, when anybody knows. */
  year: number | null;
  /** On this origin, like a Plex row's: never the address the picture came from. */
  art: string | null;
  backdrop: string | null;
  summary: string | null;
  state: SeerrState;
  /**
   * The same title on the Plex server, as a row of the Plex page: what "In
   * Plex" opens. Null when it is not there — and when it is in a library
   * this panel was not given, which is marked but not opened.
   */
  plex: PlexItem | null;
}

/** A season of a show: the unit a show is requested in. Specials are left out. */
export interface SeerrSeason {
  number: number;
  /** "Season 2", or what it is called. */
  title: string;
  episodes: number;
  state: SeerrState;
}

/** What a title's request page shows beyond the card it was opened from. */
export interface SeerrDetails {
  item: SeerrItem;
  tagline: string | null;
  /** "2 h 35 min", "3 seasons": facts the card does not carry. */
  facts: string[];
  ratings: { source: string; value: string }[];
  genres: string[];
  /** Empty for a film. */
  seasons: SeerrSeason[];
}

/** The connection to Seerr, as Settings shows it. Never the key. */
export interface SeerrStatus {
  configured: boolean;
  /** Where the address and the key are kept: the server's `.env`, or entered in Settings. */
  source: 'env' | 'settings' | null;
  /** The address, for whoever set it up to recognise. */
  url: string | null;
  /** It answered just now and took the key. */
  ok: boolean;
  version: string | null;
  /** Whose key it is: the Seerr user requests are made as. */
  user: string | null;
  /** Why not, when it did not. */
  error: string | null;
}

/** The most seasons one request names. Longer than any show has run. */
export const SEERR_SEASONS_MAX = 100;
/** The longest address and key Settings will send. */
export const SEERR_URL_MAX = 200;
export const SEERR_KEY_MAX = 200;

export type SeerrRequest =
  /**
   * Every film and show there is that matches, each marked with where it
   * stands. `libraries` as for a Plex search: a title in a library this
   * panel was not given is still marked as in Plex, but is not opened.
   */
  | { kind: 'search'; query: string; libraries?: string[] | null }
  /** A title's request page: where it stands now and, for a show, each season. */
  | { kind: 'details'; id: number; media: SeerrMedia; libraries?: string[] | null }
  /**
   * Ask for it. `seasons` is which of a show's — numbers from its `details`
   * — and a show needs at least one: there is no asking for all of a show
   * by leaving them out. A film has none.
   */
  | { kind: 'request'; id: number; media: SeerrMedia; seasons?: number[]; libraries?: string[] | null }
  /** Whether there is a Seerr, and whether it answers: for Settings. */
  | { kind: 'status' }
  /**
   * Connect one, from Settings. The backend asks that address whether it is
   * a Seerr and whether it takes the key before it keeps either, and the key
   * is sent nowhere else. Refused while `.env` names one: the file wins.
   */
  | { kind: 'connect'; url: string; apiKey: string }
  /** Forget the one connected in Settings. */
  | { kind: 'disconnect' };

export type SeerrResult =
  | { kind: 'search'; sections: { title: string; items: SeerrItem[] }[] }
  | { kind: 'details'; details: SeerrDetails }
  /**
   * It has been asked for. `state` is what Seerr made of the request —
   * approved at once, or waiting for somebody — and `details` the page as
   * it now stands, when Seerr answered a second question as well.
   */
  | { kind: 'requested'; state: SeerrState; details: SeerrDetails | null }
  | { kind: 'status'; status: SeerrStatus };

/* ── Zuno ──────────────────────────────────────────────────────────────── */

/**
 * Zuno is another app for the same Plex library, on the same Apple TVs.
 *
 * It does not speak Plex Companion, so nothing the Plex page sends reaches
 * it. What it takes is a link — `zuno://play?ratingKey=…` — opened on the
 * Apple TV the way an app shortcut is, and after that the Apple TV's own
 * remote protocol for the keys. What it is playing is learnt from three
 * places that each know a part of it: the Plex server's sessions (which
 * title, and with it the markers, the chapters and the next episode), the
 * Apple TV (where it is and whether it is paused) and Zuno's own Smart Home
 * webhook (that it started, paused, reached the credits or finished).
 *
 * None of that is promised by Zuno to anything but a person, and how much of
 * it works is down to the app and the Apple TV. So the page that drives it
 * is also where each part is tried and what came of it is written down.
 *
 * The panel never composes a link. It names a rating key, a TMDB id, a
 * search or a screening's code, and the backend writes the link from it.
 */

/** Zuno's bundle id on tvOS: what an Apple TV lists it as, and names it as while it plays. */
export const ZUNO_BUNDLE_ID = 'com.ellisn.Zuno';

/** The longest search worth handing to Zuno. */
export const ZUNO_QUERY_MAX = 80;

/** A screening's code as Zuno writes one — six letters and digits — with room either side. */
export const ZUNO_CODE_PATTERN = /^[A-Za-z0-9]{4,12}$/;

/** How many lines of what was sent, and what came of it, the page is given. */
export const ZUNO_ACTIVITY_MAX = 30;

/** Where a part of what is playing was learnt. */
export type ZunoSource = 'plex' | 'appletv' | 'webhook';

/**
 * What Zuno is playing on an Apple TV.
 *
 * A `PlexPlaying` and a little more, so that everything which draws one —
 * the bar, the time left, Skip Intro, the chapters — draws this too. `can`
 * is what can be done about it from here: `seek` only when Zuno offers the
 * Apple TV a seek, and `audio` and `subtitles` only in the sense that the
 * choice can be made on the server and the title started again.
 */
export interface ZunoPlaying extends PlexPlaying {
  /**
   * The Plex server named the title: `item.id` is its rating key, and the
   * markers, chapters, tracks and next episode are the server's. False when
   * only the Apple TV or Zuno's webhook said what is on — there is a title
   * and a position then, `item.id` is empty, and the rest is too.
   */
  known: boolean;
  /** Which of the three said anything about it, in a fixed order. */
  sources: ZunoSource[];
  /** Zuno said the end credits have begun. */
  credits: boolean;
  /** The Zuno profile watching, when its webhook says. */
  profile: string | null;
  /** "Dolby Vision", when its webhook says. */
  dynamicRange: string | null;
}

/** One Apple TV as somewhere Zuno plays. Every configured Apple TV is one. */
export interface ZunoPlayerState {
  /** `atv:<config id>`, as on the Plex page: the same Apple TV is the same target. */
  id: string;
  name: string;
  /** The Apple TV's id in `controls.appleTvs`. */
  appleTv: string;
  /** The Apple TV is paired and answering, so a link or a key can be sent. Asleep still counts: it is woken first. */
  ready: boolean;
  /** The Apple TV names Zuno as the app that is playing. */
  open: boolean;
  playing: ZunoPlaying | null;
  /** A sleep timer set on it, by any panel. */
  sleep: PlexSleep | null;
  /** When Zuno's webhook last called from this Apple TV, in ms since the epoch. Null when it never has. */
  heardAt: number | null;
}

/**
 * One line of what happened: a link that was sent, a key, a call from Zuno,
 * what was then seen to come of it, or what went wrong.
 */
export interface ZunoActivity {
  at: number;
  kind: 'link' | 'key' | 'heard' | 'seen' | 'problem';
  /** A `ZunoPlayerState.id`, or null for a call that could not be put to an Apple TV. */
  target: string | null;
  text: string;
}

/** Zuno as it is right now. Pushed whenever it changes. */
export interface ZunoLive {
  players: ZunoPlayerState[];
  /** Newest first, at most `ZUNO_ACTIVITY_MAX`. */
  activity: ZunoActivity[];
  /**
   * How Zuno's webhook is let in. `token`: ZUNO_WEBHOOK_TOKEN is set, and a
   * call must carry it as a Bearer token. `address`: it is not, and a call
   * is believed only when it comes from a configured Apple TV's own address.
   * The token itself is never sent to a panel.
   */
  webhook: 'token' | 'address';
}

export const EMPTY_ZUNO_LIVE: ZunoLive = { players: [], activity: [], webhook: 'address' };

/**
 * What a Zuno remote key asks for. `value` is seconds for `seek` and a
 * stream id for `audio` and `subtitles`.
 *
 * `skip` is the marker the position is inside (Skip Intro, Skip Credits);
 * `up_next` is the next episode, started by name rather than left to Zuno.
 */
/**
 * How a title is started in Zuno: by opening its page and pressing OK on it,
 * or by one of the two links Zuno documents as playing by themselves.
 */
export type ZunoWay = 'page' | 'ratingKey' | 'item';

export type ZunoControlOp =
  | 'play' | 'pause' | 'play_pause' | 'stop' | 'seek' | 'back' | 'forward'
  | 'next' | 'previous' | 'skip' | 'up_next' | 'audio' | 'subtitles';

export type ZunoRequest =
  /**
   * Play a Plex title in Zuno. `id` is a rating key from a Plex answer. A
   * show or a season plays the episode Plex would start; `resume: false` is
   * "from the beginning", done by seeking back once it has started, since
   * nothing Zuno is sent takes a position.
   *
   * `via` is how it is started. `page` opens the title's page and presses OK
   * on it, then checks that what started is what was asked for. The other
   * two are the links Zuno documents as playing by themselves: `ratingKey`
   * is `zuno://play?ratingKey=`, `item` is `zuno://item?serverID=…&play=1`,
   * which names the server too. Left out, it is the asking panel's choice
   * (`PanelPrefs.zunoLinkPlays`, `zunoItemLink`).
   */
  | { kind: 'play'; id: string; target: string; resume: boolean; via?: ZunoWay; audio?: string; subtitles?: string }
  /**
   * Bring a title's page up in Zuno without playing it. `tmdb` (the default
   * for a film or a show) opens it by its TMDB id; `item` by server and
   * rating key.
   */
  | { kind: 'show'; id: string; target: string; via?: 'item' | 'tmdb' }
  /** The same for something that is not in the library: a Seerr result's TMDB id. */
  | { kind: 'tmdb'; id: number; media: SeerrMedia; target: string }
  /** Open Zuno's search with this in it. */
  | { kind: 'search'; query: string; target: string }
  /** Join a Zuno screening by its code. */
  | { kind: 'screening'; code: string; target: string }
  /** Wake the Apple TV and open Zuno on it. */
  | { kind: 'open'; target: string }
  | { kind: 'control'; target: string; op: ZunoControlOp; value?: number | string }
  /** Carry on with what one Apple TV is playing on another. */
  | { kind: 'move'; from: string; to: string }
  /** Stop later: in so many minutes, at the end of what is playing, or (null) not at all. */
  | { kind: 'sleep'; target: string; after: number | 'end' | null }
  /** Look at everything Zuno depends on at one Apple TV, changing nothing. */
  | { kind: 'check'; target: string }
  /**
   * Find out whether Zuno obeys a seek or a skip, by sending one to what is
   * playing and watching the position. It moves the picture thirty seconds
   * on, which is why it is asked for and never done in passing.
   */
  | { kind: 'try'; target: string; what: 'seek' | 'skip' };

export type ZunoResult =
  /**
   * A link went to the Apple TV. `link` is what was sent, for the page to
   * show. `confirmed` is whether the Apple TV acknowledged it: some versions
   * of tvOS take a command and never answer, so false is "look at the
   * television", not "it failed" — and either way what Zuno made of the link
   * is only known from what is then seen to play.
   */
  | { kind: 'sent'; target: string; link: string; confirmed: boolean }
  | { kind: 'ok' }
  | { kind: 'check'; rows: PlexCheckRow[] }
  | { kind: 'tried'; row: PlexCheckRow };

export type ServerMessage =
  /** Always first. Complete snapshot; the panel can render immediately. */
  | {
      t: 'hello';
      config: DashboardConfig;
      states: Record<string, EntityState>;
      health: BackendHealth;
      /** Server time, so the panel's clock is right even if the device's isn't. */
      now: number;
      prefs: PanelPrefs;
      /** Every Sonos speaker, if a household was found. */
      players: Player[];
      /** Queue state for each of those players, keyed by queue id. */
      queues: PlayerQueue[];
      /** Every Elgato Key Light named in `controls.keylights`. */
      keylights: KeyLightState[];
      tvs: TvState[];
      roomos: RoomosState[];
      /** Every Samsung MDC display named in `controls.displays`. */
      displays: DisplayState[];
      appleTvs: AppleTvState[];
      /** Every place Plex plays and what is on, plus the server's sessions. */
      plex: PlexLive;
      /**
       * Every Apple TV as somewhere Zuno plays. Absent from a backend older
       * than the Zuno page, and empty from one where Zuno is switched off.
       */
      zuno?: ZunoLive;
      /** Music services this household has. Empty until they are discovered. */
      sources: MusicSource[];
    }
  /** Incremental entity state. */
  | { t: 'patch'; patch: StatePatch }
  /**
   * Speaker state changed.
   *
   * Sent whole rather than as a diff. A house has tens of speakers, not the
   * hundreds of entities that made diffing Home Assistant worth the
   * complexity, and a player carries its now-playing metadata — which changes
   * as a unit anyway when the track does.
   */
  | { t: 'players'; players: Player[]; queues: PlayerQueue[] }
  /**
   * Elgato Key Light state changed.
   *
   * Sent whole, like `players`: there are two or three of these and each one
   * is four fields. A diff would be larger than the thing it describes.
   */
  | { t: 'keylights'; lights: KeyLightState[] }
  /**
   * The music services changed — discovered, connected, or disconnected.
   *
   * Sent whole for the same reason as `players`: a household has a handful of
   * services and each is five short fields.
   */
  | { t: 'sources'; sources: MusicSource[] }
  /** Where a device link has got to, in answer to a `link` request. */
  | { t: 'link'; ref: number; link: ServiceLink }
  | { t: 'tvs'; tvs: TvState[] }
  | { t: 'roomos'; devices: RoomosState[] }
  | { t: 'displays'; displays: DisplayState[] }
  | { t: 'apple-tvs'; appleTvs: AppleTvState[] }
  /**
   * The answer to a `device-setup` request. A refusal is an `error` with
   * the same `ref`. An Apple TV that was added, renamed or removed also
   * arrives the ordinary way, for every panel: a `config` and an `apple-tvs`.
   */
  | { t: 'device-setup'; ref: number; result: DeviceSetupResult }
  /**
   * The answer to a `room-edit` request, with a refusal as an `error` of the
   * same `ref`. The rooms themselves arrive the ordinary way, for every
   * panel: a `config`, and a `patch` with whatever is newly on the dashboard.
   */
  | { t: 'room-edit'; ref: number; result: RoomEditResult }
  | { t: 'plex-live'; live: PlexLive }
  | { t: 'zuno-live'; live: ZunoLive }
  /** Config file changed on disk and revalidated. */
  | { t: 'config'; config: DashboardConfig }
  /** Backend link health changed. */
  | { t: 'health'; health: BackendHealth }
  /** A preference changed — on this panel or another one. */
  | { t: 'prefs'; prefs: PanelPrefs }
  /**
   * Every panel the backend knows of: sent in answer to `panels`, and again
   * to whoever asked each time the list changes.
   */
  | { t: 'panels'; panels: PanelSummary[] }
  /**
   * A batch of photos for the slideshow to preload. `ref` matches the
   * request's id; optional only so a panel still accepts an older backend.
   */
  | { t: 'photos'; ref?: number; photos: PhotoRef[] }
  /** Answer to a `browse` request. `ref` matches the request's id. */
  | { t: 'browse'; ref: number; result: BrowseResult }
  /** Answer to a `plex` request. `ref` matches the request's id. */
  | { t: 'plex'; ref: number; result: PlexResult }
  /** Answer to a `seerr` request. A refusal is an `error` with the same `ref`. */
  | { t: 'seerr'; ref: number; result: SeerrResult }
  /** Answer to a `zuno` request. A refusal is an `error` with the same `ref`. */
  | { t: 'zuno'; ref: number; result: ZunoResult }
  /**
   * Reload the page.
   *
   * Sent to every panel when one of them asks. A new container image means
   * the panels are running the JavaScript of the PREVIOUS build until they
   * reload, and a panel in Persistent Web App mode has no refresh gesture and
   * no browser chrome — without this the only way to pick up a new version is
   * the device's admin interface, one device at a time.
   *
   * A plain `location.reload()` is enough to land on new code: the shell is
   * served `no-cache` so it revalidates, and it names hashed asset files that
   * change with every build (server/src/http/static.ts).
   */
  | { t: 'reload' }
  /** A command the panel sent failed. `ref` matches the command's id. */
  | { t: 'error'; ref?: number; code: string; message: string }
  /** Heartbeat response. */
  | { t: 'pong'; ref: number };

/* ── Panel → server ────────────────────────────────────────────────────── */

export type ClientMessage =
  /**
   * Call a Home Assistant service. The backend validates `target` against the
   * config allow-list before forwarding — the panel cannot reach an entity
   * that dashboard.yaml never named.
   */
  | {
      t: 'call';
      id: number;
      domain: string;
      service: string;
      entity: string;
      data?: Record<string, unknown>;
    }
  /**
   * Drive a speaker.
   *
   * Fire-and-forget, like `call`: the authoritative result arrives moments
   * later as a `players` push. Every id is validated against what Sonos
   * actually told the backend about, for the same reason the Home Assistant
   * path does. See `MusicCommand` for why this carries a verb rather than an
   * upstream command name.
   */
  | { t: 'music'; id: number; cmd: MusicCommand }
  /** Drive or pair a configured Apple TV. */
  | { t: 'apple-tv'; id: number; appleTv: string; op: AppleTvCommand }
  /** A whole swipe, replayed. Only a page loaded before `apple-tv-touch` existed sends it. */
  | ({ t: 'apple-tv-swipe'; id: number; appleTv: string } & AppleTvSwipe)
  | ({ t: 'apple-tv-touch'; id: number; appleTv: string } & AppleTvTouch)
  | { t: 'apple-tv-app'; id: number; appleTv: string; app: string }
  | { t: 'apple-tv-pair'; id: number; appleTv: string; op: 'begin' | 'pin' | 'cancel'; pin?: string }
  /** Ask for the next N slideshow photos. */
  | { t: 'photos'; id: number; count: number }
  /**
   * Ask for something to look at.
   *
   * The only request/reply pair besides photos. Everything else in this
   * protocol is either a push or fire-and-forget, because a wall panel that
   * waits on a round trip feels broken — but "list my albums" has no answer
   * until the answer arrives, so this one waits, with a spinner.
   */
  | { t: 'browse'; id: number; req: BrowseRequest }
  /**
   * Browse Plex, or send something from it to a player.
   *
   * Request/reply like `browse`, including `play`: starting playback on an
   * Apple TV means opening Plex on it and waiting for the app to announce
   * itself, which takes seconds, and the panel should say "starting" until it
   * has either worked or said why not.
   */
  | { t: 'plex'; id: number; req: PlexRequest }
  /**
   * Ask Seerr: find a film or a show that is not in the library, request
   * it, or — from Settings — connect a Seerr in the first place.
   *
   * Its own request beside `plex` rather than part of a Plex search: Seerr
   * looks things up on the internet and Plex on its own disk, and what is in
   * the library should not wait for, or fail with, what is not.
   */
  | { t: 'seerr'; id: number; req: SeerrRequest }
  /**
   * Send something to Zuno on an Apple TV, or ask what it answers to.
   *
   * Request/reply like `plex`, for the same reason: opening a link on an
   * Apple TV that is asleep takes seconds, and the panel should say so until
   * it has either gone or said why not. Going is all the answer means — an
   * Apple TV accepts a link without saying what the app made of it, so what
   * came of it arrives afterwards, in `zuno-live`.
   */
  | { t: 'zuno'; id: number; req: ZunoRequest }
  /**
   * Connect or disconnect a music service.
   *
   * `begin` asks the service for a link code, `poll` asks whether the person
   * has confirmed it yet, `forget` throws the token away. Polling rather than
   * pushing because the confirmation happens on somebody's phone, out of
   * sight of anything this backend is connected to.
   */
  | { t: 'link'; id: number; sid: number; op: 'begin' | 'poll' | 'forget' }
  /**
   * Run a macro button from `controls.pages`.
   *
   * Carries the button's ID and nothing else — no URL, no command line,
   * no webhook name. The backend looks the button up in the
   * config it already holds and performs whatever that says, so the set of
   * requests a panel can cause is exactly the set written in dashboard.yaml.
   * See shared/config.ts for why that is not merely tidier.
   */
  | { t: 'control'; id: number; button: string }
  /**
   * Drive an Elgato Key Light.
   *
   * Separate from `control` because a light is a control rather than a
   * button: it carries a value and it has state to come back. `light` is
   * checked against `controls.keylights` — `all` addresses every one.
   */
  | { t: 'keylight'; id: number; light: string; op: KeyLightOp; value?: number }
  /**
   * Choose an input on a `sources:` control key.
   *
   * Names the CONTROL ITEM, not the entity or the service — the same rule as
   * `control` above, for the same reason. The backend resolves the item in
   * dashboard.yaml, so a panel cannot aim select_source at a media player
   * that no page put there.
   */
  | { t: 'source'; id: number; item: string; value: string }
  /**
   * Set the level of, or mute, a `volume:` item's device.
   *
   * Names the ITEM, not the device, like `source` above: the backend looks up
   * which device that item drives, so a panel can only reach a device some
   * page put a volume control on.
   */
  | { t: 'roomos-volume'; id: number; item: string; op: 'level' | 'mute' | 'unmute'; value?: number }
  /**
   * Power, mute or set the volume of a `display:` item's Samsung display.
   * Names the ITEM, like `roomos-volume`, so a panel can only reach a display
   * some page put a card for.
   */
  | {
      t: 'display';
      id: number;
      item: string;
      op: 'on' | 'off' | 'toggle' | 'level' | 'mute' | 'unmute';
      value?: number;
    }
  /** Heartbeat. Detects half-open sockets that TCP will not report. */
  | { t: 'ping'; id: number }
  /**
   * Change a panel preference.
   *
   * The backend validates the key and value against a fixed allow-list and
   * persists them, then broadcasts the result to every panel. Preferences
   * cannot live in the browser: RoomOS deletes web storage daily by default
   * (docs/ROOMOS.md §3), so a setting chosen at the panel would silently
   * revert overnight.
   */
  | { t: 'pref'; id: number; key: 'homeSide'; value: PanelPrefs['homeSide'] }
  | {
      t: 'pref';
      id: number;
      key: 'screensaverMode';
      value: PanelPrefs['screensaverMode'];
    }
  | { t: 'pref'; id: number; key: 'watchDim'; value: PanelPrefs['watchDim'] }
  | { t: 'pref'; id: number; key: 'theme'; value: PanelPrefs['theme'] }
  | { t: 'pref'; id: number; key: 'look'; value: PanelPrefs['look'] }
  | { t: 'pref'; id: number; key: 'backdropSlot'; value: PanelPrefs['backdropSlot'] }
  | { t: 'pref'; id: number; key: 'backdropScene'; value: PanelPrefs['backdropScene'] }
  | { t: 'pref'; id: number; key: 'visiblePages'; value: PanelPage[] }
  /** Every on/off preference — see `BOOLEAN_PREFS` for the list. */
  | { t: 'pref'; id: number; key: (typeof BOOLEAN_PREFS)[number]; value: boolean }
  /**
   * Not a setting anybody taps — the panel noting where it is, so it can
   * come back here after a reload. Sent on navigation rather than on a
   * schedule, and `null` only to clear it.
   */
  | { t: 'pref'; id: number; key: 'lastPage'; value: PanelPage | null }
  | { t: 'pref'; id: number; key: 'lastRoom' | 'lastControlPage' | 'lastDevice'; value: string | null }
  /**
   * Which playback devices this panel has: the whole list, like
   * `visiblePages`, or null for every one of them.
   */
  | { t: 'pref'; id: number; key: 'shownDevices'; value: string[] | null }
  /** Which pages of Controls this panel has: the whole list, or null for every one of them. */
  | { t: 'pref'; id: number; key: 'shownControlPages'; value: string[] | null }
  /** Which Plex libraries this panel has: the whole list, or null for every one of them. */
  | { t: 'pref'; id: number; key: 'plexLibraries'; value: string[] | null }
  /** Which Apple TV is this panel's, for Plex. Null to let the panel work it out. */
  | { t: 'pref'; id: number; key: 'plexRoom'; value: string | null }
  /** The speaker this panel's television plays through. Null for none. */
  | { t: 'pref'; id: number; key: 'plexSound'; value: string | null }
  /**
   * Room mode: the room this panel is given over to, and the speaker music
   * plays on there. Null turns the mode off, and leaves the room silent.
   */
  | { t: 'pref'; id: number; key: 'roomMode' | 'roomSpeaker'; value: string | null }
  /** The scenes on a room-mode panel's bar: the whole list, or null to let the panel choose. */
  | { t: 'pref'; id: number; key: 'roomScenes'; value: string[] | null }
  /**
   * Rearrange the player list.
   *
   * Carries the COMPLETE layout rather than a move instruction. It is
   * idempotent, it needs no server-side merge, and two panels rearranging at
   * once cannot interleave into a state neither of them asked for — the last
   * one simply wins, which is the right outcome for a display preference.
   */
  | { t: 'layout'; id: number; layout: PlayerLayout }
  /**
   * Replace one page's free-placed layout, or clear it with `null` so the
   * page goes back to its built-in arrangement.
   *
   * One page at a time and always complete, for the same reason as the
   * player layout: idempotent, and two editors cannot interleave.
   */
  | {
      t: 'page-layout';
      id: number;
      key: string;
      layout: PageLayout | null;
      /**
       * The keys added to this page in the editor. Saved with the layout,
       * because their boxes are in it: one Save, one Cancel. Absent from an
       * older panel, which leaves the page's added keys as they were; ignored
       * with a `null` layout, which clears both.
       */
      buttons?: PageButton[];
    }
  /**
   * Ask the backend to tell every panel to reload.
   *
   * Deliberately carries no target: reloading one panel needs no server at
   * all, and the case this exists for — a new version was deployed — is true
   * of every panel at once.
   *
   * Any authenticated panel may send it. That is the same trust level the
   * shared preferences already have (one panel can change what all of them
   * display), and the worst outcome is a second of blank screens.
   */
  | { t: 'reload'; id: number }
  /**
   * What this device is, said once per connection, for the list of panels:
   * the one thing about a panel on a wall that cannot be read from here.
   */
  | { t: 'about'; id: number; about: PanelAbout }
  /**
   * Ask for the list of panels, and to be sent it again whenever it changes
   * for as long as this connection lasts. Only a browser that is setting
   * panels up asks; a panel on a wall has no use for the others.
   */
  | { t: 'panels'; id: number }
  /**
   * Switch a device in `controls.roomos` or `controls.displays` on or off for
   * every panel.
   *
   * Not a preference: it is about the room, not about one screen, so it is
   * shared by every panel and also changes what the backend connects to. The
   * answer arrives as an ordinary `config` broadcast, with the device marked
   * and its tiles and key steps left out — see server/src/config/switches.ts.
   */
  | {
      t: 'device-enabled';
      id: number;
      device: string;
      enabled: boolean;
      /** Which list `device` is in. Absent means `roomos`, as first sent. */
      kind?: 'roomos' | 'display';
    }
  /**
   * Find, add, rename or remove a device from Settings. Like
   * `device-enabled` it is about the house, not one screen: every panel gets
   * the device. See DeviceSetupRequest.
   */
  | { t: 'device-setup'; id: number; request: DeviceSetupRequest }
  /**
   * Add, change, reorder or remove a room from Settings. About the house,
   * like `device-setup`: every panel gets the rooms. See RoomEditRequest.
   */
  | { t: 'room-edit'; id: number; request: RoomEditRequest };

/* ── Panel preferences ─────────────────────────────────────────────────── */

/**
 * Settings chosen at the panel rather than in `dashboard.yaml`.
 *
 * Deliberately tiny. Anything that needs typing belongs in the YAML, where a
 * real keyboard exists — the RoomOS soft keyboard has no numeric, date or
 * colour modes (docs/ROOMOS.md §6). These are things you pick by tapping.
 */
export const PANEL_PAGES = ['home', 'rooms', 'controls', 'apple-tv', 'plex', 'zuno', 'media', 'photos'] as const;
export type PanelPage = (typeof PANEL_PAGES)[number];

/** Where a panel sits in a row of four, or `solo` for one on its own. */
export type BackdropSlot = 'solo' | '1' | '2' | '3' | '4';

/**
 * The landscapes the panel can draw. See `panel/src/lib/scenes.ts`, which
 * must draw every one of them: `SCENES` there is keyed by this type.
 */
export const BACKDROP_SCENES = ['mountains', 'desert', 'coast', 'city', 'hills'] as const;
export type BackdropScene = (typeof BACKDROP_SCENES)[number];

export interface PanelPrefs {
  /**
   * What fills the panel beside Favorites on the Home screen.
   *
   * `media` falls back to the photo when nothing is playing, so the space is
   * never empty — which is the entire reason it exists.
   */
  homeSide: 'media' | 'photos';
  /**
   * Light or dark. `auto` — the default — is light by day and dark by night
   * in the configured `ui.timezone` (see `THEME_DAY_HOURS`), so a panel in a
   * bright room by day is not a black rectangle, and one in a dark room at
   * night is not a lamp.
   */
  theme: 'auto' | 'light' | 'dark';
  /**
   * How the panel is drawn.
   *
   * `ambient` puts a drawn landscape behind every screen, floats the
   * navigation as a dock of icons, and makes the cards glass over it.
   * `classic` is the flat surfaces the panel had before.
   *
   * Both follow `theme`. In Ambient the theme is also the time of day in the
   * picture: every scene is drawn once and coloured twice, by day for the
   * light theme and at dusk for the dark one.
   */
  look: 'classic' | 'ambient';
  /**
   * Which landscape Ambient draws, and the `landscape` screensaver shows.
   *
   * Per panel like everything else here, so panels in a row are each told.
   * Nothing checks that they agree: two rows in two rooms need not.
   */
  backdropScene: BackdropScene;
  /**
   * Which part of the Ambient landscape this panel shows.
   *
   * The landscape is one picture four screens wide. Panels standing in a row
   * each show the part at their position, `1` on the left to `4` on the
   * right, so the row reads as one view through four windows and no two
   * panels look the same. The part belongs to WHERE the panel is, not to the
   * page it is on: changing page changes the controls and leaves the
   * picture alone.
   *
   * `solo` is a panel that is not part of a row, and gets the part that
   * stands best as a picture of its own.
   */
  backdropSlot: BackdropSlot;
  /**
   * What the idle screen shows.
   *
   * `photos`  the slideshow, and only the slideshow. Now-playing never
   *           appears, not even as an overlay, however loud the house is.
   * `music`   the full-screen now-playing art while something is playing,
   *           and the slideshow when nothing is. The screen is never empty,
   *           which is why the fallback is not optional.
   * `both`    the slideshow throughout, with the track overlaid in a corner
   *           while something plays. Music never takes the whole screen.
   * `landscape` the drawn landscape of `backdropScene`, at this panel's
   *           `backdropSlot`, and nothing from Immich or Sonos. A row of
   *           panels idles as one view. It needs no photo library, and it
   *           works in either look.
   *
   * `music` is the default because it is what the panel did before this
   * setting existed, and an upgrade should not change what is on a wall.
   */
  screensaverMode: 'photos' | 'music' | 'both' | 'landscape';
  /**
   * How far this panel's screen is turned down while its room's television
   * is playing.
   *
   * A panel beside the sofa is the brightest thing in the room once a film
   * starts. With this on, the whole screen is dimmed a few seconds after it
   * was last touched for as long as something plays on the television this
   * panel belongs to (`plexHome`: Plex there, or anything else on that Apple
   * TV), and comes back when it is paused or stops. A touch lights it at
   * once, and does nothing else: see state/dim.ts and state/idle.ts.
   *
   * `dim` still reads at a glance, `low` is a glow, `black` is nothing at
   * all. It is drawn, not the backlight: a web page has no say over that on
   * RoomOS, so on an LCD `black` is as dark as a black picture is.
   *
   * `off` by default: a panel does what it did before this existed, and only
   * a panel that shares a room with a television wants it.
   */
  watchDim: 'off' | 'dim' | 'low' | 'black';
  /** Pages shown in primary navigation. */
  visiblePages: PanelPage[];
  /**
   * Whether Settings appears in the navigation at all.
   *
   * Off is how a panel is finished: the pages are chosen, the overlays are
   * set, and nobody walking past should be able to change any of it. The way
   * back is a long press in the top-right corner — see `revealed` in
   * state/ui.ts, and say so on the screen that turns this off, because a
   * setting that hides its own way back is a brick.
   */
  showSettings: boolean;
  /** Show the clock on the Home screen. */
  homeTime: boolean;
  /** Show the clock over the photo screensaver. */
  photoScreensaverTime: boolean;
  /** Show the clock on the full-screen Now Playing view. */
  nowPlayingScreensaverTime: boolean;
  /** Show the date on the Home screen. */
  homeDate: boolean;
  /** Show the date over the photo screensaver. */
  photoScreensaverDate: boolean;
  /** Show the date on the full-screen Now Playing view. */
  nowPlayingScreensaverDate: boolean;
  /** Show the weather on the Home screen. */
  homeWeather: boolean;
  /**
   * Show the timer key on the Home screen: the way into the timer popup, and
   * the countdown once a timer is set.
   */
  homeTimer: boolean;
  /**
   * Show the weather over the photo screensaver.
   *
   * There is no Now Playing equivalent: that view has never drawn weather,
   * and a preference for something nothing renders is a switch that does
   * nothing — worse than a missing one, because it looks like it works.
   */
  photoScreensaverWeather: boolean;
  /**
   * Come back to the page this panel was left on.
   *
   * On by default, because it is what the panel already does everywhere
   * else: idling to the screensaver and waking returns you to the screen you
   * chose (see state/idle.ts, which gave up returning Home on a timer for
   * exactly this reason). Only a reload broke the illusion — a container
   * redeploy or a RoomOS reboot put a panel somebody had left on Lights back
   * on Home.
   *
   * Off is for a panel that should always present the same face: a meeting
   * room entrance, or anywhere the first screen is the point.
   */
  rememberPage: boolean;
  /**
   * Show a RoomOS device's "meeting about to start" prompt over every screen,
   * the screensaver included, instead of only on that device's page.
   *
   * Off by default: most panels are not the meeting room's, and a prompt
   * breaking into the photos or the Lights page there is an interruption.
   */
  meetingPromptEverywhere: boolean;
  /**
   * The page this panel was last on, or null if it has not been anywhere.
   *
   * Written by the panel as it navigates, read back once when it reconnects
   * from a cold start. Unlike every other preference here this is not
   * something anybody chose in a settings screen — it is the panel taking a
   * note for itself, which is why `rememberPage` exists to switch the whole
   * behaviour off rather than this being edited directly.
   *
   * Never `settings`: see `Route` in state/ui.ts. A panel that reboots into
   * its own configuration screen looks broken, and on a finished panel
   * (`showSettings: false`) that page is not even reachable.
   */
  lastPage: PanelPage | null;
  /**
   * The room this panel was drilled into, or null for the room list.
   *
   * Only ever set while `lastPage` is `rooms`: `navigate()` clears the
   * drill-down on the way out of Rooms, deliberately, so that *choosing* to
   * leave and come back lands on the list rather than in a room somebody has
   * forgotten they opened. A reload is not that choice — nobody decided
   * anything — which is why this is restored and that rule still stands.
   */
  lastRoom: string | null;
  /**
   * The macro page the Controls screen was showing.
   *
   * Independent of `lastPage`, because `controlPage` already survives
   * leaving the Controls screen within a session — see state/ui.ts, where
   * that is called out as the difference between an appliance and a web
   * page. This is the same idea carried across a reload.
   */
  lastControlPage: string | null;
  /**
   * The playback device this panel's device page was on — see `shownDevices`
   * for what names one. Remembered for the same reason as the two above: a
   * panel left on the Office Apple TV should come back to the Office, not to
   * whichever device is listed first.
   */
  lastDevice: string | null;
  /**
   * Which playback devices this panel has.
   *
   * Every Apple TV in `controls.appleTvs` is a place something plays. This
   * is which of them exist as far as this panel
   * is concerned: a panel on the living room wall lists the living room and
   * nothing else; one on a desk can list them all. A device left out is not
   * on the panel's device page, is not offered by Plex there as somewhere
   * to play or move to, and is not shown in Plex's row of rooms.
   *
   * A device is named by its config id, as the Plex page already names it
   * when it remembers the one last looked at. Ids out of the user's YAML, so
   * — like `lastRoom` — they are checked for shape here and for meaning by
   * the panel. Players Plex finds that are not in the config (Plex HTPC on a
   * computer, a phone) are not devices; `plexOtherPlayers` is their switch.
   *
   * `null`, the default, is every device, including ones added to the
   * config later. A list is exactly that list: a panel somebody set to the
   * living room does not grow an Office because an Office Apple TV was
   * bought. Whether the device page is in the navigation at all is the
   * `apple-tv` entry of `visiblePages`, separately.
   */
  shownDevices: string[] | null;
  /**
   * The pages of Controls this panel has.
   *
   * `visiblePages` keeps a panel to Controls; this keeps it to a page of
   * Controls. A Navigator beside a Desk Pro lists that device's page and
   * nothing else, and with Controls the only visible page it is that one
   * screen: no strip of pages across the top, no dock, nowhere to wander to.
   * A page left out is not on the strip or the dock and cannot be come back
   * to, by a remembered place or a notification's link.
   *
   * A page is named by its `controls.pages` id. Ids out of the user's YAML,
   * so — like `shownDevices` — they are checked for shape here and for
   * meaning by the panel.
   *
   * `null`, the default, is every page, including ones added to the config
   * later. A list is exactly that list, and one that names no page the
   * config still has takes Controls out of the navigation, as a panel with
   * no device loses the device page.
   */
  shownControlPages: string[] | null;
  /**
   * What plays Plex in the room this panel is in — where Plex plays when
   * somebody presses Play without choosing, whose controls the Plex page
   * shows first, and what Plex puts on the idle screen.
   *
   * An Apple TV by its `controls.appleTvs` id, or another Plex player by its
   * `PlexTarget.id` (`plex:<machine id>`) — Plex HTPC on the computer by the
   * panel, say. Such a player only counts while Plex lists it, which is while
   * its app is open, and while `plexOtherPlayers` is on; meanwhile the panel
   * works the room out as it does for null.
   *
   * Null lets the panel work it out: an Apple TV with the same id as the
   * panel (`?panel=office` and an Apple TV called `office`), else the one
   * last looked at on the Apple TV screen. An id out of the user's YAML or
   * Plex, so it is checked for shape here and for meaning by the panel, like
   * `lastRoom`.
   */
  plexRoom: string | null;
  /**
   * Bring a title's page up on that Apple TV when it is opened on the panel,
   * while Plex is open there and nothing is playing.
   */
  plexShowOnTv: boolean;
  /**
   * Skip an intro on that Apple TV as soon as it starts, without anybody
   * pressing Skip Intro. This panel does the pressing, so it only happens
   * while this panel is on.
   */
  plexAutoSkip: boolean;
  /**
   * Let Plex take the idle screen while it is playing in this panel's room:
   * the poster, the title and how far in it is, as the track does for music.
   * It follows `screensaverMode` exactly as music does — the whole screen in
   * `music`, a line in the corner in `both`, never in `photos` or
   * `landscape` — so this is only for a panel that wants one and not the
   * other.
   */
  plexScreensaver: boolean;
  /**
   * Whether Plex on this panel knows about players that are not in the
   * config: a phone, a tablet, a television's own Plex app — anything that
   * is not one of the devices `shownDevices` chooses among. Off, they are
   * not offered as somewhere to play or move to, and what they are watching
   * is left out of the activity list, so a panel given one room is that
   * room's and nothing else.
   */
  plexOtherPlayers: boolean;
  /**
   * Whether the Plex page shows what the server is doing: its name as the
   * page's heading, the list of everything being watched from it and by
   * whom, and how each film is being delivered ("Direct Play", "Transcoding
   * to 1080p"). On, as it always was, for the panel of whoever runs the
   * server; off for a panel in a room where people come to watch something.
   */
  plexServerDetails: boolean;
  /**
   * The speaker the television in this panel's room plays through — a Sonos
   * player's id — so that the Plex remote's volume is that speaker's: a
   * slider that shows the level, and a mute key. Null, the default, leaves
   * volume to the player itself: an Apple TV's volume keys, or the level of
   * a Plex player that reports one. An id out of the household, so — like
   * `plexRoom` — it is checked for shape here and for meaning by the panel.
   */
  plexSound: string | null;
  /**
   * Which of the server's movie and TV libraries this panel has, by Plex's
   * own ids for them. One left off is off this panel's Plex page: no link to
   * it, and nothing of its in Continue Watching, Recently Added or search —
   * the trailers library, the home videos, on the panel that is for choosing
   * a film.
   *
   * The same shape as `shownDevices`, for the same reason: `null`, the
   * default, is every library, including one added to the server later; a
   * list is exactly that list. Ids are the server's, so they are checked for
   * shape here and for meaning by the backend that asks Plex.
   */
  plexLibraries: string[] | null;
  /**
   * Whether this panel's Plex search also asks Seerr, and can request what
   * it finds. Only means anything while a Seerr is connected
   * (`BackendHealth.seerr`). Off for a panel anybody passing can reach: a
   * request there is made with the household's key, as whoever owns it.
   */
  plexRequests: boolean;
  /**
   * Play in Zuno rather than in Plex when this panel's Plex page plays
   * something on an Apple TV. Only means anything while there is a Zuno page
   * (`BackendHealth.zuno`); other Plex players are untouched, since Zuno is
   * an Apple TV app.
   *
   * Off by default, and a choice per panel: what Zuno answers to is found
   * out one Apple TV at a time, on the Zuno page, and the Plex page should
   * only be handed over to it once that has been seen to work.
   */
  zunoPlays: boolean;
  /**
   * Start a title with one of the links Zuno documents as playing by
   * themselves, and press nothing — rather than by opening the title's page
   * and pressing OK on it, which is what a panel does otherwise.
   *
   * Off by default, because on the one Apple TV this has been tried on the
   * play link brought up Zuno's front page and no more, while a title's page
   * opened as asked. Here for a Zuno whose links do play.
   *
   * With the one below, how this panel starts a title: the backend reads
   * them when the panel asks for something, so they hold for everything it
   * starts — the Zuno page, the Plex page's play keys, the next episode, a
   * title started again for its subtitles.
   */
  zunoLinkPlays: boolean;
  /**
   * Which link, when a link is what starts a title (`zunoLinkPlays`): the
   * one that names the Plex server as well as the title
   * (`zuno://item?…&play=1`) rather than the one that names the title alone
   * (`zuno://play?ratingKey=`).
   */
  zunoItemLink: boolean;
  /**
   * Draw the Apple TV remote's swipe pad in place of its direction pad.
   *
   * Off by default. The swipe pad passes a finger through to the Apple TV's
   * own touch surface, and how well that goes is down to how evenly the
   * screen under the finger reports it: a phone does it well, a wall panel
   * that reports a finger in fits and starts moves focus too far or not at
   * all. Four arrows and Select move focus one step a press on anything.
   * So the arrows are what a panel gets, and the pad is a choice for a
   * screen it works on.
   */
  appleTvSwipePad: boolean;
  /**
   * Room mode: the room this panel has been given over to — a room's id out
   * of dashboard.yaml — or null, the default, for an ordinary panel.
   *
   * A panel in room mode is that room's and nothing else: in place of the
   * pages there is one screen that asks what the room is for right now
   * (watch something, listen to something) with the room's lights, scenes,
   * blinds and heating along the bottom of it, whatever is on. What it
   * watches on is `plexRoom`, what the television is heard through is
   * `plexSound` and what it idles to is `screensaverMode`, exactly as on any
   * other panel; this only says which room, and that the mode is on.
   *
   * Checked for shape here and for meaning by the panel, like every other id
   * out of the user's YAML: a room since deleted leaves an ordinary panel
   * rather than an empty one.
   */
  roomMode: string | null;
  /**
   * The speaker a room-mode panel listens on — a Sonos player's id. Null is
   * a room with no speaker of its own, which has no Listen to offer.
   *
   * Apart from `plexSound` on purpose. That one is "the television is heard
   * through this", which is true of a soundbar and false of a pair of
   * bookshelf speakers in the same room; this one is where music goes.
   */
  roomSpeaker: string | null;
  /**
   * The scenes on a room-mode panel's bar, in the order they are drawn:
   * `scene.*` and `script.*` entity ids from the room and from `home.scenes`.
   *
   * `null`, the default, is the panel's own choice (the room's scenes, and
   * failing those the first few of the house's); a list is exactly that
   * list, and an empty one is a bar with no scenes on it.
   */
  roomScenes: string[] | null;
  /** How the player list is arranged. See `PlayerLayout`. */
  players: PlayerLayout;
  /**
   * Whether this panel offers the visual layout editor.
   *
   * Off by default: it is a setup tool, meant to be used from desktop Chrome
   * on the panel's own URL, and a wall panel should not grow an Edit button
   * nobody asked for.
   */
  layoutEditing: boolean;
  /** Free-placed page layouts, by layout key. See `PageLayouts`. */
  pageLayouts: PageLayouts;
  /** Keys added in the layout editor, by layout key. See `PageButton`. */
  pageButtons: PageButtons;
}

/**
 * One element's box on a free-placed page.
 *
 * Every number is a PERCENTAGE of the page area — not pixels — so a layout
 * made in a desktop Chrome window lands in the same place on the Navigator's
 * own screen. `hidden` keeps the box, so showing the element again puts it
 * back where it was.
 */
export interface LayoutBox {
  x: number;
  y: number;
  w: number;
  h: number;
  hidden?: boolean;
  /**
   * The size the element's content is laid out at, in rem — its natural
   * size when the box was made. The content is drawn at exactly this size
   * and then scaled to fit the box, so resizing a box makes the whole
   * element bigger or smaller, text and icons included, rather than
   * reflowing it. Absent on a box saved before scaling existed, which draws
   * unscaled as it always did.
   */
  bw?: number;
  bh?: number;
}

/** Element id → its box. An element with no box is not on the page. */
export type PageLayout = Record<string, LayoutBox>;

/**
 * Layout key → that page's layout.
 *
 * Keys are `home`, or `controls:<page id>` for one Controls page. A page with
 * no entry uses its built-in arrangement, which is how every page starts.
 */
export type PageLayouts = Record<string, PageLayout>;

/**
 * A key added to a page in the layout editor, rather than written in
 * dashboard.yaml.
 *
 * It carries the id of an action from the catalog in shared/actions.ts —
 * never the action itself. The backend rebuilds that catalog from the config
 * when the key is pressed and runs what IT finds, so storing a key here
 * grants nothing a panel could not already press; see `actionCatalog`.
 */
export interface PageButton {
  /** The element id in the page's layout. Unique on its page. */
  id: string;
  /** What it presses: a derived `@…` action id, or a configured key's id. */
  action: string;
  /** What it says. Defaults to the action's name, and can be changed. */
  name: string;
  icon: string;
}

/** Layout key → the keys added to that page, in the order they were added. */
export type PageButtons = Record<string, PageButton[]>;

/** Caps on added keys, for the same reason as the layout caps. */
export const PAGE_BUTTON_LIMITS = {
  perPage: 48,
  actionMax: 200,
  nameMax: 40,
  iconMax: 32,
} as const;

/** Caps, so a client cannot write unbounded layout data to disk. */
export const PAGE_LAYOUT_LIMITS = {
  pages: 64,
  elements: 200,
  keyMax: 96,
  idMax: 96,
  minSize: 2,
  /** Bounds on a box's natural content size, in rem. */
  baseMin: 0.5,
  baseMax: 400,
} as const;

/**
 * Cap on a remembered id from dashboard.yaml — a room, a control page.
 *
 * These are not enums: the user names them, so the backend cannot check one
 * against a list without knowing the config. What it can do is refuse
 * anything that is obviously not an id, which is all that is needed of a
 * value a client can write to disk. Whether the id still means anything is
 * decided by the panel at restore, where the config actually lives.
 */
export const REMEMBERED_ID_MAX = 64;

/**
 * Which speakers sit under which heading, and in what order.
 *
 * Section NAMES come from `media.sections` in dashboard.yaml, because naming
 * needs a keyboard. Which speaker goes where is decided by tapping, so it
 * lives here — a machine-owned file the panel may rewrite, never the user's
 * hand-written YAML.
 *
 * Sparse on purpose: a speaker that appears in neither map falls into the
 * first section automatically. Discovering a new speaker therefore needs no
 * write at all, and an empty layout is a perfectly good starting state.
 */
export interface PlayerLayout {
  /** section name → entity ids, in display order. */
  sections: Record<string, string[]>;
  /** Speakers deliberately kept off the list — laptops, servers, phones. */
  hidden: string[];
}

/**
 * What a panel may call itself.
 *
 * A panel's identity is provisioned in its URL (`?panel=office`) because that
 * is the only durable thing about a RoomOS device — web storage is erased
 * nightly, so anything the panel remembers about itself is gone by morning.
 *
 * Deliberately narrow. The id is used as a key in a JSON file on disk and as
 * a field in the log, so anything that could confuse either — a path
 * separator, a quote, whitespace, something absurdly long — is not an id, and
 * a panel offering one is treated as if it offered none.
 */
export const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/* ── Setting a panel up from somewhere else ───────────────────────────────
 *
 * A panel's settings are the backend's, keyed by the panel's id, and a
 * change is pushed to the panel as it is made. So a panel never has to be
 * set up standing in front of it: a browser on a computer opens the same
 * address with `&setup=1` (`?panel=office&setup=1`), is given that panel's
 * settings, and what it saves is the panel's.
 *
 * `setup=1` is what tells the two apart. Without it a browser that names a
 * panel IS that panel as far as anybody can tell — it counts as the panel
 * being connected, and where it wanders is recorded as where the panel was
 * left. With it the browser is somebody setting the panel up: it is not
 * counted, it records nothing about where it has been, and it does none of
 * the things a panel does for its room on its own.
 */

/** What a panel's device says about itself. Each field is the device's word, bounded by the backend. */
export interface PanelAbout {
  /** The build it is running, which is the backend's only until a new image is deployed. */
  version: string;
  /** A Room Navigator, some other RoomOS device, or a browser (a tablet, a phone, a computer). */
  device: 'navigator' | 'roomos' | 'browser';
  /** The model, where RoomOS names one. */
  model: string | null;
  /** Its screen, in CSS pixels: the figure Cisco does not publish for a Navigator. */
  width: number;
  height: number;
}

/** One line of the list of panels. */
export interface PanelSummary {
  /** The id the panel names itself with. Null is the settings every panel shares. */
  id: string | null;
  /** How many devices are connected under this id now. A browser setting it up is not one. */
  online: number;
  /** Whether anything has been stored for it: a panel can be set up before it first connects. */
  stored: boolean;
  /** What its device says about itself, while one is connected: the latest, if there are several. */
  about: PanelAbout | null;
}

/** The longest a device's own description of its build or model is taken to be. */
export const PANEL_ABOUT_TEXT_MAX = 64;

/**
 * The panel id in `value`, lowercased, or null when it is not one.
 *
 * Null is a working answer, not an error: a panel with no id — every panel
 * provisioned before per-panel settings existed — uses the shared defaults,
 * which is exactly the old behaviour.
 */
export function panelIdOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  return PANEL_ID_PATTERN.test(id) ? id : null;
}

export const DEFAULT_PREFS: PanelPrefs = {
  homeSide: 'media',
  theme: 'auto',
  look: 'ambient',
  backdropSlot: 'solo',
  backdropScene: 'mountains',
  screensaverMode: 'music',
  watchDim: 'off',
  visiblePages: [...PANEL_PAGES],
  homeTime: true,
  photoScreensaverTime: true,
  nowPlayingScreensaverTime: true,
  homeDate: true,
  photoScreensaverDate: true,
  nowPlayingScreensaverDate: true,
  homeWeather: true,
  homeTimer: true,
  photoScreensaverWeather: true,
  showSettings: true,
  rememberPage: true,
  meetingPromptEverywhere: false,
  lastPage: null,
  lastRoom: null,
  lastControlPage: null,
  lastDevice: null,
  shownDevices: null,
  shownControlPages: null,
  plexRoom: null,
  plexShowOnTv: true,
  plexAutoSkip: false,
  plexScreensaver: true,
  plexOtherPlayers: true,
  plexServerDetails: true,
  plexSound: null,
  plexLibraries: null,
  plexRequests: true,
  zunoPlays: false,
  zunoLinkPlays: false,
  zunoItemLink: false,
  appleTvSwipePad: false,
  roomMode: null,
  roomSpeaker: null,
  roomScenes: null,
  players: { sections: {}, hidden: [] },
  layoutEditing: false,
  pageLayouts: {},
  pageButtons: {},
};

/** How many device screens a panel may name. A house has a handful of televisions. */
export const SHOWN_DEVICES_MAX = 32;

/** How many pages of Controls a panel may name. A config has a handful. */
export const SHOWN_CONTROL_PAGES_MAX = 32;

/** The most Plex libraries a panel can list as its own. A server has a handful. */
export const PLEX_LIBRARIES_MAX = 32;

/** The most scenes a room-mode panel's bar can carry. Past a handful it is a list, not a bar. */
export const ROOM_SCENES_MAX = 8;

/**
 * The longest entity id taken from a panel. Home Assistant's own limit, so
 * that no scene it can name is refused for its length.
 */
export const ENTITY_ID_MAX = 255;

/** Caps, so a compromised panel cannot write unbounded data to disk. */
export const LAYOUT_LIMITS = { sections: 12, playersPerSection: 100, hidden: 200 } as const;

/**
 * Allowed values for the simple string preferences.
 *
 * `players` is not here: it is structured rather than an enum, and is
 * validated separately by the prefs store against the sections the config
 * actually declares.
 */
export const PREF_VALUES: Record<string, readonly string[]> = {
  homeSide: ['media', 'photos'],
  theme: ['auto', 'light', 'dark'],
  look: ['classic', 'ambient'],
  backdropSlot: ['solo', '1', '2', '3', '4'],
  backdropScene: BACKDROP_SCENES,
  screensaverMode: ['photos', 'music', 'both', 'landscape'],
  watchDim: ['off', 'dim', 'low', 'black'],
};

/**
 * When `theme: auto` is light: from the first hour up to (not including) the
 * second, on the panel's configured clock.
 */
export const THEME_DAY_HOURS = { from: 7, until: 19 } as const;

/** Boolean preferences accepted from a panel and persisted by the backend. */
export const BOOLEAN_PREFS = [
  'homeTime',
  'photoScreensaverTime',
  'nowPlayingScreensaverTime',
  'homeDate',
  'photoScreensaverDate',
  'nowPlayingScreensaverDate',
  'homeWeather',
  'homeTimer',
  'photoScreensaverWeather',
  'showSettings',
  'rememberPage',
  'meetingPromptEverywhere',
  'layoutEditing',
  'plexShowOnTv',
  'plexAutoSkip',
  'plexScreensaver',
  'plexOtherPlayers',
  'plexServerDetails',
  'plexRequests',
  'zunoPlays',
  'zunoLinkPlays',
  'zunoItemLink',
  'appleTvSwipePad',
] as const;

/** Application-level heartbeat interval. A Wi-Fi roam can leave a socket
 *  half-open for minutes before TCP notices; this catches it in seconds. */
export const HEARTBEAT_MS = 25_000;
/** Miss this many heartbeats and we tear the socket down and reconnect. */
export const HEARTBEAT_TIMEOUT_MS = 12_000;

/* ── Push notifications ──────────────────────────────────────────────────────
   Web Push to a phone or iPad that has the panel on its home screen. Plain
   HTTP rather than the socket: subscribing happens once, from a tap in
   Settings, and a notification has to reach a device whose panel is not
   open at all — which is the whole point of it. See server/src/push/. */

/**
 * What a device can choose to be told about.
 *
 * A device subscribes to a set of these, and every notification names one,
 * so adding a kind of notification later is one entry here plus whatever
 * sends it: Settings draws a switch for each entry on its own, and a device
 * that subscribed before the entry existed is asked nothing until it opts in.
 */
export const NOTIFICATION_CATEGORIES = ['general', 'meetings', 'away'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/** Shown beside each category's switch in Settings. */
export const NOTIFICATION_CATEGORY_INFO: Record<
  NotificationCategory,
  { label: string; description: string }
> = {
  general: {
    label: 'Announcements',
    description: 'Messages sent by Home Assistant automations through /api/notify.',
  },
  meetings: {
    label: 'Meetings',
    description: 'A few minutes before a meeting on a Desk Pro or Room Kit starts.',
  },
  away: {
    label: 'Nobody home',
    description: 'A door, lock or garage left open, or opened, while everyone is out.',
  },
};

/** What a device is told: `GET /api/push`. */
export interface PushInfo {
  /** False when the backend could not load or create its VAPID keys. */
  enabled: boolean;
  /** The VAPID application server key, base64url, for `pushManager.subscribe`. */
  publicKey: string | null;
  /**
   * What the device named by `?endpoint=` is subscribed to, or null when the
   * backend does not know it — a subscription the browser kept and the
   * backend lost, which the panel then re-sends.
   */
  categories: NotificationCategory[] | null;
}

/** `POST /api/push/subscribe`. Re-sending it for a known endpoint updates it. */
export interface PushSubscribeRequest {
  /** `PushSubscription.toJSON()`, as the browser produced it. */
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  categories: NotificationCategory[];
  /** The panel id from the URL, if it has one, so a notification can target it. */
  panel?: string | null;
}

/**
 * One notification, as the backend sends it and the service worker shows it.
 *
 * Also the body of `POST /api/notify`, which is how anything outside this
 * process — a Home Assistant `rest_command`, a script — sends one. There,
 * `category` defaults to `general` and `panel` limits it to the devices that
 * subscribed with that panel id.
 */
export interface PushMessage {
  title: string;
  body?: string;
  category?: NotificationCategory;
  /** Replaces an earlier notification with the same tag rather than stacking. */
  tag?: string;
  /** Same-origin path opened when the notification is tapped. Defaults to `/`. */
  url?: string;
  panel?: string | null;
}
