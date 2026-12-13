import type { HermesEvent } from '@shared/protocol.ts';
import { authHeaders, getPanelId } from '~/net/auth.ts';

/**
 * The backend's Hermes routes (server/src/hermes/client.ts).
 *
 * Plain fetch rather than the socket: an answer streams for as long as the
 * agent works, sometimes minutes, and the socket is shared with everything
 * else on the panel. The reply is newline-delimited JSON, read as it comes.
 */

function url(path: string): string {
  const panel = getPanelId();
  return `/api/hermes/${path}${panel ? `?panel=${encodeURIComponent(panel)}` : ''}`;
}

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(url(path), {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function errorOf(res: Response, fallback: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return new Error(typeof body?.error === 'string' ? body.error : fallback);
}

/** Split a byte stream into NDJSON values. Exported for tests. */
export class LineReader {
  #buffer = '';

  push(chunk: string): unknown[] {
    this.#buffer += chunk;
    const out: unknown[] = [];
    let nl: number;
    while ((nl = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn or foreign line is skipped, not fatal.
      }
    }
    return out;
  }
}

/**
 * Send a message and report each event until the run ends.
 *
 * Always finishes with a terminal event (`done`, `error` or `stopped`), even
 * when the connection drops, so the screen never stays "thinking".
 */
export async function chatWithHermes(
  text: string,
  onEvent: (event: HermesEvent) => void,
): Promise<void> {
  let ended = false;
  const emit = (event: HermesEvent): void => {
    if (event.type === 'done' || event.type === 'error' || event.type === 'stopped') ended = true;
    onEvent(event);
  };

  try {
    const res = await post('chat', { text });
    if (!res.ok || !res.body) throw await errorOf(res, 'Hermes did not respond');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const lines = new LineReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of lines.push(decoder.decode(value, { stream: true }))) {
        if (event && typeof event === 'object' && typeof (event as { type?: unknown }).type === 'string') {
          emit(event as HermesEvent);
        }
      }
    }
  } catch (err) {
    if (!ended) emit({ type: 'error', message: err instanceof Error ? err.message : 'Hermes did not respond' });
    return;
  }
  if (!ended) emit({ type: 'error', message: 'Lost contact with Hermes before it answered' });
}

export async function answerHermesApproval(
  runId: string,
  choice: string,
  requestId: string | null,
  generation: number | null,
): Promise<void> {
  const res = await post('approval', { runId, choice, requestId, generation });
  if (!res.ok) throw await errorOf(res, 'Hermes did not take the answer');
}

export async function stopHermes(runId: string): Promise<void> {
  const res = await post('stop', { runId });
  if (!res.ok) throw await errorOf(res, 'Hermes did not stop');
}

export async function resetHermes(): Promise<void> {
  const res = await post('reset', {});
  if (!res.ok) throw await errorOf(res, 'Could not start a new chat');
}
