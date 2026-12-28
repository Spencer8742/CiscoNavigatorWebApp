import { logger } from '~/lib/log.ts';

const log = logger('ha-registry');

/**
 * What Home Assistant's registries say about its entities that their states
 * do not: where each one is, and which of them are not for a dashboard.
 *
 * Only ever used to make a list easier to choose from (Settings › Rooms).
 * Nothing is permitted or refused on the strength of it.
 */
export interface EntityRegistry {
  /** Entity id → the name of the area it is in, for those that are in one. */
  areas: ReadonlyMap<string, string>;
  /**
   * Entities Home Assistant's own dashboards leave out: hidden, disabled, or
   * one of a device's settings and diagnostics (its firmware switch, its
   * signal strength) rather than the thing the device is for.
   */
  hidden: ReadonlySet<string>;
}

type Row = Record<string, unknown>;

function rows(raw: unknown): Row[] {
  return Array.isArray(raw) ? raw.filter((row): row is Row => !!row && typeof row === 'object') : [];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Read the three registries: areas, devices (most entities are in the area
 * their device is in, and say nothing of their own) and entities.
 *
 * `command` is one WebSocket command to Home Assistant. Null when it would
 * not answer — it is not connected, or this user may not read a registry —
 * which is not an error for the caller: the list is then simply unsorted
 * by area.
 */
export async function readEntityRegistry(
  command: (type: string) => Promise<unknown>,
): Promise<EntityRegistry | null> {
  let lists: [unknown, unknown, unknown];
  try {
    lists = await Promise.all([
      command('config/area_registry/list'),
      command('config/device_registry/list'),
      command('config/entity_registry/list'),
    ]);
  } catch (err) {
    log.debug('Could not read the registries:', err);
    return null;
  }

  const areaNames = new Map<string, string>();
  for (const row of rows(lists[0])) {
    const id = text(row['area_id']);
    const name = text(row['name']);
    if (id && name) areaNames.set(id, name);
  }

  const deviceAreas = new Map<string, string>();
  for (const row of rows(lists[1])) {
    const id = text(row['id']);
    const area = text(row['area_id']);
    if (id && area) deviceAreas.set(id, area);
  }

  const areas = new Map<string, string>();
  const hidden = new Set<string>();
  for (const row of rows(lists[2])) {
    const entity = text(row['entity_id']);
    if (!entity) continue;
    if (text(row['hidden_by']) || text(row['disabled_by']) || text(row['entity_category'])) hidden.add(entity);
    // Its own area when it was given one, otherwise its device's.
    const device = text(row['device_id']);
    const area = text(row['area_id']) ?? (device ? deviceAreas.get(device) : undefined);
    const name = area ? areaNames.get(area) : undefined;
    if (name) areas.set(entity, name);
  }
  return { areas, hidden };
}

/**
 * The registries, read at most once in a while.
 *
 * They are a few hundred kilobytes in a large house and change when somebody
 * moves a lamp between areas, so one reading serves everyone who opens the
 * list in the next minute, and two who open it together share one reading.
 * A reading that failed is not kept: the next ask tries again.
 */
export function cachedEntityRegistry(
  command: (type: string) => Promise<unknown>,
  { ttlMs = 60_000, now = Date.now }: { ttlMs?: number; now?: () => number } = {},
): () => Promise<EntityRegistry | null> {
  let held: { at: number; value: Promise<EntityRegistry | null> } | null = null;
  return () => {
    if (held && now() - held.at < ttlMs) return held.value;
    const mine = { at: now(), value: readEntityRegistry(command) };
    held = mine;
    void mine.value.then((registry) => {
      if (registry === null && held === mine) held = null;
    });
    return mine.value;
  };
}
