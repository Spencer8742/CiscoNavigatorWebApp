import { computed, effect, signal } from '@preact/signals';
import {
  EMPTY_PLEX_LIVE,
  PLEX_PREVIEW_STEP,
  type PlexChapter,
  type PlexLive,
  type PlexMarker,
  type PlexPlayerState,
  type PlexPlaying,
  type PlexSession,
  type PlexSleep,
} from '@shared/protocol.ts';
import { getPanelId } from '~/net/auth.ts';
import { appleTvs, selectedAppleTv } from '~/state/controls.ts';
import { deviceShown, panelDevices, prefs, roomModeRoom } from '~/state/ui.ts';

/**
 * Plex as it is right now: every place it plays and what each is doing.
 *
 * Pushed by the backend whenever something other than the clock changes —
 * positions arrive with the moment they were read and are moved here, like
 * every other position on the panel (components/Progress.tsx).
 */
export const plexLive = signal<PlexLive>(EMPTY_PLEX_LIVE);

export const plexPlayersById = computed(
  () => new Map(plexLive.value.players.map((player) => [player.id, player])),
);

/** What Plex is doing on a configured Apple TV, by its config id. */
export function plexOnAppleTv(id: string): PlexPlayerState | null {
  return plexPlayersById.value.get(`atv:${id}`) ?? null;
}

/**
 * Whether a place Plex plays belongs on this panel — a `PlexTarget.id`.
 *
 * A configured Apple TV is there when Settings has it switched on for this
 * panel; anything else Plex knows about (Plex HTPC on a computer, a phone, a
 * television's own app) goes by the one switch for all of those. Everything a panel
 * lists goes through this, so a device switched off is off everywhere.
 */
export function plexTargetShown(id: string): boolean {
  if (id.startsWith('atv:')) return deviceShown(id.slice(4));
  return prefs.value.plexOtherPlayers;
}

/** The players this panel shows, in the order the backend lists them. */
export const plexPlayersHere = computed<PlexPlayerState[]>(() =>
  plexLive.value.players.filter((player) => plexTargetShown(player.id)),
);

/**
 * What is being watched, as far as this panel is concerned: on a device it
 * shows, or — while other players are allowed — on anything else.
 */
export const plexSessionsHere = computed<PlexSession[]>(() =>
  plexLive.value.sessions.filter((session) =>
    session.target ? plexTargetShown(session.target) : prefs.value.plexOtherPlayers,
  ),
);

/**
 * Where this panel plays when somebody presses Play without choosing — a
 * `PlexTarget.id`, or null when there is nowhere. It is also what Plex puts
 * on the idle screen (`plexIdle`).
 *
 * The room chosen in Settings comes first. That is an Apple TV this panel
 * has (`shownDevices`), or another Plex player — Plex HTPC on the computer
 * beside the panel — while Plex lists it, which is while its app is open,
 * and while this panel allows players like it (`plexOtherPlayers`). The rest
 * of the time the room is worked out as it is with nothing chosen, in order:
 * the Apple TV named like this panel (`?panel=office` and an Apple TV with
 * the id `office`; `-` and `_` count as the same), which is how two panels
 * in two rooms each find their own without anybody setting anything; whichever was last looked at on the
 * device page, which on a panel given one Apple TV is that one; the first.
 *
 * **In room mode nothing is worked out.** The setup asked which television
 * is in the room, and "none" is one of its answers: a panel on a kitchen
 * wall that then went looking and found the living room's would offer to
 * play a film there, and idle to whatever was on in the next room. So the
 * room is what was chosen or it is nothing. A Plex player is kept while its
 * app is closed, too: the room's television does not stop being the room's
 * because nobody has opened Plex on it yet.
 */
export const plexHome = computed<string | null>(() => {
  const room = prefs.value.plexRoom;
  const exact = roomModeRoom.value !== null;
  if (room?.startsWith('plex:') && plexTargetShown(room) && (exact || plexPlayersById.value.has(room))) return room;
  if (exact && room === null) return null;

  const tvs = panelDevices.value;
  // `living-room` and `living_room` are one name. A panel named in Settings
  // is given the first and an Apple TV added in Settings the second, and
  // two things both called Living Room have to find each other.
  const plain = (id: string): string => id.toLowerCase().replace(/[-_]+/g, '-');
  const tvCalled = (id: string | null): string | null =>
    id === null ? null : (tvs.find((tv) => plain(tv.key) === plain(id))?.key ?? null);

  if (exact) {
    const tv = tvCalled(room);
    return tv ? `atv:${tv}` : null;
  }

  const chosen = tvCalled(room) ?? tvCalled(getPanelId());
  if (chosen) return `atv:${chosen}`;
  const tv = tvCalled(selectedAppleTv.value) ?? tvs[0]?.key ?? null;
  return tv ? `atv:${tv}` : null;
});

/** Something Settings offers as this panel's room. */
export interface PlexRoomChoice {
  /** What `plexRoom` is set to for it: an Apple TV's config id, or `plex:<machine id>`. */
  id: string;
  name: string;
  /** Another Plex player (Plex HTPC, say), not an Apple TV from the config. */
  player: boolean;
  /** Listed by Plex now. Always true for an Apple TV, which Play can open Plex on. */
  open: boolean;
}

/**
 * What Settings offers as this panel's room: the Apple TVs it has, then —
 * while it allows other players — every other player Plex lists now, which
 * is how Plex HTPC on the computer by the panel becomes its room. A player
 * chosen earlier stays on the list while its app is closed, so the choice
 * can be seen and undone; it is not running, so it has no name to show.
 */
export const plexRoomChoices = computed<PlexRoomChoice[]>(() => {
  const room = prefs.value.plexRoom;
  const tvs = panelDevices.value.map((tv) => ({ id: tv.key, name: tv.name, player: false, open: true }));
  const players = prefs.value.plexOtherPlayers
    ? plexPlayersHere.value
      .filter((player) => player.appleTv === null)
      .map((player) => ({ id: player.id, name: player.name, player: true, open: true }))
    : [];
  const closed = room?.startsWith('plex:') && !players.some((player) => player.id === room)
    ? [{ id: room, name: 'Plex player', player: true, open: false }]
    : [];
  return [...tvs, ...players, ...closed];
});

/**
 * How long a film that has just been paused keeps the idle screen.
 *
 * Long enough to answer the door and come back to a Play key that is still
 * there; short enough that a film paused and walked away from is not what
 * the wall shows for the rest of the evening.
 */
export const PLEX_PAUSE_HOLD_MS = 5 * 60_000;

/**
 * The player whose pause is still fresh, as a `PlexTarget.id`: this panel's
 * room, from the moment it went from playing to paused until
 * `PLEX_PAUSE_HOLD_MS` later or until it does anything else. Set by
 * `startPlexPauseHold`, which is the only thing that sees the change happen —
 * a film found already paused has been paused for nobody knows how long, and
 * is not held.
 */
export const plexPauseHeld = signal<string | null>(null);

/**
 * What Plex puts on the idle screen: this panel's room, while something is
 * playing there — and for a few minutes after it is paused, so that the Play
 * key is where the Pause key was. Null when the panel has that switched off,
 * when the room is idle, and once a pause has gone on: a paused film is a
 * television nobody is watching, and the photographs are the better thing to
 * look at meanwhile. Buffering counts as playing: it is a second or two in
 * the middle of it.
 */
export const plexIdle = computed<PlexPlayerState | null>(() => {
  if (!prefs.value.plexScreensaver) return null;
  const home = plexHome.value;
  const player = home ? plexPlayersById.value.get(home) : undefined;
  if (!player?.playing) return null;
  if (player.playing.state === 'paused' && plexPauseHeld.value !== player.id) return null;
  return player;
});

/**
 * Notice this panel's room being paused, and hold the idle screen for it.
 *
 * Returns a function that stops it.
 */
export function startPlexPauseHold(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What the room was last seen doing: which title, and whether it was moving. */
  let last: { id: string; item: string; moving: boolean } | null = null;
  const release = (): void => {
    clearTimeout(timer);
    timer = undefined;
    plexPauseHeld.value = null;
  };
  const stop = effect(() => {
    const home = plexHome.value;
    const playing = home ? (plexPlayersById.value.get(home)?.playing ?? null) : null;
    if (!home || !playing) {
      last = null;
      release();
      return;
    }
    const moving = playing.state !== 'paused';
    const was = last;
    last = { id: home, item: playing.item.id, moving };
    if (moving) {
      release();
      return;
    }
    // Paused, and it was this title playing here a moment ago: that is a
    // pause somebody just made. Anything else is one that was found.
    if (was && was.moving && was.id === home && was.item === playing.item.id) {
      clearTimeout(timer);
      plexPauseHeld.value = home;
      timer = setTimeout(release, PLEX_PAUSE_HOLD_MS);
    }
  });
  return () => {
    release();
    stop();
  };
}

/* ── The remote, over the Plex page ─────────────────────────────────────── */

/**
 * The player whose remote is open over the Plex page — a `PlexTarget.id`.
 *
 * A signal rather than the page's own state because two things open it: the
 * row of rooms along the foot of the page, and pressing Play anywhere in the
 * library, which is the moment the panel stops being a catalogue and becomes
 * what is in your hand.
 */
export const plexRemote = signal<string | null>(null);

/**
 * How long a remote opened by pressing Play waits for the player to say it
 * is playing before it gives up and closes. An Apple TV woken into Plex has
 * taken the command by the time Play returns, and says so a moment later.
 */
export const PLEX_REMOTE_WAIT_MS = 20_000;

/** Open the remote for a player, if it is one this panel shows. Says whether it did. */
export function openPlexRemote(id: string): boolean {
  if (!plexTargetShown(id)) return false;
  plexRemote.value = id;
  return true;
}

/* ── How much is left ───────────────────────────────────────────────────── */

/** Seconds until the end at `now`, or null when the length is not known. */
export function plexLeftOf(playing: PlexPlaying, now = Date.now()): number | null {
  if (playing.duration === null || !(playing.duration > 0)) return null;
  return Math.max(0, playing.duration - plexPositionOf(playing, now));
}

/**
 * The moment it ends if it keeps playing, as epoch ms: now plus what is
 * left. Null while paused — a paused film ends later by the second, and a
 * time that slips as you read it is not one to show — and when the length
 * is not known.
 */
export function plexEndsAt(playing: PlexPlaying, now = Date.now()): number | null {
  if (playing.state === 'paused') return null;
  const left = plexLeftOf(playing, now);
  return left === null ? null : now + left * 1000;
}

/** "42 min left", "1 h 5 min left", "Under a minute left" — to the minute, rounded up. */
export function plexLeftLabel(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 1) return 'Under a minute left';
  if (minutes < 60) return `${minutes} min left`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min left` : `${minutes / 60} h left`;
}

/** With no credits marked, how close to the end the next episode is offered. */
export const PLEX_NEXT_LEAD_S = 60;

/**
 * When the next episode is worth offering: from the start of the credits
 * where Plex has marked them, and otherwise for the last minute. Returns how
 * long until then — zero when it is now — or null when there is no next
 * episode or no known end to be near.
 */
export function plexNextDueIn(playing: PlexPlaying, now = Date.now()): number | null {
  if (!playing.next || playing.duration === null || !(playing.duration > 0)) return null;
  const position = plexPositionOf(playing, now);
  const credits = playing.markers.find((marker) => marker.kind === 'credits' && marker.to > position);
  const from = credits ? credits.from : Math.max(0, playing.duration - PLEX_NEXT_LEAD_S);
  return Math.max(0, (from - position) * 1000);
}

/** One line for a playing title: "Who Is Alive? — Severance · S2 E3". */
export function plexLine(playing: PlexPlaying): string {
  return playing.item.subtitle ? `${playing.item.title} — ${playing.item.subtitle}` : playing.item.title;
}

/** The name of a place Plex plays, for "Play on Living Room". */
export function plexTargetName(id: string | null): string | null {
  if (id === null) return null;
  const player = plexPlayersById.value.get(id);
  if (player) return player.name;
  if (id.startsWith('atv:')) return appleTvs.value.find((tv) => `atv:${tv.id}` === id)?.name ?? null;
  return null;
}

/** Where playback is at `now`, in seconds, from a position and when it was read. */
export function plexPositionOf(playing: PlexPlaying, now = Date.now()): number {
  const drift = playing.state === 'playing' ? Math.max(0, (now - playing.positionAt) / 1000) : 0;
  const position = playing.position + drift;
  return playing.duration !== null && playing.duration > 0 ? Math.min(playing.duration, position) : position;
}

/** The intro or credits on screen at `now`, if any. */
export function plexMarkerOf(playing: PlexPlaying, now = Date.now()): PlexMarker | null {
  if (playing.markers.length === 0) return null;
  const position = plexPositionOf(playing, now);
  return playing.markers.find((marker) => position >= marker.from && position < marker.to) ?? null;
}

/** "Playing" / "Paused" / "Buffering", for a status line. */
export function plexStateLabel(state: PlexPlaying['state']): string {
  return state === 'playing' ? 'Playing' : state === 'paused' ? 'Paused' : 'Buffering';
}

/** The chapter a moment falls in, or null for a film without any. */
export function plexChapterAt(playing: PlexPlaying, seconds: number): PlexChapter | null {
  for (let i = playing.chapters.length - 1; i >= 0; i--) {
    const chapter = playing.chapters[i];
    if (chapter && seconds >= chapter.from) return chapter;
  }
  return null;
}

/**
 * Where the frame of the film nearest a moment is fetched from, or null when
 * the server has made none.
 *
 * Rounded to `PLEX_PREVIEW_STEP`: a finger crossing a two-hour film passes
 * seven thousand different seconds and a few hundred different pictures, and
 * asking by the round number is what lets the ones already fetched be reused
 * on the way back.
 */
export function plexPreviewAt(playing: PlexPlaying, seconds: number): string | null {
  if (!playing.previews) return null;
  const at = Math.max(0, Math.round(seconds / PLEX_PREVIEW_STEP) * PLEX_PREVIEW_STEP);
  return `${playing.previews}&n=${at * 1000}`;
}

/** What a sleep timer is waiting for, in a few words: "28 min", "1 h 5 min", "End of episode". */
export function plexSleepLabel(sleep: PlexSleep, now = Date.now()): string {
  if (sleep.kind === 'end') return 'End of episode';
  const minutes = Math.ceil((sleep.at - now) / 60_000);
  if (minutes <= 1) return 'Under a minute';
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

/* ── Skipping intros without being asked ────────────────────────────────── */

/** How far into an intro the skip is pressed: far enough that the player is certainly inside it. */
const AUTO_SKIP_AFTER_S = 1;
/** An intro with less than this left is not worth a jump. */
const AUTO_SKIP_MIN_LEFT_S = 4;

/**
 * The intro to skip for what is playing, and how long until it should be:
 * the next one that has not finished, pressed a moment after it starts — or
 * now, for something resumed in the middle of one. Null while paused, for a
 * player that cannot be told where to go, and when no intro is left.
 */
export function plexIntroDue(playing: PlexPlaying, now = Date.now()): { marker: PlexMarker; inMs: number } | null {
  if (playing.state !== 'playing' || !playing.can.includes('seek')) return null;
  const position = plexPositionOf(playing, now);
  const marker = playing.markers.find((m) => m.kind === 'intro' && position < m.to - AUTO_SKIP_MIN_LEFT_S);
  if (!marker) return null;
  return { marker, inMs: Math.max(0, (marker.from + AUTO_SKIP_AFTER_S - position) * 1000) };
}

/**
 * Press Skip Intro for this panel's room, when the preference says to.
 *
 * It is this panel doing the pressing, so it happens while this panel is on
 * and connected — which a panel on a wall is. Each intro is skipped once:
 * winding back into one afterwards is somebody wanting to watch it.
 *
 * `seek` is handed in rather than imported, because the socket module
 * already imports this one. Returns a function that stops it.
 */
export function startPlexAutoSkip(seek: (target: string, seconds: number) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done: string | null = null;
  const stop = effect(() => {
    clearTimeout(timer);
    timer = undefined;
    if (!prefs.value.plexAutoSkip) return;
    const home = plexHome.value;
    const playing = home ? (plexPlayersById.value.get(home)?.playing ?? null) : null;
    if (!home || !playing) {
      // Nothing on: the same episode started again later is a new watching of it.
      done = null;
      return;
    }
    const due = plexIntroDue(playing);
    if (!due) return;
    const key = `${home}|${playing.item.id}|${due.marker.from}`;
    if (key === done) return;
    timer = setTimeout(() => {
      done = key;
      seek(home, due.marker.to);
    }, due.inMs);
  });
  return () => {
    clearTimeout(timer);
    stop();
  };
}
