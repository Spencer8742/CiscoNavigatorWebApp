import { cleanRoomEdit, domainOf, fileOnlyDomain, validEntityId } from '~/config/rooms.ts';
import type { EntityRegistry } from '~/ha/registry.ts';
import type { RoomConfig } from '@shared/config.ts';
import {
  REMEMBERED_ID_MAX,
  ROOM_LIMITS,
  type EntityState,
  type RoomEdit,
  type RoomEditResult,
  type RoomEntityChoice,
} from '@shared/protocol.ts';

/**
 * What a room can be given from Settings: the domains the panel knows how to
 * draw (panel/src/domains/registry.ts), less the two that are not a room's.
 * `lock` is the file's to add (config/rooms.ts `fileOnlyDomain`) and
 * `weather` is the Home screen's.
 *
 * Narrower than what dashboard.yaml may name, on purpose: the file can put a
 * `vacuum` or a `number` in a room and get a plain tile for it, but a list
 * to choose from is better for not offering every helper and counter in the
 * house.
 */
const ROOM_DOMAINS: ReadonlySet<string> = new Set([
  'light',
  'switch',
  'input_boolean',
  'fan',
  'cover',
  'climate',
  'media_player',
  'scene',
  'script',
  'automation',
  'sensor',
  'binary_sensor',
  'input_number',
  'input_select',
]);

/**
 * Covers that let somebody in. A blind is a room's; a garage door is the
 * front door by another name, and reaches the dashboard the way a lock does:
 * by being written in dashboard.yaml.
 */
const DOOR_CLASSES: ReadonlySet<unknown> = new Set(['door', 'garage', 'gate']);

/** Whether only dashboard.yaml may put this on the dashboard. */
export function fileOnly(entity: string, state: EntityState | null): boolean {
  if (fileOnlyDomain(entity)) return true;
  return domainOf(entity) === 'cover' && DOOR_CLASSES.has(state?.a['device_class']);
}

export interface RoomEditorDeps {
  /** The rooms in use: dashboard.yaml's with what Settings changed. */
  rooms(): readonly RoomConfig[];
  /** Every entity dashboard.yaml names, anywhere in it. */
  fileEntities(): ReadonlySet<string>;
  /**
   * Everything Home Assistant has, as the backend holds it — not only what
   * is on the dashboard. This is the one reader of that which answers a
   * panel, and it answers with names and nothing else.
   */
  states(): Iterable<EntityState>;
  state(entity: string): EntityState | null;
  /** Areas and what is hidden, as Home Assistant has them; null when it would not say. */
  registry(): Promise<EntityRegistry | null>;
  save(room: string | null, edit: RoomEdit): RoomConfig | string;
  remove(room: string): RoomConfig | string;
  order(rooms: string[]): void;
  reset(): void;
}

/**
 * Rooms, edited from Settings.
 *
 * The rule this keeps is the one config/setup.ts keeps for devices, turned
 * to face Home Assistant: a panel does not get to name an entity and have it
 * put on the dashboard. A thing can be saved into a room when
 *
 *  - it is in that room already (saving a room never has to argue about
 *    what was there), or
 *  - dashboard.yaml names it somewhere, which is what has always put a thing
 *    within a panel's reach, or
 *  - the backend itself holds it from Home Assistant, it is a kind of thing
 *    a room has, and it is not one that only the file may add (`fileOnly`).
 *
 * `entities` lists exactly the last two, so everything the list offers can
 * be saved and nothing else can. The list is names only: no state, no
 * attributes, and nothing of the entities it leaves out.
 *
 * Requests arrive off the wire, so nothing about their shape is assumed.
 */
export class RoomEditor {
  readonly #deps: RoomEditorDeps;

  constructor(deps: RoomEditorDeps) {
    this.#deps = deps;
  }

  /** Answer a request, or throw an Error whose message is for the panel. */
  async handle(raw: unknown): Promise<RoomEditResult> {
    const request = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    switch (request['op']) {
      case 'entities':
        return { op: 'entities', entities: await this.#choices() };

      case 'save': {
        const id = request['room'];
        if (id !== null && !roomId(id)) throw new Error('Invalid request');
        const edit = cleanRoomEdit(request['edit']);
        if (typeof edit === 'string') throw new Error(edit);
        const current = id === null ? undefined : this.#deps.rooms().find((room) => room.id === id);
        if (id !== null && !current) throw new Error('That room is no longer there');
        const here = new Set(current?.entities.map((ref) => ref.entity));
        const named = this.#deps.fileEntities();
        for (const ref of edit.entities) {
          if (here.has(ref.entity) || named.has(ref.entity)) continue;
          const state = this.#deps.state(ref.entity);
          if (!state) throw new Error('Home Assistant does not have one of those. Open the room again and choose from the list.');
          if (fileOnly(ref.entity, state)) {
            throw new Error('Locks, doors and gates are added in dashboard.yaml, not here');
          }
          if (!ROOM_DOMAINS.has(domainOf(ref.entity))) throw new Error('One of those is not something a room can hold');
        }
        return { op: 'save', room: done(this.#deps.save(id, edit)).id };
      }

      case 'remove': {
        const id = request['room'];
        if (!roomId(id)) throw new Error('Invalid request');
        return { op: 'remove', room: done(this.#deps.remove(id)).id };
      }

      case 'order': {
        const ids = request['rooms'];
        if (!Array.isArray(ids) || ids.length > 256 || !ids.every(roomId)) throw new Error('Invalid request');
        this.#deps.order(ids);
        return { op: 'order' };
      }

      case 'reset':
        this.#deps.reset();
        return { op: 'reset' };

      default:
        throw new Error('Invalid request');
    }
  }

  /** What Home Assistant has that a room could be given, by name. */
  async #choices(): Promise<RoomEntityChoice[]> {
    const registry = await this.#deps.registry();
    const named = this.#deps.fileEntities();
    const out: RoomEntityChoice[] = [];
    for (const state of this.#deps.states()) {
      const entity = state.id;
      if (!validEntityId(entity)) continue;
      // What the file names is on the dashboard already, whatever it is, so
      // it is offered whatever it is: a lock moved from one room to another
      // is not a lock added.
      if (!named.has(entity)) {
        if (!ROOM_DOMAINS.has(domainOf(entity)) || fileOnly(entity, state)) continue;
        if (registry?.hidden.has(entity)) continue;
      }
      const friendly = state.a['friendly_name'];
      out.push({
        entity,
        name: typeof friendly === 'string' && friendly.trim() ? friendly.trim().slice(0, 120) : humanize(entity),
        area: registry?.areas.get(entity) ?? null,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.entity.localeCompare(b.entity));
    return out.slice(0, ROOM_LIMITS.choices);
  }
}

function roomId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= REMEMBERED_ID_MAX * 2;
}

function done<T>(result: T | string): T {
  if (typeof result === 'string') throw new Error(result);
  return result;
}

/** `light.kitchen_ceiling` as "Kitchen Ceiling", for the entity with no name of its own. */
function humanize(entity: string): string {
  return entity
    .slice(entity.indexOf('.') + 1)
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
