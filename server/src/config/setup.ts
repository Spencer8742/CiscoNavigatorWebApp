import { validHost, type AddedDevice, type AddedExtra } from '~/config/added.ts';
import {
  ADDABLE_DEVICE_KINDS,
  type AddableDeviceKind,
  type DeviceFound,
  type DeviceSetupResult,
} from '@shared/protocol.ts';

/**
 * How long an address stays addable after a search returned it.
 *
 * Long enough to read the list, think of a name and type it on a phone;
 * short enough that "what the backend found" still means what is there now.
 */
const FOUND_FOR_MS = 15 * 60_000;

/**
 * How long `pair` waits before answering "it is asking on its screen".
 *
 * A television that is off refuses the connection within this; one that is
 * on puts its prompt up and then waits on a person, which no request should.
 */
const PAIR_ANSWER_MS = 3000;

/** Something a search found: where, what it calls itself, and what else was learned. */
export interface FoundDevice extends AddedExtra {
  address: string;
  name: string;
  model: string | null;
}

/**
 * Look for one kind of device: on the network, or — given `host` — at that
 * one address. `error` is a sentence for the panel when the looking itself
 * failed; finding nothing is not an error.
 */
export type DeviceFinder = (host?: string) => Promise<{ found: FoundDevice[]; error: string | null }>;

export interface DeviceSetupDeps {
  find: Record<AddableDeviceKind, DeviceFinder>;
  /** Every device of a kind in use: dashboard.yaml's and the ones added here. */
  devices(kind: AddableDeviceKind): readonly { id: string; name: string; host: string; added?: true }[];
  add(kind: AddableDeviceKind, name: string, host: string, extra: AddedExtra): AddedDevice | string;
  rename(kind: AddableDeviceKind, id: string, name: string): AddedDevice | string;
  remove(kind: AddableDeviceKind, id: string): AddedDevice | string;
  /** Fill in what a search learned about a device that is already added. */
  learn(kind: AddableDeviceKind, id: string, extra: AddedExtra): void;
  /** Keep a typed MAC address for a television added here; a sentence when it cannot be. */
  setTvMac(id: string, mac: string): string | null;
  /**
   * Put a television's pairing prompt on its screen and wait for the answer:
   * null once it is paired, or why it is not.
   */
  pairTv(id: string): Promise<string | null>;
  now?: () => number;
  pairAnswerMs?: number;
}

/**
 * Devices, set up from Settings.
 *
 * The rule this keeps is the one in protocol.ts: a panel never gives the
 * backend an address to start talking to. `find` is the backend looking —
 * with a question to its own network, or, for an address somebody typed,
 * one harmless question to that address in that kind of device's own
 * protocol — and `add` only accepts an address a search returned, which
 * means something there answered as that kind of device to the backend
 * itself. A panel that asks to add anything else is refused. What else the
 * backend keeps about the device (a television's MAC address, a display's
 * ID) is what the search learned, never something the panel sent.
 *
 * Requests arrive off the wire, so nothing about their shape is assumed.
 */
export class DeviceSetup {
  readonly #deps: DeviceSetupDeps;
  /** `kind address` of what recent searches returned → when, and what was learned. */
  readonly #found = new Map<string, { at: number; extra: AddedExtra }>();
  /** Searches in flight, by what they are looking at; a repeat joins one. */
  readonly #searches = new Map<string, Promise<DeviceFound[]>>();

  constructor(deps: DeviceSetupDeps) {
    this.#deps = deps;
  }

  /** Answer a request, or throw an Error whose message is for the panel. */
  async handle(raw: unknown): Promise<DeviceSetupResult> {
    const request = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const kind = ADDABLE_DEVICE_KINDS.find((k) => k === request['kind']);
    if (!kind) throw new Error('Invalid request');
    switch (request['op']) {
      case 'find': {
        const host = request['host'];
        if (host !== undefined && typeof host !== 'string') throw new Error('That is not an address');
        return { op: 'find', found: await this.#find(kind, host?.trim() || undefined) };
      }
      case 'add': {
        const { address, name } = request;
        if (typeof address !== 'string' || typeof name !== 'string') throw new Error('Invalid request');
        const seen = this.#found.get(`${kind} ${address}`);
        if (seen === undefined || this.#now() - seen.at > FOUND_FOR_MS) {
          // Not "unknown address": the usual way here is a list left open
          // for a while, and the fix is the same either way.
          throw new Error('Search for it again, then add it');
        }
        return { op: 'add', device: this.#done(this.#deps.add(kind, name, address, seen.extra)).id };
      }
      case 'rename': {
        const { device, name } = request;
        if (typeof device !== 'string' || typeof name !== 'string') throw new Error('Invalid request');
        return { op: 'rename', device: this.#done(this.#deps.rename(kind, device, name)).id };
      }
      case 'remove': {
        const { device } = request;
        if (typeof device !== 'string') throw new Error('Invalid request');
        return { op: 'remove', device: this.#done(this.#deps.remove(kind, device)).id };
      }
      case 'pair': {
        const { device } = request;
        if (kind !== 'tv' || typeof device !== 'string') throw new Error('Invalid request');
        if (!this.#deps.devices('tv').some((tv) => tv.id === device)) throw new Error('No such television');
        const waiting = Symbol('waiting');
        let timer: NodeJS.Timeout | undefined;
        const outcome = await Promise.race([
          this.#deps.pairTv(device),
          new Promise<typeof waiting>((resolve) => {
            timer = setTimeout(() => resolve(waiting), this.#deps.pairAnswerMs ?? PAIR_ANSWER_MS);
          }),
        ]);
        clearTimeout(timer);
        if (typeof outcome === 'string') throw new Error(outcome);
        return { op: 'pair', device, waiting: outcome === waiting };
      }
      case 'mac': {
        const { device, mac } = request;
        if (kind !== 'tv' || typeof device !== 'string' || typeof mac !== 'string') throw new Error('Invalid request');
        const problem = this.#deps.setTvMac(device, mac);
        if (problem !== null) throw new Error(problem);
        return { op: 'mac', device };
      }
      default:
        throw new Error('Invalid request');
    }
  }

  #find(kind: AddableDeviceKind, host: string | undefined): Promise<DeviceFound[]> {
    if (host !== undefined && !validHost(host)) {
      return Promise.reject(new Error('That is not an address. Use one like 192.168.1.80.'));
    }
    const key = `${kind} ${host ?? ''}`;
    const running = this.#searches.get(key);
    if (running) return running;
    const search = this.#search(kind, host).finally(() => this.#searches.delete(key));
    this.#searches.set(key, search);
    return search;
  }

  async #search(kind: AddableDeviceKind, host: string | undefined): Promise<DeviceFound[]> {
    const { found, error } = await this.#deps.find[kind](host);
    if (error !== null) throw new Error(error);
    const now = this.#now();
    for (const [key, seen] of this.#found) if (now - seen.at > FOUND_FOR_MS) this.#found.delete(key);
    const configured = this.#deps.devices(kind);
    return found.map((device) => {
      const extra: AddedExtra = {
        ...(device.mac !== undefined ? { mac: device.mac } : {}),
        ...(device.displayId !== undefined ? { displayId: device.displayId } : {}),
      };
      this.#found.set(`${kind} ${device.address}`, { at: now, extra });
      const here = configured.find((c) => c.host.replace(/:\d+$/, '') === device.address);
      // One added before this could be learned — a television that was in
      // standby, say — gets it now, without being removed and added again.
      if (here?.added) this.#deps.learn(kind, here.id, extra);
      return {
        address: device.address,
        name: device.name,
        model: device.model,
        configured: here?.name ?? null,
      };
    });
  }

  #done(outcome: AddedDevice | string): AddedDevice {
    if (typeof outcome === 'string') throw new Error(outcome);
    return outcome;
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}
