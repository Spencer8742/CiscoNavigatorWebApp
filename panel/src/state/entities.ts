import { signal, type Signal } from '@preact/signals';
import type { EntityDiff, EntityState, StatePatch } from '@shared/protocol.ts';
import { Unconfirmed } from '~/state/unconfirmed.ts';

/**
 * The entity store: one signal per entity.
 *
 * This is the single most important performance decision in the panel.
 *
 * The naive design keeps all entities in one object and re-renders whatever
 * subscribes to it. With ~200 entities in a busy house you get a re-render
 * storm: a motion sensor tripping in the hall re-runs every component on
 * screen. On a CPU that RoomOS deliberately deprioritises behind the video
 * pipeline (docs/ROOMOS.md §2), that is visible jank.
 *
 * Here, each entity owns a signal. A component that reads
 * `entity('light.kitchen').value` subscribes to THAT entity alone. When the
 * hall sensor changes, the kitchen light's subtree is not touched — no
 * component function runs, no VDOM is diffed. Update cost scales with what
 * changed, not with what is on screen.
 */

const store = new Map<string, Signal<EntityState | null>>();

/**
 * Entities showing an optimistic value, each with the state Home Assistant
 * last sent for it underneath. See state/unconfirmed.ts.
 */
const unconfirmed = new Unconfirmed<string, EntityState | null>((id, base) => {
  entity(id).value = base;
});

/**
 * Get (or lazily create) the signal for an entity.
 *
 * Creating on demand means a component can reference an entity that Home
 * Assistant has not sent yet — during startup, or because it is genuinely
 * missing from HA — and it will simply render its unavailable state, then
 * light up when the entity appears. No null checks scattered through the UI,
 * no crash from a typo in dashboard.yaml.
 */
export function entity(id: string): Signal<EntityState | null> {
  let sig = store.get(id);
  if (!sig) {
    sig = signal<EntityState | null>(null);
    store.set(id, sig);
  }
  return sig;
}

/** Snapshot read, for logic that should not subscribe. */
export function peekEntity(id: string): EntityState | null {
  return store.get(id)?.peek() ?? null;
}

/** Replace the whole world. Used on `hello`, including after a reconnect. */
export function applySnapshot(states: Record<string, EntityState>): void {
  // Every optimistic value is replaced below, and a request sent on the old
  // connection will never be answered.
  unconfirmed.clear();
  // Null out anything that has vanished, rather than deleting the signal —
  // components holding a reference keep working and just render unavailable.
  for (const [id, sig] of store) {
    if (!(id in states) && sig.peek() !== null) sig.value = null;
  }
  for (const id in states) {
    const next = states[id];
    if (next) entity(id).value = next;
  }
}

/**
 * Apply an incremental patch.
 *
 * Mirrors Home Assistant's own `subscribe_entities` diff format, so this is
 * the same logic the backend runs — written once, in one shape, on both ends.
 */
export function applyPatch(patch: StatePatch): void {
  if (patch.add) {
    for (const id in patch.add) {
      const next = patch.add[id];
      if (!next) continue;
      entity(id).value = next;
      unconfirmed.rebase(id, () => next);
    }
  }

  if (patch.chg) {
    for (const id in patch.chg) {
      const diff = patch.chg[id];
      if (!diff) continue;
      const sig = entity(id);
      const prev = sig.peek();
      if (!prev) continue; // a change for an entity we never saw added

      sig.value = merge(id, prev, diff);
      // The same change, applied under any optimistic value as well, so that
      // undoing the guess lands on what Home Assistant says now rather than
      // on what it said before the tap.
      unconfirmed.rebase(id, (base) => base && merge(id, base, diff));
    }
  }

  if (patch.del) {
    for (const id of patch.del) {
      const sig = store.get(id);
      if (sig && sig.peek() !== null) sig.value = null;
      unconfirmed.rebase(id, () => null);
    }
  }
}

function merge(id: string, prev: EntityState, diff: EntityDiff): EntityState {
  // Attributes are copied rather than mutated: signals compare by
  // reference, and mutating in place would silently skip the update.
  let attrs = prev.a;
  if (diff.a || diff.r) {
    attrs = { ...prev.a };
    if (diff.a) Object.assign(attrs, diff.a);
    if (diff.r) for (const key of diff.r) delete attrs[key];
  }
  return {
    id,
    s: diff.s ?? prev.s,
    a: attrs,
    lc: diff.lc ?? prev.lc,
    lu: diff.lu ?? prev.lu,
  };
}

/**
 * Optimistic local write.
 *
 * When a finger moves a brightness slider we update the signal immediately so
 * the thumb tracks the finger in the same frame, then send the command. Home
 * Assistant's real state arrives ~20 ms later and overwrites this — normally
 * with the same value, so nothing visibly changes.
 *
 * A failed command produces no state at all, so the write is also tracked:
 * an `error` for the request that carried it (`trackCall`, `failCall`), or
 * eight seconds without confirmation, puts back what Home Assistant last
 * said. The UI must never keep claiming a light is on when it isn't.
 */
export function optimistic(id: string, s: string, attrs?: Record<string, unknown>): void {
  const sig = entity(id);
  unconfirmed.wrote(id, () => sig.peek());
  const prev = sig.peek();
  const now = Date.now();
  sig.value = {
    id,
    s,
    a: attrs ? { ...(prev?.a ?? {}), ...attrs } : (prev?.a ?? {}),
    lc: prev?.s === s ? (prev?.lc ?? now) : now,
    lu: now,
  };
}

/** Request `ref` carried the optimistic write to `id`, if there is one. */
export function trackCall(ref: number, id: string): void {
  unconfirmed.sent(ref, [id]);
}

/** Request `ref` was refused: undo the optimistic write it carried. */
export function failCall(ref: number): boolean {
  return unconfirmed.failed(ref);
}

/** Diagnostics only (Settings screen). */
export function entityCount(): number {
  let n = 0;
  for (const sig of store.values()) if (sig.peek() !== null) n += 1;
  return n;
}
