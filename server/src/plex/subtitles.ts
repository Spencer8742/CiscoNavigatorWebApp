import { createHash } from 'node:crypto';
import { logger } from '~/lib/log.ts';
import type { PlexFoundSubtitle } from '@shared/protocol.ts';
import { streamLabel } from '~/plex/items.ts';
import { sleep } from '~/plex/server.ts';
import type { PlexMetadata, PlexPart, PlexServer, PlexStreamRaw } from '~/plex/server.ts';

const log = logger('plex');

/**
 * Subtitles a file does not have yet.
 *
 * The server can look for them itself — it is the "Search" under a title's
 * subtitle menu in Plex's own apps — and fetch the one that is picked. Both
 * are the server's doing: it asks its subtitle provider, it downloads the
 * file, it keeps it beside the film's other metadata. This backend only asks
 * and waits, so nothing here ever talks to a subtitle site.
 *
 * ## What the panel is given
 *
 * A key per result that is a digest, not the server's own. The server's keys
 * are addresses, and what a panel sends back goes upstream as one — so the
 * panel is handed a name for each result, and a name is only good while this
 * backend remembers which of the server's it stood for.
 *
 * ## Knowing when it has arrived
 *
 * The server answers "fetch this" at once and does the fetching afterwards.
 * It has arrived when the file lists a subtitle it did not list before.
 */

/** A search goes out to a provider on the internet, and waits for it. */
const SEARCH_TIMEOUT_MS = 25_000;
/** How many times the file is looked at, a second apart, before a subtitle is taken not to be coming. */
const ARRIVE_LOOKS = 20;
/** Results are a list to pick from on a wall panel, not a catalogue. */
const RESULTS_MAX = 24;
/** How many titles' results are remembered: the films playing now, not every search ever made. */
const REMEMBERED = 8;
/** A result is good for this long. After that, search again. */
const FRESH_MS = 15 * 60_000;

interface Found {
  at: number;
  byKey: Map<string, PlexStreamRaw>;
}

export class PlexSubtitles {
  readonly #server: PlexServer;
  readonly #paceMs: number;
  /** What the last search for each title found, by the key the panel was given. */
  readonly #found = new Map<string, Found>();

  constructor(server: PlexServer, paceMs = 1_000) {
    this.#server = server;
    this.#paceMs = paceMs;
  }

  /** What the server can fetch for a title, in one language. */
  async search(id: string, language: string): Promise<PlexFoundSubtitle[]> {
    const body = await this.#server.get(
      `/library/metadata/${id}/subtitles`,
      { language, hearingImpaired: '0', forced: '0' },
      SEARCH_TIMEOUT_MS,
    );
    const byKey = new Map<string, PlexStreamRaw>();
    const out: PlexFoundSubtitle[] = [];
    for (const stream of body.Stream ?? []) {
      if (typeof stream.key !== 'string' || stream.key.length === 0 || stream.key.length > 2000) continue;
      const key = createHash('sha256').update(`${id}\u0000${stream.key}`).digest('hex').slice(0, 16);
      if (byKey.has(key)) continue;
      byKey.set(key, stream);
      out.push({
        key,
        title: stream.title?.trim() || stream.displayTitle?.trim() || 'Subtitles',
        language: stream.language?.trim() || stream.languageCode || language,
        provider: stream.providerTitle?.trim() || null,
        hearingImpaired: truthy(stream.hearingImpaired),
        forced: truthy(stream.forced),
      });
      if (out.length >= RESULTS_MAX) break;
    }
    this.#found.delete(id);
    this.#found.set(id, { at: Date.now(), byKey });
    while (this.#found.size > REMEMBERED) {
      const oldest = this.#found.keys().next().value;
      if (oldest === undefined) break;
      this.#found.delete(oldest);
    }
    return out;
  }

  /**
   * Have the server fetch one of the last search's results, wait for it to
   * arrive, and make it the file's chosen subtitle.
   *
   * Returns the stream it became — an id like any other of the file's, which
   * is what a player is then told to show.
   */
  async fetch(id: string, key: string): Promise<{ id: string; label: string }> {
    const found = this.#found.get(id);
    const stream = found && Date.now() - found.at < FRESH_MS ? found.byKey.get(key) : undefined;
    if (!stream || typeof stream.key !== 'string') throw new Error('That list is out of date. Search for subtitles again.');

    const had = subtitleIds(await this.#server.metadata(id));
    await this.#server.send('PUT', `/library/metadata/${id}/subtitles`, {
      key: stream.key,
      ...(stream.codec ? { codec: stream.codec } : {}),
      ...(stream.languageCode ? { language: stream.languageCode } : {}),
      hearingImpaired: truthy(stream.hearingImpaired) ? '1' : '0',
      forced: truthy(stream.forced) ? '1' : '0',
      ...(stream.providerTitle ? { providerTitle: stream.providerTitle } : {}),
    }, SEARCH_TIMEOUT_MS);

    for (let look = 0; look < ARRIVE_LOOKS; look++) {
      await sleep(this.#paceMs);
      const meta = await this.#server.metadata(id).catch(() => null);
      const arrived = meta ? newSubtitle(meta, had) : null;
      if (arrived) {
        const { part, added } = arrived;
        if (typeof part.id === 'number') {
          // So that it is what the file plays with from now on, here and in
          // Plex's own apps — as picking it in one of them would do.
          await this.#server
            .send('PUT', `/library/parts/${part.id}`, { subtitleStreamID: String(added.id), allParts: '1' })
            .catch((error: unknown) => log.debug(`Could not select the fetched subtitle: ${String(error)}`));
        }
        log.info(`Fetched a subtitle for ${meta?.title ?? id}`);
        return { id: String(added.id), label: streamLabel(added) };
      }
    }
    throw new Error("Plex did not add that subtitle — it may already be one of this file's. Try another.");
  }
}

function truthy(value: boolean | number | string | undefined): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function subtitleIds(meta: PlexMetadata): Set<number> {
  const out = new Set<number>();
  for (const media of meta.Media ?? []) {
    for (const part of media.Part ?? []) {
      for (const stream of part.Stream ?? []) {
        if (stream.streamType === 3 && typeof stream.id === 'number') out.add(stream.id);
      }
    }
  }
  return out;
}

/** A subtitle the file lists now and did not before, and the part it belongs to. */
function newSubtitle(meta: PlexMetadata, had: Set<number>): { part: PlexPart; added: PlexStreamRaw } | null {
  for (const media of meta.Media ?? []) {
    for (const part of media.Part ?? []) {
      const added = (part.Stream ?? []).find((s) => s.streamType === 3 && typeof s.id === 'number' && !had.has(s.id));
      if (added) return { part, added };
    }
  }
  return null;
}
