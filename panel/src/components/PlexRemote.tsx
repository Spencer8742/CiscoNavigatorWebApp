import { useEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Progress } from '~/components/Progress.tsx';
import { OptionRow, Sheet, SheetSection } from '~/components/Sheet.tsx';
import { Slider } from '~/components/Slider.tsx';
import { timeOpts } from '~/config/index.ts';
import { appleTvCommand, plex, plexControl } from '~/net/socket.ts';
import { formatClock, formatDuration } from '~/lib/format.ts';
import * as act from '~/state/actions.ts';
import { now } from '~/state/clock.ts';
import {
  PLEX_REMOTE_WAIT_MS,
  plexChapterAt,
  plexEndsAt,
  plexHome,
  plexLeftLabel,
  plexLeftOf,
  plexLive,
  plexMarkerOf,
  plexPlayersById,
  plexPlayersHere,
  plexPositionOf,
  plexPreviewAt,
  plexRemote,
  plexSessionsHere,
  plexSleepLabel,
  plexStateLabel,
  plexTargetName,
} from '~/state/plex.ts';
import { speakers } from '~/state/selectors.ts';
import { markActivity, prefs, showToast } from '~/state/ui.ts';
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
          {/* How it is getting here is the server's business: for the panel
              of whoever runs it, and left off one that is only for watching. */}
          {playing.delivery && prefs.value.plexServerDetails ? ` · ${playing.delivery}` : ''}
        </span>
        <strong class="plex-now-title">{playing.item.title}</strong>
        <span class="plex-now-line">
          {playing.item.subtitle ? <span class="plex-now-sub truncate">{playing.item.subtitle}</span> : null}
          <PlexEnds playing={playing} />
        </span>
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

        <PlexVolume player={player} playing={playing} keys={inline} />

        <div class="remote-pickers" style={{ '--n': pickColumns(picks) }}>
          {can('subtitles') ? (
            <Pressable
              class={picker === 'subtitles' || picker === 'find' ? 'remote-pick is-open' : 'remote-pick'}
              onPress={() => toggle('subtitles')}
              ariaLabel="Subtitles"
            >
              <span class="remote-pick-label">Subtitles</span>
              <span class="truncate">{chosen(playing.subtitles) ?? 'None'}</span>
            </Pressable>
          ) : null}
          {can('audio') && playing.audio.length > 1 ? (
            <Pressable class="remote-pick" onPress={() => toggle('audio')} ariaLabel="Audio track">
              <span class="remote-pick-label">Audio</span>
              <span class="truncate">{chosen(playing.audio) ?? 'Default'}</span>
            </Pressable>
          ) : null}
          {chapters.length ? (
            <Pressable
              class={picker === 'chapters' ? 'remote-pick is-open' : 'remote-pick'}
              onPress={() => toggle('chapters')}
              ariaLabel="Chapters"
            >
              <span class="remote-pick-label">Chapter</span>
              <span class="truncate">{plexChapterAt(playing, plexPositionOf(playing))?.title ?? 'Choose…'}</span>
            </Pressable>
          ) : null}
          {can('stop') ? (
            <Pressable
              class={picker === 'sleep' ? 'remote-pick is-open' : player.sleep ? 'remote-pick is-set' : 'remote-pick'}
              onPress={() => toggle('sleep')}
              ariaLabel="Sleep timer"
            >
              <span class="remote-pick-label">Sleep</span>
              <span class="truncate">{player.sleep ? plexSleepLabel(player.sleep) : 'Off'}</span>
            </Pressable>
          ) : null}
          {direct.map((place) => (
            <Pressable
              key={place.id}
              class="remote-pick plex-move"
              onPress={() => move(place)}
              disabled={moving !== null}
              ariaLabel={`Move to ${place.name}`}
            >
              <span class="remote-pick-label">{moving === place.id ? 'Moving to' : 'Move to'}</span>
              <span class="plex-move-name">
                {moving === place.id ? <span class="spinner plex-spinner" /> : null}
                <span class="truncate">{place.name}</span>
              </span>
            </Pressable>
          ))}
          {more ? (
            <Pressable
              class="remote-pick plex-move"
              onPress={() => toggle('move')}
              disabled={moving !== null}
              ariaLabel="Move somewhere else"
            >
              <span class="remote-pick-label">{moving && !direct.some((d) => d.id === moving) ? 'Moving' : 'Move to'}</span>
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
 *
 * `due` marks the next episode as the key to press now. Plex's own remote
 * never sets it; Zuno's does while Zuno says the credits are running
 * (components/ZunoNow.tsx).
 */
export function SkipRow({ playing, onSkip, onNext, due = false }: {
  playing: PlexPlaying;
  onSkip: () => void;
  onNext: () => void;
  due?: boolean;
}) {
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
    <div class="remote-skip-row">
      {marker ? (
        <Pressable class="remote-skip" onPress={onSkip}>
          {marker.kind === 'intro' ? 'Skip Intro' : 'Skip Credits'}
          <Icon name="forward" size="1.1rem" />
        </Pressable>
      ) : null}
      {playing.next ? (
        <Pressable
          class={due ? 'remote-next is-due' : 'remote-next'}
          onPress={onNext}
          ariaLabel={`Play next: ${playing.next.title}`}
        >
          <Artwork src={playing.next.art} icon="tv" />
          <span class="remote-next-text">
            <span class="remote-next-label">Up next</span>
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
export function pickColumns(count: number): number {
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
export function ChapterList({ playing, onPick }: { playing: PlexPlaying; onPick: (chapter: PlexChapter) => void }) {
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

export function Key({ icon, label, onPress, primary = false }: {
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
  /*
   * Whether it has been seen playing since this was opened. Pressing Play
   * opens the remote the moment the player takes the command, which is a
   * second or two before it says what it is doing — so "nothing playing"
   * means two different things: not yet, and not any more.
   */
  const [started, setStarted] = useState(playing !== null);

  useEffect(() => {
    if (playing) {
      setStarted(true);
      return;
    }
    // It was playing and has stopped: a remote for nothing is only
    // something to dismiss.
    if (started) {
      onClose();
      return;
    }
    // Still to start. Given long enough, it is not going to.
    const timer = setTimeout(onClose, PLEX_REMOTE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [playing === null, started]);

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

/**
 * How much is left and when that is: "22 min left · Ends at 9:42 PM".
 *
 * The question on the sofa is rarely how far in it is — it is whether there
 * is time for another one. Redrawn by the minute, on the clock the rest of
 * the panel already keeps; a time that ends "at 9:42" is not wrong for the
 * fifty seconds until it says 9:43's worth less is left.
 */
export function PlexEnds({ playing, class: cls = 'plex-now-ends' }: { playing: PlexPlaying; class?: string }) {
  // Read for the redraw it brings, not for its value: the sum below is made
  // from the position as of this instant.
  void now.value;
  const at = Date.now();
  const left = plexLeftOf(playing, at);
  if (left === null) return null;
  const ends = plexEndsAt(playing, at);
  return (
    <span class={`${cls} tnum`}>
      {plexLeftLabel(left)}
      {ends !== null ? ` · Ends at ${formatClock(new Date(ends), timeOpts.value)}` : ''}
    </span>
  );
}

/** How often a volume being dragged is sent to a Plex player. */
const VOLUME_EVERY_MS = 200;
/** What an unmute goes back to when nothing was heard before the mute. */
const VOLUME_UNMUTED = 30;

/**
 * Volume, on the remote, for whatever makes the sound in the room.
 *
 * Three things can, and the row is whichever applies:
 *
 *  - The speaker chosen for this panel in Settings (`plexSound`): a
 *    television playing through a Sonos soundbar is turned up and down at the
 *    soundbar. A slider with the level on it, and a mute key.
 *  - A Plex player that reports a volume of its own and takes a new one —
 *    Plex HTPC on a computer. The same slider and mute key.
 *  - An Apple TV, whose sound is the television's: its two volume keys, the
 *    ones on its own remote. It has no mute and reports no level, so neither
 *    is drawn.
 *
 * Anything else has no row: nothing here is a key that does nothing.
 *
 * `keys` is whether an Apple TV's two keys are drawn here. They are in the
 * sheet over the Plex page, and not on the Apple TV's own page, where the
 * same two keys are on the remote beside this.
 *
 * `player` is only as much of one as this reads, so that Zuno's remote —
 * the same Apple TV, by the same id — draws the same row.
 */
export function PlexVolume({ player, playing, keys }: {
  player: { id: string; name: string; appleTv: string | null };
  playing: PlexPlaying;
  keys: boolean;
}) {
  // The speaker is this panel's room's: another room's remote, opened from
  // here, is not turned up and down on the soundbar in this one.
  const chosen = player.id === plexHome.value ? prefs.value.plexSound : null;
  const speaker = chosen ? (speakers.value.find((candidate) => candidate.id === chosen) ?? null) : null;
  const own = playing.can.includes('volume') && playing.volume !== null ? playing.volume : null;
  /** The level shown while this panel's own change is on its way to the player and back. */
  const [pending, setPending] = useState<number | null>(null);
  const before = useRef(VOLUME_UNMUTED);
  const sentAt = useRef(0);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settle.current), []);

  if (speaker && speaker.volume !== null) {
    const level = speaker.muted ? 0 : speaker.volume;
    return (
      <div class="plex-volume" role="group" aria-label={`${speaker.name} volume`}>
        <Pressable
          class="plex-mute"
          onPress={() => {
            markActivity();
            act.setMuted(speaker.id, !speaker.muted);
          }}
          ariaPressed={speaker.muted}
          ariaLabel={speaker.muted ? `Unmute ${speaker.name}` : `Mute ${speaker.name}`}
        >
          <Icon name={speaker.muted ? 'mute' : 'volume'} size="1.35rem" />
        </Pressable>
        <Slider
          value={level}
          ariaLabel={`${speaker.name} volume`}
          onChange={(value, final) => {
            markActivity();
            act.setVolume(speaker.id, value, final);
          }}
        />
        <span class="plex-volume-level tnum">{level}</span>
      </div>
    );
  }

  if (player.appleTv !== null) {
    if (!keys) return null;
    const tv = player.appleTv;
    const press = (op: 'volume_down' | 'volume_up'): void => {
      markActivity();
      appleTvCommand(tv, op);
    };
    return (
      <div class="plex-volume is-keys" role="group" aria-label={`${player.name} volume`}>
        <Pressable class="plex-volume-key" onPress={() => press('volume_down')} ariaLabel="Volume down">
          <Icon name="volumeDown" size="1.35rem" />
        </Pressable>
        <span class="plex-volume-label">Volume</span>
        <Pressable class="plex-volume-key" onPress={() => press('volume_up')} ariaLabel="Volume up">
          <Icon name="volumeUp" size="1.35rem" />
        </Pressable>
      </div>
    );
  }

  if (own === null) return null;
  const level = pending ?? own;
  if (level > 0) before.current = level;
  const set = (value: number, final: boolean): void => {
    markActivity();
    const to = Math.max(0, Math.min(100, Math.round(value)));
    // Shown at once and held until the player has had time to say it back:
    // its old level arriving in between would pull the slider from under
    // the finger that just let go of it.
    setPending(to);
    clearTimeout(settle.current);
    settle.current = setTimeout(() => setPending(null), 2500);
    const at = Date.now();
    if (!final && at - sentAt.current < VOLUME_EVERY_MS) return;
    sentAt.current = at;
    plexControl(player.id, 'volume', to);
  };
  const muted = level === 0;
  return (
    <div class="plex-volume" role="group" aria-label={`${player.name} volume`}>
      <Pressable
        class="plex-mute"
        onPress={() => set(muted ? before.current : 0, true)}
        ariaPressed={muted}
        ariaLabel={muted ? `Unmute ${player.name}` : `Mute ${player.name}`}
      >
        <Icon name={muted ? 'mute' : 'volume'} size="1.35rem" />
      </Pressable>
      <Slider value={level} ariaLabel={`${player.name} volume`} onChange={set} />
      <span class="plex-volume-level tnum">{level}</span>
    </div>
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
  const players = plexPlayersHere.value;
  if (!players.some((player) => player.playing)) return null;
  const home = plexHome.value;

  return (
    <div class="plex-rooms" role="group" aria-label="Plex players">
      {players.map((player) => (
        <RoomCell
          key={player.id}
          player={player}
          here={players.length > 1 && player.id === home}
          onOpen={() => {
            markActivity();
            plexRemote.value = player.id;
          }}
        />
      ))}
    </div>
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
export function useSlowTick(running: boolean): void {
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
