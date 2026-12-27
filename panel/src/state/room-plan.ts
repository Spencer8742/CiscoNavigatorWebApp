import type { EntityRef, RoomConfig } from '@shared/config.ts';
import { ROOM_SCENES_MAX, type PanelPrefs } from '@shared/protocol.ts';

/**
 * Room mode, the parts of it that are only arithmetic.
 *
 * A panel in room mode is one room's (state/room.ts). Three questions get it
 * there, and all three are answered from names and lists rather than from
 * anything live, so they are kept here with nothing imported that needs a
 * socket or a signal and can be tested as plain functions:
 *
 *  - **which things are this room's** (`guessFor`). The Apple TV, the
 *    speaker and the room are named three times over, in three places, by
 *    somebody who was thinking of the same room each time. The setup starts
 *    from that, so that for most rooms every step arrives already answered.
 *  - **what the room has** (`partsOf`, `scenesOffered`, `scenesShown`): its
 *    lights, its blinds, its heating and the scenes that belong on its bar.
 *  - **what the room is doing** (`activityOf`): watching, listening, or
 *    nothing yet. The panel follows the room rather than a page somebody
 *    left it on.
 */

/* ── Names ────────────────────────────────────────────────────────────── */

/** `Living Room`, `living_room` and `living-room` are one name. */
export function nameWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** Whether `words` starts with every word of `prefix`, in order. */
function startsWith(words: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length > 0 && prefix.length <= words.length && prefix.every((word, i) => words[i] === word);
}

export interface Named {
  id: string;
  name: string;
}

/**
 * How surely a thing called `candidate` belongs to a room called `room`.
 *
 *  - 3: the same name. `Living Room` and the Apple TV `living-room`.
 *  - 2: the room's name and then something. `Living Room Arc`.
 *  - 1: the room's name with something in front of or around it, or the
 *    thing's name inside the room's. `Sonos Living Room`; `Lounge` for a
 *    room called `Lounge and Diner`.
 *  - 0: nothing in common that means anything.
 *
 * Either the id or the name will do for each side, because which one a
 * person wrote carefully differs: a room's id is typed into YAML and an
 * Apple TV's name is whatever it was called the day it came out of the box.
 */
export function nameScore(room: Named, candidate: Named): number {
  let best = 0;
  for (const ours of [nameWords(room.name), nameWords(room.id)]) {
    if (ours.length === 0) continue;
    for (const theirs of [nameWords(candidate.name), nameWords(candidate.id)]) {
      if (theirs.length === 0) continue;
      const score =
        ours.join(' ') === theirs.join(' ')
          ? 3
          : startsWith(theirs, ours)
            ? 2
            : ` ${theirs.join(' ')} `.includes(` ${ours.join(' ')} `) ||
                ` ${ours.join(' ')} `.includes(` ${theirs.join(' ')} `)
              ? 1
              : 0;
      if (score > best) best = score;
    }
  }
  return best;
}

/**
 * The one of `candidates` that is this room's, or null when none is or two
 * are equally likely.
 *
 * Null for a tie on purpose. Two speakers called `Living Room Left` and
 * `Living Room Right` are both plausibly the room's, and picking the first
 * would be a guess presented as an answer: the step asks instead.
 */
export function guessFor<T extends Named>(room: Named, candidates: readonly T[]): T | null {
  let best: T | null = null;
  let bestScore = 0;
  let tied = false;
  for (const candidate of candidates) {
    const score = nameScore(room, candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
      tied = false;
    } else if (score === bestScore && score > 0) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/* ── What a room has ──────────────────────────────────────────────────── */

function domainOf(entityId: string): string {
  const dot = entityId.indexOf('.');
  return dot === -1 ? '' : entityId.slice(0, dot);
}

const SCENE_DOMAINS = new Set(['scene', 'script']);

/** Whether an entity is something to run rather than something to control. */
export function isScene(entityId: string): boolean {
  return SCENE_DOMAINS.has(domainOf(entityId));
}

/** Domains that "everything off" turns off: what is left running when a room is left. */
const SWITCHED_OFF = new Set(['light', 'switch', 'fan']);

export interface RoomParts {
  /** Every `light.*` in the room. */
  lights: string[];
  /** Every `cover.*`: blinds, curtains, shutters. */
  covers: string[];
  /** The room's thermostat: its first `climate.*`. */
  climate: string | null;
  /** What "everything off" switches off: lights, switches and fans. */
  switched: string[];
  /** Everything that is controlled rather than run: the room's tiles. */
  controls: EntityRef[];
  /** The room's own scenes and scripts. */
  scenes: EntityRef[];
}

/** Sort a room's entities into what the room screen does with each. */
export function partsOf(room: RoomConfig | null): RoomParts {
  const parts: RoomParts = { lights: [], covers: [], climate: null, switched: [], controls: [], scenes: [] };
  if (!room) return parts;
  for (const ref of room.entities) {
    const domain = domainOf(ref.entity);
    if (SCENE_DOMAINS.has(domain)) {
      parts.scenes.push(ref);
      continue;
    }
    parts.controls.push(ref);
    if (domain === 'light') parts.lights.push(ref.entity);
    if (domain === 'cover') parts.covers.push(ref.entity);
    if (domain === 'climate' && parts.climate === null) parts.climate = ref.entity;
    if (SWITCHED_OFF.has(domain)) parts.switched.push(ref.entity);
  }
  return parts;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * A room in a line, for the list of rooms to choose from: "6 lights · 2
 * blinds · Heating · 3 scenes". What a room is given is what is on its
 * panel, so this is the step saying what the answer will get you.
 */
export function partsLine(parts: RoomParts): string {
  const others = parts.controls.length - parts.lights.length - parts.covers.length - (parts.climate ? 1 : 0);
  const bits = [
    parts.lights.length ? count(parts.lights.length, 'light', 'lights') : null,
    parts.covers.length ? count(parts.covers.length, 'blind', 'blinds') : null,
    parts.climate ? 'Heating' : null,
    others > 0 ? count(others, 'other control', 'other controls') : null,
    parts.scenes.length ? count(parts.scenes.length, 'scene', 'scenes') : null,
  ].filter((bit): bit is string => bit !== null);
  return bits.length ? bits.join(' · ') : 'Nothing in this room yet';
}

/**
 * Every scene that could go on a room's bar: the room's own first, then the
 * house's (`home.scenes`), each once.
 */
export function scenesOffered(room: RoomConfig | null, house: readonly EntityRef[]): EntityRef[] {
  const out: EntityRef[] = [];
  const seen = new Set<string>();
  for (const ref of [...partsOf(room).scenes, ...house]) {
    if (!isScene(ref.entity) || seen.has(ref.entity)) continue;
    seen.add(ref.entity);
    out.push(ref);
  }
  return out;
}

/** How many of the house's scenes a room is given when it has none of its own. */
const HOUSE_SCENES_BY_DEFAULT = 4;

/**
 * The scenes a room's bar starts with, before anybody has chosen.
 *
 * The room's own, because somebody put them in that room. A room with none
 * borrows the first few of the house's instead: an empty bar on a panel
 * whose whole point is the room would look like something had failed, and
 * the first scenes on Home are the ones a house actually uses.
 */
export function scenesByDefault(room: RoomConfig | null, house: readonly EntityRef[]): string[] {
  const own = partsOf(room).scenes.map((ref) => ref.entity);
  const picked = own.length ? own : scenesOffered(room, house).slice(0, HOUSE_SCENES_BY_DEFAULT).map((ref) => ref.entity);
  return picked.slice(0, ROOM_SCENES_MAX);
}

/**
 * The scenes on the bar, in the order they were chosen.
 *
 * A scene that has since left the config is dropped rather than drawn as a
 * key that does nothing. `chosen === null` is "the panel's choice".
 */
export function scenesShown(
  chosen: readonly string[] | null,
  room: RoomConfig | null,
  house: readonly EntityRef[],
): EntityRef[] {
  const offered = scenesOffered(room, house);
  const ids = chosen ?? scenesByDefault(room, house);
  const out: EntityRef[] = [];
  for (const id of ids) {
    const ref = offered.find((candidate) => candidate.entity === id);
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out.slice(0, ROOM_SCENES_MAX);
}

/* ── What the room is doing ───────────────────────────────────────────── */

/** What the stage of a room-mode panel is showing. */
export type RoomActivity = 'choose' | 'watch' | 'listen';

/**
 * What somebody asked the panel for: one of the three, or `auto` for "show
 * me what the room is doing", which is where every panel starts and where
 * it goes back to when it has been left alone.
 */
export type RoomAsk = RoomActivity | 'auto';

export interface RoomFacts {
  /** The room has a television this panel can drive or play to. */
  hasTv: boolean;
  /** The room has a speaker to listen on. */
  hasSpeaker: boolean;
  /** Something is playing on the television right now, not paused. */
  tvPlaying: boolean;
  /** The television is on: playing, paused, or sitting on its home screen. */
  tvOn: boolean;
  /** The speaker is playing. */
  speakerPlaying: boolean;
  /** The television is heard through the speaker (`plexSound`). */
  tvThroughSpeaker: boolean;
}

/**
 * Which of the three the stage shows.
 *
 * Asked for something, the panel shows it, for as long as the room can still
 * do it: Watch on a room whose television has since been taken out of the
 * config falls through to the room as it now is.
 *
 * Left to itself it follows the room, in the order a person standing in it
 * would name what is happening:
 *
 *  1. a film is running, so this is the remote;
 *  2. music is playing, so this is the music. Unless the "music" is the
 *     television: a soundbar says it is playing whenever the TV is on, and a
 *     panel that answered a paused film with the soundbar's volume would be
 *     showing the wrong half of the same thing;
 *  3. the television is on but nothing is running, so somebody is about to
 *     choose something;
 *  4. nothing is on, and the panel asks.
 *
 * A room with only one of the two has nothing to ask, and goes straight to
 * the one it has.
 */
export function activityOf(ask: RoomAsk, facts: RoomFacts): RoomActivity {
  if (ask === 'watch' && facts.hasTv) return 'watch';
  if (ask === 'listen' && facts.hasSpeaker) return 'listen';
  if (ask === 'choose' && facts.hasTv && facts.hasSpeaker) return 'choose';

  if (facts.hasTv && facts.tvPlaying) return 'watch';
  const music = facts.hasSpeaker && facts.speakerPlaying && !(facts.tvThroughSpeaker && facts.tvOn);
  if (music) return 'listen';
  if (facts.hasTv && facts.tvOn) return 'watch';

  if (facts.hasTv && !facts.hasSpeaker) return 'watch';
  if (facts.hasSpeaker && !facts.hasTv) return 'listen';
  return 'choose';
}

/* ── Setting a room up ────────────────────────────────────────────────── */

/** The steps of the setup, in order. `room` and `finish` are always there. */
export type RoomStep = 'room' | 'tv' | 'sound' | 'scenes' | 'idle' | 'finish';

export interface RoomChoices {
  /** How many televisions there are to choose from. */
  tvs: number;
  /** How many speakers. */
  speakers: number;
  /** How many scenes the chosen room could have on its bar. */
  scenes: number;
}

/**
 * The steps this house needs.
 *
 * A step with nothing to choose from is left out rather than shown empty: a
 * house with no Sonos is not asked which speaker, and the count at the top
 * ("Step 2 of 4") is of questions that will actually be asked. What was left
 * out is said once, on the last step, with where to add it.
 */
export function stepsFor(choices: RoomChoices): RoomStep[] {
  const steps: RoomStep[] = ['room'];
  if (choices.tvs > 0) steps.push('tv');
  if (choices.speakers > 0) steps.push('sound');
  if (choices.scenes > 0) steps.push('scenes');
  steps.push('idle', 'finish');
  return steps;
}

/**
 * What to store for `shownDevices` so that a room's television is one of
 * the devices its panel has. A panel that shows every device already does;
 * a panel with a list has the television added to it, in config order.
 */
export function devicesWith(
  chosen: readonly string[] | null,
  all: readonly string[],
  tv: string | null,
): string[] | null {
  if (chosen === null || tv === null || chosen.includes(tv)) return chosen === null ? null : [...chosen];
  const next = all.filter((id) => id === tv || chosen.includes(id));
  return next.length === all.length ? null : next;
}

/* ── The answers ──────────────────────────────────────────────────────── */

type IdleScreen = PanelPrefs['screensaverMode'];

/**
 * The setup's answers, while they are still only answers.
 *
 * Nothing is written until the last step. A setup that changed the panel as
 * it went would leave it half in a room whenever somebody was called away at
 * step three, and Back would have to undo things rather than merely go back.
 */
export interface RoomDraft {
  room: string | null;
  /** An Apple TV's config id. Null is "no television in this room". */
  tv: string | null;
  /** A speaker's id. Null is "no speaker in this room". */
  speaker: string | null;
  /** The television is heard through that speaker. */
  tvSound: boolean;
  scenes: string[];
  idle: IdleScreen;
  /** Take Settings off the panel when the setup finishes. */
  hideSettings: boolean;
}

/** What there is to choose from, as plain lists. */
export interface RoomWorld {
  rooms: readonly RoomConfig[];
  tvs: readonly Named[];
  speakers: readonly Named[];
  /** `home.scenes`. */
  house: readonly EntityRef[];
  /** `?panel=`: how the panel was named when it was provisioned. */
  panelId: string | null;
}

/** The settings the setup reads its starting answers from, and writes. */
export type RoomPrefs = Pick<
  PanelPrefs,
  | 'roomMode'
  | 'roomSpeaker'
  | 'roomScenes'
  | 'plexRoom'
  | 'plexSound'
  | 'shownDevices'
  | 'screensaverMode'
  | 'showSettings'
>;

/**
 * The room a panel is most likely in, before anybody has said.
 *
 * The one it is already in; failing that the one named like the panel,
 * which is how a panel provisioned as `?panel=living-room` turns out to
 * know; failing that the only room there is. Otherwise nobody knows, and the
 * first step is a real question.
 */
export function roomGuess(world: RoomWorld, current: string | null): string | null {
  if (current !== null && world.rooms.some((room) => room.id === current)) return current;
  if (world.panelId) {
    const named = guessFor({ id: world.panelId, name: world.panelId }, world.rooms);
    if (named) return named.id;
  }
  return world.rooms.length === 1 ? (world.rooms[0]?.id ?? null) : null;
}

/**
 * Everything after "which room", answered for a room.
 *
 * This is the "sets itself up" of room mode: choose the room and the
 * television, the speaker and the scenes arrive chosen, each step after it a
 * thing to confirm rather than a thing to work out.
 *
 * What the panel was already told comes first, and a name second. A panel
 * being set up again for the room it is in keeps its answers exactly, "no
 * television" included; one whose Plex room or TV speaker was chosen in
 * Settings long ago is believed about those; only then are names compared.
 * A wrong guess costs one press on a step that shows it; nothing is guessed
 * silently.
 */
export function answersFor(
  roomId: string,
  world: RoomWorld,
  prefs: RoomPrefs,
): Pick<RoomDraft, 'tv' | 'speaker' | 'tvSound' | 'scenes'> {
  const room = world.rooms.find((candidate) => candidate.id === roomId) ?? null;
  const again = prefs.roomMode === roomId;
  const hasTv = (id: string | null): id is string => id !== null && world.tvs.some((tv) => tv.id === id);
  const hasSpeaker = (id: string | null): id is string =>
    id !== null && world.speakers.some((speaker) => speaker.id === id);
  const named: Named = room ?? { id: roomId, name: roomId };

  const tv = again
    ? (hasTv(prefs.plexRoom) ? prefs.plexRoom : null)
    : hasTv(prefs.plexRoom)
      ? prefs.plexRoom
      : (guessFor(named, world.tvs)?.id ?? null);

  const speaker = again
    ? (hasSpeaker(prefs.roomSpeaker) ? prefs.roomSpeaker : null)
    : hasSpeaker(prefs.plexSound)
      ? prefs.plexSound
      : (guessFor(named, world.speakers)?.id ?? null);

  const offered = scenesOffered(room, world.house).map((ref) => ref.entity);
  const scenes =
    again && prefs.roomScenes !== null
      ? prefs.roomScenes.filter((id) => offered.includes(id))
      : scenesByDefault(room, world.house);

  return {
    tv,
    speaker,
    // Only ever what was said. A soundbar and a pair of bookshelf speakers
    // have the same kind of name, and the wrong "yes" sends the remote's
    // volume keys to a speaker the film is not coming out of.
    tvSound: tv !== null && speaker !== null && prefs.plexSound === speaker,
    scenes,
  };
}

/** The answers a setup opens with. */
export function firstDraft(world: RoomWorld, prefs: RoomPrefs): RoomDraft {
  const room = roomGuess(world, prefs.roomMode);
  return {
    room,
    ...(room === null ? { tv: null, speaker: null, tvSound: false, scenes: [] } : answersFor(room, world, prefs)),
    idle: prefs.screensaverMode,
    /*
     * A panel being put into a room for the first time is being finished,
     * and a finished panel has no Settings on it; the last step says so and
     * says how to get them back. One already in a room keeps what it has.
     */
    hideSettings: prefs.roomMode === null ? true : !prefs.showSettings,
  };
}

/**
 * The settings a finished setup writes.
 *
 * `plexSound` is only taken off a panel when it was this room's speaker: a
 * television heard through some other speaker, chosen under Plex in
 * Settings, is not something this setup asked about and is left alone.
 */
export function prefsFor(draft: RoomDraft, prefs: RoomPrefs, allTvs: readonly string[]): RoomPrefs {
  const through = draft.tv !== null && draft.speaker !== null && draft.tvSound;
  return {
    roomMode: draft.room,
    plexRoom: draft.tv,
    shownDevices: devicesWith(prefs.shownDevices, allTvs, draft.tv),
    roomSpeaker: draft.speaker,
    plexSound: through
      ? draft.speaker
      : draft.tv !== null && prefs.plexSound !== null && prefs.plexSound === draft.speaker
        ? null
        : prefs.plexSound,
    roomScenes: draft.scenes.slice(0, ROOM_SCENES_MAX),
    screensaverMode: draft.idle,
    showSettings: !draft.hideSettings,
  };
}
