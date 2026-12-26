import { logger } from '~/lib/log.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import { PLEX_STEP_BACK, PLEX_STEP_FORWARD } from '@shared/protocol.ts';
import type {
  AppleTvCommand,
  AppleTvState,
  PlexControl,
  PlexControlOp,
  PlexLive,
  PlexPlayerState,
  PlexPlaying,
  PlexSession,
} from '@shared/protocol.ts';
import type { Companion, Timeline } from '~/plex/companion.ts';
import { videoOf } from '~/plex/companion.ts';
import {
  chaptersOf,
  deliveryOf,
  episodeLabel,
  hasStream,
  itemOf,
  markersOf,
  positionAt,
  streamSource,
  streamsOf,
} from '~/plex/items.ts';
import type { ArtOf } from '~/plex/items.ts';
import type { Player, PlexPlayers } from '~/plex/players.ts';
import { ID_RE, messageOf } from '~/plex/server.ts';
import type { PlexMetadata, PlexServer } from '~/plex/server.ts';
import { SleepTimers } from '~/plex/sleep.ts';

const log = logger('plex');

/**
 * What every Plex player is doing right now, and the remote for each.
 *
 * ## Where the state comes from
 *
 * Two places, because each knows things the other does not:
 *
 *  - The player's own Companion timeline: exactly where it is, whether it is
 *    paused, which audio and subtitles are on, what it will take a command
 *    for. Only there while the Plex app is open and offering remote control.
 *  - The server's `/status/sessions`: everything being played from this
 *    server, by anyone, on anything — with how it is being delivered. A few
 *    seconds behind, because it is what players last reported.
 *
 * A player is matched to its session by Plex's machine identifier, or for an
 * Apple TV whose Plex is not answering, by its address. So a film started
 * with the Siri Remote still shows on the panel, and one playing in an app
 * that offers no remote control still has its title and its progress.
 *
 * ## Where a command goes
 *
 * To Plex on the player, when it is answering. When it is not, an Apple TV
 * still takes the handful of things its own remote protocol can do (pause,
 * stop, skip) through the pyatv bridge. `can` on each player says which of
 * the two it is, so the panel only draws buttons that will work.
 *
 * ## How often
 *
 * Every few seconds while something is open or playing, and only while a
 * panel is connected to care — or a sleep timer is set, which has to see the
 * end of the episode whether or not anybody is still looking. Positions are
 * sent with the moment they were read and the panel moves its own bar, so
 * nothing is broadcast unless something other than the clock changed.
 */

const BUSY_MS = 3_000;
const IDLE_MS = 10_000;
/** How often an address that is not answering is asked again. */
const PROBE_EVERY_MS = 10_000;
/** How many unanswered timeline polls before a player is taken to have gone. */
const MISSES = 2;
/** How long a command's own result stands before the player is believed over it. */
const HOLD_MS = 2_500;
/** A position this close to where the bar already is, is not news. */
const DRIFT_S = 2;
/** How long after a command the player is asked again. */
const SETTLE_MS = 1_200;
/** How often other players are looked for when there is no sign of one. */
const REDISCOVER_MS = 5 * 60_000;
/** A seek to within this of where it already is, is not sent. */
const SAME_PLACE_S = 1.5;
/** What a title is asked for with, once, while it plays. */
const DESCRIBE = { includeMarkers: '1', includeChapters: '1' };

/**
 * What a Plex player is taken to do when it does not say. `volume` is not
 * among them: it is only ever offered by a player that names it and reports
 * a level, since a slider that moves nothing is worse than none.
 */
const ALL: PlexControl[] = ['play', 'pause', 'stop', 'seek', 'back', 'forward', 'next', 'previous', 'audio', 'subtitles'];
/** What an Apple TV's own remote protocol can do when Plex is not answering. */
const BASIC: PlexControl[] = ['play', 'pause', 'stop', 'back', 'forward'];

/** Companion's word for each thing, as it appears in a timeline's `controllable`. */
const CONTROLLABLE: Record<PlexControl, string[]> = {
  play: ['playPause'],
  pause: ['playPause'],
  stop: ['stop'],
  seek: ['seekTo'],
  back: ['seekTo', 'stepBack'],
  forward: ['seekTo', 'stepForward'],
  next: ['skipNext'],
  previous: ['skipPrevious'],
  audio: ['audioStream'],
  subtitles: ['subtitleStream'],
  volume: ['volume'],
};

export interface LiveDeps {
  appleTvs: () => AppleTvConfig[];
  appleTvStates: () => AppleTvState[];
  appleTvCommand: (device: string, op: AppleTvCommand) => Promise<string | null>;
  /** Told of every change. */
  onChange?: (live: PlexLive) => void;
  /** Whether anybody is looking. Nothing is asked of anything while nobody is. */
  watching?: () => boolean;
}

interface Room {
  id: string;
  name: string;
  product: string;
  appleTv: string | null;
  /** A configured Apple TV's address. Null for a player that was found. */
  host: string | null;
  /** Plex, answering there. */
  player: Player | null;
  /** It answers timeline polls, not just "who are you". */
  answers: boolean;
  misses: number;
  probedAt: number;
  timeline: Timeline | null;
  /**
   * It has, at some point, said what it was playing. Only then is "nothing"
   * from it believed over a session the server still lists: a player whose
   * timeline is always empty is one that does not report, not one that is
   * always idle.
   */
  reports: boolean;
  /** While this is in the future, what a command left behind is not overwritten. */
  heldUntil: number;
}

/** Where a position that only moves when the player reports it was last seen to move. */
interface Anchor {
  offset: number;
  position: number;
  at: number;
}

interface Described {
  meta: PlexMetadata;
  /** Undefined until it has been looked up. */
  next: PlexPlaying['next'] | undefined;
}

export class PlexLiveWatcher {
  readonly #server: PlexServer;
  readonly #players: PlexPlayers;
  readonly #companion: Companion;
  readonly #deps: LiveDeps;
  readonly #rooms = new Map<string, Room>();
  readonly #anchors = new Map<string, Anchor>();
  readonly #described = new Map<string, Described>();
  /** What each Apple TV was last seen doing, to notice when it changes. */
  readonly #seen = new Map<string, string>();
  #live: PlexLive = { players: [], sessions: [] };
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | null = null;
  #lastTick = 0;
  #listedAt = 0;
  #stopped = true;
  readonly #sleeps: SleepTimers;

  constructor(server: PlexServer, players: PlexPlayers, companion: Companion, deps: LiveDeps) {
    this.#server = server;
    this.#players = players;
    this.#companion = companion;
    this.#deps = deps;
    this.#sleeps = new SleepTimers({
      playingAt: (target) => this.playingAt(target),
      stop: (target) => this.control(target, 'stop'),
      onChange: () => this.#resleep(),
    });
  }

  get snapshot(): PlexLive {
    return this.#live;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#schedule(0);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#sleeps.stop();
  }

  /**
   * Look now rather than at the next turn: a panel has just connected, or
   * something has just been played.
   */
  poke(delayMs = 0): void {
    if (this.#stopped) return;
    this.#schedule(Math.max(delayMs, 0));
  }

  /**
   * The Apple TV bridge reported. When one of them changed app, power or
   * playback, Plex may have just been opened or closed there — worth asking
   * now rather than in ten seconds.
   */
  noticed(states: AppleTvState[]): void {
    let changed = false;
    for (const state of states) {
      const now = `${state.power}|${state.app ?? ''}|${state.playback}|${state.reachable}`;
      if (this.#seen.get(state.id) !== now) {
        this.#seen.set(state.id, now);
        changed = true;
      }
    }
    if (!changed) return;
    // Opening an app is reported a moment before the app is listening.
    for (const room of this.#rooms.values()) if (room.appleTv && !room.player) room.probedAt = 0;
    this.poke(700);
  }

  /** One look at everything, for a caller that needs the answer. */
  async refresh(): Promise<PlexLive> {
    await this.#tick(true);
    return this.#live;
  }

  /** The player Plex is answering as at a target, if it is. */
  playerAt(target: string): Player | null {
    return this.#rooms.get(target)?.player ?? null;
  }

  playingAt(target: string): PlexPlaying | null {
    return this.#live.players.find((player) => player.id === target)?.playing ?? null;
  }

  nameOf(target: string): string {
    return this.#rooms.get(target)?.name ?? 'That player';
  }

  /**
   * Which subtitles the player itself says are on: a stream id, `'0'` for
   * none, or undefined when it does not say — which is not the same as none.
   */
  subtitlesOn(target: string): string | undefined {
    const timeline = this.#rooms.get(target)?.timeline;
    if (!timeline || (timeline.audioStreamID === null && timeline.subtitleStreamID === null)) return undefined;
    return timeline.subtitleStreamID ?? '0';
  }

  /**
   * The file being played has changed on the server — it has a subtitle it
   * did not have. Read its description again, and the player with it, now.
   */
  async reread(target: string): Promise<PlexPlaying | null> {
    const room = this.#rooms.get(target);
    const id = this.playingAt(target)?.item.id;
    const held = id ? this.#described.get(id) : undefined;
    if (id && held) {
      // In place, so that the next episode found for it is kept.
      held.meta = await this.#server.metadata(id, DESCRIBE).catch(() => held.meta);
    }
    if (room) room.heldUntil = 0;
    await this.#tick(true);
    return this.playingAt(target);
  }

  /**
   * Stop a player later: in `after` minutes, at the end of what it is
   * playing, or — null — not at all.
   */
  sleep(target: string, after: number | 'end' | null): void {
    const room = this.#rooms.get(target);
    if (!room) throw new Error('That player is not available');
    if (after === null) {
      this.#sleeps.clear(target);
      return;
    }
    const playing = this.playingAt(target);
    if (!playing) throw new Error(`Nothing is playing on ${room.name}`);
    if (!playing.can.includes('stop')) throw new Error(`${room.name} cannot be stopped from here`);
    this.#sleeps.set(target, after, playing);
  }

  /** A timer was set, taken off or went off: say so, without waiting for the next look. */
  #resleep(): void {
    this.#live = {
      ...this.#live,
      players: this.#live.players.map((p) => ({ ...p, sleep: this.#sleeps.of(p.id) })),
    };
    this.#deps.onChange?.(this.#live);
  }

  /* ── The loop ──────────────────────────────────────────────────────────── */

  #schedule(delayMs: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.#tick(false).finally(() => {
        if (this.#stopped) return;
        const busy = this.#live.players.some((p) => p.ready || p.playing) || this.#live.sessions.length > 0;
        this.#schedule(busy ? BUSY_MS : IDLE_MS);
      });
    }, delayMs);
    this.#timer.unref();
  }

  async #tick(force: boolean): Promise<void> {
    if (this.#running) {
      await this.#running;
      if (!force) return;
    }
    if (!force && !this.#sleeps.armed && this.#deps.watching && !this.#deps.watching()) {
      // Nobody is looking. What was true when they last were is not kept to
      // be shown as true when they come back.
      if (this.#live.players.some((p) => p.ready || p.playing) || this.#live.sessions.length) {
        this.#live = {
          players: this.#live.players.map((p) => ({ ...p, ready: false, playing: null, sleep: null })),
          sessions: [],
        };
        for (const room of this.#rooms.values()) Object.assign(room, { player: null, timeline: null, answers: false, probedAt: 0 });
      }
      return;
    }
    this.#running = this.#look().catch((error: unknown) => {
      log.debug(`Plex players could not be read: ${messageOf(error)}`);
    });
    try {
      await this.#running;
    } finally {
      this.#running = null;
      this.#lastTick = Date.now();
    }
  }

  async #look(): Promise<void> {
    const [sessions, token] = await Promise.all([
      this.#server.get('/status/sessions').then((body) => body.Metadata ?? [], () => null),
      this.#server.delegationToken(),
    ]);
    const states = new Map(this.#deps.appleTvStates().map((state) => [state.id, state]));
    await this.#syncRooms(sessions);
    await Promise.all([...this.#rooms.values()].map((room) => this.#ask(room, token, states)));

    const players: PlexPlayerState[] = [];
    const claimed = new Map<string, string>();
    const keep = new Set<string>();
    for (const room of this.#rooms.values()) {
      const session = sessionFor(room, sessions);
      const key = session ? sessionId(session) : null;
      if (key) claimed.set(key, room.id);
      const held = room.heldUntil > Date.now() ? this.#live.players.find((p) => p.id === room.id) : undefined;
      const playing = held ? held.playing : await this.#playing(room, session, states.get(room.appleTv ?? ''));
      if (playing) keep.add(playing.item.id);
      players.push({
        id: room.id,
        name: room.name,
        product: room.product,
        appleTv: room.appleTv,
        ready: room.player !== null,
        playing,
        sleep: this.#sleeps.of(room.id),
      });
    }

    const list: PlexSession[] = [];
    for (const session of sessions ?? []) {
      const id = sessionId(session);
      const target = claimed.get(id) ?? null;
      const mine = target ? players.find((p) => p.id === target)?.playing : null;
      const entry = this.#session(session, id, target, mine ?? null);
      if (entry) list.push(entry);
    }

    // Nothing that has stopped playing is remembered.
    for (const key of this.#described.keys()) if (!keep.has(key)) this.#described.delete(key);
    const live = new Set([...(sessions ?? []).map(sessionId), ...players.map((p) => p.id)]);
    for (const key of this.#anchors.keys()) if (!live.has(key)) this.#anchors.delete(key);

    this.#publish({ players, sessions: list });
  }

  /**
   * One room per configured Apple TV, always; one per other Plex player that
   * is running. A found player on an Apple TV's own address is that Apple
   * TV, not a second room.
   */
  async #syncRooms(sessions: PlexMetadata[] | null): Promise<void> {
    const tvs = this.#deps.appleTvs();
    const want = new Set<string>();
    for (const tv of tvs) {
      const id = `atv:${tv.id}`;
      want.add(id);
      const room = this.#rooms.get(id);
      if (room) Object.assign(room, { name: tv.name, host: tv.host });
      else this.#rooms.set(id, blankRoom(id, tv.name, 'Apple TV', tv.id, tv.host));
    }
    const hosts = new Set(tvs.map((tv) => tv.host));
    // An Apple TV found under another address than the one configured is
    // still that Apple TV.
    const taken = new Set<string>();
    for (const room of this.#rooms.values()) if (room.appleTv && room.player) taken.add(room.player.id);
    // The lists cost a request to plex.tv, so they are only read afresh
    // while there is a reason to think another player exists — one was found
    // before, or the server has a session that is not an Apple TV's — and
    // otherwise now and then.
    const now = Date.now();
    const others = [...this.#rooms.keys()].some((id) => id.startsWith('plex:'))
      || (sessions ?? []).some((s) => s.Player?.address && !hosts.has(s.Player.address) && s.Player.local !== false);
    let listed = this.#players.cached;
    if (others || now - this.#listedAt > REDISCOVER_MS) {
      this.#listedAt = now;
      listed = await this.#players.recent().catch(() => listed);
    }
    for (const player of listed) {
      if (hosts.has(player.host) || taken.has(player.id)) continue;
      const id = `plex:${player.id}`;
      want.add(id);
      const room = this.#rooms.get(id);
      if (room) Object.assign(room, { name: player.name, product: player.product, player });
      else this.#rooms.set(id, { ...blankRoom(id, player.name, player.product, null, null), player });
    }
    for (const id of this.#rooms.keys()) if (!want.has(id)) this.#rooms.delete(id);
  }

  /** Find out whether Plex is answering in a room, and what it says. */
  async #ask(room: Room, token: string | null, states: Map<string, AppleTvState>): Promise<void> {
    const now = Date.now();
    if (room.appleTv && room.host && !(room.player && room.answers)) {
      const state = states.get(room.appleTv);
      if (state?.power === 'off') {
        // Asleep: the app cannot be in front, and asking would only time out.
        Object.assign(room, { player: null, timeline: null, answers: false });
        return;
      }
      // Asked every turn while the Apple TV says Plex is in front, and
      // otherwise only now and then: most of the day it is showing
      // something else, and that is not worth a request every three seconds.
      const likely = /plex/i.test(state?.app ?? '');
      if (!likely && now - room.probedAt < PROBE_EVERY_MS) return;
      room.probedAt = now;
      room.player = await this.#players.probe(room.host, room.name, token);
      if (!room.player) {
        room.timeline = null;
        return;
      }
    }
    if (!room.player) return;
    // A found player that has stopped answering is asked now and then, not
    // every turn.
    if (!room.appleTv && !room.answers && room.misses >= MISSES) {
      if (now - room.probedAt < PROBE_EVERY_MS) return;
      room.probedAt = now;
    }
    const timelines = await this.#companion.timeline(room.player, token);
    if (timelines === null) {
      room.misses += 1;
      if (room.misses >= MISSES) Object.assign(room, { answers: false, timeline: null });
      return;
    }
    room.misses = 0;
    room.answers = true;
    room.timeline = videoOf(timelines);
    if (room.timeline) room.reports = true;
  }

  /** What a room is playing, from whichever of the two sources has it. */
  async #playing(room: Room, session: PlexMetadata | null, tv: AppleTvState | undefined): Promise<PlexPlaying | null> {
    const timeline = room.timeline;
    // A player that reports, and reports nothing, has stopped — whatever the
    // server's list still says for the next few seconds.
    if (!timeline && room.answers && room.reports) return null;
    const key = timeline?.ratingKey ?? session?.ratingKey ?? null;
    if (!key || !ID_RE.test(key)) return null;
    const state = stateOf(timeline?.state ?? session?.Player?.state);
    if (!state) return null;

    const described = await this.#describe(key);
    if (!described) return null;
    const { meta } = described;
    const art: ArtOf = (path, shape) => this.#server.artwork(path, shape);
    const item = itemOf(meta, art);
    if (!item) return null;
    // A trailer or a song has neither chapters worth listing nor a strip.
    const film = item.kind === 'movie' || item.kind === 'episode';

    const now = Date.now();
    const duration = (timeline?.duration ?? meta.duration ?? null);
    const reported = timeline?.time ?? session?.viewOffset ?? 0;
    // A timeline is the position now. A session is the position when the
    // player last said, which is only news when it changes.
    const anchor = timeline ? { position: reported / 1000, at: now } : this.#anchor(room.id, reported, state, now);

    const chosen = timeline && (timeline.audioStreamID !== null || timeline.subtitleStreamID !== null)
      ? { audio: timeline.audioStreamID, subtitles: timeline.subtitleStreamID ?? '0' }
      : {};
    const streams = streamsOf(streamSource(session, meta), chosen);
    const can = this.#can(room, timeline, tv, item.kind === 'episode', streams);

    return {
      item,
      state,
      position: Math.max(0, anchor.position),
      positionAt: anchor.at,
      duration: typeof duration === 'number' && duration > 0 ? duration / 1000 : null,
      can,
      audio: streams.audio,
      subtitles: streams.subtitles,
      markers: markersOf(meta),
      chapters: film ? chaptersOf(meta, art) : [],
      previews: film ? this.#server.previews(meta) : null,
      next: described.next ?? null,
      delivery: session ? deliveryOf(session) : null,
      volume: can.includes('volume') ? (timeline?.volume ?? null) : null,
    };
  }

  #can(
    room: Room,
    timeline: Timeline | null,
    tv: AppleTvState | undefined,
    episode: boolean,
    streams: { audio: unknown[]; subtitles: unknown[] },
  ): PlexControl[] {
    let can: PlexControl[];
    if (room.player) {
      const says = timeline?.controllable;
      can = says && says.size > 0
        ? ALL.filter((control) => CONTROLLABLE[control].some((word) => says.has(word)))
        // A player that does not say is taken to do what Plex players do,
        // less the two that only mean anything in a series.
        : ALL.filter((control) => episode || (control !== 'next' && control !== 'previous'));
    } else if (room.appleTv && tv?.reachable) {
      can = [...BASIC];
    } else {
      can = [];
    }
    // Its own volume, when it says it takes one and says what it is now. An
    // Apple TV is left out even if its Plex says so: the sound there is the
    // television's, and the Apple TV's own volume keys are what reach it.
    if (room.player && !room.appleTv && timeline?.controllable?.has('volume') && timeline.volume !== null) {
      can.push('volume');
    }
    // Subtitles stay even for a file with none: a player that can be told
    // which to show can be told to show one that is fetched for it.
    return can.filter((control) => (control === 'audio' ? streams.audio.length > 1 : true));
  }

  /** Plex's own description of a title, asked for once while it plays. */
  async #describe(key: string): Promise<Described | null> {
    const held = this.#described.get(key);
    if (held) return held;
    try {
      const meta = await this.#server.metadata(key, DESCRIBE);
      const described: Described = { meta, next: meta.type === 'episode' ? undefined : null };
      this.#described.set(key, described);
      if (meta.type === 'episode') {
        // Found once, in the background: the card is not kept waiting for
        // an answer it only needs at the credits.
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
        );
      }
      return described;
    } catch (error) {
      log.debug(`Could not describe ${key}: ${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Where a position that arrives in steps is, as something a bar can run
   * from: re-anchored when the player reports a new one, left alone while it
   * repeats the old one.
   */
  #anchor(id: string, offset: number, state: PlexPlaying['state'], now: number): { position: number; at: number } {
    const held = this.#anchors.get(id);
    if (held && held.offset === offset && state === 'playing') return { position: held.position, at: held.at };
    const next = { offset, position: offset / 1000, at: now };
    this.#anchors.set(id, next);
    return next;
  }

  #session(session: PlexMetadata, id: string, target: string | null, mine: PlexPlaying | null): PlexSession | null {
    const state = mine?.state ?? stateOf(session.Player?.state);
    const item = itemOf(session, (path, shape) => this.#server.artwork(path, shape));
    if (!state || !item) return null;
    const now = Date.now();
    const anchor = mine
      ? { position: mine.position, at: mine.positionAt }
      : this.#anchor(id, session.viewOffset ?? 0, state, now);
    return {
      id,
      user: session.User?.title ?? null,
      device: session.Player?.title ?? session.Player?.product ?? 'Plex',
      product: session.Player?.product ?? 'Plex',
      target,
      title: item.title,
      subtitle: item.subtitle,
      art: item.art,
      state,
      position: anchor.position,
      positionAt: anchor.at,
      duration: mine?.duration ?? item.duration,
      delivery: deliveryOf(session),
      local: session.Player?.local !== false,
    };
  }

  #publish(next: PlexLive): void {
    if (!sameLive(this.#live, next, Date.now())) {
      this.#live = next;
      this.#deps.onChange?.(next);
    }
    // Every reading, changed or not: a timer waiting for the end of an
    // episode aims at wherever the end is now, and one whose room has gone
    // quiet is counted down to being dropped.
    this.#sleeps.seen();
  }

  /* ── Commands ──────────────────────────────────────────────────────────── */

  /**
   * Ask a player to do something to what it is playing.
   *
   * What it did is shown at once and held for a moment, rather than waiting
   * to hear it back: a pause that takes three seconds to show is a pause
   * somebody presses twice.
   */
  async control(target: string, op: PlexControlOp, value?: number | string): Promise<void> {
    const room = this.#rooms.get(target);
    if (!room) throw new Error('That player is not available');
    const playing = this.playingAt(target);
    if (!playing) throw new Error(`Nothing is playing on ${room.name}`);
    const now = Date.now();
    const position = positionAt(playing, now);
    const token = room.player ? await this.#server.delegationToken() : null;

    const send = async (verb: string, params: Record<string, string>, fallback?: AppleTvCommand): Promise<void> => {
      let problem: string | null = null;
      if (room.player) {
        try {
          await this.#companion.command(room.player, `/player/playback/${verb}`, { type: 'video', ...params }, token);
          return;
        } catch (error) {
          problem = messageOf(error);
        }
      }
      if (fallback && room.appleTv) {
        const failed = await this.#deps.appleTvCommand(room.appleTv, fallback);
        if (!failed) return;
        problem = problem ?? failed;
      }
      throw new Error(problem ?? `Plex on ${room.name} is not taking commands. Open Plex on it and try again.`);
    };
    const seekTo = async (seconds: number, fallback?: AppleTvCommand): Promise<number> => {
      const limit = playing.duration !== null ? Math.max(0, playing.duration - 1) : Number.MAX_SAFE_INTEGER;
      const to = Math.max(0, Math.min(limit, seconds));
      await send('seekTo', { offset: String(Math.round(to * 1000)) }, fallback);
      return to;
    };

    let after: PlexPlaying | null = playing;
    switch (op) {
      case 'play_pause':
      case 'play':
      case 'pause': {
        const pause = op === 'pause' || (op === 'play_pause' && playing.state !== 'paused');
        await send(pause ? 'pause' : 'play', {}, pause ? 'pause' : 'play');
        after = { ...playing, state: pause ? 'paused' : 'playing', position, positionAt: now };
        break;
      }
      case 'stop':
        await send('stop', {}, 'stop');
        after = null;
        // Nothing is left for a timer to stop.
        this.#sleeps.clear(target);
        break;
      case 'seek': {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Not a position');
        // Already there. Two panels skipping the same intro are one skip, not
        // a second one that makes the picture stutter.
        if (Math.abs(value - position) < SAME_PLACE_S) return;
        after = { ...playing, position: await seekTo(value), positionAt: now };
        break;
      }
      case 'back':
        after = { ...playing, position: await seekTo(position - PLEX_STEP_BACK, 'skip_backward'), positionAt: now };
        break;
      case 'forward':
        after = { ...playing, position: await seekTo(position + PLEX_STEP_FORWARD, 'skip_forward'), positionAt: now };
        break;
      case 'next':
      case 'previous':
        // What comes next is the player's to say; nothing is assumed here.
        await send(op === 'next' ? 'skipNext' : 'skipPrevious', {}, op);
        this.poke(SETTLE_MS);
        return;
      case 'skip': {
        const marker = playing.markers.find((m) => position >= m.from && position < m.to);
        if (!marker) throw new Error('There is nothing to skip right now');
        after = { ...playing, position: await seekTo(marker.to), positionAt: now };
        break;
      }
      case 'audio':
      case 'subtitles': {
        const list = op === 'audio' ? playing.audio : playing.subtitles;
        const id = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
        // Only ever a stream Plex itself listed for this file — in what the
        // panel was last sent, or in the file's description as just re-read,
        // which is where one fetched a moment ago is first seen.
        const described = this.#described.get(playing.item.id)?.meta;
        const listed = list.some((stream) => stream.id === id)
          || (op === 'subtitles' && id !== '' && described !== undefined && hasStream(described, 3, id));
        if (!listed) throw new Error('That is not one of its tracks');
        await send('setStreams', { [op === 'audio' ? 'audioStreamID' : 'subtitleStreamID']: id });
        const chosen = list.map((stream) => ({ ...stream, selected: stream.id === id }));
        after = op === 'audio' ? { ...playing, audio: chosen } : { ...playing, subtitles: chosen };
        break;
      }
      case 'volume': {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Not a volume');
        if (!playing.can.includes('volume')) throw new Error(`${room.name} does not take a volume`);
        const level = Math.max(0, Math.min(100, Math.round(value)));
        await send('setParameters', { volume: String(level) });
        after = { ...playing, volume: level };
        break;
      }
      default:
        throw new Error('Unknown Plex command');
    }

    room.heldUntil = now + HOLD_MS;
    this.#publish({
      players: this.#live.players.map((p) => (p.id === target ? { ...p, playing: after } : p)),
      sessions: after
        ? this.#live.sessions.map((s) => (s.target === target && after
            ? { ...s, state: after.state, position: after.position, positionAt: after.positionAt } : s))
        : this.#live.sessions.filter((s) => s.target !== target),
    });
    this.poke(SETTLE_MS);
  }

  /**
   * Bring a title's page up on a player — Companion's "mirror".
   *
   * Only where Plex is already open and nothing is playing: this is for a
   * television somebody is sitting in front of, browsing on the panel
   * instead of with the remote. It never wakes anything.
   */
  async show(id: string, target: string): Promise<void> {
    const room = this.#rooms.get(target);
    if (!room?.player) throw new Error(`Plex is not open on ${room?.name ?? 'that player'}`);
    if (this.playingAt(target)) throw new Error(`${room.name} is playing something`);
    await this.#server.identity();
    const token = await this.#server.delegationToken();
    await this.#companion.command(room.player, '/player/mirror/details', {
      key: `/library/metadata/${id}`,
      machineIdentifier: this.#server.machineId,
      ...this.#server.where(),
      ...(token ? { token } : {}),
      type: 'video',
    }, token);
  }
}

function blankRoom(id: string, name: string, product: string, appleTv: string | null, host: string | null): Room {
  return {
    id, name, product, appleTv, host,
    player: null, answers: false, misses: 0, probedAt: 0, timeline: null, reports: false, heldUntil: 0,
  };
}

function stateOf(raw: string | undefined): PlexPlaying['state'] | null {
  return raw === 'playing' || raw === 'paused' || raw === 'buffering' ? raw : null;
}

function sessionId(session: PlexMetadata): string {
  return session.sessionKey ?? session.Session?.id ?? `${session.Player?.machineIdentifier ?? ''}:${session.ratingKey ?? ''}`;
}

/**
 * The server's session for a room: the one from the player answering there,
 * or — for an Apple TV whose Plex is not answering — the one from its address.
 */
function sessionFor(room: Room, sessions: PlexMetadata[] | null): PlexMetadata | null {
  if (!sessions) return null;
  const byId = room.player ? sessions.find((s) => s.Player?.machineIdentifier === room.player?.id) : undefined;
  if (byId) return byId;
  const machine = room.id.startsWith('plex:') ? room.id.slice(5) : null;
  if (machine) return sessions.find((s) => s.Player?.machineIdentifier === machine) ?? null;
  return room.host ? sessions.find((s) => s.Player?.address === room.host) ?? null : null;
}

/**
 * Whether two readings are the same picture: everything equal but the
 * positions, and each position where the other said it would be by now.
 */
function sameLive(a: PlexLive, b: PlexLive, now: number): boolean {
  if (a.players.length !== b.players.length || a.sessions.length !== b.sessions.length) return false;
  const still = (key: string, value: unknown): unknown => (key === 'position' || key === 'positionAt' ? 0 : value);
  if (JSON.stringify(a, still) !== JSON.stringify(b, still)) return false;
  const near = (x: PlexPlaying | PlexSession | null, y: PlexPlaying | PlexSession | null): boolean =>
    x === null || y === null ? x === y : Math.abs(positionAt(x, now) - positionAt(y, now)) < DRIFT_S;
  return a.players.every((p, i) => near(p.playing, b.players[i]?.playing ?? null))
    && a.sessions.every((s, i) => near(s, b.sessions[i] ?? null));
}
