/**
 * Can this panel play a film itself? Asked of the device, because nothing
 * published answers it.
 *
 * Cisco's developer guide says of video only that "WebM and mpeg4" are
 * supported, and names no codec for a page to play; of sound it publishes a
 * setting that allows it on a Room Navigator and nothing about where it
 * comes out (docs/ROOMOS.md §9). Both decide whether a Plex stream could
 * ever be watched on the panel, and both can only be read off the engine and
 * heard in the room.
 *
 * ## Four formats, because the first answer was no
 *
 * Plex sends a browser H.264 with AAC, and a Room Navigator plays neither:
 * its Qt WebEngine is built without the licensed codecs, so the engine opens
 * the file and finds no stream in it that it can decode. What such a build
 * does carry is the royalty-free set — VP9, VP8 and AV1 for picture, Opus for
 * sound — which is what a film would have to be converted to before this
 * panel could show it. So Settings plays five seconds of each, and of H.264
 * so that the screen says where the device stands rather than a document.
 *
 * ## Two ways to play one clip
 *
 * A stream is not a file, and which of the two a film would arrive as is
 * still open: pieces fed to Media Source Extensions, or one long response
 * played from its address. So each clip is played both ways, and a format
 * that plays one way only says which. They can differ. This engine's file
 * path reads a container through FFmpeg and its stream path through parsers
 * of its own, and Qt WebEngine 6.8 built against a system FFmpeg has failed
 * to open Opus through the first (QTBUG-132762).
 *
 * For WebM the two are different files. A stream gets its picture and its
 * sound in a buffer each, as DASH feeds them, because the one file holding
 * both is refused: ffmpeg writes Opus a few milliseconds later than it
 * interleaved it, and Chromium's stream parser stops at the first block that
 * runs backwards (scripts/make-playback-clips.sh). Whatever converts a film
 * for this panel has the same muxer, so the test takes the route that will.
 *
 * Played from its address, a track the engine cannot decode is not an
 * error. It is dropped, and the rest plays: a picture with no sound, or
 * sound with no picture, and nothing for an error handler to catch. (Media
 * Source refuses such a track outright.) So what counts as played is read
 * off the counters, per track.
 *
 * ## Playing is not keeping up
 *
 * Colour bars are no work to decode. A film is, and a panel that decodes in
 * software on a small processor may show the bars and choke on the film. So
 * a format whose clip played as a stream is then given one second of 720p at
 * a film's bit rate, five times over, and the frames it dropped are counted.
 *
 * ## What it cannot tell
 *
 * Sound. An engine with nowhere to send it can decode a track and play it
 * into nothing, and report the same counters as one with a speaker; a Room
 * Navigator gives web pages no sound at all until a setting allows it
 * (docs/ROOMOS.md §9). The page says whether the track was decoded, and
 * whether the engine lists a sound output; whether it was heard is for
 * whoever is standing there.
 *
 * ## Nothing is left behind
 *
 * A media element that keeps its source keeps its decoder and its buffers,
 * on a page that lives for weeks inside a memory cap (docs/ROOMOS.md §2).
 * Every way out of an attempt — the end, a failure, the timeout, leaving the
 * screen — empties the element and revokes the buffer's address.
 */

export type FormatId = 'h264' | 'vp9' | 'vp8' | 'av1';

export interface PlaybackClip {
  /** Made by scripts/make-playback-clips.sh, served from panel/public. */
  url: string;
  /** What it holds, as an engine is asked about it. */
  type: string;
}

export interface PlaybackFormat {
  id: FormatId;
  /** The picture's codec alone: "VP9 at film rate". */
  name: string;
  /** Picture and sound: "VP9 with Opus". */
  label: string;
  /** Five seconds of colour bars and a tone in one file, played from its address. */
  file: PlaybackClip;
  /** The same as a stream is fed it: a buffer each, one clip or a track apiece. */
  stream: readonly PlaybackClip[];
  /** The picture alone, for asking about its decoder. */
  picture: string;
  /** One second at a film's bit rate, without sound; null where there is none. */
  film: PlaybackClip | null;
}

const H264_AAC: PlaybackClip = { url: '/playback-h264-aac.mp4', type: 'video/mp4; codecs="avc1.64001f, mp4a.40.2"' };
const OPUS: PlaybackClip = { url: '/playback-opus.webm', type: 'audio/webm; codecs="opus"' };

function webm(id: 'vp9' | 'vp8' | 'av1', name: string, codec: string): PlaybackFormat {
  const picture = `video/webm; codecs="${codec}"`;
  return {
    id,
    name,
    label: `${name} with Opus`,
    file: { url: `/playback-${id}-opus.webm`, type: `video/webm; codecs="${codec}, opus"` },
    stream: [{ url: `/playback-${id}.webm`, type: picture }, OPUS],
    picture,
    film: { url: `/playback-${id}-film.webm`, type: picture },
  };
}

/**
 * In the order they are played. panel/test/playback-clip.test.mjs reads each
 * type back out of its file, so the question asked of the engine is about the
 * clip that is played.
 *
 * H.264 is one fragmented MP4 either way, and has no film-rate second: a
 * Room Navigator does not play it at all, so there the second would measure
 * nothing, and it is the Navigator this test is for.
 */
export const FORMATS: readonly PlaybackFormat[] = [
  {
    id: 'h264',
    name: 'H.264',
    label: 'H.264 with AAC',
    file: H264_AAC,
    stream: [H264_AAC],
    picture: 'video/mp4; codecs="avc1.64001f"',
    film: null,
  },
  webm('vp9', 'VP9', 'vp09.00.31.08'),
  webm('vp8', 'VP8', 'vp8'),
  webm('av1', 'AV1', 'av01.0.05M.08'),
];

/** An HLS playlist. Safari plays one from its address; Chromium does not. */
const HLS_TYPE = 'application/vnd.apple.mpegurl';

/** How long every test plays for: the clip once, the film-rate second five times. */
export const PLAY_SECONDS = 5;
const FILM_REPEATS = 5;

/** What the film-rate second is, for asking whether a decoder is hardware. */
const FILM = { width: 1280, height: 720, bitrate: 2_000_000, framerate: 25 };

/** Five seconds that have not ended by now are not going to. */
const ATTEMPT_MS = 15_000;

/** How long the element has to explain a refusal before the bare fact is reported. */
const REFUSAL_GRACE_MS = 300;

export interface FormatSupport {
  /** The engine says it plays the format from a file. */
  file: boolean;
  /** Media Source Extensions take the same: what a stream needs. */
  stream: boolean;
}

export interface PlaybackSupport {
  formats: Record<FormatId, FormatSupport>;
  /** HLS straight from a playlist's address, with no library. */
  hls: boolean;
}

/** What the engine claims, without playing anything. */
export function playbackSupport(): PlaybackSupport {
  const formats = {} as Record<FormatId, FormatSupport>;
  for (const format of FORMATS) formats[format.id] = { file: false, stream: false };
  try {
    const video = document.createElement('video');
    for (const { id, file, stream } of FORMATS) {
      formats[id] = {
        file: video.canPlayType(file.type) !== '',
        stream: typeof MediaSource !== 'undefined' && stream.every((track) => MediaSource.isTypeSupported(track.type)),
      };
    }
    return { formats, hls: video.canPlayType(HLS_TYPE) !== '' };
  } catch {
    return { formats, hls: false };
  }
}

export interface PlaybackDevice {
  /**
   * Whether the engine would decode a format's picture in hardware. False is
   * software, on the panel's own processor; null where the engine does not
   * play the format or will not say.
   */
  hardware: Record<FormatId, boolean | null>;
  /**
   * Sound outputs the engine lists. Chromium on a desktop system lists what
   * it has without being asked, so none there means nothing can be heard
   * whatever is decoded. Some does not mean it can, and engines that keep the
   * list to themselves (Firefox, Safari, Android) say none regardless. null
   * where the engine will not answer at all.
   */
  outputs: number | null;
}

/** What the engine knows of the hardware under it. Never rejects. */
export async function playbackDevice(): Promise<PlaybackDevice> {
  const hardware = {} as Record<FormatId, boolean | null>;
  for (const format of FORMATS) hardware[format.id] = await decodesInHardware(format.picture);
  return { hardware, outputs: await soundOutputs() };
}

async function decodesInHardware(contentType: string): Promise<boolean | null> {
  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'media-source',
      video: { contentType, ...FILM },
    });
    // Chromium's "power efficient" is exactly this: a hardware decoder exists.
    return info.supported ? info.powerEfficient : null;
  } catch {
    return null;
  }
}

async function soundOutputs(): Promise<number | null> {
  try {
    // Absent outside a secure context, which is how a panel on plain HTTP arrives.
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audiooutput').length;
  } catch {
    return null;
  }
}

export type PlaybackPath = 'stream' | 'file';

/**
 * Why an attempt did not reach the end.
 *
 * Only `playback` says anything about the engine. A clip the server does not
 * have, or that did not arrive, is the server's and the network's; a browser
 * that wants a touch first and a test that was abandoned would fail every
 * clip after it alike, and end the run.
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
  /** Times playback stopped to wait for the decoder, once it had started. */
  stalls: number;
  /** Seconds on the clock from the first frame to the last; null if it never started. */
  took: number | null;
}

export interface FormatReport {
  format: PlaybackFormat;
  /** Fed to Media Source; null where the engine does not take the format there. */
  stream: PlaybackAttempt | null;
  /** Played from its address; null if the test ended before it got that far. */
  file: PlaybackAttempt | null;
  /** The film-rate second, where the clip played as a stream; else null. */
  film: PlaybackAttempt | null;
}

export type PlaybackStep = 'stream' | 'file' | 'film';

export interface PlaybackProgress {
  /** What is about to play. */
  format: PlaybackFormat;
  step: PlaybackStep;
  /** The formats finished so far. */
  done: readonly FormatReport[];
}

/**
 * Play every format on `video` in turn, each way, and report what happened.
 * Never rejects.
 *
 * Call it from the press itself, with nothing awaited first: the first
 * `play()` is issued before this first yields, which is what lets a browser
 * with an autoplay rule count it as the user's own, and the later ones ride
 * on that.
 */
export async function runPlaybackTest(
  video: HTMLVideoElement,
  signal: AbortSignal,
  support: PlaybackSupport = playbackSupport(),
  onProgress: (progress: PlaybackProgress) => void = () => undefined,
): Promise<FormatReport[]> {
  const done: FormatReport[] = [];
  for (const format of FORMATS) {
    const report: FormatReport = { format, stream: null, file: null, film: null };
    done.push(report);
    const before = done.slice(0, -1);

    if (support.formats[format.id].stream) {
      onProgress({ format, step: 'stream', done: before });
      report.stream = await attempt(video, 'stream', format.stream, 1, signal);
      if (ends(report.stream)) break;
    }
    if (format.film && report.stream?.completed) {
      onProgress({ format, step: 'film', done: before });
      report.film = await attempt(video, 'stream', [format.film], FILM_REPEATS, signal);
      if (ends(report.film)) break;
    }
    // Tried even where the engine says no: its reason is worth having.
    onProgress({ format, step: 'file', done: before });
    report.file = await attempt(video, 'file', [format.file], 1, signal);
    if (ends(report.file)) break;
  }
  return done;
}

/** Neither fault is about the format, and the next clip would only repeat it. */
function ends(result: PlaybackAttempt): boolean {
  return result.fault === 'blocked' || result.fault === 'stopped';
}

/** The clip itself could not be had: nothing about the engine. */
class ClipFault extends Error {}

const MISSING = 'missing from the server';
const UNREACHABLE = 'could not be downloaded';

/**
 * One go at playing `clips` on `video`: each in a Media Source buffer of its
 * own, `times` over end to end, or the first from its address.
 */
function attempt(
  video: HTMLVideoElement,
  path: PlaybackPath,
  clips: readonly PlaybackClip[],
  times: number,
  signal: AbortSignal,
): Promise<PlaybackAttempt> {
  return new Promise((resolve) => {
    const fetching = new AbortController();
    let blob: string | null = null;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let started: number | null = null;
    let stalls = 0;

    const finish = (fault: PlaybackFault | null, problem: string | null = null, detail: string | null = null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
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
        stalls,
        took: started === null ? null : (performance.now() - started) / 1000,
      };
      release(video, blob);
      resolve(out);
    };

    const onEnded = (): void => finish(null);
    const onAbort = (): void => finish('stopped', 'stopped');
    const onPlaying = (): void => {
      started ??= performance.now();
    };
    // Before the first frame every player waits. After it, waiting is the
    // decoder falling behind: all of the clip is in the buffer by then.
    const onWaiting = (): void => {
      if (started !== null) stalls += 1;
    };
    const onError = (): void => {
      const [fault, problem, detail] = describe(video.error);
      void present.then((there) => {
        // Any address the server does not know answers with the panel's own
        // page, so a missing clip arrives as a file the engine cannot play.
        // Say which, or an old backend reads as a missing codec.
        if (there === false) return finish('clip', MISSING);
        // A server that could not even be asked is a network that has gone,
        // and the engine failed on whatever part of the clip it was sent.
        // Its message is kept; its verdict on the format is not taken.
        if (there === null) return finish('clip', UNREACHABLE, detail);
        finish(fault, problem, detail);
      });
    };
    const timer = setTimeout(() => {
      const at = video.currentTime;
      // Played, and `ended` never came: a quirk, not a failure to decode.
      if (at >= PLAY_SECONDS - 0.5) finish(null);
      else finish('playback', at > 0 ? `stalled at ${at.toFixed(1)} s` : 'never started');
    }, ATTEMPT_MS);

    /** Whether the server has the clip; null if it could not be asked. Only the file path needs to. */
    let present: Promise<boolean | null> = Promise.resolve(true);

    if (signal.aborted) return finish('stopped', 'stopped');
    signal.addEventListener('abort', onAbort);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('waiting', onWaiting);

    try {
      if (path === 'stream') {
        const fetched = clips.map((clip) => fetchClip(clip.url, fetching.signal));
        // Awaited once the source opens. Until then a failure must not be an
        // unhandled rejection: it is reported below, not logged as a crash.
        for (const bytes of fetched) bytes.catch(() => undefined);
        const source = new MediaSource();
        source.addEventListener(
          'sourceopen',
          () => {
            void (async () => {
              // Every buffer before any data: a source that has started on
              // one track will not be given another.
              const buffers = clips.map((clip) => source.addSourceBuffer(clip.type));
              await Promise.all(
                buffers.map(async (buffer, track) => {
                  const data = await fetched[track]!;
                  for (let n = 0; n < times && !settled; n += 1) {
                    // Each copy starts where the last one ended. The parser
                    // is reset first, so the clip's header reads as a new one.
                    if (n > 0) {
                      buffer.abort();
                      buffer.timestampOffset = endOf(buffer);
                    }
                    await append(buffer, data);
                  }
                }),
              );
              if (!settled && source.readyState === 'open') source.endOfStream();
            })().catch((err: unknown) => {
              if (settled) return;
              if (err instanceof ClipFault) return finish('clip', err.message);
              // A refused append also fails the element, which says why where
              // the buffer does not. Its `error` event comes from another
              // thread and may be a moment behind, so it is given one.
              grace = setTimeout(() => finish('playback', 'was refused as a stream', messageOf(err)), REFUSAL_GRACE_MS);
            });
          },
          { once: true },
        );
        blob = URL.createObjectURL(source);
        video.src = blob;
      } else {
        const [clip] = clips;
        if (!clip) throw new Error('No clip to play');
        present = clipPresent(clip.url, fetching.signal);
        video.src = clip.url;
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

async function fetchClip(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(url, { signal });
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

/** Whether the server has a clip at `url`: null where the question itself failed. */
async function clipPresent(url: string, signal: AbortSignal): Promise<boolean | null> {
  try {
    return isClip(await fetch(url, { method: 'HEAD', signal }));
  } catch {
    return null;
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

/** Where the buffered media ends, in seconds. */
function endOf(buffer: SourceBuffer): number {
  const ranges = buffer.buffered;
  return ranges.length > 0 ? ranges.end(ranges.length - 1) : 0;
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

/** A media error: whose fault, a few words, and the engine's own message. */
function describe(error: MediaError | null): [fault: PlaybackFault, problem: string, detail: string | null] {
  const detail = error?.message ? error.message : null;
  switch (error?.code) {
    case 2: // MEDIA_ERR_NETWORK: the clip did not arrive, which is not the engine's doing
      return ['clip', UNREACHABLE, detail];
    case 3: // MEDIA_ERR_DECODE
      return ['playback', 'failed while decoding', detail];
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return ['playback', 'cannot be played by this engine', detail];
    default:
      return ['playback', 'failed', detail];
  }
}

function nameOf(err: unknown): string {
  return typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
}

function messageOf(err: unknown): string | null {
  return err instanceof Error && err.message ? err.message : null;
}
