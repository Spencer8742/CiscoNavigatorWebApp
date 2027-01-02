import { logger } from '~/lib/log.ts';
import { PLEX_STEP_BACK, PLEX_STEP_FORWARD } from '@shared/protocol.ts';
import type { AppleTvCommand, PlexControl, ZunoControlOp, ZunoPlaying } from '@shared/protocol.ts';
import { hasStream, positionAt } from '~/plex/items.ts';
import { messageOf } from '~/plex/server.ts';
import type { PlexServer } from '~/plex/server.ts';
import type { ZunoDeps } from '~/zuno/client.ts';
import { SAME_PLACE_S } from '~/zuno/live.ts';
import type { Seat, ZunoWatcher } from '~/zuno/live.ts';
import { STREAM_ID_RE } from '~/zuno/play.ts';
import type { ZunoPlays } from '~/zuno/play.ts';
import { openOf } from '~/zuno/sessions.ts';
import { clock } from '~/zuno/words.ts';

const log = logger('zuno');

/**
 * Zuno's remote: what each key on the page is turned into.
 *
 * Zuno takes no commands of its own. What reaches it is what reaches any
 * app on an Apple TV: the remote's keys, passed on by tvOS to whichever app
 * is playing — and only the ones that app registered for. So each key here
 * has a first choice and something to fall back on:
 *
 *  - a position (the bar, Skip Intro, a chapter, back and forward) is a seek
 *    when Zuno offers one, and otherwise the Apple TV's own skip keys, which
 *    go as far as Zuno's settings say rather than as far as was asked;
 *  - the next episode is its own link when the server knows which it is, so
 *    that what starts is the episode the key named;
 *  - the audio and the subtitles cannot be changed in a running player at
 *    all: the choice is made on the server and the title started again,
 *    which only does anything if Zuno honours the server's choice;
 *  - stop is the stop key when Zuno offers one, and otherwise Menu — what a
 *    person would press.
 *
 * What a key did is shown at once and held for a moment, as the Plex remote
 * does: a pause that takes three seconds to show is a pause pressed twice.
 */

export class ZunoRemote {
  readonly #server: PlexServer;
  readonly #deps: ZunoDeps;
  readonly #watcher: ZunoWatcher;
  readonly #plays: ZunoPlays;

  constructor(server: PlexServer, deps: ZunoDeps, watcher: ZunoWatcher, plays: ZunoPlays) {
    this.#server = server;
    this.#deps = deps;
    this.#watcher = watcher;
    this.#plays = plays;
  }

  async control(seat: Seat, op: ZunoControlOp, value?: number | string): Promise<void> {
    const watcher = this.#watcher;
    const playing = watcher.playingAt(seat.id);
    if (!playing) throw new Error(`Nothing is playing in Zuno on ${seat.tv.name}`);
    if (!takes(playing, op)) {
      throw new Error(op === 'up_next' ? 'There is no next episode' : `Zuno on ${seat.tv.name} is not taking that`);
    }
    const now = Date.now();
    const position = positionAt(playing, now);

    let after: ZunoPlaying | null = playing;
    switch (op) {
      case 'play':
      case 'pause':
      case 'play_pause': {
        await this.#press(seat, op, op === 'play_pause' ? 'Sent play/pause' : `Sent ${op}`);
        const pause = op === 'pause' || (op === 'play_pause' && playing.state !== 'paused');
        // Going again, it goes from when the Apple TV took the key — which is not when it was asked.
        after = { ...playing, state: pause ? 'paused' : 'playing', position, positionAt: pause ? now : Date.now() };
        break;
      }
      case 'stop':
        await this.#stop(seat);
        after = null;
        // Nothing is left for a timer to stop, nor for a link that went before to be followed to.
        watcher.unsleep(seat);
        watcher.forget(seat);
        // The Plex page lists the same session, and should hear that it is going.
        this.#deps.onChanged?.();
        break;
      case 'seek': {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Not a position');
        // Already there. Two panels skipping the same intro are one skip.
        if (Math.abs(value - position) < SAME_PLACE_S) return;
        after = { ...playing, position: await this.#seek(seat, playing, value), positionAt: Date.now() };
        break;
      }
      case 'back':
      case 'forward': {
        const step = op === 'back' ? -PLEX_STEP_BACK : PLEX_STEP_FORWARD;
        if (playing.can.includes('seek')) {
          after = { ...playing, position: await this.#seek(seat, playing, position + step), positionAt: Date.now() };
        } else {
          await this.#skip(seat, step);
          after = { ...playing, position: within(playing, position + step), positionAt: Date.now() };
        }
        break;
      }
      case 'skip': {
        const marker = playing.markers.find((m) => position >= m.from && position < m.to);
        if (!marker) throw new Error('There is nothing to skip right now');
        after = { ...playing, position: await this.#seek(seat, playing, marker.to), positionAt: Date.now() };
        break;
      }
      case 'previous':
        if (playing.can.includes('seek')) {
          after = { ...playing, position: await this.#seek(seat, playing, 0), positionAt: Date.now() };
          break;
        }
        // What comes of it is the player's to say; nothing is assumed here.
        await this.#press(seat, 'previous', 'Sent previous');
        watcher.poke(watcher.pace.settle);
        return;
      case 'next':
      case 'up_next':
        if (playing.next) {
          // Played as itself rather than as "whatever Zuno has next", so that
          // what starts is the episode the key named.
          watcher.note('key', seat.id, 'Asked for the next episode, by its own link');
          await this.#plays.play(seat, playing.next.id, { resume: true });
        } else {
          await this.#press(seat, 'next', 'Sent next');
        }
        watcher.poke(watcher.pace.settle);
        return;
      case 'audio':
      case 'subtitles':
        after = await this.#track(seat, playing, op, value, position);
        break;
      default:
        throw new Error('Unknown Zuno command');
    }
    watcher.apply(seat, after);
  }

  /**
   * Stop a player with nobody there to press again: for a sleep timer, and
   * for a film that has been carried on in another room.
   *
   * The stop is the same one a key sends. But a Menu key that Zuno answered
   * with a question, or a stop it never got, leaves the film running with
   * nobody to notice — so a moment later, if the same session is still
   * there, the server is asked to end it. A stop somebody pressed is not
   * followed up this way: they can see the television.
   *
   * An Apple TV that is not answering can be sent no key at all, while the
   * server may go on listing what Zuno plays on it. Then the server is the
   * only one left to ask, and is asked straight away; when that ends
   * nothing either, this throws, so that a timer tries once more — by when
   * the Apple TV may be answering again.
   */
  async leave(target: string): Promise<void> {
    const seat = this.#watcher.seat(target);
    if (!seat) return;
    const was = this.#watcher.playingAt(target);
    // Over already — somebody stopped it, or it ended, while this was on its
    // way: there is nothing to stop, and nothing to make sure of.
    if (!was) return;
    // Which session is this Apple TV's, while there is still only the one it could be.
    const session = sessionIdOf(seat);
    if (!was.can.includes('stop')) {
      this.#watcher.note('problem', seat.id, `No stop could be sent to Zuno: ${seat.tv.name} is not answering`);
      if (!(await this.#makeSure(seat, was, session, Date.now(), false))) {
        throw new Error(`${seat.tv.name} is not answering, and the Plex server did not end what Zuno is playing there`);
      }
      // As after a stop that was sent: nothing is left for a timer to stop, nor for a link to be followed to.
      this.#watcher.unsleep(seat);
      this.#watcher.forget(seat);
      this.#deps.onChanged?.();
      return;
    }
    await this.control(seat, 'stop');
    void this.#makeSure(seat, was, session, Date.now(), true).catch((error: unknown) => {
      log.debug(`Could not make sure ${seat.tv.name} stopped: ${messageOf(error)}`);
    });
  }

  /**
   * Whether it is over: true when nothing of what was stopped is left, or
   * the server ended it; false when it plays on and nothing could be done.
   * `keyed` is whether a key was sent first, which is all that differs in
   * what is written down.
   */
  async #makeSure(seat: Seat, was: ZunoPlaying, session: string | null, stoppedAt: number, keyed: boolean): Promise<boolean> {
    const watcher = this.#watcher;
    await watcher.wait(watcher.pace.settle);
    if (watcher.ended || seat.gone) return true;
    // What the stop left on show is not what is being asked about.
    watcher.release(seat);
    await watcher.refresh();
    // Taken out of the configuration meanwhile: what is held of it is no longer being kept up.
    if (watcher.ended || seat.gone) return true;
    const still = seat.raw;
    if (!still) return true;
    const id = sessionIdOf(seat);
    // Only on the word of a list the server sent after the stop.
    if (id === null || (watcher.sessionsAskedAt ?? 0) < stoppedAt) return false;
    // On to something else already: that is not what was stopped.
    if (was.known && still.known && still.item.id !== was.item.id) return true;
    // Nor is a session that may be another Apple TV's. Carried on in another
    // room, the title is for a moment playing twice, and the session put to
    // this one now may be the other room's: ending that would stop the film
    // in both. One from this Apple TV's own address is its own; any other,
    // only when it is the very session that was here before the stop.
    if (seat.claim?.how !== 'address' && id !== session) return false;
    try {
      await this.#server.send('GET', '/status/sessions/terminate', { sessionId: id, reason: 'Stopped from the panel' });
      watcher.note('key', seat.id, keyed
        ? 'Zuno was still playing after the stop, so the Plex server was asked to end the session'
        : 'The Plex server was asked to end the session instead');
      watcher.poke(watcher.pace.settle);
      return true;
    } catch (error) {
      // The server may want Plex Pass for this. Nothing more can be done from here.
      watcher.note('problem', seat.id, keyed
        ? `Zuno was still playing after the stop, and the Plex server would not end the session (${messageOf(error)}). It may want Plex Pass.`
        : `The Plex server would not end the session either (${messageOf(error)}). It may want Plex Pass.`);
      return false;
    }
  }

  /**
   * Carry on watching on another Apple TV.
   *
   * Started there first, and only then stopped here — so a room that will
   * not start leaves the film playing where it was rather than nowhere.
   * Zuno's link takes no position, so the place it has reached here is a
   * seek owed to it there.
   */
  async move(from: Seat, to: Seat): Promise<void> {
    if (from.id === to.id) throw new Error('It is already playing there');
    const playing = this.#watcher.playingAt(from.id);
    if (!playing) throw new Error(`Nothing is playing in Zuno on ${from.tv.name}`);
    if (!playing.known) throw new Error('Plex has not said what is playing there yet, so it cannot be carried on somewhere else');
    const at = positionAt(playing, Date.now());
    await this.#plays.play(to, playing.item.id, { resume: true, owed: { to: at, why: 'move' } });
    try {
      await this.leave(from.id);
    } catch (error) {
      throw new Error(`It is playing in the other room now, but ${from.tv.name} did not stop (${messageOf(error)}).`);
    }
  }

  /**
   * The stop key and nothing more, for a stop that is a step on the way to
   * something else: a title about to be started from its page, or the wrong
   * title, started by an OK that landed on another screen. Whatever is being
   * followed there, and any sleep timer, stand.
   */
  async halt(seat: Seat): Promise<void> {
    await this.#stop(seat);
    // Gone from the page at once, as after any stop; the next look says whether it is.
    this.#watcher.apply(seat, null);
  }

  /** One of the Apple TV's own keys. A refusal is written down and thrown, as it came. */
  async #press(seat: Seat, command: AppleTvCommand, said: string): Promise<void> {
    const problem = await answered(this.#deps.appleTvCommand(seat.tv.id, command));
    if (problem) this.#fail(seat, problem);
    this.#watcher.note('key', seat.id, said);
  }

  async #seek(seat: Seat, playing: ZunoPlaying, seconds: number): Promise<number> {
    const to = within(playing, seconds);
    const problem = await answered(this.#deps.seek(seat.tv.id, Math.round(to)));
    if (problem) this.#fail(seat, problem);
    this.#watcher.note('key', seat.id, `Sent a seek to ${clock(to)}`);
    return to;
  }

  async #skip(seat: Seat, step: number): Promise<void> {
    const problem = await answered(this.#deps.skipBy(seat.tv.id, step));
    if (problem) this.#fail(seat, problem);
    this.#watcher.note('key', seat.id,
      `Sent a skip ${step < 0 ? 'back' : 'forward'}: Zuno offers no seek, so how far it goes is Zuno's own setting`);
  }

  /**
   * Stop, by the stop key only when Zuno says it takes one. A refusal cannot
   * be waited for instead: without its remote-control channel the Apple TV
   * accepts a stop and does nothing with it. Otherwise — and when a stop is
   * refused — Menu, which is what a person would press.
   *
   * Nothing at all to an Apple TV that is asleep. Nothing is playing on one,
   * whatever the server goes on listing for a while, and Menu is also what
   * a person would press to wake it.
   */
  async #stop(seat: Seat): Promise<void> {
    const state = this.#watcher.stateOf(seat.tv.id);
    if (state?.power === 'off') {
      this.#watcher.note('key', seat.id, 'The Apple TV is asleep, so no key was sent: one would wake it, and nothing is playing on it');
      return;
    }
    const offered = openOf(state) && (state?.can ?? []).includes('stop');
    if (offered) {
      const refused = await answered(this.#deps.appleTvCommand(seat.tv.id, 'stop'));
      if (!refused) {
        this.#watcher.note('key', seat.id, 'Sent stop');
        return;
      }
      log.debug(`${seat.tv.name} refused a stop (${refused}); sending Menu instead`);
    }
    const problem = await answered(this.#deps.appleTvCommand(seat.tv.id, 'menu'));
    if (problem) this.#fail(seat, problem);
    this.#watcher.note('key', seat.id, offered
      ? 'Sent Menu, as the stop was refused'
      : 'Sent Menu, which is what a person would press: Zuno does not offer the Apple TV a stop');
  }

  /**
   * Change the audio or the subtitles: choose it on the server, start the
   * same title again, and owe it a seek back to where it was.
   */
  async #track(
    seat: Seat,
    playing: ZunoPlaying,
    op: 'audio' | 'subtitles',
    value: number | string | undefined,
    position: number,
  ): Promise<ZunoPlaying> {
    const id = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
    // Only ever a stream Plex itself lists for this very title.
    const meta = playing.known ? this.#watcher.describedFor(playing.item.id)?.meta : undefined;
    if (!meta || !STREAM_ID_RE.test(id) || !hasStream(meta, op === 'audio' ? 2 : 3, id)) {
      throw new Error('That is not one of its tracks');
    }
    await this.#plays.choose(meta, { [op]: id }, seat.claim?.session ?? null);
    // Which track is chosen is part of what the server says of the title, and that has just changed.
    void this.#watcher.redescribe(playing.item.id);
    try {
      await this.#plays.again(seat, playing.item.id, position);
    } catch (error) {
      // The choice is made all the same, and is what the title starts with next time: said, so that it is no surprise.
      this.#watcher.note('key', seat.id, `Chose the ${op} on the Plex server, but the title was not started again`);
      throw error;
    }
    this.#watcher.note('key', seat.id,
      `Chose the ${op} on the Plex server and started it again. It takes only if Zuno honours the server's choice, which is not verified.`);
    const chosen = (op === 'audio' ? playing.audio : playing.subtitles).map((stream) => ({ ...stream, selected: stream.id === id }));
    return op === 'audio' ? { ...playing, audio: chosen } : { ...playing, subtitles: chosen };
  }

  #fail(seat: Seat, problem: string): never {
    this.#watcher.note('problem', seat.id, problem);
    throw new Error(problem);
  }
}

/** The server's own id for the session that is an Apple TV's Zuno, when it lists one: what it is asked to end it by. */
function sessionIdOf(seat: Seat): string | null {
  const id = seat.claim?.session.Session?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** What the bridge said to something asked of it: null when it took it. One that throws has refused. */
function answered(asked: Promise<string | null>): Promise<string | null> {
  return asked.catch((error: unknown) => messageOf(error));
}

/** Whether what is playing can be asked to do this, by what it offers. */
function takes(playing: ZunoPlaying, op: ZunoControlOp): boolean {
  const can = (control: PlexControl): boolean => playing.can.includes(control);
  switch (op) {
    case 'play_pause':
      return can('play') || can('pause');
    case 'skip':
      return can('seek');
    case 'up_next':
      return playing.next !== null;
    default:
      return can(op);
  }
}

/** A position inside what is playing: never before the start, never on the very end. */
function within(playing: ZunoPlaying, seconds: number): number {
  const limit = playing.duration !== null ? Math.max(0, playing.duration - 1) : Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.min(limit, seconds));
}
