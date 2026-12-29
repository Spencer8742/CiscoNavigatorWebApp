import { computed, signal } from '@preact/signals';
import { getPanelId } from '~/net/auth.ts';
import { TimerStore, upcoming, type PanelTimer } from '~/timers/model.ts';

const store = new TimerStore();
export const timers = signal<PanelTimer[]>([]);
export const timerNow = signal(Date.now());
export const ringingTimers = computed(() => timers.value.filter((timer) => timer.state === 'ringing'));
/** The timers still in flight, the next to want somebody first: what Home's key and the idle screen show. */
export const upcomingTimers = computed(() => upcoming(timers.value));
let key = '';
let ticker: ReturnType<typeof setTimeout> | undefined;
export const timerStorageFailed = signal(false);

function publish(): void {
  timers.value = store.items;
  timerNow.value = Date.now();
  try { localStorage.setItem(key, store.serialize()); timerStorageFailed.value = false; }
  catch { timerStorageFailed.value = true; }
  schedule();
}

function tick(): void {
  timerNow.value = Date.now();
  if (store.tick()) publish();
  else schedule();
}

function schedule(): void {
  clearTimeout(ticker);
  ticker = undefined;
  if (store.items.some((timer) => timer.state === 'running')) ticker = setTimeout(tick, 1000 - Date.now() % 1000 + 10);
}

export function startTimers(): void {
  if (key) return;
  key = `np.timers.${getPanelId() ?? 'default'}`;
  try { store.restore(localStorage.getItem(key)); } catch { timerStorageFailed.value = true; }
  publish();
  document.addEventListener('visibilitychange', tick);
}

export function createTimer(durationMs: number, label?: string): void {
  store.start(durationMs, label);
  publish();
}

export function updateTimer(id: string, operation: Parameters<TimerStore['update']>[1]): void {
  store.update(id, operation);
  publish();
}

/** Forget the timers that have rung and been dismissed: see `TimerStore.clearFinished`. */
export function clearFinishedTimers(): void {
  if (store.clearFinished()) publish();
}

export function dismissTimerAlerts(): void {
  for (const timer of store.items) if (timer.state === 'ringing') store.update(timer.id, 'dismiss');
  publish();
}
