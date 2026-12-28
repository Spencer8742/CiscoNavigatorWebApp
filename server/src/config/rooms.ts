import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '~/lib/log.ts';
import { cleanName } from '~/config/added.ts';
import { allReferencedEntities, type DashboardConfig, type EntityRef, type RoomConfig } from '@shared/config.ts';
import { ROOM_LIMITS, type RoomEdit } from '@shared/protocol.ts';

const log = logger('rooms');

/**
 * Rooms, as Settings left them.
 *
 * "There is a lamp in the office now" used to be an edit to dashboard.yaml,
 * made at a computer. Here it is a room opened in Settings and a thing
 * chosen from a list, and the result lives in a small machine-owned file
 * beside the YAML — like added-devices.json and panel-prefs.json, and for
 * the same reason: the YAML is the user's, hand-written and commented, and
 * is never written to.
 *
 * Unlike a device, every room can be changed here, the file's included: a
 * house's rooms are all in the file on the day this is first opened, and an
 * editor that could only touch the ones it made would have nothing to edit.
 * So two things can now say what the rooms are, and what is kept is what
 * settles between them:
 *
 *  - `rooms`: the whole list as Settings last left it, in order.
 *  - `file`: dashboard.yaml's rooms as they were at that moment.
 *
 * With both, each room is a three-way question (see `mergeRooms`): where the
 * file still says what it said then, Settings' version stands; where the
 * file has since said something new about a room, the file's is the later
 * word and wins. Either way of working keeps working, and editing one room
 * in the file costs only what Settings had done to that room.
 */
export interface SavedRooms {
  rooms: RoomConfig[];
  file: RoomConfig[];
}

export class RoomEdits {
  readonly #path: string;
  #saved: SavedRooms | null = null;

  constructor(configPath: string) {
    this.#path = join(dirname(configPath), 'rooms.json');
    this.#load();
  }

  /** What Settings has changed, or null while the rooms are simply the file's. */
  get saved(): SavedRooms | null {
    return this.#saved;
  }

  /**
   * Keep `rooms` as the house's rooms, made while dashboard.yaml had `file`.
   * `null` forgets everything Settings did.
   */
  keep(rooms: readonly RoomConfig[] | null, file: readonly RoomConfig[]): void {
    this.#saved = rooms === null ? null : { rooms: rooms.map(canonical), file: file.map(canonical) };
    this.#save();
  }

  #load(): void {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      const { rooms, file } = raw as Record<string, unknown>;
      // Without both halves there is no telling what was changed from what,
      // so there is nothing to apply: the file's rooms stand.
      if (!Array.isArray(rooms) || !Array.isArray(file)) return;
      this.#saved = { rooms: storedRooms(rooms), file: storedRooms(file) };
      log.info(`Rooms as changed in Settings: ${this.#saved.rooms.map((room) => room.name).join(', ') || 'none'}`);
    } catch (err) {
      // Missing is the normal case: no room has been changed in Settings.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Could not read ${this.#path}; the rooms are dashboard.yaml's:`, err);
      }
    }
  }

  #save(): void {
    try {
      if (this.#saved === null) {
        rmSync(this.#path, { force: true });
        return;
      }
      mkdirSync(dirname(this.#path), { recursive: true });
      // Write-then-rename, as panel-prefs.json does: a container killed
      // mid-write keeps the previous file rather than a truncated one.
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, ...this.#saved }, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.#path);
    } catch (err) {
      // The change still applies until the next restart.
      log.warn(`Could not persist the rooms to ${this.#path}:`, err);
    }
  }
}

/* ── Settling the file's rooms and Settings' ──────────────────────────── */

/**
 * The house's rooms: dashboard.yaml's, with what Settings changed laid over
 * them.
 *
 * Room by room, with `saved.file` as what both started from:
 *
 *  - The file's room is as it was then → Settings' word stands, whether that
 *    was to leave it, change it or remove it.
 *  - The file's room has changed since, or is new → the file's is the later
 *    word: its version is used, in the place Settings had the room, or on
 *    the end. That includes a room removed in Settings and edited in the
 *    file afterwards, which comes back, and a new room in the file with the
 *    id of one added in Settings, which replaces it (as a device written
 *    into the file replaces one added in Settings).
 *  - The file's room is gone → it goes, unless Settings had changed it:
 *    then somebody wanted it as it now is, and it stays as Settings' own.
 *
 * The order is Settings', with anything new in the file after it.
 */
export function mergeRooms(file: readonly RoomConfig[], saved: SavedRooms | null): RoomConfig[] {
  if (!saved) return [...file];
  const now = new Map(file.map((room) => [room.id, room]));
  const then = new Map(saved.file.map((room) => [room.id, room]));
  const out: RoomConfig[] = [];
  const placed = new Set<string>();

  for (const room of saved.rooms) {
    if (placed.has(room.id)) continue;
    placed.add(room.id);
    const inFile = now.get(room.id);
    const was = then.get(room.id);
    if (inFile) {
      out.push(was && sameRoom(inFile, was) ? room : inFile);
    } else if (!was || !sameRoom(room, was)) {
      out.push(room);
    }
  }

  for (const room of file) {
    if (placed.has(room.id)) continue;
    const was = then.get(room.id);
    // Still as it was when Settings removed it: it stays removed.
    if (was && sameRoom(room, was)) continue;
    out.push(room);
  }
  return out;
}

/**
 * Domains that only dashboard.yaml puts on the dashboard.
 *
 * A panel can now add a thing to a room, and a thing in a room is a thing a
 * panel may call a service on (ha/services.ts). For a lamp that is the whole
 * point. For a lock it would undo the one promise the allow-list makes in
 * so many words — that a panel cannot be made to unlock a door nobody put on
 * the dashboard — because "put on the dashboard" would have come to mean
 * "asked for by the panel". So a lock is on the dashboard only while the
 * file names it, somewhere; Settings may then move it between rooms like
 * anything else.
 *
 * Checked again every time the rooms are worked out, not only when one is
 * saved: taking a lock out of dashboard.yaml takes it off the dashboard,
 * whatever room Settings had put it in.
 *
 * Covers that are doors are the same idea and are refused where a room is
 * saved (config/room-editor.ts), since which cover is a door is something
 * only Home Assistant's state says.
 */
const FILE_ONLY_DOMAINS: ReadonlySet<string> = new Set(['lock']);

export function domainOf(entity: string): string {
  const dot = entity.indexOf('.');
  return dot === -1 ? '' : entity.slice(0, dot);
}

/** Whether only dashboard.yaml may put this on the dashboard, going by its domain alone. */
export function fileOnlyDomain(entity: string): boolean {
  return FILE_ONLY_DOMAINS.has(domainOf(entity));
}

/**
 * The config with the rooms as Settings left them, marked `roomsEdited` when
 * that is not exactly the file's. Everything else in it is untouched.
 */
export function applyRoomEdits(cfg: DashboardConfig, saved: SavedRooms | null): DashboardConfig {
  if (!saved) return cfg;
  const named = allReferencedEntities(cfg);
  const rooms = mergeRooms(cfg.rooms, saved).map((room) => {
    const entities = room.entities.filter((ref) => !fileOnlyDomain(ref.entity) || named.has(ref.entity));
    return entities.length === room.entities.length ? room : { ...room, entities };
  });
  if (sameRooms(rooms, cfg.rooms)) return cfg;
  return { ...cfg, rooms, roomsEdited: true };
}

/* ── Comparing ────────────────────────────────────────────────────────── */

/** A room with its keys in one order and nothing extra, so two can be compared as text. */
function canonical(room: RoomConfig): RoomConfig {
  return {
    id: room.id,
    name: room.name,
    icon: room.icon,
    entities: room.entities.map((ref) =>
      ref.name === undefined ? { entity: ref.entity } : { entity: ref.entity, name: ref.name },
    ),
  };
}

export function sameRoom(a: RoomConfig, b: RoomConfig): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export function sameRooms(a: readonly RoomConfig[], b: readonly RoomConfig[]): boolean {
  return a.length === b.length && a.every((room, i) => sameRoom(room, b[i] as RoomConfig));
}

/* ── Checking what arrives ────────────────────────────────────────────── */

/**
 * An entity id as dashboard.yaml would take one: a domain, a dot and the
 * rest, with no space in it. Deliberately no stricter. Whether an id is one
 * a room may hold is decided against Home Assistant (config/room-editor.ts),
 * and a room from the file has to come back from here exactly as it went in,
 * whatever was typed there.
 */
const ENTITY_RE = /^[^\s.]+\.\S+$/;
const ICON_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const ENTITY_ID_MAX = 255;
/** Bounds on what is read back from rooms.json: far past anything real, short of anything absurd. */
const STORED = { rooms: 256, entities: 1024, text: 200 } as const;

export function validEntityId(entity: unknown): entity is string {
  return typeof entity === 'string' && entity.length <= ENTITY_ID_MAX && ENTITY_RE.test(entity);
}

/**
 * A list of things from the wire or from rooms.json, each a bare id or an
 * id with a name: the file's own two spellings. `name` is passed through
 * `tidy`, and left off when nothing remains of it.
 */
function entityRefs(raw: unknown, max: number, tidy: (name: string) => string): EntityRef[] {
  if (!Array.isArray(raw)) return [];
  const out: EntityRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= max) break;
    const entity = typeof item === 'string' ? item : (item as Record<string, unknown> | null)?.['entity'];
    if (!validEntityId(entity) || seen.has(entity)) continue;
    seen.add(entity);
    const given = typeof item === 'object' && item !== null ? (item as Record<string, unknown>)['name'] : undefined;
    const name = typeof given === 'string' ? tidy(given) : '';
    out.push(name ? { entity, name } : { entity });
  }
  return out;
}

/**
 * Rooms read back from rooms.json.
 *
 * Read as they were written, not tidied: half of what is in there is
 * dashboard.yaml's rooms, kept to compare against (`SavedRooms.file`), and a
 * copy that came back even slightly different from the file would read as
 * the file having changed — and quietly throw away what Settings did to
 * that room on every restart. The file is the backend's own, so this is
 * only about surviving a damaged one: a bad entry costs itself and nothing
 * else.
 */
function storedRooms(raw: unknown[]): RoomConfig[] {
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 && value.length <= STORED.text ? value : null;
  const out: RoomConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, STORED.rooms)) {
    if (!item || typeof item !== 'object') continue;
    const { id, name, icon, entities } = item as Record<string, unknown>;
    const key = text(id);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: key,
      name: text(name) ?? key,
      icon: text(icon) ?? 'rooms',
      entities: entityRefs(entities, STORED.entities, (given) => text(given) ?? ''),
    });
  }
  return out;
}

/**
 * A room as a panel sent it, made safe to keep — or a sentence saying why
 * it cannot be. Which things it may hold is a separate question, answered
 * where Home Assistant can be asked (config/room-editor.ts).
 */
export function cleanRoomEdit(raw: unknown): RoomEdit | string {
  if (!raw || typeof raw !== 'object') return 'Invalid request';
  const { name, icon, entities } = raw as Record<string, unknown>;
  if (typeof name !== 'string' || !Array.isArray(entities)) return 'Invalid request';
  const clean = cleanName(name).slice(0, ROOM_LIMITS.nameMax).trim();
  if (!clean) return 'Give the room a name';
  if (entities.length > ROOM_LIMITS.entities) {
    return `A room holds up to ${ROOM_LIMITS.entities} things here; list more in dashboard.yaml`;
  }
  const refs = entityRefs(entities, ROOM_LIMITS.entities, cleanName);
  // Nothing dropped quietly: a room saved with one thing missing looks like
  // a room that was saved.
  if (refs.length !== entities.length) return 'One of those is not something a room can hold';
  return {
    name: clean,
    icon: typeof icon === 'string' && icon.length <= ROOM_LIMITS.iconMax && ICON_RE.test(icon) ? icon : 'rooms',
    entities: refs,
  };
}

/**
 * An id from a name: "Living Room" is `living_room`, and a second one
 * `living_room_2`. Readable on purpose — it is what dashboard.yaml would
 * call the room, and what a panel in room mode remembers it by — and it
 * never changes once given, whatever the room is renamed to.
 */
export function freshRoomId(name: string, used: ReadonlySet<string>): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'room';
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const id = `${base}_${n}`;
    if (!used.has(id)) return id;
  }
}
