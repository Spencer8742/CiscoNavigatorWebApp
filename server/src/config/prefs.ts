import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '~/lib/log.ts';
import {
  BOOLEAN_PREFS,
  DEFAULT_PREFS,
  ENTITY_ID_MAX,
  PLEX_LIBRARIES_MAX,
  ROOM_SCENES_MAX,
  SHOWN_CONTROL_PAGES_MAX,
  SHOWN_DEVICES_MAX,
  LAYOUT_LIMITS,
  PAGE_BUTTON_LIMITS,
  PAGE_LAYOUT_LIMITS,
  PANEL_PAGES,
  PREF_VALUES,
  REMEMBERED_ID_MAX,
  panelIdOf,
  type PanelPrefs,
  type LayoutBox,
  type PageButton,
  type PageButtons,
  type PanelPage,
  type PageLayout,
  type PageLayouts,
  type PlayerLayout,
} from '@shared/protocol.ts';

const log = logger('prefs');
const PREFS_SCHEMA = 5;
/**
 * Pages there used to be. A stored list that names one is not a bad list —
 * and read as one it would be thrown away, and every page the panel had
 * switched off would be back.
 */
const RETIRED_PAGES: readonly string[] = ['zuno'];


/**
 * The handful of settings a panel can change by tapping.
 *
 * **Why these live on the server.** RoomOS deletes web storage daily by
 * default (docs/ROOMOS.md §3), so anything kept in the browser silently
 * reverts overnight — the worst kind of setting, one that appears to work.
 * Holding them here also means several panels agree, and that a panel
 * reconnecting after a reboot comes back to the same screen it had.
 *
 * **Why a separate file from dashboard.yaml.** That file is the user's,
 * hand-written and commented, and quite possibly in version control.
 * Rewriting it from a tap on a wall panel would destroy the comments and
 * reorder the keys. This is a small machine-owned JSON file instead, and the
 * YAML is never written to.
 *
 * ## Per panel
 *
 * Settings are held per panel, keyed by the id a panel names itself with
 * (`?panel=office` in its URL — see shared/protocol.ts `panelIdOf` for why
 * the URL is the only place that identity can live).
 *
 * Two scopes, resolved in order: the built-in defaults, then the `default`
 * block every panel shares, then that panel's own block. The merge is
 * per KEY, not per block — so setting the shared default for one preference
 * still reaches a panel that has only ever overridden a different one.
 *
 * A panel with no id reads and writes the shared `default` block, which is
 * exactly how this behaved before panels could be told apart. That is what
 * makes the change safe to deploy before re-provisioning anything.
 */

/** The shared block's key in `#scopes`. Not a legal panel id, so it cannot collide. */
const SHARED = '';

export class PrefsStore {
  readonly #path: string;
  /** Panel id (or SHARED) → only the preferences that scope actually sets. */
  #scopes = new Map<string, Partial<PanelPrefs>>();
  #listeners = new Set<() => void>();

  constructor(configPath: string) {
    this.#path = join(dirname(configPath), 'panel-prefs.json');
    this.#load();
  }

  /**
   * The preferences this panel should be shown.
   *
   * Always a complete `PanelPrefs`: the panel is never handed a partial and
   * left to work out what a missing key means.
   */
  for(panelId: string | null): PanelPrefs {
    const shared = this.#scopes.get(SHARED) ?? {};
    const own = (panelId && this.#scopes.get(panelId)) || {};
    return { ...DEFAULT_PREFS, ...shared, ...own };
  }

  /**
   * Every panel that has a setting of its own, by id. The shared block is
   * not a panel and is not listed.
   */
  panelIds(): string[] {
    return [...this.#scopes.keys()].filter((id) => id !== SHARED).sort();
  }

  /**
   * Notify that something changed, somewhere.
   *
   * Deliberately carries no payload. Which panels are affected depends on
   * which scope changed AND on which of them override the key, and working
   * that out here would duplicate the resolution above — the hub asks each
   * connected panel for its own answer instead, which cannot disagree with
   * what a panel would get on a fresh connection.
   */
  onChange(fn: () => void): void {
    this.#listeners.add(fn);
  }

  #announce(): void {
    for (const fn of this.#listeners) fn();
  }

  /**
   * Write one preference into a scope and persist.
   *
   * `announce` is false for a value a panel is recording about itself rather
   * than choosing. `lastPage` changes on every tap of the nav; telling every
   * connected panel about it would be a broadcast per navigation carrying
   * something none of them can use — they each apply their own stored page
   * once, at connect, and never again.
   */
  #apply(panelId: string | null, patch: Partial<PanelPrefs>, announce = true): void {
    const scope = panelId ?? SHARED;
    this.#scopes.set(scope, { ...(this.#scopes.get(scope) ?? {}), ...patch });
    this.#save();
    if (announce) this.#announce();
  }

  #load(): void {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      const file = raw as Record<string, unknown>;
      const version = Number(file['version'] ?? 1);

      /*
       * The file used to be one flat object of preferences, before panels
       * could be told apart. Read that shape as the shared block rather than
       * ignoring it: the alternative is that upgrading silently resets every
       * setting somebody had already chosen, on a wall panel, with no message
       * anywhere saying why.
       */
      const legacy = !('default' in file) && !('panels' in file);
      let migrated = false;

      if (legacy) {
        const { scope, changed } = readScope(file, version);
        this.#scopes.set(SHARED, scope);
        migrated = changed;
        log.info(`Loaded panel preferences from ${this.#path} (shared, pre-per-panel format)`);
      } else {
        const shared = readScope(file['default'], version);
        this.#scopes.set(SHARED, shared.scope);
        migrated = shared.changed;

        const panels = file['panels'];
        if (panels && typeof panels === 'object' && !Array.isArray(panels)) {
          for (const [name, value] of Object.entries(panels as Record<string, unknown>)) {
            const id = panelIdOf(name);
            // A key that is not a legal panel id can never be matched by a
            // connecting panel, so keeping it would just be a scope nothing
            // reads. Say so rather than dropping it silently — it is almost
            // certainly a typo in a URL somewhere.
            if (!id) {
              log.warn(`Ignoring "${name}" in ${this.#path}: not a valid panel id`);
              continue;
            }
            const { scope, changed } = readScope(value, version);
            this.#scopes.set(id, scope);
            migrated = migrated || changed;
          }
        }

        const named = [...this.#scopes.keys()].filter((k) => k !== SHARED);
        log.info(
          `Loaded panel preferences from ${this.#path}` +
            (named.length ? ` (shared, plus ${named.join(', ')})` : ''),
        );
      }

      // Either the page migration fired, or the file is in the old flat
      // shape. Both are worth writing back once, so the next start has
      // nothing left to migrate.
      if (migrated || legacy) this.#save();
    } catch (err) {
      // Missing is the normal first-run case, and defaults are correct then.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Could not read ${this.#path}, using defaults:`, err);
      }
    }
  }

  /**
   * Apply a change from a panel.
   *
   * Returns an error string, or null on success. The key and value are both
   * checked against the allow-list: this is a message from a client, and the
   * fact that it can only reach a small enum is what keeps it uninteresting
   * to an attacker who has the panel token.
   */
  set(key: string, value: unknown, panelId: string | null = null): string | null {
    // Compared against what this panel currently SEES, not against what its
    // own block holds: a panel inheriting the shared value has not asked for
    // anything to change by choosing the value it is already showing.
    const current = this.for(panelId);
    const who = panelId ?? 'all panels';

    if (key === 'visiblePages') {
      const visiblePages = sanitizeVisiblePages(value);
      if (!visiblePages) {
        return `Invalid visiblePages (expected only ${PANEL_PAGES.join(', ')})`;
      }
      if (sameStrings(current.visiblePages, visiblePages)) return null;

      this.#apply(panelId, { visiblePages });
      log.info(`Preference visiblePages = ${visiblePages.join(', ') || '(none)'} (${who})`);
      return null;
    }

    /*
     * Where the panel was left. A note it keeps for itself, so it is quiet
     * in two ways the other keys are not: no broadcast, and no info line —
     * at one write per navigation an info log would bury everything else
     * anybody came to the log to read.
     */
    if (key === 'lastPage') {
      const lastPage = value === null ? null : pageOf(value);
      if (lastPage === undefined) {
        return `"${String(value)}" is not a page (expected ${PANEL_PAGES.join(', ')} or null)`;
      }
      if (current.lastPage === lastPage) return null;

      this.#apply(panelId, { lastPage }, false);
      log.debug(`Preference lastPage = ${lastPage ?? 'none'} (${who})`);
      return null;
    }

    /*
     * The sub-page within that page: which room was open, which macro page
     * Controls was showing. Quiet for the same reason `lastPage` is.
     *
     * These name things out of dashboard.yaml rather than an enum, so there
     * is no list here to check them against — the store does not read the
     * user's config, and threading it in so a rename could be rejected would
     * be the wrong trade anyway. The same call was already made for the
     * player layout: carrying a stale key the panel ignores beats dropping
     * somebody's arrangement because a heading was renamed. So this refuses
     * what is not plausibly an id, and the panel decides at restore whether
     * the id still means anything.
     */
    if (key === 'lastRoom' || key === 'lastControlPage' || key === 'lastDevice') {
      const id = rememberedIdOf(value);
      if (id === undefined) {
        return `"${String(value)}" is not a valid ${key} (expected an id or null)`;
      }
      if (current[key] === id) return null;

      this.#apply(panelId, { [key]: id } as Partial<PanelPrefs>, false);
      log.debug(`Preference ${key} = ${id ?? 'none'} (${who})`);
      return null;
    }

    /*
     * Which Plex libraries this panel has: ids out of the Plex server, held
     * to the same shape and bound as the devices below.
     */
    if (key === 'plexLibraries') {
      const libraries = idListOf(value, PLEX_LIBRARIES_MAX);
      if (libraries === undefined) {
        return `Invalid plexLibraries (expected null, or up to ${PLEX_LIBRARIES_MAX} library ids)`;
      }
      const now = current.plexLibraries;
      if (libraries === null ? now === null : now !== null && sameStrings(now, libraries)) return null;

      this.#apply(panelId, { plexLibraries: libraries });
      log.info(`Preference plexLibraries = ${libraries === null ? 'every library' : libraries.join(', ') || '(none)'} (${who})`);
      return null;
    }

    /*
     * Which playback devices have a screen on this panel. A list of ids out
     * of the user's YAML, held to the same shape as the remembered ones
     * above, and bounded because it is written to disk by a client.
     */
    if (key === 'shownDevices') {
      const screens = idListOf(value, SHOWN_DEVICES_MAX);
      if (screens === undefined) {
        return `Invalid shownDevices (expected null, or up to ${SHOWN_DEVICES_MAX} device ids)`;
      }
      const now = current.shownDevices;
      if (screens === null ? now === null : now !== null && sameStrings(now, screens)) return null;

      this.#apply(panelId, { shownDevices: screens });
      log.info(`Preference shownDevices = ${screens === null ? 'every device' : screens.join(', ') || '(none)'} (${who})`);
      return null;
    }

    /*
     * Which pages of Controls this panel has. Page ids out of the user's
     * YAML, held to the same shape and bound as the devices above.
     */
    if (key === 'shownControlPages') {
      const pages = idListOf(value, SHOWN_CONTROL_PAGES_MAX);
      if (pages === undefined) {
        return `Invalid shownControlPages (expected null, or up to ${SHOWN_CONTROL_PAGES_MAX} page ids)`;
      }
      const now = current.shownControlPages;
      if (pages === null ? now === null : now !== null && sameStrings(now, pages)) return null;

      this.#apply(panelId, { shownControlPages: pages });
      log.info(`Preference shownControlPages = ${pages === null ? 'every page' : pages.join(', ') || '(none)'} (${who})`);
      return null;
    }

    /*
     * What plays Plex in this panel's room: an Apple TV, or a player like
     * Plex HTPC. Chosen in Settings, so unlike the two above it is
     * announced: another panel sharing the id should follow.
     */
    if (key === 'plexRoom') {
      const id = rememberedIdOf(value);
      if (id === undefined) return `"${String(value)}" is not a valid plexRoom (expected an id or null)`;
      if (current.plexRoom === id) return null;

      this.#apply(panelId, { plexRoom: id });
      log.info(`Preference plexRoom = ${id ?? 'automatic'} (${who})`);
      return null;
    }

    /*
     * The speaker this panel's television plays through, for the volume on
     * the Plex remote. Chosen in Settings and announced, like `plexRoom`.
     */
    if (key === 'plexSound') {
      const id = rememberedIdOf(value);
      if (id === undefined) return `"${String(value)}" is not a valid plexSound (expected an id or null)`;
      if (current.plexSound === id) return null;

      this.#apply(panelId, { plexSound: id });
      log.info(`Preference plexSound = ${id ?? 'the player'} (${who})`);
      return null;
    }

    /*
     * Room mode: which room this panel is given over to, and the speaker
     * that room listens on. Ids out of the user's YAML and out of the Sonos
     * household, so, like `plexRoom`, held to a shape here and to a meaning
     * by the panel, which is where the config is. Chosen in Settings and
     * announced: another screen sharing the id is the same room's panel.
     */
    if (key === 'roomMode' || key === 'roomSpeaker') {
      const id = rememberedIdOf(value);
      if (id === undefined) return `"${String(value)}" is not a valid ${key} (expected an id or null)`;
      if (current[key] === id) return null;

      this.#apply(panelId, { [key]: id });
      log.info(`Preference ${key} = ${id ?? (key === 'roomMode' ? 'off' : 'no speaker')} (${who})`);
      return null;
    }

    /*
     * The scenes on a room-mode panel's bar. Entity ids rather than ids from
     * the YAML, so they are allowed Home Assistant's own length; the list is
     * short because a bar is, and because a client writes it to disk.
     */
    if (key === 'roomScenes') {
      const scenes = idListOf(value, ROOM_SCENES_MAX, ENTITY_ID_MAX);
      if (scenes === undefined) {
        return `Invalid roomScenes (expected null, or up to ${ROOM_SCENES_MAX} scene ids)`;
      }
      const now = current.roomScenes;
      if (scenes === null ? now === null : now !== null && sameStrings(now, scenes)) return null;

      this.#apply(panelId, { roomScenes: scenes });
      log.info(`Preference roomScenes = ${scenes === null ? 'the panel\'s choice' : scenes.join(', ') || '(none)'} (${who})`);
      return null;
    }

    if ((BOOLEAN_PREFS as readonly string[]).includes(key)) {
      if (typeof value !== 'boolean') {
        return `"${value}" is not valid for ${key} (expected true or false)`;
      }
      if ((current as unknown as Record<string, unknown>)[key] === value) return null;

      this.#apply(panelId, { [key]: value } as Partial<PanelPrefs>);
      log.info(`Preference ${key} = ${value} (${who})`);
      return null;
    }

    const allowed = Object.prototype.hasOwnProperty.call(PREF_VALUES, key)
      ? (PREF_VALUES as Record<string, readonly string[]>)[key]
      : undefined;
    if (!allowed) return `Unknown preference "${key}"`;
    if (typeof value !== 'string' || !allowed.includes(value)) {
      return `"${value}" is not valid for ${key} (expected ${allowed.join(' or ')})`;
    }

    if ((current as unknown as Record<string, string>)[key] === value) return null;

    this.#apply(panelId, { [key]: value } as Partial<PanelPrefs>);
    log.info(`Preference ${key} = ${value} (${who})`);
    return null;
  }

  /**
   * Replace the player layout.
   *
   * `sections` is the list the config currently declares; a heading the
   * config does not know about is dropped, because it would render as an
   * empty group nobody could remove from the panel.
   */
  setLayout(
    raw: unknown,
    sections: readonly string[],
    panelId: string | null = null,
  ): string | null {
    const layout = sanitizeLayout(raw, sections);
    if (!layout) return 'Invalid layout';

    this.#apply(panelId, { players: layout });
    return null;
  }

  /**
   * Replace one page's free-placed layout, or remove it with `null`.
   *
   * The whole map is written into this panel's own scope, built from what
   * the panel currently SEES — so a panel saving its first page keeps any
   * pages it was inheriting from the shared block, rather than losing them.
   *
   * `buttons` are the keys added to the page in the editor, saved with the
   * layout their boxes are in. Left as they were when absent (an older
   * panel), and cleared with the layout by `null`: a page put back to its
   * built-in arrangement has nowhere to draw a key the YAML does not have.
   *
   * Their actions are NOT checked against the config here — this store does
   * not read it, and a key whose device was renamed should survive to be
   * noticed rather than vanish. Pressing one is what checks it.
   */
  setPageLayout(
    key: unknown,
    raw: unknown,
    panelId: string | null = null,
    buttons?: unknown,
  ): string | null {
    const id = layoutKeyOf(key);
    if (!id) return 'Invalid layout key';

    const current = this.for(panelId);
    const next: PageLayouts = { ...current.pageLayouts };
    const nextButtons: PageButtons = { ...current.pageButtons };
    if (raw === null) {
      if (!(id in next) && !(id in nextButtons)) return null;
      delete next[id];
      delete nextButtons[id];
    } else {
      const layout = sanitizePageLayout(raw);
      if (!layout) return 'Invalid page layout';
      if (!(id in next) && Object.keys(next).length >= PAGE_LAYOUT_LIMITS.pages) {
        return 'Too many page layouts';
      }
      next[id] = layout;
      if (buttons !== undefined) {
        const list = sanitizePageButtonList(buttons);
        if (!list) return 'Invalid page buttons';
        if (list.length > 0) nextButtons[id] = list;
        else delete nextButtons[id];
      }
    }

    this.#apply(panelId, { pageLayouts: next, pageButtons: nextButtons });
    const added = nextButtons[id]?.length ?? 0;
    log.info(
      `Page layout ${id} ${raw === null ? 'reset' : 'saved'}` +
        (added ? ` with ${added} added key(s)` : '') +
        ` (${panelId ?? 'all panels'})`,
    );
    return null;
  }

  #save(): void {
    const panels: Record<string, Partial<PanelPrefs>> = {};
    for (const [id, scope] of this.#scopes) {
      if (id !== SHARED && Object.keys(scope).length > 0) panels[id] = scope;
    }
    const file = { version: PREFS_SCHEMA, default: this.#scopes.get(SHARED) ?? {}, panels };

    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      // Write-then-rename, so a container killed mid-write leaves the previous
      // file intact rather than a truncated one that fails to parse.
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.#path);
    } catch (err) {
      // A read-only or unwritable volume must not break the panel: the change
      // still applies in memory, it just will not survive a restart.
      log.warn(`Could not persist preferences to ${this.#path}:`, err);
    }
  }
}

/**
 * The preferences one scope sets, ignoring anything unusable.
 *
 * Validated on the way IN as well as on the way out. The file is
 * machine-written, but it sits in a user-mounted volume and a half-written or
 * hand-edited one must not take the panel down.
 *
 * `changed` reports that the page migration went over this scope, so the
 * caller knows the file is worth saving back.
 */
function readScope(
  raw: unknown,
  version: number,
): { scope: Partial<PanelPrefs>; changed: boolean } {
  const scope: Partial<PanelPrefs> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { scope, changed: false };
  const stored = raw as Record<string, unknown>;
  let changed = false;

  for (const [key, allowed] of Object.entries(PREF_VALUES)) {
    const value = stored[key];
    if (typeof value === 'string' && allowed.includes(value)) {
      (scope as Record<string, unknown>)[key] = value;
    }
  }

  for (const key of BOOLEAN_PREFS) {
    if (typeof stored[key] === 'boolean') {
      (scope as Record<string, unknown>)[key] = stored[key];
    }
  }

  // `null` and "absent" mean the same thing here — the panel has not been
  // anywhere worth returning to — so neither is written into the scope.
  if (stored['lastPage'] !== null && stored['lastPage'] !== undefined) {
    const lastPage = pageOf(stored['lastPage']);
    if (lastPage) scope.lastPage = lastPage;
  }

  for (const key of [
    'lastRoom',
    'lastControlPage',
    'lastDevice',
    'plexRoom',
    'plexSound',
    'roomMode',
    'roomSpeaker',
  ] as const) {
    if (stored[key] === null || stored[key] === undefined) continue;
    const id = rememberedIdOf(stored[key]);
    if (id) scope[key] = id;
  }

  // An empty list is a choice — no device screens on this panel — and is
  // kept; only "absent" and `null` mean every device.
  const shownDevices = idListOf(stored['shownDevices'], SHOWN_DEVICES_MAX);
  if (shownDevices) scope.shownDevices = shownDevices;
  // The same for the pages of Controls.
  const shownControlPages = idListOf(stored['shownControlPages'], SHOWN_CONTROL_PAGES_MAX);
  if (shownControlPages) scope.shownControlPages = shownControlPages;
  // The same for Plex's libraries: none at all is a choice.
  const plexLibraries = idListOf(stored['plexLibraries'], PLEX_LIBRARIES_MAX);
  if (plexLibraries) scope.plexLibraries = plexLibraries;
  // And for a room's bar: no scenes on it is a choice too.
  const roomScenes = idListOf(stored['roomScenes'], ROOM_SCENES_MAX, ENTITY_ID_MAX);
  if (roomScenes) scope.roomScenes = roomScenes;

  // Zuno had a page of its own in schema 4, and is part of the Plex page
  // from schema 5: a list that names it is the same list without it. It is
  // not made into the Plex page. Schema 4 gave `zuno` to every panel of
  // more than one page, whether or not Zuno was switched on, so a panel
  // that has it and not Plex is as likely one that took Plex off.
  const listed: unknown = stored['visiblePages'];
  const retired = Array.isArray(listed) && listed.some((page) => RETIRED_PAGES.includes(page as string));
  let visiblePages = sanitizeVisiblePages(
    retired ? (listed as unknown[]).filter((page) => !RETIRED_PAGES.includes(page as string)) : listed,
  );
  if (visiblePages && (version < PREFS_SCHEMA || retired)) {
    // Apple TV became a first-class page in schema 2 and Plex in schema 3.
    // Existing panels should see each once; later user choices are stored
    // with the current version and are respected, including deliberately
    // hiding them.
    const added = new Set<PanelPage>();
    if (version < 2) added.add('apple-tv');
    if (version < 3) added.add('plex');
    visiblePages = PANEL_PAGES.filter(
      (page) => added.has(page) || visiblePages!.includes(page),
    );
    // Also when nothing was added: the list has been looked at, and written
    // back under this schema it is not looked at again.
    changed = true;
  }
  if (visiblePages) scope.visiblePages = visiblePages;

  // The layout is shape-checked rather than enum-checked. Section names are
  // NOT validated here: the config may legitimately have changed since this
  // was written, and dropping a whole arrangement because a heading was
  // renamed would be worse than carrying a stale key the panel ignores.
  const layout = sanitizeLayout(stored['players'], null);
  if (layout) scope.players = layout;

  const pageLayouts = sanitizePageLayouts(stored['pageLayouts']);
  if (pageLayouts) scope.pageLayouts = pageLayouts;

  const pageButtons = sanitizePageButtons(stored['pageButtons']);
  if (pageButtons) scope.pageButtons = pageButtons;

  return { scope, changed };
}

/**
 * A page name, or undefined if it is not one.
 *
 * Undefined rather than null, because null is a legal `lastPage` meaning
 * "nowhere yet" and the caller has to be able to tell it from a rejection.
 */
function pageOf(raw: unknown): PanelPage | undefined {
  return typeof raw === 'string' && PANEL_PAGES.includes(raw as PanelPage)
    ? (raw as PanelPage)
    : undefined;
}

/**
 * A remembered id from the config, `null` for "nowhere", or undefined if it
 * is neither.
 *
 * Three states, so the caller can tell a deliberate clear from a rejection.
 * Bounded because this is written to disk by a client; not pattern-checked,
 * because the ids come out of the user's YAML and are theirs to name.
 */
function rememberedIdOf(raw: unknown, longest = REMEMBERED_ID_MAX): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const id = raw.trim();
  if (!id || id.length > longest) return undefined;
  return id;
}

/**
 * A list a panel chose from — the devices that have a screen on it, the Plex
 * libraries it has: a list of ids, `null` for all of them, or undefined if it
 * is neither.
 */
function idListOf(raw: unknown, max: number, longest = REMEMBERED_ID_MAX): string[] | null | undefined {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const ids: string[] = [];
  for (const entry of raw) {
    const id = rememberedIdOf(entry, longest);
    if (!id || ids.includes(id)) return undefined;
    ids.push(id);
  }
  return ids;
}

function sanitizeVisiblePages(raw: unknown): PanelPage[] | null {
  if (!Array.isArray(raw) || raw.length > PANEL_PAGES.length) return null;
  if (raw.some((page) => typeof page !== 'string' || !PANEL_PAGES.includes(page as PanelPage))) {
    return null;
  }
  if (new Set(raw).size !== raw.length) return null;
  return PANEL_PAGES.filter((page) => raw.includes(page));
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Validate a layout arriving from a panel.
 *
 * Everything here is bounded: this ends up on disk, and a client is allowed
 * to write it. Entity ids must look like media players, sections must be
 * declared (when a list is supplied), and every collection is capped.
 *
 * Returns null when the value is not a layout at all; unusable PARTS are
 * dropped rather than rejecting the whole thing, so one bad entry cannot cost
 * someone their arrangement.
 */
function sanitizeLayout(raw: unknown, sections: readonly string[] | null): PlayerLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;

  const ids = (value: unknown, cap: number): string[] => {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      if (!item.startsWith('media_player.')) continue;
      // A speaker in two places at once would render twice and toggle
      // unpredictably.
      if (out.includes(item)) continue;
      out.push(item);
      if (out.length >= cap) break;
    }
    return out;
  };

  const outSections: Record<string, string[]> = {};
  const rawSections = input['sections'];
  if (rawSections && typeof rawSections === 'object' && !Array.isArray(rawSections)) {
    let count = 0;
    for (const [name, value] of Object.entries(rawSections as Record<string, unknown>)) {
      if (count >= LAYOUT_LIMITS.sections) break;
      if (sections && !sections.includes(name)) continue;
      outSections[name] = ids(value, LAYOUT_LIMITS.playersPerSection);
      count += 1;
    }
  }

  return { sections: outSections, hidden: ids(input['hidden'], LAYOUT_LIMITS.hidden) };
}

/**
 * A layout key, or null when it is not one.
 *
 * Keys name a page (`home`) or a page within a screen (`controls:<id>`), and
 * the ids come from the user's YAML — so this bounds and shape-checks rather
 * than matching against a list the store does not have.
 */
const LAYOUT_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

function layoutKeyOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!raw || raw.length > PAGE_LAYOUT_LIMITS.keyMax || !LAYOUT_ID_PATTERN.test(raw)) return null;
  // `__proto__` and friends would be legal by the pattern and harmful as keys.
  if (raw === '__proto__' || raw === 'constructor' || raw === 'prototype') return null;
  return raw;
}

function elementIdOf(raw: string): string | null {
  if (!raw || raw.length > PAGE_LAYOUT_LIMITS.idMax || !LAYOUT_ID_PATTERN.test(raw)) return null;
  if (raw === '__proto__' || raw === 'constructor' || raw === 'prototype') return null;
  return raw;
}

/** Two decimals is a tenth of a pixel on any panel; more is noise on disk. */
function pct(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * One box, clamped onto the page, or null when it is not a box at all.
 *
 * Clamped rather than rejected: a box dragged a hair past the edge is still
 * what somebody meant, and pulling it back in is kinder than refusing a save.
 */
function sanitizeBox(raw: unknown): LayoutBox | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const nums = ['x', 'y', 'w', 'h'].map((k) => input[k]);
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const [x, y, w, h] = nums as number[];
  const min = PAGE_LAYOUT_LIMITS.minSize;

  const width = Math.min(100, Math.max(min, w!));
  const height = Math.min(100, Math.max(min, h!));
  const box: LayoutBox = {
    x: pct(Math.min(100 - width, Math.max(0, x!))),
    y: pct(Math.min(100 - height, Math.max(0, y!))),
    w: pct(width),
    h: pct(height),
  };
  if (input['hidden'] === true) box.hidden = true;

  // The natural content size, both or neither: half a size cannot scale.
  const bw = input['bw'];
  const bh = input['bh'];
  const base = (n: unknown): n is number =>
    typeof n === 'number' &&
    Number.isFinite(n) &&
    n >= PAGE_LAYOUT_LIMITS.baseMin &&
    n <= PAGE_LAYOUT_LIMITS.baseMax;
  if (base(bw) && base(bh)) {
    box.bw = pct(bw);
    box.bh = pct(bh);
  }
  return box;
}

/**
 * Validate one page's layout. Bad boxes are dropped rather than failing the
 * whole page, so one odd element cannot cost someone their arrangement.
 */
function sanitizePageLayout(raw: unknown): PageLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: PageLayout = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= PAGE_LAYOUT_LIMITS.elements) break;
    const id = elementIdOf(name);
    const box = id ? sanitizeBox(value) : null;
    if (!id || !box) continue;
    out[id] = box;
    count += 1;
  }
  return out;
}

function sanitizePageLayouts(raw: unknown): PageLayouts | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: PageLayouts = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= PAGE_LAYOUT_LIMITS.pages) break;
    const key = layoutKeyOf(name);
    const layout = key ? sanitizePageLayout(value) : null;
    if (!key || !layout) continue;
    out[key] = layout;
    count += 1;
  }
  return out;
}

const ICON_PATTERN = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * One added key, or null when it is not one.
 *
 * The action is bounded and free of control characters but otherwise taken
 * as written: it names an input or an entity out of the user's YAML, and is
 * only ever compared, never run, until the backend finds it in the catalog.
 * A name that is too long is cut rather than refused, like a box dragged a
 * hair off the page.
 */
function sanitizePageButton(raw: unknown): PageButton | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const id = typeof input['id'] === 'string' ? elementIdOf(input['id']) : null;
  const action = typeof input['action'] === 'string' ? input['action'].trim() : '';
  if (!id || !action || action.length > PAGE_BUTTON_LIMITS.actionMax || CONTROL_CHARS.test(action)) {
    return null;
  }
  const name =
    typeof input['name'] === 'string'
      ? input['name'].replace(new RegExp(CONTROL_CHARS.source, 'g'), ' ').trim().slice(0, PAGE_BUTTON_LIMITS.nameMax)
      : '';
  const icon =
    typeof input['icon'] === 'string' &&
    input['icon'].length <= PAGE_BUTTON_LIMITS.iconMax &&
    ICON_PATTERN.test(input['icon'])
      ? input['icon']
      : 'grid';
  return { id, action, name, icon };
}

/** One page's added keys, or null when it is not a list at all. */
function sanitizePageButtonList(raw: unknown): PageButton[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PageButton[] = [];
  for (const entry of raw) {
    const button = sanitizePageButton(entry);
    // Two keys with one element id would share one box.
    if (!button || out.some((b) => b.id === button.id)) continue;
    out.push(button);
    if (out.length >= PAGE_BUTTON_LIMITS.perPage) break;
  }
  return out;
}

function sanitizePageButtons(raw: unknown): PageButtons | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: PageButtons = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= PAGE_LAYOUT_LIMITS.pages) break;
    const key = layoutKeyOf(name);
    const list = key ? sanitizePageButtonList(value) : null;
    if (!key || !list || list.length === 0) continue;
    out[key] = list;
    count += 1;
  }
  return out;
}
