import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '~/lib/log.ts';
import type {
  AppleTvConfig,
  DashboardConfig,
  DisplayConfig,
  KeyLightConfig,
  TvConfig,
} from '@shared/config.ts';
import { ADDABLE_DEVICE_KINDS, DEVICE_NAME_MAX, type AddableDeviceKind } from '@shared/protocol.ts';

const log = logger('added');

/**
 * What the backend learned about a device while finding it, beyond its
 * address. Never something a panel sent.
 */
export interface AddedExtra {
  /** An LG television's MAC address — the one thing that can switch it on. */
  mac?: string;
  /** A Samsung display's MDC ID, as it answered. */
  displayId?: number;
}

/** A device as Settings stores it. */
export interface AddedDevice extends AddedExtra {
  id: string;
  name: string;
  host: string;
}

/**
 * How many devices of one kind Settings will add. A house has a handful; the
 * cap is only there so that nothing connected to the backend can grow the
 * file, and the list of things the backend connects to, without end.
 */
export const ADDED_DEVICES_MAX = 16;

/** Each kind's list: its key in `controls`, and in the file beside the YAML. */
export const DEVICE_LISTS = {
  appleTv: 'appleTvs',
  keylight: 'keylights',
  tv: 'tvs',
  display: 'displays',
} as const satisfies Record<AddableDeviceKind, keyof DashboardConfig['controls']>;

/**
 * Devices added from the panel's Settings.
 *
 * "There is an Apple TV in the living room now" used to be an edit to
 * dashboard.yaml, made at a computer. Here it is a search and a tap, and the
 * result lives in a small machine-owned file beside the YAML — like
 * device-switches.json and panel-prefs.json, and for the same reason: the
 * YAML is the user's, hand-written and commented, and is never written to.
 *
 * What is stored is only what was added. A device written in the YAML is the
 * YAML's, and wins: an entry here with the same id or the same address as
 * one there, in the same list, is left out of the config (see
 * applyAddedDevices), so moving a device into the file by hand never makes
 * two of it.
 */
export class AddedDevices {
  readonly #path: string;
  readonly #lists: Record<AddableDeviceKind, AddedDevice[]> = {
    appleTv: [],
    keylight: [],
    tv: [],
    display: [],
  };

  constructor(configPath: string) {
    this.#path = join(dirname(configPath), 'added-devices.json');
    this.#load();
  }

  list(kind: AddableDeviceKind): readonly AddedDevice[] {
    return this.#lists[kind];
  }

  /**
   * Add a device. `taken` is every id already in use in that list — the
   * YAML's as well as these — so the new one's id is nobody else's.
   *
   * Returns the entry, or a sentence saying why not.
   */
  add(
    kind: AddableDeviceKind,
    name: string,
    host: string,
    taken: ReadonlySet<string>,
    extra: AddedExtra = {},
  ): AddedDevice | string {
    const clean = cleanName(name);
    if (!clean) return 'Give it a name';
    if (!validHost(host)) return 'That is not an address';
    const list = this.#lists[kind];
    if (list.some((d) => d.host === host)) return 'That has already been added';
    if (list.length >= ADDED_DEVICES_MAX) {
      return `Settings can add ${ADDED_DEVICES_MAX} of these; list more in dashboard.yaml`;
    }
    const used = new Set([...taken, ...list.map((d) => d.id)]);
    const entry: AddedDevice = { id: freshId(clean, used, kind), name: clean, host, ...cleanExtra(kind, extra) };
    this.#lists[kind] = [...list, entry];
    this.#save();
    return entry;
  }

  /** Rename one. The id stays, so everything that names it still does. */
  rename(kind: AddableDeviceKind, id: string, name: string): AddedDevice | string {
    const clean = cleanName(name);
    if (!clean) return 'Give it a name';
    const current = this.#lists[kind].find((d) => d.id === id);
    if (!current) return 'That was not added in Settings';
    if (current.name === clean) return current;
    return this.#replace(kind, { ...current, name: clean });
  }

  remove(kind: AddableDeviceKind, id: string): AddedDevice | string {
    const current = this.#lists[kind].find((d) => d.id === id);
    if (!current) return 'That was not added in Settings';
    this.#lists[kind] = this.#lists[kind].filter((d) => d.id !== id);
    this.#save();
    return current;
  }

  /**
   * Fill in what a later search learned about a device that is already here:
   * a television added while its MAC address could not be read. Only what is
   * missing is filled in — unless `replace`, for what a person typed to
   * correct it. Returns the entry when that changed it.
   */
  learn(kind: AddableDeviceKind, id: string, extra: AddedExtra, replace = false): AddedDevice | null {
    const current = this.#lists[kind].find((d) => d.id === id);
    if (!current) return null;
    const learned = cleanExtra(kind, extra);
    const next = replace ? { ...current, ...learned } : { ...learned, ...current };
    if (next.mac === current.mac && next.displayId === current.displayId) return null;
    return this.#replace(kind, next);
  }

  #replace(kind: AddableDeviceKind, next: AddedDevice): AddedDevice {
    this.#lists[kind] = this.#lists[kind].map((d) => (d.id === next.id ? next : d));
    this.#save();
    return next;
  }

  #load(): void {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      for (const kind of ADDABLE_DEVICE_KINDS) {
        const list = (raw as Record<string, unknown>)[DEVICE_LISTS[kind]];
        if (!Array.isArray(list)) continue;
        const seen = new Set<string>();
        const hosts = new Set<string>();
        for (const item of list.slice(0, ADDED_DEVICES_MAX)) {
          if (!item || typeof item !== 'object') continue;
          const { id, name, host, mac, displayId } = item as Record<string, unknown>;
          if (typeof id !== 'string' || !ID_RE.test(id) || seen.has(id)) continue;
          if (typeof host !== 'string' || !validHost(host) || hosts.has(host)) continue;
          const clean = typeof name === 'string' ? cleanName(name) : '';
          seen.add(id);
          hosts.add(host);
          this.#lists[kind].push({
            id,
            name: clean || id,
            host,
            ...cleanExtra(kind, {
              ...(typeof mac === 'string' ? { mac } : {}),
              ...(typeof displayId === 'number' ? { displayId } : {}),
            }),
          });
        }
      }
      const names = ADDABLE_DEVICE_KINDS.flatMap((kind) => this.#lists[kind].map((d) => d.name));
      if (names.length > 0) log.info(`Added in Settings: ${names.join(', ')}`);
    } catch (err) {
      // Missing is the normal case: nothing has been added yet.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Could not read ${this.#path}; only the devices in dashboard.yaml are in use:`, err);
      }
    }
  }

  #save(): void {
    const file: Record<string, unknown> = { version: 1 };
    for (const kind of ADDABLE_DEVICE_KINDS) file[DEVICE_LISTS[kind]] = this.#lists[kind];
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      // Write-then-rename, as panel-prefs.json does: a container killed
      // mid-write keeps the previous file rather than a truncated one.
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.#path);
    } catch (err) {
      // The change still applies until the next restart.
      log.warn(`Could not persist added devices to ${this.#path}:`, err);
    }
  }
}

/**
 * The config with the devices added in Settings on the end of their lists in
 * `controls`, each marked `added`.
 *
 * The YAML's come first and are untouched. An added one that shares an id or
 * an address with one of them is dropped: the file is the authority, and two
 * entries for one set would be two tabs, two rooms in Plex and two
 * connections to the same device.
 *
 * What an added device does not have is everything the file can say beyond a
 * name and an address: an Apple TV's app shortcuts, a television's or a
 * display's list of inputs. It gets the plain defaults.
 */
export function applyAddedDevices(
  cfg: DashboardConfig,
  added: { list(kind: AddableDeviceKind): readonly AddedDevice[] },
): DashboardConfig {
  const c = cfg.controls;
  const fresh = (kind: AddableDeviceKind): AddedDevice[] => {
    const listed: readonly { id: string; host: string }[] = c[DEVICE_LISTS[kind]];
    const ids = new Set(listed.map((d) => d.id));
    const hosts = new Set(listed.map((d) => bareHost(d.host)));
    return added.list(kind).filter((d) => !ids.has(d.id) && !hosts.has(d.host));
  };
  const appleTvs: AppleTvConfig[] = fresh('appleTv').map((d) => ({
    id: d.id,
    name: d.name,
    host: d.host,
    shortcuts: [],
    added: true,
  }));
  const keylights: KeyLightConfig[] = fresh('keylight').map((d) => ({
    id: d.id,
    name: d.name,
    host: d.host,
    added: true,
  }));
  const tvs: TvConfig[] = fresh('tv').map((d) => ({
    id: d.id,
    name: d.name,
    host: d.host,
    ...(d.mac ? { mac: d.mac } : {}),
    inputs: [],
    added: true,
  }));
  const displays: DisplayConfig[] = fresh('display').map((d) => ({
    id: d.id,
    name: d.name,
    host: d.host,
    displayId: d.displayId ?? 0,
    inputs: [],
    enabled: true,
    volume: true,
    mute: true,
    added: true,
  }));
  if (appleTvs.length + keylights.length + tvs.length + displays.length === 0) return cfg;
  return {
    ...cfg,
    controls: {
      ...c,
      appleTvs: [...c.appleTvs, ...appleTvs],
      keylights: [...c.keylights, ...keylights],
      tvs: [...c.tvs, ...tvs],
      displays: [...c.displays, ...displays],
    },
  };
}

const ID_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

/**
 * A bare address: an IPv4 address or a host name, and nothing that could be
 * a URL, a path, a port or an option. The same rule dashboard.yaml's `host:`
 * follows, drawn tighter because this one does not come from the file.
 */
export function validHost(host: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host) && !host.includes('..');
}

/** A `host:` from dashboard.yaml without the port it is allowed to carry. */
export function bareHost(host: string): string {
  return host.replace(/:\d+$/, '');
}

/** A MAC address as it is stored — `a0:b1:c2:d3:e4:f5` — or null when it is not one. */
export function cleanMac(mac: string): string | null {
  const lower = mac.trim().toLowerCase().replace(/-/g, ':');
  return MAC_RE.test(lower) && lower !== '00:00:00:00:00:00' ? lower : null;
}

/** A name as it is stored: one line, trimmed, no longer than the limit. */
export function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, DEVICE_NAME_MAX).trim();
}

/** Only what belongs to the kind, and only when it is well formed. */
function cleanExtra(kind: AddableDeviceKind, extra: AddedExtra): AddedExtra {
  if (kind === 'tv') {
    const mac = extra.mac === undefined ? null : cleanMac(extra.mac);
    return mac ? { mac } : {};
  }
  if (kind === 'display') {
    const id = extra.displayId;
    return id !== undefined && Number.isInteger(id) && id >= 0 && id <= 255 ? { displayId: id } : {};
  }
  return {};
}

/** What an id falls back to when the name has no letter or digit in it. */
const FALLBACK_ID: Record<AddableDeviceKind, string> = {
  appleTv: 'apple_tv',
  keylight: 'key_light',
  tv: 'tv',
  display: 'display',
};

/**
 * An id from a name: "Living Room" is `living_room`, and a second one
 * `living_room_2`. Readable on purpose — it is what a key in dashboard.yaml
 * would name the device by (`appletv: living_room`) — and it never changes
 * once given, whatever the device is renamed to.
 */
function freshId(name: string, used: ReadonlySet<string>, kind: AddableDeviceKind): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || FALLBACK_ID[kind];
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const id = `${base}_${n}`;
    if (!used.has(id)) return id;
  }
}
