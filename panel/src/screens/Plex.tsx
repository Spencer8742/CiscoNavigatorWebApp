import { useEffect } from 'preact/hooks';
import { PlexBrowser } from '~/components/PlexBrowser.tsx';
import { PlexRooms } from '~/components/PlexRemote.tsx';
import { PlexRemoteSheet } from '~/components/PlexRemoteSheet.tsx';
import { plexPlayersById, plexRemote } from '~/state/plex.ts';
import { screensaverActive } from '~/state/ui.ts';
import { zunoRemoteFor } from '~/state/zuno.ts';

/**
 * Plex, as its own destination.
 *
 * Two things share the screen: the library, and — along the foot of it,
 * whenever something is playing — every room and what it has on, so a film
 * can be paused from the page it is being chosen on. The rooms stay put
 * while the browser above them goes from shelf to library to a title's own
 * page; that is the point of their being outside it.
 *
 * Where Play sends things is this panel's room (state/plex.ts `plexHome`).
 *
 * The remote is a sheet over all of it, opened from a room in that row or by
 * pressing Play anywhere in the library (`plexRemote`): once something is
 * on, what the panel is for is controlling it, and the library is still
 * there underneath when the sheet is closed.
 *
 * Which app an Apple TV plays in is the panel's choice (Settings › Plex):
 * the Plex app, or Zuno. The page is the same either way. What changes is
 * where Play sends a title, and whose remote the sheet is — which follows
 * what is playing, so it is always keys the app on the television takes.
 */
export function Plex() {
  const remote = plexRemote.value;
  /*
   * The page goes away for two reasons, and the remote outlives one of them.
   * Idling is not leaving: the idle screen takes the panel while the film
   * plays, and the touch that wakes it should find the remote where it was.
   * Going to another page is leaving, and a remote left open then would be
   * the first thing seen on coming back an hour later. Either way, one kept
   * for a player that has since stopped is put away on the way back in.
   */
  useEffect(() => {
    const kept = plexRemote.peek();
    if (kept && !plexPlayersById.peek().get(kept)?.playing && !zunoRemoteFor(kept)) plexRemote.value = null;
    return () => {
      if (!screensaverActive.peek()) plexRemote.value = null;
    };
  }, []);

  return (
    <div class="screen screen-enter">
      <div class="plex-stage">
        <PlexBrowser />
      </div>
      <PlexRooms />
      {remote ? (
        <PlexRemoteSheet
          key={remote}
          id={remote}
          onClose={() => {
            // Only its own: one opened for another player in the meantime stays.
            if (plexRemote.peek() === remote) plexRemote.value = null;
          }}
        />
      ) : null}
    </div>
  );
}
