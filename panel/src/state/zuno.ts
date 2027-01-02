import { computed, signal } from '@preact/signals';
import {
  EMPTY_ZUNO_LIVE,
  type PlexKind,
  type ZunoActivity,
  type ZunoLive,
  type ZunoPlayerState,
  type ZunoPlaying,
  type ZunoSource,
} from '@shared/protocol.ts';
import { PLEX_REMOTE_WAIT_MS, openPlexRemote } from '~/state/plex.ts';
import { health, panelDevices, prefs } from '~/state/ui.ts';

/**
 * Zuno on this panel: whether the Plex page plays in it, where it is
 * playing, and how what the backend says is put into words.
 *
 * Zuno is another app for the same Plex library, and it does not speak
 * Plex's remote protocol: the backend opens links on the Apple TV and reads
 * what came of them from three places (shared/protocol.ts, "Zuno"). All of
 * that is the backend's. There is no page of Zuno's own: it is the Plex
 * page, for a panel that has chosen Zuno as the app its Apple TVs play in
 * (`zunoPlays`), and the remote drawn for an Apple TV is Zuno's whenever
 * Zuno is what is playing on it.
 *
 * Nothing here sends anything: the socket module imports this one to write
 * `zunoLive`, so this one cannot import it back.
 */

/**
 * Zuno as it is right now: every Apple TV as somewhere it plays, and what
 * was sent and seen lately. Pushed by the backend whenever something other
 * than the clock changes, like `plexLive`; written only by net/socket.ts.
 */
export const zunoLive = signal<ZunoLive>(EMPTY_ZUNO_LIVE);

/**
 * Whether Zuno is there to be chosen at all. The backend's to say, and it
 * says "switched on", not "working": what Zuno answers to on a given Apple
 * TV is what the check under Settings › Plex is for.
 */
export const zunoEnabled = computed<boolean>(() => health.value?.zuno === true);

export const zunoPlayersById = computed(
  () => new Map(zunoLive.value.players.map((player) => [player.id, player])),
);

/**
 * Every Apple TV this panel has, as a target id (`atv:<config id>`, the same
 * one the Plex page uses for it) and a name: where what Zuno is playing can
 * be moved to, and what its check is run against.
 *
 * The panel's own list (`prefs.shownDevices`) is the whole answer here as it
 * is everywhere else: an Apple TV switched off for this panel is not
 * somewhere it can send a film.
 */
export const zunoTargets = computed<{ id: string; name: string }[]>(() =>
  panelDevices.value.map((device) => ({ id: `atv:${device.key}`, name: device.name })),
);

/**
 * Where this panel has just sent a title in Zuno, as a target id, and when
 * — until the backend is seen to be starting it there
 * (`ZunoPlayerState.starting`) or Zuno to be playing.
 *
 * The backend's word is what a remote waits on. This is for the moment
 * before it, and for a remote opened on the strength of it: so that it is
 * Zuno it says it is waiting for, and not what the Plex server still lists
 * there from a moment ago.
 *
 * It holds for as long as a remote waits for anything to start
 * (`PLEX_REMOTE_WAIT_MS`) and no longer: a title sent from a page that was
 * then left is not still on its way an hour later.
 */
export const zunoAwaited = signal<{ target: string; at: number } | null>(null);

/** Whether this panel sent a title to a target in Zuno a moment ago, and has not yet heard of it. */
export function zunoAwaitedOn(target: string | null, now = Date.now()): boolean {
  const awaited = zunoAwaited.value;
  return awaited !== null && awaited.target === target && now - awaited.at < PLEX_REMOTE_WAIT_MS;
}

/**
 * Open the remote for a target something has just been sent to in Zuno.
 * Says whether it did, as `openPlexRemote` does, so that a panel which stays
 * where it is can say where the title went instead.
 *
 * It is the Plex page's remote that opens — a sheet over the library there,
 * the room screen's "what is on" in room mode — and it is drawn as Zuno's:
 * waiting for Zuno while the title is being started, Zuno's own keys once it
 * is playing (components/PlexRemoteSheet.tsx).
 */
export function openZunoRemote(target: string): boolean {
  if (!openPlexRemote(target)) return false;
  zunoAwaited.value = { target, at: Date.now() };
  return true;
}

/** What Zuno is doing on a target, or null for one the backend does not list. */
export function zunoPlayer(target: string | null): ZunoPlayerState | null {
  return target === null ? null : (zunoPlayersById.value.get(target) ?? null);
}

/**
 * Zuno on a target while Zuno is what is playing there, and null otherwise.
 *
 * Where this says so, the remote to draw for that Apple TV is Zuno's. The
 * Plex server lists what Zuno plays as a session too, but the keys Plex
 * would draw for it are not ones Zuno takes.
 */
export function zunoPlayingOn(target: string | null): ZunoPlayingState | null {
  const player = zunoEnabled.value ? zunoPlayer(target) : null;
  return player?.playing ? (player as ZunoPlayingState) : null;
}

/** Zuno on an Apple TV that it is playing something on. */
export type ZunoPlayingState = ZunoPlayerState & { playing: ZunoPlaying };

/**
 * The title Zuno is being made to start on a target, or null.
 *
 * Starting one is several steps, and can be most of a minute when it is
 * slow to load (server/src/zuno/play.ts). Until it is over, what is playing
 * there is not it.
 */
export function zunoStartingOn(target: string | null): { title: string; at: number } | null {
  return zunoEnabled.value ? (zunoPlayer(target)?.starting ?? null) : null;
}

/**
 * What a remote for a target is to draw of Zuno: Zuno's own remote for what
 * it is playing there, or that a title is on its way — and null when the
 * remote is not Zuno's to draw at all.
 *
 * A title being started comes before what is playing, because until it is
 * over what is playing is what was there before, on its way out. Failing
 * both, this panel having just sent a title there (`zunoAwaited`) is enough
 * to wait for Zuno: the title is not named, since nobody has said yet which
 * it is.
 */
export type ZunoRemote =
  | { is: 'playing'; player: ZunoPlayingState }
  | { is: 'starting'; title: string | null; at: number | null };

export function zunoRemoteFor(target: string | null): ZunoRemote | null {
  const starting = zunoStartingOn(target);
  if (starting) return { is: 'starting', title: starting.title, at: starting.at };
  const player = zunoPlayingOn(target);
  if (player) return { is: 'playing', player };
  return zunoEnabled.value && zunoAwaitedOn(target) ? { is: 'starting', title: null, at: null } : null;
}

/**
 * One Apple TV's own lines of Zuno's activity since a moment, newest first.
 * A second's grace: the backend stamps a start and its first line apart.
 */
function linesSince(target: string, since: number): ZunoActivity[] {
  return zunoLive.value.activity.filter((line) => line.target === target && line.at >= since - 1000);
}

/**
 * What the backend last did towards starting a title, in its own words:
 * "Pressed OK on its page", "Nothing has started yet. Waiting before trying
 * again: it may still be loading".
 *
 * Starting a title in Zuno is several steps and can be most of a minute,
 * and a spinner with nothing beside it for that long reads as a panel that
 * has hung.
 */
export function zunoStepSince(target: string, since: number): string | null {
  const line = linesSince(target, since)[0];
  if (!line) return null;
  // The link itself is for the list under Settings, not for a remote.
  if (line.kind !== 'link' || !line.text.startsWith('Sent ')) return line.text;
  return line.text.includes('did not confirm')
    ? 'Sent its page to Zuno. The Apple TV did not confirm it: look at the television'
    : 'Opened its page in Zuno';
}

/** Why a title that was being started was given up on, if the backend said. */
export function zunoProblemSince(target: string, since: number): string | null {
  return linesSince(target, since).find((line) => line.kind === 'problem')?.text ?? null;
}

/**
 * Whether a play on this target from this panel goes to Zuno.
 *
 * Three things have to hold: Zuno is switched on at the backend, this panel
 * has chosen it (`zunoPlays`, under Settings › Plex), and the target is an
 * Apple TV — Zuno is an Apple TV app, so Plex HTPC and every other Plex
 * player are untouched.
 */
export function zunoPlaysOn(target: string | null): boolean {
  return zunoEnabled.value && prefs.value.zunoPlays && target !== null && target.startsWith('atv:');
}

/**
 * Whether a kind of Plex item is something Zuno is sent: a film or an
 * episode, and a show or a season — which play the episode Plex would carry
 * on with.
 *
 * A `clip` (trailers and extras) stays with Plex, and so does everything
 * else, until Zuno has been seen to play one: its link takes a rating key
 * and says nothing about what kinds of thing a key may name.
 */
export function zunoTakes(kind: PlexKind): boolean {
  return kind === 'movie' || kind === 'episode' || kind === 'season' || kind === 'show';
}

/** Where a part of what is playing was learnt, as a word or two for a chip. */
export function zunoSourceLabel(source: ZunoSource): string {
  return source === 'plex' ? 'Plex server' : source === 'appletv' ? 'Apple TV' : 'Zuno';
}

/**
 * How long ago something happened, to the largest unit that fits: "never",
 * "just now", "12 s ago", "5 min ago", "3 h ago", "2 d ago".
 *
 * `at` is the backend's clock and `now` is this panel's. A few seconds
 * either way is "just now", and so is a moment that this panel's clock puts
 * in the future: a panel running slow should not say "-3 s ago".
 */
export function zunoAgo(at: number | null, now = Date.now()): string {
  if (at === null) return 'never';
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/**
 * The address Zuno's Smart Home webhook is given, from the address this
 * panel is served at (`location.origin`): the Apple TV has to reach the same
 * place the panel does.
 */
export function zunoWebhookUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/api/zuno/webhook`;
}
