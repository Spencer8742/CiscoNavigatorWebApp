import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '~/lib/log.ts';
import type { AppleTvConfig, DashboardConfig } from '@shared/config.ts';
import { APPLE_TV_NAME_MAX } from '@shared/protocol.ts';

const log = logger('added');

/** An Apple TV as Settings stores it. */
export interface AddedAppleTv {
  id: string;
  name: string;
  host: string;
}

/**
 * How many Apple TVs Settings will add. A house has a handful; the cap is
 * only there so that nothing connected to the backend can grow the file, and
 * the bridge's list of things to connect to, without end.
 */
export const ADDED_APPLE_TVS_MAX = 16;

/**
 * Devices added from the panel's Settings.
 *
 * "There is an Apple TV in the living room now" used to be an edit to
 * dashboard.yaml, made at a computer. Here it is a search and a tap, and the
 * result lives in a small machine-owned file beside the YAML — like
 * device-switches.json and panel-prefs.json, and for the same reason: the
 * YAML is the user's, hand-written and commented, and is never written to.
 *
 * What is stored is only what was added. An Apple TV written in the YAML is
 * the YAML's, and wins: an entry here with the same id or the same address
 * as one there is left out of the config (see applyAddedDevices), so moving
 * a device into the file by hand never makes two of it.
 */
export class AddedDevices {
  readonly #path: string;
  #appleTvs: AddedAppleTv[] = [];

  constructor(configPath: string) {
    this.#path = join(dirname(configPath), 'added-devices.json');
    this.#load();
  }

  get appleTvs(): readonly AddedAppleTv[] {
    return this.#appleTvs;
  }

  /**
   * Add an Apple TV. `taken` is every id already in use — the YAML's as well
   * as these — so the new one's id is nobody else's.
   *
   * Returns the entry, or a sentence saying why not.
   */
  addAppleTv(name: string, host: string, taken: ReadonlySet<string>): AddedAppleTv | string {
    const clean = cleanName(name);
    if (!clean) return 'Give the Apple TV a name';
    if (!validHost(host)) return 'That is not an address';
    if (this.#appleTvs.some((tv) => tv.host === host)) return 'That Apple TV has already been added';
    if (this.#appleTvs.length >= ADDED_APPLE_TVS_MAX) {
      return `Settings can add ${ADDED_APPLE_TVS_MAX} Apple TVs; list more in dashboard.yaml`;
    }
    const used = new Set([...taken, ...this.#appleTvs.map((tv) => tv.id)]);
    const entry: AddedAppleTv = { id: freshId(clean, used), name: clean, host };
    this.#appleTvs = [...this.#appleTvs, entry];
    this.#save();
    return entry;
  }

  /** Rename one. The id stays, so everything that names it still does. */
  renameAppleTv(id: string, name: string): AddedAppleTv | string {
    const clean = cleanName(name);
    if (!clean) return 'Give the Apple TV a name';
    const current = this.#appleTvs.find((tv) => tv.id === id);
    if (!current) return 'That Apple TV was not added in Settings';
    if (current.name === clean) return current;
    const next = { ...current, name: clean };
    this.#appleTvs = this.#appleTvs.map((tv) => (tv.id === id ? next : tv));
    this.#save();
    return next;
  }

  removeAppleTv(id: string): AddedAppleTv | string {
    const current = this.#appleTvs.find((tv) => tv.id === id);
    if (!current) return 'That Apple TV was not added in Settings';
    this.#appleTvs = this.#appleTvs.filter((tv) => tv.id !== id);
    this.#save();
    return current;
  }

  #load(): void {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      const list = (raw as Record<string, unknown>)['appleTvs'];
      if (!Array.isArray(list)) return;
      const seen = new Set<string>();
      const hosts = new Set<string>();
      for (const item of list.slice(0, ADDED_APPLE_TVS_MAX)) {
        if (!item || typeof item !== 'object') continue;
        const { id, name, host } = item as Record<string, unknown>;
        if (typeof id !== 'string' || !ID_RE.test(id) || seen.has(id)) continue;
        if (typeof host !== 'string' || !validHost(host) || hosts.has(host)) continue;
        const clean = typeof name === 'string' ? cleanName(name) : '';
        seen.add(id);
        hosts.add(host);
        this.#appleTvs.push({ id, name: clean || id, host });
      }
      if (this.#appleTvs.length > 0) {
        log.info(`Added in Settings: ${this.#appleTvs.map((tv) => tv.name).join(', ')}`);
      }
    } catch (err) {
      // Missing is the normal case: nothing has been added yet.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Could not read ${this.#path}; only the devices in dashboard.yaml are in use:`, err);
      }
    }
  }

  #save(): void {
    const file = { version: 1, appleTvs: this.#appleTvs };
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
 * The config with the Apple TVs added in Settings on the end of
 * `controls.appleTvs`, each marked `added`.
 *
 * The YAML's come first and are untouched. An added one that shares an id or
 * an address with one of them is dropped: the file is the authority, and two
 * entries for one set would be two tabs, two rooms in Plex and two
 * connections to the same Apple TV.
 */
export function applyAddedDevices(
  cfg: DashboardConfig,
  added: { appleTvs: readonly AddedAppleTv[] },
): DashboardConfig {
  if (added.appleTvs.length === 0) return cfg;
  const ids = new Set(cfg.controls.appleTvs.map((tv) => tv.id));
  const hosts = new Set(cfg.controls.appleTvs.map((tv) => tv.host));
  const extra: AppleTvConfig[] = added.appleTvs
    .filter((tv) => !ids.has(tv.id) && !hosts.has(tv.host))
    .map((tv) => ({ id: tv.id, name: tv.name, host: tv.host, shortcuts: [], added: true }));
  if (extra.length === 0) return cfg;
  return { ...cfg, controls: { ...cfg.controls, appleTvs: [...cfg.controls.appleTvs, ...extra] } };
}

const ID_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;

/**
 * A bare address: an IPv4 address or a host name, and nothing that could be
 * a URL, a path, a port or an option. The same rule dashboard.yaml's `host:`
 * follows, drawn tighter because this one does not come from the file.
 */
export function validHost(host: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host) && !host.includes('..');
}

/** A name as it is stored: one line, trimmed, no longer than the limit. */
export function cleanName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, APPLE_TV_NAME_MAX).trim();
}

/**
 * An id from a name: "Living Room" is `living_room`, and a second one
 * `living_room_2`. Readable on purpose — it is what a key in dashboard.yaml
 * would name the Apple TV by (`appletv: living_room`) — and it never changes
 * once given, whatever the Apple TV is renamed to.
 */
function freshId(name: string, used: ReadonlySet<string>): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'apple_tv';
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const id = `${base}_${n}`;
    if (!used.has(id)) return id;
  }
}
