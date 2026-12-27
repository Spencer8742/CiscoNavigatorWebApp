import { computed, effect, signal } from '@preact/signals';
import { homeConfig } from '~/config/index.ts';
import { describe } from '~/domains/registry.ts';
import { appleTvCommand, plexControl } from '~/net/socket.ts';
import * as act from '~/state/actions.ts';
import { appleTvsById } from '~/state/controls.ts';
import { entity, peekEntity } from '~/state/entities.ts';
import { plexHome, plexPlayersById } from '~/state/plex.ts';
import {
  activityOf,
  partsOf,
  scenesShown,
  type RoomActivity,
  type RoomAsk,
  type RoomParts,
} from '~/state/room-plan.ts';
import { speakers, type DescribedEntity, type SpeakerInfo } from '~/state/selectors.ts';
import { prefs, revealed, roomModeRoom, screensaverActive } from '~/state/ui.ts';
import type { AppleTvState, PlexPlayerState } from '@shared/protocol.ts';

/**
 * Room mode: a panel that is one room's.
 *
 * An ordinary panel is a set of pages, and using it starts with knowing
 * which page a thing is on: the film is on Plex, the remote is on Apple TV,
 * the music is on Media and the lamp is under Rooms. That is the right shape
 * for whoever set the house up and the wrong one for whoever is sitting on
 * the sofa, who has one question — what am I doing in here — and two
 * answers to it.
 *
 * So a panel in room mode has one screen (screens/Room.tsx). It asks **Watch
 * or Listen**, and the answer is the whole of that thing: Watch is the
 * library and the remote together, because to somebody choosing a film the
 * Apple TV is not a second device, it is the television. Under whichever it
 * is showing, always, is the room itself: its lights, its scenes, its blinds
 * and its heating, because nobody stops wanting the lamp off when a film
 * starts.
 *
 * Nothing in the room is new. The television is the panel's Plex room
 * (`plexRoom`, state/plex.ts), its sound is `plexSound`, the idle screen is
 * the idle screen. Room mode says which room, and puts what the panel
 * already had for it on one screen.
 *
 * Everything here is derived. The one thing kept is `roomAsk`, and it is not
 * stored: what somebody wanted from a panel an hour ago is not what the room
 * is doing now.
 */

/** The room's entities, sorted into what the screen does with each. */
export const roomParts = computed<RoomParts>(() => partsOf(roomModeRoom.value));

/* ── The television ───────────────────────────────────────────────────── */

/**
 * Where this room watches things: `atv:<id>` or `plex:<machine id>`, or null
 * for a room with no television.
 *
 * `plexHome` itself, which in room mode is exactly what the setup chose and
 * never a guess (see there). One name for it, so the room and Plex's own
 * Play key cannot disagree about which television is meant.
 */
export const roomTarget = computed<string | null>(() => (roomModeRoom.value ? plexHome.value : null));

/** The room's Apple TV, when what it watches on is one: the thing the remote drives. */
export const roomTv = computed<AppleTvState | null>(() => {
  const target = roomTarget.value;
  if (!target?.startsWith('atv:')) return null;
  return appleTvsById.value.get(target.slice(4)) ?? null;
});

/** Plex's own account of the room's television: what is playing on it, if Plex is. */
export const roomPlex = computed<PlexPlayerState | null>(() => {
  const target = roomTarget.value;
  return target ? (plexPlayersById.value.get(target) ?? null) : null;
});

/* ── The speaker ──────────────────────────────────────────────────────── */

/** The speaker the room listens on, while the household still has it. */
export const roomSpeaker = computed<SpeakerInfo | null>(() => {
  if (!roomModeRoom.value) return null;
  const id = prefs.value.roomSpeaker;
  return id === null ? null : (speakers.value.find((speaker) => speaker.id === id) ?? null);
});

/**
 * The speaker the television is heard through, when the room knows.
 *
 * `plexSound`, looked up. The remote's volume keys turn this up and down
 * rather than asking the Apple TV to, which only reaches a television that
 * is doing its own sound.
 */
export const roomTvSound = computed<SpeakerInfo | null>(() => {
  if (!roomModeRoom.value) return null;
  const id = prefs.value.plexSound;
  return id === null ? null : (speakers.value.find((speaker) => speaker.id === id) ?? null);
});

/* ── What the room is doing ───────────────────────────────────────────── */

/**
 * What somebody asked this panel to show.
 *
 * `auto` is "what the room is doing", and it is where the panel returns
 * every time it goes idle: see the effect at the foot of this file.
 */
export const roomAsk = signal<RoomAsk>('auto');

/** Whether the room's television is on at all: playing, paused, or on its home screen. */
export const roomTvOn = computed<boolean>(() => {
  if (roomPlex.value?.playing) return true;
  const tv = roomTv.value;
  return tv !== null && tv.reachable && tv.power === 'on';
});

/** Which of the three the stage is showing. See `activityOf` for the order. */
export const roomActivity = computed<RoomActivity>(() => {
  const tv = roomTv.value;
  const playing = roomPlex.value?.playing ?? null;
  const speaker = roomSpeaker.value;
  return activityOf(roomAsk.value, {
    hasTv: roomTarget.value !== null,
    hasSpeaker: speaker !== null,
    tvPlaying:
      (playing !== null && playing.state !== 'paused') ||
      (tv !== null && tv.reachable && tv.power === 'on' && tv.playback === 'playing'),
    tvOn: roomTvOn.value,
    speakerPlaying: speaker?.state === 'playing',
    tvThroughSpeaker: speaker !== null && prefs.value.plexSound === speaker.id,
  });
});

/* ── The bar ──────────────────────────────────────────────────────────── */

function described(ref: { entity: string; name?: string }): DescribedEntity {
  return { ...describe(entity(ref.entity).value, ref.entity, ref.name), id: ref.entity };
}

/** Everything in the room that is controlled rather than run, as tiles. */
export const roomControls = computed<DescribedEntity[]>(() => roomParts.value.controls.map(described));

/** The scenes on the bar: the ones chosen in the setup, or the panel's own pick. */
export const roomScenes = computed<DescribedEntity[]>(() =>
  scenesShown(prefs.value.roomScenes, roomModeRoom.value, homeConfig.value.scenes).map(described),
);

/** How many of the room's lights there are, and how many are on. */
export const roomLights = computed<{ total: number; on: number }>(() => {
  const lights = roomParts.value.lights;
  let on = 0;
  for (const id of lights) if (entity(id).value?.s === 'on') on += 1;
  return { total: lights.length, on };
});

/**
 * Whether anything is left running: a light, a switch or a fan on, music
 * playing, the television on. What "Everything off" would have to do.
 */
export const roomRunning = computed<boolean>(() => {
  if (roomParts.value.switched.some((id) => entity(id).value?.s === 'on')) return true;
  return roomSpeaker.value?.state === 'playing' || roomTvOn.value;
});

/**
 * Turn the room's television on or off.
 *
 * Off stops the film first. A film left playing on a television that has
 * gone to sleep is found tomorrow an hour further on, and "off" from the
 * sofa means "I have stopped watching".
 */
export function roomTvPower(on: boolean): void {
  const tv = roomTv.peek();
  if (!on) {
    const target = roomTarget.peek();
    if (target && roomPlex.peek()?.playing) plexControl(target, 'stop');
  }
  if (tv) appleTvCommand(tv.id, on ? 'power_on' : 'power_off');
}

/**
 * Leave the room: lights, switches and fans off, the music paused, the
 * television off.
 *
 * Not the blinds and not the heating. Those are how the room is, not
 * something left on in it, and a key that closed the curtains every time
 * somebody went to bed would be used once.
 */
export function roomEverythingOff(): void {
  for (const id of roomParts.peek().switched) {
    if (peekEntity(id)?.s === 'on') act.toggle(id);
  }

  const speaker = roomSpeaker.peek();
  if (speaker?.state === 'playing') act.mediaSetPlaying(speaker.id, false);

  if (roomTvOn.peek()) roomTvPower(false);

  roomAsk.value = 'auto';
}

/*
 * Left alone, the panel goes back to being the room's.
 *
 * Two things are undone when the idle screen comes up. What was asked for
 * ("Do something else", an hour ago) is forgotten, so that whoever walks in
 * next is shown what the room is doing rather than where the last person
 * left the panel. And Settings, if the corner had been held to bring it
 * back, is put away again: on a panel given to a room, a way into the setup
 * that stays open until the next reload is a way in that is open all week.
 * `showSettings` is not touched, so a panel that keeps Settings keeps it.
 */
effect(() => {
  if (!screensaverActive.value || !roomModeRoom.peek()) return;
  roomAsk.value = 'auto';
  revealed.value = false;
});
