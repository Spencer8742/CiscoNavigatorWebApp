import type { HermesEvent } from '@shared/protocol.ts';
import { fetchText } from '~/lib/fetch.ts';
import { logger } from '~/lib/log.ts';

const log = logger('hermes');

/**
 * Hermes Agent, spoken to over its API server's runs API.
 *
 * Hermes (Nous Research) runs on another machine on the LAN. Its API server
 * takes a bearer key that can do anything Hermes can do: run shell commands,
 * read mail, change the house. So the key lives here and never reaches a
 * panel, and the panel talks to these routes with its own token instead.
 *
 * Runs rather than chat completions, because only runs carry the parts a
 * wall panel needs beyond text: a tool approval that waits for a tap, and a
 * Stop that actually interrupts the agent. The event stream is translated to
 * `HermesEvent`s here, so the panel never parses Hermes's own wire format
 * and a change to it is fixed in one place.
 *
 * Each panel keeps one conversation. Hermes names the session when the first
 * run starts; it is remembered per panel id until "New chat" forgets it, or
 * the process restarts, which is an acceptable way for a chat to start over.
 */

export interface HermesSettings {
  url: string;
  apiKey: string;
  enabled: boolean;
}

/** Starting a run, stopping one, or answering an approval. Hermes answers fast. */
const CONTROL_TIMEOUT_MS = 15_000;
/**
 * Silence on the event stream before giving up on it. Hermes writes a
 * keepalive comment after ten seconds without events, so this is several
 * missed keepalives, not a slow model.
 */
const STREAM_IDLE_MS = 60_000;
/** Longest a single turn may stream. Agents that work for longer still finish; the panel just stops watching. */
const RUN_MAX_MS = 15 * 60_000;
/** Messages are typed on a soft keyboard or tapped from a list; this is generous. */
export const HERMES_MAX_INPUT = 4000;
/** Hermes caps previews at 500; keep the panel's copy bounded whatever it sends. */
const MAX_PREVIEW = 500;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHOICES = new Set(['once', 'session', 'always', 'deny']);

export class HermesError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = 'HermesError';
    this.status = status;
  }
}

export class HermesClient {
  readonly #cfg: HermesSettings;
  /** Panel id → Hermes session id. */
  readonly #sessions = new Map<string, string>();

  constructor(cfg: HermesSettings) {
    this.#cfg = cfg;
  }

  get enabled(): boolean {
    return this.#cfg.enabled;
  }

  /** Forget a panel's conversation, so its next message starts a new one. */
  reset(panelId: string): void {
    this.#sessions.delete(panelId);
  }

  sessionFor(panelId: string): string | null {
    return this.#sessions.get(panelId) ?? null;
  }

  /**
   * Start a run for `text` and report its events to `emit` until it ends.
   *
   * Resolves once the run has finished, failed or stopped, or the stream
   * gave out; never rejects. `signal` is the panel going away: the stream is
   * dropped but the run is left alone, because closing a screen is not
   * asking the agent to stop.
   */
  async chat(
    panelId: string,
    text: string,
    emit: (event: HermesEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.enabled) {
      emit({ type: 'error', message: 'Hermes is not set up on the server' });
      return;
    }

    let runId: string;
    try {
      runId = await this.#startRun(text, this.#sessions.get(panelId) ?? null);
    } catch (err) {
      emit({ type: 'error', message: errorText(err) });
      return;
    }
    emit({ type: 'run', runId });

    let ended = false;
    try {
      ended = await this.#follow(runId, (event) => {
        emit(event);
      }, signal);
    } catch (err) {
      if (!signal?.aborted) emit({ type: 'error', message: errorText(err) });
      ended = true;
    }

    if (!ended && !signal?.aborted) {
      emit({ type: 'error', message: 'Lost contact with Hermes before it answered' });
    }

    // Learn the session after the first run, so the next message continues
    // it. Hermes owns session ids; inventing one could collide with another
    // surface's session, which it refuses.
    if (!this.#sessions.has(panelId)) {
      const session = await this.#runSession(runId).catch(() => null);
      if (session) this.#sessions.set(panelId, session);
    }
  }

  async approve(runId: string, choice: string, requestId: string | null, generation: number | null): Promise<void> {
    if (!RUN_ID.test(runId)) throw new HermesError('Unknown run', 400);
    if (!CHOICES.has(choice)) throw new HermesError('Unknown choice', 400);
    const body: Record<string, unknown> = { choice };
    if (requestId) body['request_id'] = requestId;
    if (generation !== null) body['execution_generation'] = generation;
    await this.#post(`/v1/runs/${runId}/approval`, body);
  }

  async stop(runId: string): Promise<void> {
    if (!RUN_ID.test(runId)) throw new HermesError('Unknown run', 400);
    await this.#post(`/v1/runs/${runId}/stop`, {});
  }

  /** Whether Hermes answers at all, for Settings. */
  async ping(): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const res = await fetchText(`${this.#cfg.url}/health`, { headers: this.#headers() }, 5000);
      return res.ok;
    } catch {
      return false;
    }
  }

  #headers(json = false): Record<string, string> {
    return {
      authorization: `Bearer ${this.#cfg.apiKey}`,
      ...(json ? { 'content-type': 'application/json' } : {}),
    };
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    let res;
    try {
      res = await fetchText(
        `${this.#cfg.url}${path}`,
        { method: 'POST', headers: this.#headers(true), body: JSON.stringify(body) },
        CONTROL_TIMEOUT_MS,
      );
    } catch (err) {
      throw new HermesError(`Hermes is unreachable (${errorText(err)})`);
    }
    const parsed = parseJson(res.text);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new HermesError('Hermes refused the API key');
      if (res.status === 429) throw new HermesError('Hermes is busy; try again in a moment', 503);
      throw new HermesError(upstreamMessage(parsed) ?? `Hermes answered ${res.status}`, res.status === 409 ? 409 : 502);
    }
    return parsed;
  }

  async #startRun(text: string, sessionId: string | null): Promise<string> {
    const body = await this.#post('/v1/runs', {
      input: text,
      ...(sessionId ? { session_id: sessionId } : {}),
    });
    const runId = stringField(body, 'run_id');
    if (!runId || !RUN_ID.test(runId)) throw new HermesError('Hermes did not start the run');
    return runId;
  }

  async #runSession(runId: string): Promise<string | null> {
    const res = await fetchText(`${this.#cfg.url}/v1/runs/${runId}`, { headers: this.#headers() }, CONTROL_TIMEOUT_MS);
    if (!res.ok) return null;
    return stringField(parseJson(res.text), 'session_id');
  }

  /** Stream a run's events. True when the run reached an end. */
  async #follow(runId: string, emit: (event: HermesEvent) => void, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    const touch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(abort, STREAM_IDLE_MS);
    };
    const overall = setTimeout(abort, RUN_MAX_MS);
    touch();

    try {
      const res = await fetch(`${this.#cfg.url}/v1/runs/${runId}/events`, {
        headers: { ...this.#headers(), accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new HermesError(`Hermes answered ${res.status} for the run's events`);

      const parser = new SseParser();
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        touch();
        for (const data of parser.push(decoder.decode(value, { stream: true }))) {
          const event = translate(parseJson(data));
          if (!event) continue;
          emit(event);
          if (event.type === 'done' || event.type === 'error' || event.type === 'stopped') {
            controller.abort();
            return true;
          }
        }
      }
      return false;
    } catch (err) {
      if (controller.signal.aborted) return false;
      throw err;
    } finally {
      clearTimeout(idle);
      clearTimeout(overall);
      signal?.removeEventListener('abort', abort);
    }
  }
}

/**
 * Server-sent events, as Hermes writes them: `id:` and `data:` lines, a blank
 * line between events, and `:` comments for keepalives.
 */
export class SseParser {
  #buffer = '';
  #data: string[] = [];

  push(chunk: string): string[] {
    this.#buffer += chunk;
    const out: string[] = [];
    let nl: number;
    while ((nl = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, nl).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(nl + 1);
      if (line === '') {
        if (this.#data.length) out.push(this.#data.join('\n'));
        this.#data = [];
      } else if (line.startsWith('data:')) {
        this.#data.push(line.slice(5).replace(/^ /, ''));
      }
      // `id:`, `event:` and `:` comments carry nothing the panel needs.
    }
    return out;
  }
}

/** One Hermes run event, as the panel sees it; null for anything it does not draw. */
export function translate(raw: unknown): HermesEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  switch (e['event']) {
    case 'message.delta': {
      const text = typeof e['delta'] === 'string' ? e['delta'] : '';
      return text ? { type: 'delta', text } : null;
    }
    case 'message.interim': {
      // Commentary between tool calls. Already streamed means the deltas
      // carried it; otherwise it is the only copy.
      const text = typeof e['text'] === 'string' ? e['text'] : '';
      return text && e['already_streamed'] !== true ? { type: 'delta', text: `${text}\n\n` } : null;
    }
    case 'tool.started':
    case 'tool.completed': {
      const tool = typeof e['tool'] === 'string' ? e['tool'] : 'tool';
      return {
        type: 'tool',
        tool: tool.slice(0, 80),
        state: e['event'] === 'tool.started' ? 'started' : 'done',
        preview: typeof e['preview'] === 'string' ? e['preview'].slice(0, MAX_PREVIEW) : '',
        ...(e['error'] === true ? { error: true } : {}),
      };
    }
    case 'approval.request': {
      const choices = Array.isArray(e['choices'])
        ? e['choices'].filter((c): c is string => typeof c === 'string' && CHOICES.has(c))
        : [];
      return {
        type: 'approval',
        requestId: typeof e['request_id'] === 'string' ? e['request_id'] : null,
        generation: typeof e['execution_generation'] === 'number' ? e['execution_generation'] : null,
        command: typeof e['command'] === 'string' ? e['command'].slice(0, 2000) : '',
        description: typeof e['description'] === 'string' ? e['description'].slice(0, 2000) : '',
        choices: choices.length ? choices : ['once', 'deny'],
      };
    }
    case 'approval.responded':
      return { type: 'approved', choice: typeof e['choice'] === 'string' ? e['choice'] : '' };
    case 'run.completed':
      return { type: 'done', text: typeof e['output'] === 'string' ? e['output'] : '' };
    case 'run.failed':
      return { type: 'error', message: typeof e['error'] === 'string' && e['error'] ? e['error'] : 'Hermes could not finish' };
    case 'run.cancelled':
    case 'run.interrupted':
      return { type: 'stopped' };
    default:
      return null;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function stringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object') return null;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === 'string' && v ? v : null;
}

/** OpenAI-style `{ error: { message } }`, which Hermes uses for its refusals. */
function upstreamMessage(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const error = (value as Record<string, unknown>)['error'];
  if (typeof error === 'string') return error.slice(0, 300);
  return stringField(error, 'message')?.slice(0, 300) ?? null;
}

function errorText(err: unknown): string {
  if (err instanceof HermesError) return err.message;
  const message = err instanceof Error ? err.message : String(err);
  log.warn(`Hermes request failed: ${message}`);
  return message;
}
