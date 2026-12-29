import { useEffect, useRef, useState } from 'preact/hooks';
import { Empty } from '~/components/Empty.tsx';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Slider } from '~/components/Slider.tsx';
import {
  defaultPlayerId,
  keepShownPlayer,
  speakers,
  type SpeakerInfo,
} from '~/state/selectors.ts';
import { queues } from '~/state/players.ts';
import { GroupSheet } from '~/components/GroupSheet.tsx';
import { MemberVolume, useGroupVolume, volumeMembers } from '~/components/GroupVolume.tsx';
import { SpeakerSheet } from '~/components/SpeakerSheet.tsx';
import { PlayerPicker } from '~/components/PlayerPicker.tsx';
import { Browse } from '~/components/Browse.tsx';
import { Queue } from '~/components/Queue.tsx';
import { Progress } from '~/components/Progress.tsx';
import { useSheetLayer } from '~/components/Sheet.tsx';
import { getToken } from '~/net/auth.ts';
import { health, startScreensaver } from '~/state/ui.ts';
import * as act from '~/state/actions.ts';
import type { PlayerQueue } from '@shared/protocol.ts';
import { Arrange, tagFlow, type LayoutElement } from '~/layout/Arrange.tsx';

/** How long a touch on this screen keeps it on the speaker it is showing. */
const IN_USE_MS = 20_000;

/** How long each speaker's own slider stays up after the last touch. */
const ROOMS_OPEN_MS = 6000;

/**
 * Now Playing.
 *
 * Everything on this screen comes from Sonos directly — the speaker list, what
 * is playing, the volume, the group and the queue. Nothing is read from Home
 * Assistant's `media_player` entities, which were only ever a flattened copy
 * of this with the interesting parts removed.
 *
 * The speakers push changes, so a track skipped from a phone or a group made
 * in the Sonos app appears here without the panel asking for anything.
 */
export function Media() {
  const [chosen, setChosen] = useState<string | null>(null);
  const [grouping, setGrouping] = useState(false);
  const [picking, setPicking] = useState(false);
  const [browseView, setBrowseView] = useState<'search' | 'library' | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [tuning, setTuning] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);

  const all = speakers.value;
  // Key by id rather than the array, which is a fresh object on every volume
  // tick and would restart the effect constantly.
  const known = all.map((s) => s.id).join(',');

  /* Drop a manual choice only when that speaker genuinely goes away. */
  useEffect(() => {
    if (chosen && !all.some((s) => s.id === chosen)) setChosen(null);
  }, [known, chosen]);

  /*
   * While a sheet is open, the speaker it was opened for stays the speaker.
   *
   * With `media.default: active` the screen follows whatever is playing, and
   * a search can be open for a minute. Another room starting in that minute
   * must not turn "play this" into "play this in the other room".
   */
  const sheetOpen = picking || grouping || browseView !== null || queueOpen || tuning || handoffOpen;
  useEffect(() => {
    if (!sheetOpen) return;
    keepShownPlayer(IN_USE_MS);
    const timer = setInterval(() => keepShownPlayer(IN_USE_MS), IN_USE_MS / 2);
    return () => clearInterval(timer);
  }, [sheetOpen]);

  if (all.length === 0) return <NoPlayers />;

  const activeId = chosen ?? defaultPlayerId.value;
  const player = all.find((s) => s.id === activeId);
  if (!player) return <NoPlayers />;

  const queue = queues.value.find((q) => q.id === player.queueId);
  const canShowNowPlaying = all.some((speaker) => speaker.state === 'playing' && speaker.media);

  const playerBar = (
    <div class="player-select-bar">
      <Pressable
        class="player-select"
        onPress={() => setPicking(true)}
        ariaLabel="Choose a player"
      >
        <Icon name="speaker" size="1.2rem" weight={1.8} />
        <span class="player-select-name truncate">{player.name}</span>
        <Icon name="chevronDown" size="1rem" weight={2.2} />
      </Pressable>

      <Pressable class="browse-button" onPress={() => setBrowseView('search')} ariaLabel="Search music">
        <Icon name="search" size="1.1rem" weight={1.9} />
        <span>Search</span>
      </Pressable>

      <Pressable
        class="browse-button"
        onPress={() => setBrowseView('library')}
        ariaLabel="Recently played music"
      >
        <Icon name="clock" size="1.1rem" weight={1.9} />
        <span>Recent</span>
      </Pressable>

      <Pressable class="browse-button" onPress={() => setHandoffOpen(true)} ariaLabel="Move playback">
        <Icon name="next" size="1.1rem" weight={1.9} />
        <span>Move</span>
      </Pressable>

      <Pressable
        class="browse-button"
        onPress={() => startScreensaver('music')}
        disabled={!canShowNowPlaying}
        ariaLabel="Show Now Playing screen"
      >
        <Icon name="expand" size="1.1rem" weight={1.9} />
        <span>Now Playing</span>
      </Pressable>

      {/* Bass, sleep timer, inputs — real but occasional, so one tap away
          rather than on the screen somebody uses while standing here. */}
      <Pressable
        class="browse-button p-sm"
        onPress={() => setTuning(true)}
        ariaLabel="Speaker settings"
      >
        <Icon name="settings" size="1.1rem" weight={1.9} />
      </Pressable>
    </div>
  );

  // Where the sound is coming from, and the way into changing it. One
  // control does both jobs, because "which rooms?" and "add a room" are
  // the same thought.
  const groupBar = player.canGroup ? (
    <Pressable class="group-bar" onPress={() => setGrouping(true)} ariaLabel="Group players">
      <Icon name="speaker" size="1.1rem" weight={1.8} />
      <span class="group-bar-label">Playing on</span>
      <span class="group-bar-rooms truncate">{describeGroup(player, all)}</span>
      <Icon name="next" size="1rem" weight={2} />
    </Pressable>
  ) : null;

  const nowPlaying = (
    <div class="screen-body scroll">
      <NowPlaying player={player} queue={queue} />
    </div>
  );

  // The queue gets its own entry rather than living inside Now Playing:
  // it is a list you go into and act on, not a readout.
  const queueBar = player.queueId ? (
    <Pressable
      class="queue-bar"
      onPress={() => setQueueOpen(true)}
      ariaLabel="Open the queue"
      disabled={!queue || queue.count === 0}
    >
      <Icon name="list" size="1.1rem" weight={1.9} />
      <span class="queue-bar-label">Queue</span>
      <span class="queue-bar-count">
        {!queue || queue.count === 0
          ? 'Empty'
          : queue.count === 1
            ? '1 track'
            : `${queue.count} tracks`}
      </span>
      <Icon name="next" size="1rem" weight={2} />
    </Pressable>
  ) : null;

  /* The screen's pieces, for the layout editor. The sheets below stay
     outside it: they cover the screen, they are not on it. */
  const elements: LayoutElement[] = [
    { id: 'media.player', label: 'Player and browse', render: () => playerBar },
    ...(groupBar ? [{ id: 'media.group', label: 'Playing on', render: () => groupBar }] : []),
    { id: 'media.now', label: 'Now playing', fill: true, render: () => nowPlaying },
    ...(queueBar ? [{ id: 'media.queue', label: 'Queue', render: () => queueBar }] : []),
  ];

  return (
    <div class="screen screen-enter" onPointerDownCapture={() => keepShownPlayer(IN_USE_MS)}>
      <Arrange
        layoutKey="media"
        label="Media"
        elements={elements}
        beforeMeasure={(container) =>
          tagFlow(container, {
            'media.player': '.player-select-bar',
            'media.group': '.group-bar',
            'media.now': '.screen-body',
            'media.queue': '.queue-bar',
          })
        }
        flow={
          <>
            {playerBar}
            {groupBar}
            {nowPlaying}
            {queueBar}
          </>
        }
      />

      {picking ? (
        <PlayerPicker
          activeId={activeId}
          onSelect={(id) => setChosen(id)}
          onClose={() => setPicking(false)}
        />
      ) : null}

      {grouping ? (
        <GroupSheet
          leader={activeId}
          onSelect={(id) => setChosen(id)}
          onClose={() => setGrouping(false)}
        />
      ) : null}

      {browseView ? (
        <Browse
          playerId={activeId}
          view={browseView}
          onClose={() => setBrowseView(null)}
        />
      ) : null}

      {tuning ? (
        <SpeakerSheet
          player={player}
          grouped={player.members.length > 1}
          onClose={() => setTuning(false)}
        />
      ) : null}

      {queueOpen && player.queueId ? (
        <Queue
          playerId={player.id}
          queueId={player.queueId}
          onClose={() => setQueueOpen(false)}
        />
      ) : null}

      {handoffOpen ? (
        <HandoffSheet
          player={player}
          onMove={(target) => {
            act.handoff(player.id, target);
            setChosen(target);
            setHandoffOpen(false);
          }}
          onClose={() => setHandoffOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * No speakers.
 *
 * Which has two very different causes, and saying which one is the whole
 * point: an unconfigured backend needs an environment variable, a rejected
 * token needs a new token, and both look identical as an empty screen.
 */
function NoPlayers() {
  const h = health.value;

  return (
    <div class="screen screen-enter">
      <div class="screen-head">
        <h1 class="screen-title">Media</h1>
      </div>
      <div class="screen-body">
        {h?.sonos === 'disabled' ? (
          <Empty icon="media" title="Sonos is not set up">
            Set <code>SONOS_HOST</code> to the IP address of any one Sonos speaker (for
            example <code>192.168.1.51</code>) and restart the container. The panel finds the
            rest of the household from there.
          </Empty>
        ) : h?.sonosError ? (
          <Empty icon="alert" title="Sonos could not be reached">
            {h.sonosError}
          </Empty>
        ) : h?.sonos === 'connected' ? (
          <Empty icon="media" title="No speakers yet">
            Sonos answered but reported no rooms. Check that UPnP is enabled in the Sonos
            app, under Settings, App Preferences, Privacy.
          </Empty>
        ) : (
          <Empty icon="media" title="Looking for Sonos…">
            Waiting for the speaker at <code>SONOS_HOST</code> to answer.
          </Empty>
        )}
      </div>
    </div>
  );
}

/**
 * One speaker: its artwork, what is on it, and every key that moves it.
 *
 * Exported for the room screen (screens/Room.tsx), whose Listen is this for
 * the room's own speaker and nothing around it.
 */
export function NowPlaying({ player, queue }: { player: SpeakerInfo; queue: PlayerQueue | undefined }) {
  const media = player.media;
  const playing = player.state === 'playing';
  const off = !player.available || player.powered === false;
  const token = getToken();

  return (
    <div class="now-playing">
      <div class="np-art" data-empty={media?.art ? undefined : ''}>
        {media?.art ? (
          <img
            key={media.art}
            src={`${media.art}${token ? `&t=${encodeURIComponent(token)}` : ''}`}
            alt={media.title ?? 'Album artwork'}
            decoding="async"
          />
        ) : (
          <Icon name="media" size="4rem" weight={1.2} />
        )}
      </div>

      <div class="np-info">
        <div class="np-title truncate">
          {media?.title ?? (off ? 'Off' : 'Nothing playing')}
        </div>
        {media?.artist ? <div class="np-artist truncate">{media.artist}</div> : null}
        {media?.album ? <div class="np-album truncate">{media.album}</div> : null}

        {/* Position, extrapolated locally. The backend sends elapsed time
            with the moment it was measured, so the bar moves smoothly between
            updates instead of stepping. */}
        {media && (media.duration !== null || media.elapsed !== null) ? (
          <Progress
            elapsed={media.elapsed}
            elapsedAt={media.elapsedAt}
            duration={media.duration}
            running={playing}
            onSeek={(seconds) => act.seekTo(player.id, seconds)}
          />
        ) : null}

        <div class="np-transport">
          <Pressable
            class="np-button p-sm"
            onPress={() => act.mediaPrevious(player.id)}
            disabled={off}
            ariaLabel="Previous track"
          >
            <Icon name="prev" size="1.5rem" />
          </Pressable>

          <Pressable
            class="np-button np-play"
            onPress={() => act.mediaPlayPause(player.id)}
            disabled={off}
            ariaLabel={playing ? 'Pause' : 'Play'}
          >
            <Icon name={playing ? 'pause' : 'play'} size="1.9rem" />
          </Pressable>

          <Pressable
            class="np-button p-sm"
            onPress={() => act.mediaNext(player.id)}
            disabled={off}
            ariaLabel="Next track"
          >
            <Icon name="next" size="1.5rem" />
          </Pressable>

          {player.powered !== null ? (
            <Pressable
              class={off ? 'np-button p-sm' : 'np-button p-sm is-on'}
              onPress={() => act.setMediaPower(player.id, off)}
              ariaLabel={off ? 'Turn on' : 'Turn off'}
            >
              <Icon name="power" size="1.4rem" weight={2} />
            </Pressable>
          ) : null}
        </div>

        {queue ? (
          <div class="np-modes" role="group" aria-label="Queue playback mode">
            <Pressable
              class={queue.shuffle ? 'np-mode is-on' : 'np-mode'}
              onPress={() => act.setShuffle(player.id, !queue.shuffle)}
              ariaPressed={queue.shuffle}
              ariaLabel="Shuffle"
            >
              <Icon name="shuffle" size="1.1rem" weight={2} />
              <span>Shuffle</span>
            </Pressable>
            <Pressable
              class={queue.repeat !== 'off' ? 'np-mode is-on' : 'np-mode'}
              onPress={() => act.setRepeat(player.id, nextRepeat(queue.repeat))}
              ariaPressed={queue.repeat !== 'off'}
              ariaLabel={`Repeat ${queue.repeat}`}
            >
              <Icon name="repeat" size="1.1rem" weight={2} />
              <span>{queue.repeat === 'one' ? 'Repeat one' : queue.repeat === 'all' ? 'Repeat all' : 'Repeat'}</span>
            </Pressable>
          </div>
        ) : null}

        {player.volume !== null ? <Volume player={player} /> : null}
      </div>
    </div>
  );
}

/**
 * The volume, which for a group is several.
 *
 * One speaker: its own slider, as ever. A group: the slider moves everybody,
 * keeping the balance between them, and **touching it opens each speaker's
 * own slider above it**. That is where "the kitchen is too loud" gets fixed,
 * and it has to be where the hand already is rather than two sheets away.
 *
 * The card floats over the transport rather than pushing the layout about:
 * the slider being dragged must not move under the finger that opened it.
 */
function Volume({ player }: { player: SpeakerInfo }) {
  const members = volumeMembers(player, speakers.value);
  const grouped = members.length > 1;
  const group = useGroupVolume(members);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** Keep the card up while it is being used, and put it away afterwards. */
  const stay = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), ROOMS_OPEN_MS);
  };

  useEffect(() => {
    if (!open) return;
    stay();
    // A touch anywhere else is somebody moving on.
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && root.current?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => {
      clearTimeout(closeTimer.current);
      document.removeEventListener('pointerdown', away, true);
    };
  }, [open]);

  // The group dissolved while its sliders were up.
  useEffect(() => {
    if (!grouped) setOpen(false);
  }, [grouped]);

  if (!grouped) {
    return (
      <div class="np-volume">
        <Pressable
          class="np-mute p-sm"
          onPress={() => act.setMuted(player.id, !player.muted)}
          ariaPressed={player.muted}
          ariaLabel={player.muted ? 'Unmute' : 'Mute'}
        >
          <Icon name={player.muted ? 'mute' : 'volume'} size="1.7rem" />
        </Pressable>

        <Slider
          value={player.muted ? 0 : (player.volume ?? 0)}
          ariaLabel="Volume"
          readout={`${player.muted ? 0 : (player.volume ?? 0)}%`}
          size="lg"
          onChange={(v, final) => act.setVolume(player.id, v, final)}
        />
      </div>
    );
  }

  const level = group.muted ? 0 : group.level;

  return (
    <div class="np-volume" ref={root} onPointerDownCapture={open ? stay : undefined}>
      <Pressable
        class="np-mute p-sm"
        onPress={group.toggleMute}
        ariaPressed={group.muted}
        ariaLabel={group.muted ? 'Unmute all speakers' : 'Mute all speakers'}
      >
        <Icon name={group.muted ? 'mute' : 'volume'} size="1.7rem" />
      </Pressable>

      <Slider
        value={level}
        ariaLabel="Group volume"
        icon={<span>{members.length} speakers</span>}
        readout={`${level}%`}
        size="lg"
        onChange={(v, final) => {
          setOpen(true);
          stay();
          group.onChange(v, final);
        }}
      />

      <Pressable
        class="np-mute p-sm"
        onPress={() => setOpen(!open)}
        ariaLabel={open ? 'Hide each speaker’s volume' : 'Show each speaker’s volume'}
      >
        <Icon name={open ? 'chevronDown' : 'chevronUp'} size="1.4rem" weight={2.2} />
      </Pressable>

      {open ? (
        <div class="np-rooms scroll" role="group" aria-label="Volume for each speaker">
          {members.map((speaker) => (
            <MemberVolume key={speaker.id} speaker={speaker} level={group.live?.[speaker.id]} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function HandoffSheet({
  player,
  onMove,
  onClose,
}: {
  player: SpeakerInfo;
  onMove: (target: string) => void;
  onClose: () => void;
}) {
  const current = new Set(player.members.length > 0 ? player.members : [player.id]);
  const choices = speakers.value.filter((speaker) => !speaker.isGroup && speaker.available && !current.has(speaker.id));
  const layer = useSheetLayer();
  return (
    <div class="sheet-layer" ref={layer}>
      <div class="sheet-scrim" onPointerDown={onClose} />
      <div class="sheet group-sheet" role="dialog" aria-label="Move playback" aria-modal="true">
        <div class="sheet-head">
          <div class="sheet-titles">
            <h2 class="sheet-title">Move playback</h2>
            <div class="sheet-subtitle">Keep the current queue and position</div>
          </div>
          <Pressable class="sheet-close p-sm" onPress={onClose} ariaLabel="Close">
            <Icon name="close" size="1.3rem" weight={2} />
          </Pressable>
        </div>
        <div class="sheet-body scroll">
          {choices.length === 0 ? (
            <div class="browse-state"><p class="browse-state-title">No other rooms available</p></div>
          ) : choices.map((speaker) => (
            <Pressable key={speaker.id} as="div" class="speaker-row" onPress={() => onMove(speaker.id)} ariaLabel={`Move to ${speaker.name}`}>
              <div class="speaker-icon"><Icon name="speaker" size="1.4rem" weight={1.7} /></div>
              <div class="speaker-meta">
                <div class="speaker-name truncate">{speaker.name}</div>
                <div class="speaker-sub truncate">Move queue here</div>
              </div>
              <Icon name="next" size="1.1rem" weight={2} />
            </Pressable>
          ))}
        </div>
      </div>
    </div>
  );
}

function nextRepeat(value: string): 'off' | 'one' | 'all' {
  if (value === 'off') return 'all';
  if (value === 'all') return 'one';
  return 'off';
}

/**
 * "Living Room + Kitchen", or "3 rooms" once that gets too long to read at a
 * glance from across the room.
 */
export function describeGroup(player: SpeakerInfo, all: SpeakerInfo[]): string {
  const ids = player.members.length > 0 ? player.members : [player.id];
  const names = ids.map((id) => all.find((s) => s.id === id)?.name ?? id);
  if (names.length === 1) return names[0] ?? '';
  if (names.length <= 2) return names.join(' + ');
  return `${names.length} rooms`;
}
