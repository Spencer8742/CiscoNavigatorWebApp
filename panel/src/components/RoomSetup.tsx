import { batch, signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { appleTvStatus } from '~/components/AppleTvRemote.tsx';
import { hasIcon, Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { SettingsSection as Section } from '~/components/SettingsSection.tsx';
import { homeConfig, rooms } from '~/config/index.ts';
import { describe } from '~/domains/registry.ts';
import { getPanelId, isSetup } from '~/net/auth.ts';
import { setPref } from '~/net/socket.ts';
import { appleTvs } from '~/state/controls.ts';
import { entity } from '~/state/entities.ts';
import { roomAsk } from '~/state/room.ts';
import {
  answersFor,
  firstDraft,
  guessFor,
  partsLine,
  partsOf,
  prefsFor,
  scenesOffered,
  scenesShown,
  stepsFor,
  type RoomDraft,
  type RoomStep,
  type RoomWorld,
} from '~/state/room-plan.ts';
import { speakers } from '~/state/selectors.ts';
import { linkStatus, navigate, prefs, revealed, roomModeRoom, showToast } from '~/state/ui.ts';
import { ROOM_SCENES_MAX, type PanelPrefs } from '@shared/protocol.ts';

/**
 * Putting a panel into room mode: a handful of questions, one at a time.
 *
 * Room mode (state/room.ts) needs to know five things, and Settings already
 * had a switch for most of them, on four different parts of it. Somebody who
 * knew what each was called could have set a room up by hand, and nobody
 * else could. This asks instead, in the order a person would say it: which
 * room, which television, which speaker, which scenes, and what the panel
 * shows when nobody is using it.
 *
 * Three things make it short:
 *
 *  - **It arrives answered.** Choosing the room chooses the Apple TV and the
 *    speaker with the same name and the room's own scenes
 *    (state/room-plan.ts `answersFor`). For a house whose things are named
 *    after its rooms, every step after the first is "yes".
 *  - **It only asks what there is to ask.** No speakers, no speaker step;
 *    the last step says what was left out and where to add it.
 *  - **Nothing happens until the end.** The answers are a draft held here.
 *    Back goes back, Cancel leaves the panel exactly as it was, and the last
 *    step reads all of it back before the one key that does anything.
 *
 * It works the same from a browser setting the panel up from elsewhere
 * (`?setup=1`): the last key writes through `setPref`, which there fills the
 * draft that "Save to panel" sends.
 */

/** The step the setup is open on, or null while it is closed. */
export const roomSetupStep = signal<RoomStep | null>(null);

/** Open the setup, at its first step or at the one a row's "Change" names. */
export function openRoomSetup(step: RoomStep = 'room'): void {
  roomSetupStep.value = step;
}

const IDLE: { value: PanelPrefs['screensaverMode']; label: string; line: string; icon: string }[] = [
  {
    value: 'music',
    label: 'What is playing',
    line: 'The film or the track fills the screen while something is on. Photos the rest of the time.',
    icon: 'play',
  },
  {
    value: 'both',
    label: 'Photos, and what is playing',
    line: 'Always the slideshow, with the track in the corner while music is on.',
    icon: 'photos',
  },
  { value: 'photos', label: 'Photos only', line: 'The slideshow, whatever is playing.', icon: 'photos' },
  { value: 'landscape', label: 'The landscape', line: 'The drawn scene and a clock. Nothing else.', icon: 'sun' },
];

const TITLES: Record<RoomStep, string> = {
  room: 'Room',
  tv: 'Television',
  sound: 'Sound',
  scenes: 'Scenes',
  idle: 'Idle screen',
  finish: 'Finish',
};

/** Everything there is to choose from, as the plain lists the answers are worked out from. */
function world(): RoomWorld {
  return {
    rooms: rooms.value,
    tvs: appleTvs.value,
    speakers: speakers.value,
    house: homeConfig.value.scenes,
    panelId: getPanelId(),
  };
}

function sceneName(id: string, name?: string): string {
  return describe(entity(id).value, id, name).name;
}

/* ── The part of Settings ─────────────────────────────────────────────── */

/**
 * Settings › Room mode: the way in, and afterwards what was chosen.
 *
 * Off, it is one key and a sentence about what the key gets you. On, it is
 * the answers as rows, each of which opens the setup at its own step, so
 * changing the speaker is one question and not six.
 */
export function RoomSettings() {
  const room = roomModeRoom.value;
  const all = rooms.value;
  const p = prefs.value;

  if (!room) {
    return (
      <Section title="Room mode">
        <div class="room-intro">
          <span class="room-intro-icon"><Icon name="sofa" size="2rem" weight={1.5} /></span>
          <div class="room-intro-text">
            <strong>Give this panel to one room</strong>
            <p>
              In place of the pages, one screen that asks <strong>Watch</strong> or{' '}
              <strong>Listen</strong>, with that room's lights, scenes, blinds and heating always
              along the bottom. Watch is the library and the Apple TV's remote together.
            </p>
            <p>
              The setup asks which room and works the rest out from the names of your things. It
              takes about a minute, and nothing changes until the last step.
            </p>
          </div>
          {all.length ? (
            <Pressable class="room-setup-next" onPress={() => openRoomSetup()} ariaLabel="Set up room mode">
              <span>Set up room mode</span>
              <Icon name="chevronRight" size="1.2rem" weight={2.2} />
            </Pressable>
          ) : null}
        </div>
        {all.length === 0 ? (
          <div class="settings-note">
            There are no rooms yet. Add a <code>rooms:</code> section to{' '}
            <code>config/dashboard.yaml</code>, with each room's lights and controls in it, and
            come back.
          </div>
        ) : p.roomMode !== null ? (
          <div class="settings-note">
            This panel was set up for a room called <code>{p.roomMode}</code>, which is no longer in{' '}
            <code>dashboard.yaml</code>, so it is showing its pages. Run the setup to choose
            another.
          </div>
        ) : null}
      </Section>
    );
  }

  const tv = appleTvs.value.find((candidate) => candidate.id === p.plexRoom) ?? null;
  const speaker = speakers.value.find((candidate) => candidate.id === p.roomSpeaker) ?? null;
  const scenes = scenesShown(p.roomScenes, room, homeConfig.value.scenes);
  const idle = IDLE.find((option) => option.value === p.screensaverMode);
  const steps = stepsFor({
    tvs: appleTvs.value.length,
    speakers: speakers.value.length,
    scenes: scenesOffered(room, homeConfig.value.scenes).length,
  });

  const rows: { step: RoomStep; value: string }[] = [
    { step: 'room', value: room.name },
    { step: 'tv', value: tv ? tv.name : 'None' },
    {
      step: 'sound',
      value: speaker ? (tv && p.plexSound === speaker.id ? `${speaker.name}, and the TV's sound` : speaker.name) : 'None',
    },
    { step: 'scenes', value: scenes.length ? scenes.map((ref) => sceneName(ref.entity, ref.name)).join(', ') : 'None' },
    { step: 'idle', value: idle?.label ?? p.screensaverMode },
  ];

  return (
    <Section
      title="Room mode"
      help={
        <p>
          This panel is <strong>{room.name}</strong>'s. Press a row to change that answer; the
          setup opens on its question. Turning room mode off puts the panel's pages back as they
          were and keeps these answers for next time.
        </p>
      }
    >
      <div class="rows">
        {rows
          .filter((row) => steps.includes(row.step))
          .map((row) => (
            <Line
              key={row.step}
              label={TITLES[row.step]}
              value={row.value}
              onPress={() => openRoomSetup(row.step)}
            />
          ))}
      </div>
      <div class="room-actions">
        <Pressable class="room-setup-back" onPress={() => openRoomSetup()} ariaLabel="Run the setup again">
          <Icon name="refresh" size="1.1rem" weight={2} />
          <span>Run the setup again</span>
        </Pressable>
        <Pressable
          class="room-setup-back"
          onPress={() => {
            setPref('roomMode', null);
            showToast(isSetup() ? 'Room mode is off here. Save to panel to turn it off there.' : 'Room mode is off');
          }}
          ariaLabel="Turn room mode off"
        >
          <Icon name="power" size="1.1rem" weight={2} />
          <span>Turn room mode off</span>
        </Pressable>
      </div>
    </Section>
  );
}

/* ── The setup ────────────────────────────────────────────────────────── */

/**
 * The setup itself, in place of the whole Settings screen while it is open:
 * a question is easier to answer with nothing else on the panel.
 */
export function RoomSetup() {
  const w = world();
  const [draft, setDraft] = useState<RoomDraft>(() => firstDraft(w, prefs.peek()));
  const editing = roomModeRoom.value !== null;

  const room = w.rooms.find((candidate) => candidate.id === draft.room) ?? null;
  const offered = scenesOffered(room, w.house);
  const steps = stepsFor({ tvs: w.tvs.length, speakers: w.speakers.length, scenes: offered.length });

  // A step that has gone (the last speaker left the household while this
  // was open) is the one after where it was, never a blank screen.
  const asked = roomSetupStep.value ?? 'room';
  const step: RoomStep = steps.includes(asked) ? asked : 'finish';
  const index = steps.indexOf(step);
  // Every question after the first is about a room, so there has to be one.
  const blocked = draft.room === null;

  const set = (change: Partial<RoomDraft>): void => setDraft((current) => ({ ...current, ...change }));
  const go = (to: RoomStep | undefined): void => {
    if (to) roomSetupStep.value = to;
  };
  const close = (): void => {
    roomSetupStep.value = null;
  };

  // Leaving Settings part-way through is Cancel. The draft lives in this
  // component and goes with it; a step left behind would reopen the setup
  // days later on question four, with every answer quietly back to a guess.
  useEffect(() => close, []);

  const finish = (): void => {
    if (room === null) return;
    if (!isSetup() && linkStatus.peek() !== 'connected') {
      showToast('The panel is not connected, so nothing was saved. Try again in a moment.', 'error');
      return;
    }
    const next = prefsFor(draft, prefs.peek(), appleTvs.peek().map((tv) => tv.id));
    batch(() => {
      setPref('plexRoom', next.plexRoom);
      setPref('shownDevices', next.shownDevices);
      setPref('roomSpeaker', next.roomSpeaker);
      setPref('plexSound', next.plexSound);
      setPref('roomScenes', next.roomScenes);
      setPref('screensaverMode', next.screensaverMode);
      setPref('showSettings', next.showSettings);
      // Last, so that the room is whole by the time the panel is in it.
      setPref('roomMode', next.roomMode);
      // The corner brought Settings back for this; hiding them means now.
      if (!next.showSettings) revealed.value = false;
      roomAsk.value = 'auto';
      close();
    });
    navigate('home');
    showToast(
      isSetup()
        ? `This is ${room.name}. Press Save to panel to send it there.`
        : next.showSettings
          ? `${room.name} is ready`
          : `${room.name} is ready. Hold the top right corner to bring Settings back.`,
    );
  };

  const tvGuess = room ? (guessFor(room, w.tvs)?.id ?? null) : null;
  const speakerGuess = room ? (guessFor(room, w.speakers)?.id ?? null) : null;
  const speaker = speakers.value.find((candidate) => candidate.id === draft.speaker) ?? null;
  const tv = appleTvs.value.find((candidate) => candidate.id === draft.tv) ?? null;
  const here = room?.name ?? 'this room';

  return (
    <div class="screen screen-enter room-setup">
      <header class="room-setup-head">
        <Pressable class="room-setup-close" onPress={close} ariaLabel="Cancel the setup">
          <Icon name="close" size="1.2rem" weight={2.2} />
          <span>Cancel</span>
        </Pressable>
        <ol class="room-setup-steps" aria-label="Steps">
          {steps.map((name, i) => (
            <li
              key={name}
              class="room-setup-dot"
              data-state={i < index ? 'done' : i === index ? 'now' : 'next'}
              aria-current={i === index ? 'step' : undefined}
            >
              <span class="room-setup-dot-mark">
                {i < index ? <Icon name="check" size="0.9rem" weight={2.6} /> : i + 1}
              </span>
              <span class="room-setup-dot-name">{TITLES[name]}</span>
            </li>
          ))}
        </ol>
        <span class="room-setup-count tnum">Step {index + 1} of {steps.length}</span>
      </header>

      {/* Keyed, so each question arrives at its top and with its own entrance. */}
      <div key={step} class="room-setup-body scroll screen-enter">
        {step === 'room' ? (
          <Question
            title="Which room is this panel in?"
            lead="The panel becomes that room's: what it watches, what it listens to, and its lights along the bottom."
          >
            {w.rooms.length === 0 ? (
              <p class="settings-note">
                There are no rooms in <code>dashboard.yaml</code> yet.
              </p>
            ) : null}
            {w.rooms.map((candidate) => (
              <Choice
                key={candidate.id}
                icon={hasIcon(candidate.icon) ? candidate.icon : 'rooms'}
                label={candidate.name}
                line={partsLine(partsOf(candidate))}
                selected={draft.room === candidate.id}
                onPress={() => set({ room: candidate.id, ...answersFor(candidate.id, w, prefs.peek()) })}
              />
            ))}
          </Question>
        ) : step === 'tv' ? (
          <Question
            title={`Which TV is in ${here}?`}
            lead="Watch is this TV. Your library plays on it, and its remote is on the panel beside whatever is on."
          >
            {appleTvs.value.map((candidate) => (
              <Choice
                key={candidate.id}
                icon="tv"
                label={candidate.name}
                line={candidate.paired ? appleTvStatus(candidate).text : 'Not paired yet. You can pair it from the remote afterwards.'}
                tag={candidate.id === tvGuess ? 'Same name as the room' : undefined}
                selected={draft.tv === candidate.id}
                onPress={() => set({ tv: candidate.id })}
              />
            ))}
            <Choice
              icon="close"
              label="No TV in this room"
              line="The panel will not offer Watch."
              selected={draft.tv === null}
              onPress={() => set({ tv: null, tvSound: false })}
            />
          </Question>
        ) : step === 'sound' ? (
          <Question
            title={`What does ${here} listen on?`}
            lead="Listen is this speaker: what is playing on it, and the way to play something else."
          >
            {speakers.value.map((candidate) => (
              <Choice
                key={candidate.id}
                icon="speaker"
                label={candidate.name}
                line={
                  candidate.state === 'playing' && candidate.media?.title
                    ? `Playing ${candidate.media.title}`
                    : candidate.available ? 'Ready' : 'Unavailable'
                }
                tag={candidate.id === speakerGuess ? 'Same name as the room' : undefined}
                selected={draft.speaker === candidate.id}
                onPress={() => set({ speaker: candidate.id })}
              />
            ))}
            <Choice
              icon="close"
              label="No speaker in this room"
              line="The panel will not offer Listen."
              selected={draft.speaker === null}
              onPress={() => set({ speaker: null, tvSound: false })}
            />
            {tv && speaker ? (
              <>
                <h2 class="room-setup-sub">And the TV's sound?</h2>
                <Choice
                  icon="volume"
                  label={`${tv.name} is heard through ${speaker.name}`}
                  line={
                    draft.tvSound
                      ? 'The remote\'s volume keys turn this speaker up and down, and show its level.'
                      : 'Turn this on for a soundbar. Left off, the volume keys go to the TV.'
                  }
                  check
                  selected={draft.tvSound}
                  onPress={() => set({ tvSound: !draft.tvSound })}
                />
              </>
            ) : null}
          </Question>
        ) : step === 'scenes' ? (
          <Question
            title="Which scenes go on the bar?"
            lead={`One press each, along the bottom of the panel whatever else is on. Up to ${ROOM_SCENES_MAX}.`}
          >
            {offered.map((ref) => {
              const on = draft.scenes.includes(ref.entity);
              const own = room?.entities.some((entry) => entry.entity === ref.entity) === true;
              return (
                <Choice
                  key={ref.entity}
                  icon={ref.entity.startsWith('script.') ? 'script' : 'scene'}
                  label={sceneName(ref.entity, ref.name)}
                  line={own ? `In ${here}` : 'From Home'}
                  check
                  selected={on}
                  disabled={!on && draft.scenes.length >= ROOM_SCENES_MAX}
                  onPress={() =>
                    set({
                      // Kept in the order they are offered, so the bar does
                      // not depend on the order they happened to be pressed.
                      scenes: offered
                        .map((candidate) => candidate.entity)
                        .filter((id) => (id === ref.entity ? !on : draft.scenes.includes(id))),
                    })
                  }
                />
              );
            })}
          </Question>
        ) : step === 'idle' ? (
          <Question
            title="What should it show when nobody is using it?"
            lead="After a few minutes untouched the panel goes idle. A touch brings the room straight back."
          >
            {IDLE.map((option) => (
              <Choice
                key={option.value}
                icon={option.icon}
                label={option.label}
                line={option.line}
                selected={draft.idle === option.value}
                onPress={() => set({ idle: option.value })}
              />
            ))}
          </Question>
        ) : (
          <Question
            title={editing ? `${here}, as it will be` : `${here} is ready to go`}
            lead="This is everything the panel will do. Press a line to change it."
          >
            <div class="rows">
              <Line label="Room" value={here} onPress={() => go('room')} />
              {steps.includes('tv') ? (
                <Line
                  label="Watch"
                  value={tv ? `On ${tv.name}, with its remote` : 'Not offered: no TV in this room'}
                  onPress={() => go('tv')}
                />
              ) : null}
              {steps.includes('sound') ? (
                <Line
                  label="Listen"
                  value={
                    speaker
                      ? tv && draft.tvSound ? `On ${speaker.name}, which the TV is heard through too` : `On ${speaker.name}`
                      : 'Not offered: no speaker in this room'
                  }
                  onPress={() => go('sound')}
                />
              ) : null}
              <Line label="Along the bottom" value={room ? partsLine({ ...partsOf(room), scenes: [] }) : ''} />
              {steps.includes('scenes') ? (
                <Line
                  label="Scenes"
                  value={
                    draft.scenes.length
                      ? draft.scenes
                        .map((id) => sceneName(id, offered.find((ref) => ref.entity === id)?.name))
                        .join(', ')
                      : 'None'
                  }
                  onPress={() => go('scenes')}
                />
              ) : null}
              <Line
                label="When idle"
                value={IDLE.find((option) => option.value === draft.idle)?.label ?? draft.idle}
                onPress={() => go('idle')}
              />
            </div>

            {steps.includes('tv') && steps.includes('sound') ? null : (
              <p class="settings-note">
                {!steps.includes('tv') ? (
                  <>
                    No Apple TV is set up, so there is no Watch yet. Add one under{' '}
                    <strong>Settings › Devices</strong> and run this again.{' '}
                  </>
                ) : null}
                {!steps.includes('sound') ? (
                  <>No Sonos speaker was found, so there is no Listen yet. It appears here once one is.</>
                ) : null}
              </p>
            )}

            <h2 class="room-setup-sub">One last thing</h2>
            <Choice
              icon="lock"
              label="Hide Settings on this panel"
              line="Nobody passing can change it. Hold the top right corner for two seconds to bring Settings back."
              check
              selected={draft.hideSettings}
              onPress={() => set({ hideSettings: !draft.hideSettings })}
            />
          </Question>
        )}
      </div>

      <footer class="room-setup-foot">
        <Pressable
          class="room-setup-back"
          onPress={() => (index === 0 ? close() : go(steps[index - 1]))}
          ariaLabel={index === 0 ? 'Cancel' : 'Back'}
        >
          <Icon name="chevronLeft" size="1.2rem" weight={2.2} />
          <span>{index === 0 ? 'Cancel' : 'Back'}</span>
        </Pressable>
        <span class="room-setup-note">
          {step === 'finish'
            ? isSetup() ? 'Then press Save to panel.' : 'The panel changes when you press this.'
            : blocked ? 'Choose a room to carry on.' : 'Nothing changes until the last step.'}
        </span>
        {step === 'finish' ? (
          <Pressable class="room-setup-next" onPress={finish} disabled={blocked} ariaLabel="Finish the setup">
            <Icon name="check" size="1.2rem" weight={2.4} />
            <span>{editing ? 'Save changes' : 'Turn on room mode'}</span>
          </Pressable>
        ) : (
          <Pressable
            class="room-setup-next"
            onPress={() => go(steps[index + 1])}
            disabled={blocked}
            ariaLabel="Next"
          >
            <span>Next</span>
            <Icon name="chevronRight" size="1.2rem" weight={2.2} />
          </Pressable>
        )}
      </footer>
    </div>
  );
}

function Question({ title, lead, children }: { title: string; lead: string; children?: ComponentChildren }) {
  return (
    <div class="room-setup-question">
      <h1 class="room-setup-title">{title}</h1>
      <p class="room-setup-lead">{lead}</p>
      <div class="room-setup-choices">{children}</div>
    </div>
  );
}

/**
 * One answer. A row the width of the question, because it is pressed from
 * arm's length; the mark at its end is a dot for "this one" and a tick for
 * "this one too".
 */
function Choice({ icon, label, line, tag, selected, check = false, disabled, onPress }: {
  icon: string;
  label: string;
  line: string;
  /** Why this one arrived chosen. */
  tag?: string;
  selected: boolean;
  /** One of several that can all be on, rather than one of a set. */
  check?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      as="div"
      class={selected ? 'room-choice p-lg is-selected' : 'room-choice p-lg'}
      onPress={onPress}
      disabled={disabled}
      ariaPressed={selected}
      ariaLabel={`${label}. ${line}`}
    >
      <span class="room-choice-icon"><Icon name={icon} size="1.5rem" weight={1.7} /></span>
      <span class="room-choice-text">
        <span class="room-choice-label">
          <strong class="truncate">{label}</strong>
          {tag ? <span class="room-choice-tag">{tag}</span> : null}
        </span>
        <span class="room-choice-line">{line}</span>
      </span>
      <span class="room-choice-mark" data-check={check ? '' : undefined}>
        {selected ? <Icon name="check" size="1rem" weight={2.8} /> : null}
      </span>
    </Pressable>
  );
}

/** A line of the summary, which is also the way back to its question. */
function Line({ label, value, onPress }: { label: string; value: string; onPress?: () => void }) {
  const inner = (
    <>
      <span class="rows-key">{label}</span>
      <span class="rows-val room-line-val">{value}</span>
      {onPress ? <Icon name="chevronRight" size="1.1rem" weight={2.2} /> : null}
    </>
  );
  return onPress ? (
    <Pressable as="div" class="rows-row room-row" onPress={onPress} ariaLabel={`${label}: ${value}. Change`}>
      {inner}
    </Pressable>
  ) : (
    <div class="rows-row room-row">{inner}</div>
  );
}
