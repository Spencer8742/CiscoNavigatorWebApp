import { computed, signal } from '@preact/signals';
import type { PanelPrefs, PanelSummary } from '@shared/protocol.ts';

/**
 * Setting a panel up from a browser somewhere else.
 *
 * A browser opened with `?panel=<id>&setup=1` is given that panel's settings
 * and shows them, but is not the panel (see "Setting a panel up from
 * somewhere else" in shared/protocol.ts). What is changed there is a DRAFT:
 * it is drawn at once, so the choice can be looked at, and it reaches the
 * panel when Save is pressed and not before. A wall panel in a room people
 * are using should change once, to what was meant, rather than follow every
 * switch tried on the way there.
 *
 * The state is here and the sending is in net/socket.ts, which is the only
 * module that writes `prefs`.
 */

/** Every panel the backend knows of, once asked for. Null until it answers. */
export const panelList = signal<PanelSummary[] | null>(null);

/** What the backend holds for the panel being set up: the draft is laid over this. */
export const setupSaved = signal<PanelPrefs | null>(null);

/** What has been changed here and not saved. Only the keys that differ from `setupSaved`. */
export const setupDraft = signal<Partial<PanelPrefs>>({});

/** Save has been pressed and the backend has not yet answered with the result. */
export const setupSaving = signal(false);

/** How many settings are waiting to be saved. */
export const setupChanges = computed(() => Object.keys(setupDraft.value).length);

/**
 * A panel's id as a name: `living-room` reads "Living room".
 *
 * The id is the only name a panel has, and it is somebody's own word, so it
 * is tidied rather than replaced. Null is the block every unnamed panel
 * shares.
 */
export function panelLabel(id: string | null): string {
  if (id === null) return 'Shared settings';
  const words = id.replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

/** Whether two setting values are the same setting. Lists and layouts compare by content. */
export function sameSetting(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The draft with `key` set to `value`, or with `key` dropped when that is
 * what is saved already: a switch turned on and off again is not a change.
 */
export function drafted(
  draft: Partial<PanelPrefs>,
  saved: PanelPrefs | null,
  key: keyof PanelPrefs,
  value: unknown,
): Partial<PanelPrefs> {
  const next: Record<string, unknown> = { ...draft };
  if (saved && sameSetting(saved[key], value)) delete next[key];
  else next[key] = value;
  return next as Partial<PanelPrefs>;
}

/** The draft less whatever the backend now holds: what is still to be saved. */
export function unsaved(draft: Partial<PanelPrefs>, saved: PanelPrefs): Partial<PanelPrefs> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (!sameSetting(saved[key as keyof PanelPrefs], value)) next[key] = value;
  }
  return next as Partial<PanelPrefs>;
}
