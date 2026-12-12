/**
 * Optimistic writes the backend has not confirmed yet, and how to undo them.
 *
 * Every control writes its new value before the command leaves (see
 * state/actions.ts), on the understanding that the real state follows and
 * overwrites it. That holds when the command works. When it fails, nothing
 * follows: Home Assistant emits no state_changed for a refused service call,
 * and a speaker that never moved pushes nothing. Without this the tile would
 * keep claiming a light is on, for as long as the panel runs, while the toast
 * that said otherwise has long faded.
 *
 * So each key (an entity, a speaker) written optimistically remembers its
 * `base`, the last state the backend vouched for, and is put back to it when:
 *
 *  - the backend answers one of the commands that carried the write with an
 *    `error` (matched on `ref`), or
 *  - `ttlMs` pass after the latest write. By then any real answer would have
 *    arrived, and the store keeps `base` current with everything the backend
 *    has said since, so putting it back shows the truth either way.
 *
 * Both maps only hold keys written in the last `ttlMs`, so they stay small on
 * a panel that runs for weeks.
 */

/** Longer than any real round trip; short enough that a lie does not linger. */
export const UNCONFIRMED_TTL_MS = 8000;

/** Requests remembered at once. A long drag sends ~8 a second; this is plenty. */
const MAX_REQUESTS = 64;

interface Entry<V> {
  base: V;
  timer: ReturnType<typeof setTimeout>;
}

export class Unconfirmed<K, V> {
  readonly #entries = new Map<K, Entry<V>>();
  /** Which keys each in-flight request's write touched. */
  readonly #requests = new Map<number, readonly K[]>();

  constructor(
    private readonly restore: (key: K, base: V) => void,
    private readonly ttlMs = UNCONFIRMED_TTL_MS,
  ) {}

  /**
   * Call just BEFORE an optimistic write to `key`. `current` is read only for
   * the first write since the last confirmed state: a second write must not
   * mistake the first one's guess for the truth.
   */
  wrote(key: K, current: () => V): void {
    const entry = this.#entries.get(key);
    const timer = setTimeout(() => this.settle(key), this.ttlMs);
    if (entry) {
      clearTimeout(entry.timer);
      entry.timer = timer;
    } else {
      this.#entries.set(key, { base: current(), timer });
    }
  }

  /** The backend said something new about `key`: keep what we fall back to current. */
  rebase(key: K, update: (base: V) => V): void {
    const entry = this.#entries.get(key);
    if (entry) entry.base = update(entry.base);
  }

  /** Request `ref` carried the pending writes to `keys`. Keys with none are ignored. */
  sent(ref: number, keys: readonly K[]): void {
    const live = keys.filter((key) => this.#entries.has(key));
    if (live.length === 0) return;
    if (this.#requests.size >= MAX_REQUESTS) {
      const oldest = this.#requests.keys().next();
      if (!oldest.done) this.#requests.delete(oldest.value);
    }
    this.#requests.set(ref, live);
  }

  /** Request `ref` failed: undo the writes it carried. True if it was one of ours. */
  failed(ref: number): boolean {
    const keys = this.#requests.get(ref);
    if (!keys) return false;
    this.#requests.delete(ref);
    for (const key of keys) this.settle(key);
    return true;
  }

  /** Put `key` back to what the backend last said, and stop tracking it. */
  settle(key: K): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#entries.delete(key);
    // Nothing left to undo means no request can undo anything either.
    if (this.#entries.size === 0) this.#requests.clear();
    this.restore(key, entry.base);
  }

  /** Forget everything without restoring: the store was just replaced wholesale. */
  clear(): void {
    for (const entry of this.#entries.values()) clearTimeout(entry.timer);
    this.#entries.clear();
    this.#requests.clear();
  }

  /** Keys awaiting confirmation. Tests and diagnostics only. */
  get size(): number {
    return this.#entries.size;
  }
}
