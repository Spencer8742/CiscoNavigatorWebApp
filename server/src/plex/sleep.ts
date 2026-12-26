import { logger } from '~/lib/log.ts';
import type { PlexPlaying, PlexSleep } from '@shared/protocol.ts';
import { positionAt } from '~/plex/items.ts';
import { messageOf } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Sleep timers: stop a player later, when nobody is awake to do it.
 *
 * Two kinds. "In 30 minutes" is a clock. "At the end of this episode" is the
 * one a clock cannot do, because where the end is moves with every pause and
 * every skip — so it is aimed again each time the player is read, and it has
 * a second way to fire: the moment the player is found to have gone on to
 * something else, that something is stopped.
 *
 * Held here, in the backend, rather than on the panel that set it: a panel
 * that dims, reloads or loses its Wi-Fi at midnight must not be why the
 * television is still on at three. Not kept across a restart of the backend.
 *
 * ## When a timer is dropped without firing
 *
 * When its room has had nothing on for a couple of minutes. A film that ends
 * by itself, or that somebody stops, leaves a timer for nothing — and one
 * left armed would stop whatever is put on tomorrow. The couple of minutes is
 * for the gap between one episode and the next, which is not "nothing on".
 */

/**
 * How long before the end "the end" is. Late enough to be the last seconds
 * of the credits, early enough that the player has not started the next.
 */
const END_EARLY_S = 3;
/** How long a room may show nothing before its timer is taken to be for nothing. */
const IDLE_GRACE_MS = 2 * 60_000;
/** A player that would not stop is asked once more, this much later. */
const RETRY_MS = 5_000;

interface Armed {
  sleep: PlexSleep;
  /** For `end`: what was playing when it was set. */
  item: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Since when the room has had nothing on. */
  idleSince: number | null;
}

export interface SleepDeps {
  /** What a room is playing, as last read. */
  playingAt: (target: string) => PlexPlaying | null;
  stop: (target: string) => Promise<void>;
  /** A timer was set, taken off, or went off. */
  onChange: () => void;
}

export class SleepTimers {
  readonly #deps: SleepDeps;
  readonly #armed = new Map<string, Armed>();

  constructor(deps: SleepDeps) {
    this.#deps = deps;
  }

  /** Whether any is set — which is a reason to keep reading the players with no panel connected. */
  get armed(): boolean {
    return this.#armed.size > 0;
  }

  of(target: string): PlexSleep | null {
    return this.#armed.get(target)?.sleep ?? null;
  }

  /** `after` is minutes, or `'end'` for when `playing` finishes. Replaces any timer already there. */
  set(target: string, after: number | 'end', playing: PlexPlaying): void {
    if (after === 'end' && playing.duration === null) {
      throw new Error('Plex does not say how long that is, so there is no end to wait for');
    }
    this.#disarm(target);
    if (after === 'end') {
      const entry: Armed = { sleep: { kind: 'end' }, item: playing.item.id, timer: undefined, idleSince: null };
      this.#armed.set(target, entry);
      this.#aim(target, entry, playing);
    } else {
      const ms = after * 60_000;
      const entry: Armed = { sleep: { kind: 'time', at: Date.now() + ms }, item: null, timer: undefined, idleSince: null };
      this.#armed.set(target, entry);
      entry.timer = setTimeout(() => void this.#fire(target, entry), ms);
      entry.timer.unref();
    }
    this.#deps.onChange();
  }

  clear(target: string): void {
    if (this.#disarm(target)) this.#deps.onChange();
  }

  /** The players have just been read, or one was just told something. */
  seen(): void {
    const now = Date.now();
    for (const [target, entry] of [...this.#armed]) {
      const playing = this.#deps.playingAt(target);
      if (!playing) {
        entry.idleSince ??= now;
        if (entry.sleep.kind === 'end') {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        if (now - entry.idleSince > IDLE_GRACE_MS) this.clear(target);
        continue;
      }
      entry.idleSince = null;
      if (entry.sleep.kind !== 'end') continue;
      // It has gone on to the next one: this is the end that was meant.
      if (playing.item.id !== entry.item) void this.#fire(target, entry);
      else this.#aim(target, entry, playing);
    }
  }

  /** Forget everything; nothing fires afterwards. */
  stop(): void {
    for (const entry of this.#armed.values()) clearTimeout(entry.timer);
    this.#armed.clear();
  }

  /** Point an `end` timer at where the end is now. */
  #aim(target: string, entry: Armed, playing: PlexPlaying): void {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    // Paused, the end is not coming; it is aimed again when it plays.
    if (playing.state !== 'playing' || playing.duration === null) return;
    const left = playing.duration - positionAt(playing, Date.now());
    entry.timer = setTimeout(() => this.#atEnd(target, entry), Math.max(0, (left - END_EARLY_S) * 1000));
    entry.timer.unref();
  }

  /** The moment an `end` timer was aimed at: stop, if that is still where it is. */
  #atEnd(target: string, entry: Armed): void {
    if (this.#armed.get(target) !== entry) return;
    const playing = this.#deps.playingAt(target);
    if (!playing) return;
    const left = playing.duration === null ? 0 : playing.duration - positionAt(playing, Date.now());
    if (playing.item.id === entry.item && (playing.state !== 'playing' || left > END_EARLY_S + 1)) {
      // It was paused or wound back since; `seen` aims it again.
      this.#aim(target, entry, playing);
      return;
    }
    void this.#fire(target, entry);
  }

  async #fire(target: string, entry: Armed): Promise<void> {
    if (this.#armed.get(target) !== entry) return;
    this.#disarm(target);
    this.#deps.onChange();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.#deps.playingAt(target)) return;
      try {
        await this.#deps.stop(target);
        log.info(`Sleep timer: stopped ${target}`);
        return;
      } catch (error) {
        log.warn(`Sleep timer: ${target} did not stop (${messageOf(error)})`);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, RETRY_MS).unref();
        });
      }
    }
  }

  #disarm(target: string): boolean {
    const entry = this.#armed.get(target);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.#armed.delete(target);
    return true;
  }
}
