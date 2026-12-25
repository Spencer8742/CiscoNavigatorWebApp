import { PlexBrowser } from '~/components/PlexBrowser.tsx';
import { PlexRooms } from '~/components/PlexRemote.tsx';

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
 */
export function Plex() {
  return (
    <div class="screen screen-enter">
      <div class="plex-stage">
        <PlexBrowser />
      </div>
      <PlexRooms />
    </div>
  );
}
