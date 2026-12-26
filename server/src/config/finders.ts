import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { cleanMac } from '~/config/added.ts';
import type { DeviceFinder, FoundDevice } from '~/config/setup.ts';
import { checksum, encodeFrame } from '~/display/mdc.ts';
import { mdnsBrowse, neighbourMac, resolveHost, ssdpBrowse, type AskOptions } from '~/lib/discover.ts';
import { endpointsFor } from '~/tv/protocol.ts';

/**
 * How Settings' "Find" looks for each kind of device, and how it checks one
 * address somebody typed.
 *
 * Every check is one harmless read in the device's own protocol, on the port
 * that protocol always uses: nothing is switched, nothing is paired and no
 * credential is sent. What answers as the right kind of thing is offered to
 * be added; what does not is not, however sure the person typing is.
 */

/** Options every finder takes; all of them are for tests. */
export interface FinderOptions {
  /** Where and how the network is asked. */
  ask?: AskOptions;
  /** How long one device gets to answer a check. */
  timeoutMs?: number;
}

const CHECK_TIMEOUT_MS = 2500;

function byName(a: FoundDevice, b: FoundDevice): number {
  return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.address.localeCompare(b.address);
}

async function finding(look: () => Promise<FoundDevice[]>): ReturnType<DeviceFinder> {
  try {
    return { found: (await look()).sort(byName), error: null };
  } catch (err) {
    return { found: [], error: err instanceof Error ? err.message : 'The search did not work' };
  }
}

/* ── Elgato Key Lights ─────────────────────────────────────────────────── */

async function getJson(url: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Never followed elsewhere: the answer is this address's or nobody's.
    const res = await fetch(url, { signal: controller.signal, redirect: 'error' });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What is at `address`, if it is a Key Light (or anything else speaking Elgato's light API). */
async function keyLightAt(address: string, port: number, timeoutMs: number): Promise<FoundDevice | null> {
  const base = `http://${address}:${port}/elgato`;
  const info = await getJson(`${base}/accessory-info`, timeoutMs);
  const product = typeof info?.['productName'] === 'string' ? info['productName'].trim() : '';
  if (product) {
    const given = typeof info?.['displayName'] === 'string' ? info['displayName'].trim() : '';
    return { address, name: given || product, model: product };
  }
  // Firmware without the info page still has the one the driver uses.
  const lights = await getJson(`${base}/lights`, timeoutMs);
  return Array.isArray(lights?.['lights']) ? { address, name: 'Key Light', model: null } : null;
}

/**
 * Key Lights announce themselves over mDNS as `_elg._tcp`; each address that
 * does is then asked what it is, which is also what a typed address is asked.
 */
export function keyLightFinder(opts: FinderOptions & { port?: number } = {}): DeviceFinder {
  const check = (address: string): Promise<FoundDevice | null> =>
    keyLightAt(address, opts.port ?? 9123, opts.timeoutMs ?? CHECK_TIMEOUT_MS);
  return (host) =>
    finding(async () => {
      const addresses = host
        ? [await resolveHost(host)]
        : (await mdnsBrowse('_elg._tcp.local', opts.ask)).map((light) => light.address);
      const found = await Promise.all(addresses.map(check));
      return found.filter((light): light is FoundDevice => light !== null);
    });
}

/* ── LG webOS televisions ──────────────────────────────────────────────── */

/** What an LG television answers to, and what carries its MAC address. */
const LG_SERVICE = 'urn:lge-com:service:webos-second-screen:1';
const DIAL_SERVICE = 'urn:dial-multiscreen-org:service:dial:1';

/** Whether something accepts a WebSocket on a webOS set's ports. Nothing is sent, so no prompt appears. */
async function answersAsWebos(endpoints: string[], timeoutMs: number): Promise<boolean> {
  for (const url of endpoints) {
    const open = await new Promise<boolean>((resolve) => {
      // Unverified for the reason endpointsFor gives: the set's certificate
      // is its own, and there is nothing to check it against.
      const socket = new WebSocket(url, { handshakeTimeout: timeoutMs, rejectUnauthorized: false });
      socket.on('error', () => resolve(false));
      socket.once('open', () => {
        socket.terminate();
        resolve(true);
      });
    });
    if (open) return true;
  }
  return false;
}

/** What a set said about itself in its SSDP answers, if any of them is an LG's. */
function lgFrom(answers: { headers: Record<string, string> }[]): { name: string | null; mac: string | null } | null {
  let lg = false;
  let name: string | null = null;
  let mac: string | null = null;
  for (const { headers } of answers) {
    if (
      headers['st'] === LG_SERVICE ||
      (headers['usn'] ?? '').includes('lge-com:service:webos') ||
      /webos/i.test(headers['server'] ?? '')
    ) {
      lg = true;
    }
    const called = headers['dlnadevicename.lge.com'];
    if (called && !name) {
      try {
        name = decodeURIComponent(called).trim() || null;
      } catch {
        name = called.trim() || null;
      }
    }
    // DIAL's own header for exactly this: "WAKEUP: MAC=a0:b1:…;Timeout=10".
    const wake = /MAC=([0-9a-f:-]{17})/i.exec(headers['wakeup'] ?? '');
    if (wake?.[1] && !mac) mac = cleanMac(wake[1]);
  }
  return lg ? { name, mac } : null;
}

/**
 * LG televisions answer SSDP while they are on, and say their name and —
 * through DIAL — the MAC address that switches them on again. A typed
 * address is checked by whether a webOS socket opens there, and asked the
 * same SSDP questions directly. A set that kept its MAC to itself has it
 * read from this machine's neighbour table, when they share a network.
 */
export function webosFinder(
  opts: FinderOptions & { endpoints?: (address: string) => string[]; arpTable?: string } = {},
): DeviceFinder {
  const timeoutMs = opts.timeoutMs ?? CHECK_TIMEOUT_MS;
  const withMac = async (address: string, name: string | null, mac: string | null): Promise<FoundDevice> => {
    const learned = mac ?? (await neighbourMac(address, opts.arpTable));
    return { address, name: name ?? 'LG TV', model: null, ...(learned ? { mac: learned } : {}) };
  };
  return (host) =>
    finding(async () => {
      if (host) {
        const address = await resolveHost(host);
        const [open, answers] = await Promise.all([
          answersAsWebos((opts.endpoints ?? endpointsFor)(address), timeoutMs),
          ssdpBrowse([LG_SERVICE, DIAL_SERVICE], {
            waitMs: Math.min(1200, timeoutMs),
            target: { address, port: 1900 },
            interfaces: ['0.0.0.0'],
            ...opts.ask,
          }),
        ]);
        const said = lgFrom(answers.filter((a) => a.address === address));
        return open || said ? [await withMac(address, said?.name ?? null, said?.mac ?? null)] : [];
      }
      const answers = await ssdpBrowse([LG_SERVICE, DIAL_SERVICE], opts.ask);
      const addresses = [...new Set(answers.map((a) => a.address))];
      const found = await Promise.all(
        addresses.map((address) => {
          const said = lgFrom(answers.filter((a) => a.address === address));
          return said ? withMac(address, said.name, said.mac) : null;
        }),
      );
      return found.filter((tv): tv is FoundDevice => tv !== null);
    });
}

/* ── Samsung displays (MDC) ────────────────────────────────────────────── */

/** MDC's "status" command, and the ID every display answers to whatever its own. */
const MDC_STATUS = 0x00;
const MDC_ANY = 0xfe;

/**
 * Ask whatever listens on the MDC port for its status, and report how it
 * answered: with a frame (and under which display ID), or with Secure MDC's
 * greeting, which is a Samsung display that wants a PIN first.
 *
 * The ID matters — a display ignores every frame not addressed to it — so
 * the wildcard is tried first and the reply read for the display's own ID;
 * 0 and 1, the two a set ships with, are tried after it.
 *
 * Nothing is sent until the display has had a moment to greet: one that
 * uses Secure MDC speaks first, and is then sent nothing at all.
 */
function mdcAt(
  address: string,
  port: number,
  timeoutMs: number,
): Promise<{ secure: true } | { secure: false; displayId: number } | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const ids = [MDC_ANY, 0, 1];
    let buffer = Buffer.alloc(0);
    let wildcard = false;
    let step: NodeJS.Timeout | undefined;
    const finish = (result: { secure: true } | { secure: false; displayId: number } | null): void => {
      clearTimeout(step);
      clearTimeout(deadline);
      socket.destroy();
      resolve(result);
    };
    const deadline = setTimeout(() => finish(wildcard ? { secure: false, displayId: MDC_ANY } : null), timeoutMs);
    const next = (): void => {
      const id = ids.shift();
      if (id === undefined) return;
      socket.write(encodeFrame(MDC_STATUS, id));
      step = setTimeout(next, Math.max(150, timeoutMs / 4));
    };
    socket.on('error', () => finish(null));
    socket.once('connect', () => {
      step = setTimeout(next, Math.min(200, timeoutMs / 8));
    });
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.toString('latin1').startsWith('MDCSTART')) return finish({ secure: true });
      for (;;) {
        const start = buffer.indexOf(0xaa);
        if (start < 0 || buffer.length < start + 4) return;
        const end = start + 4 + buffer[start + 3]! + 1;
        if (buffer.length < end) return;
        const body = buffer.subarray(start + 1, end - 1);
        const valid = buffer[start + 1] === 0xff && checksum(body) === buffer[end - 1];
        const id = buffer[start + 2]!;
        buffer = buffer.subarray(end);
        if (!valid) continue;
        // Its own ID, said in the reply: done. The wildcard echoed back says
        // only that it listens; keep asking which ID is its own.
        if (id !== MDC_ANY) return finish({ secure: false, displayId: id });
        wildcard = true;
      }
    });
  });
}

/**
 * Samsung displays do not announce themselves, so there is only the typed
 * address: whatever answers MDC there, on port 1515, is one.
 */
export function mdcFinder(opts: FinderOptions & { port?: number } = {}): DeviceFinder {
  return (host) =>
    finding(async () => {
      if (!host) throw new Error('A Samsung display does not announce itself. Enter its address.');
      const address = await resolveHost(host);
      const answer = await mdcAt(address, opts.port ?? 1515, opts.timeoutMs ?? CHECK_TIMEOUT_MS);
      if (!answer) return [];
      return [
        answer.secure
          ? { address, name: 'Samsung display', model: 'Uses Secure MDC: needs its PIN in .env' }
          : { address, name: 'Samsung display', model: `MDC ID ${answer.displayId}`, displayId: answer.displayId },
      ];
    });
}
