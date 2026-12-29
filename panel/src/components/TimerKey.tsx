import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { timerNow, upcomingTimers } from '~/state/timers.ts';
import { formatCountdown, remaining, timerName, type PanelTimer } from '~/timers/model.ts';
import { openTimerPopup } from '~/state/ui.ts';

/**
 * The timers at a glance: Home's key, and the countdown on the idle screen.
 *
 * Both are the way into the timer popup as well as a readout of it. The
 * popup used to open only for somebody who asked out loud, and a Navigator
 * has no microphone to ask with (app.tsx), so on one a timer could not be
 * set at all.
 *
 * Each is a leaf on purpose. A running timer moves once a second
 * (state/timers.ts `timerNow`), and that is the only thing here that does:
 * read in a component of its own, a second redraws a few characters, not
 * Home or a photograph. With no timer running there is no tick to read.
 */

/** What a timer reads as, beside its icon. */
function readout(timer: PanelTimer, now: number): string {
  return timer.state === 'ringing' ? 'Time is up' : formatCountdown(remaining(timer, now));
}

/**
 * Home's timer key.
 *
 * `Timer` until one is set, and from then the one that ends next, counting
 * down, with how many more there are behind it. A press opens the popup
 * either way: on the keypad when nothing is running, and otherwise on the
 * timers that are.
 */
export function TimerKey() {
  const list = upcomingTimers.value;
  const first = list[0];

  if (!first) {
    return (
      <Pressable class="home-timer" onPress={openTimerPopup} ariaLabel="Set a timer">
        <Icon name="timer" size="1.75rem" weight={1.5} />
        <span class="home-timer-label">Timer</span>
      </Pressable>
    );
  }

  const more = list.length - 1;
  const name = timerName(first);
  return (
    <Pressable
      class="home-timer"
      onPress={openTimerPopup}
      // Not the countdown: a label that changes every second is read out
      // every second by anything that reads labels.
      ariaLabel={`${name ? `${name} timer` : 'Timer'} ${first.state === 'ringing' ? 'finished' : first.state}. Open timers`}
    >
      <Icon name={first.state === 'paused' ? 'pause' : 'timer'} size="1.75rem" weight={1.5} />
      <span class="home-timer-left tnum" data-state={first.state}>
        {readout(first, timerNow.value)}
      </span>
      {more > 0 ? <span class="home-timer-more">+{more}</span> : null}
    </Pressable>
  );
}

/** How many countdowns the idle screen lists before it counts the rest. */
const IDLE_SHOWN = 3;

/**
 * The countdown on the idle screen: every view of it draws this under its
 * clock (screens/Screensaver.tsx), and nothing at all while no timer is set.
 *
 * It is pressed, not woken. A touch anywhere else on an idle screen brings
 * back the page the panel was left on, which is the right answer to "wake
 * up" and the wrong one to a finger put on a countdown: that is somebody
 * who wants the timer, and the page under the idle screen is as likely as
 * not one with no way to reach it. So this is marked `data-idle-keys`, which
 * lets the press through without waking the panel (state/idle.ts), and the
 * press opens the popup, which wakes it.
 */
export function IdleTimers() {
  const list = upcomingTimers.value;
  if (list.length === 0) return null;

  const now = timerNow.value;
  const shown = list.slice(0, IDLE_SHOWN);
  const more = list.length - shown.length;

  return (
    <div class="saver-timers" data-idle-keys="">
      <Pressable
        class="saver-timers-key"
        onPress={openTimerPopup}
        ariaLabel={list.length === 1 ? 'Open the timer' : `Open the ${list.length} timers`}
      >
        {shown.map((timer) => {
          const name = timerName(timer);
          return (
            <span class="saver-timer" key={timer.id} data-state={timer.state}>
              <Icon name={timer.state === 'paused' ? 'pause' : 'timer'} size="0.75em" weight={1.6} />
              <span class="saver-timer-left tnum">{readout(timer, now)}</span>
              {name ? <span class="saver-timer-name truncate">{name}</span> : null}
            </span>
          );
        })}
        {more > 0 ? <span class="saver-timer-more">+{more} more</span> : null}
      </Pressable>
    </div>
  );
}
