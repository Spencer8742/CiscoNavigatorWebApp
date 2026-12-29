import { useEffect, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { Sheet } from '~/components/Sheet.tsx';
import {
  clearFinishedTimers, createTimer, dismissTimerAlerts, ringingTimers, timers, timerNow, timerStorageFailed, updateTimer,
} from '~/state/timers.ts';
import {
  durationLabel, entryFields, entryMs, formatCountdown, remaining, typeDigits, validDuration, type PanelTimer,
} from '~/timers/model.ts';
import { showToast, timersOpen } from '~/state/ui.ts';

/**
 * The timer popup: the timers this panel is running, and the keypad that
 * starts another.
 *
 * It opens on the keypad when there are no timers, which is what somebody
 * who pressed Home's timer key came for, and on the timers when there are
 * some, with the keypad one press away behind the plus.
 */
export function TimerSheet() {
  const [adding, setAdding] = useState(false);
  const open = timersOpen.value;
  const list = timers.value;
  const showForm = adding || list.length === 0;

  /*
   * Closing the popup forgets the timers that have finished, which is what
   * makes "no timers" above true for somebody who has used one before.
   *
   * Here, and not where it is closed: it is closed from half a dozen places
   * (its own key, a press outside, a page change, Assist, going idle), and
   * this is the one that sees all of them. See `TimerStore.clearFinished`.
   */
  useEffect(() => {
    if (open) return;
    setAdding(false);
    clearFinishedTimers();
  }, [open]);

  if (!open) return null;

  return (
    <Sheet title="Timers" onClose={() => { dismissTimerAlerts(); timersOpen.value = false; }} actions={
      // With no timers the keypad is all there is, and there is nothing to
      // put it away for.
      list.length > 0 ? (
        <Pressable class="timer-tool p-sm" onPress={() => setAdding(!adding)} ariaLabel={adding ? 'Close new timer' : 'New timer'}>
          <Icon name={adding ? 'close' : 'plus'} />
        </Pressable>
      ) : null
    }>
      <div class="timer-body">
        {timerStorageFailed.value ? <p role="alert">Timers cannot be saved on this device. Keep the app open.</p> : null}
        {showForm ? <Composer onStarted={() => setAdding(false)} /> : null}
        <div class="timer-list" data-count={list.length}>
          {list.map((timer) => <Timer key={timer.id} timer={timer} />)}
        </div>
      </div>
    </Sheet>
  );
}

/** The keypad's keys, in the order they are laid out; the last place is Delete. */
const PAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0'] as const;

/** Timers started with one press, in minutes. */
const PRESETS = [1, 5, 10, 15] as const;

const UNITS = [['h', 'hours'], ['m', 'minutes'], ['s', 'seconds']] as const;

/**
 * A new timer: a length typed on the keypad or picked from the presets, and
 * a name for it if it wants one.
 *
 * The length is typed on keys drawn here, not into number fields. A field
 * raises the device's keyboard, and the Navigator's has no numeric mode
 * (docs/ROOMOS.md §6): that is a full keyboard over the popup to enter two
 * figures. The name is still a field, because a name is text, and it is the
 * one thing here nobody has to fill in.
 */
function Composer({ onStarted }: { onStarted: () => void }) {
  const [entry, setEntry] = useState('');
  const [label, setLabel] = useState('');
  const duration = entryMs(entry);
  const ready = validDuration(duration);
  const fields = entryFields(entry);

  const start = (ms: number): void => {
    try { createTimer(ms, label); onStarted(); }
    catch (error) { showToast(error instanceof Error ? error.message : 'Timer could not start', 'error'); }
  };

  // A real keyboard, where there is one, types on the keypad: the popup is
  // also used from a browser, and there the figures are under the fingers.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // Not while the name is being typed, where a digit is part of a name.
      if (event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^\d$/.test(event.key)) setEntry((now) => typeDigits(now, event.key));
      else if (event.key === 'Backspace') setEntry((now) => now.slice(0, -1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <form class="timer-composer" onSubmit={(event) => { event.preventDefault(); if (ready) start(duration); }}>
      <div class="timer-entry">
        <div
          class="timer-readout tnum"
          role="status"
          aria-label={entry ? `Timer length: ${durationLabel(duration) || '0 seconds'}` : 'Timer length: not set'}
        >
          {UNITS.map(([unit, name], i) => (
            // Lit from the first figure typed into it: `5`, `0`, `0` lights
            // minutes and seconds and leaves the hours faint.
            <span class="timer-readout-field" key={name} data-set={entry.length > 4 - 2 * i ? '' : undefined}>
              {fields[i]}<span class="timer-readout-unit">{unit}</span>
            </span>
          ))}
        </div>
        <div class="timer-pad" role="group" aria-label="Timer length">
          {PAD_KEYS.map((key) => (
            <Pressable key={key} class="timer-pad-key p-sm" onPress={() => setEntry(typeDigits(entry, key))} ariaLabel={key}>
              {key}
            </Pressable>
          ))}
          <Pressable class="timer-pad-key p-sm" onPress={() => setEntry(entry.slice(0, -1))} disabled={!entry} ariaLabel="Delete">
            <Icon name="backspace" size="1.5rem" />
          </Pressable>
        </div>
      </div>
      <div class="timer-side">
        <div class="timer-presets" role="group" aria-label="Quick timers">
          {PRESETS.map((value) => (
            <Pressable key={value} class="timer-preset p-sm" onPress={() => start(value * 60000)} ariaLabel={`Start ${value} minute timer`}>
              <Icon name="timer" size="1.1rem" /><span>{value} min</span>
            </Pressable>
          ))}
        </div>
        <label class="timer-name-field">
          <span>Name (optional)</span>
          <input type="text" value={label} maxLength={40} aria-label="Timer name" autocomplete="off"
            onInput={(event) => setLabel(event.currentTarget.value)} />
        </label>
        <Pressable class="timer-start p-sm" onPress={() => start(duration)} disabled={!ready} ariaLabel="Start timer">
          <Icon name="play" size="1.2rem" /><span>Start</span>
        </Pressable>
      </div>
    </form>
  );
}

function Timer({ timer }: { timer: PanelTimer }) {
  const ms = remaining(timer, timerNow.value);
  const active = timer.state === 'running' || timer.state === 'paused';
  return (
    <section class="timer-item" data-state={timer.state} aria-label={timer.label}>
      <div class="timer-item-head">
        <h2>{timer.label}</h2>
        <Pressable class="timer-tool p-sm" ariaLabel={`Remove ${timer.label} timer`} onPress={() => updateTimer(timer.id, 'cancel')}>
          <Icon name="close" size="1.25rem" />
        </Pressable>
      </div>
      <div class="timer-countdown tnum" role="timer" aria-label={`${timer.label}: ${formatCountdown(ms)}`} aria-live="off">{formatCountdown(ms)}</div>
      <div class="timer-status" role="status">{timer.state === 'ringing' ? 'Time is up' : timer.state === 'finished' ? 'Finished'
        : timer.state === 'paused' ? 'Paused' : durationLabel(timer.durationMs)}</div>
      <progress class="timer-progress" max={timer.durationMs} value={ms} aria-label={`${timer.label} time remaining`} />
      <div class="timer-actions">
        {active ? <>
          <Pressable class="timer-tool timer-primary p-sm" onPress={() => updateTimer(timer.id, timer.state === 'paused' ? 'resume' : 'pause')}
            ariaLabel={`${timer.state === 'paused' ? 'Resume' : 'Pause'} ${timer.label} timer`}>
            <Icon name={timer.state === 'paused' ? 'play' : 'pause'} size="1.5rem" />
          </Pressable>
          <Pressable class="timer-preset p-sm" onPress={() => updateTimer(timer.id, 'add-minute')} ariaLabel={`Add one minute to ${timer.label} timer`}>
            <Icon name="plus" size="1.15rem" /><span>1 min</span>
          </Pressable>
        </> : <>
          {timer.state === 'ringing' ? <Pressable class="timer-start p-sm" onPress={() => {
            updateTimer(timer.id, 'dismiss');
            if (ringingTimers.value.length === 0) timersOpen.value = false;
          }} ariaLabel={`Dismiss ${timer.label} timer`}>
            <Icon name="check" /><span>Dismiss</span>
          </Pressable> : null}
          <Pressable class="timer-tool p-sm" onPress={() => updateTimer(timer.id, 'restart')} ariaLabel={`Restart ${timer.label} timer`}>
            <Icon name="refresh" />
          </Pressable>
        </>}
      </div>
    </section>
  );
}
