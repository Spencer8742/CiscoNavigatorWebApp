import { logger } from '~/lib/log.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import { ZUNO_ACTIVITY_MAX } from '@shared/protocol.ts';
import type {
  AppleTvState, PlexItem, PlexPlaying, ZunoActivity, ZunoLive, ZunoPlayerState, ZunoPlaying, ZunoWay,
} from '@shared/protocol.ts';
import { episodeLabel, positionAt } from '~/plex/items.ts';
import { ID_RE, messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexServer } from '~/plex/server.ts';
import { SleepTimers } from '~/plex/sleep.ts';
import type { ZunoDeps, ZunoEnv } from '~/zuno/client.ts';
import { anchorOf, pictureOf, sameLive } from '~/zuno/picture.ts';
import type { Anchor, Described } from '~/zuno/picture.ts';
import { attribute, openOf, otherOf, stateOf, viewOf } from '~/zuno/sessions.ts';
import type { ZunoClaim } from '~/zuno/sessions.ts';
import { anythingSeen, beforeOf, startOf, started, unpaid, untold, verdictOf, witness } from '~/zuno/starts.ts';
import type { Owed, Start, Wanted } from '~/zuno/starts.ts';
import { sayOf } from '~/zuno/webhook.ts';
import type { ZunoCall } from '~/zuno/webhook.ts';
import { clip, clock, sameText } from '~/zuno/words.ts';

const log = logger('zuno');

/**
 * What Zuno is doing on every Apple TV right now, and everything that has to
 * be remembered between one look and the next.
 *
 * ## Where the picture comes from
 *
 * Three places, none of which Zuno promises to anything but a person (see
 * picture.ts): the Plex server's sessions, which are asked for; the Apple
 * TV's own now-playing, which the bridge pushes; and Zuno's webhook, which
 * calls when it likes. Each arrival puts the picture together again at once
 * from whatever is held of the other two — nothing waits for a turn of the
 * loop to be shown.
 *
 * ## How often the server is asked
 *
 * Every few seconds while Zuno is open or playing somewhere, less often
 * otherwise, and only while somebody has a reason to know: a panel is
 * connected, a sleep timer is set, or a link was just sent and what came of
 * it is still being watched for. With none of those, nothing is asked of
 * anything — a webhook call and an Apple TV's report are still taken in,
 * since they cost nothing.
 *
 * A look that gets no answer is not "nothing is playing": the last list that
 * did arrive stands for a while, so a title does not lose its name because
 * the server missed one poll.
 *
 * ## What else is kept here
 *
 * The activity list the page shows, the webhook's standing word for each
 * Apple TV, what a command left on show (held briefly against readings that
 * have not caught up), each link being followed and any seek owed to what it
 * starts (starts.ts), whatever is being carried out at an Apple TV step by
 * step (`errand`), and the sleep timers.
 */

const PACE = {
  /** Between looks while Zuno is open or playing somewhere. */
  busy: 3_000,
  idle: 10_000,
  /** How long a command's own result stands before readings are believed over it. */
  hold: 2_500,
  /** How long after a command everything is looked at again. */
  settle: 1_200,
  /** How long after a play link what comes of it is written down. */
  follow: 20_000,
  /** How long a seek or a skip being tried is given to show. */
  attempt: 6_000,
  /** How long a seek owed to a title is kept for a title that does not start. */
  pending: 45_000,
  /** How long the server's last list stands in for one it did not send. */
  stale: 30_000,
  /**
   * How long a title's page is given to come up before OK is pressed on it.
   * The second time the same page is tried, twice as long.
   */
  page: 3_000,
  /** How long Zuno is given to open, on an Apple TV it was not already up on, before it is sent a link. */
  launch: 7_000,
  /**
   * How long after OK a title is given to be seen to start before its page
   * is tried again. Long, because trying again is not free: a title that is
   * still loading — from a disk that had to spin up, a copy being converted —
   * is backed out of to do it. While the Apple TV says Zuno is loading, twice
   * as long.
   */
  starting: 30_000,
  /**
   * Once something has been seen to start, how long the server is given to
   * say which title it is. Also how long after OK it is before the activity
   * list says that nothing has started yet and it is being waited for.
   */
  verdict: 8_000,
  /** Between looks while that is waited for. */
  look: 1_000,
  /** Zuno not seen on an Apple TV for this long is opened first, and given `launch`, before a page is sent to it. */
  cold: 2 * 3_600_000,
};
export type Pace = typeof PACE;

/** Opening an app is reported a moment before the server hears of it. */
const NOTICED_MS = 700;
/** How long a `finished` is believed over a server that still lists the session. */
const FINISHED_MS = 10_000;
/** How long a title the server would not describe is left alone before it is asked again. */
const FAILED_MS = 30_000;
/** Sessions read this recently are what is there now. */
const CURRENT_MS = 1_500;
/** A seek to within this of where it already is, is not sent. */
export const SAME_PLACE_S = 1.5;
/** What a title is asked for with, once, while it plays. */
const DESCRIBE = { includeMarkers: '1', includeChapters: '1', includeGuids: '1' };
/** A webhook's word stands this long past the end of what it named, and this long when it named no end. */
const HEARD_PAST_END_MS = 10 * 60_000;
const HEARD_UNKNOWN_MS = 12 * 3_600_000;
/** At most one line about a webhook call that was turned away, in all, in this long. */
const REFUSAL_EVERY_MS = 60_000;
/** A line of the activity list is a line. */
const LINE_MAX = 160;

const NOTHING_SEEN = 'Nothing was seen to come of that link. Check that Zuno is installed and signed in, that it has a '
  + 'Default Profile, and for a prompt waiting on the television.';

/** What the Apple TV calls something being on, paused or on its way. Idle and stopped are nothing being on. */
const ON_SCREEN: readonly AppleTvState['playback'][] = ['playing', 'paused', 'loading', 'seeking'];

/** A title being started, step by step: what it is called, and when that began. */
export interface Errand {
  title: string;
  at: number;
}

/** One Apple TV, and what is remembered about Zuno on it. */
export interface Seat {
  /** `atv:<config id>`. */
  id: string;
  tv: AppleTvConfig;
  /** The server's session for it, as last matched. */
  claim: ZunoClaim | null;
  anchor: Anchor | null;
  /** The rating key whose description its picture wants. */
  wants: string | null;
  /** The webhook's standing word: the last `playing`, `paused` or `credits` nothing has ended. */
  heard: ZunoCall | null;
  /** The last call of any kind, for the Check. */
  lastCall: ZunoCall | null;
  heardAt: number | null;
  /** When the webhook last said `playing`, and `finished`. */
  startedAt: number | null;
  finishedAt: number | null;
  /** Since when something has been playing: where a position nobody gives is counted from. */
  since: number | null;
  /** What is playing as last read, whatever a command has left on show. */
  raw: ZunoPlaying | null;
  held: ZunoPlaying | null;
  heldUntil: number;
  /** The play link being followed, if one is. */
  start: Start | null;
  /** The last title the server named here: what a sleep timer is told while the server is not saying. */
  lastKnown: PlexItem | null;
  /** What the Apple TV was last seen doing, to notice when it changes. */
  noticed: string;
  /**
   * How a title is started there, as the panel that last asked has it. Kept
   * with the Apple TV rather than handed down with each request, because a
   * title is not always started by the request that caused it: the next
   * episode and a title started again for its subtitles are starts too.
   */
  way: ZunoWay;
  /**
   * What is being carried out there one step after another — a title's page
   * opened, OK pressed on it, what then starts judged (play.ts). Whoever
   * holds the same object is still the one to go on, and anything else that
   * is asked of the Apple TV puts another in its place, or none, since the
   * screen the steps were for is not the one that is up.
   */
  errand: Errand | null;
  /** When Zuno was last known to be up there: playing, calling, or sent something it took. */
  upAt: number | null;
  /** Its Apple TV was taken out of the configuration: whoever still holds this has nothing left to act on. */
  gone: boolean;
}

export class ZunoWatcher {
  readonly pace: Pace;
  readonly #server: PlexServer;
  readonly #env: ZunoEnv;
  readonly #deps: ZunoDeps;
  readonly #seats = new Map<string, Seat>();
  readonly #described = new Map<string, Described>();
  /** Titles the server would not describe, and when it would not. */
  readonly #failed = new Map<string, number>();
  readonly #lines: ZunoActivity[] = [];
  readonly #sleeps: SleepTimers;
  readonly #waits = new Set<{ timer: ReturnType<typeof setTimeout>; done: () => void }>();
  /** The last list the server sent: when it was asked for, and when it arrived. */
  #sessions: { list: PlexMetadata[]; askedAt: number; at: number } | null = null;
  #live: ZunoLive;
  #assembled = false;
  #assembling = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | null = null;
  /** When the timer that is armed falls due. Null once it has, and while none is. */
  #dueAt: number | null = null;
  #stopped = true;
  #ended = false;
  #refusedAt = 0;
  /** Links dropped by a stop, or with an Apple TV that was taken out, while the Apple TV had yet to answer for them. */
  readonly #givenUp = new WeakSet<Start>();
  #unplaced: { device: string | null; at: number } | null = null;

  /** `stop` is how a sleep timer stops a player: the remote's, which this file does not know. */
  constructor(server: PlexServer, env: ZunoEnv, deps: ZunoDeps, stop: (target: string) => Promise<void>) {
    this.#server = server;
    this.#env = env;
    this.#deps = deps;
    this.pace = { ...PACE, ...(deps.pace ?? {}) };
    this.#live = { players: [], activity: [], webhook: env.webhookToken ? 'token' : 'address' };
    this.#sleeps = new SleepTimers({
      playingAt: (target) => this.#forSleep(target),
      stop,
      onChange: () => this.#resleep(),
    });
  }

  /** Everything as last put together. */
  get snapshot(): ZunoLive {
    if (!this.#assembled) this.#assemble();
    return this.#live;
  }

  /** `stop()` was called: anything still waiting on a timer should give up. */
  get ended(): boolean {
    return this.#ended;
  }

  /** When the server was asked for the list of sessions that is held. Null when none is. */
  get sessionsAskedAt(): number | null {
    return this.#sessions?.askedAt ?? null;
  }

  /** The last call that could not be put to any Apple TV. */
  get unplaced(): { device: string | null; at: number } | null {
    return this.#unplaced;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#ended = false;
    this.#schedule(0);
  }

  stop(): void {
    this.#stopped = true;
    this.#ended = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#dueAt = null;
    for (const seat of this.#seats.values()) {
      this.#giveUp(seat.start?.displaced ?? null);
      this.#giveUp(seat.start);
      seat.start = null;
      seat.errand = null;
    }
    for (const wait of [...this.#waits]) {
      clearTimeout(wait.timer);
      wait.done();
    }
    this.#waits.clear();
    this.#sleeps.stop();
  }

  /** Look now rather than at the next turn: a panel has just connected, or something was just sent. */
  poke(delayMs = 0): void {
    if (this.#stopped) return;
    this.#schedule(Math.max(delayMs, 0), true);
  }

  /**
   * The Apple TV bridge reported. That is the freshest news there is, so the
   * picture is put together again at once from what is held; and when an
   * Apple TV changed app, power or playback, the server is asked shortly
   * after — Zuno may have just started something.
   */
  noticed(states: AppleTvState[]): void {
    let changed = false;
    this.#sync();
    for (const state of states) {
      const seat = this.#seats.get(`atv:${state.id}`);
      if (!seat) continue;
      const now = [
        state.power, state.appId ?? state.app ?? '', state.playback, state.reachable, state.paired,
        state.title ?? '', state.contentId ?? '',
      ].join('|');
      if (seat.noticed !== now) {
        seat.noticed = now;
        changed = true;
      }
    }
    this.#assemble(states);
    if (changed) this.poke(Math.min(NOTICED_MS, this.pace.settle));
  }

  /** One look at everything, for a caller that needs the answer. */
  async refresh(): Promise<ZunoLive> {
    await this.#tick(true);
    return this.#live;
  }

  /** Make sure the server's sessions are as they are now, not as they were a poll ago. */
  async upToDate(): Promise<void> {
    if (!this.#sessions || Date.now() - this.#sessions.askedAt > CURRENT_MS) await this.refresh();
  }

  /* ── What is held, for the parts that act on it ────────────────────────── */

  /** The Apple TV a target names, or null when it is not configured. */
  seat(target: string): Seat | null {
    this.#sync();
    return this.#seats.get(target) ?? null;
  }

  seats(): Seat[] {
    this.#sync();
    return [...this.#seats.values()];
  }

  stateOf(appleTv: string): AppleTvState | undefined {
    return this.#deps.appleTvStates().find((state) => state.id === appleTv);
  }

  /**
   * What is on show there: what a command has just left, for as long as that
   * is held, and otherwise the last reading. Asked afresh each time, so that
   * a command is never judged by a picture whose hold ran out a moment ago.
   */
  playingAt(target: string): ZunoPlaying | null {
    if (!this.#assembled) this.#assemble();
    const seat = this.#seats.get(target);
    if (!seat) return null;
    return seat.heldUntil > Date.now() ? seat.held : seat.raw;
  }

  /** The server's description of a title that is playing. */
  describedFor(key: string): Described | null {
    return this.#described.get(key) ?? null;
  }

  /**
   * A title that is playing has changed on the server — another track was
   * chosen for it — so what is held of it is read again. In place: the
   * episode after it, found once, is kept.
   */
  async redescribe(key: string): Promise<void> {
    const held = this.#described.get(key);
    if (!held) return;
    held.meta = await this.#server.metadata(key, DESCRIBE).catch(() => held.meta);
    if (!this.#ended && this.#described.get(key) === held) this.#assemble();
  }

  /** A wait that `stop()` cuts short, and that does not keep the process alive. */
  wait(ms: number): Promise<void> {
    if (this.#ended) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = {
        timer: setTimeout(() => {
          this.#waits.delete(entry);
          resolve();
        }, ms),
        done: resolve,
      };
      entry.timer.unref();
      this.#waits.add(entry);
    });
  }

  /* ── The activity list ─────────────────────────────────────────────────── */

  /**
   * Write down something that happened. Short, and never an address other
   * than one this module put there itself: a failure from the Plex server
   * names where the server is, which is nobody's business on a panel.
   */
  note(kind: ZunoActivity['kind'], target: string | null, text: string): void {
    const line = clip(text.replace(/\bhttps?:\/\/[^\s)]+/gi, 'its address'), LINE_MAX);
    this.#lines.unshift({ at: Date.now(), kind, target, text: line });
    if (this.#lines.length > ZUNO_ACTIVITY_MAX) this.#lines.length = ZUNO_ACTIVITY_MAX;
    // One written while the picture is being put together goes out with it.
    if (!this.#assembling) this.#assemble();
  }

  /**
   * A webhook call that was turned away, or could not be read. One line a
   * minute at most, whoever is calling and however often: a single moment is
   * remembered, not one per caller, so nothing somebody who was not let in
   * does is kept or multiplied.
   */
  refusal(text: string): void {
    const now = Date.now();
    if (now - this.#refusedAt < REFUSAL_EVERY_MS) return;
    this.#refusedAt = now;
    log.warn(text);
    this.note('problem', null, text);
  }

  /* ── Zuno's webhook ────────────────────────────────────────────────────── */

  /** A call that was let in and read. `tv` is the Apple TV it is from, when that could be told. */
  heard(call: ZunoCall, tv: AppleTvConfig | null): void {
    const seat = tv ? this.seat(`atv:${tv.id}`) : null;
    if (seat) {
      seat.heardAt = call.at;
      seat.upAt = call.at;
      seat.lastCall = call;
      if (call.event === 'finished') {
        seat.heard = null;
        seat.finishedAt = call.at;
        // Whatever a key left on show a moment ago, it is over.
        seat.heldUntil = 0;
      } else if (call.event !== 'test') {
        seat.heard = call;
        seat.finishedAt = null;
        if (call.event === 'playing') seat.startedAt = call.at;
      }
    } else {
      this.#unplaced = { device: call.device, at: call.at };
    }
    log.debug(sayOf(call, seat !== null));
    this.note('heard', seat?.id ?? null, sayOf(call, seat !== null));
    if (!seat || call.event === 'test') return;
    // The server will have something to say about it too.
    this.poke();
    if (call.event === 'playing' || call.event === 'finished') this.#deps.onChanged?.();
  }

  /**
   * The webhook's word for an Apple TV, while it still stands: until the
   * Apple TV is off or gone, until it names another app as the one playing,
   * or until it is older than the title could have lasted.
   */
  #standing(seat: Seat, state: AppleTvState | undefined, now: number): ZunoCall | null {
    const heard = seat.heard;
    if (!heard) return null;
    const left = heard.duration !== null && heard.position !== null
      ? Math.max(0, heard.duration - heard.position) * 1000 + HEARD_PAST_END_MS
      : HEARD_UNKNOWN_MS;
    const elsewhere = otherOf(state) && typeof state?.elapsedAt === 'number' && state.elapsedAt > heard.at;
    if (!state?.reachable || state.power === 'off' || elsewhere || now - heard.at > left) {
      seat.heard = null;
      return null;
    }
    return heard;
  }

  /* ── A play link, followed ─────────────────────────────────────────────── */

  /**
   * A link for `key` is about to go: remember what is there now, to tell
   * what it starts from what was. `wanted` is for a start that is to be
   * judged — OK is about to be pressed for it — and it stays unjudged
   * (`checking`) until whoever is pressing says otherwise (`settle`).
   *
   * A link already being followed stands aside for it, and is only given up
   * once this one is known to have gone: a link the Apple TV refuses has
   * changed nothing for the one before it, which is still owed its seek.
   */
  begin(seat: Seat, key: string, wanted: Wanted | null = null): Start {
    const start = startOf(key, beforeOf(this.stateOf(seat.tv.id), seat.claim), Date.now(), wanted);
    start.checking = wanted !== null;
    if (seat.gone) return start;
    const held = seat.start;
    // One that has not gone yet itself has nothing to be kept for: the later of two links on their way wins.
    start.displaced = held === null ? null : held.sent ? held : held.displaced;
    seat.start = start;
    return start;
  }

  /** The link was refused: there is nothing to follow — but the link before it, if there was one. */
  abandon(seat: Seat, start: Start): void {
    if (seat.start !== start) return;
    this.#drop(start);
    const back = start.displaced;
    start.displaced = null;
    seat.start = back;
    // Whatever fell due for it while it stood aside is done now.
    for (const run of back?.overdue.splice(0) ?? []) run();
  }

  /** The link went. What comes of it is written down for a while, and `owed` is sent once it has started. */
  sent(seat: Seat, start: Start, owed: Pick<Owed, 'to' | 'why'> | null): void {
    const current = seat.start;
    if (current === null) {
      // Nothing is being followed: a later link took this one's place and
      // was then refused, before the Apple TV had answered for this one. It
      // went after all, so it is the one to follow — unless it was given up
      // with everything else, by a stop or by the Apple TV being taken out.
      if (this.#ended || seat.gone || this.#givenUp.has(start)) return;
      seat.start = start;
    } else if (current !== start) {
      // Overtaken by a later link while the Apple TV was making up its mind
      // about this one. If that one has gone too, this one is history; while
      // it has not, this is the one that stands aside for it.
      if (current.sent) return;
      this.#drop(current.displaced);
      current.displaced = start;
    }
    // This one went, so whatever the link before it was going to start, it is not starting now.
    this.#drop(start.displaced);
    start.displaced = null;
    start.sent = true;
    start.followUntil = Date.now() + this.pace.follow;
    start.timers.push(this.#later(this.pace.follow, () => this.#due(seat, start, () => {
      start.followUntil = 0;
      // One that is still being judged, or was given up on, has had its own say.
      if (!anythingSeen(start) && !start.checking && !start.said) this.note('problem', seat.id, NOTHING_SEEN);
      this.#finish(seat, start);
    })));
    if (owed) {
      const owe: Owed = { ...owed, settled: false };
      start.owed = owe;
      start.timers.push(this.#later(this.pace.pending, () => this.#due(seat, start, () => {
        // One that is still being judged has not run out of time: whether it started is not known yet, and `settle` sees to it.
        if (!start.checking) this.#lapse(seat, start, owe);
      })));
    }
    this.#assemble();
  }

  /**
   * The seek still owed to a title a link has gone for, when one is. Starting
   * that title yet again — for a second track, before the first change has
   * taken — owes it the same place: where it is by then may be the start of
   * a copy that has only just begun.
   */
  owedFor(seat: Seat, key: string): Pick<Owed, 'to' | 'why'> | null {
    const start = seat.start;
    if (!start?.sent || start.key !== key || !start.owed || start.owed.settled) return null;
    return { to: start.owed.to, why: start.owed.why };
  }

  /**
   * It was stopped there: whatever a link that went before was going to
   * start is not wanted any more, so nothing more is watched for and nothing
   * is owed. A link still on its way is another matter — what it starts
   * comes after the stop.
   */
  forget(seat: Seat): void {
    // Nor is whatever was being carried out to start it.
    seat.errand = null;
    const start = seat.start;
    if (!start) return;
    this.#drop(start.displaced);
    start.displaced = null;
    if (!start.sent) return;
    this.#drop(start);
    seat.start = null;
  }

  /**
   * Something fell due for a link. Done now when it is the link being
   * followed; kept, when it has stood aside for another that may yet be
   * refused; and nothing at all for one that has been given up.
   */
  #due(seat: Seat, start: Start, run: () => void): void {
    if (seat.start === start) run();
    else if (seat.start?.displaced === start) start.overdue.push(run);
  }

  /** Take what is there now into account for the link being followed; queue the seek it is owed, when due. */
  #watch(seat: Seat, state: AppleTvState | undefined, raw: ZunoPlaying | null, now: number, due: (() => void)[]): void {
    const start = seat.start;
    if (!start) return;
    const reading = { now, state, claim: seat.claim, sessionsAskedAt: this.#sessions?.askedAt ?? null, startedAt: seat.startedAt };
    // The link that stood aside for this one sees what this one sees: it may be the one that is followed after all.
    if (start.displaced) witness(start.displaced, reading);
    witness(start, reading);
    if (!start.sent) return;
    // One that is being judged is written down for as long as that takes: a title may be long in loading.
    if (start.followUntil > now || start.checking) for (const text of untold(start)) this.note('seen', seat.id, text);
    const owe = start.owed;
    // One that is being judged is paid only on the server's word that it is the title: a seek is not owed to another.
    const ready = start.checking ? verdictOf(start) === 'right' : started(start);
    if (owe && !owe.settled && raw && ready && raw.can.includes('seek')) {
      // Once, whatever comes of it: a second seek is a picture that jumps twice.
      owe.settled = true;
      // "Already there" is only believed of the Apple TV's own reading. Any
      // other place on show is what the server last listed — which may be
      // for the copy that was playing before — or is counted from nothing.
      // Without one the seek goes: sent to where it already is, it costs nothing.
      const placed = openOf(state) && typeof state?.elapsed === 'number';
      if (!placed || Math.abs(positionAt(raw, now) - owe.to) >= SAME_PLACE_S) due.push(() => void this.#pay(seat, owe.to));
      this.#finish(seat, start);
    }
  }

  async #pay(seat: Seat, to: number): Promise<void> {
    const problem = await this.#deps.seek(seat.tv.id, Math.round(to)).catch((error: unknown) => messageOf(error));
    if (this.#ended || seat.gone) return;
    if (problem) {
      this.note('problem', seat.id, `The seek owed to what has just started was not taken: ${problem}`);
      return;
    }
    this.note('key', seat.id, `Sent the seek that was owed to what has just started: to ${clock(to)}`);
    this.poke(this.pace.settle);
  }

  /* ── Something carried out step by step ────────────────────────────────── */

  /**
   * Begin starting a title at an Apple TV, which takes more than one step.
   * Whatever was under way there is over: its next step finds it is no
   * longer the one to go on. Panels are told a title is on its way
   * (`ZunoPlayerState.starting`) until this is put down.
   */
  takeUp(seat: Seat, title: string): Errand {
    const errand: Errand = { title, at: Date.now() };
    if (!this.#ended && !seat.gone) {
      seat.errand = errand;
      // Said at once, before the first step: a remote that is open for what
      // was playing there is told it is being replaced before it is stopped.
      this.#assemble();
    }
    return errand;
  }

  /** Whether it is still the thing to be doing: not overtaken, not stopped, the Apple TV still there. */
  onErrand(seat: Seat, errand: object): boolean {
    return !this.#ended && !seat.gone && seat.errand === errand;
  }

  /** It is over — or, with no errand named, whatever is under way there is. */
  putDown(seat: Seat, errand?: object): void {
    if (seat.errand === null || (errand !== undefined && seat.errand !== errand)) return;
    seat.errand = null;
    // And said when it is over, however it ended: nothing is waiting for it any more.
    if (!this.#ended && !seat.gone) this.#assemble();
  }

  /**
   * What started has been judged, as far as it can be: it is what was asked
   * for, or nobody will say otherwise. The seek it is owed is paid now if it
   * is due, and it is let go of when nothing more is.
   */
  settle(seat: Seat, start: Start): void {
    start.checking = false;
    if (seat.start !== start) return;
    this.#assemble();
    const owe = start.owed;
    if (owe && !owe.settled && Date.now() - start.sentAt >= this.pace.pending) {
      // It was so long in starting that its seek would have been given up by now: the seek is given a moment yet.
      start.timers.push(this.#later(this.pace.attempt, () => this.#due(seat, start, () => this.#lapse(seat, start, owe))));
    }
    this.#finish(seat, start);
  }

  /** The seek a title was owed is given up: the title did not start, or Zuno did not take one. */
  #lapse(seat: Seat, start: Start, owe: Owed): void {
    if (owe.settled) return;
    owe.settled = true;
    this.note('problem', seat.id, unpaid(owe));
    this.#finish(seat, start);
  }

  /** What started was not what was asked for, or nothing did and nothing will: it is not followed any further. */
  discard(seat: Seat, start: Start): void {
    start.checking = false;
    start.said = true;
    this.#drop(start);
    if (seat.start === start) seat.start = null;
  }

  /**
   * Whether something may be up on the screen there, playing or paused, on
   * the word of either the Apple TV or the server: what is stopped before a
   * page is opened, since a page opens behind a player. Either is enough —
   * a stop too many costs a step back in Zuno, which the page then undoes.
   *
   * The webhook's standing word is not asked: it stands until something ends
   * it, and a Zuno that is not told to call when playback finishes never
   * does.
   */
  onScreen(seat: Seat): boolean {
    if (seat.finishedAt !== null && Date.now() - seat.finishedAt < FINISHED_MS) return false;
    const state = this.stateOf(seat.tv.id);
    if (openOf(state) && state !== undefined && ON_SCREEN.includes(state.playback)) return true;
    return seat.claim !== null && stateOf(seat.claim.session.Player?.state) !== null;
  }

  /**
   * Whether a title is playing there right now, on the server's word alone:
   * what OK is not pressed on, since it would pause it.
   *
   * Stricter than `onScreen`, because being wrong the other way costs more:
   * an OK held back is a title that never starts. The Apple TV says Zuno is
   * playing for a trailer on a title's page too, and a session the server
   * lists as paused may be one Zuno left behind.
   */
  playingOn(seat: Seat): boolean {
    const state = seat.claim?.session.Player?.state;
    return state === 'playing' || state === 'buffering';
  }

  /**
   * Whether the Apple TV says Zuno is loading something: a title on its way,
   * which is given longer before anything more is pressed. Not every Zuno
   * need say so — nothing is read into its not saying it.
   */
  loading(seat: Seat): boolean {
    const state = this.stateOf(seat.tv.id);
    return openOf(state) && state?.playback === 'loading';
  }

  /**
   * Whether Zuno has to be opened, and waited for, before it is sent a page:
   * the Apple TV is asleep, another app is the one playing, or Zuno has not
   * been seen there for a long while. A link that opens Zuno from nothing
   * lands before Zuno is ready for it, and OK a moment later lands on its
   * front page.
   */
  cold(seat: Seat): boolean {
    const state = this.stateOf(seat.tv.id);
    if (state?.power === 'off' || otherOf(state)) return true;
    return seat.upAt === null || Date.now() - seat.upAt > this.pace.cold;
  }

  /** Zuno took something it was sent there: it is up. */
  up(seat: Seat): void {
    seat.upAt = Date.now();
  }

  #finish(seat: Seat, start: Start): void {
    if (seat.start !== start || start.checking || start.followUntil > 0 || (start.owed && !start.owed.settled)) return;
    this.#drop(start);
    seat.start = null;
  }

  #drop(start: Start | null): void {
    for (const timer of start?.timers ?? []) clearTimeout(timer);
  }

  /** Dropped for good: whatever the Apple TV goes on to say of this link, it is not followed. */
  #giveUp(start: Start | null): void {
    if (!start) return;
    this.#drop(start);
    this.#givenUp.add(start);
  }

  #later(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (!this.#ended) run();
    }, ms);
    timer.unref();
    return timer;
  }

  /* ── Commands, and sleep timers ────────────────────────────────────────── */

  /** Show what a command did at once, hold it against readings that have not caught up, and look again soon. */
  apply(seat: Seat, after: ZunoPlaying | null): void {
    if (seat.gone) return;
    seat.held = after;
    seat.heldUntil = Date.now() + this.pace.hold;
    this.#assemble();
    this.poke(this.pace.settle);
  }

  /** Believe readings again, now: what a command left on show is about to be checked against them. */
  release(seat: Seat): void {
    seat.heldUntil = 0;
  }

  /** Stop it later: in `after` minutes, at the end of what is playing, or — null — not at all. */
  sleep(seat: Seat, after: number | 'end' | null): void {
    if (after === null) {
      this.#sleeps.clear(seat.id);
      return;
    }
    const playing = this.playingAt(seat.id);
    if (!playing) throw new Error(`Nothing is playing in Zuno on ${seat.tv.name}`);
    if (!playing.can.includes('stop')) throw new Error(`${seat.tv.name} cannot be stopped from here`);
    if (after === 'end' && (!playing.known || playing.duration === null)) {
      throw new Error('Plex has not said what is playing there yet, so there is no end to wait for');
    }
    this.#sleeps.set(seat.id, after, playing);
  }

  /** Nothing is left for a timer to stop. */
  unsleep(seat: Seat): void {
    this.#sleeps.clear(seat.id);
  }

  /**
   * What a sleep timer is told is playing. A timer for "the end of this"
   * stops the player when the title's id changes, so the id must not change
   * within one playback: while the server is not naming the title, the last
   * one it named is handed over in its place.
   */
  #forSleep(target: string): PlexPlaying | null {
    const playing = this.playingAt(target);
    if (!playing || playing.known) return playing;
    const last = this.#seats.get(target)?.lastKnown;
    return last ? { ...playing, item: last } : playing;
  }

  /** A timer was set, taken off or went off: say so, without waiting for the next look. */
  #resleep(): void {
    this.#live = {
      ...this.#live,
      players: this.#live.players.map((player) => ({ ...player, sleep: this.#sleeps.of(player.id) })),
    };
    this.#deps.onLive?.(this.#live);
  }

  /* ── The loop ──────────────────────────────────────────────────────────── */

  /**
   * Look in `delayMs`. `asked` is a look somebody asked for — an Apple TV
   * changed, a call came in, a key was sent — rather than the loop's own
   * next turn: it is owed a look begun after the asking, so one that falls
   * due while another is under way waits for it and then looks itself.
   */
  #schedule(delayMs: number, asked = false): void {
    clearTimeout(this.#timer);
    this.#dueAt = Date.now() + delayMs;
    this.#timer = setTimeout(() => {
      this.#dueAt = null;
      void this.#tick(false, asked).finally(() => {
        if (this.#stopped) return;
        // A link whose outcome is awaited is as good a reason to look often as something playing.
        const busy = this.#live.players.some((player) => player.open || player.playing)
          || [...this.#seats.values()].some((seat) => seat.start !== null);
        const pace = busy ? this.pace.busy : this.pace.idle;
        // A look that was asked for while this one was under way is already
        // on its way, and sooner than the next turn would be: it is not put
        // off to the pace, and it arms the turn after itself.
        if (this.#dueAt !== null && this.#dueAt <= Date.now() + pace) return;
        this.#schedule(pace);
      });
    }, delayMs);
    this.#timer.unref();
  }

  /** Whether anybody has a reason to know: a panel, a sleep timer, or a link whose outcome is awaited. */
  #wanted(): boolean {
    if (!this.#deps.watching || this.#deps.watching()) return true;
    if (this.#sleeps.armed) return true;
    for (const seat of this.#seats.values()) if (seat.start) return true;
    return false;
  }

  async #tick(force: boolean, asked = false): Promise<void> {
    if (this.#running) {
      await this.#running;
      // The loop's own turn is answered by the look it found under way. One
      // that was asked for is not: that look began before the asking.
      if (!force && (!asked || this.#stopped)) return;
      // One look at a time. Another that was waiting may have begun the next
      // already — and a look begun after this one was asked for answers it.
      const next = this.#looking();
      if (next) {
        await next;
        return;
      }
    }
    if (!force && !this.#wanted()) {
      // Nobody is looking. Nothing is asked, and what the server said when
      // somebody last was is not kept to be shown as true when they return.
      if (this.#sessions) {
        this.#sessions = null;
        this.#assemble();
      }
      return;
    }
    this.#running = this.#look().catch((error: unknown) => {
      log.debug(`Zuno could not be read: ${messageOf(error)}`);
    });
    try {
      await this.#running;
    } finally {
      this.#running = null;
    }
  }

  /** The look that is under way, if one is. Asked afresh: it changes while another is waited for. */
  #looking(): Promise<void> | null {
    return this.#running;
  }

  async #look(): Promise<void> {
    const askedAt = Date.now();
    let fresh: { list: PlexMetadata[]; askedAt: number; at: number } | null = null;
    try {
      const body = await this.#server.get('/status/sessions');
      fresh = { list: body.Metadata ?? [], askedAt, at: Date.now() };
    } catch (error) {
      // Not "no sessions": the last list stands, for a while.
      log.debug(`The Plex server's sessions could not be read: ${messageOf(error)}`);
    }
    // `stop()` was called while the server was making up its mind: nothing more is asked, and nothing is said.
    if (this.#ended) return;
    if (fresh) {
      // The titles a new list names are described before the list is
      // believed. An Apple TV's report or a webhook call can put the picture
      // together at any moment, and one that lands while a title is being
      // described must not show it as something the server has not named.
      await Promise.all(this.#namedBy(fresh.list).map((key) => this.#describe(key)));
      if (this.#ended) return;
      this.#sessions = fresh;
    }
    // Which titles are named now, and their descriptions, before anything is
    // drawn: the first picture of a title then has its name on it.
    const states = new Map(this.#deps.appleTvStates().map((state) => [state.id, state]));
    this.#claim(states, Date.now());
    const wanted = new Set<string>();
    for (const seat of this.#seats.values()) {
      const state = states.get(seat.tv.id);
      this.#titleFor(seat, state, openOf(state));
      if (seat.wants) wanted.add(seat.wants);
    }
    await Promise.all([...wanted].map((key) => this.#describe(key)));
    if (this.#ended) return;
    // Nothing that has stopped playing is remembered.
    for (const key of this.#described.keys()) if (!wanted.has(key)) this.#described.delete(key);
    const now = Date.now();
    for (const [key, at] of this.#failed) if (now - at >= FAILED_MS) this.#failed.delete(key);
    this.#assemble();
  }

  /** Plex's own description of a title, asked for once while it plays. */
  async #describe(key: string): Promise<void> {
    if (this.#described.has(key)) return;
    const failed = this.#failed.get(key);
    if (failed !== undefined && Date.now() - failed < FAILED_MS) return;
    try {
      const meta = await this.#server.metadata(key, DESCRIBE);
      const described: Described = { meta, next: meta.type === 'episode' ? undefined : null };
      this.#described.set(key, described);
      this.#failed.delete(key);
      if (meta.type !== 'episode' || this.#ended) return;
      // Found once, in the background: the card is not kept waiting for an
      // answer it only needs at the credits.
      void this.#server.after(key).then(
        (next) => {
          described.next = next?.ratingKey
            ? {
                id: next.ratingKey,
                title: episodeLabel(next),
                art: this.#server.artwork(next.grandparentThumb ?? next.thumb, 'poster'),
              }
            : null;
        },
        (error: unknown) => {
          described.next = null;
          log.debug(`No next episode for ${key}: ${messageOf(error)}`);
        },
      ).then(() => {
        if (!this.#ended && this.#described.get(key) === described) this.#assemble();
      });
    } catch (error) {
      this.#failed.set(key, Date.now());
      log.debug(`Could not describe ${key}: ${messageOf(error)}`);
    }
  }

  /* ── Putting it together ───────────────────────────────────────────────── */

  /** The rating keys a list of sessions would name for the Apple TVs there are, were it believed. */
  #namedBy(list: PlexMetadata[]): string[] {
    this.#sync();
    const states = new Map(this.#deps.appleTvStates().map((state) => [state.id, state]));
    const claims = attribute([...this.#seats.values()].map((seat) => viewOf(seat.tv, states.get(seat.tv.id))), list);
    const keys = new Set<string>();
    for (const { session } of claims.values()) {
      if (typeof session.ratingKey === 'string' && ID_RE.test(session.ratingKey)) keys.add(session.ratingKey);
    }
    return [...keys];
  }

  /** One seat per configured Apple TV, always, in the order they are configured. */
  #sync(): void {
    const tvs = this.#deps.appleTvs();
    const same = tvs.length === this.#seats.size && tvs.every((tv) => this.#seats.has(`atv:${tv.id}`));
    if (same) {
      for (const tv of tvs) {
        const seat = this.#seats.get(`atv:${tv.id}`);
        if (seat) seat.tv = tv;
      }
      return;
    }
    const kept = new Map(this.#seats);
    this.#seats.clear();
    for (const tv of tvs) {
      const id = `atv:${tv.id}`;
      const seat = kept.get(id) ?? blankSeat(id, tv);
      seat.tv = tv;
      kept.delete(id);
      this.#seats.set(id, seat);
    }
    // An Apple TV that was taken out of the configuration takes its timers
    // with it — and is marked, for whatever was in the middle of something
    // there and still holds its seat.
    for (const [id, seat] of kept) {
      this.#giveUp(seat.start?.displaced ?? null);
      this.#giveUp(seat.start);
      seat.start = null;
      seat.errand = null;
      seat.gone = true;
      this.#sleeps.clear(id);
    }
  }

  /** Put each session the server lists to the Apple TV it is Zuno on. */
  #claim(states: Map<string, AppleTvState>, now: number): void {
    this.#sync();
    if (this.#sessions && now - this.#sessions.at > this.pace.stale) this.#sessions = null;
    const seats = [...this.#seats.values()];
    const claims = this.#sessions
      ? attribute(seats.map((seat) => viewOf(seat.tv, states.get(seat.tv.id))), this.#sessions.list)
      : new Map<string, ZunoClaim>();
    // Where a session says it is, it was when the list arrived — which is a
    // while before it is first shown, when its title had to be described first.
    const at = this.#sessions?.at ?? now;
    for (const seat of seats) {
      seat.claim = claims.get(seat.tv.id) ?? null;
      seat.anchor = seat.claim ? anchorOf(seat.anchor, seat.claim.session, at) : null;
    }
  }

  /**
   * The server's description of what an Apple TV is playing, when it is held.
   *
   * Named by the session, when there is one with a rating key. Without one,
   * by what Zuno publishes on the Apple TV as the content's identifier — but
   * only when the title the server has under that number is the title the
   * Apple TV is showing. A content identifier is the app's own business, and
   * one that merely looks like a rating key is not believed.
   */
  #titleFor(seat: Seat, state: AppleTvState | undefined, open: boolean): Described | null {
    const named = seat.claim?.session.ratingKey;
    if (typeof named === 'string' && ID_RE.test(named)) {
      seat.wants = named;
      return this.#described.get(named) ?? null;
    }
    const content = open ? state?.contentId : null;
    if (typeof content === 'string' && ID_RE.test(content)) {
      seat.wants = content;
      const held = this.#described.get(content);
      return held && sameText(held.meta.title, state?.title) ? held : null;
    }
    seat.wants = null;
    return null;
  }

  /** What one Apple TV is playing, from everything held about it. */
  #read(seat: Seat, state: AppleTvState | undefined, now: number): ZunoPlaying | null {
    const open = openOf(state);
    const heard = this.#standing(seat, state, now);
    const described = this.#titleFor(seat, state, open);
    // Zuno said it finished. The server goes on listing the session for a
    // few seconds, and is not believed over the app that was playing it.
    if (seat.finishedAt !== null && now - seat.finishedAt < FINISHED_MS) {
      seat.since = null;
      return null;
    }
    const playing = pictureOf({
      now,
      state,
      ready: Boolean(state?.reachable && state.paired),
      open,
      claim: seat.claim,
      anchor: seat.anchor,
      heard,
      described,
      since: seat.since ?? now,
      art: (path, shape) => this.#server.artwork(path, shape),
      previews: (meta) => this.#server.previews(meta),
    });
    seat.since = playing ? (seat.since ?? now) : null;
    return playing;
  }

  #assemble(given?: AppleTvState[]): void {
    if (this.#assembling) return;
    this.#assembling = true;
    const due: (() => void)[] = [];
    try {
      const now = Date.now();
      const states = new Map((given ?? this.#deps.appleTvStates()).map((state) => [state.id, state]));
      this.#claim(states, now);
      const players: ZunoPlayerState[] = [];
      for (const seat of this.#seats.values()) {
        const state = states.get(seat.tv.id);
        const raw = this.#read(seat, state, now);
        seat.raw = raw;
        if (openOf(state) || seat.claim) seat.upAt = now;
        this.#watch(seat, state, raw, now, due);
        const playing = seat.heldUntil > now ? seat.held : raw;
        if (playing?.known) seat.lastKnown = playing.item;
        else if (!playing && !this.#sleeps.of(seat.id)) seat.lastKnown = null;
        players.push({
          id: seat.id,
          name: seat.tv.name,
          appleTv: seat.tv.id,
          ready: Boolean(state?.reachable && state.paired),
          open: openOf(state),
          playing,
          starting: seat.errand === null ? null : { title: seat.errand.title, at: seat.errand.at },
          sleep: this.#sleeps.of(seat.id),
          heardAt: seat.heardAt,
        });
      }
      this.#assembled = true;
      this.#publish({ players, activity: [...this.#lines], webhook: this.#env.webhookToken ? 'token' : 'address' });
    } finally {
      this.#assembling = false;
    }
    for (const pay of due) pay();
  }

  #publish(next: ZunoLive): void {
    if (!sameLive(this.#live, next, Date.now())) {
      this.#live = next;
      this.#deps.onLive?.(next);
    }
    // Every reading, changed or not: a timer waiting for the end of an
    // episode aims at wherever the end is now.
    this.#sleeps.seen();
  }
}

function blankSeat(id: string, tv: AppleTvConfig): Seat {
  return {
    id, tv,
    claim: null, anchor: null, wants: null,
    heard: null, lastCall: null, heardAt: null, startedAt: null, finishedAt: null,
    since: null, raw: null, held: null, heldUntil: 0, start: null, lastKnown: null, noticed: '',
    way: 'ratingKey', errand: null, upAt: null, gone: false,
  };
}
