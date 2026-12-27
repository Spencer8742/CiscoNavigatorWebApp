import { logger } from '~/lib/log.ts';
import type { MediaArt } from '~/http/media-art.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import type {
  AppleTvCommand,
  AppleTvState,
  PlexCheck,
  PlexCheckRow,
  PlexControlOp,
  PlexFilter,
  PlexKind,
  PlexLive,
  PlexRequest,
  PlexResult,
  PlexSort,
  PlexTarget,
} from '@shared/protocol.ts';
import { PLEX_LIBRARIES_MAX, PLEX_SLEEP_MAX_MINUTES } from '@shared/protocol.ts';
import { Companion, videoOf } from '~/plex/companion.ts';
import { AUDIO, PLAYABLE, hasStream, kindOf, positionAt } from '~/plex/items.ts';
import { PlexLibrary } from '~/plex/library.ts';
import type { PlexLocated, PlexWanted } from '~/plex/library.ts';
import { PlexLiveWatcher } from '~/plex/live.ts';
import { PlexPlayers } from '~/plex/players.ts';
import { ID_RE, PlexServer, messageOf, sleep } from '~/plex/server.ts';
import type { PlexEnv, PlexMetadata } from '~/plex/server.ts';
import { PlexSubtitles } from '~/plex/subtitles.ts';

export { parseTimelines } from '~/plex/companion.ts';
export type { PlexEnv } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Plex on the panel: browse a Plex Media Server, send what was picked to a
 * player, and then be that player's remote.
 *
 * This file is the front door — it checks what a panel sent and hands it to
 * the part that does it:
 *
 *  - `server.ts`     the server itself: its address, its tokens, every request
 *  - `library.ts`    browsing: the front page, libraries, search, a title's page
 *  - `players.ts`    finding players, and getting an Apple TV into Plex
 *  - `companion.ts`  Plex's remote-control protocol: commands and timelines
 *  - `live.ts`       what every player is doing now, and the remote for each
 *  - `sleep.ts`      stopping a player later: in a while, or at the end
 *  - `subtitles.ts`  finding a subtitle a file does not have, and fetching it
 *
 * ## Playing
 *
 * Plex does not stream TO a player. It tells a player to go and fetch
 * something: create a play queue on the server, then send the player
 * `playMedia` naming the server, the queue and a token. That is the "Plex
 * Companion" protocol every Plex app uses to cast to another, and it is why
 * playback lands in the real Plex app — with resume, subtitles and watched
 * state — rather than in an AirPlay window.
 *
 * It depends on the player offering remote control ("Advertise as player" in
 * the Plex app's settings) — the Apple TV app, and Plex HTPC on a computer,
 * both do — and the panel is its remote for as long as something plays.
 */

const SORTS: readonly PlexSort[] = ['title', 'added', 'released', 'rating'];
const KINDS: readonly PlexKind[] = [
  'library', 'movie', 'show', 'season', 'episode', 'artist', 'album', 'track', 'clip', 'folder', 'collection', 'playlist',
];
const OPS: readonly PlexControlOp[] = [
  'play', 'pause', 'play_pause', 'stop', 'seek', 'back', 'forward',
  'next', 'previous', 'skip', 'up_next', 'audio', 'subtitles', 'volume',
];
/** A stream id as Plex writes one. `0` is "no subtitles". */
const STREAM_ID_RE = /^\d{1,12}$/;
/** How long after starting something the players are asked what they are doing. */
const STARTED_MS = 1_500;
/** A language as a subtitle search takes one: "en", "pt", "fil". */
const LANGUAGE_RE = /^[a-z]{2,3}$/;
/** What a panel was handed for a found subtitle: a digest, never an address. */
const FOUND_KEY_RE = /^[0-9a-f]{16}$/;
/** What a subtitle can be fetched for: something with speech in it and a picture to put the words on. */
const SUBTITLED = new Set<PlexKind>(['movie', 'episode', 'clip']);

export interface PlexDeps {
  art: MediaArt;
  /** The configured Apple TVs, current as of now. */
  appleTvs: () => AppleTvConfig[];
  /** Their live state, for power. */
  appleTvStates: () => AppleTvState[];
  /** Ask the bridge to do something to an Apple TV. Null on success. */
  appleTvCommand: (device: string, op: AppleTvCommand) => Promise<string | null>;
  openApp: (device: string, bundleId: string) => Promise<string | null>;
  /** Told whenever what the players are doing changes. */
  onLive?: (live: PlexLive) => void;
  /** Whether any panel is connected. Players are only followed while one is. */
  watching?: () => boolean;
  /** Overridable for tests: where plex.tv lives. */
  plexTv?: string;
  /** Overridable for tests: the Companion port players listen on. */
  playerPort?: number;
  /** Overridable for tests: how long to wait for an Apple TV. */
  readyMs?: number;
  /** Overridable for tests: how long between looks for a subtitle the server is fetching. */
  subtitlePaceMs?: number;
}

/** What a play is told beyond "this, there". */
interface PlayOptions {
  resume: boolean;
  of?: PlexKind;
  audio?: string;
  subtitles?: string;
  version?: number;
  /** Start exactly here, in milliseconds — for carrying on from another room. */
  offsetMs?: number;
}

export class PlexClient {
  readonly #server: PlexServer;
  readonly #deps: PlexDeps;
  readonly #library: PlexLibrary;
  readonly #players: PlexPlayers;
  readonly #companion: Companion;
  readonly #live: PlexLiveWatcher;
  readonly #subtitles: PlexSubtitles;
  readonly #paceMs: number;

  constructor(env: PlexEnv, deps: PlexDeps) {
    this.#deps = deps;
    this.#server = new PlexServer(env, deps.art);
    this.#library = new PlexLibrary(this.#server);
    this.#players = new PlexPlayers(this.#server, deps);
    this.#companion = new Companion(this.#server);
    this.#live = new PlexLiveWatcher(this.#server, this.#players, this.#companion, {
      appleTvs: deps.appleTvs,
      appleTvStates: deps.appleTvStates,
      appleTvCommand: deps.appleTvCommand,
      ...(deps.onLive ? { onChange: deps.onLive } : {}),
      ...(deps.watching ? { watching: deps.watching } : {}),
    });
    this.#paceMs = deps.subtitlePaceMs ?? 1_000;
    this.#subtitles = new PlexSubtitles(this.#server, this.#paceMs);
  }

  get enabled(): boolean {
    return this.#server.env.enabled;
  }

  /** What every player is doing, as last read. */
  get live(): PlexLive {
    return this.#live.snapshot;
  }

  /** Begin following the players. Nothing is asked until a panel is connected. */
  start(): void {
    if (this.enabled) this.#live.start();
  }

  stop(): void {
    this.#live.stop();
  }

  /** A panel connected, or something else happened that makes now a good time to look. */
  poke(): void {
    if (this.enabled) this.#live.poke();
  }

  /** The Apple TV bridge reported: Plex may have just been opened or closed. */
  appleTvsChanged(states: AppleTvState[]): void {
    if (this.enabled) this.#live.noticed(states);
  }

  /** Look at every player now and say what was found. */
  refresh(): Promise<PlexLive> {
    return this.#live.refresh();
  }

  /** Answer a panel request, or throw with a sentence meant for the panel. */
  async handle(req: PlexRequest): Promise<PlexResult> {
    if (!this.enabled) throw new Error('Plex is not configured. Set PLEX_URL and PLEX_TOKEN.');
    switch (req?.kind) {
      case 'home':
        // No `libraries` at all is a page from before panels chose theirs.
        return this.#library.home(shownOf(req.libraries), req.libraries === undefined);
      case 'libraries':
        return this.#library.libraries();
      case 'open': {
        const id = idOf(req.id);
        // `library: true` is how a panel still running the page from before
        // this was reworked asks for a library.
        const legacy = (req as { library?: unknown }).library === true;
        const of: PlexKind = legacy ? 'library' : KINDS.includes(req.of) ? req.of : 'folder';
        const offset = Number.isInteger(req.offset) && (req.offset ?? 0) > 0 ? (req.offset as number) : 0;
        return this.#library.open(id, of, offset, req.view === 'collections' ? 'collections' : undefined, filterOf(req.filter));
      }
      case 'genres':
        return this.#library.genres(idOf(req.id));
      case 'letters':
        return this.#library.letters(idOf(req.id), filterOf(req.filter));
      case 'search':
        if (typeof req.query !== 'string') throw new Error('Nothing to search for');
        return this.#library.search(req.query, shownOf(req.libraries));
      case 'details':
        return { kind: 'details', details: await this.#library.details(idOf(req.id)) };
      case 'targets':
        return { kind: 'targets', targets: await this.targets() };
      case 'play': {
        const id = idOf(req.id);
        if (typeof req.target !== 'string') throw new Error('Choose where to play it');
        await this.play(id, req.target, {
          resume: req.resume !== false,
          ...(req.of && KINDS.includes(req.of) ? { of: req.of } : {}),
          ...(typeof req.audio === 'string' && STREAM_ID_RE.test(req.audio) ? { audio: req.audio } : {}),
          ...(typeof req.subtitles === 'string' && STREAM_ID_RE.test(req.subtitles) ? { subtitles: req.subtitles } : {}),
          ...(Number.isInteger(req.version) && (req.version as number) >= 0 ? { version: req.version as number } : {}),
        });
        return { kind: 'played', target: req.target };
      }
      case 'control': {
        if (typeof req.target !== 'string') throw new Error('Choose a player');
        if (!OPS.includes(req.op)) throw new Error('Unknown Plex command');
        await this.control(req.target, req.op, req.value);
        return { kind: 'ok' };
      }
      case 'move': {
        if (typeof req.from !== 'string' || typeof req.to !== 'string') throw new Error('Choose where to move it');
        await this.move(req.from, req.to);
        return { kind: 'played', target: req.to };
      }
      case 'show': {
        if (typeof req.target !== 'string') throw new Error('Choose a player');
        await this.#live.show(idOf(req.id), req.target);
        return { kind: 'ok' };
      }
      case 'mark':
        await this.#library.mark(idOf(req.id), req.watched === true);
        return { kind: 'ok' };
      case 'sleep': {
        if (typeof req.target !== 'string') throw new Error('Choose a player');
        const after = req.after;
        const minutes = typeof after === 'number' && Number.isInteger(after) && after >= 1 && after <= PLEX_SLEEP_MAX_MINUTES;
        if (after !== null && after !== 'end' && !minutes) throw new Error('Not a length of time');
        this.#live.sleep(req.target, after);
        return { kind: 'ok' };
      }
      case 'subtitles': {
        const item = this.#subtitled(req.target);
        const asked = typeof req.language === 'string' ? req.language.toLowerCase() : '';
        const found = await this.#subtitles.search(item, LANGUAGE_RE.test(asked) ? asked : 'en');
        return { kind: 'subtitles', found };
      }
      case 'subtitle': {
        if (typeof req.key !== 'string' || !FOUND_KEY_RE.test(req.key)) throw new Error('Search for subtitles again');
        return this.#fetchSubtitle(req.target, req.key);
      }
      case 'check':
        return this.check();
      default:
        throw new Error('Unknown Plex request');
    }
  }

  /* ── For Seerr ───────────────────────────────────────────────────────── */

  /**
   * Which of some titles are on the server: what marks a Seerr result as
   * "In Plex". `libraries` is as a panel sent it. See `PlexLibrary.locate`.
   */
  locate(wanted: readonly PlexWanted[], query: string | null, libraries: unknown): Promise<Map<string, PlexLocated>> {
    if (!this.enabled) return Promise.resolve(new Map());
    return this.#library.locate(wanted, query, shownOf(libraries));
  }

  /** How many episodes of each season of a show are on the server. */
  seasons(show: string): Promise<Map<number, number>> {
    if (!this.enabled) return Promise.resolve(new Map());
    return this.#library.seasons(show);
  }

  /* ── Players ─────────────────────────────────────────────────────────── */

  /**
   * Everywhere something could be sent.
   *
   * Every configured Apple TV is listed whether or not Plex is open on it —
   * opening it is part of playing there. Other Plex players are listed when
   * they are running and reachable on the LAN.
   */
  async targets(): Promise<PlexTarget[]> {
    const appleTvs = this.#deps.appleTvs();
    const out: PlexTarget[] = appleTvs.map((tv) => ({
      id: `atv:${tv.id}`,
      name: tv.name,
      product: 'Apple TV',
      appleTv: tv.id,
    }));
    const hosts = new Set(appleTvs.map((tv) => tv.host));
    for (const player of await this.#players.list()) {
      if (hosts.has(player.host)) continue;
      out.push({ id: `plex:${player.id}`, name: player.name, product: player.product, appleTv: null });
    }
    return out;
  }

  async play(id: string, target: string, options: PlayOptions | boolean): Promise<void> {
    const opts: PlayOptions = typeof options === 'boolean' ? { resume: options } : options;
    const playlist = opts.of === 'playlist';
    // One transient token for the whole conversation with the player: the
    // probe that finds it, and the command that tells it what to play. A
    // fresh one, because it is also what the player fetches the film with.
    const transient = this.#server.delegationToken(true);
    const [meta, player, playerToken] = await Promise.all([
      playlist ? this.#playlist(id) : this.#server.metadata(id),
      transient.then((token) => this.#players.resolve(target, token)),
      transient,
    ]);
    const kind = kindOf(meta.type);
    if (!PLAYABLE.has(kind)) throw new Error(`${meta.title ?? 'That'} cannot be played directly`);
    await this.#server.identity();
    const type = AUDIO.has(kind) ? 'music' : 'video';
    const version = await this.#choose(meta, opts);

    const queue = await this.#server.queue(playlist ? { playlist: id } : { id }, kind === 'episode', type === 'music');
    const selected = queue.Metadata?.find((item) => item.playQueueItemID === queue.playQueueSelectedItemID)
      ?? queue.Metadata?.[0];
    if (typeof queue.playQueueID !== 'number' || !selected?.ratingKey) {
      throw new Error('Plex did not create a play queue for that');
    }

    const single = kind !== 'season' && kind !== 'album' && kind !== 'playlist';
    const offset = opts.offsetMs !== undefined ? Math.max(0, Math.round(opts.offsetMs))
      : opts.resume && single && typeof meta.viewOffset === 'number' ? meta.viewOffset : 0;
    const params: Record<string, string> = {
      key: `/library/metadata/${selected.ratingKey}`,
      offset: String(offset),
      machineIdentifier: this.#server.machineId,
      ...this.#server.where(),
      // What the player fetches the media with. Transient, or absent — see
      // "Tokens" in server.ts.
      ...(playerToken ? { token: playerToken } : {}),
      type,
      containerKey: `/playQueues/${queue.playQueueID}?window=100&own=1`,
      providerIdentifier: 'com.plexapp.plugins.library',
      ...(version !== null ? { mediaIndex: String(version) } : {}),
    };
    await this.#companion.command(
      player,
      '/player/playback/playMedia',
      params,
      playerToken,
      target.startsWith('atv:') ? this.#players.readyMs / 2 : 0,
    );
    log.info(`Playing "${meta.title ?? id}" on ${player.name}`);
    this.#live.poke(STARTED_MS);
  }

  async #playlist(id: string): Promise<PlexMetadata> {
    const body = await this.#server.get(`/playlists/${id}`);
    const meta = body.Metadata?.[0];
    if (!meta) throw new Error('That playlist is no longer in Plex');
    return meta;
  }

  /**
   * Apply what was chosen on the title's page before it plays: which file,
   * which audio, which subtitles.
   *
   * Audio and subtitles are set on the server, as Plex's own apps do when
   * you pick them before pressing play — the player then starts with them.
   * Every id is checked against what Plex lists for this very file first;
   * nothing a panel sent goes upstream on its say-so. Returns the version to
   * name to the player, or null for Plex's own choice.
   */
  async #choose(meta: PlexMetadata, opts: PlayOptions): Promise<number | null> {
    const media = meta.Media ?? [];
    const version = opts.version !== undefined && opts.version < media.length && media.length > 1 ? opts.version : null;
    const part = media[version ?? 0]?.Part?.[0];
    const query: Record<string, string> = {};
    if (opts.audio !== undefined && hasStream(meta, 2, opts.audio)) query['audioStreamID'] = opts.audio;
    if (opts.subtitles !== undefined && hasStream(meta, 3, opts.subtitles)) query['subtitleStreamID'] = opts.subtitles;
    if (typeof part?.id === 'number' && Object.keys(query).length > 0) {
      await this.#server.send('PUT', `/library/parts/${part.id}`, { ...query, allParts: '1' });
    }
    return version;
  }

  async control(target: string, op: PlexControlOp, value?: number | string): Promise<void> {
    if (op === 'up_next') {
      // Played as itself rather than as "whatever the player has next", so
      // that what starts is the episode the button named.
      const next = this.#live.playingAt(target)?.next;
      if (!next) throw new Error('There is no next episode');
      return this.play(next.id, target, { resume: false });
    }
    return this.#live.control(target, op, value);
  }

  /**
   * Carry on watching somewhere else.
   *
   * Started there first, at the place it has reached here, and only then
   * stopped here — so a room that will not start leaves the film playing
   * where it was rather than nowhere.
   */
  async move(from: string, to: string): Promise<void> {
    if (from === to) throw new Error('It is already playing there');
    const playing = this.#live.playingAt(from);
    if (!playing) throw new Error(`Nothing is playing on ${this.#live.nameOf(from)}`);
    const at = positionAt(playing, Date.now());
    await this.play(playing.item.id, to, { resume: true, offsetMs: Math.round(at * 1000) });
    try {
      await this.#live.control(from, 'stop');
    } catch (error) {
      throw new Error(`It is playing in the other room now, but ${this.#live.nameOf(from)} did not stop (${messageOf(error)}).`);
    }
  }

  /* ── Subtitles a file does not have ──────────────────────────────────── */

  /** What a player is playing, as a title subtitles can be fetched for. */
  #subtitled(target: unknown): string {
    if (typeof target !== 'string') throw new Error('Choose a player');
    const playing = this.#live.playingAt(target);
    if (!playing) throw new Error(`Nothing is playing on ${this.#live.nameOf(target)}`);
    if (!SUBTITLED.has(playing.item.kind)) throw new Error('There are no subtitles to find for that');
    return playing.item.id;
  }

  /**
   * Fetch a found subtitle for what a player is playing, and put it on.
   *
   * The fetching is the server's (subtitles.ts). Putting it on is asked of
   * the player like any other subtitle — but this one did not exist when the
   * player loaded the film, and a player may only know the tracks it loaded.
   * So it is watched for a moment: one that says it is still showing
   * something else is started again where it was, which makes it load the
   * film afresh with the new subtitle already chosen. One that does not say
   * is left alone, having been asked.
   */
  async #fetchSubtitle(target: unknown, key: string): Promise<PlexResult> {
    const item = this.#subtitled(target);
    const room = target as string;
    const added = await this.#subtitles.fetch(item, key);
    await this.#live.reread(room);
    if (this.#live.playingAt(room)?.item.id !== item) {
      // It ended or moved on while the server was fetching. It is the file's now all the same.
      return { kind: 'subtitle', label: added.label, restarted: false };
    }
    try {
      await this.#live.control(room, 'subtitles', added.id);
      const restarted = !(await this.#took(room, item, added.id)) && (await this.#again(room, item, added.id));
      return { kind: 'subtitle', label: added.label, restarted };
    } catch (error) {
      throw new Error(
        `Plex has the subtitle now, but ${this.#live.nameOf(room)} did not switch to it (${messageOf(error)}). ` +
          'It will be on the next time this is played.',
      );
    }
  }

  /** Whether the player came to show a subtitle it was just asked for — or does not say. */
  async #took(target: string, item: string, id: string): Promise<boolean> {
    for (let look = 0; look < 2; look++) {
      await sleep(this.#paceMs * 3);
      const playing = await this.#live.reread(target);
      // Stopped, or on to something else: there is nothing left to put it on.
      if (playing?.item.id !== item) return true;
      const on = this.#live.subtitlesOn(target);
      if (on === undefined || on === id) return true;
    }
    return false;
  }

  /** Start what a player is playing again, where it is, with a subtitle chosen. */
  async #again(target: string, item: string, subtitles: string): Promise<boolean> {
    const playing = this.#live.playingAt(target);
    if (playing?.item.id !== item) return false;
    const at = positionAt(playing, Date.now());
    await this.play(item, target, { resume: true, offsetMs: Math.round(at * 1000), subtitles });
    return true;
  }

  /* ── The players check ───────────────────────────────────────────────── */

  /**
   * Ask everything that has to answer for an Apple TV to be a Plex player,
   * and say what each one said.
   *
   * For Settings: the difference between "Plex is not open", "Plex is open
   * but not offering remote control" and "the server cannot reach the Apple
   * TV" is invisible from a Play button that did not work, and each has a
   * different fix.
   */
  async check(): Promise<PlexResult> {
    const server: PlexCheckRow[] = [];
    try {
      await this.#server.identity();
      server.push({
        label: 'Plex Media Server',
        ok: true,
        detail: `${this.#server.name}${this.#server.version ? ` · ${this.#server.version}` : ''}`,
      });
    } catch (error) {
      server.push({ label: 'Plex Media Server', ok: false, detail: messageOf(error) });
      return { kind: 'check', server, players: [] };
    }
    const token = await this.#server.delegationToken(true);
    server.push({
      label: 'Short-lived tokens',
      ok: token !== null,
      detail: token !== null ? 'The server issues them; players are never sent PLEX_TOKEN'
        : 'The server would not issue one, so players are sent no token at all',
    });
    const [heard, listed, sessions] = await Promise.all([
      this.#players.fromServer(),
      this.#players.fromPlexTv(),
      this.#server.get('/status/sessions').then((body) => body.Metadata ?? [], () => [] as PlexMetadata[]),
    ]);
    server.push({
      label: 'Players the server has heard advertising',
      ok: heard.problem ? false : null,
      detail: heard.problem ?? (heard.players.map((p) => p.name).join(', ') || 'None'),
    });
    server.push({
      label: 'Players plex.tv lists on this network',
      ok: listed.problem ? false : null,
      detail: listed.problem ?? (listed.players.map((p) => p.name).join(', ') || 'None'),
    });

    const states = new Map(this.#deps.appleTvStates().map((state) => [state.id, state]));
    const players = await Promise.all(this.#deps.appleTvs().map(async (tv): Promise<PlexCheck> => {
      const rows: PlexCheckRow[] = [];
      const state = states.get(tv.id);
      rows.push({
        label: 'Apple TV',
        ok: state?.reachable ?? false,
        detail: !state?.reachable ? (state?.error ?? 'Not connected')
          : state.power === 'off' ? 'Asleep'
          : state.app ? `On, showing ${state.app}` : 'On',
      });

      const asked = await this.#players.ask(tv.host, tv.name, token);
      const inFront = /plex/i.test(state?.app ?? '');
      rows.push({
        label: `Plex remote control at ${tv.host}`,
        ok: asked.player !== null,
        detail: asked.player ? asked.detail
          : inFront ? `${asked.detail} — Plex is in front, so check "Advertise as player" in its settings`
          : `${asked.detail} — open Plex on it and check again`,
      });

      const known = asked.player
        ?? [...listed.players, ...heard.players].find((p) => p.host === tv.host)
        ?? null;
      const inServer = heard.players.some((p) => p.host === tv.host || p.id === known?.id);
      const inPlexTv = listed.players.some((p) => p.host === tv.host || p.id === known?.id);
      rows.push({
        label: 'Known to the server and to plex.tv',
        ok: null,
        detail: `Server: ${inServer ? 'yes' : 'no'} · plex.tv: ${inPlexTv ? 'yes' : 'no'}`,
      });

      if (known) {
        const said = await this.#companion.ask(known, token);
        const video = videoOf(said.timelines);
        rows.push({
          label: 'Says what it is playing',
          ok: said.timelines !== null,
          detail: said.timelines === null ? said.detail
            : `${video ? `${video.state}, ${Math.round((video.time ?? 0) / 1000)} s in` : 'Nothing playing'}`
              + `${said.via === 'server' ? ` · through the server (${said.detail})` : ''}`
              + `${video?.controllable ? ` · takes ${[...video.controllable].join(', ')}` : ''}`,
        });
      }

      const session = sessions.find((s) =>
        (known && s.Player?.machineIdentifier === known.id) || s.Player?.address === tv.host);
      rows.push({
        label: 'Session on the server',
        ok: null,
        detail: session
          ? `${session.grandparentTitle ? `${session.grandparentTitle} – ` : ''}${session.title ?? 'Something'} (${session.Player?.state ?? 'unknown'})`
            + `${session.Player?.product ? ` · ${session.Player.product}${session.Player.version ? ` ${session.Player.version}` : ''}` : ''}`
          : 'None — nothing is playing from this server there',
      });
      return { id: tv.id, name: tv.name, rows };
    }));
    return { kind: 'check', server, players };
  }
}

function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID_RE.test(raw)) throw new Error('Not a Plex item');
  return raw;
}

/**
 * The libraries a panel says it has: a list of Plex's ids for them, or null
 * for every library. Anything that is not a list is every library, and
 * anything in a list that is not an id is not a library.
 */
function shownOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const ids: string[] = [];
  for (const entry of raw.slice(0, PLEX_LIBRARIES_MAX)) {
    if (typeof entry === 'string' && ID_RE.test(entry) && !ids.includes(entry)) ids.push(entry);
  }
  return ids;
}

function filterOf(raw: unknown): PlexFilter {
  if (!raw || typeof raw !== 'object') return {};
  const given = raw as Record<string, unknown>;
  const out: PlexFilter = {};
  if (given['unwatched'] === true) out.unwatched = true;
  if (typeof given['sort'] === 'string' && SORTS.includes(given['sort'] as PlexSort)) out.sort = given['sort'] as PlexSort;
  if (typeof given['genre'] === 'string' && ID_RE.test(given['genre'])) out.genre = given['genre'];
  return out;
}
