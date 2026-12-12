import { WebSocket } from 'ws';
import { Backoff } from '@shared/backoff.ts';
import { logger } from '~/lib/log.ts';
import type { Env } from '~/env.ts';
import type { HaEntityEvent, HaIncoming, HaPipelineEvent } from '~/ha/protocol.ts';
import type { AssistResult } from '@shared/protocol.ts';

const log = logger('ha');

/**
 * The single WebSocket connection to Home Assistant.
 *
 * One connection for the whole house, held by the backend, shared by every
 * panel. That is the point of the design: panels connect and disconnect
 * freely (RoomOS restarts the web view daily) without ever renegotiating with
 * Home Assistant, and the token stays in this process.
 *
 * Connection sequence, per HA's documented protocol:
 *
 *   HA  → { "type": "auth_required" }
 *   us  → { "type": "auth", "access_token": … }
 *   HA  → { "type": "auth_ok" }
 *   us  → { "id": 1, "type": "supported_features",
 *           "features": { "coalesce_messages": 1 } }
 *   us  → { "id": 2, "type": "subscribe_entities" }
 *   HA  → { "id": 2, "type": "event", "event": { "a": { …all states… } } }
 *
 * `coalesce_messages` matters more than it looks: a scene that switches
 * twenty lights arrives as ONE frame instead of twenty, which is twenty times
 * fewer parse-and-fan-out cycles during exactly the burst that would
 * otherwise be visible as jank on the panel.
 */

export type HaLinkState = 'connected' | 'connecting' | 'disconnected';

export interface HaClientEvents {
  onEntityEvent(event: HaEntityEvent): void;
  onStateChange(state: HaLinkState): void;
  /** Fired when a fresh subscription is about to replace the whole world. */
  onResubscribe(): void;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPipeline {
  resolve(result: AssistResult): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  pcm: Buffer;
  sampleRate: number;
  binaryHandlerId: number | null;
  sentAudio: boolean;
  streaming: boolean;
  audioQueue: Buffer[];
  audioEnded: boolean;
  inputText: string | null;
  sttText: string | null;
  intentOutput: unknown;
  ttsUrl: string | null;
  conversationId: string | null;
}

export interface AssistPipelineStream {
  result: Promise<AssistResult>;
  write(chunk: Buffer): boolean;
  end(): boolean;
  cancel(): void;
}

export class AssistPipelineError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null) {
    super(message);
    this.name = 'AssistPipelineError';
    this.code = code;
  }
}

/** A service call that hasn't come back in this long is not coming back. */
const CALL_TIMEOUT_MS = 10_000;
/**
 * Longer, for calls whose answer we actually need.
 *
 * A `light.turn_on` that has not returned in ten seconds has failed. A
 * a library query against a cold streaming provider genuinely can
 * take longer than that and still succeed, and timing it out would show an
 * error on a screen that was about to fill with albums.
 */
const RESPONSE_TIMEOUT_MS = 25_000;
const PIPELINE_TIMEOUT_MS = 45_000;
const WAKE_WORD_TIMEOUT_MS = 120_000;
const WAKE_PIPELINE_TIMEOUT_MS = 150_000;
const MAX_QUEUED_STREAM_BYTES = 16_000 * 2 * 3;
/** Application-level ping interval — catches half-open sockets. */
const PING_INTERVAL_MS = 30_000;
const PING_TIMEOUT_MS = 10_000;
/**
 * A rejected token will be rejected again in 500 ms. Retrying on the normal
 * curve would mean hammering HA's auth path forever and burying the one log
 * line that explains the problem.
 */
const AUTH_FAILURE_RETRY_MS = 300_000;

export interface HaClientOptions {
  /** Overridable for tests: how long to wait after Home Assistant rejects the token. */
  authRetryMs?: number;
}

export class HaClient {
  readonly #env: Env['ha'];
  readonly #events: HaClientEvents;
  readonly #backoff = new Backoff({ baseMs: 500, maxMs: 30_000 });
  readonly #authRetryMs: number;

  #ws: WebSocket | null = null;
  #state: HaLinkState = 'disconnected';
  #closed = false;
  /**
   * Home Assistant rejected the token, and has not accepted one since.
   *
   * The socket's 'close' arrives after `auth_invalid`, and it is the close
   * handler that schedules the next attempt. Without this it scheduled it on
   * the ordinary backoff curve — which `auth_ok` never resets, because it
   * never comes — and a revoked token was retried every 15 to 30 seconds,
   * forever. Home Assistant counts every one of those as a failed login, and
   * with `ip_ban_enabled` it bans the address: the whole backend, locked out
   * by its own retries. Cleared by the next `auth_ok`.
   */
  #authRejected = false;

  /** HA requires ids to be monotonically increasing per connection. */
  #seq = 0;
  #subscriptionId = 0;
  #pending = new Map<number, Pending>();
  #pipelines = new Map<number, PendingPipeline>();

  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #pongTimer: ReturnType<typeof setTimeout> | undefined;

  #lastMessageAt: number | null = null;

  constructor(env: Env['ha'], events: HaClientEvents, options: HaClientOptions = {}) {
    this.#env = env;
    this.#events = events;
    this.#authRetryMs = options.authRetryMs ?? AUTH_FAILURE_RETRY_MS;
  }

  get state(): HaLinkState {
    return this.#state;
  }

  get lastMessageAt(): number | null {
    return this.#lastMessageAt;
  }

  start(): void {
    if (!this.#env.enabled) {
      log.warn('Home Assistant is not configured — client not started');
      return;
    }
    this.#closed = false;
    this.#authRejected = false;
    this.#open();
  }

  stop(): void {
    this.#closed = true;
    clearTimeout(this.#reconnectTimer);
    this.#clearTimers();
    this.#failPending(new Error('client stopped'));
    this.#ws?.close();
    this.#ws = null;
    this.#setState('disconnected');
  }

  /* ── Connection ────────────────────────────────────────────────────────*/

  #open(): void {
    if (this.#closed) return;

    const url = this.#wsUrl();
    this.#setState('connecting');
    log.debug(`Connecting to ${url}`);

    let ws: WebSocket;
    try {
      ws = new WebSocket(url, {
        // Opt-out only, and warned about at boot. Prefer mounting the CA.
        rejectUnauthorized: !this.#env.insecureTls,
        handshakeTimeout: 10_000,
      });
    } catch (err) {
      log.error('Failed to create WebSocket:', err);
      this.#scheduleReconnect();
      return;
    }

    this.#ws = ws;
    this.#seq = 0;

    ws.on('open', () => {
      log.debug('Socket open, waiting for auth_required');
    });

    ws.on('message', (data) => {
      this.#lastMessageAt = Date.now();
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        log.warn('Received unparseable frame from Home Assistant');
        return;
      }

      // With coalesce_messages enabled, HA batches several messages into a
      // single JSON array. Without this branch everything after the first
      // burst is silently dropped — and it only shows up under load, which
      // is the worst possible time to discover it.
      if (Array.isArray(parsed)) {
        for (const msg of parsed) this.#handle(msg);
      } else {
        this.#handle(parsed);
      }
    });

    ws.on('close', (code) => {
      if (ws !== this.#ws) return; // stale socket we already replaced
      this.#ws = null;
      this.#clearTimers();
      this.#failPending(new Error('connection closed'));
      this.#setState(this.#closed ? 'disconnected' : 'connecting');
      if (this.#closed) return;
      if (this.#authRejected) {
        // Already explained, loudly, when the token was refused. The next
        // try waits the long delay, not the reconnect curve.
        this.#scheduleReconnect(this.#authRetryMs);
        return;
      }
      log.warn(`Connection closed (code ${code}) — reconnecting`);
      this.#scheduleReconnect();
    });

    ws.on('error', (err) => {
      // 'close' always follows, and that is where reconnection happens.
      // Logged at debug because a down HA produces one of these per attempt
      // and they would otherwise drown the log during an outage.
      log.debug('Socket error:', err.message);
    });
  }

  #wsUrl(): string {
    const base = this.#env.url.replace(/^http/, 'ws');
    return `${base}/api/websocket`;
  }

  #scheduleReconnect(delayMs?: number): void {
    if (this.#closed) return;
    clearTimeout(this.#reconnectTimer);
    const delay = delayMs ?? this.#backoff.next();
    log.debug(`Reconnecting in ${delay}ms (attempt ${this.#backoff.attempt})`);
    this.#reconnectTimer = setTimeout(() => this.#open(), delay);
  }

  #setState(next: HaLinkState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#events.onStateChange(next);
  }

  /* ── Message handling ──────────────────────────────────────────────────*/

  #handle(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null || !('type' in raw)) return;
    const msg = raw as HaIncoming;

    switch (msg.type) {
      case 'auth_required':
        this.#send({ type: 'auth', access_token: this.#env.token });
        break;

      case 'auth_ok': {
        const version = 'ha_version' in msg ? msg.ha_version : 'unknown';
        log.info(`Authenticated with Home Assistant ${version}`);
        this.#afterAuth();
        break;
      }

      case 'auth_invalid': {
        const detail = 'message' in msg && msg.message ? msg.message : 'no reason given';
        log.error(
          `Home Assistant rejected the access token (${detail}). ` +
            `Check HA_TOKEN. Retrying in ${describeDelay(this.#authRetryMs)} — a bad token ` +
            'will not fix itself, and retrying faster would only bury this message ' +
            '(and can get this backend IP-banned by Home Assistant).',
        );
        // Recorded BEFORE closing, so the close handler keeps this delay
        // rather than replacing it with the backoff curve.
        this.#authRejected = true;
        this.#ws?.close();
        this.#scheduleReconnect(this.#authRetryMs);
        break;
      }

      case 'event':
        if (this.#pipelines.has(msg.id)) {
          this.#handlePipelineEvent(msg.id, msg.event);
        } else if ('event' in msg && msg.id === this.#subscriptionId) {
          this.#events.onEntityEvent(msg.event as HaEntityEvent);
        }
        break;

      case 'pong':
        clearTimeout(this.#pongTimer);
        this.#pongTimer = undefined;
        break;

      case 'result': {
        if (!('id' in msg)) break;
        const pipeline = this.#pipelines.get(msg.id);
        if (pipeline) {
          if (!msg.success) {
            const error = msg.error;
            this.#finishPipeline(
              msg.id,
              new Error(error ? `${error.code}: ${error.message}` : 'Assist pipeline failed'),
            );
          }
          break;
        }
        const pending = this.#pending.get(msg.id);
        if (!pending) break;
        this.#pending.delete(msg.id);
        clearTimeout(pending.timer);

        if (msg.success) {
          pending.resolve(msg.result);
        } else {
          const error = msg.error;
          pending.reject(new Error(error ? `${error.code}: ${error.message}` : 'call failed'));
        }
        break;
      }

      default:
        // HA sends message types we don't subscribe to; ignoring them is
        // correct, not an error.
        break;
    }
  }

  #afterAuth(): void {
    // Must be id 1 and the first message after auth, per the protocol.
    this.#send({
      id: this.#nextId(),
      type: 'supported_features',
      features: { coalesce_messages: 1 },
    });

    // Tell the store the world is about to be replaced wholesale, so it can
    // diff the incoming snapshot against what it already had and send panels
    // only what actually changed while the link was down — rather than a
    // full repaint of every card.
    this.#events.onResubscribe();

    this.#subscriptionId = this.#nextId();
    this.#send({ id: this.#subscriptionId, type: 'subscribe_entities' });

    this.#setState('connected');
    // The token works again: a later drop goes back to the ordinary curve.
    this.#authRejected = false;
    this.#backoff.reset();
    this.#startPing();
  }

  /* ── Liveness ──────────────────────────────────────────────────────────*/

  #startPing(): void {
    clearInterval(this.#pingTimer);
    this.#pingTimer = setInterval(() => {
      if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return;
      this.#send({ id: this.#nextId(), type: 'ping' });

      if (this.#pongTimer) return;
      this.#pongTimer = setTimeout(() => {
        this.#pongTimer = undefined;
        // No pong. The socket is dead even though the OS still thinks it is
        // open — a Wi-Fi roam or an AP reboot does exactly this, and TCP can
        // take minutes to notice.
        log.warn('Home Assistant did not answer a ping — reconnecting');
        this.#ws?.terminate();
      }, PING_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  #clearTimers(): void {
    clearInterval(this.#pingTimer);
    clearTimeout(this.#pongTimer);
    this.#pingTimer = undefined;
    this.#pongTimer = undefined;
  }

  /* ── Sending ───────────────────────────────────────────────────────────*/

  #nextId(): number {
    this.#seq += 1;
    return this.#seq;
  }

  #send(msg: Record<string, unknown>): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.#ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      log.warn('Send failed:', err);
      return false;
    }
  }

  #sendBinary(data: Buffer): boolean {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.#ws.send(data);
      return true;
    } catch (err) {
      log.warn('Binary send failed:', err);
      return false;
    }
  }

  /**
   * Call a service and wait for Home Assistant's result.
   *
   * The panel does not wait for this — it has already updated optimistically
   * and the authoritative state arrives on the subscription. We await it here
   * only so a genuine failure (a bad service, an unavailable device) can be
   * surfaced as a toast rather than vanishing.
   */
  callService(
    domain: string,
    service: string,
    /** Undefined for a service that acts on no entity, like wake_on_lan. */
    entityId: string | undefined,
    data?: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#state !== 'connected') {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const id = this.#nextId();
      const sent = this.#send({
        id,
        type: 'call_service',
        domain,
        service,
        ...(entityId ? { target: { entity_id: entityId } } : {}),
        ...(data && Object.keys(data).length > 0 ? { service_data: data } : {}),
      });

      if (!sent) {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('Home Assistant did not respond'));
      }, CALL_TIMEOUT_MS);

      this.#pending.set(id, { resolve, reject, timer });
    });
  }

  /**
   * Call a service that RETURNS something, and hand back what it returned.
   *
   * Home Assistant only includes a service's response when the caller opts in
   * with `return_response`, and refuses the call outright if you ask a service
   * that has nothing to say. So this is a separate method rather than a flag
   * on `callService`: the two are not interchangeable and mixing them up
   * produces a confusing error from HA rather than a missing field.
   *
   * The result envelope is `{ context, response }` — the response is what the
   * service itself built.
   */
  async callWithResponse(
    domain: string,
    service: string,
    target: { entity_id: string } | Record<string, never>,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    const result = await this.#request(
      {
        type: 'call_service',
        domain,
        service,
        ...(Object.keys(target).length > 0 ? { target } : {}),
        service_data: data,
        return_response: true,
      },
      RESPONSE_TIMEOUT_MS,
    );

    if (result && typeof result === 'object' && 'response' in result) {
      return (result as { response: unknown }).response;
    }
    return result;
  }

  /**
   * Send an arbitrary WebSocket command and wait for its result.
   *
   * Used for registry lookups, which are plain commands rather than service
   * calls. Not exposed to panels — the callers are all in this process.
   */
  command(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    return this.#request({ type, ...payload }, CALL_TIMEOUT_MS);
  }

  async processConversation(input: {
    text: string;
    language?: string;
    agentId?: string;
    conversationId?: string;
  }): Promise<AssistResult> {
    const text = input.text.trim();
    const result = await this.#request(
      {
        type: 'conversation/process',
        text,
        ...(input.language ? { language: input.language } : {}),
        ...(input.agentId ? { agent_id: input.agentId } : {}),
        ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      },
      RESPONSE_TIMEOUT_MS,
    );

    return normalizeAssistResult(text, result);
  }

  processAssistText(input: {
    text: string;
    conversationId?: string;
  }): Promise<AssistResult> {
    const text = input.text.trim();
    return new Promise((resolve, reject) => {
      if (this.#state !== 'connected') {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const id = this.#nextId();
      const timer = setTimeout(() => {
        this.#pipelines.delete(id);
        reject(new Error('Assist did not respond'));
      }, PIPELINE_TIMEOUT_MS);

      this.#pipelines.set(id, {
        resolve,
        reject,
        timer,
        pcm: Buffer.alloc(0),
        sampleRate: 0,
        binaryHandlerId: null,
        sentAudio: true,
        streaming: false,
        audioQueue: [],
        audioEnded: false,
        inputText: text,
        sttText: null,
        intentOutput: null,
        ttsUrl: null,
        conversationId: input.conversationId ?? null,
      });

      const sent = this.#send({
        id,
        type: 'assist_pipeline/run',
        start_stage: 'intent',
        end_stage: 'tts',
        input: { text },
        ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
        timeout: PIPELINE_TIMEOUT_MS / 1000,
      });

      if (!sent) {
        clearTimeout(timer);
        this.#pipelines.delete(id);
        reject(new Error('Home Assistant is not connected'));
      }
    });
  }

  processAssistAudio(input: {
    pcm: Buffer;
    sampleRate: number;
    conversationId?: string;
  }): Promise<AssistResult> {
    return this.#processAssistAudio(input, 'tts');
  }

  async transcribeAssistAudio(input: {
    pcm: Buffer;
    sampleRate: number;
  }): Promise<string> {
    const result = await this.#processAssistAudio(input, 'stt');
    return result.text.trim();
  }

  #processAssistAudio(
    input: {
      pcm: Buffer;
      sampleRate: number;
      conversationId?: string;
    },
    endStage: 'stt' | 'tts',
  ): Promise<AssistResult> {
    return new Promise((resolve, reject) => {
      if (this.#state !== 'connected') {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const id = this.#nextId();
      const timer = setTimeout(() => {
        this.#pipelines.delete(id);
        reject(new Error('Assist did not respond'));
      }, PIPELINE_TIMEOUT_MS);

      this.#pipelines.set(id, {
        resolve,
        reject,
        timer,
        pcm: input.pcm,
        sampleRate: input.sampleRate,
        binaryHandlerId: null,
        sentAudio: false,
        streaming: false,
        audioQueue: [],
        audioEnded: false,
        inputText: null,
        sttText: null,
        intentOutput: null,
        ttsUrl: null,
        conversationId: input.conversationId ?? null,
      });

      const sent = this.#send({
        id,
        type: 'assist_pipeline/run',
        start_stage: 'stt',
        end_stage: endStage,
        input: { sample_rate: input.sampleRate },
        ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
        timeout: PIPELINE_TIMEOUT_MS / 1000,
      });

      if (!sent) {
        clearTimeout(timer);
        this.#pipelines.delete(id);
        reject(new Error('Home Assistant is not connected'));
      }
    });
  }

  startAssistWake(input: {
    sampleRate: number;
    conversationId?: string;
  }): AssistPipelineStream {
    let resolveResult!: (result: AssistResult) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<AssistResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    if (this.#state !== 'connected') {
      rejectResult(new Error('Home Assistant is not connected'));
      return {
        result,
        write: () => false,
        end: () => false,
        cancel: () => undefined,
      };
    }

    const id = this.#nextId();
    const timer = setTimeout(() => {
      this.#pipelines.delete(id);
      rejectResult(new Error('Assist did not respond'));
    }, WAKE_PIPELINE_TIMEOUT_MS);

    this.#pipelines.set(id, {
      resolve: resolveResult,
      reject: rejectResult,
      timer,
      pcm: Buffer.alloc(0),
      sampleRate: input.sampleRate,
      binaryHandlerId: null,
      sentAudio: false,
      streaming: true,
      audioQueue: [],
      audioEnded: false,
      inputText: null,
      sttText: null,
      intentOutput: null,
      ttsUrl: null,
      conversationId: input.conversationId ?? null,
    });

    const sent = this.#send({
      id,
      type: 'assist_pipeline/run',
      start_stage: 'wake_word',
      end_stage: 'tts',
      input: {
        sample_rate: input.sampleRate,
        timeout: WAKE_WORD_TIMEOUT_MS / 1000,
        noise_suppression_level: 2,
        auto_gain_dbfs: 31,
        volume_multiplier: 2,
      },
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      timeout: WAKE_PIPELINE_TIMEOUT_MS / 1000,
    });

    if (!sent) {
      clearTimeout(timer);
      this.#pipelines.delete(id);
      rejectResult(new Error('Home Assistant is not connected'));
    }

    return {
      result,
      write: (chunk) => this.#writeStreamingPipelineAudio(id, chunk),
      end: () => this.#endStreamingPipelineAudio(id),
      cancel: () => this.#finishPipeline(id, new Error('Wake listener closed')),
    };
  }

  #handlePipelineEvent(id: number, raw: HaEntityEvent | HaPipelineEvent): void {
    const pending = this.#pipelines.get(id);
    if (!pending) return;
    const event = objectOf(raw);
    const type = stringOf(event?.['type']);
    const data = objectOf(event?.['data']);

    if (type === 'run-start') {
      const runner = objectOf(data?.['runner_data']);
      const handler = numberOf(runner?.['stt_binary_handler_id']);
      if (handler !== null && handler >= 0 && handler <= 255) {
        pending.binaryHandlerId = handler;
        if (pending.streaming) this.#flushStreamingPipelineAudio(id, pending);
      }
      return;
    }

    if (type === 'stt-start') {
      if (pending.pcm.length > 0) this.#sendPipelineAudio(id, pending);
      return;
    }

    if (type === 'stt-end') {
      const output = objectOf(data?.['stt_output']);
      pending.sttText = stringOf(output?.['text']);
      return;
    }

    if (type === 'intent-end') {
      pending.intentOutput = data?.['intent_output'] ?? null;
      const output = objectOf(pending.intentOutput);
      pending.conversationId =
        stringOf(output?.['conversation_id']) ??
        pending.conversationId;
      return;
    }

    if (type === 'tts-end') {
      const output = objectOf(data?.['tts_output']) ?? data;
      pending.ttsUrl = stringOf(output?.['url']) ?? pending.ttsUrl;
      return;
    }

    if (type === 'error') {
      const code = stringOf(data?.['code']);
      this.#finishPipeline(
        id,
        new AssistPipelineError(stringOf(data?.['message']) ?? 'Assist failed', code),
      );
      return;
    }

    if (type === 'run-end') {
      const spoken = pending.sttText ?? pending.inputText ?? 'Voice command';
      const result = normalizeAssistResult(spoken, pending.intentOutput ?? {});
      this.#finishPipeline(id, null, {
        ...result,
        text: spoken,
        audioUrl: pending.ttsUrl,
        conversationId: result.conversationId ?? pending.conversationId,
      });
    }
  }

  #sendPipelineAudio(id: number, pending: PendingPipeline): void {
    if (pending.sentAudio) return;
    const handler = pending.binaryHandlerId;
    if (handler === null) {
      this.#finishPipeline(id, new Error('Home Assistant did not provide an audio handler'));
      return;
    }

    pending.sentAudio = true;
    const chunkSize = 8192;
    for (let offset = 0; offset < pending.pcm.length; offset += chunkSize) {
      const chunk = pending.pcm.subarray(offset, offset + chunkSize);
      if (!this.#sendPipelineAudioChunk(handler, chunk)) {
        this.#finishPipeline(id, new Error('Home Assistant is not connected'));
        return;
      }
    }
    this.#sendBinary(Buffer.from([handler]));
  }

  #writeStreamingPipelineAudio(id: number, chunk: Buffer): boolean {
    const pending = this.#pipelines.get(id);
    if (!pending || !pending.streaming || pending.audioEnded) return false;
    if (chunk.length === 0) return true;

    const handler = pending.binaryHandlerId;
    if (handler === null) {
      const queued = pending.audioQueue.reduce((total, item) => total + item.length, 0);
      if (queued + chunk.length > MAX_QUEUED_STREAM_BYTES) {
        this.#finishPipeline(id, new Error('Assist audio stream could not start'));
        return false;
      }
      pending.audioQueue.push(Buffer.from(chunk));
      return true;
    }

    if (!this.#sendPipelineAudioChunk(handler, chunk)) {
      this.#finishPipeline(id, new Error('Home Assistant is not connected'));
      return false;
    }
    return true;
  }

  #endStreamingPipelineAudio(id: number): boolean {
    const pending = this.#pipelines.get(id);
    if (!pending || !pending.streaming || pending.audioEnded) return false;
    pending.audioEnded = true;
    const handler = pending.binaryHandlerId;
    if (handler === null) return true;
    return this.#sendBinary(Buffer.from([handler]));
  }

  #flushStreamingPipelineAudio(id: number, pending: PendingPipeline): void {
    const handler = pending.binaryHandlerId;
    if (handler === null) return;
    const queued = pending.audioQueue.splice(0);
    for (const chunk of queued) {
      if (!this.#sendPipelineAudioChunk(handler, chunk)) {
        this.#finishPipeline(id, new Error('Home Assistant is not connected'));
        return;
      }
    }
    if (pending.audioEnded) this.#sendBinary(Buffer.from([handler]));
  }

  #sendPipelineAudioChunk(handler: number, chunk: Buffer): boolean {
    return this.#sendBinary(Buffer.concat([Buffer.from([handler]), chunk]));
  }

  #finishPipeline(id: number, error: Error | null, result?: AssistResult): void {
    const pending = this.#pipelines.get(id);
    if (!pending) return;
    this.#pipelines.delete(id);
    clearTimeout(pending.timer);
    if (error) {
      pending.reject(error);
      return;
    }
    pending.resolve(result ?? normalizeAssistResult(pending.sttText ?? pending.inputText ?? 'Voice command', pending.intentOutput));
  }

  #request(msg: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#state !== 'connected') {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const id = this.#nextId();
      if (!this.#send({ id, ...msg })) {
        reject(new Error('Home Assistant is not connected'));
        return;
      }

      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('Home Assistant did not respond'));
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });
    });
  }

  #failPending(error: Error): void {
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const [, pending] of this.#pipelines) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pipelines.clear();
  }
}

function normalizeAssistResult(text: string, raw: unknown): AssistResult {
  const result = objectOf(raw);
  const response = objectOf(result?.['response']);
  const speech = objectOf(response?.['speech']);
  const plain = objectOf(speech?.['plain']);

  const speechText =
    stringOf(plain?.['speech']) ??
    stringOf(speech?.['speech']) ??
    stringOf(response?.['speech']) ??
    null;

  const responseType = stringOf(response?.['response_type']);
  const conversationId =
    stringOf(result?.['conversation_id']) ??
    stringOf(response?.['conversation_id']) ??
    null;

  const data = objectOf(response?.['data']);
  const success = inferAssistSuccess(responseType, data);
  const normalizedSpeech = normalizeAssistSpeech(speechText, responseType, data);

  return {
    text,
    speech: normalizedSpeech,
    conversationId,
    responseType,
    success,
  };
}

function normalizeAssistSpeech(
  speech: string | null,
  responseType: string | null,
  data: Record<string, unknown> | null,
): string | null {
  if (responseType !== 'error') return speech;

  const fallback =
    stringOf(data?.['message']) ??
    stringOf(data?.['error']) ??
    stringOf(data?.['code']) ??
    null;
  if (fallback && !/^unknown$/i.test(fallback)) return fallback;
  if (!speech || /^error:? unknown$/i.test(speech)) {
    return 'Home Assistant returned an unknown Assist error';
  }
  return speech;
}

function inferAssistSuccess(responseType: string | null, data: Record<string, unknown> | null): boolean {
  if (responseType === 'error') return false;
  const failed = data?.['failed'];
  return !(Array.isArray(failed) && failed.length > 0);
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `300000` → `5 minutes`, for a log line somebody has to act on. */
function describeDelay(ms: number): string {
  if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000);
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}
