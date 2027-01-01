import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { AppleTvMedia, AppleTvPad, Pairing, appleTvStatus, zunoOnAppleTv } from '~/components/AppleTvRemote.tsx';
import { artUrl } from '~/components/Artwork.tsx';
import { Browse } from '~/components/Browse.tsx';
import { Empty } from '~/components/Empty.tsx';
import { EntityTile } from '~/components/EntityTile.tsx';
import { GroupSheet } from '~/components/GroupSheet.tsx';
import { hasIcon, Icon } from '~/components/Icon.tsx';
import { PlexBrowser } from '~/components/PlexBrowser.tsx';
import { PlexNow } from '~/components/PlexRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Queue } from '~/components/Queue.tsx';
import { ZunoNow } from '~/components/ZunoNow.tsx';
import { mediaConfig } from '~/config/index.ts';
import { attrNumber } from '~/domains/registry.ts';
import { plex, zuno } from '~/net/socket.ts';
import { describeGroup, NowPlaying } from '~/screens/Media.tsx';
import * as act from '~/state/actions.ts';
import { entity } from '~/state/entities.ts';
import { queues } from '~/state/players.ts';
import { plexRemote } from '~/state/plex.ts';
import { speakers } from '~/state/selectors.ts';
import {
  roomActivity,
  roomAsk,
  roomControls,
  roomEverythingOff,
  roomLights,
  roomParts,
  roomPlex,
  roomRunning,
  roomScenes,
  roomSpeaker,
  roomTarget,
  roomTv,
  roomTvOn,
  roomTvPower,
  roomTvSound,
} from '~/state/room.ts';
import { health, markActivity, openEntity, prefs, roomModeRoom, showToast } from '~/state/ui.ts';
import { zunoPlaysOn, zunoTakes } from '~/state/zuno.ts';
import type { AppleTvState, PlexItem } from '@shared/protocol.ts';

/**
 * The room: the one screen of a panel in room mode (state/room.ts).
 *
 * Three bands, and only the middle one ever changes:
 *
 *     ┌──────────────────────────────────────────────────────────────┐
 *     │ Living Room · Watching The Long Quiet     [Do something else]│  head
 *     ├──────────────────────────────────────────────┬───────────────┤
 *     │                                              │               │
 *     │   what the room is doing:                    │  the remote,  │  stage
 *     │   Watch, Listen, or the question             │  while Watch  │
 *     │                                              │               │
 *     ├──────────────────────────────────────────────┴───────────────┤
 *     │ Lights 3 on │ Movie  Dinner  Bright │ Blinds │ 21° │ All off │  bar
 *     └──────────────────────────────────────────────────────────────┘
 *
 * **Watch is one thing.** The library and the Apple TV's remote were two
 * pages, and "which page is the television" is exactly the question this
 * mode exists to stop asking. So the remote stands beside whatever Watch is
 * showing — the library before a film, the film once there is one, whatever
 * another app is playing — and it never folds away: on the ordinary Apple TV
 * page a folded remote gives the artwork room, and here the remote is half
 * the point.
 *
 * **The bar is the room, and it does not go away.** A film starting is not a
 * reason to lose the lamp. Everything on it is one press.
 *
 * Nothing here is laid out by the layout editor: this is a panel for people
 * who did not set it up, and it is the same on every wall it is on.
 */
export function Room() {
  const room = roomModeRoom.value;
  const activity = roomActivity.value;
  const target = roomTarget.value;
  const tv = roomTv.value;
  const speaker = roomSpeaker.value;
  // Zuno's account first, while Zuno is what is playing: see `Watch`.
  const playing = (tv ? zunoOnAppleTv(tv.id)?.playing : null) ?? roomPlex.value?.playing ?? null;
  const plexOn = health.value?.plex === true;

  /** The room's lights and controls, over the stage. */
  const [controls, setControls] = useState(false);
  /** The library, asked for while something is already on. */
  const [library, setLibrary] = useState(false);
  /** A sheet of the music's, opened from Listen. */
  const [sheet, setSheet] = useState<ListenSheet | null>(null);

  // Something else is in front of the library: a film, or another app's.
  const front = playing !== null || (tv !== null && appInFront(tv));
  const flip = plexOn && front;

  // What was asked for over one thing is not wanted over the next.
  useEffect(() => {
    setLibrary(false);
    setSheet(null);
  }, [activity]);
  useEffect(() => {
    if (!flip) setLibrary(false);
  }, [flip]);

  /*
   * Play, pressed anywhere in the library, asks for "the remote" by writing
   * `plexRemote` (state/plex.ts) — on the Plex page that is a sheet. Here
   * the remote is the screen, so the request is taken to mean what it meant:
   * show me the thing I just started.
   */
  const asked = plexRemote.value;
  useEffect(() => {
    if (asked === null) return;
    plexRemote.value = null;
    setLibrary(false);
    setControls(false);
  }, [asked]);

  if (!room) return null;

  // A room with neither has nothing to ask and nothing to show but itself.
  const bare = target === null && speaker === null;
  const both = target !== null && speaker !== null;
  const tvOn = roomTvOn.value;

  const status = controls
    ? 'Lights and controls'
    : bare
      ? null
      : activity === 'watch'
        ? playing
          ? `${playing.state === 'paused' ? 'Paused' : 'Watching'} · ${playing.item.title}`
          : tv && appInFront(tv)
            ? `${tv.app ?? 'On the TV'} · ${tv.title ?? ''}`
            : tvOn ? 'The TV is on' : 'Choose something to watch'
        : activity === 'listen'
          ? speaker?.media?.title
            ? `${speaker.state === 'playing' ? 'Playing' : 'Paused'} · ${speaker.media.title}`
            : 'Nothing playing'
          : 'What would you like to do?';

  const go = (ask: 'choose' | 'watch' | 'listen'): void => {
    markActivity();
    setControls(false);
    roomAsk.value = ask;
  };

  return (
    <div class="screen screen-enter room" data-activity={activity}>
      <header class="room-head">
        <span class="room-head-icon">
          <Icon name={hasIcon(room.icon) ? room.icon : 'rooms'} size="1.5rem" weight={1.7} />
        </span>
        <div class="room-head-text">
          <h1 class="screen-title truncate">{room.name}</h1>
          {status ? <span class="screen-sub truncate">{status}</span> : null}
        </div>

        <div class="room-head-keys">
          {controls && !bare ? (
            <HeadKey icon="check" label="Done" onPress={() => setControls(false)} tone="accent" />
          ) : (
            <>
              {activity === 'watch' && flip ? (
                <HeadKey
                  icon={library ? 'play' : 'film'}
                  label={library ? 'What is on' : 'Library'}
                  onPress={() => {
                    markActivity();
                    setLibrary(!library);
                  }}
                />
              ) : null}
              {activity === 'watch' && (tv || playing) ? (
                <HeadKey
                  icon="power"
                  label={tvOn ? 'Turn the TV off' : 'Turn the TV on'}
                  pressed={tvOn}
                  onPress={() => {
                    markActivity();
                    roomTvPower(!tvOn);
                    // Off is "finished watching": back to what the room is
                    // doing, which with nothing else on is the question.
                    if (tvOn) roomAsk.value = 'auto';
                  }}
                />
              ) : null}
              {activity === 'listen' && speaker?.state === 'playing' ? (
                <HeadKey
                  icon="pause"
                  label="Stop the music"
                  onPress={() => {
                    markActivity();
                    act.mediaSetPlaying(speaker.id, false);
                  }}
                />
              ) : null}
              {both && activity !== 'choose' ? (
                <HeadKey icon="grid" label="Do something else" onPress={() => go('choose')} />
              ) : null}
            </>
          )}
        </div>
      </header>

      <div class="room-stage">
        {controls || bare ? (
          <Controls />
        ) : activity === 'watch' ? (
          <Watch library={library} plexOn={plexOn} />
        ) : activity === 'listen' ? (
          <Listen onSheet={setSheet} />
        ) : (
          <Choose onGo={go} plexOn={plexOn} />
        )}
      </div>

      <Bar
        name={room.name}
        controls={controls}
        // On a room that is only its controls the key has nothing to open.
        onControls={bare ? null : () => {
          markActivity();
          setControls(!controls);
        }}
      />

      {/* The music's sheets, out here beside the other bands for the reason
          the Media screen keeps its own at its root: a sheet is laid out
          against the screen, not against whichever column asked for it. */}
      {speaker && (sheet === 'search' || sheet === 'library') ? (
        <Browse playerId={speaker.id} view={sheet} onClose={() => setSheet(null)} />
      ) : null}
      {speaker?.queueId && sheet === 'queue' ? (
        <Queue playerId={speaker.id} queueId={speaker.queueId} onClose={() => setSheet(null)} />
      ) : null}
      {/* Always from the room's own speaker: it is the one this panel plays
          on, so the others are what join it. There is no "make another the
          active one" here (`onSelect`): the panel has one, and Sonos has no
          standing groups to offer in any case. */}
      {speaker && sheet === 'rooms' ? (
        <GroupSheet leader={speaker.id} onSelect={() => undefined} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  );
}

/** What Listen can open over the stage. */
type ListenSheet = 'search' | 'library' | 'queue' | 'rooms';

/**
 * Whether another app has something on: playing or paused, with a name.
 * An Apple TV on its home screen is on, but there is nothing "in front".
 */
function appInFront(tv: AppleTvState): boolean {
  return (
    tv.reachable &&
    tv.power === 'on' &&
    (tv.playback === 'playing' || tv.playback === 'paused') &&
    tv.title !== null
  );
}

function HeadKey({ icon, label, onPress, pressed, tone }: {
  icon: string;
  label: string;
  onPress: () => void;
  pressed?: boolean;
  tone?: 'accent';
}) {
  return (
    <Pressable class="room-key" onPress={onPress} ariaLabel={label} ariaPressed={pressed} tone={tone}>
      <Icon name={icon} size="1.15rem" weight={1.9} />
      <span>{label}</span>
    </Pressable>
  );
}

/* ── The question ─────────────────────────────────────────────────────── */

/**
 * Watch or Listen.
 *
 * Each door has a second, smaller key when there is something to carry on
 * with: the film that was being watched, the album that was paused. That is
 * what somebody sitting down most often wants, and it is one press from the
 * first screen they see rather than three.
 *
 * And that thing is what the door is a picture of: the film's own backdrop,
 * the album's cover. A door with nothing to carry on with has a drawing of
 * what is behind it instead, so that neither is ever an empty card.
 */
function Choose({ onGo, plexOn }: { onGo: (ask: 'watch' | 'listen') => void; plexOn: boolean }) {
  const target = roomTarget.value;
  const speaker = roomSpeaker.value;
  const tv = roomTv.value;
  const carryOn = useCarryOn(plexOn && target !== null);
  const [starting, setStarting] = useState(false);

  const resume = (item: PlexItem): void => {
    markActivity();
    if (starting || target === null) return;
    setStarting(true);
    // In Zuno, on a panel that hands its plays to it (state/zuno.ts). Always
    // `resume` there: to Zuno, false is "go back to the start once it is
    // playing", and carrying on is the opposite of that.
    const started: Promise<unknown> = zunoPlaysOn(target) && zunoTakes(item.kind)
      ? zuno({ kind: 'play', id: item.id, target, resume: true })
      : plex({ kind: 'play', id: item.id, target, resume: item.resume !== null, of: item.kind });
    started
      .then(() => onGo('watch'))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not start playback', 'error'))
      .finally(() => setStarting(false));
  };

  const paused = speaker?.media?.title ?? null;

  // What is on the television now, when the question is asked over it;
  // otherwise what there is to carry on with.
  const film = roomPlex.value?.playing?.item ?? carryOn;

  return (
    <div class="room-doors">
      {target !== null ? (
        <Door
          icon="tv"
          title="Watch"
          line={plexOn ? 'Movies, shows and apps, on the TV' : `Apps on ${tv?.name ?? 'the TV'}, with the remote`}
          // Widest first: the card is wide, and a poster cut to it is a chin.
          art={film ? (film.backdrop ?? film.still ?? film.art) : null}
          onPress={() => onGo('watch')}
        >
          {carryOn ? (
            <Pressable
              class="room-door-quick"
              onPress={() => resume(carryOn)}
              disabled={starting}
              ariaLabel={`Carry on with ${carryOn.title}`}
            >
              <Icon name="play" size="1.2rem" />
              <span class="room-door-quick-text">
                <span class="room-door-quick-label">{carryOn.resume !== null ? 'Carry on' : 'Up next'}</span>
                <span class="truncate">{carryOn.subtitle ? `${carryOn.title} · ${carryOn.subtitle}` : carryOn.title}</span>
              </span>
            </Pressable>
          ) : null}
        </Door>
      ) : null}

      {speaker ? (
        <Door
          icon="media"
          title="Listen"
          line={`Music, on ${speaker.name}`}
          art={paused ? (speaker.media?.art ?? null) : null}
          onPress={() => onGo('listen')}
        >
          {paused ? (
            <Pressable
              class="room-door-quick"
              onPress={() => {
                if (speaker.state !== 'playing') act.mediaSetPlaying(speaker.id, true);
                onGo('listen');
              }}
              ariaLabel={`Play ${paused}`}
            >
              <Icon name="play" size="1.2rem" />
              <span class="room-door-quick-text">
                <span class="room-door-quick-label">Carry on</span>
                <span class="truncate">{speaker.media?.artist ? `${paused} · ${speaker.media.artist}` : paused}</span>
              </span>
            </Pressable>
          ) : null}
        </Door>
      ) : null}
    </div>
  );
}

/**
 * One of the two. The card is not itself a key: the door and its carry-on
 * key sit in it as two keys, because a key inside a key is pressed twice.
 *
 * Behind both is the picture: `art` when there is some and it loads, and the
 * door's own glyph drawn large when there is not. A cover that fails is the
 * second case rather than a broken image, for the reason `Artwork` gives.
 */
function Door({ icon, title, line, art, onPress, children }: {
  icon: string;
  title: string;
  line: string;
  /** An already-proxied picture on this origin, or null. */
  art: string | null;
  onPress: () => void;
  children?: ComponentChildren;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [art]);
  const picture = art !== null && !failed ? art : null;

  return (
    <div class="room-door" data-art={picture ? '' : undefined}>
      {picture ? (
        <img
          class="room-door-art"
          key={picture}
          src={artUrl(picture)}
          alt=""
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <span class="room-door-blank" aria-hidden="true">
          <Icon name={icon} size="100%" weight={0.7} />
        </span>
      )}
      <Pressable class="room-door-main p-lg" onPress={onPress} ariaLabel={title}>
        <span class="room-door-icon"><Icon name={icon} size="2.5rem" weight={1.5} /></span>
        <span class="room-door-title">{title}</span>
        <span class="room-door-line">{line}</span>
      </Pressable>
      {children}
    </div>
  );
}

/**
 * The one thing to carry on with: the head of Continue Watching, asked of
 * the Plex server when the question is. Null until it answers, and null when
 * it has nothing; the door is whole without it.
 */
function useCarryOn(enabled: boolean): PlexItem | null {
  const [item, setItem] = useState<PlexItem | null>(null);
  const libraries = prefs.value.plexLibraries;
  const which = JSON.stringify(libraries);

  useEffect(() => {
    if (!enabled) {
      setItem(null);
      return;
    }
    let stale = false;
    plex({ kind: 'home', libraries })
      .then((result) => {
        if (!stale && result.kind === 'home') setItem(result.hero);
      })
      // No key is the right answer to a Plex that did not: the door still opens.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [enabled, which]);

  return item;
}

/* ── Watch ────────────────────────────────────────────────────────────── */

/**
 * The television: what is on it, or what could be, and the remote.
 *
 * The left side is whichever of these is true, first that is:
 *
 *  1. Plex is playing here. Its poster, its scrubber, its audio and
 *     subtitles (`PlexNow`): everything the Plex remote has. While it is
 *     Zuno that is playing, Zuno's remote instead (`ZunoNow`): the Plex
 *     server lists a Zuno session too, but the keys Plex would draw for it
 *     are not ones Zuno takes.
 *  2. Another app has something on. What the Apple TV says about it, and
 *     the three keys it can be sent.
 *  3. Otherwise the library, to choose from. Also whenever it is asked for
 *     over the first two (`library`).
 *
 * A panel with no Plex server has only the second, which is then simply the
 * Apple TV: its apps are on the remote.
 */
function Watch({ library, plexOn }: { library: boolean; plexOn: boolean }) {
  const tv = roomTv.value;
  const player = roomPlex.value;
  const playing = player?.playing ?? null;
  const zunoHere = tv ? zunoOnAppleTv(tv.id) : null;

  return (
    <div class="room-watch" data-remote={tv ? '' : undefined}>
      <div class="room-watch-main">
        {zunoHere?.playing && !library ? (
          <div class="room-pane room-now"><ZunoNow player={zunoHere} playing={zunoHere.playing} /></div>
        ) : player && playing && !library ? (
          <div class="room-pane room-now"><PlexNow player={player} playing={playing} /></div>
        ) : tv && (!plexOn || (appInFront(tv) && !library)) ? (
          <div class="room-pane room-now"><AppleTvMedia tv={tv} /></div>
        ) : plexOn ? (
          <div class="plex-stage"><PlexBrowser /></div>
        ) : (
          <Empty icon="tv" title="Nothing to watch on yet">
            Connect a Plex server or add an Apple TV in Settings, then choose it under Room mode.
          </Empty>
        )}
      </div>
      {tv ? <Remote tv={tv} /> : null}
    </div>
  );
}

/**
 * The remote, always out.
 *
 * The volume keys go to the speaker the television is heard through, when
 * the room knows which that is (`plexSound`): an Apple TV's own volume only
 * reaches a television doing its own sound.
 */
function Remote({ tv }: { tv: AppleTvState }) {
  const [pin, setPin] = useState('');
  const status = appleTvStatus(tv);
  const sound = roomTvSound.value;
  const level = sound?.volume ?? null;
  const step = Math.max(1, Math.round(mediaConfig.value.volumeStep * 100));
  const volume = sound && level !== null
    ? {
        down: () => {
          markActivity();
          act.setVolume(sound.id, level - step, true);
        },
        up: () => {
          markActivity();
          act.setVolume(sound.id, level + step, true);
        },
      }
    : undefined;

  return (
    <aside class="room-remote room-pane">
      <div class="room-remote-head">
        <strong class="truncate">{tv.name}</strong>
        <span class="room-remote-state truncate" data-live={status.live ? '' : undefined}>{status.text}</span>
        {level !== null ? <span class="room-remote-level tnum">Volume {sound?.muted ? 0 : level}</span> : null}
      </div>
      {!tv.paired || tv.pairing === 'pin' || tv.pairing === 'starting' || tv.pairing === 'error' ? (
        <Pairing tv={tv} pin={pin} setPin={setPin} />
      ) : null}
      <AppleTvPad tv={tv} volume={volume} />
      {tv.error && !tv.reachable ? <p class="apple-tv-error">{tv.error}</p> : null}
    </aside>
  );
}

/* ── Listen ───────────────────────────────────────────────────────────── */

/**
 * The room's speaker: what is on it, three ways to put something else on,
 * and which other rooms hear it too.
 *
 * No speaker to choose: this panel has one. But the music is not only ever
 * wanted in one room, and "play this in the kitchen as well" is asked from
 * wherever somebody is standing, so the other speakers can be joined to this
 * one from here. Not offered in a house with a single speaker.
 */
function Listen({ onSheet }: { onSheet: (sheet: ListenSheet) => void }) {
  const speaker = roomSpeaker.value;
  if (!speaker) return null;
  const queue = queues.value.find((q) => q.id === speaker.queueId);
  const open = (sheet: ListenSheet) => () => {
    markActivity();
    onSheet(sheet);
  };
  const grouped = speaker.members.length > 1;

  return (
    <div class="room-listen">
      <div class="room-pane room-listen-now scroll">
        <NowPlaying player={speaker} queue={queue} />
      </div>
      <div class="room-listen-keys">
        <Find icon="search" label="Find music" line="Search for anything" onPress={open('search')} />
        <Find icon="clock" label="Recently played" line="Pick up something familiar" onPress={open('library')} />
        {speaker.queueId ? (
          <Find
            icon="list"
            label="Up next"
            line={!queue || queue.count === 0 ? 'Nothing queued' : queue.count === 1 ? '1 track' : `${queue.count} tracks`}
            onPress={open('queue')}
            disabled={!queue || queue.count === 0}
          />
        ) : null}
        {speaker.canGroup ? (
          <Find
            icon="speaker"
            label={grouped ? 'Playing in' : 'Other rooms'}
            line={grouped ? describeGroup(speaker, speakers.value) : 'Play in more of the house'}
            onPress={open('rooms')}
          />
        ) : null}
      </div>
    </div>
  );
}

/** One way to put something else on the speaker. */
function Find({ icon, label, line, onPress, disabled }: {
  icon: string;
  label: string;
  line: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable class="room-find p-lg" onPress={onPress} disabled={disabled} ariaLabel={label}>
      <Icon name={icon} size="1.4rem" weight={1.8} />
      <span class="room-find-text"><strong>{label}</strong><span>{line}</span></span>
    </Pressable>
  );
}

/* ── The room itself ──────────────────────────────────────────────────── */

/** Every light and control in the room, as the tiles they are everywhere else. */
function Controls() {
  const items = roomControls.value;
  if (items.length === 0) {
    return (
      <Empty icon="rooms" title="Nothing in this room yet">
        Add this room's lights and controls under <code>rooms:</code> in <code>config/dashboard.yaml</code>.
      </Empty>
    );
  }
  return (
    <div class="room-controls scroll">
      <div class="tile-grid">
        {items.map((item) => <EntityTile key={item.id} item={item} />)}
      </div>
    </div>
  );
}

/**
 * The bar: the room, in one row of single presses.
 *
 * Left to right it is what is most often wanted: the lights (how many are
 * on, and the way to all of them), the scenes, the blinds, the heating, and
 * the key for leaving.
 */
function Bar({ name, controls, onControls }: {
  name: string;
  controls: boolean;
  onControls: (() => void) | null;
}) {
  const parts = roomParts.value;
  const lights = roomLights.value;
  const scenes = roomScenes.value;
  const summary = lights.total
    ? lights.on === 0 ? 'All off' : lights.on === lights.total ? 'All on' : `${lights.on} on`
    : `${parts.controls.length} in here`;

  return (
    <footer class="room-bar">
      {parts.controls.length && onControls ? (
        <Pressable
          class="room-bar-key room-bar-lights"
          onPress={onControls}
          ariaPressed={controls}
          ariaLabel={`${lights.total ? 'Lights' : 'Controls'}, ${summary}`}
        >
          <span class="room-bar-icon" data-on={lights.on > 0 ? '' : undefined}>
            <Icon name={lights.total ? 'bulb' : 'grid'} size="1.4rem" weight={1.7} />
          </span>
          <span class="room-bar-text">
            <strong>{lights.total ? 'Lights' : 'Controls'}</strong>
            <span>{summary}</span>
          </span>
        </Pressable>
      ) : null}

      <div class="room-bar-scenes">
        {scenes.map((scene) => (
          <Pressable
            key={scene.id}
            class="scene-chip"
            onPress={() => {
              markActivity();
              act.activate(scene.id);
            }}
            onLongPress={() => {
              openEntity.value = scene.id;
              markActivity();
            }}
            ariaLabel={scene.name}
          >
            <Icon name={scene.icon} size="1.1rem" weight={1.8} />
            <span class="truncate">{scene.name}</span>
          </Pressable>
        ))}
      </div>

      {parts.covers.length ? <Blinds ids={parts.covers} /> : null}
      {parts.climate ? <Heating id={parts.climate} /> : null}
      <EverythingOff name={name} />
    </footer>
  );
}

/** All of the room's blinds as one: up, down, and where they are. */
function Blinds({ ids }: { ids: string[] }) {
  const states = ids.map((id) => entity(id).value?.s ?? 'unavailable');
  const usable = states.some((state) => state !== 'unavailable');
  const closed = states.filter((state) => state === 'closed' || state === 'closing').length;
  const where = !usable ? 'Unavailable' : closed === ids.length ? 'Closed' : closed === 0 ? 'Open' : 'Partly open';
  const each = (move: (id: string) => void) => () => {
    markActivity();
    ids.forEach(move);
  };

  return (
    <div class="room-bar-group" role="group" aria-label="Blinds">
      <span class="room-bar-text">
        <strong>Blinds</strong>
        <span>{where}</span>
      </span>
      <Pressable class="room-bar-step" onPress={each(act.openCover)} disabled={!usable} ariaLabel="Open the blinds">
        <Icon name="chevronUp" size="1.3rem" weight={2.2} />
      </Pressable>
      <Pressable class="room-bar-step" onPress={each(act.closeCover)} disabled={!usable} ariaLabel="Close the blinds">
        <Icon name="chevronDown" size="1.3rem" weight={2.2} />
      </Pressable>
    </div>
  );
}

/**
 * The thermostat: what it is set to, and half a degree either way.
 *
 * The reading opens the thermostat's own sheet, for the mode and everything
 * else. One with no single target (off, or holding a range) has no half
 * degree to move, so the two keys are not drawn and the reading is the room
 * as it is.
 */
function Heating({ id }: { id: string }) {
  const state = entity(id).value;
  const target = state ? attrNumber(state, 'temperature') : undefined;
  const current = state ? attrNumber(state, 'current_temperature') : undefined;
  const usable = state !== null && state.s !== 'unavailable';
  const shown = target ?? current;
  const nudge = (by: number) => () => {
    markActivity();
    if (target !== undefined) act.setTargetTemperature(id, target + by, true);
  };

  return (
    <div class="room-bar-group" role="group" aria-label="Heating">
      <Pressable
        class="room-bar-reading"
        onPress={() => {
          openEntity.value = id;
          markActivity();
        }}
        disabled={!usable}
        ariaLabel="Heating"
      >
        <span class="room-bar-text">
          <strong class="tnum">{shown !== undefined ? `${formatDegrees(shown)}°` : '—'}</strong>
          <span>{target !== undefined && current !== undefined ? `Now ${formatDegrees(current)}°` : 'Heating'}</span>
        </span>
      </Pressable>
      {target !== undefined && usable ? (
        <>
          <Pressable class="room-bar-step" onPress={nudge(-0.5)} ariaLabel="Cooler">
            <Icon name="minus" size="1.3rem" weight={2.2} />
          </Pressable>
          <Pressable class="room-bar-step" onPress={nudge(0.5)} ariaLabel="Warmer">
            <Icon name="plus" size="1.3rem" weight={2.2} />
          </Pressable>
        </>
      ) : null}
    </div>
  );
}

/** A temperature to the half degree, without a trailing `.0`. */
function formatDegrees(value: number): string {
  const half = Math.round(value * 2) / 2;
  return Number.isInteger(half) ? String(half) : half.toFixed(1);
}

/** How long "Tap again" waits before it goes back to being a question. */
const CONFIRM_MS = 4000;

/**
 * The key for leaving the room.
 *
 * Two presses, because it is the one key on the bar that undoes several
 * things at once and it is at the edge of a panel people lean past. The
 * first press says what the second will do and waits four seconds; a press
 * that was a sleeve is forgotten.
 */
function EverythingOff({ name }: { name: string }) {
  const [armed, setArmed] = useState(false);
  const running = roomRunning.value;

  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  return (
    <Pressable
      class="room-bar-key room-bar-off"
      tone={armed ? 'danger' : undefined}
      disabled={!running && !armed}
      onPress={() => {
        markActivity();
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        roomEverythingOff();
        showToast(`${name} is off`);
      }}
      ariaLabel={armed ? 'Tap again to turn everything off' : 'Everything off'}
    >
      <Icon name="power" size="1.3rem" weight={2} />
      <span class="room-bar-text">
        <strong>{armed ? 'Tap again' : running ? 'Everything off' : 'All off'}</strong>
        {armed ? <span>to turn it all off</span> : null}
      </span>
    </Pressable>
  );
}
