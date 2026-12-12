import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Trust-on-first-use pins, kept in one small JSON file of `key: fingerprint`.
 *
 * Shared by the two places that talk to a LAN device whose identity nothing
 * else can vouch for: SSH host keys (ssh-known-hosts.json) and the RoomOS
 * devices' self-signed TLS certificates (roomos-certs.json). The first
 * connection records what the device presented; every later one must present
 * the same thing or is refused before a credential is sent.
 *
 * Three properties matter more than they look:
 *
 * **An unreadable file is refused, not treated as empty.** It used to read
 * as `{}`, so a file truncated by a crash mid-write quietly reset every pin
 * to "trust whoever answers next" — the one moment an impostor would want.
 * A missing file is the only thing that means "nothing pinned yet".
 *
 * **Writes are atomic.** The new contents go to a temporary file that is
 * then renamed over the old one, so a crash leaves either the old file or
 * the new one, never half of either.
 *
 * **Writes are serialised per file.** Two first connections at once (two
 * Macs, two Desk Pros) each read, added their pin and wrote back, and the
 * second write dropped the first pin. Every store on the same path shares
 * one queue, however many objects point at it.
 */

/** The pin file exists but is not something we wrote. */
export class PinFileError extends Error {}

/** One queue per file, across every PinStore pointed at it. */
const queues = new Map<string, Promise<unknown>>();

export class PinStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * Every pin, or `{}` when the file does not exist yet.
   *
   * Throws PinFileError when it exists but cannot be read as pins — the
   * caller must then refuse to connect rather than pin afresh.
   */
  async load(): Promise<Record<string, string>> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new PinFileError(`${this.file} could not be read: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PinFileError(`${this.file} is not valid JSON — fix it, or delete it to pin every device afresh`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PinFileError(`${this.file} is not a JSON object — fix it, or delete it to pin every device afresh`);
    }
    const pins: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') pins[key] = value;
    }
    return pins;
  }

  /** The pin for one device, or undefined when it has none yet. Throws like `load`. */
  async get(key: string): Promise<string | undefined> {
    return (await this.load())[key];
  }

  /**
   * Record a first pin.
   *
   * Returns the pin now in force, which is not `value` when another
   * connection pinned something different in the meantime: the first pin
   * wins, and the caller should treat a difference as a mismatch.
   */
  pin(key: string, value: string): Promise<string> {
    const previous = queues.get(this.file) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const all = await this.load();
      const existing = all[key];
      if (existing !== undefined) return existing;
      all[key] = value;
      await this.#write(all);
      return value;
    });
    queues.set(this.file, next);
    // Let the queue entry go once it is the last one, so a long-running
    // process does not hold one settled promise per file for ever.
    void next
      .catch(() => undefined)
      .then(() => {
        if (queues.get(this.file) === next) queues.delete(this.file);
      });
    return next;
  }

  async #write(all: Record<string, string>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(all, null, 2) + '\n');
      await rename(temp, this.file);
    } catch (err) {
      await unlink(temp).catch(() => undefined);
      throw err;
    }
  }
}
