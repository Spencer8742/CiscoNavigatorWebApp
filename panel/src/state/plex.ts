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
import { deviceShown, panelDevices, prefs } from '~/state/ui.ts';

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
 * the id `office`), which is how two panels in two rooms each find their own
 * without anybody setting anything; whichever was last looked at on the
 * device page, which on a panel given one Apple TV is that one; the first.
 */
export const plexHome = computed<string | null>(() => {
  const room = prefs.value.plexRoom;
  if (room?.startsWith('plex:') && plexTargetShown(room) && plexPlayersById.value.has(room)) return room;

  const tvs = panelDevices.value;
  const tvCalled = (id: string | null): string | null =>
    id === null ? null : (tvs.find((tv) => tv.key.toLowerCase() === id.toLowerCase())?.key ?? null);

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
 * What Plex puts on the idle screen: this panel's room, while something is
 * playing there. Null when the panel has that switched off, when the room is
 * idle, and when it is paused — a paused film is a television nobody is
 * watching, and the photographs are the better thing to look at meanwhile.
 * Buffering counts as playing: it is a second or two in the middle of it.
 */
export const plexIdle = computed<PlexPlayerState | null>(() => {
  if (!prefs.value.plexScreensaver) return null;
  const home = plexHome.value;
  const player = home ? plexPlayersById.value.get(home) : undefined;
  if (!player?.playing || player.playing.state === 'paused') return null;
  return player;
});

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
