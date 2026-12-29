export type TimerState = 'running' | 'paused' | 'ringing' | 'finished';
export interface PanelTimer {
  id: string;
  label: string;
  durationMs: number;
  remainingMs: number;
  deadline: number | null;
  state: TimerState;
}
export const MAX_TIMERS = 12;
export const MAX_DURATION_MS = 86400000;

export function remaining(timer: PanelTimer, now: number): number {
  return timer.state === 'running' && timer.deadline !== null
    ? Math.max(0, timer.deadline - now) : timer.remainingMs;
}

export function formatCountdown(ms: number): string {
  const seconds = Math.ceil(Math.max(0, ms) / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = String(seconds % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function durationLabel(ms: number): string {
  const total = Math.round(ms / 1000);
  return [[Math.floor(total / 3600), 'hour'], [Math.floor(total / 60) % 60, 'minute'], [total % 60, 'second']]
    .filter(([n]) => n !== 0).map(([n, unit]) => `${n} ${unit}${n === 1 ? '' : 's'}`).join(' ');
}

/**
 * The name somebody gave a timer, or null for one named after its length.
 *
 * An unnamed timer's label is its length in words, which is right in the
 * popup and wrong beside a countdown: `5 minutes` next to `3:12` reads as a
 * second number, and it is stale as soon as a minute is added.
 */
export function timerName(timer: PanelTimer): string | null {
  return /^(\d+ (hour|minute|second)s?( |$))+$/.test(timer.label) ? null : timer.label;
}

/**
 * The timers that are still in flight, the one that will want somebody first
 * at the front: anything ringing, then what is running by when it ends, then
 * what is paused by how much it has left.
 *
 * This is the order the Home key and the idle screen show them in. Both have
 * room for very little, so what they lead with has to be the next thing that
 * is going to happen. A running timer ends at its deadline whatever the time
 * is now, so the order needs no clock and only changes when a timer does.
 */
export function upcoming(items: readonly PanelTimer[]): PanelTimer[] {
  const rank = (timer: PanelTimer): number => (timer.state === 'ringing' ? 0 : timer.state === 'running' ? 1 : 2);
  const when = (timer: PanelTimer): number => (timer.state === 'running' ? (timer.deadline ?? 0) : timer.remainingMs);
  return items
    .filter((timer) => timer.state !== 'finished')
    .sort((a, b) => rank(a) - rank(b) || when(a) - when(b));
}

/**
 * A duration as it is typed on the popup's keypad: up to six digits, read
 * from the right as seconds, minutes and hours, the way a microwave reads
 * them. `5`, `0`, `0` is five minutes.
 *
 * A keypad and not three number fields, because a number field on the
 * Navigator raises a keyboard with no numeric mode (docs/ROOMOS.md §6) for
 * what is at most six presses on keys the size of a finger.
 */
export const ENTRY_DIGITS = 6;

/** Add what a key carries (`7`, or `00`) to the right of what was typed. */
export function typeDigits(entry: string, digits: string): string {
  if (!/^\d*$/.test(digits)) return entry;
  // Leading zeros are not digits somebody typed: `0`, `0`, `5` is `5`.
  const next = (entry + digits).replace(/^0+/, '');
  return next.length > ENTRY_DIGITS ? entry : next;
}

/** The hours, minutes and seconds typed so far, each as two figures. */
export function entryFields(entry: string): [string, string, string] {
  const padded = entry.padStart(ENTRY_DIGITS, '0');
  return [padded.slice(0, 2), padded.slice(2, 4), padded.slice(4, 6)];
}

/**
 * What was typed, as a duration. `90` is ninety seconds and `130` a minute
 * and a half: the fields are added up, not checked against sixty, because
 * somebody who types ninety seconds means ninety seconds.
 */
export function entryMs(entry: string): number {
  const [hours, minutes, seconds] = entryFields(entry).map(Number) as [number, number, number];
  return (hours * 3600 + minutes * 60 + seconds) * 1000;
}

/** Whether a duration is one a timer can be started for. */
export function validDuration(ms: number): boolean {
  return Number.isFinite(ms) && ms >= 1000 && ms <= MAX_DURATION_MS;
}

let idSeq = 0;

/**
 * A fresh timer id. Not `crypto.randomUUID()` alone: that exists only in
 * secure contexts, and the Unraid quick start serves the panel over plain
 * http://, where it is missing and no timer could ever be started.
 * getRandomValues is available either way; the counter is the last resort.
 */
export function newTimerId(c: Partial<Crypto> | undefined = globalThis.crypto): string {
  try {
    if (typeof c?.randomUUID === 'function') return c.randomUUID();
    if (typeof c?.getRandomValues === 'function') {
      const bytes = c.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Fall through to the counter.
  }
  idSeq += 1;
  return `t${Date.now().toString(36)}-${idSeq}`;
}

/** Absolute deadlines survive navigation, reloads, and delayed browser ticks. */
export class TimerStore {
  items: PanelTimer[] = [];
  constructor(private now: () => number = Date.now, private newId: () => string = () => newTimerId()) {}

  start(durationMs: number, label?: string): PanelTimer {
    if (!validDuration(durationMs)) throw new Error('Choose a timer from 1 second to 24 hours.');
    if (this.items.length >= MAX_TIMERS) throw new Error('Remove a timer before adding another.');
    const timer: PanelTimer = { id: this.newId(), label: label?.trim().slice(0, 40) || durationLabel(durationMs),
      durationMs, remainingMs: durationMs, deadline: this.now() + durationMs, state: 'running' };
    this.items = [...this.items, timer];
    return timer;
  }

  update(id: string, operation: 'pause' | 'resume' | 'cancel' | 'restart' | 'dismiss' | 'add-minute'): void {
    this.tick();
    if (operation === 'cancel') { this.items = this.items.filter((timer) => timer.id !== id); return; }
    this.items = this.items.map((timer) => {
      if (timer.id !== id) return timer;
      if (operation === 'pause' && timer.state === 'running')
        return { ...timer, state: 'paused', remainingMs: remaining(timer, this.now()), deadline: null };
      if (operation === 'resume' && timer.state === 'paused')
        return { ...timer, state: 'running', deadline: this.now() + timer.remainingMs };
      if (operation === 'restart')
        return { ...timer, state: 'running', remainingMs: timer.durationMs, deadline: this.now() + timer.durationMs };
      if (operation === 'dismiss' && timer.state === 'ringing') return { ...timer, state: 'finished' };
      if (operation === 'add-minute' && (timer.state === 'running' || timer.state === 'paused')) {
        const ms = Math.min(MAX_DURATION_MS, remaining(timer, this.now()) + 60000);
        return { ...timer, remainingMs: ms, durationMs: Math.min(MAX_DURATION_MS, timer.durationMs + 60000),
          deadline: timer.state === 'running' ? this.now() + ms : null };
      }
      return timer;
    });
  }

  /**
   * Forget the timers that have rung and been dismissed. Returns whether
   * there were any.
   *
   * A finished timer is kept for as long as the popup that showed it ending
   * stays open, so it can be started again from there. Kept any longer it is
   * a row of `0:00` in front of whoever opens the popup next to set a new
   * one, and twelve of them are a panel that can start no more timers.
   */
  clearFinished(): boolean {
    const kept = this.items.filter((timer) => timer.state !== 'finished');
    if (kept.length === this.items.length) return false;
    this.items = kept;
    return true;
  }

  tick(): boolean {
    let changed = false;
    this.items = this.items.map((timer) => {
      if (timer.state !== 'running' || remaining(timer, this.now()) > 0) return timer;
      changed = true;
      return { ...timer, state: 'ringing', remainingMs: 0, deadline: null };
    });
    return changed;
  }

  restore(raw: string | null): void {
    try {
      const data: unknown = JSON.parse(raw ?? 'null');
      if (!data || typeof data !== 'object' || !('version' in data) || data.version !== 1 || !('timers' in data) || !Array.isArray(data.timers)) return;
      const ids = new Set<string>();
      this.items = data.timers.filter((value: unknown): value is PanelTimer => {
        if (!value || typeof value !== 'object') return false;
        const t = value as PanelTimer;
        if (typeof t.id !== 'string' || !t.id || ids.has(t.id) || typeof t.label !== 'string' || t.label.length > 40 ||
          !Number.isFinite(t.durationMs) || t.durationMs < 1000 || t.durationMs > MAX_DURATION_MS ||
          !Number.isFinite(t.remainingMs) || t.remainingMs < 0 || t.remainingMs > MAX_DURATION_MS ||
          !['running', 'paused', 'ringing', 'finished'].includes(t.state) ||
          (t.state === 'running' ? typeof t.deadline !== 'number' || !Number.isFinite(t.deadline) || t.deadline > this.now() + MAX_DURATION_MS : t.deadline !== null)) return false;
        ids.add(t.id);
        return true;
      }).slice(0, MAX_TIMERS);
      this.tick();
    } catch { /* A damaged cache must not prevent the dashboard from starting. */ }
  }

  serialize(): string { return JSON.stringify({ version: 1, timers: this.items }); }
}
