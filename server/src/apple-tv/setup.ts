import { validHost, type AddedAppleTv } from '~/config/added.ts';
import type { DiscoveredAppleTv } from '~/apple-tv/index.ts';
import type { AppleTvConfig } from '@shared/config.ts';
import type { AppleTvFound, AppleTvSetupResult } from '@shared/protocol.ts';

/**
 * How long an address stays addable after a search returned it.
 *
 * Long enough to read the list, think of a name and type it on a phone;
 * short enough that "what the backend found" still means what is there now.
 */
const FOUND_FOR_MS = 15 * 60_000;

export interface AppleTvSetupDeps {
  /** Have the bridge look: the whole network, or one address. */
  discover(host?: string): Promise<{ found: DiscoveredAppleTv[]; error: string | null }>;
  /** Every Apple TV in use: dashboard.yaml's and the ones added here. */
  appleTvs(): readonly AppleTvConfig[];
  add(name: string, host: string): AddedAppleTv | string;
  rename(id: string, name: string): AddedAppleTv | string;
  remove(id: string): AddedAppleTv | string;
  now?: () => number;
}

/**
 * Apple TVs, set up from Settings.
 *
 * The rule this keeps is the one in protocol.ts: a panel never gives the
 * backend an address to start talking to. `find` is the backend looking —
 * with a multicast question to its own network, or, for an address somebody
 * typed, one question to that address — and `add` only accepts an address a
 * search returned, which means something there answered as an Apple TV to
 * the backend itself. A panel that asks to add anything else is refused.
 *
 * Requests arrive off the wire, so nothing about their shape is assumed.
 */
export class AppleTvSetup {
  readonly #deps: AppleTvSetupDeps;
  /** Addresses recent searches returned → when. */
  readonly #found = new Map<string, number>();
  /** Searches in flight, by what they are looking at; a repeat joins one. */
  readonly #searches = new Map<string, Promise<AppleTvFound[]>>();

  constructor(deps: AppleTvSetupDeps) {
    this.#deps = deps;
  }

  /** Answer a request, or throw an Error whose message is for the panel. */
  async handle(raw: unknown): Promise<AppleTvSetupResult> {
    const request = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    switch (request['op']) {
      case 'find': {
        const host = request['host'];
        if (host !== undefined && typeof host !== 'string') throw new Error('That is not an address');
        return { op: 'find', found: await this.#find(host?.trim() || undefined) };
      }
      case 'add': {
        const { address, name } = request;
        if (typeof address !== 'string' || typeof name !== 'string') throw new Error('Invalid request');
        const seen = this.#found.get(address);
        if (seen === undefined || this.#now() - seen > FOUND_FOR_MS) {
          // Not "unknown address": the usual way here is a list left open
          // for a while, and the fix is the same either way.
          throw new Error('Search for the Apple TV again, then add it');
        }
        return { op: 'add', device: this.#done(this.#deps.add(name, address)).id };
      }
      case 'rename': {
        const { device, name } = request;
        if (typeof device !== 'string' || typeof name !== 'string') throw new Error('Invalid request');
        return { op: 'rename', device: this.#done(this.#deps.rename(device, name)).id };
      }
      case 'remove': {
        const { device } = request;
        if (typeof device !== 'string') throw new Error('Invalid request');
        return { op: 'remove', device: this.#done(this.#deps.remove(device)).id };
      }
      default:
        throw new Error('Invalid request');
    }
  }

  #find(host: string | undefined): Promise<AppleTvFound[]> {
    if (host !== undefined && !validHost(host)) {
      return Promise.reject(new Error('That is not an address. Use one like 192.168.1.80.'));
    }
    const key = host ?? '';
    const running = this.#searches.get(key);
    if (running) return running;
    const search = this.#search(host).finally(() => this.#searches.delete(key));
    this.#searches.set(key, search);
    return search;
  }

  async #search(host: string | undefined): Promise<AppleTvFound[]> {
    const { found, error } = await this.#deps.discover(host);
    if (error !== null) throw new Error(error);
    const now = this.#now();
    for (const [address, at] of this.#found) if (now - at > FOUND_FOR_MS) this.#found.delete(address);
    const configured = this.#deps.appleTvs();
    return found.map((tv) => {
      this.#found.set(tv.address, now);
      return {
        address: tv.address,
        name: tv.name,
        model: tv.model,
        configured: configured.find((c) => c.host === tv.address)?.name ?? null,
      };
    });
  }

  #done(outcome: AddedAppleTv | string): AddedAppleTv {
    if (typeof outcome === 'string') throw new Error(outcome);
    return outcome;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}
