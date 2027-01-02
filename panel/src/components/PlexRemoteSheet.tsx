import { useEffect, useRef, useState } from 'preact/hooks';
import { PlexNow } from '~/components/PlexRemote.tsx';
import { Sheet } from '~/components/Sheet.tsx';
import { ZunoNow, ZunoScreenKeys } from '~/components/ZunoNow.tsx';
import { PLEX_REMOTE_WAIT_MS, plexPlayersById, plexStateLabel, plexTargetName } from '~/state/plex.ts';
import { showToast } from '~/state/ui.ts';
import { zunoAwaited, zunoPlayer, zunoProblemSince, zunoRemoteFor, zunoStepSince } from '~/state/zuno.ts';

/**
 * The remote for one player, as a sheet over the Plex page.
 *
 * Reads the player by id on every render rather than being handed it, so the
 * sheet follows what it is showing — and closes itself when that stops,
 * since a remote for nothing is only something to dismiss.
 *
 * Whose remote it is depends on what is playing there, not on what this
 * panel plays in (state/zuno.ts `zunoRemoteFor`). On an Apple TV that Zuno
 * is playing on it is Zuno's (ZunoNow.tsx), with the keys Zuno takes and no
 * others; otherwise Plex's. The Plex server lists what Zuno plays as a
 * session of its own, so without that both would have something to draw,
 * and Plex's would be keys that do nothing.
 *
 * Its own file because it is the one place that draws either: the two
 * remotes share their pieces, and Zuno's imports them from Plex's.
 */
export function PlexRemoteSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const player = plexPlayersById.value.get(id) ?? null;
  const zuno = zunoRemoteFor(id);
  const zunoOn = zuno?.is === 'playing' ? zuno.player : null;
  // A title on its way in Zuno. What Zuno has on meanwhile is what was
  // there before; and what the Plex server lists there is the same session
  // on its way out, or the Plex app being left. Neither is what was asked
  // for, so neither is drawn.
  const starting = zuno?.is === 'starting' ? zuno : null;
  const playing = zunoOn ? zunoOn.playing : starting ? null : (player?.playing ?? null);
  /*
   * Whether it has been seen playing, or being started, since this was
   * opened. Pressing Play opens the remote the moment the player takes the
   * command, which is a second or two before it says what it is doing — so
   * "nothing playing" means two different things: not yet, and not any more.
   */
  const [started, setStarted] = useState(playing !== null || (starting !== null && starting.at !== null));
  /** Since when the backend has been starting something in Zuno, while it is: for what to say if it comes to nothing. */
  const since = useRef<number | null>(null);
  const underWay = starting !== null && starting.at !== null;
  if (starting && starting.at !== null) since.current = starting.at;

  // The backend has taken it up, or it is playing: its word from here on.
  useEffect(() => {
    if ((underWay || zunoOn) && zunoAwaited.peek()?.target === id) zunoAwaited.value = null;
  }, [underWay, zunoOn !== null, id]);

  // Put away with something still awaited: it is not awaited by the next one.
  useEffect(() => () => {
    if (zunoAwaited.peek()?.target === id) zunoAwaited.value = null;
  }, [id]);

  useEffect(() => {
    if (playing || underWay) {
      setStarted(true);
      // What is playing now is what came of it.
      if (playing) since.current = null;
      return;
    }
    if (started) {
      // It was playing and has stopped, or was being started and was given
      // up on: a remote for nothing is only something to dismiss. Why Zuno
      // gave up is in its last line, and is said on the way out — the sheet
      // that was saying "starting" is otherwise just gone.
      const why = since.current === null ? null : zunoProblemSince(id, since.current);
      if (why) showToast(why, 'error');
      onClose();
      return;
    }
    // Still to start. Given long enough, it is not going to.
    const timer = setTimeout(onClose, PLEX_REMOTE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [playing === null, underWay, started]);

  if (zunoOn) {
    return (
      <Sheet title={zunoOn.name} subtitle={`${plexStateLabel(zunoOn.playing.state)} in Zuno`} onClose={onClose}>
        <ZunoNow player={zunoOn} playing={zunoOn.playing} volumeKeys inline />
      </Sheet>
    );
  }
  if (starting) {
    const on = zunoPlayer(id);
    const name = on?.name ?? plexTargetName(id) ?? 'the Apple TV';
    return (
      <Sheet title={name} subtitle="Starting in Zuno" onClose={onClose}>
        <div class="plex-starting zuno-starting" role="status">
          <span class="spinner" />
          <span class="zuno-starting-text">
            <span>{starting.title !== null ? `Starting ${starting.title} on ${name}…` : `Starting on ${name}…`}</span>
            {starting.at !== null ? <small>{zunoStepSince(id, starting.at) ?? 'Making way for it'}</small> : null}
          </span>
        </div>
        {on ? (
          <ZunoScreenKeys
            appleTv={on.appleTv}
            note="The Apple TV's own keys, for anything waiting on the television: a profile to pick, or tvOS asking whether to open Zuno."
          />
        ) : null}
      </Sheet>
    );
  }
  if (!player || !playing) {
    if (started) return null;
    const name = player?.name ?? plexTargetName(id) ?? 'Plex';
    return (
      <Sheet title={name} subtitle="Starting in Plex" onClose={onClose}>
        <div class="plex-starting" role="status">
          <span class="spinner" />
          <span>Starting on {name}…</span>
        </div>
      </Sheet>
    );
  }
  return (
    <Sheet title={player.name} subtitle={`${plexStateLabel(playing.state)} in Plex`} onClose={onClose}>
      <PlexNow player={player} playing={playing} inline />
    </Sheet>
  );
}
