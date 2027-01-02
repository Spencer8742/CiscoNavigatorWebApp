import { useEffect, useRef, useState } from 'preact/hooks';
import { Artwork, artUrl } from '~/components/Artwork.tsx';
import { Icon } from '~/components/Icon.tsx';
import {
  ChapterList,
  Key,
  PlexEnds,
  PlexVolume,
  SkipRow,
  pickColumns,
  useSlowTick,
} from '~/components/PlexRemote.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Progress } from '~/components/Progress.tsx';
import { OptionRow, Sheet, SheetSection } from '~/components/Sheet.tsx';
import { zunoHeadLine, zunoMove, zunoMoving } from '~/components/zunoKept.ts';
import { appleTvCommand, zuno, zunoControl } from '~/net/socket.ts';
import { plexChapterAt, plexPositionOf, plexPreviewAt, plexSleepLabel } from '~/state/plex.ts';
import { markActivity, prefs, showToast } from '~/state/ui.ts';
import { zunoSourceLabel, zunoTargets } from '~/state/zuno.ts';
import {
  PLEX_SLEEP_MINUTES,
  PLEX_STEP_BACK,
  PLEX_STEP_FORWARD,
  type AppleTvCommand,
  type PlexStream,
  type ZunoControlOp,
  type ZunoPlayerState,
  type ZunoPlaying,
} from '@shared/protocol.ts';

/**
 * Zuno's remote: what it has on, and everything it can be asked to do about
 * it from here.
 *
 * The Plex remote's shape and the Plex remote's pieces (PlexRemote.tsx) —
 * the same bar, the same keys in the same places — because it is the same
 * film from the same library, on the same television. What differs is where
 * any of it comes from. Zuno does not speak Plex's remote protocol, so the
 * picture of what is on is put together by the backend from three places
 * that each know a part of it, and the chips under the title say which of
 * them spoke: a title only the Apple TV named has no markers to skip by and
 * no chapters, and the page should not look as if it had mislaid them.
 *
 * Which keys exist is `playing.can`, as on the Plex remote. There it is what
 * the player answers to; here it is what Zuno has told the Apple TV it takes,
 * which is less, and differs between versions of Zuno. Nothing is drawn that
 * would do nothing when pressed.
 *
 * Drawn wherever Plex's remote would otherwise stand for the same Apple TV:
 * in the sheet over the Plex page, on its card on the device page and on
 * the room screen.
 */

type Picker = 'audio' | 'subtitles' | 'chapters' | 'sleep' | 'move';

const PICKER_TITLE: Record<Picker, string> = {
  audio: 'Audio',
  subtitles: 'Subtitles',
  chapters: 'Chapters',
  sleep: 'Sleep timer',
  move: 'Move to',
};

export function ZunoNow({ player, playing, volumeKeys = false, inline = false }: {
  player: ZunoPlayerState;
  playing: ZunoPlaying;
  /**
   * Draw the Apple TV's two volume keys here. For the sheet over the Plex
   * page, which has no remote beside this; on the device page and the room
   * screen the same two keys are on the remote next to it.
   */
  volumeKeys?: boolean;
  /**
   * Open a choice in place rather than in a sheet of its own. For when this
   * is already inside one, as the Plex remote does (PlexRemote.tsx).
   */
  inline?: boolean;
}) {
  const [picker, setPicker] = useState<Picker | null>(null);
  const toggle = (which: Picker): void => {
    markActivity();
    setPicker((open) => (open === which ? null : which));
  };
  // A move is the page's, not this remote's (zunoKept.ts `zunoMoving`): the
  // remote is drawn again for the next Apple TV. While one is out no Move
  // key can be pressed, and only the card it is leaving says where it is going.
  const moving = zunoMoving.value;
  const leaving = moving !== null && moving.from === player.id ? moving.to : null;
  const can = (what: ZunoPlaying['can'][number]): boolean => playing.can.includes(what);

  const send = (op: ZunoControlOp, value?: number | string): void => {
    markActivity();
    zunoControl(player.id, op, value);
  };

  // Somewhere else to carry it on: the other Apple TVs this panel has. Only
  // for a title the server named — it is started there by that name.
  const places = playing.known ? zunoTargets.value.filter((place) => place.id !== player.id) : [];
  const only = places.length === 1 ? places[0] : undefined;

  const move = (to: { id: string; name: string }): void => {
    if (moving) return;
    setPicker(null);
    zunoMove(player.id, to);
  };

  const chosen = (streams: PlexStream[]): string | undefined => streams.find((stream) => stream.selected)?.label;
  const running = playing.state === 'playing';
  const togglable = can('play') || can('pause');

  // A choice opened in place opens under the keys, which in a sheet on a
  // short screen is under the fold: bring it up to where it can be seen.
  const opened = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (picker && inline) opened.current?.scrollIntoView({ block: 'nearest' });
  }, [picker, inline]);

  // A timer counting down is a label that changes by the minute.
  useSlowTick(player.sleep?.kind === 'time');
  // The end of an episode is the server's to know: without its word for what
  // is on there is no end to wait for.
  const toEnd = playing.known && playing.item.kind === 'episode' && playing.duration !== null;
  const setSleep = (after: number | 'end' | null): void => {
    markActivity();
    setPicker(null);
    zuno({ kind: 'sleep', target: player.id, after })
      .then(() => showToast(
        after === null ? 'Sleep timer off'
          : after === 'end' ? `${player.name} stops at the end of this episode`
          : `${player.name} stops in ${after} minutes`,
      ))
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : 'Could not set the timer', 'error'));
  };

  const chapters = can('seek') ? playing.chapters : [];
  // Only where the bar can be dragged, as on the Plex remote.
  const peek =
    can('seek') && (playing.previews || chapters.length)
      ? (seconds: number) => {
          const frame = plexPreviewAt(playing, seconds);
          return { src: frame ? artUrl(frame) : null, label: plexChapterAt(playing, seconds)?.title ?? null };
        }
      : undefined;

  // How many keys the last row holds: the row is laid out by that number.
  const picks =
    (can('subtitles') ? 1 : 0) +
    (can('audio') ? 1 : 0) +
    (chapters.length ? 1 : 0) +
    (can('stop') ? 1 : 0) +
    (places.length ? 1 : 0);

  const streams = picker === 'audio' ? playing.audio : playing.subtitles;
  const choice =
    picker === 'chapters' ? (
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
            ...(toEnd ? [{ value: 'end', label: 'End of episode' }] : []),
            ...PLEX_SLEEP_MINUTES.map((minutes) => ({ value: String(minutes), label: `${minutes} min` })),
          ]}
          value={player.sleep === null ? 'off' : player.sleep.kind === 'end' ? 'end' : undefined}
          onSelect={(value) => setSleep(value === 'off' ? null : value === 'end' ? 'end' : Number(value))}
        />
        <p class="sheet-hint">
          {player.sleep?.kind === 'time'
            ? `${player.name} stops in ${plexSleepLabel(player.sleep).toLowerCase()}. `
            : ''}
          Zuno is sent a stop. The timer is the backend's, so it goes off whether or not this
          panel is still on.
        </p>
      </>
    ) : picker === 'move' ? (
      <>
        {places.map((place) => (
          <Pressable key={place.id} class="play-option" onPress={() => move(place)} ariaLabel={`Move to ${place.name}`}>
            <Icon name="tv" size="1.3rem" />
            <span class="truncate">{place.name}</span>
          </Pressable>
        ))}
        <p class="sheet-hint">
          It is started in Zuno there, sent on to where it has got to here, and then stopped here.
        </p>
      </>
    ) : picker ? (
      <>
        <OptionRow
          ariaLabel={PICKER_TITLE[picker]}
          options={streams.map((stream) => ({ value: stream.id, label: stream.label }))}
          value={streams.find((stream) => stream.selected)?.id}
          onSelect={(value) => {
            send(picker, value);
            setPicker(null);
          }}
        />
        {/* Said before it is pressed: this is not a switch thrown in the
            player, and it costs a restart. */}
        <p class="sheet-hint">
          Zuno takes no change of track from here. Choosing one saves it on the Plex server — for
          the Plex account this panel uses — and starts the title again in Zuno. Zuno may keep its
          own choice.
        </p>
      </>
    ) : null;

  return (
    <div class="plex-now">
      <div class="plex-now-art">
        <Artwork src={playing.item.art} icon="tv" iconSize="2.5rem" />
      </div>

      <div class="plex-now-head">
        <span class="apple-tv-app">{zunoHeadLine(playing, prefs.value.plexServerDetails)}</span>
        <strong class="plex-now-title">{playing.item.title}</strong>
        <span class="plex-now-line">
          {playing.item.subtitle ? <span class="plex-now-sub truncate">{playing.item.subtitle}</span> : null}
          <PlexEnds playing={playing} />
        </span>
        {/* Where this picture of what is on came from. */}
        <span class="plex-page-badges zuno-sources">
          From
          {playing.sources.map((source) => (
            <span key={source} class="plex-badge">{zunoSourceLabel(source)}</span>
          ))}
        </span>
      </div>

      <div class="plex-now-controls">
        <Progress
          elapsed={playing.position}
          elapsedAt={playing.positionAt}
          duration={playing.duration}
          running={running}
          onSeek={can('seek') ? (seconds) => send('seek', seconds) : undefined}
          peek={peek}
        />

        {/* While Zuno says the credits are running, the next episode is the
            key to press. */}
        <SkipRow playing={playing} onSkip={() => send('skip')} onNext={() => send('up_next')} due={playing.credits} />

        {playing.can.length ? (
          <div class="apple-tv-transport plex-now-transport">
            {can('previous') ? (
              // With a seek to send, this is the start of what is playing;
              // without one it is the Apple TV's own Previous, and Zuno's to read.
              <Key icon="prev" label={can('seek') ? 'Back to the start' : 'Previous'} onPress={() => send('previous')} />
            ) : null}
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
        ) : null}

        <PlexVolume player={player} playing={playing} keys={volumeKeys} />

        {picks ? (
          <div class="remote-pickers" style={{ '--n': pickColumns(picks) }}>
            {can('subtitles') ? (
              <Pressable
                class={picker === 'subtitles' ? 'remote-pick is-open' : 'remote-pick'}
                onPress={() => toggle('subtitles')}
                ariaLabel="Subtitles"
              >
                <span class="remote-pick-label">Subtitles</span>
                <span class="truncate">{chosen(playing.subtitles) ?? 'None'}</span>
              </Pressable>
            ) : null}
            {can('audio') ? (
              <Pressable
                class={picker === 'audio' ? 'remote-pick is-open' : 'remote-pick'}
                onPress={() => toggle('audio')}
                ariaLabel="Audio track"
              >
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
            {places.length ? (
              // One other Apple TV is a key that goes there; more are a list.
              <Pressable
                class="remote-pick plex-move"
                onPress={() => (only ? move(only) : toggle('move'))}
                disabled={moving !== null}
                ariaLabel={only ? `Move to ${only.name}` : 'Move to another Apple TV'}
              >
                <span class="remote-pick-label">{leaving ? 'Moving to' : 'Move to'}</span>
                <span class="plex-move-name">
                  {leaving ? <span class="spinner plex-spinner" /> : null}
                  <span class="truncate">{leaving?.name ?? only?.name ?? 'Choose…'}</span>
                </span>
              </Pressable>
            ) : null}
          </div>
        ) : null}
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

const SCREEN_KEYS: { op: AppleTvCommand; label: string; icon?: string }[] = [
  { op: 'up', label: 'Up', icon: 'chevronUp' },
  { op: 'down', label: 'Down', icon: 'chevronDown' },
  { op: 'left', label: 'Left', icon: 'chevronLeft' },
  { op: 'right', label: 'Right', icon: 'chevronRight' },
  { op: 'select', label: 'OK' },
  { op: 'menu', label: 'Back' },
];

/**
 * The Apple TV's own keys, for whatever Zuno has put on its screen.
 *
 * Starting a title is not always the end of it. Zuno may ask which profile
 * is watching; tvOS asks, the first time, whether to open the link at all,
 * and whether Zuno may use the local network. Each of those is a question
 * on the television, answered with the remote — and the Apple TV's remote
 * is a page away from the Plex page. Six keys answer all of them from here.
 *
 * These are the Apple TV's, not Zuno's: they go the way the remote page's
 * go, and do what they do in whichever app is in front.
 */
export function ZunoScreenKeys({ appleTv, note }: { appleTv: string; note: string }) {
  return (
    <div class="zuno-keys">
      <div class="apple-tv-transport" role="group" aria-label="Apple TV keys">
        {SCREEN_KEYS.map((key) => (
          <Pressable
            key={key.op}
            class="apple-tv-key"
            onPress={() => {
              appleTvCommand(appleTv, key.op);
              markActivity();
            }}
            ariaLabel={key.label}
          >
            {key.icon ? <Icon name={key.icon} size="1.35rem" /> : key.label}
          </Pressable>
        ))}
      </div>
      <p class="settings-note">{note}</p>
    </div>
  );
}
