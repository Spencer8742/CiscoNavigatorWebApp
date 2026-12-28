import type { EntityRef, RoomConfig } from '@shared/config.ts';
import { ROOM_LIMITS, type RoomEdit, type RoomEntityChoice } from '@shared/protocol.ts';
import { nameWords } from '~/state/room-plan.ts';

/**
 * Editing a room from Settings, the parts of it that are only arithmetic.
 *
 * The editor (components/RoomEditor.tsx) holds a draft of one room and a
 * list of what Home Assistant has, and everything it shows is worked out
 * from those two: which things to offer, in what order, under which
 * heading, and whether there is anything to save. Kept here with nothing
 * imported that needs a socket or a signal, like state/room-plan.ts, so it
 * can be tested as plain functions.
 */

/** A room being edited: what will be saved, and nothing that is not. */
export interface RoomEditDraft {
  name: string;
  icon: string;
  entities: EntityRef[];
}

/** The icons a room is offered. Any other icon the file gave a room is kept, and shown first. */
export const ROOM_ICONS = ['rooms', 'sofa', 'kitchen', 'bed', 'bath', 'office', 'film', 'tree', 'door'] as const;

/**
 * A room's icon from its name, for a room that is being named: the editor
 * follows the name until an icon is chosen by hand.
 */
const ICON_WORDS: [string, readonly string[]][] = [
  // Before the bedroom: a guest bathroom is a bathroom.
  ['bath', ['bathroom', 'bath', 'shower', 'ensuite', 'toilet', 'wc']],
  ['kitchen', ['kitchen', 'pantry', 'dining', 'diner', 'utility', 'laundry']],
  ['bed', ['bedroom', 'bed', 'nursery', 'guest']],
  ['office', ['office', 'study', 'studio', 'workshop', 'desk', 'den']],
  ['film', ['tv', 'cinema', 'theater', 'theatre', 'media', 'snug', 'games', 'gaming']],
  ['tree', ['garden', 'patio', 'outside', 'outdoor', 'outdoors', 'yard', 'porch', 'deck', 'terrace', 'balcony']],
  ['sofa', ['living', 'lounge', 'sitting', 'family', 'front']],
  ['door', ['hall', 'hallway', 'landing', 'entrance', 'entry', 'stairs', 'garage']],
];

export function iconFor(name: string): string {
  const words = new Set(nameWords(name));
  for (const [icon, any] of ICON_WORDS) if (any.some((word) => words.has(word))) return icon;
  return 'rooms';
}

export function draftOf(room: RoomConfig | null): RoomEditDraft {
  return room
    ? { name: room.name, icon: room.icon, entities: room.entities.map((ref) => ({ ...ref })) }
    : { name: '', icon: 'rooms', entities: [] };
}

/** The draft as it is sent: a tidy name, and each thing's name only where one was given. */
export function editOf(draft: RoomEditDraft): RoomEdit {
  return {
    name: draft.name.trim(),
    icon: draft.icon,
    entities: draft.entities.map((ref) => {
      const name = ref.name?.trim();
      return name ? { entity: ref.entity, name } : { entity: ref.entity };
    }),
  };
}

/** Whether saving `draft` would change `room` at all. A new room always would. */
export function changed(room: RoomConfig | null, draft: RoomEditDraft): boolean {
  if (!room) return true;
  return JSON.stringify(editOf(draftOf(room))) !== JSON.stringify(editOf(draft));
}

/** Why the draft cannot be saved as it is, in a few words, or null when it can. */
export function problemWith(draft: RoomEditDraft): string | null {
  if (!draft.name.trim()) return 'Give the room a name';
  if (draft.entities.length > ROOM_LIMITS.entities) {
    return `A room holds up to ${ROOM_LIMITS.entities} things here`;
  }
  return null;
}

/* ── What to offer ────────────────────────────────────────────────────── */

/** The kinds of thing the list can be narrowed to. */
export interface ChoiceKind {
  id: string;
  label: string;
  domains: readonly string[];
}

export const CHOICE_KINDS: readonly ChoiceKind[] = [
  { id: 'light', label: 'Lights', domains: ['light'] },
  { id: 'switch', label: 'Switches', domains: ['switch', 'input_boolean', 'fan'] },
  { id: 'cover', label: 'Blinds', domains: ['cover'] },
  { id: 'climate', label: 'Heating', domains: ['climate'] },
  { id: 'media', label: 'Speakers & TVs', domains: ['media_player'] },
  { id: 'scene', label: 'Scenes', domains: ['scene', 'script', 'automation'] },
  { id: 'sensor', label: 'Sensors', domains: ['sensor', 'binary_sensor'] },
];

export function domainOf(entity: string): string {
  const dot = entity.indexOf('.');
  return dot === -1 ? '' : entity.slice(0, dot);
}

/** The kind a thing is listed under, or null for the few that have none (a helper, a lock). */
export function kindOf(entity: string): ChoiceKind | null {
  const domain = domainOf(entity);
  return CHOICE_KINDS.find((kind) => kind.domains.includes(domain)) ?? null;
}

/**
 * The Home Assistant area that is this room, when one of them plainly is:
 * the area called what the room is called. `Living Room`, `living_room` and
 * `Living room` are one name.
 */
export function areaFor(name: string, choices: readonly RoomEntityChoice[]): string | null {
  const ours = nameWords(name).join(' ');
  if (!ours) return null;
  for (const choice of choices) {
    if (choice.area !== null && nameWords(choice.area).join(' ') === ours) return choice.area;
  }
  return null;
}

/** Every area that has something in it to offer, in name order, with how many things. */
export function areasOf(choices: readonly RoomEntityChoice[]): { area: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const choice of choices) {
    if (choice.area !== null) counts.set(choice.area, (counts.get(choice.area) ?? 0) + 1);
  }
  return [...counts]
    .map(([area, count]) => ({ area, count }))
    .sort((a, b) => a.area.localeCompare(b.area));
}

/**
 * What a room started from an area is given: the things in it that a room's
 * screen is for. Its lights, switches, blinds, heating and speakers — and
 * not its sensors and automations, which are a longer list that somebody
 * should choose from rather than be handed.
 */
const STARTS_WITH = new Set(['light', 'switch', 'fan', 'cover', 'climate', 'media_player']);

export function startFrom(area: string, choices: readonly RoomEntityChoice[]): EntityRef[] {
  return choices
    .filter((choice) => choice.area === area && STARTS_WITH.has(domainOf(choice.entity)))
    .slice(0, ROOM_LIMITS.entities)
    .map((choice) => ({ entity: choice.entity }));
}

/** Whether every word typed is somewhere in the thing's name, its id or its area. */
function matches(choice: RoomEntityChoice, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const text = `${choice.name} ${choice.entity} ${choice.area ?? ''}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

export interface ChoiceFilter {
  /** What was typed. */
  query: string;
  /** A `ChoiceKind` id, or null for every kind. */
  kind: string | null;
  /** Only this Home Assistant area, or null for anywhere. */
  area: string | null;
}

export interface OfferedChoices {
  /** What to list, best first. */
  list: RoomEntityChoice[];
  /** How many of them are this room's by name or by area: they lead the list. */
  likely: number;
  /** How many matched before the list was cut to `limit`. */
  total: number;
}

/**
 * What to offer for a room: everything not in it already that passes the
 * filter, with the things that are plainly this room's first.
 *
 * "Plainly this room's" is the same idea the room-mode setup works from
 * (state/room-plan.ts): a house's things are named after its rooms. A thing
 * leads the list when it is in the Home Assistant area with the room's name,
 * or when the room's name is in its own — `Kitchen Ceiling`,
 * `light.kitchen_island`. The rest follow in name order.
 *
 * Cut to `limit`: a house has hundreds of entities and a wall panel draws
 * every row it is given. Typing narrows it faster than scrolling would.
 */
export function offer(
  choices: readonly RoomEntityChoice[],
  draft: RoomEditDraft,
  filter: ChoiceFilter,
  limit = 60,
): OfferedChoices {
  const here = new Set(draft.entities.map((ref) => ref.entity));
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  const kind = CHOICE_KINDS.find((candidate) => candidate.id === filter.kind) ?? null;
  const room = nameWords(draft.name).join(' ');
  const roomArea = areaFor(draft.name, choices);

  const isLikely = (choice: RoomEntityChoice): boolean => {
    if (roomArea !== null && choice.area === roomArea) return true;
    if (!room) return false;
    const named = ` ${nameWords(choice.name).join(' ')} `;
    const id = ` ${nameWords(choice.entity.slice(choice.entity.indexOf('.') + 1)).join(' ')} `;
    return named.includes(` ${room} `) || id.includes(` ${room} `);
  };

  const likely: RoomEntityChoice[] = [];
  const rest: RoomEntityChoice[] = [];
  for (const choice of choices) {
    if (here.has(choice.entity)) continue;
    if (kind && !kind.domains.includes(domainOf(choice.entity))) continue;
    if (filter.area !== null && choice.area !== filter.area) continue;
    if (!matches(choice, words)) continue;
    (isLikely(choice) ? likely : rest).push(choice);
  }
  const all = [...likely, ...rest];
  return { list: all.slice(0, limit), likely: Math.min(likely.length, limit), total: all.length };
}

/* ── Changing the draft ───────────────────────────────────────────────── */

export function withEntity(draft: RoomEditDraft, entity: string): RoomEditDraft {
  if (draft.entities.some((ref) => ref.entity === entity)) return draft;
  return { ...draft, entities: [...draft.entities, { entity }] };
}

export function withoutEntity(draft: RoomEditDraft, entity: string): RoomEditDraft {
  return { ...draft, entities: draft.entities.filter((ref) => ref.entity !== entity) };
}

/** Call a thing something else in this room; an empty name goes back to Home Assistant's own. */
export function withEntityName(draft: RoomEditDraft, entity: string, name: string): RoomEditDraft {
  const clean = name.trim();
  return {
    ...draft,
    entities: draft.entities.map((ref) =>
      ref.entity !== entity ? ref : clean ? { entity, name: clean } : { entity },
    ),
  };
}

/** Move a thing one place up (`-1`) or down (`1`) in the room. */
export function moved<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const to = index + by;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(index, 1);
  next.splice(to, 0, item as T);
  return next;
}
