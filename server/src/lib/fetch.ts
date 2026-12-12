/**
 * One HTTP request, with a deadline that covers the WHOLE exchange.
 *
 * The obvious way to time out a `fetch` — abort a controller from a timer,
 * clear the timer in `finally` — stops the clock when the headers arrive.
 * Everything after that, reading the body, then has no deadline but undici's
 * own, which is five minutes. A speaker that answers `200 OK` and stalls
 * halfway through a topology document held the Sonos store's `#refreshing`
 * flag for exactly that long: five minutes with no polling, no reconciling
 * and no subscriptions, on a backend that runs unattended for weeks.
 *
 * So the body is read here, inside the same deadline, and the caller gets the
 * text rather than a `Response` whose stream could still hang. Every caller in
 * this app wants the whole body anyway: a SOAP envelope, a JSON document, an
 * HTML page to pull a playlist out of.
 *
 * The body is also capped. Some of these requests go to devices that anything
 * on the LAN can impersonate — a Plex "player" found in an unauthenticated
 * GDM broadcast, a Sonos "speaker" — and a reply that is read in full must
 * not be allowed to be arbitrarily large.
 */

/** Far beyond any real answer here: a large Sonos Browse is a few hundred KB. */
const MAX_BYTES = 16 * 1024 * 1024;

/** A request that did not finish in time, headers and body included. */
export class FetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super('timed out');
    this.name = 'FetchTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** What came back: the status line, the headers, and the whole body. */
export interface FetchedText {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

/**
 * Make a request and read its body, all within `timeoutMs`.
 *
 * Throws `FetchTimeoutError` when the deadline passes at any point, and
 * whatever `fetch` throws for anything else — so a caller that already turns
 * `fetch`'s transport errors into words keeps doing so. Any `signal` in
 * `init` is replaced: the deadline is the only way this request ends early.
 */
export async function fetchText(
  url: string | URL,
  init: RequestInit,
  timeoutMs: number,
  maxBytes: number = MAX_BYTES,
): Promise<FetchedText> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await readCapped(response, maxBytes, controller);
    return { status: response.status, ok: response.ok, headers: response.headers, text };
  } catch (err) {
    // An abort surfaces as an AbortError from `fetch` before the headers, and
    // as a stream error from the body after them. Both are the deadline.
    if (controller.signal.aborted && !(err instanceof BodyTooLargeError)) {
      throw new FetchTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** The body as JSON, or null when it is empty or not JSON at all. */
export function jsonOf<T = unknown>(reply: FetchedText): T | null {
  try {
    return JSON.parse(reply.text) as T;
  } catch {
    return null;
  }
}

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the answer was larger than ${maxBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * The body as text, refusing more than `maxBytes` of it.
 *
 * Read chunk by chunk rather than with `response.text()`, which would happily
 * buffer gigabytes before there was any chance to look at the size.
 */
async function readCapped(response: Response, maxBytes: number, controller: AbortController): Promise<string> {
  if (!response.body) return '';

  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new BodyTooLargeError(maxBytes);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      controller.abort();
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
