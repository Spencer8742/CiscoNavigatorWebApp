import { computed, signal } from '@preact/signals';
import {
  EMPTY_ZUNO_LIVE,
  type PlexKind,
  type ZunoLive,
  type ZunoPlayerState,
  type ZunoSource,
} from '@shared/protocol.ts';
import { openPlexRemote, plexHome, plexStateLabel } from '~/state/plex.ts';
import {
  activeDevice,
  health,
  isRouteVisible,
  navigate,
  panelDevices,
  prefs,
  roomModeRoom,
  route,
} from '~/state/ui.ts';

/**
 * Zuno on this panel: which Apple TV its page drives, whether the Plex page
 * hands its plays over, and how what the backend says is put into words.
 *
 * Zuno is another app for the same Plex library, and it does not speak
 * Plex's remote protocol: the backend opens links on the Apple TV and reads
 * what came of them from three places (shared/protocol.ts, "Zuno"). All of
 * that is the backend's. What is worked out here is only what is this
 * panel's own — which of its Apple TVs is meant — and the words.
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
 * Whether there is a Zuno page at all. The backend's to say, and it says
 * "switched on", not "working": what Zuno answers to on a given Apple TV is
 * what the page's own checks are for.
 */
export const zunoEnabled = computed<boolean>(() => health.value?.zuno === true);

export const zunoPlayersById = computed(
  () => new Map(zunoLive.value.players.map((player) => [player.id, player])),
);

/**
 * Every Apple TV this panel has, for the switcher: as a target id
 * (`atv:<config id>`, the same one the Plex page uses for it) and a name.
 *
 * The panel's own list (`prefs.shownDevices`) is the whole answer here as it
 * is everywhere else: an Apple TV switched off for this panel is not
 * somewhere its Zuno page can send a film.
 */
export const zunoTargets = computed<{ id: string; name: string }[]>(() =>
  panelDevices.value.map((device) => ({ id: `atv:${device.key}`, name: device.name })),
);

/**
 * The Apple TV chosen on the Zuno page, as a target id. Not stored: it is a
 * place within a page, and on a panel with one Apple TV there is nothing to
 * choose. Kept in a signal rather than in the page because the Plex page
 * sets it too, on the way over with something it has just started.
 */
const chosen = signal<string | null>(null);

/**
 * The Apple TV the Zuno page drives, as a target id (`atv:<id>`), or null
 * when this panel has none.
 *
 * In order: the one chosen, while this panel still has it; this panel's
 * room (state/plex.ts `plexHome`), when that is an Apple TV — so that Zuno
 * and Plex mean the same television by "here"; the one the Apple TV page is
 * showing; nothing.
 *
 * **In room mode nothing is worked out**, for the reason `plexHome` gives:
 * the room's television is what the setup chose, and a panel whose room has
 * none — or has Plex HTPC — must not go and find an Apple TV in the next
 * room to show a film on. There it is the room's Apple TV or nothing.
 */
export const zunoTarget = computed<string | null>(() => {
  const targets = zunoTargets.value;
  const has = (id: string | null): id is string => id !== null && targets.some((target) => target.id === id);
  const home = plexHome.value;
  if (roomModeRoom.value) return has(home) ? home : null;

  const picked = chosen.value;
  if (has(picked)) return picked;
  if (has(home)) return home;
  const device = activeDevice.value;
  return device ? `atv:${device.key}` : null;
});

/** Choose it for this panel (null = let the panel work it out again). Not persisted. */
export function chooseZunoTarget(target: string | null): void {
  chosen.value = target;
}

/**
 * Take the panel to Zuno's remote for a target something has just been sent
 * to from another page. Says whether it did, as `openPlexRemote` does, so
 * that a panel which stays where it is can say where the title went instead.
 *
 * The Plex remote is not where to send anybody: Zuno does not speak Plex's
 * remote protocol, and what the Plex page can do for it is five keys. Zuno's
 * own remote is the Zuno page, so the panel goes there, on the Apple TV that
 * was just played on. That gives up the place in the library, which is the
 * price of being handed the remote.
 *
 * A panel without that page — switched off under Settings › Pages, or held
 * where it is by the full-screen lock — does not move. A panel in room mode
 * has no pages at all: its room screen is told what the Plex page's remote
 * is told (`openPlexRemote`), which there means "leave the library and show
 * what is on".
 *
 * Nor does a panel that has left the Plex page since it asked. This is
 * called when the Apple TV has answered, and one that had to be woken takes
 * seconds: by then somebody may be on another page, with a finger on its
 * way to a light. A page that changes under it puts that press on whatever
 * key of Zuno's is now there, so the panel stays, and says where it went.
 */
export function openZunoRemote(target: string): boolean {
  if (isRouteVisible('zuno') && route.peek() === 'plex') {
    chosen.value = target;
    navigate('zuno');
    if (route.peek() === 'zuno') return true;
  }
  return roomModeRoom.peek() !== null && openPlexRemote(target);
}

/** What Zuno is doing on a target, or null for one the backend does not list. */
export function zunoPlayer(target: string | null): ZunoPlayerState | null {
  return target === null ? null : (zunoPlayersById.value.get(target) ?? null);
}

/**
 * Whether the Plex page should hand a play on this target to Zuno.
 *
 * Three things have to hold: there is a Zuno page, this panel has been told
 * to (`zunoPlays`, off until somebody has seen Zuno answer on the Zuno
 * page), and the target is an Apple TV — Zuno is an Apple TV app, so Plex
 * HTPC and every other Plex player are untouched.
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

/**
 * One short line for the head of the Zuno page: what Zuno is doing on the
 * Apple TV the page drives.
 *
 * It says only what was reported. "Nothing playing" is what the backend has
 * heard, from the three places it listens — a Zuno none of them can see is
 * playing all the same, which is what the page's Check is there to find.
 */
export function zunoStatusLine(player: ZunoPlayerState | null): string {
  if (!player) return 'No Apple TV';
  // Not paired, or not answering: nothing can be sent, whatever it last said.
  if (!player.ready) return `${player.name} is unavailable`;
  const playing = player.playing;
  if (playing) {
    // A title only the Apple TV named can be one it has not named yet.
    const title = playing.item.title.trim();
    const state = `${plexStateLabel(playing.state)} on ${player.name}`;
    return title ? `${state} · ${title}` : state;
  }
  return player.open ? `Open on ${player.name}` : `Nothing playing on ${player.name}`;
}
