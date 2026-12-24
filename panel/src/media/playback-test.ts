/**
 * Can this panel play a film itself? Asked of the device, because nothing
 * published answers it.
 *
 * Cisco says the RoomOS web engine supports "standard video codecs", names
 * none, and says nothing at all about whether a web page on a Room Navigator
 * reaches a speaker (docs/ROOMOS.md §9). Both decide whether a Plex stream
 * could ever be watched on the panel, and both can only be read off the
 * engine and heard in the room. So Settings plays five seconds of exactly
 * what Plex's transcoder would send — H.264 with AAC — and reports what the
 * engine did with it.
 *
 * ## Two ways to play one clip
 *
 * A stream is not a file. Plex serves a browser HLS, which this engine does
 * not play natively, so a player library would feed it segments through
 * Media Source Extensions. The clip is a fragmented MP4 for that reason: it
 * is appended to a Media Source buffer whole, which is the path a stream
 * takes, and only if that fails is it played from its address like a file.
 * Which of the two worked is the result, as much as whether either did.
 *
 * ## What it cannot tell
 *
 * Sound. An engine with its output muted decodes the track and plays it into
 * nothing, and reports the same counters as one with a speaker. The page
 * says whether the track was decoded; whether it was heard is for whoever is
 * standing there.
 *
 * ## Nothing is left behind
 *
 * A media element that keeps its source keeps its decoder and its buffers,
 * on a page that lives for weeks inside a memory cap (docs/ROOMOS.md §2).
 * Every way out of an attempt — the end, a failure, the timeout, leaving the
 * screen — empties the element and revokes the buffer's address.
 */

/** Made by scripts/make-playback-clip.sh, served from panel/public. */
export const CLIP_URL = '/playback-test.mp4';

/**
 * What the clip is, as an engine is asked about it: H.264 High@3.1 with
 * AAC-LC, in MP4. panel/test/playback-clip.test.mjs reads these back out of
 * the file, so the question asked is about the clip that is played.
 */
export const CLIP_TYPE = 'video/mp4; codecs="avc1.64001f, mp4a.40.2"';

/** An HLS playlist. Safari plays one from its address; Chromium 102 does not. */
const HLS_TYPE = 'application/vnd.apple.mpegurl';

const CLIP_SECONDS = 5;

/** A five second clip that has not ended by now is not going to. */
const ATTEMPT_MS = 15_000;

export interface PlaybackSupport {
  /** The engine says it plays H.264 with AAC from a file. */
  file: boolean;
  /** Media Source Extensions take the same: what a streaming library needs. */
  stream: boolean;
  /** HLS straight from a playlist's address, with no library. */
  hls: boolean;
}

/** What the engine claims, without playing anything. */
export function playbackSupport(): PlaybackSupport {
  try {
    const video = document.createElement('video');
    return {
      file: video.canPlayType(CLIP_TYPE) !== '',
      stream: typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(CLIP_TYPE),
      hls: video.canPlayType(HLS_TYPE) !== '',
    };
  } catch {
    return { file: false, stream: false, hls: false };
  }
}

export type PlaybackPath = 'stream' | 'file';

/**
 * Why an attempt did not reach the end.
 *
 * Only `playback` says anything about the engine, and so only that is worth
 * trying the other way: a clip the server does not have, a browser that
 * wants a touch first and a test that was abandoned fail both ways alike.
 */
export type PlaybackFault = 'clip' | 'blocked' | 'stopped' | 'playback';

export interface PlaybackAttempt {
  path: PlaybackPath;
  /** Played to the end. */
  completed: boolean;
  fault: PlaybackFault | null;
  /** The fault in a few words, for a row. */
  problem: string | null;
  /** The engine's own account of it, where it gave one. */
  detail: string | null;
  /** How far playback got, in seconds. */
  reached: number;
  width: number;
  height: number;
  /** Frames presented and dropped; null where the engine keeps no count. */
  frames: number | null;
  dropped: number | null;
  /** Bytes of sound decoded; null outside Chromium, which is the only counter. */
  audioBytes: number | null;
}

export interface PlaybackReport {
  /** The attempt that counts: the stream, or the file tried after it failed. */
  result: PlaybackAttempt;
  /** Why the stream failed, when the file was tried because it did. */
  streamProblem: string | null;
}

/**
 * Play the clip on `video` and report what happened. Never rejects.
 *
 * Call it from the press itself, with nothing awaited first: `play()` is
 * issued before this first yields, which is what lets a browser with an
 * autoplay rule count it as the user's own.
 */
export async function runPlaybackTest(
  video: HTMLVideoElement,
  signal: AbortSignal,
  support: PlaybackSupport = playbackSupport(),
): Promise<PlaybackReport> {
  if (!support.stream) return { result: await attempt(video, 'file', signal), streamProblem: null };
  const stream = await attempt(video, 'stream', signal);
  if (stream.fault !== 'playback') return { result: stream, streamProblem: null };
  const file = await attempt(video, 'file', signal);
  return { result: file, streamProblem: stream.detail ?? stream.problem };
}

/** The clip itself could not be had: nothing about the engine. */
class ClipFault extends Error {}

const MISSING = 'missing from the server';
const UNREACHABLE = 'could not be downloaded';

function attempt(video: HTMLVideoElement, path: PlaybackPath, signal: AbortSignal): Promise<PlaybackAttempt> {
  return new Promise((resolve) => {
    const fetching = new AbortController();
    let blob: string | null = null;
    let settled = false;

    const finish = (fault: PlaybackFault | null, problem: string | null = null, detail: string | null = null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      fetching.abort();
      // Read before the element is emptied: that zeroes every one of these.
      const out: PlaybackAttempt = {
        path,
        completed: fault === null,
        fault,
        problem,
        detail,
        reached: video.currentTime,
        width: video.videoWidth,
        height: video.videoHeight,
        ...counters(video),
      };
      release(video, blob);
      resolve(out);
    };

    const onEnded = (): void => finish(null);
    const onAbort = (): void => finish('stopped', 'stopped');
    const onError = (): void => {
      const [problem, detail] = describe(video.error);
      // Any address the server does not know answers with the panel's own
      // page, so a missing clip arrives as a file the engine cannot play.
      // Say which, or an old backend reads as a missing codec.
      void present.then((there) => (there ? finish('playback', problem, detail) : finish('clip', MISSING)));
    };
    const timer = setTimeout(() => {
      const at = video.currentTime;
      // Played, and `ended` never came: a quirk, not a failure to decode.
      if (at >= CLIP_SECONDS - 0.5) finish(null);
      else finish('playback', at > 0 ? `stalled at ${at.toFixed(1)} s` : 'never started');
    }, ATTEMPT_MS);

    /** Whether the server has the clip. Only the file path needs to ask. */
    let present: Promise<boolean> = Promise.resolve(true);

    if (signal.aborted) return finish('stopped', 'stopped');
    signal.addEventListener('abort', onAbort);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);

    try {
      if (path === 'stream') {
        const clip = fetchClip(fetching.signal);
        // Awaited once the source opens. Until then a failure must not be an
        // unhandled rejection: it is reported below, not logged as a crash.
        clip.catch(() => undefined);
        const source = new MediaSource();
        source.addEventListener(
          'sourceopen',
          () => {
            void (async () => {
              const buffer = source.addSourceBuffer(CLIP_TYPE);
              const bytes = await clip;
              if (settled) return;
              await append(buffer, bytes);
              if (!settled && source.readyState === 'open') source.endOfStream();
            })().catch((err: unknown) => {
              if (err instanceof ClipFault) finish('clip', err.message);
              else finish('playback', 'was refused as a stream', messageOf(err));
            });
          },
          { once: true },
        );
        blob = URL.createObjectURL(source);
        video.src = blob;
      } else {
        present = clipPresent(fetching.signal);
        video.src = CLIP_URL;
      }

      video.muted = false;
      video.volume = 1;
      void video.play().catch((err: unknown) => {
        // AbortError is the element being emptied by `finish`, and an
        // unplayable source also arrives as an `error` event with more to
        // say. Only the autoplay rule is reported from here.
        if (nameOf(err) !== 'NotAllowedError') return;
        finish('blocked', 'blocked by the browser', 'This browser plays sound only from a touch. Press the button again.');
      });
    } catch (err) {
      finish('playback', 'could not be started', messageOf(err));
    }
  });
}

async function fetchClip(signal: AbortSignal): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(CLIP_URL, { signal });
  } catch {
    throw new ClipFault(UNREACHABLE);
  }
  if (!isClip(res)) throw new ClipFault(MISSING);
  try {
    return await res.arrayBuffer();
  } catch {
    throw new ClipFault(UNREACHABLE);
  }
}

/** A failed request is no evidence either way; the media error then stands. */
async function clipPresent(signal: AbortSignal): Promise<boolean> {
  try {
    return isClip(await fetch(CLIP_URL, { method: 'HEAD', signal }));
  } catch {
    return true;
  }
}

function isClip(res: Response): boolean {
  return res.ok && (res.headers.get('content-type') ?? '').startsWith('video/');
}

function append(buffer: SourceBuffer, bytes: ArrayBuffer): Promise<void> {
  return new Promise((resolve, reject) => {
    // A refused append fires `error` and then `updateend`; the first settles it.
    buffer.addEventListener('error', () => reject(new Error('The engine refused the stream data')), { once: true });
    buffer.addEventListener('updateend', () => resolve(), { once: true });
    buffer.appendBuffer(bytes);
  });
}

/** Free the decoder and the buffers. Without a source, `load()` is how. */
function release(video: HTMLVideoElement, blob: string | null): void {
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // An element already torn down has nothing left to free.
  }
  if (blob) URL.revokeObjectURL(blob);
}

function counters(video: HTMLVideoElement): Pick<PlaybackAttempt, 'frames' | 'dropped' | 'audioBytes'> {
  // Chromium's own counters: the only source for decoded sound, and the
  // fallback for frames on an engine without getVideoPlaybackQuality.
  const own = video as HTMLVideoElement & {
    webkitDecodedFrameCount?: unknown;
    webkitDroppedFrameCount?: unknown;
    webkitAudioDecodedByteCount?: unknown;
  };
  let frames = countOf(own.webkitDecodedFrameCount);
  let dropped = countOf(own.webkitDroppedFrameCount);
  try {
    if (typeof video.getVideoPlaybackQuality === 'function') {
      const quality = video.getVideoPlaybackQuality();
      frames = countOf(quality.totalVideoFrames);
      dropped = countOf(quality.droppedVideoFrames);
    }
  } catch {
    // The legacy counters stand.
  }
  return { frames, dropped, audioBytes: countOf(own.webkitAudioDecodedByteCount) };
}

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A media error, as a few words and the engine's own message. */
function describe(error: MediaError | null): [problem: string, detail: string | null] {
  const detail = error?.message ? error.message : null;
  switch (error?.code) {
    case 2: // MEDIA_ERR_NETWORK
      return [UNREACHABLE, detail];
    case 3: // MEDIA_ERR_DECODE
      return ['failed while decoding', detail];
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return ['cannot be played by this engine', detail];
    default:
      return ['failed', detail];
  }
}

function nameOf(err: unknown): string {
  return typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
}

function messageOf(err: unknown): string | null {
  return err instanceof Error && err.message ? err.message : null;
}
