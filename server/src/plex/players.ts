import { logger } from '~/lib/log.ts';
import { fetchText, jsonOf } from '~/lib/fetch.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import type { AppleTvState } from '@shared/protocol.ts';
import { MACHINE_RE, TIMEOUT_MS, hostPart, messageOf, plexInit, sleep } from '~/plex/server.ts';
import type { PlexServer } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Finding Plex players.
 *
 * Players are found three ways, because each one misses cases:
 *  - asking the player port on an Apple TV's own address directly
 *  - the server's `/clients` list, which is what the server heard over GDM
 *    from players that are advertising
 *  - plex.tv's resource list, which is how current Plex apps announce
 *    themselves, and the only one that sees a player on another VLAN
 *
 * The catch on an Apple TV is that tvOS apps do not run in the background, so
 * the Plex app is only a player while it is open. Sending to an Apple TV
 * therefore opens Plex on it first (over the existing pyatv bridge) and waits
 * for the app to show up as a player before sending the command.
 */

export const PROBE_TIMEOUT_MS = 2_500;
/** How long an Apple TV gets to open Plex and announce itself as a player. */
const APPLE_TV_READY_MS = 25_000;
const POLL_MS = 1_500;
/** The Plex Companion port every Plex player listens on. */
export const PLAYER_PORT = 32500;
const PLEX_TV = 'https://plex.tv';
const PLEX_BUNDLE = 'com.plexapp.plex';
/** How long the lists are reused by something asking every few seconds. */
const LIST_REUSE_MS = 30_000;

/** A player as found: who it says it is, and where to speak to it. */
export interface Player {
  id: string;
  name: string;
  product: string;
  host: string;
  port: number;
  scheme: 'http' | 'https';
}

export interface PlayersDeps {
  /** The configured Apple TVs, current as of now. */
  appleTvs: () => AppleTvConfig[];
  /** Their live state, for power. */
  appleTvStates: () => AppleTvState[];
  /** Ask the bridge to do something to an Apple TV. Null on success. */
  appleTvCommand: (device: string, op: 'power_on') => Promise<string | null>;
  openApp: (device: string, bundleId: string) => Promise<string | null>;
  /** Overridable for tests: where plex.tv lives. */
  plexTv?: string;
  /** Overridable for tests: the Companion port players listen on. */
  playerPort?: number;
  /** Overridable for tests: how long to wait for an Apple TV. */
  readyMs?: number;
}

interface PlexTvResource {
  name?: string;
  product?: string;
  clientIdentifier?: string;
  provides?: string;
  presence?: boolean;
  connections?: { protocol?: string; address?: string; port?: number; local?: boolean }[];
}

/** What one way of looking found, and why it found nothing when it did not. */
export interface Lookup {
  players: Player[];
  problem: string | null;
}

export class PlexPlayers {
  readonly #server: PlexServer;
  readonly #deps: PlayersDeps;
  #listed: { players: Player[]; at: number } | null = null;

  constructor(server: PlexServer, deps: PlayersDeps) {
    this.#server = server;
    this.#deps = deps;
  }

  get port(): number {
    return this.#deps.playerPort ?? PLAYER_PORT;
  }

  get readyMs(): number {
    return this.#deps.readyMs ?? APPLE_TV_READY_MS;
  }

  /**
   * Every running player the server or plex.tv knows about, one entry each.
   *
   * When both name the same machine identifier, plex.tv's entry wins. The
   * server's list is what it heard over GDM, which is unauthenticated: any
   * host on the LAN can announce itself under a real player's identifier,
   * and taking the first one heard would send that player's commands to it.
   * plex.tv only lists players signed in to the account. The server's entry
   * still decides the order, so the list does not reshuffle.
   */
  async list(): Promise<Player[]> {
    const [clients, resources] = await Promise.all([this.fromServer(), this.fromPlexTv()]);
    const byId = new Map<string, Player>();
    for (const found of [clients, resources]) {
      if (found.problem) log.debug(`Plex player lookup failed: ${found.problem}`);
      const trusted = found === resources;
      for (const player of found.players) if (trusted || !byId.has(player.id)) byId.set(player.id, player);
    }
    byId.delete(this.#server.clientId);
    const players = [...byId.values()];
    this.#listed = { players, at: Date.now() };
    return players;
  }

  /** What `list()` last found, however long ago. Nothing is asked. */
  get cached(): Player[] {
    return this.#listed?.players ?? [];
  }

  /** `list()`, at most as old as `LIST_REUSE_MS` — for whatever asks every few seconds. */
  async recent(): Promise<Player[]> {
    const held = this.#listed;
    if (held && Date.now() - held.at < LIST_REUSE_MS) return held.players;
    return this.list();
  }

  async fromServer(): Promise<Lookup> {
    try {
      const body = await this.#server.get('/clients');
      const players: Player[] = [];
      for (const item of body.Server ?? []) {
        const id = item.machineIdentifier;
        const host = item.address ?? item.host;
        const port = Number(item.port) || PLAYER_PORT;
        if (!id || !MACHINE_RE.test(id) || !host) continue;
        players.push({
          id, name: item.name ?? 'Plex player', product: item.product ?? 'Plex',
          host, port, scheme: item.protocol === 'https' ? 'https' : 'http',
        });
      }
      return { players, problem: null };
    } catch (error) {
      return { players: [], problem: messageOf(error) };
    }
  }

  async fromPlexTv(): Promise<Lookup> {
    try {
      const url = new URL('/api/v2/resources', this.#deps.plexTv ?? PLEX_TV);
      url.searchParams.set('includeHttps', '1');
      const res = await fetchText(
        url.href,
        plexInit({ headers: this.#server.headers(this.#server.env.token) }),
        TIMEOUT_MS,
      );
      if (!res.ok) return { players: [], problem: `plex.tv answered HTTP ${res.status}` };
      const list = jsonOf<PlexTvResource[]>(res);
      const players: Player[] = [];
      for (const item of Array.isArray(list) ? list : []) {
        const provides = (item.provides ?? '').split(',');
        if (!provides.includes('player') || item.presence === false) continue;
        const id = item.clientIdentifier;
        const local = (item.connections ?? []).find((c) => c.local && c.address);
        if (!id || !MACHINE_RE.test(id) || !local?.address) continue;
        players.push({
          id, name: item.name ?? 'Plex player', product: item.product ?? 'Plex',
          host: local.address, port: local.port || PLAYER_PORT,
          scheme: local.protocol === 'https' ? 'https' : 'http',
        });
      }
      return { players, problem: null };
    } catch (error) {
      return { players: [], problem: messageOf(error) };
    }
  }

  /** Ask the Companion port at an address who is there. A player: transient token only. */
  async probe(host: string, name: string, token: string | null): Promise<Player | null> {
    return (await this.ask(host, name, token)).player;
  }

  /** `probe`, saying why when nobody answered — for the players check. */
  async ask(host: string, name: string, token: string | null): Promise<{ player: Player | null; detail: string }> {
    const port = this.port;
    try {
      const res = await fetchText(
        `http://${hostPart(host)}:${port}/resources`,
        plexInit({ headers: this.#server.headers(token) }),
        PROBE_TIMEOUT_MS,
      );
      if (!res.ok) return { player: null, detail: `HTTP ${res.status} from port ${port}` };
      const text = res.text;
      const attr = (key: string): string | undefined =>
        new RegExp(`${key}="([^"]+)"`).exec(text)?.[1] ?? new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(text)?.[1];
      const id = attr('machineIdentifier');
      if (!id || !MACHINE_RE.test(id)) return { player: null, detail: `port ${port} answered, but not as a Plex player` };
      const product = attr('product') ?? 'Plex';
      const version = attr('platformVersion') ?? attr('version');
      return {
        player: { id, name, product, host, port, scheme: 'http' },
        detail: `${product}${version ? ` ${version}` : ''}`,
      };
    } catch (error) {
      return { player: null, detail: reasonOf(error, port) };
    }
  }

  async resolve(target: string, token: string | null): Promise<Player> {
    if (target.startsWith('atv:')) {
      const id = target.slice(4);
      const tv = this.#deps.appleTvs().find((item) => item.id === id);
      if (!tv) throw new Error('That Apple TV is not configured');
      return this.#readyAppleTv(tv, token);
    }
    if (target.startsWith('plex:')) {
      const id = target.slice(5);
      if (!MACHINE_RE.test(id)) throw new Error('Not a Plex player');
      const player = (await this.list()).find((item) => item.id === id);
      if (!player) throw new Error('That Plex player is no longer available. Open Plex on it and try again.');
      return player;
    }
    throw new Error('Choose where to play it');
  }

  /**
   * Wake the Apple TV, bring Plex to the front, and wait for it to be a player.
   *
   * Opening Plex is attempted even if it seems to be open already: it is
   * harmless when it is, and on tvOS "open" is the only state in which the app
   * listens at all.
   */
  async #readyAppleTv(tv: AppleTvConfig, token: string | null): Promise<Player> {
    const state = this.#deps.appleTvStates().find((item) => item.id === tv.id);
    if (state?.power === 'off') {
      const problem = await this.#deps.appleTvCommand(tv.id, 'power_on');
      if (problem) log.debug(`Waking ${tv.name} before Plex: ${problem}`);
    }
    const opened = await this.#deps.openApp(tv.id, PLEX_BUNDLE);
    if (opened) log.warn(`Could not open Plex on ${tv.name}: ${opened}`);

    const deadline = Date.now() + this.readyMs;
    let round = 0;
    for (;;) {
      // The direct probe is cheap and exact; the lists are slower and are
      // only worth asking every other round.
      const direct = await this.probe(tv.host, tv.name, token);
      if (direct) return direct;
      if (round % 2 === 0) {
        const found = (await this.list()).find((player) => player.host === tv.host);
        if (found) return { ...found, name: tv.name };
      }
      round += 1;
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }
    throw new Error(
      opened
        ? `Could not open Plex on ${tv.name} (${opened}), and it is not showing up as a Plex player.`
        : `Plex opened on ${tv.name}, but it did not show up as a Plex player. In Plex on the Apple TV, ` +
          'check that the setting allowing other Plex apps to control it is on, and that it is signed ' +
          'in to the same Plex account as the server.',
    );
  }
}

/**
 * Why a connection failed, in the words that tell the two cases apart: a
 * port nothing is listening on (Plex is not open, or is not offering remote
 * control) and an address that does not answer at all (asleep, or wrong).
 */
export function reasonOf(error: unknown, port: number): string {
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined) : undefined;
  switch (cause?.code) {
    case 'ECONNREFUSED':
      return `nothing is listening on port ${port}`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'the address cannot be reached from the server';
    case 'ECONNRESET':
      return `port ${port} closed the connection`;
    default:
      return messageOf(error) === 'timed out' ? `no answer on port ${port}` : messageOf(error);
  }
}
