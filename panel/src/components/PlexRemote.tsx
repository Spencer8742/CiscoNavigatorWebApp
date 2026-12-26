import { useEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Progress } from '~/components/Progress.tsx';
import { OptionRow, Sheet, SheetSection } from '~/components/Sheet.tsx';
import { plex, plexControl } from '~/net/socket.ts';
import { formatDuration } from '~/lib/format.ts';
import { iinaPlayers } from '~/state/controls.ts';
import {
  plexChapterAt,
  plexHome,
  plexLive,
  plexMarkerOf,
  plexPlayersById,
  plexPlayersHere,
  plexPositionOf,
  plexPreviewAt,
  plexSessionsHere,
  plexSleepLabel,
  plexStateLabel,
  plexTargetShown,
} from '~/state/plex.ts';
import { markActivity, showToast } from '~/state/ui.ts';
import {
  PLEX_SLEEP_MINUTES,
  PLEX_STEP_BACK,
  PLEX_STEP_FORWARD,
  type PlexChapter,
  type PlexControlOp,
  type PlexFoundSubtitle,
  type PlexPlayerState,
  type PlexPlaying,
  type PlexSession,
  type PlexStream,
} from '@shared/protocol.ts';

/**
 * The Plex remote: what a player has on, and everything it can be asked to do
 * about it.
 *
 * One component, drawn in three places — on an Apple TV's card while Plex is
 * in front, in a sheet over the Plex page, and nowhere else — so the keys are
 * the same keys wherever they are met.
 *
 * Which keys exist is the player's to say (`playing.can`). A Plex app that
 * answers remote control gets all of them; an Apple TV whose Plex does not
 * still gets play, pause and the two steps through the Apple TV itself, and
 * nothing is drawn that would do nothing when pressed.
 */

/** A place a film could be carried on. */
interface Destination {
  id: string;
  name: string;
  appleTv: boolean;
}

/** How many other Apple TVs get a "Move to" key of their own before the rest go behind one. */
const DIRECT_MOVES = 2;

/** `find` is the second page of `subtitles`: what the server could fetch for a file that lacks one. */
type Picker = 'audio' | 'subtitles' | 'find' | 'chapters' | 'sleep' | 'move';

export function PlexNow({ player, playing, inline = false }: {
  player: PlexPlayerState;
  playing: PlexPlaying;
  /**
   * Open a choice in place rather than in a sheet of its own. For when this
   * is already inside one: a sheet opened from a sheet is laid out against
   * the sheet under it, not the screen.
   */
  inline?: boolean;
}) {
  const [picker, setPicker] = useState<Picker | null>(null);
  const toggle = (which: Picker): void => {
    markActivity();
    setPicker((open) => (open === which ? null : which));
  };
  const [moving, setMoving] = useState<string | null>(null);
  const can = (what: PlexPlaying['can'][number]): boolean => playing.can.includes(what);

  const send = (op: PlexControlOp, value?: number | string): void => {
    markActivity();
    plexControl(player.id, op, value);
  };

  const places = destinationsFrom(player.id);
  const direct = places.filter((place) => place.appleTv).slice(0, DIRECT_MOVES);
  const more = places.length > direct.length;

  const move = (to: Destination): void => {
    if (moving) return;
    markActivity();
    setPicker(null);
    setMoving(to.id);
    plex({ kind: 'move', from: player.id, to: to.id })
      .then(() => showToast(`Now playing on ${to.name}`))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not move it', 'error'))
      .finally(() => setMoving(null));
  };

  const chosen = (streams: PlexStream[]): string | undefined => streams.find((stream) => stream.selected)?.label;
  const running = playing.state === 'playing';
  const togglable = can('play') || can('pause');

  // A choice opened in place opens under two rows of keys, which in a sheet
  // on a short screen is under the fold: bring it up to where it can be seen.
  const opened = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (picker && inline) opened.current?.scrollIntoView({ block: 'nearest' });
  }, [picker, inline]);

  // A timer counting down is a label that changes by the minute.
  useSlowTick(player.sleep?.kind === 'time');
  const episode = playing.item.kind === 'episode';
  const setSleep = (after: number | 'end' | null): void => {
    markActivity();
    setPicker(null);
    plex({ kind: 'sleep', target: player.id, after })
      .then(() => showToast(
        after === null ? 'Sleep timer off'
          : after === 'end' ? `${player.name} stops at the end of this episode`
          : `${player.name} stops in ${after} minutes`,
      ))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not set the timer', 'error'));
  };

  const chapters = can('seek') ? playing.chapters : [];
  // Only where the bar can be dragged: what is under a finger that cannot
  // move the film is not worth a picture.
  const peek =
    can('seek') && (playing.previews || chapters.length)
      ? (seconds: number) => {
          const frame = plexPreviewAt(playing, seconds);
          return { src: frame ? artUrl(frame) : null, label: plexChapterAt(playing, seconds)?.title ?? null };
        }
      : undefined;

  // How many keys the last row holds, counted here because the row is laid
  // out by that number: see `pickColumns`.
  const picks =
    (can('subtitles') ? 1 : 0) +
    (can('audio') && playing.audio.length > 1 ? 1 : 0) +
    (chapters.length ? 1 : 0) +
    (can('stop') ? 1 : 0) +
    direct.length +
    (more ? 1 : 0);

  const streams = picker === 'audio' ? playing.audio : playing.subtitles;
  const choice =
    picker === 'find' ? (
      <FindSubtitles player={player} onDone={() => setPicker(null)} />
    ) : picker === 'chapters' ? (
      <ChapterList
        playing={playing}
        onPick={(chapter) => {
          send('seek', chapter.from);
          setPicker(null);
        }}
      />
    ) : picker === 'sleep' ? (
      <>
        <OptionRow
          ariaLabel="Sleep timer"
          options={[
            { value: 'off', label: 'Off' },
            ...(episode && playing.duration !== null ? [{ value: 'end', label: 'End of episode' }] : []),
            ...PLEX_SLEEP_MINUTES.map((minutes) => ({ value: String(minutes), label: `${minutes} min` })),
          ]}
          value={player.sleep === null ? 'off' : player.sleep.kind === 'end' ? 'end' : undefined}
          onSelect={(value) => setSleep(value === 'off' ? null : value === 'end' ? 'end' : Number(value))}
        />
        <p class="sheet-hint">
          {player.sleep?.kind === 'time'
            ? `${player.name} stops in ${plexSleepLabel(player.sleep).toLowerCase()}. `
            : ''}
          Playback stops and keeps its place. The timer is the backend's, so it goes off whether or
          not this panel is still on.
        </p>
      </>
    ) : picker === 'move' ? (
      <>
        {places.map((place) => (
          <Pressable key={place.id} class="play-option" onPress={() => move(place)} ariaLabel={`Move to ${place.name}`}>
            <Icon name={place.appleTv ? 'tv' : 'desktop'} size="1.3rem" />
            <span class="truncate">{place.name}</span>
          </Pressable>
        ))}
        <p class="sheet-hint">It starts there where it has got to here, and then stops here.</p>
      </>
    ) : picker ? (
      <>
        {streams.length ? (
          <OptionRow
            ariaLabel={PICKER_TITLE[picker]}
            options={streams.map((stream) => ({ value: stream.id, label: stream.label }))}
            value={streams.find((stream) => stream.selected)?.id}
            onSelect={(value) => {
              send(picker, value);
              setPicker(null);
            }}
          />
        ) : null}
        {picker === 'subtitles' ? (
          <Pressable
            class="play-option plex-find"
            onPress={() => {
              markActivity();
              setPicker('find');
            }}
            ariaLabel="Find subtitles"
          >
            <Icon name="search" size="1.3rem" />
            <span class="plex-target">
              <span class="truncate">{streams.length ? 'Find more subtitles…' : 'Find subtitles…'}</span>
              <small>{streams.length ? 'Ones this file does not have' : 'This file has none of its own'}</small>
            </span>
          </Pressable>
        ) : null}
      </>
    ) : null;

  return (
    <div class="plex-now">
      <div class="plex-now-art">
        <Artwork src={playing.item.art} icon="tv" iconSize="2.5rem" />
      </div>

      <div class="plex-now-head">
        <span class="apple-tv-app">
          Plex{playing.state === 'buffering' ? ' · Buffering' : ''}
          {playing.delivery ? ` · ${playing.delivery}` : ''}
        </span>
        <strong class="plex-now-title">{playing.item.title}</strong>
        {playing.item.subtitle ? <span class="plex-now-sub truncate">{playing.item.subtitle}</span> : null}
      </div>

      {/* Its own block rather than more of the head: beside an open swipe pad
          the poster shrinks to a thumbnail next to the title, and the keys
          take the full width under both. */}
      <div class="plex-now-controls">
        <Progress
          elapsed={playing.position}
          elapsedAt={playing.positionAt}
          duration={playing.duration}
          running={running}
          onSeek={can('seek') ? (seconds) => send('seek', seconds) : undefined}
          peek={peek}
        />

        <SkipRow playing={playing} onSkip={() => send('skip')} onNext={() => send('up_next')} />

        <div class="apple-tv-transport plex-now-transport">
          {can('previous') ? <Key icon="prev" label="Previous" onPress={() => send('previous')} /> : null}
          {can('back') ? (
            <Key icon="rewind" label={`Back ${PLEX_STEP_BACK} seconds`} onPress={() => send('back')} />
          ) : null}
          {togglable ? (
            <Key
              icon={running ? 'pause' : 'play'}
              label={running ? 'Pause' : 'Play'}
              primary
              onPress={() => send('play_pause')}
            />
          ) : null}
          {can('forward') ? (
            <Key icon="forward" label={`Forward ${PLEX_STEP_FORWARD} seconds`} onPress={() => send('forward')} />
          ) : null}
          {can('next') ? <Key icon="next" label="Next" onPress={() => send('next')} /> : null}
          {can('stop') ? <Key icon="stop" label="Stop" onPress={() => send('stop')} /> : null}
        </div>

        <div class="iina-pickers" style={{ '--n': pickColumns(picks) }}>
          {can('subtitles') ? (
            <Pressable
              class={picker === 'subtitles' || picker === 'find' ? 'iina-pick is-open' : 'iina-pick'}
              onPress={() => toggle('subtitles')}
              ariaLabel="Subtitles"
            >
              <span class="iina-pick-label">Subtitles</span>
              <span class="truncate">{chosen(playing.subtitles) ?? 'None'}</span>
            </Pressable>
          ) : null}
          {can('audio') && playing.audio.length > 1 ? (
            <Pressable class="iina-pick" onPress={() => toggle('audio')} ariaLabel="Audio track">
              <span class="iina-pick-label">Audio</span>
              <span class="truncate">{chosen(playing.audio) ?? 'Default'}</span>
            </Pressable>
          ) : null}
          {chapters.length ? (
            <Pressable
              class={picker === 'chapters' ? 'iina-pick is-open' : 'iina-pick'}
              onPress={() => toggle('chapters')}
              ariaLabel="Chapters"
            >
              <span class="iina-pick-label">Chapter</span>
              <span class="truncate">{plexChapterAt(playing, plexPositionOf(playing))?.title ?? 'Choose…'}</span>
            </Pressable>
          ) : null}
          {can('stop') ? (
            <Pressable
              class={picker === 'sleep' ? 'iina-pick is-open' : player.sleep ? 'iina-pick is-set' : 'iina-pick'}
              onPress={() => toggle('sleep')}
              ariaLabel="Sleep timer"
            >
              <span class="iina-pick-label">Sleep</span>
              <span class="truncate">{player.sleep ? plexSleepLabel(player.sleep) : 'Off'}</span>
            </Pressable>
          ) : null}
          {direct.map((place) => (
            <Pressable
              key={place.id}
              class="iina-pick plex-move"
              onPress={() => move(place)}
              disabled={moving !== null}
              ariaLabel={`Move to ${place.name}`}
            >
              <span class="iina-pick-label">{moving === place.id ? 'Moving to' : 'Move to'}</span>
              <span class="plex-move-name">
                {moving === place.id ? <span class="spinner plex-spinner" /> : null}
                <span class="truncate">{place.name}</span>
              </span>
            </Pressable>
          ))}
          {more ? (
            <Pressable
              class="iina-pick plex-move"
              onPress={() => toggle('move')}
              disabled={moving !== null}
              ariaLabel="Move somewhere else"
            >
              <span class="iina-pick-label">{moving && !direct.some((d) => d.id === moving) ? 'Moving' : 'Move to'}</span>
              <span class="plex-move-name">
                {moving && !direct.some((d) => d.id === moving) ? <span class="spinner plex-spinner" /> : null}
                <span>{direct.length ? 'Elsewhere…' : 'Choose…'}</span>
              </span>
            </Pressable>
          ) : null}
        </div>
      </div>

      {picker && inline ? (
        <div class="plex-now-choice" ref={opened}>
          <div class="sheet-section-label">{PICKER_TITLE[picker]}</div>
          {choice}
        </div>
      ) : picker ? (
        <Sheet title={PICKER_TITLE[picker]} subtitle={playing.item.title} onClose={() => setPicker(null)}>
          <SheetSection>{choice}</SheetSection>
        </Sheet>
      ) : null}
    </div>
  );
}

/**
 * Skip Intro, Skip Credits and the next episode.
 *
 * Its own component because it is the one part of the remote that has to
 * look at the clock: whether a marker is on screen depends on a position the
 * panel is working out, so this ticks once a second — and only while there
 * is a marker to wait for and the picture is moving.
 */
function SkipRow({ playing, onSkip, onNext }: { playing: PlexPlaying; onSkip: () => void; onNext: () => void }) {
  const [, setTick] = useState(0);
  const waiting = playing.state === 'playing' && playing.markers.length > 0;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const marker = playing.can.includes('seek') ? plexMarkerOf(playing) : null;
  if (!marker && !playing.next) return null;

  return (
    <div class="iina-skip-row">
      {marker ? (
        <Pressable class="iina-skip" onPress={onSkip}>
          {marker.kind === 'intro' ? 'Skip Intro' : 'Skip Credits'}
          <Icon name="forward" size="1.1rem" />
        </Pressable>
      ) : null}
      {playing.next ? (
        <Pressable class="iina-next" onPress={onNext} ariaLabel={`Play next: ${playing.next.title}`}>
          <Artwork src={playing.next.art} icon="tv" />
          <span class="iina-next-text">
            <span class="iina-next-label">Up next</span>
            <span class="truncate">{playing.next.title}</span>
          </span>
          <Icon name="play" size="1.2rem" />
        </Pressable>
      ) : null}
    </div>
  );
}

/**
 * How many columns a row of keys is laid out in, so that it comes out as
 * whole rows: up to four keys are one row, five or six are two rows of
 * three, seven or eight two rows of four. A short last row stretches to the
 * same edges, so the block is a rectangle whatever the film offers.
 */
function pickColumns(count: number): number {
  if (count <= 4) return Math.max(1, count);
  return Math.ceil(count / Math.ceil(count / 4));
}

const PICKER_TITLE: Record<Picker, string> = {
  audio: 'Audio',
  subtitles: 'Subtitles',
  find: 'Find subtitles',
  chapters: 'Chapters',
  sleep: 'Sleep timer',
  move: 'Move to',
};

/**
 * A film's chapters, to jump to.
 *
 * The one that is playing is marked and brought into view when the list
 * opens: forty chapters starting from the first is a list to scroll through
 * before it is any use, and "the next one" is what is usually wanted.
 */
function ChapterList({ playing, onPick }: { playing: PlexPlaying; onPick: (chapter: PlexChapter) => void }) {
  const current = plexChapterAt(playing, plexPositionOf(playing));
  const here = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    here.current?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <div class="plex-chapters" role="group" aria-label="Chapters">
      {playing.chapters.map((chapter) => {
        const now = chapter === current;
        return (
          <div key={chapter.from} ref={now ? here : undefined}>
            <Pressable
              class={now ? 'plex-chapter is-current' : 'plex-chapter'}
              onPress={() => onPick(chapter)}
              ariaLabel={`${chapter.title}, at ${formatDuration(Math.round(chapter.from))}`}
            >
              <Artwork src={chapter.art} icon="tv" class="plex-chapter-still" />
              <span class="plex-target">
                <span class="truncate">{chapter.title}</span>
                <small class="tnum">
                  {formatDuration(Math.round(chapter.from))}
                  {now ? ' · Playing' : ''}
                </small>
              </span>
            </Pressable>
          </div>
        );
      })}
    </div>
  );
}

/** The language a search for subtitles is made in: this panel's own. */
function panelLanguage(): string {
  const primary = (typeof navigator !== 'undefined' ? navigator.language : '').split('-')[0]?.toLowerCase() ?? '';
  return /^[a-z]{2,3}$/.test(primary) ? primary : 'en';
}

type Search =
  | { phase: 'searching' }
  | { phase: 'found'; found: PlexFoundSubtitle[] }
  | { phase: 'failed'; message: string };

/**
 * Subtitles the server can fetch for what is playing, and a tap to fetch one.
 *
 * Both halves are slow in the way the rest of the remote is not — the search
 * goes out to a subtitle provider, and a fetch waits for the file to arrive
 * and for the player to take it — so both say that they are working, and
 * neither can be pressed twice.
 */
function FindSubtitles({ player, onDone }: { player: PlexPlayerState; onDone: () => void }) {
  const [search, setSearch] = useState<Search>({ phase: 'searching' });
  const [attempt, setAttempt] = useState(0);
  const [fetching, setFetching] = useState<string | null>(null);
  const item = player.playing?.item.id ?? null;

  useEffect(() => {
    let live = true;
    setSearch({ phase: 'searching' });
    plex({ kind: 'subtitles', target: player.id, language: panelLanguage() })
      .then((result) => {
        if (live && result.kind === 'subtitles') setSearch({ phase: 'found', found: result.found });
      })
      .catch((err: unknown) => {
        if (live) setSearch({ phase: 'failed', message: err instanceof Error ? err.message : 'Plex did not answer' });
      });
    return () => {
      live = false;
    };
  }, [player.id, item, attempt]);

  const fetch = (found: PlexFoundSubtitle): void => {
    if (fetching) return;
    markActivity();
    setFetching(found.key);
    plex({ kind: 'subtitle', target: player.id, key: found.key })
      .then((result) => {
        if (result.kind === 'subtitle') {
          showToast(result.restarted ? 'Subtitles on — it started again to show them' : `Subtitles on: ${result.label}`);
        }
        onDone();
      })
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not fetch that subtitle', 'error'))
      .finally(() => setFetching(null));
  };

  if (search.phase === 'searching') {
    return (
      <p class="plex-finding" role="status">
        <span class="spinner plex-spinner" />
        Asking Plex what it can find…
      </p>
    );
  }
  if (search.phase === 'failed') {
    return (
      <>
        <p class="apple-tv-error">{search.message}</p>
        <Pressable class="play-option" onPress={() => setAttempt((n) => n + 1)} ariaLabel="Search again">
          <Icon name="refresh" size="1.3rem" />
          <span>Search again</span>
        </Pressable>
      </>
    );
  }
  if (search.found.length === 0) {
    return <p class="sheet-hint">Plex found no subtitles for this. Its subtitle search is set up under Settings › Agents on the server.</p>;
  }
  return (
    <>
      <div class="plex-chapters is-names" role="group" aria-label="Subtitles found">
        {search.found.map((found) => {
          const notes = [found.language, found.provider, found.hearingImpaired ? 'SDH' : null, found.forced ? 'Forced' : null];
          return (
            <Pressable
              key={found.key}
              class="play-option plex-found"
              onPress={() => fetch(found)}
              disabled={fetching !== null}
              ariaLabel={`Fetch ${found.title}`}
            >
              {fetching === found.key ? <span class="spinner plex-spinner" /> : <Icon name="plus" size="1.3rem" />}
              <span class="plex-target">
                <span class="truncate">{found.title}</span>
                <small>{fetching === found.key ? 'Fetching…' : notes.filter(Boolean).join(' · ')}</small>
              </span>
            </Pressable>
          );
        })}
      </div>
      <p class="sheet-hint">Plex fetches the one you pick, keeps it with this file, and it is switched on here.</p>
    </>
  );
}

function Key({ icon, label, onPress, primary = false }: {
  icon: string;
  label: string;
  onPress: () => void;
  primary?: boolean;
}) {
  return (
    <Pressable class={primary ? 'apple-tv-key is-primary' : 'apple-tv-key'} onPress={onPress} ariaLabel={label}>
      <Icon name={icon} size="1.35rem" />
    </Pressable>
  );
}

/**
 * Everywhere else this could be carried on: the other Apple TVs first, then
 * anything else — of the places this panel has. A panel given one room has
 * nowhere to move things to, and offers nowhere.
 */
function destinationsFrom(id: string): Destination[] {
  const players = plexPlayersHere.value.filter((player) => player.id !== id);
  return [
    ...players
      .filter((player) => player.appleTv !== null)
      .map((player) => ({ id: player.id, name: player.name, appleTv: true })),
    ...iinaPlayers.value
      .filter((mac) => plexTargetShown(`mac:${mac.id}`))
      .map((mac) => ({ id: `mac:${mac.id}`, name: mac.name, appleTv: false })),
    ...players
      .filter((player) => player.appleTv === null && player.ready)
      .map((player) => ({ id: player.id, name: player.name, appleTv: false })),
  ];
}

/* ── Over the Plex page ─────────────────────────────────────────────────── */

/**
 * The remote for one player, as a sheet.
 *
 * Reads the player by id on every render rather than being handed it, so the
 * sheet follows what it is showing — and closes itself when that stops,
 * since a remote for nothing is only something to dismiss.
 */
export function PlexRemoteSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const player = plexPlayersById.value.get(id) ?? null;
  const playing = player?.playing ?? null;

  useEffect(() => {
    if (!playing) onClose();
  }, [playing === null]);

  if (!player || !playing) return null;
  return (
    <Sheet title={player.name} subtitle={`${plexStateLabel(playing.state)} in Plex`} onClose={onClose}>
      <PlexNow player={player} playing={playing} inline />
    </Sheet>
  );
}

/**
 * Every room at a glance, along the foot of the Plex page.
 *
 * Only there while something is playing somewhere: a row of rooms all doing
 * nothing is a row of posters the library does not get. While it is there it
 * lists every room this panel has, so "the office is free" is as readable as
 * "the living room is on episode four" — and a panel given one room has a
 * row of one.
 */
export function PlexRooms() {
  const [open, setOpen] = useState<string | null>(null);
  const players = plexPlayersHere.value;
  if (!players.some((player) => player.playing)) return null;
  const home = plexHome.value;

  return (
    <>
      <div class="plex-rooms" role="group" aria-label="Plex players">
        {players.map((player) => (
          <RoomCell
            key={player.id}
            player={player}
            here={players.length > 1 && player.id === home}
            onOpen={() => {
              markActivity();
              setOpen(player.id);
            }}
          />
        ))}
      </div>
      {open ? <PlexRemoteSheet id={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

function RoomCell({ player, here, onOpen }: { player: PlexPlayerState; here: boolean; onOpen: () => void }) {
  const playing = player.playing;
  useSlowTick(playing?.state === 'playing');

  if (!playing) {
    return (
      <div class="plex-room is-idle">
        <span class="plex-room-icon"><Icon name={player.appleTv ? 'tv' : 'desktop'} size="1.2rem" /></span>
        <span class="plex-room-text">
          <span class="plex-room-name truncate">{player.name}{here ? ' · this room' : ''}</span>
          <span class="plex-room-what truncate">{player.ready ? 'Plex is open' : 'Nothing playing'}</span>
        </span>
      </div>
    );
  }

  const fraction =
    playing.duration && playing.duration > 0 ? Math.min(1, plexPositionOf(playing) / playing.duration) : 0;
  const running = playing.state === 'playing';
  const can = (what: PlexPlaying['can'][number]): boolean => playing.can.includes(what);
  const send = (op: PlexControlOp): void => {
    markActivity();
    plexControl(player.id, op);
  };

  return (
    <div class="plex-room is-playing">
      <Pressable as="div" class="plex-room-main" onPress={onOpen} ariaLabel={`${player.name}: ${playing.item.title}. Open remote`}>
        <Artwork src={playing.item.art} icon="tv" />
        <span class="plex-room-text">
          <span class="plex-room-name truncate">
            {player.name}{here ? ' · this room' : ''}
            {player.sleep ? ` · sleep ${plexSleepLabel(player.sleep).toLowerCase()}` : ''}
          </span>
          <span class="plex-room-what truncate">
            {playing.item.title}
            {playing.item.subtitle ? ` · ${playing.item.subtitle}` : ''}
          </span>
        </span>
      </Pressable>
      {can('play') || can('pause') ? (
        <Pressable
          class="plex-room-key p-sm"
          onPress={() => send('play_pause')}
          ariaLabel={running ? `Pause ${player.name}` : `Play ${player.name}`}
        >
          <Icon name={running ? 'pause' : 'play'} size="1.2rem" />
        </Pressable>
      ) : null}
      {can('stop') ? (
        <Pressable class="plex-room-key p-sm" onPress={() => send('stop')} ariaLabel={`Stop ${player.name}`}>
          <Icon name="stop" size="1.2rem" />
        </Pressable>
      ) : null}
      <span class="plex-progress"><span style={{ transform: `scaleX(${fraction})` }} /></span>
    </div>
  );
}

/**
 * Draw again every ten seconds while `running`.
 *
 * For a bar a few pixels tall that nobody is timing anything by: a tick a
 * second per room, on a page whose job is browsing, would be the panel
 * working to move something by less than it can show.
 */
function useSlowTick(running: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(timer);
  }, [running]);
}

/* ── Who is watching ────────────────────────────────────────────────────── */

/**
 * Everything being watched from this server, by anyone, anywhere — or, on a
 * panel that was given some of the house, on the devices it was given.
 *
 * The line under each says how it is getting there — played as it is, or
 * converted on the way — which is the answer to "why is the server's fan on"
 * and "why is it buffering in the bedroom" alike.
 */
export function PlexActivity() {
  const sessions = plexSessionsHere.value;
  // Only some of it is this panel's to show: say so, rather than claim the
  // server is idle while the office is half-way through a film.
  const contained = sessions.length < plexLive.value.sessions.length;
  return (
    <div class="plex-section">
      <div class="group-section">{contained ? 'Playing here' : 'Server activity'}</div>
      {sessions.length ? (
        <div class="plex-libraries">
          {sessions.map((session) => <SessionRow key={session.id} session={session} />)}
        </div>
      ) : (
        <p class="browse-note">
          {contained
            ? 'Nothing is being watched on this panel\'s devices right now.'
            : 'Nothing is being watched from this server right now.'}
        </p>
      )}
    </div>
  );
}

function SessionRow({ session }: { session: PlexSession }) {
  const who = [session.user, session.device].filter(Boolean).join(' on ');
  const how = [
    plexStateLabel(session.state),
    session.delivery,
    session.local ? null : 'Away from home',
  ].filter(Boolean).join(' · ');
  return (
    <div class="browse-row plex-session">
      <div class="browse-main">
        <Artwork src={session.art} icon="tv" />
        <div class="browse-meta">
          <div class="browse-name truncate">
            {session.title}
            {session.subtitle ? <span class="plex-session-sub"> · {session.subtitle}</span> : null}
          </div>
          <div class="browse-sub truncate">{who}{who && how ? ' — ' : ''}{how}</div>
        </div>
      </div>
    </div>
  );
}
