import { computed, effect } from '@preact/signals';
import { isSetup } from '~/net/auth.ts';
import { appleTvsById } from '~/state/controls.ts';
import { plexHome, plexPlayersById } from '~/state/plex.ts';
import { dimWanted, prefs } from '~/state/ui.ts';
import type { AppleTvState, PanelPrefs, PlexPlayerState } from '@shared/protocol.ts';

/**
 * A panel that turns itself down while its room's television is playing.
 *
 * A panel on the wall by the sofa, or on the table beside it, is lit for a
 * room with the lights on. Start a film and it is the brightest thing in the
 * room, in the corner of somebody's eye for two hours. `watchDim` is the
 * panel's own setting for that: while something plays on its television the
 * screen is dimmed, a touch brings it back, and it goes down again once it
 * has been left alone.
 *
 * Three files, one job each. This one knows about televisions and says
 * whether the panel should be dimmed (`dimWanted`). The idle monitor
 * (state/idle.ts) knows about touches, and does the dimming and the waking.
 * The veil (components/DimVeil.tsx) is what is drawn.
 *
 * "Its room's television" is `plexHome`: the one chosen for this panel under
 * Settings › Plex or in the room-mode setup, or worked out as it is there.
 * It is the same television the panel's Play key plays on and its idle
 * screen shows, so the three cannot disagree about which room this is.
 *
 * It is the television and not the speaker. Music is played in a lit room
 * with people walking about in it, and a panel that went dark whenever a
 * record was on would be a panel nobody could read for most of the day.
 */

/**
 * How long a panel stays as it is after its television stops or is paused.
 *
 * The end of one episode and the start of the next is a television that is,
 * for a few seconds, not playing. A panel that came up to full brightness in
 * that gap, in a dark room, and went down again as the titles started would
 * be worse than one that never dimmed. So it waits this long to be sure.
 */
export const DIM_LINGER_MS = 20_000;

/**
 * How much of the picture is left at each setting, 1 being all of it.
 *
 * `dim` can still be read from the sofa. `low` is the clock and a shape or
 * two if you look for them. `black` is nothing.
 */
export const DIM_LEFT: Record<PanelPrefs['watchDim'], number> = {
  off: 1,
  dim: 0.3,
  low: 0.07,
  black: 0,
};

/**
 * Whether a television is playing: Plex on it and not paused, or the Apple
 * TV itself saying so, which is every other app on it.
 *
 * Buffering is playing, as it is for the idle screen (`plexIdle`): it is a
 * second or two in the middle of it. Paused is not: a paused film is a
 * television nobody is watching, and the person who paused it is very likely
 * about to want the panel.
 */
export function tvPlaying(
  plex: Pick<PlexPlayerState, 'playing'> | null | undefined,
  tv: Pick<AppleTvState, 'reachable' | 'power' | 'playback'> | null | undefined,
): boolean {
  if (plex?.playing && plex.playing.state !== 'paused') return true;
  return tv !== null && tv !== undefined && tv.reachable && tv.power === 'on' && tv.playback === 'playing';
}

/** Whether something is playing on this panel's television right now. */
export const watchingHere = computed<boolean>(() => {
  const home = plexHome.value;
  if (home === null) return false;
  const plex = plexPlayersById.value.get(home) ?? null;
  const tv = home.startsWith('atv:') ? (appleTvsById.value.get(home.slice(4)) ?? null) : null;
  return tvPlaying(plex, tv);
});

/**
 * Keep `dimWanted` in step with the television.
 *
 * Never while a panel is being set up from somewhere else: the setting is
 * the panel's, and the computer it is being chosen on should not go dark
 * because a film is on in that panel's room.
 *
 * Returns a function that stops it.
 */
export function startWatchDim(): () => void {
  let linger: ReturnType<typeof setTimeout> | undefined;
  const drop = (): void => {
    clearTimeout(linger);
    linger = undefined;
  };

  const stop = effect(() => {
    if (isSetup() || prefs.value.watchDim === 'off') {
      drop();
      dimWanted.value = 'no';
      return;
    }
    if (watchingHere.value) {
      drop();
      dimWanted.value = 'go';
      return;
    }
    // Stopped, or paused. Only a panel that was following something has
    // anything to wait for, and it waits once: the effect runs again for
    // every change to the television, and none of them restarts the clock.
    if (dimWanted.peek() === 'no' || linger !== undefined) return;
    dimWanted.value = 'hold';
    linger = setTimeout(() => {
      linger = undefined;
      dimWanted.value = 'no';
    }, DIM_LINGER_MS);
  });

  return () => {
    stop();
    drop();
    dimWanted.value = 'no';
  };
}
