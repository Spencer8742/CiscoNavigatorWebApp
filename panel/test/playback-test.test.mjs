import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Settings → Video playback, with the engine played by stand-ins.
 *
 * What a real engine does with the clip is the one thing only a device can
 * say, and is not tested here. What is: which way the clip is tried, that a
 * failure is put down to the right cause — a server without the clip is not
 * a missing codec — and that every way out leaves the element empty. That
 * last one is the wall's concern: a media element that keeps its source
 * keeps a decoder, on a page that runs for weeks (docs/ROOMOS.md §2).
 */

const bundle = await build({
  entryPoints: [new URL('../src/media/playback-test.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { runPlaybackTest, playbackSupport, CLIP_URL, CLIP_TYPE } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

class FakeVideo extends EventTarget {
  src = '';
  currentTime = 0;
  videoWidth = 0;
  videoHeight = 0;
  muted = true;
  volume = 0;
  error = null;
  webkitAudioDecodedByteCount = 0;
  frames = 0;
  dropped = 0;
  /** What was played, in order, and how often the element was emptied. */
  played = [];
  emptied = 0;
  refusePlay = null;

  play() {
    this.played.push(this.src);
    if (this.refusePlay) return Promise.reject(Object.assign(new Error('refused'), { name: this.refusePlay }));
    return new Promise(() => {});
  }
  pause() {}
  removeAttribute(name) {
    if (name === 'src') this.src = '';
  }
  load() {
    this.emptied += 1;
    this.currentTime = 0;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.frames = 0;
    this.webkitAudioDecodedByteCount = 0;
  }
  getVideoPlaybackQuality() {
    return { totalVideoFrames: this.frames, droppedVideoFrames: this.dropped };
  }

  /** Play the clip through, as an engine that can. */
  playThrough() {
    this.currentTime = 5.08;
    this.videoWidth = 1280;
    this.videoHeight = 720;
    this.frames = 125;
    this.webkitAudioDecodedByteCount = 40_000;
    this.dispatchEvent(new Event('ended'));
  }
  fail(code, message = '') {
    this.error = { code, message };
    this.dispatchEvent(new Event('error'));
  }
}

class FakeSourceBuffer extends EventTarget {
  appended = [];
  constructor(type) {
    super();
    this.type = type;
  }
  appendBuffer(bytes) {
    this.appended.push(bytes);
    queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
  }
}

/** Install the browser globals the module reaches for, and undo it after. */
function engine(t, { clip = 'video/mp4' } = {}) {
  const sources = [];
  class FakeMediaSource extends EventTarget {
    static isTypeSupported = (type) => type === CLIP_TYPE;
    readyState = 'closed';
    buffers = [];
    constructor() {
      super();
      sources.push(this);
    }
    addSourceBuffer(type) {
      const buffer = new FakeSourceBuffer(type);
      this.buffers.push(buffer);
      return buffer;
    }
    endOfStream() {
      this.readyState = 'ended';
    }
    open() {
      this.readyState = 'open';
      this.dispatchEvent(new Event('sourceopen'));
    }
  }

  const requests = [];
  const revoked = [];
  const saved = {
    MediaSource: globalThis.MediaSource,
    fetch: globalThis.fetch,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
  };
  globalThis.MediaSource = FakeMediaSource;
  globalThis.fetch = async (url, init = {}) => {
    requests.push(`${init.method ?? 'GET'} ${url}`);
    // The real server answers an address it does not know with the panel's
    // own page, and a 200 — which is why the type is what gets checked.
    const body = init.method === 'HEAD' ? null : clip === 'video/mp4' ? new Uint8Array(64) : '<!doctype html>';
    return new Response(body, { status: 200, headers: { 'content-type': clip } });
  };
  URL.createObjectURL = () => `blob:panel/${sources.length}`;
  URL.revokeObjectURL = (url) => revoked.push(url);
  t.after(() => {
    globalThis.MediaSource = saved.MediaSource;
    globalThis.fetch = saved.fetch;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
  });
  return { sources, requests, revoked };
}

/** Let promises and microtasks run until `ready()` holds. */
async function until(ready, what) {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never happened: ${what}`);
}

const STREAM = { file: true, stream: true, hls: false };
const FILE_ONLY = { file: true, stream: false, hls: false };

test('a clip that plays as a stream is the answer, and nothing stays attached', async (t) => {
  const { sources, revoked } = engine(t);
  const video = new FakeVideo();
  const done = runPlaybackTest(video, new AbortController().signal, STREAM);

  // Issued before the function first yields: a browser with an autoplay rule
  // only counts a play() made inside the press as the user's own.
  assert.deepEqual(video.played, ['blob:panel/1']);
  assert.equal(video.muted, false);
  assert.equal(video.volume, 1);

  sources[0].open();
  await until(() => sources[0].readyState === 'ended', 'the clip appended and the stream ended');
  assert.equal(sources[0].buffers[0].type, CLIP_TYPE);
  assert.equal(sources[0].buffers[0].appended.length, 1);
  video.playThrough();

  const { result, streamProblem } = await done;
  assert.equal(streamProblem, null);
  assert.deepEqual(result, {
    path: 'stream',
    completed: true,
    fault: null,
    problem: null,
    detail: null,
    reached: 5.08,
    width: 1280,
    height: 720,
    frames: 125,
    dropped: 0,
    audioBytes: 40_000,
  });

  assert.equal(video.src, '', 'the element keeps no source');
  assert.equal(video.emptied, 1);
  assert.deepEqual(revoked, ['blob:panel/1']);
});

test('a stream the engine fails on is tried again as a file, and says so', async (t) => {
  const { sources } = engine(t);
  const video = new FakeVideo();
  const done = runPlaybackTest(video, new AbortController().signal, STREAM);

  sources[0].open();
  await until(() => sources[0].readyState === 'ended', 'the clip appended');
  video.fail(3, 'PIPELINE_ERROR_DECODE');

  await until(() => video.played.length === 2, 'the file attempt');
  assert.equal(video.played[1], CLIP_URL);
  video.playThrough();

  const { result, streamProblem } = await done;
  assert.equal(result.path, 'file');
  assert.equal(result.completed, true);
  assert.equal(streamProblem, 'PIPELINE_ERROR_DECODE');
  assert.equal(video.emptied, 2, 'emptied after each attempt');
});

test('without Media Source the clip is played from its address', async (t) => {
  const { sources, requests } = engine(t);
  const video = new FakeVideo();
  const done = runPlaybackTest(video, new AbortController().signal, FILE_ONLY);

  assert.deepEqual(video.played, [CLIP_URL]);
  video.playThrough();

  const { result, streamProblem } = await done;
  assert.equal(result.path, 'file');
  assert.equal(result.completed, true);
  assert.equal(streamProblem, null);
  assert.equal(sources.length, 0);
  assert.deepEqual(requests, [`HEAD ${CLIP_URL}`], 'the clip itself is left to the element');
});

test('a server without the clip is not reported as a missing codec', async (t) => {
  await t.test('as a stream', async (t) => {
    const { sources } = engine(t, { clip: 'text/html; charset=utf-8' });
    const video = new FakeVideo();
    const done = runPlaybackTest(video, new AbortController().signal, STREAM);
    sources[0].open();

    const { result } = await done;
    assert.equal(result.fault, 'clip');
    assert.equal(result.problem, 'missing from the server');
    assert.equal(video.played.length, 1, 'the file would be the same page; it is not tried');
    assert.equal(video.emptied, 1);
  });

  await t.test('as a file', async (t) => {
    engine(t, { clip: 'text/html; charset=utf-8' });
    const video = new FakeVideo();
    const done = runPlaybackTest(video, new AbortController().signal, FILE_ONLY);
    // What an engine makes of the panel's own page served as a video.
    video.fail(4, 'DEMUXER_ERROR_COULD_NOT_OPEN');

    const { result } = await done;
    assert.equal(result.fault, 'clip');
    assert.equal(result.problem, 'missing from the server');
    assert.equal(result.detail, null);
  });
});

test('a clip the engine cannot play says what the engine said', async (t) => {
  engine(t);
  const video = new FakeVideo();
  const done = runPlaybackTest(video, new AbortController().signal, FILE_ONLY);
  video.fail(4, 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS');

  const { result } = await done;
  assert.equal(result.completed, false);
  assert.equal(result.fault, 'playback');
  assert.equal(result.problem, 'cannot be played by this engine');
  assert.equal(result.detail, 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS');
  assert.equal(video.emptied, 1);
});

test('a browser that wants a touch first is told apart from a failure', async (t) => {
  engine(t);
  const video = new FakeVideo();
  video.refusePlay = 'NotAllowedError';

  const { result, streamProblem } = await runPlaybackTest(video, new AbortController().signal, STREAM);
  assert.equal(result.fault, 'blocked');
  assert.equal(result.path, 'stream');
  assert.equal(streamProblem, null);
  assert.equal(video.played.length, 1, 'the file would be refused the same way');
  assert.equal(video.emptied, 1);
});

test('leaving mid-clip stops it and frees the element', async (t) => {
  const { sources, revoked } = engine(t);
  const video = new FakeVideo();
  const leaving = new AbortController();
  const done = runPlaybackTest(video, leaving.signal, STREAM);
  sources[0].open();
  await until(() => sources[0].readyState === 'ended', 'the clip appended');

  leaving.abort();
  const { result } = await done;
  assert.equal(result.fault, 'stopped');
  assert.equal(video.src, '');
  assert.equal(video.emptied, 1);
  assert.deepEqual(revoked, ['blob:panel/1']);
  assert.equal(video.played.length, 1, 'and nothing is started afterwards');
});

test('a clip that stops moving is a stall, not a button that never comes back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  engine(t);
  const video = new FakeVideo();
  const done = runPlaybackTest(video, new AbortController().signal, FILE_ONLY);

  video.currentTime = 2.34;
  t.mock.timers.tick(15_000);

  const { result } = await done;
  assert.equal(result.completed, false);
  assert.equal(result.fault, 'playback');
  assert.equal(result.problem, 'stalled at 2.3 s');
  assert.equal(result.reached, 2.34);
  assert.equal(video.emptied, 1);
});

test('what the engine claims is read without playing anything', async (t) => {
  engine(t);
  const savedDocument = globalThis.document;
  t.after(() => {
    globalThis.document = savedDocument;
  });
  const asked = [];
  const answers = (table) => {
    globalThis.document = {
      createElement: (tag) => {
        assert.equal(tag, 'video');
        return { canPlayType: (type) => (asked.push(type), table[type] ?? '') };
      },
    };
  };

  answers({ [CLIP_TYPE]: 'probably' });
  assert.deepEqual(playbackSupport(), { file: true, stream: true, hls: false });
  assert.deepEqual(asked, [CLIP_TYPE, 'application/vnd.apple.mpegurl']);

  // An engine built without the codecs, and without Media Source at all.
  answers({ 'application/vnd.apple.mpegurl': 'maybe' });
  delete globalThis.MediaSource;
  assert.deepEqual(playbackSupport(), { file: false, stream: false, hls: true });

  // No document to ask is "no", not a throw on the Settings screen.
  globalThis.document = undefined;
  assert.deepEqual(playbackSupport(), { file: false, stream: false, hls: false });
});
