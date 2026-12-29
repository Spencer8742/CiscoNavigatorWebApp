import { logger } from '~/lib/log.ts';
import { discoverHost } from '~/sonos/discovery.ts';
import { soapCall, type SoapArgs, type SonosService } from '~/sonos/soap.ts';
import {
  EMPTY_HOUSEHOLD,
  groupAgrees,
  parseZoneGroupState,
  withExpectedGroups,
  type ExpectedGroup,
  type Household,
} from '~/sonos/topology.ts';
import { textOf } from '~/sonos/xml.ts';
import type { Env } from '~/env.ts';
import type { LinkState } from '@shared/protocol.ts';
import type { XmlNode } from '~/sonos/xml.ts';

const log = logger('sonos');

/**
 * Reachability, and the household it describes.
 *
 * The deliberate difference from `mass/client.ts` and `ha/client.ts`: there is
 * **no connection to manage**. Sonos control is stateless HTTP POSTs to port
 * 1400, so "connected" here means *we asked a speaker something recently and
 * it answered* — not that a socket is open. The only long-lived state in this
 * integration arrives in phase 2, when GENA event subscriptions do need
 * renewing and tearing down.
 *
 * What this class therefore owns is narrow and worth stating:
 *
 *  - **which address to talk to**, including failover when the seed speaker is
 *    unplugged. Every household member's IP comes back in the topology, so
 *    losing one is not losing the system.
 *  - **the household itself**, because "can we reach Sonos" and "what is the
 *    household" are the same fact learned from the same call. Splitting them
 *    would mean asking twice.
 *  - **a specific reason when it is down**, for the Settings screen. An
 *    unreachable speaker and a household that has never been found need
 *    different things done about them and read identically as "disconnected".
 */

export interface SonosClientEvents {
  onStateChange(state: LinkState): void;
  /**
   * A regroup we asked for was given up on: the household never agreed, so
   * what `household` answers has gone back to what the speakers say.
   */
  onExpectationLapsed?(): void;
}

/** How long a discovery sweep may take before we give up and report it. */
const DISCOVERY_TIMEOUT_MS = 3000;

/**
 * How long a regroup we asked for is believed before the household confirms.
 *
 * A join normally shows up in the topology within three seconds. Past this the
 * speaker is taken not to have done it, and the screen goes back to the truth
 * rather than keep drawing a group that does not exist.
 */
const EXPECT_GROUP_MS = 8000;

export class SonosClient {
  readonly #env: Env['sonos'];
  readonly #events: SonosClientEvents;

  #state: LinkState = 'disconnected';
  #closed = false;
  #lastError: string | null = null;

  /** The household as the speakers last described it. */
  #household: Household = EMPTY_HOUSEHOLD;
  /** Regroups asked for and not yet announced, by zone. See `expectGroups`. */
  readonly #expected = new Map<string, ExpectedGroup>();
  /** `#household` with `#expected` applied. What everything else reads. */
  #view: Household = EMPTY_HOUSEHOLD;
  #expectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Addresses worth trying, best first. Seeded from env, grown by topology. */
  #candidates: string[] = [];

  /** In-flight refresh, so two callers cannot probe the household at once. */
  #refreshing: Promise<boolean> | null = null;

  constructor(env: Env['sonos'], events: SonosClientEvents) {
    this.#env = env;
    this.#events = events;
    if (env.host) this.#candidates = [env.host];
  }

  get state(): LinkState {
    return this.#state;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  get enabled(): boolean {
    return this.#env.enabled;
  }

  /**
   * The household, with any regroup we have just asked for already made.
   *
   * Everything reads this one view: the store draws it, the commands route
   * transport by it and the subscriptions follow it. See `expectGroups`.
   */
  get household(): Household {
    return this.#view;
  }

  /**
   * Whether what this zone says about its own transport can be believed.
   *
   * Not while it is changing groups at our request, and not until the
   * speakers themselves say it leads one. In the second or so between a
   * regroup being accepted and being announced, a speaker the view already
   * shows leading is still a follower in fact, and a follower describes its
   * own transport as stopped with nothing loaded. Believing that blanks a
   * room that is audibly playing.
   */
  leads(uuid: string): boolean {
    if (this.#expected.has(uuid)) return false;
    const zone = this.#household.zones.get(uuid);
    return !zone || zone.coordinator === uuid;
  }

  /** True while a regroup we asked for has not yet been announced. */
  get awaitingGroups(): boolean {
    return this.#expected.size > 0;
  }

  /**
   * Believe these regroups until the household announces them.
   *
   * `with` is a zone to end up grouped with, or null to end up alone. Call it
   * BEFORE telling the speakers, so nothing sent to a panel in between can
   * draw the old groups; `forgetGroups` takes it back if a speaker refuses.
   */
  expectGroups(changes: ReadonlyMap<string, string | null>): void {
    const until = Date.now() + EXPECT_GROUP_MS;
    for (const [uuid, other] of changes) {
      // Re-inserted so the newest instruction about a zone is applied last.
      this.#expected.delete(uuid);
      this.#expected.set(uuid, { with: other, until });
    }
    this.#review();
  }

  /** A speaker refused: stop believing what was asked of these zones. */
  forgetGroups(uuids: Iterable<string>): void {
    for (const uuid of uuids) this.#expected.delete(uuid);
    this.#review();
  }

  /**
   * Drop what the household now agrees with or has outlived its welcome, and
   * rebuild the view. Returns whether anything lapsed unconfirmed.
   */
  #review(): boolean {
    const now = Date.now();
    let lapsed = false;
    for (const [uuid, want] of [...this.#expected]) {
      if (groupAgrees(this.#household, uuid, want)) this.#expected.delete(uuid);
      else if (want.until <= now) {
        this.#expected.delete(uuid);
        lapsed = true;
      }
    }
    this.#view = withExpectedGroups(this.#household, this.#expected);

    clearTimeout(this.#expectTimer);
    this.#expectTimer = undefined;
    if (this.#expected.size > 0 && !this.#closed) {
      let soonest = Infinity;
      for (const want of this.#expected.values()) soonest = Math.min(soonest, want.until);
      this.#expectTimer = setTimeout(() => {
        this.#expectTimer = undefined;
        if (this.#review()) this.#events.onExpectationLapsed?.();
      }, Math.max(0, soonest - now) + 5);
      this.#expectTimer.unref();
    }
    return lapsed;
  }

  /**
   * There is deliberately no timer here.
   *
   * Nothing to connect, so nothing to reconnect: `refresh()` is both the
   * liveness check and the way state is read, and the store owns when it runs.
   * One cadence in one place beats a retry loop here racing a poll there —
   * and it is why a household that goes away recovers on the next poll rather
   * than on a backoff curve nobody can see.
   */
  start(): void {
    if (!this.#env.enabled) {
      log.info('SONOS_HOST not set and SONOS_DISCOVERY off — Sonos client not started');
      return;
    }
    this.#closed = false;
  }

  stop(): void {
    this.#closed = true;
    this.#household = EMPTY_HOUSEHOLD;
    this.#expected.clear();
    this.#review();
    this.#setState('disconnected');
  }

  /**
   * Run one SOAP action against a specific speaker.
   *
   * `timeoutMs` is for the few actions a speaker answers only after asking a
   * music service something: see `SERVICE_TIMEOUT_MS` in commands.ts.
   */
  call(
    host: string,
    service: SonosService,
    action: string,
    args?: SoapArgs,
    timeoutMs?: number,
  ): Promise<XmlNode> {
    return soapCall(host, service, action, args, timeoutMs);
  }

  /**
   * Take a `ZoneGroupState` document straight from an event.
   *
   * A topology event already carries the whole household, so asking for it
   * again would be a round trip to learn what we were just told. Returns
   * false when the document is unusable, so a malformed event cannot empty
   * the player list.
   */
  adoptTopology(xml: string): boolean {
    const household = parseZoneGroupState(xml);
    if (household.zones.size === 0) return false;

    const via = this.#candidates[0] ?? household.hosts[0] ?? '';
    this.#adopt(household, via);
    return true;
  }

  /**
   * Re-read the household.
   *
   * Also the liveness check: this is the call whose success defines
   * "connected". Returns whether it worked, so a caller that is about to fetch
   * per-player state can skip doing so against a system it cannot reach.
   */
  refresh(): Promise<boolean> {
    if (!this.#env.enabled || this.#closed) return Promise.resolve(false);
    // Collapse concurrent callers onto one request rather than letting the
    // poll and a backoff retry both hit the speaker.
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  /**
   * Ask the household for its groups again, and nothing else.
   *
   * For the moments after a regroup, when the answer is expected to have
   * changed and no event may be coming to say so. Unlike `refresh()` this is
   * not a liveness check: a speaker that does not answer leaves everything as
   * it was, rather than declaring the household gone over one missed question.
   */
  async rereadTopology(): Promise<boolean> {
    if (!this.#env.enabled || this.#closed || this.#candidates.length === 0) return false;
    return (await this.#readFrom(this.#candidates, new Set())) === null;
  }

  async #refresh(): Promise<boolean> {
    /*
     * 'connecting' is only honest before the first failure. Setting it on
     * every attempt would make a household that is genuinely down flap
     * disconnected → connecting → disconnected once per poll, broadcasting two
     * health frames every five seconds to say nothing has changed.
     */
    if (this.#state === 'disconnected' && this.#lastError === null) this.#setState('connecting');

    // Whether this round starts from addresses we learned, rather than from
    // discovery: only then is there anything left to fall back to below.
    const learned = this.#candidates.length > 0;
    const hosts = await this.#hostsToTry();
    if (hosts.length === 0) {
      this.#fail(
        this.#env.host
          ? `SONOS_HOST is set to "${this.#env.host}" but it could not be reached.`
          : 'No speaker answered discovery on this network. Set SONOS_HOST to the ' +
              'IP address of one Sonos speaker.',
      );
      return false;
    }

    const tried = new Set<string>();
    let lastProblem = await this.#readFrom(hosts, tried);
    if (lastProblem === null) return true;

    /*
     * Every address the household last told us about has failed. That is
     * what it looks like when the speakers come back from a power cut with
     * new DHCP leases: the list is a map of where they USED to be, and
     * walking it again every refresh would never find them. So go back to
     * where we started — SONOS_HOST as written, which may be a name or a
     * reserved address, and then discovery if it is on — before giving up.
     * The list is rebuilt from whichever of them answers.
     */
    const fallback = learned ? await this.#fallbackHosts(tried) : [];
    if (fallback.length > 0) {
      log.debug(`No known Sonos address answered; trying ${fallback.join(', ')}`);
      const problem = await this.#readFrom(fallback, tried);
      if (problem === null) {
        log.info(`No known Sonos address answered; found the household again through ${this.#candidates[0]}`);
        return true;
      }
      lastProblem = problem;
    }

    this.#fail(
      `Could not read the Sonos topology (${lastProblem}). If the address is right, ` +
        'check that UPnP is enabled in the Sonos app under Settings → App Preferences → Privacy.',
    );
    return false;
  }

  /**
   * Ask each host in turn for the topology, and adopt the first good answer.
   *
   * Null when one was adopted; otherwise what went wrong with the last one.
   * Every host asked is added to `tried`.
   */
  async #readFrom(hosts: string[], tried: Set<string>): Promise<string | null> {
    let lastProblem = 'no address to try';
    for (const host of hosts) {
      if (tried.has(host)) continue;
      tried.add(host);
      try {
        const response = await this.call(host, 'ZoneGroupTopology', 'GetZoneGroupState');

        /*
         * The payload is escaped XML inside the SOAP response — `textOf`
         * decodes exactly one level, which is the level that gets it back to a
         * document. Decoding twice would turn a zone called "Ben & Jerry"
         * into malformed XML; decoding once too few leaves entity soup.
         */
        const inner = textOf(response, 'ZoneGroupState');
        if (!inner) {
          lastProblem = `${host} returned an empty topology`;
          continue;
        }

        const household = parseZoneGroupState(inner);
        if (household.zones.size === 0) {
          lastProblem = `${host} reported no visible zones`;
          continue;
        }

        this.#adopt(household, host);
        return null;
      } catch (err) {
        lastProblem = err instanceof Error ? err.message : String(err);
        log.debug(`Topology from ${host} failed: ${lastProblem}`);
      }
    }
    return lastProblem;
  }

  /**
   * Where to look once every known address has failed: SONOS_HOST, then
   * discovery, leaving out anything already tried this round.
   *
   * Discovery costs a three-second sweep, and only runs here — when the
   * household is otherwise lost — which the store paces at once a minute.
   */
  async #fallbackHosts(tried: Set<string>): Promise<string[]> {
    const out: string[] = [];
    if (this.#env.host && !tried.has(this.#env.host)) out.push(this.#env.host);
    if (this.#env.discovery && !this.#closed) {
      const found = await discoverHost(DISCOVERY_TIMEOUT_MS);
      if (found && !tried.has(found) && !out.includes(found)) out.push(found);
    }
    return out;
  }

  #adopt(household: Household, via: string): void {
    const first = this.#household.zones.size === 0;
    this.#household = household;
    this.#review();

    /*
     * Reorder the candidate list so the speaker that just answered is tried
     * first next time, with the rest of the household behind it. This is what
     * makes unplugging the seed speaker a non-event: the next refresh walks
     * straight past it to one that is still there.
     */
    this.#candidates = [via, ...household.hosts.filter((h) => h !== via)];

    this.#lastError = null;
    this.#setState('connected');

    if (first) {
      const names = [...household.zones.values()].map((z) => z.name).join(', ');
      log.info(`Sonos household: ${household.zones.size} zones (${names})`);
    }
  }

  /** The seed, plus everything the last topology told us about. */
  async #hostsToTry(): Promise<string[]> {
    if (this.#candidates.length > 0) return this.#candidates;
    if (!this.#env.discovery) return [];

    const found = await discoverHost(DISCOVERY_TIMEOUT_MS);
    return found ? [found] : [];
  }

  #fail(message: string): void {
    // Recorded rather than only logged: an empty Media screen and an
    // unreachable household look identical on a wall, and the Settings screen
    // is the only place anyone can find out which one they have.
    const changed = this.#lastError !== message;
    this.#lastError = message;
    this.#household = EMPTY_HOUSEHOLD;
    this.#expected.clear();
    this.#review();

    if (changed) log.warn(message);
    this.#setState('disconnected');
  }

  #setState(next: LinkState): void {
    if (this.#state === next) return;
    this.#state = next;
    log.info(`Sonos link: ${next}`);
    this.#events.onStateChange(next);
  }
}
