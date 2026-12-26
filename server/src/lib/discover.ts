import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { logger } from '~/lib/log.ts';

const log = logger('discover');

/**
 * Asking the local network what is on it, for Settings' "Find".
 *
 * Everything else in this backend is told an address and talks to it. These
 * are the two questions a home network answers by itself — mDNS ("who offers
 * this service?") and SSDP ("which UPnP devices are here?") — asked once,
 * from a throwaway socket, and only when somebody presses Find.
 *
 * Both are sent from an ephemeral port rather than the protocol's own, which
 * is what makes them one-shot: a responder answers such a question straight
 * back to the asker (RFC 6762 §6.7; UPnP's M-SEARCH always does), so there
 * is no multicast group to join and no clash with an mDNS daemon that
 * already owns port 5353 on the host.
 *
 * Neither crosses a router or a Docker bridge network. Finding nothing is
 * the normal result from a container without host networking, and is why
 * Settings also takes an address.
 */

/** Where a question is sent. Tests point it at a socket of their own. */
export interface AskTarget {
  address: string;
  port: number;
}

export interface AskOptions {
  /** How long to listen for answers. */
  waitMs?: number;
  /** Override the multicast group, for tests. */
  target?: AskTarget;
  /** Local addresses to ask from. Defaults to every LAN interface. */
  interfaces?: string[];
}

/** One datagram that came back, and who sent it. */
interface Answer {
  address: string;
  data: Buffer;
}

/**
 * This machine's IPv4 addresses on real networks. One question goes out of
 * each: a host with a LAN port, Wi-Fi and a handful of Docker bridges has no
 * single "the" interface, and the default route is not always the one the
 * devices are on.
 */
export function lanAddresses(): string[] {
  const found: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) found.push(entry.address);
    }
  }
  return found.slice(0, 8);
}

/**
 * Send `payloads` to `target` from every interface and collect whatever
 * comes back within `waitMs`. Never rejects: an interface that cannot send
 * is one fewer place asked, not a failed search.
 */
async function ask(payloads: Buffer[], target: AskTarget, ttl: number, opts: AskOptions): Promise<Answer[]> {
  const waitMs = opts.waitMs ?? 2500;
  const interfaces = opts.interfaces ?? lanAddresses();
  const answers: Answer[] = [];
  const sockets = await Promise.all(
    interfaces.map(
      (address) =>
        new Promise<ReturnType<typeof createSocket> | null>((resolve) => {
          const socket = createSocket({ type: 'udp4', reuseAddr: true });
          socket.on('error', (err) => {
            log.debug(`Could not ask from ${address}: ${err.message}`);
            try {
              socket.close();
            } catch {
              /* never opened */
            }
            resolve(null);
          });
          socket.on('message', (data, from) => answers.push({ address: from.address, data }));
          socket.bind(0, address, () => {
            try {
              socket.setMulticastTTL(ttl);
              socket.setMulticastInterface(address);
            } catch {
              /* a unicast target, or loopback: nothing to set */
            }
            resolve(socket);
          });
        }),
    ),
  );
  const open = sockets.filter((s): s is ReturnType<typeof createSocket> => s !== null);
  const send = (): void => {
    for (const socket of open) {
      for (const payload of payloads) {
        socket.send(payload, target.port, target.address, (err) => {
          if (err) log.debug(`Could not send to ${target.address}: ${err.message}`);
        });
      }
    }
  };
  // Twice: it is UDP, and one lost datagram should not be "nothing found".
  send();
  const again = setTimeout(send, Math.min(400, waitMs / 3));
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  clearTimeout(again);
  for (const socket of open) {
    try {
      socket.close();
    } catch {
      /* already closed by its error handler */
    }
  }
  return answers;
}

/* ── mDNS ──────────────────────────────────────────────────────────────── */

const MDNS: AskTarget = { address: '224.0.0.251', port: 5353 };
const TYPE_PTR = 12;

/** A DNS name as labels on the wire. */
function encodeName(name: string): Buffer {
  const parts = name.replace(/\.$/, '').split('.');
  return Buffer.concat([...parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'utf8')])), Buffer.from([0])]);
}

/** One PTR question for `service` ("_elg._tcp.local"), asking to be answered directly. */
export function mdnsQuery(service: string): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE_PTR, 0);
  tail.writeUInt16BE(0x8001, 2); // IN, unicast response wanted
  return Buffer.concat([header, encodeName(service), tail]);
}

/** Read the name at `offset`, following compression pointers. Returns it and where the record continues. */
function readName(data: Buffer, offset: number): { name: string; next: number } | null {
  const labels: string[] = [];
  let at = offset;
  let next = -1;
  for (let hops = 0; hops < 32; hops += 1) {
    const len = data[at];
    if (len === undefined) return null;
    if (len === 0) return { name: labels.join('.'), next: next < 0 ? at + 1 : next };
    if ((len & 0xc0) === 0xc0) {
      const low = data[at + 1];
      if (low === undefined) return null;
      if (next < 0) next = at + 2;
      at = ((len & 0x3f) << 8) | low;
      continue;
    }
    if (at + 1 + len > data.length) return null;
    labels.push(data.toString('utf8', at + 1, at + 1 + len));
    at += 1 + len;
  }
  return null;
}

/**
 * The instance names a response gives for `service`: for the PTR record
 * `_elg._tcp.local → Key Light 1A2B._elg._tcp.local`, "Key Light 1A2B".
 * Empty when the datagram is not an answer about that service, which is how
 * everything else that talks on a network is ignored.
 */
export function mdnsInstances(data: Buffer, service: string): string[] {
  if (data.length < 12 || (data.readUInt16BE(2) & 0x8000) === 0) return [];
  const wanted = service.replace(/\.$/, '').toLowerCase();
  const questions = data.readUInt16BE(4);
  const records = data.readUInt16BE(6) + data.readUInt16BE(8) + data.readUInt16BE(10);
  let at = 12;
  for (let i = 0; i < questions; i += 1) {
    const q = readName(data, at);
    if (!q) return [];
    at = q.next + 4;
  }
  const names: string[] = [];
  for (let i = 0; i < records && i < 64; i += 1) {
    const owner = readName(data, at);
    if (!owner || owner.next + 10 > data.length) break;
    const type = data.readUInt16BE(owner.next);
    const length = data.readUInt16BE(owner.next + 8);
    const rdata = owner.next + 10;
    if (type === TYPE_PTR && owner.name.toLowerCase() === wanted) {
      const target = readName(data, rdata);
      if (target) {
        const lower = target.name.toLowerCase();
        names.push(lower.endsWith(`.${wanted}`) ? target.name.slice(0, -wanted.length - 1) : target.name);
      }
    }
    at = rdata + length;
  }
  return names;
}

/** Something that answered an mDNS browse. */
export interface MdnsFound {
  /** Where the answer came from: the device itself. */
  address: string;
  /** Its instance name for the service. */
  name: string;
}

/** Who on the local network offers `service`, e.g. `_elg._tcp.local`. */
export async function mdnsBrowse(service: string, opts: AskOptions = {}): Promise<MdnsFound[]> {
  const answers = await ask([mdnsQuery(service)], opts.target ?? MDNS, 255, opts);
  const found = new Map<string, MdnsFound>();
  for (const answer of answers) {
    if (found.has(answer.address)) continue;
    const [name] = mdnsInstances(answer.data, service);
    if (name !== undefined) found.set(answer.address, { address: answer.address, name });
  }
  return [...found.values()];
}

/* ── SSDP ──────────────────────────────────────────────────────────────── */

const SSDP: AskTarget = { address: '239.255.255.250', port: 1900 };

/** Something that answered an SSDP search. */
export interface SsdpFound {
  address: string;
  /** The response's headers, names in lower case. */
  headers: Record<string, string>;
}

function ssdpSearch(st: string, host: string): Buffer {
  return Buffer.from(
    ['M-SEARCH * HTTP/1.1', `HOST: ${host}`, 'MAN: "ssdp:discover"', 'MX: 1', `ST: ${st}`, '', ''].join('\r\n'),
    'latin1',
  );
}

/**
 * Which devices answer a search for any of `targets` (SSDP search targets).
 * Every response is returned, one per device per target; the caller decides
 * what it was looking for.
 */
export async function ssdpBrowse(targets: string[], opts: AskOptions = {}): Promise<SsdpFound[]> {
  const to = opts.target ?? SSDP;
  const answers = await ask(
    targets.map((st) => ssdpSearch(st, `${to.address}:${to.port}`)),
    to,
    4,
    opts,
  );
  const found: SsdpFound[] = [];
  for (const answer of answers) {
    const lines = answer.data.toString('latin1').split(/\r?\n/);
    if (!/^HTTP\/1\.[01] 200/.test(lines[0] ?? '')) continue;
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    found.push({ address: answer.address, headers });
  }
  return found;
}

/* ── Addresses ─────────────────────────────────────────────────────────── */

/**
 * The IPv4 address for what somebody typed: an address, or a name the
 * server can look up. What is stored for a device is always the address.
 */
export async function resolveHost(host: string): Promise<string> {
  if (isIPv4(host)) return host;
  try {
    const { address } = await lookup(host, { family: 4 });
    return address;
  } catch {
    throw new Error(`The server could not find an address for ${host}. Use the device's IP address.`);
  }
}

/**
 * The MAC address of something on this machine's own network segment, from
 * the kernel's neighbour table, or null.
 *
 * Only after talking to it — the table holds who was recently spoken to —
 * and only on Linux, and only when it is on the same segment: from a
 * container on Docker's bridge the table holds the gateway and nothing else.
 * Null is the usual answer everywhere this cannot work, and is never a guess.
 */
export async function neighbourMac(address: string, table = '/proc/net/arp'): Promise<string | null> {
  try {
    const text = await readFile(table, 'utf8');
    for (const line of text.split('\n').slice(1)) {
      const [ip, , flags, mac] = line.trim().split(/\s+/);
      if (ip !== address || !mac) continue;
      // 0x0: an entry still being resolved, whose address is all zeros.
      if (flags === '0x0' || mac === '00:00:00:00:00:00') return null;
      return /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(mac) ? mac.toLowerCase() : null;
    }
  } catch {
    /* not Linux, or not readable */
  }
  return null;
}
