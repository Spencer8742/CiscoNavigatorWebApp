import { signal, computed } from '@preact/signals';
import type {
  AppleTvState,
  DisplayState,
  KeyLightState,
  RoomosState,
  TvState,
} from '@shared/protocol.ts';
import type { ControlButton } from '@shared/config.ts';
import { controlsConfig } from '~/config/index.ts';

/**
 * Macro-page state: the Elgato Key Lights, and which button is mid-press.
 *
 * Key lights, televisions and RoomOS presentations are the things on the
 * Controls screen that HAVE state. An xCommand, an SSH command and a Home
 * Assistant webhook are one-way — a webhook answers 200 whether or not an
 * automation was listening — so there is nothing to reflect back, and
 * pretending otherwise would be a lie the panel tells confidently.
 *
 * What the panel can honestly show for those is that the tap was received and
 * the request was made, which is what `pressing` is for.
 */

/** Every configured key light, newest state from the backend. */
export const keyLights = signal<KeyLightState[]>([]);

export const keyLightsById = computed(() => {
  const map = new Map<string, KeyLightState>();
  for (const light of keyLights.value) map.set(light.id, light);
  return map;
});

/**
 * The state of `all`, as one light.
 *
 * On if ANY light is on, which is what makes the toggle converge a pair that
 * has drifted apart rather than swapping them. Brightness and temperature are
 * the mean, so a slider starting from a pair that disagrees lands somewhere
 * sensible instead of jumping to whichever light happened to be first.
 */
export const allKeyLights = computed<KeyLightState | null>(() => {
  const lights = keyLights.value;
  if (lights.length === 0) return null;

  const live = lights.filter((l) => l.reachable);
  const from = live.length > 0 ? live : lights;
  const mean = (pick: (l: KeyLightState) => number): number =>
    Math.round(from.reduce((sum, l) => sum + pick(l), 0) / from.length);

  return {
    id: 'all',
    name: 'All Key Lights',
    reachable: live.length > 0,
    on: from.some((l) => l.on),
    brightness: mean((l) => l.brightness),
    temperature: mean((l) => l.temperature),
  };
});

/**
 * What each television is showing, by config id.
 *
 * Pushed by the backend, which subscribes to the set rather than polling it —
 * so this follows the TV's own remote as well as the panel's keys. A missing
 * entry, or a null input, means the panel genuinely does not know: the set is
 * off, or on something that is not an input.
 */
export const tvs = signal<TvState[]>([]);
export const appleTvs = signal<AppleTvState[]>([]);

/**
 * The Apple TV last picked on the Apple TV screen, by id. Plex offers it
 * first under "Play on", since it is the one the person was just looking at.
 */
export const selectedAppleTv = signal<string | null>(null);
export const appleTvsById = computed(() => new Map(appleTvs.value.map((tv) => [tv.id, tv])));

export const tvsById = computed(() => new Map(tvs.value.map((t) => [t.id, t])));

/** What a `tv:` key's television is showing, or null when nothing is known. */
export function tvStateOf(id: string): TvState | null {
  return tvsById.value.get(id) ?? null;
}

/**
 * What each RoomOS device in `controls.roomos` is presenting, by config id.
 *
 * Pushed by the backend from the device's own xAPI feedback, so it follows a
 * laptop being plugged in or a source chosen on the device's screen.
 */
export const roomos = signal<RoomosState[]>([]);
export const roomosById = computed(() => new Map(roomos.value.map((d) => [d.id, d])));

export function roomosStateOf(id: string): RoomosState | null {
  return roomosById.value.get(id) ?? null;
}

/**
 * Each Samsung MDC display in `controls.displays`, by config id. Polled by
 * the backend (MDC pushes nothing) and re-read after every command.
 */
export const displays = signal<DisplayState[]>([]);
export const displaysById = computed(() => new Map(displays.value.map((d) => [d.id, d])));

export function displayStateOf(id: string): DisplayState | null {
  return displaysById.value.get(id) ?? null;
}

/** Resolve what a `light:` item addresses — one light, or all of them. */
export function keyLightFor(id: string): KeyLightState | null {
  return id === 'all' ? allKeyLights.value : (keyLightsById.value.get(id) ?? null);
}

/* ── Press feedback ────────────────────────────────────────────────────────
   A macro button has no state to flip, so without this a tap on "Hang Up"
   produces a 90 ms press animation and then nothing — indistinguishable, on a
   touchscreen you are not sure registered the touch, from a tap that missed.
   A brief confirmation tick is the smallest honest acknowledgement: it says
   the request went, not that the far end did anything. */

/** Button ids currently showing their confirmation, with their timers. */
export const pressed = signal<ReadonlySet<string>>(new Set());

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Long enough to read as deliberate, short enough not to feel like a lock. */
const CONFIRM_MS = 900;

export function markPressed(id: string): void {
  clearTimeout(timers.get(id));

  const next = new Set(pressed.value);
  next.add(id);
  pressed.value = next;

  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      const after = new Set(pressed.value);
      after.delete(id);
      pressed.value = after;
    }, CONFIRM_MS),
  );
}

/**
 * Drop a confirmation early, when the backend reports the press failed.
 *
 * A tick that stays up for its full 900 ms next to a "Desk Pro is not
 * reachable" toast is the panel contradicting itself.
 */
export function clearPressed(id: string): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (!pressed.value.has(id)) return;
  const next = new Set(pressed.value);
  next.delete(id);
  pressed.value = next;
}

/**
 * The live second line for a key, or null for a key with nothing to report.
 *
 * Shared by the page grid and a device tile's key row, so a Presentation key
 * says what is on screen wherever it is drawn.
 */
export function liveLabelOf(button: ControlButton): { text: string; assumed: boolean } | null {
  return tvLabel(button) ?? roomosLabel(button);
}

/**
 * The current input, for a key that cycles them. Null for every other key, so
 * nothing else grows a second line.
 *
 * An em dash when nothing at all is known — the set is off, or on something
 * that is not an input. `assumed` marks an input the panel selected but the
 * television has not confirmed, which is all there is to go on for a set that
 * never reports its foreground app.
 */
function tvLabel(button: ControlButton): { text: string; assumed: boolean } | null {
  const action = button.actions.find((a) => a.kind === 'tv' && a.op === 'next');
  if (!action || action.kind !== 'tv') return null;
  return tvInputOf(action.tv) ?? { text: '—', assumed: false };
}

/**
 * What a television is showing, named the way the room names it and falling
 * back to the socket id — or null when nothing is known. `assumed` as above.
 */
export function tvInputOf(id: string): { text: string; assumed: boolean } | null {
  const state = tvStateOf(id);
  if (!state?.input) return null;
  const tv = controlsConfig.value.tvs.find((t) => t.id === id);
  const named = tv?.inputs.find((i) => i.source === state.input);
  return { text: named?.name ?? state.input, assumed: !state.confirmed };
}

/* ── One order for the input keys on a card ─────────────────────────────── */

/** What two screens both have to call an input for it to be the same one. */
function inputKey(input: { source: string; name?: string }): string {
  return (input.name ?? input.source).trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The place each input name has on a card, which is the same place on every
 * card.
 *
 * Each screen lists its own inputs in its own order, and two screens that
 * share a laptop and a desktop were drawn "Mac Studio | Laptop" on one card
 * and "Laptop | Mac Studio" on the one beside it: the same two keys, swapped,
 * a card apart. Where a name sits is not a fact about one screen, so it is
 * settled once — the order the names first come up in, reading the pages
 * from the first and each page's cards from the top. The first card decides
 * for the names it has; a later screen's own extras follow them.
 *
 * Only a card that draws keys has a say. A screen with one input, or a card
 * with `inputs: false`, shows none and so orders none.
 *
 * This is where the keys are drawn and nothing more: what a `next` key steps
 * through is still the screen's own list, in the backend.
 */
const inputPlaces = computed(() => {
  const cfg = controlsConfig.value;
  const places = new Map<string, number>();
  for (const page of cfg.pages) {
    for (const item of page.items) {
      if ((item.type !== 'display' && item.type !== 'tv') || !item.inputs) continue;
      const screen =
        item.type === 'display'
          ? cfg.displays.find((d) => d.id === item.display)
          : cfg.tvs.find((t) => t.id === item.tv);
      if (!screen || screen.inputs.length < 2) continue;
      for (const input of screen.inputs) {
        const key = inputKey(input);
        if (!places.has(key)) places.set(key, places.size);
      }
    }
  }
  return places;
});

/** A screen's inputs in the order its card draws them. See `inputPlaces`. */
export function cardInputs<T extends { source: string; name?: string }>(inputs: readonly T[]): T[] {
  const places = inputPlaces.value;
  // A name no card has (a screen that is on no page) goes after the rest,
  // in the order it was listed: the sort is stable.
  const place = (input: T) => places.get(inputKey(input)) ?? places.size;
  return [...inputs].sort((a, b) => place(a) - place(b));
}

/**
 * What a RoomOS device is presenting, for a key that steps through its
 * inputs. Never `assumed`: the device reports every change itself, so there
 * is nothing weaker to fall back on. An em dash when nothing is presented
 * or the device cannot be reached.
 */
function roomosLabel(button: ControlButton): { text: string; assumed: boolean } | null {
  const action = button.actions.find((a) => a.kind === 'roomos' && a.op === 'next');
  if (!action || action.kind !== 'roomos') return null;

  const state = roomosStateOf(action.device);
  if (!state?.reachable || state.connector === null) return { text: '—', assumed: false };

  const dev = controlsConfig.value.roomos.find((d) => d.id === action.device);
  const named = dev?.inputs.find((i) => i.connector === state.connector)?.name;
  const type = state.connectors.find((c) => c.id === state.connector)?.type;
  return { text: named ?? type ?? `Input ${state.connector}`, assumed: false };
}
