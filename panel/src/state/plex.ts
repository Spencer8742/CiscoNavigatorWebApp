import { computed, signal } from '@preact/signals';
import {
  EMPTY_PLEX_LIVE,
  type PlexLive,
  type PlexMarker,
  type PlexPlayerState,
  type PlexPlaying,
} from '@shared/protocol.ts';
import { getPanelId } from '~/net/auth.ts';
import { appleTvs, iinaPlayers, selectedAppleTv } from '~/state/controls.ts';
import { prefs } from '~/state/ui.ts';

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
 * Where this panel plays when somebody presses Play without choosing — a
 * `PlexTarget.id`, or null when there is nowhere.
 *
 * In order: the Apple TV chosen in Settings; the one named like this panel
 * (`?panel=office` and an Apple TV with the id `office`), which is how two
 * panels in two rooms each find their own without anybody setting anything;
 * whatever was last looked at on the Apple TV screen, which may be a Mac
 * running IINA; the first Apple TV.
 */
export const plexHome = computed<string | null>(() => {
  const tvs = appleTvs.value;
  const tvCalled = (id: string | null): string | null =>
    id === null ? null : (tvs.find((tv) => tv.id.toLowerCase() === id.toLowerCase())?.id ?? null);

  const chosen = tvCalled(prefs.value.plexRoom) ?? tvCalled(getPanelId());
  if (chosen) return `atv:${chosen}`;

  const selected = selectedAppleTv.value;
  if (selected?.startsWith('iina:')) {
    const mac = selected.slice(5);
    if (iinaPlayers.value.some((player) => player.id === mac)) return `mac:${mac}`;
  }
  const looked = tvCalled(selected) ?? tvs[0]?.id ?? null;
  return looked ? `atv:${looked}` : null;
});

/** The name of a place Plex plays, for "Play on Living Room". */
export function plexTargetName(id: string | null): string | null {
  if (id === null) return null;
  const player = plexPlayersById.value.get(id);
  if (player) return player.name;
  if (id.startsWith('atv:')) return appleTvs.value.find((tv) => `atv:${tv.id}` === id)?.name ?? null;
  if (id.startsWith('mac:')) return iinaPlayers.value.find((mac) => `mac:${mac.id}` === id)?.name ?? null;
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
