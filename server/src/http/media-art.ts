import type { ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { isPublicName } from '~/lib/hosts.ts';
import { logger } from '~/lib/log.ts';
import { streamUpstream } from '~/http/stream.ts';

const log = logger('media-art');

/**
 * Cover art for browsing, fetched on the panel's behalf.
 *
 * Upstreams hand out artwork as an absolute URL on their own host — a Sonos
 * speaker answers `http://192.168.1.51:1400/getaa?…`. Two things are wrong
 * with giving that to the panel:
 *
 *  - it is frequently a container hostname or a Docker-network address that
 *    nothing outside Home Assistant's host can resolve, so half the covers
 *    would silently fail to load and the other half would depend on how the
 *    speaker happened to be answering
 *  - it tells the panel where another service on the LAN lives, which the rest
 *    of this app deliberately never does (docs/ARCHITECTURE.md §3)
 *
 * ## Why this is not an open proxy
 *
 * The obvious implementation — `/img/art?url=…` — is a server-side request
 * forgery hole: the panel would be choosing which host this process connects
 * to, and this process sits on a trusted LAN.
 *
 * So the panel never names a URL. When a browse response comes back from
 * an upstream, the backend registers each artwork URL here and replaces it
 * with an opaque key. The panel can only ask for keys, and a key can only
 * exist because an upstream itself produced the URL it stands for. There
 * is no request the panel can compose that reaches a host of its choosing.
 *
 * A key pins the first request, not the last: an upstream answering with a
 * redirect would otherwise choose the next host itself. So redirects are
 * followed by hand, a few hops at most, and only to HTTPS on a public name —
 * where a CDN sends you. The first URL may be on the LAN (a speaker's
 * `/getaa`, the Plex server); no redirect may lead back into it.
 *
 * The registry is bounded and evicts oldest-first: it is a lookup table for
 * what is currently on screen, not a cache.
 *
 * ## Pictures that come in a run
 *
 * A film's preview strip is one picture every few seconds — hundreds of them,
 * of which a drag along the scrub bar wants a handful. Registering each would
 * push everything else out of the table, so a run is registered once, as the
 * two halves of an address with a whole number between them, and the panel
 * says which number (`&n=`). That keeps the promise above: the host, the path
 * and the credentials are still the backend's; the panel picks digits, and
 * digits cannot leave the place they are put.
 */

/** Roughly a few library pages' worth. Well under a megabyte of strings. */
const MAX_ENTRIES = 4000;
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

/** Keys are hex digests, so this rejects anything the registry did not mint. */
const KEY_RE = /^[0-9a-f]{16}$/;
/** A place in a run: a whole number, and nothing that could be more of a URL. */
const INDEX_RE = /^\d{1,10}$/;
/** A run per film being watched; a house has a few televisions, not dozens. */
const MAX_SERIES = 32;

export class MediaArt {
  /** key → upstream URL. Insertion-ordered, which is what makes eviction FIFO. */
  readonly #urls = new Map<string, string>();
  /** key → the two halves of an upstream URL a whole number goes between. */
  readonly #series = new Map<string, { before: string; after: string }>();

  /**
   * Register an artwork URL and return the path the panel should use.
   *
   * Returns null for anything that is not an http(s) URL, so a provider that
   * hands back a `data:` or `file:` URL simply produces an item with no
   * artwork rather than a fetch we should not be making.
   */
  register(raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null;

    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

    const key = createHash('sha256').update(url.href).digest('hex').slice(0, 16);

    // Re-registering moves the entry to the back of the eviction queue, so
    // artwork that is still being looked at does not age out from under a
    // panel that is idling on one screen.
    this.#urls.delete(key);
    this.#urls.set(key, url.href);

    while (this.#urls.size > MAX_ENTRIES) {
      const oldest = this.#urls.keys().next().value;
      if (oldest === undefined) break;
      this.#urls.delete(oldest);
    }

    return `/img/art?k=${key}`;
  }

  /**
   * Register a run of pictures that differ by one whole number, and return
   * the path the panel should use — to which it adds `&n=<number>`.
   *
   * `before` and `after` are the address on either side of the number. Both
   * come from the backend; see "Pictures that come in a run" above.
   */
  registerSeries(before: string, after = ''): string | null {
    if (before.length + after.length > 2000) return null;
    let probe: URL;
    try {
      probe = new URL(`${before}0${after}`);
    } catch {
      return null;
    }
    if (probe.protocol !== 'http:' && probe.protocol !== 'https:') return null;
    // The number has to land in the path or the query: an address that ends
    // before its path would let the digits become part of the host or port.
    if (!before.startsWith(`${probe.origin}/`)) return null;

    const key = createHash('sha256').update(`${before}\u0000${after}`).digest('hex').slice(0, 16);
    this.#series.delete(key);
    this.#series.set(key, { before, after });
    while (this.#series.size > MAX_SERIES) {
      const oldest = this.#series.keys().next().value;
      if (oldest === undefined) break;
      this.#series.delete(oldest);
    }
    return `/img/art?k=${key}`;
  }

  async serve(res: ServerResponse, key: string | null, index: string | null = null): Promise<void> {
    if (!key || !KEY_RE.test(key) || (index !== null && !INDEX_RE.test(index))) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Bad key');
      return;
    }

    const run = index === null ? undefined : this.#series.get(key);
    const target = index === null ? this.#urls.get(key) : run ? `${run.before}${index}${run.after}` : undefined;
    if (!target) {
      // Expected after a backend restart, or once a key has aged out. The
      // panel shows its placeholder, which is the right outcome.
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Unknown artwork');
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const upstream = await fetchFollowingSafely(target, controller.signal);
      if (!upstream.ok || !upstream.body) {
        res.writeHead(upstream.status === 404 ? 404 : 502, { 'content-type': 'text/plain' });
        res.end('Artwork unavailable');
        return;
      }

      const type = (upstream.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
      if (!ALLOWED_TYPES.has(type)) {
        log.warn(`Artwork upstream returned "${type}" — not forwarding`);
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('Not an image');
        return;
      }

      // The key is a digest of the URL, so a given key's bytes never change.
      // Worth caching hard: scrolling a library back and forth would otherwise
      // re-fetch every cover through this process.
      await streamUpstream(upstream, res, {
        headers: {
          'content-type': type,
          'cache-control': 'private, max-age=604800, immutable',
          'x-content-type-options': 'nosniff',
        },
        maxBytes: MAX_BYTES,
        controller,
        onFail: (reason) => log.warn(`Artwork not sent whole: ${reason}`),
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Artwork fetch failed');
      } else {
        res.destroy();
      }
      log.debug('Artwork fetch failed:', err);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * GET `start`, following at most MAX_REDIRECTS redirects, each of which must
 * be HTTPS to a public name. Throws on a refused or endless redirect; the
 * caller answers 502, which the panel shows as its placeholder.
 */
async function fetchFollowingSafely(start: string, signal: AbortSignal): Promise<Response> {
  let url = new URL(start);
  for (let hop = 0; ; hop++) {
    const res = await fetch(url, { signal, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400 || res.status === 304) return res;

    const location = res.headers.get('location');
    await res.body?.cancel();
    if (!location) throw new Error(`redirect without a Location from ${url.host}`);
    if (hop >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects from ${new URL(start).host}`);

    const next = new URL(location, url);
    if (next.protocol !== 'https:' || next.username || next.password || !isPublicName(next.hostname)) {
      log.warn(`Artwork from ${url.host} redirected to ${next.protocol}//${next.host} — not followed`);
      throw new Error('redirect refused');
    }
    url = next;
  }
}
