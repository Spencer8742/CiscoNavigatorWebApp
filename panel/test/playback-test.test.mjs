import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * Settings → Video playback, with the engine played by stand-ins.
 *
 * What a real engine does with a clip is the one thing only a device can
 * say, and is not tested here. What is: which formats are tried and which
 * way, how a stream is fed, that a failure is put down to the right cause —
 * a server without the clip is not a missing codec — and that every way out
 * leaves nothing behind: no source on the element, no listener, no timer, no
 * download. That last one is the wall's concern: a media element that keeps
 * its source keeps a decoder, on a page that runs for weeks
 * (docs/ROOMOS.md §2).
 *
 * The stand-ins keep the rules a real engine keeps, because the feed is only
 * right if it keeps them too: a buffer does one thing at a time and answers
 * on a later task, a source takes no new buffer once it has data, a stream
 * cannot be ended mid-append, and a `play()` is rejected when its source
 * fails or is taken away.
 */

const bundle = await build({
  entryPoints: [new URL('../src/media/playback-test.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { runPlaybackTest, playbackSupport, playbackDevice, FORMATS } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const [H264, VP9, VP8, AV1] = FORMATS;
const OPUS = 'audio/webm; codecs="opus"';
const NO_STREAMS = 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS: FFmpegDemuxer: no supported streams';
const BACKWARDS = 'CHUNK_DEMUXER_ERROR_APPEND_FAILED: Got a block with a timecode before the previous block.';

/** The stand-ins' own clock, which a test that mocks or counts timers must not catch. */
const realSetTimeout = globalThis.setTimeout;

function named(name, message = name) {
  return Object.assign(new Error(message), { name });
}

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
  /** Called with each source as it is played: the engine's cue. */
  onPlay = null;
  #pending = null;
  #held = new Map();

  addEventListener(type, fn, options) {
    if (!this.#held.has(type)) this.#held.set(type, new Set());
    this.#held.get(type).add(fn);
    super.addEventListener(type, fn, options);
  }
  removeEventListener(type, fn, options) {
    this.#held.get(type)?.delete(fn);
    super.removeEventListener(type, fn, options);
  }
  /** Listeners added and not yet taken off again. */
  get listening() {
    let held = 0;
    for (const fns of this.#held.values()) held += fns.size;
    return held;
  }

  play() {
    this.played.push(this.src);
    if (this.refusePlay) return Promise.reject(named(this.refusePlay));
    this.onPlay?.(this.src);
    return new Promise((resolve, reject) => {
      this.#pending = { resolve, reject };
    });
  }
  #settle(how, value) {
    const pending = this.#pending;
    this.#pending = null;
    pending?.[how](value);
  }
  pause() {}
  removeAttribute(name) {
    if (name === 'src') this.src = '';
  }
  load() {
    // Emptying an element rejects a play() still waiting on it.
    this.#settle('reject', named('AbortError'));
    this.emptied += 1;
    this.currentTime = 0;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.frames = 0;
    this.dropped = 0;
    this.webkitAudioDecodedByteCount = 0;
    this.error = null;
  }
  getVideoPlaybackQuality() {
    return { totalVideoFrames: this.frames, droppedVideoFrames: this.dropped };
  }

  /** Play to the end, as an engine that can. */
  playThrough({ sound = true, dropped = 0 } = {}) {
    this.#settle('resolve');
    this.dispatchEvent(new Event('playing'));
    this.currentTime = 5.008;
    this.videoWidth = 1280;
    this.videoHeight = 720;
    this.frames = 125;
    this.dropped = dropped;
    this.webkitAudioDecodedByteCount = sound ? 40_000 : 0;
    this.dispatchEvent(new Event('ended'));
  }
  fail(code, message = '') {
    this.error = { code, message };
    this.dispatchEvent(new Event('error'));
    // A source the engine cannot play also fails the play() made on it.
    this.#settle('reject', named('NotSupportedError'));
  }
}

class FakeSourceBuffer extends EventTarget {
  /** Where each append was placed on the timeline. */
  appended = [];
  resets = 0;
  updating = false;
  /** True to refuse data and say nothing; a string for what the element then says. */
  refuse = false;
  /** Called as an append begins, while the buffer is still busy with it. */
  onAppend = null;
  #offset = 0;
  constructor(source, type) {
    super();
    this.source = source;
    this.type = type;
  }
  get timestampOffset() {
    return this.#offset;
  }
  set timestampOffset(value) {
    if (this.updating) throw named('InvalidStateError', 'timestampOffset set during an append');
    this.#offset = value;
  }
  /** Every clip here lasts a second, so the timeline grows by one each time. */
  get buffered() {
    const end = this.appended.length ? this.appended[this.appended.length - 1] + 1 : 0;
    return { length: this.appended.length ? 1 : 0, end: () => end };
  }
  abort() {
    if (this.source.readyState !== 'open') throw named('InvalidStateError', 'abort() on a source that is not open');
    // A real one would drop the append under way. Nothing here should need it to.
    if (this.updating) throw named('InvalidStateError', 'abort() during an append');
    this.resets += 1;
  }
  appendBuffer() {
    if (this.updating) throw named('InvalidStateError', 'appendBuffer() during an append');
    if (this.source.readyState !== 'open') throw named('InvalidStateError', 'appendBuffer() on a source that is not open');
    this.updating = true;
    const at = this.#offset;
    this.onAppend?.(this);
    // On a later task, as an engine's parser answers: never within the caller's own turn.
    setImmediate(() => {
      this.updating = false;
      if (this.refuse) {
        this.source.refuse(this.refuse);
        this.dispatchEvent(new Event('error'));
      } else {
        this.appended.push(at);
        this.source.fed = true;
      }
      this.dispatchEvent(new Event('updateend'));
    });
  }
}

/**
 * Install the browser globals the module reaches for, and undo it after.
 *
 * With `plays`, the engine runs itself: each source the element is given is
 * opened, fed, and then played through or failed as `plays` says — true, or
 * the engine's message for why not. Without it, the test drives.
 *
 * `missing` is a server that has never heard of the address, `unreachable` a
 * request that fails, `cutOff` a download that breaks off part-way, `delay`
 * how long an answer takes (milliseconds, a promise to wait on, or Infinity
 * for never), `refuses` a buffer that will not take its data, and
 * `appending` a look at each buffer as it starts on an append.
 */
function engine(
  t,
  {
    missing = () => false,
    unreachable = () => false,
    cutOff = () => false,
    delay = () => 0,
    refuses = () => false,
    appending = null,
    plays = null,
    video = new FakeVideo(),
  } = {},
) {
  const sources = [];
  class FakeMediaSource extends EventTarget {
    static isTypeSupported = () => true;
    readyState = 'closed';
    buffers = [];
    url = null;
    /** Some buffer has taken data: the engine has counted the tracks. */
    fed = false;
    refused = false;
    constructor() {
      super();
      sources.push(this);
    }
    addSourceBuffer(type) {
      if (this.readyState !== 'open') throw named('InvalidStateError', 'addSourceBuffer() on a source that is not open');
      if (this.fed) throw named('QuotaExceededError', 'addSourceBuffer() after data was appended');
      const buffer = new FakeSourceBuffer(this, type);
      buffer.refuse = refuses(type);
      buffer.onAppend = appending;
      this.buffers.push(buffer);
      return buffer;
    }
    endOfStream() {
      if (this.readyState !== 'open') throw named('InvalidStateError', 'endOfStream() on a source that is not open');
      if (this.buffers.some((b) => b.updating)) throw named('InvalidStateError', 'endOfStream() during an append');
      this.readyState = 'ended';
    }
    open() {
      this.readyState = 'open';
      this.dispatchEvent(new Event('sourceopen'));
    }
    /** A refused append ends the stream. The element says why a moment later, if the engine says at all. */
    refuse(reason) {
      this.refused = true;
      this.readyState = 'ended';
      if (typeof reason !== 'string') return;
      realSetTimeout(() => {
        if (video.src === this.url) video.fail(3, reason);
      }, 5);
    }
  }

  const requests = [];
  const cancelled = [];
  const revoked = [];
  const saved = {
    MediaSource: globalThis.MediaSource,
    fetch: globalThis.fetch,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
  };
  globalThis.MediaSource = FakeMediaSource;
  globalThis.fetch = (url, init = {}) => {
    const method = init.method ?? 'GET';
    const request = `${method} ${url}`;
    requests.push(request);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        cancelled.push(request);
        reject(named('AbortError'));
      };
      if (init.signal?.aborted) return cancel();
      init.signal?.addEventListener('abort', cancel, { once: true });
      const answer = () => {
        if (init.signal?.aborted) return;
        init.signal?.removeEventListener('abort', cancel);
        if (unreachable(url, method)) return reject(new TypeError('Failed to fetch'));
        // The real server answers an address it does not know with the panel's
        // own page, and a 200 — which is why the type is what gets checked.
        const type = missing(url) ? 'text/html; charset=utf-8' : url.endsWith('.mp4') ? 'video/mp4' : 'video/webm';
        let body = method === 'HEAD' ? null : missing(url) ? '<!doctype html>' : new Uint8Array(64);
        // The headers arrive and the rest does not.
        if (body && cutOff(url)) body = new ReadableStream({ start: (c) => c.error(new TypeError('network error')) });
        resolve(new Response(body, { status: 200, headers: { 'content-type': type } }));
      };
      const wait = delay(url, method);
      if (wait === Infinity) return;
      if (typeof wait === 'object') void wait.then(answer);
      else if (wait > 0) realSetTimeout(answer, wait);
      else setImmediate(answer);
    });
  };
  URL.createObjectURL = (source) => (source.url = `blob:panel/${sources.length}`);
  URL.revokeObjectURL = (url) => revoked.push(url);
  t.after(() => {
    globalThis.MediaSource = saved.MediaSource;
    globalThis.fetch = saved.fetch;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
  });

  if (plays) {
    video.onPlay = (src) => {
      void (async () => {
        await tick();
        let what = { path: 'file', url: src };
        if (src.startsWith('blob:')) {
          const source = sources.find((s) => s.url === src);
          source.open();
          // Fed, or given up on: the attempt empties the element when it ends.
          await until(() => source.readyState === 'ended' || video.src !== src, `${src} fed`);
          // A refused stream is the engine's to report, and `refuse` has seen to it.
          if (source.refused) return;
          what = { path: 'stream', types: source.buffers.map((b) => b.type) };
        }
        if (video.src !== src) return;
        const answer = plays(what);
        if (answer === true) video.playThrough();
        else if (typeof answer === 'object') video.fail(answer.code, answer.message);
        else video.fail(what.path === 'stream' ? 3 : 4, answer);
      })();
    };
  }
  return { video, sources, requests, cancelled, revoked };
}

/** The timers the code under test holds: armed, and neither fired nor cleared. */
function watchTimers(t) {
  const live = new Set();
  const saved = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = saved.set(() => {
      live.delete(id);
      fn(...args);
    }, ms);
    live.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    live.delete(id);
    saved.clear(id);
  };
  t.after(() => {
    globalThis.setTimeout = saved.set;
    globalThis.clearTimeout = saved.clear;
  });
  return live;
}

/** A signal to leave by, and the listeners it has been given and not relieved of. */
function leavable() {
  const controller = new AbortController();
  const { signal } = controller;
  const held = new Set();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, fn, options) => {
    held.add(fn);
    add(type, fn, options);
  };
  signal.removeEventListener = (type, fn, options) => {
    held.delete(fn);
    remove(type, fn, options);
  };
  return { leave: () => controller.abort(), signal, held };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Let promises, microtasks and real timers run until `ready()` holds. By the
 * clock rather than a count of turns, so a busy machine only makes it slow.
 */
async function until(ready, what) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (ready()) return;
    await tick();
  }
  assert.fail(`never happened: ${what}`);
}

function support(each = { file: true, stream: true }, over = {}) {
  const formats = {};
  for (const format of FORMATS) formats[format.id] = over[format.id] ?? each;
  return { formats, hls: false };
}

const STREAM = support();
const FILE_ONLY = support({ file: true, stream: false });
/** A Room Navigator: Qt WebEngine built without the licensed codecs. */
const NAVIGATOR = support(undefined, { h264: { file: false, stream: false } });

const playsAll = () => true;
/** What that build does with each: no stream in the MP4 it can decode. */
const playsOpenOnly = (what) => (what.url === H264.file.url ? NO_STREAMS : true);

test('every format is played in turn, as a stream is fed and from its address', async (t) => {
  const timers = watchTimers(t);
  const { signal, held } = leavable();
  const { video, sources, revoked, requests, cancelled } = engine(t, {
    plays: playsAll,
    // The sound arrives only once the picture is in its buffer. A feed that
    // adds each buffer as its own clip comes in is refused the second one.
    delay: (url) => {
      if (url !== '/playback-opus.webm') return 0;
      const mine = sources.length;
      return until(() => sources[mine]?.fed, 'the picture appended before the sound arrives');
    },
  });
  const steps = [];
  const done = runPlaybackTest(video, signal, STREAM, (step) =>
    steps.push(`${step.format.id} ${step.step} after ${step.done.length}`),
  );

  // Issued before the function first yields: a browser with an autoplay rule
  // only counts a play() made inside the press as the user's own.
  assert.deepEqual(video.played, ['blob:panel/1']);
  assert.equal(video.muted, false);
  assert.equal(video.volume, 1);

  const reports = await done;
  assert.deepEqual(
    reports.map((r) => [r.format.id, r.stream.completed, r.film?.completed ?? null, r.file.completed]),
    [
      ['h264', true, null, true],
      ['vp9', true, true, true],
      ['vp8', true, true, true],
      ['av1', true, true, true],
    ],
  );
  assert.deepEqual(steps, [
    'h264 stream after 0',
    'h264 file after 0',
    'vp9 stream after 1',
    'vp9 film after 1',
    'vp9 file after 1',
    'vp8 stream after 2',
    'vp8 film after 2',
    'vp8 file after 2',
    'av1 stream after 3',
    'av1 film after 3',
    'av1 file after 3',
  ]);

  // MP4 holds both tracks in one buffer; WebM gets one each, and all three
  // formats share the one sound track.
  assert.deepEqual(
    sources.map((s) => s.buffers.map((b) => b.type)),
    [
      [H264.file.type],
      [VP9.picture, OPUS],
      [VP9.picture],
      [VP8.picture, OPUS],
      [VP8.picture],
      [AV1.picture, OPUS],
      [AV1.picture],
    ],
  );
  assert.ok(sources.every((s) => s.readyState === 'ended' && s.buffers.every((b) => b.appended.length > 0)));
  assert.equal(requests.filter((r) => r === 'GET /playback-opus.webm').length, 3);
  assert.ok(requests.includes('GET /playback-vp9.webm') && requests.includes('GET /playback-vp9-film.webm'));
  // The whole WebM is only ever handed to the element, which fetches it itself.
  for (const format of [VP9, VP8, AV1]) {
    assert.ok(requests.includes(`HEAD ${format.file.url}`) && !requests.includes(`GET ${format.file.url}`), format.file.url);
    assert.ok(video.played.includes(format.file.url));
  }

  const { stream, file, film } = reports[1];
  assert.equal(typeof stream.took, 'number');
  assert.deepEqual(
    { ...stream, took: null },
    {
      path: 'stream',
      completed: true,
      fault: null,
      problem: null,
      detail: null,
      reached: 5.008,
      width: 1280,
      height: 720,
      frames: 125,
      dropped: 0,
      audioBytes: 40_000,
      stalls: 0,
      took: null,
    },
  );
  assert.equal(file.path, 'file');
  assert.equal(film.path, 'stream');

  assert.equal(video.src, '', 'the element keeps no source');
  assert.equal(video.played.length, 11, 'seven streams and four files');
  assert.equal(video.emptied, 11, 'emptied after each');
  assert.deepEqual(revoked, sources.map((_, i) => `blob:panel/${i + 1}`));
  assert.equal(video.listening, 0, 'nor any listener');
  assert.equal(held.size, 0, 'nor one on the signal it could be left by');
  assert.equal(timers.size, 0, 'and no timer is left running');
  assert.deepEqual(cancelled, [], 'nothing was still downloading');
});

test('the film-rate second is appended five times, end to end', async (t) => {
  const { video, sources } = engine(t, { plays: playsAll });
  await runPlaybackTest(video, new AbortController().signal, STREAM);

  const [clip, sound] = sources[1].buffers;
  assert.deepEqual(clip.appended, [0], 'the clip itself once');
  assert.deepEqual(sound.appended, [0]);
  assert.equal(clip.resets, 0);

  const [film] = sources[2].buffers;
  assert.deepEqual(film.appended, [0, 1, 2, 3, 4], 'each copy where the last one ended');
  assert.equal(film.resets, 4, 'the parser is reset before each copy after the first');
  assert.equal(sources[2].readyState, 'ended');
});

test('an engine without H.264 says why, and the open formats still play', async (t) => {
  const { video, sources } = engine(t, {
    plays: playsOpenOnly,
    // The server says the clip is there only after the engine has failed it
    // and rejected the play() made on it: a rejection that is not the
    // autoplay rule must not be taken for one in the meantime.
    delay: (url, method) =>
      method === 'HEAD' && url === H264.file.url ? until(() => video.error !== null, 'the engine failed the clip').then(tick) : 0,
  });
  const reports = await runPlaybackTest(video, new AbortController().signal, NAVIGATOR);

  const [h264, ...open] = reports;
  assert.equal(video.played[0], H264.file.url, 'tried from its address even though the engine said no');
  assert.equal(h264.stream, null, 'not offered to Media Source, which said it would not take it');
  assert.equal(h264.file.completed, false);
  assert.equal(h264.file.fault, 'playback');
  assert.equal(h264.file.problem, 'cannot be played by this engine');
  assert.equal(h264.file.detail, NO_STREAMS);
  assert.equal(h264.film, null);

  assert.deepEqual(open.map((r) => r.format.id), ['vp9', 'vp8', 'av1']);
  assert.ok(open.every((r) => r.stream.completed && r.film.completed && r.file.completed));
  assert.equal(sources.length, 6, 'a clip and a film-rate second for each of the three');
});

test('a format that fails one way is still played the other, and each says its own', async (t) => {
  await t.test('a stream the element fails', async (t) => {
    const { video } = engine(t, {
      plays: (what) => (what.path === 'stream' && what.types.includes(VP9.picture) ? BACKWARDS : true),
    });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    const vp9 = reports[1];
    assert.equal(vp9.stream.completed, false);
    assert.equal(vp9.stream.fault, 'playback');
    assert.equal(vp9.stream.problem, 'failed while decoding');
    assert.equal(vp9.stream.detail, BACKWARDS);
    assert.equal(vp9.film, null, 'the film-rate second is a stream: not tried where a stream failed');
    assert.equal(vp9.file.completed, true, 'the whole clip, from its address');
    assert.equal(reports[2].film.completed, true, 'and the next format is none the worse');
    assert.equal(video.emptied, video.played.length, 'emptied after each attempt');
  });

  await t.test('a file the engine cannot open, where its stream path can', async (t) => {
    const { video } = engine(t, {
      plays: (what) => (what.path === 'file' && what.url.endsWith('.webm') ? NO_STREAMS : true),
    });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    for (const report of reports.slice(1)) {
      assert.equal(report.stream.completed, true);
      assert.equal(report.film.completed, true);
      assert.equal(report.file.completed, false);
      assert.equal(report.file.detail, NO_STREAMS);
    }
  });
});

test('a buffer that refuses its data: the element is given a moment to say why', async (t) => {
  await t.test('and says, which is what gets reported', async (t) => {
    const timers = watchTimers(t);
    // What Chromium does with a WebM whose blocks run backwards: the buffer
    // fails with no reason, and the element follows with the parser's.
    const { video } = engine(t, { plays: playsAll, refuses: (type) => (type === VP8.picture ? BACKWARDS : false) });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    const vp8 = reports[2];
    assert.equal(vp8.stream.completed, false);
    assert.equal(vp8.stream.fault, 'playback');
    assert.equal(vp8.stream.problem, 'failed while decoding');
    assert.equal(vp8.stream.detail, BACKWARDS);
    assert.equal(vp8.film, null);
    assert.equal(vp8.file.completed, true);
    assert.equal(reports[3].stream.completed, true, 'and the wait is not left to go off under the next clip');
    assert.equal(timers.size, 0);
  });

  await t.test('and has said already, so there is nothing left to wait for', async (t) => {
    const timers = watchTimers(t);
    // The element fails while the buffer is still busy, and the buffer's own
    // refusal comes after the attempt is over. Then the browser wants a
    // touch for the next clip, which ends the run with nothing under way.
    const { video, sources } = engine(t, {
      refuses: () => true,
      appending: () => {
        video.fail(3, 'PIPELINE_ERROR_DECODE');
        video.refusePlay = 'NotAllowedError';
      },
    });
    const done = runPlaybackTest(video, new AbortController().signal, STREAM);
    sources[0].open();

    const [h264] = await done;
    assert.equal(h264.stream.problem, 'failed while decoding');
    assert.equal(h264.stream.detail, 'PIPELINE_ERROR_DECODE');
    assert.equal(h264.file.fault, 'blocked');
    await until(() => sources[0].refused, 'the buffer refused in its own time');
    await tick();
    await tick();
    assert.equal(timers.size, 0, 'no wait is started for an attempt that has ended');
  });

  await t.test('or never does, and the bare fact is reported once the moment is up', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { video, sources } = engine(t, { plays: playsAll, refuses: (type) => type === H264.file.type });
    const done = runPlaybackTest(video, new AbortController().signal, STREAM);

    await until(() => sources[0]?.refused, 'the first append refused');
    await tick();
    await tick();
    t.mock.timers.tick(299);
    await tick();
    assert.equal(video.played.length, 1, 'still waiting on the element');
    t.mock.timers.tick(1);

    const [h264] = await done;
    assert.equal(h264.stream.completed, false);
    assert.equal(h264.stream.fault, 'playback');
    assert.equal(h264.stream.problem, 'was refused as a stream');
    assert.equal(h264.stream.detail, 'The engine refused the stream data');
    assert.equal(h264.file.completed, true);
  });
});

test('without Media Source every clip is played from its address', async (t) => {
  const { video, sources, requests } = engine(t, { plays: playsAll });
  const reports = await runPlaybackTest(video, new AbortController().signal, FILE_ONLY);

  assert.deepEqual(video.played, FORMATS.map((f) => f.file.url));
  assert.ok(reports.every((r) => r.stream === null && r.file.path === 'file' && r.file.completed));
  assert.ok(reports.every((r) => r.film === null), 'no film-rate second without a stream to feed');
  assert.equal(sources.length, 0);
  assert.deepEqual(requests, FORMATS.map((f) => `HEAD ${f.file.url}`), 'the clips themselves are left to the element');
});

test('a server without the clips is not reported as a missing codec', async (t) => {
  // A backend with only some of the clips: the MP4 is there, the WebM ones are not.
  const old = (url) => url.endsWith('.webm');
  const { video } = engine(t, {
    missing: old,
    // What an engine makes of the panel's own page served as a video.
    plays: (what) => (what.path === 'file' && old(what.url) ? 'DEMUXER_ERROR_COULD_NOT_OPEN' : true),
  });
  const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

  assert.ok(reports[0].stream.completed && reports[0].file.completed);
  for (const { stream, file, film } of reports.slice(1)) {
    for (const way of [stream, file]) {
      assert.equal(way.fault, 'clip');
      assert.equal(way.problem, 'missing from the server');
      assert.equal(way.detail, null, 'what the engine made of a web page says nothing about its codecs');
    }
    assert.equal(film, null);
  }
  assert.equal(video.emptied, video.played.length);
});

test('a clip that did not arrive is the network’s doing, and says nothing of the engine', async (t) => {
  await t.test('a stream whose clip cannot be downloaded', async (t) => {
    const { video } = engine(t, {
      plays: playsAll,
      unreachable: (url, method) => method === 'GET' && url === VP9.stream[0].url,
    });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    const vp9 = reports[1];
    assert.equal(vp9.stream.fault, 'clip');
    assert.equal(vp9.stream.problem, 'could not be downloaded');
    assert.equal(vp9.stream.detail, null);
    assert.equal(vp9.film, null);
    assert.equal(vp9.file.completed, true, 'the element fetches the whole clip itself');
    assert.equal(reports[2].stream.completed, true);
  });

  await t.test('a stream whose clip breaks off part-way', async (t) => {
    const { video } = engine(t, { plays: playsAll, cutOff: (url) => url === VP8.stream[0].url });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    assert.equal(reports[2].stream.fault, 'clip');
    assert.equal(reports[2].stream.problem, 'could not be downloaded');
    assert.equal(reports[2].file.completed, true);
  });

  await t.test('a file the engine failed on, from a server that could not be asked about it', async (t) => {
    const { video } = engine(t, { plays: playsOpenOnly, unreachable: (url, method) => method === 'HEAD' });
    const reports = await runPlaybackTest(video, new AbortController().signal, NAVIGATOR);

    // No answer is not "missing", and not the engine's verdict either: a
    // server that has gone sends half a clip. What the engine said is kept.
    assert.equal(reports[0].file.fault, 'clip');
    assert.equal(reports[0].file.problem, 'could not be downloaded');
    assert.equal(reports[0].file.detail, NO_STREAMS);
    assert.ok(reports.slice(1).every((r) => r.file.completed), 'a clip that plays needs no answer');
  });

  await t.test('a file the engine itself says did not arrive', async (t) => {
    const lost = 'PIPELINE_ERROR_READ: FFmpegDemuxer: data source error';
    const { video } = engine(t, {
      plays: (what) => (what.url === VP9.file.url ? { code: 2, message: lost } : true),
    });
    const reports = await runPlaybackTest(video, new AbortController().signal, STREAM);

    assert.equal(reports[1].stream.completed, true);
    assert.equal(reports[1].file.fault, 'clip');
    assert.equal(reports[1].file.problem, 'could not be downloaded');
    assert.equal(reports[1].file.detail, lost);
  });
});

test('an error the engine gives no kind for is still a failure, in its own words', async (t) => {
  const { video } = engine(t, {
    plays: (what) => (what.url === H264.file.url ? { code: 1, message: 'MEDIA_ELEMENT_ERROR: aborted' } : true),
  });
  const reports = await runPlaybackTest(video, new AbortController().signal, FILE_ONLY);

  assert.equal(reports[0].file.fault, 'playback');
  assert.equal(reports[0].file.problem, 'failed');
  assert.equal(reports[0].file.detail, 'MEDIA_ELEMENT_ERROR: aborted');
});

test('a browser that wants a touch first is told apart from a failure, once', async (t) => {
  for (const [how, supported] of [
    ['as a stream', STREAM],
    ['as a file', FILE_ONLY],
  ]) {
    await t.test(how, async (t) => {
      const { video } = engine(t);
      video.refusePlay = 'NotAllowedError';

      const reports = await runPlaybackTest(video, new AbortController().signal, supported);
      assert.equal(reports.length, 1, 'every other clip would be refused the same way');
      const [{ stream, file }] = reports;
      const refused = stream ?? file;
      assert.equal(refused.fault, 'blocked');
      assert.equal(refused.problem, 'blocked by the browser');
      assert.match(refused.detail, /Press the button again/);
      assert.equal(stream ? file : null, null, 'and the other way is not tried');
      assert.equal(video.played.length, 1);
      assert.equal(video.emptied, 1);
      assert.equal(video.listening, 0);
    });
  }
});

test('leaving mid-clip stops it and frees the element', async (t) => {
  const timers = watchTimers(t);
  const { leave, signal, held } = leavable();
  const { video, sources, revoked } = engine(t);
  const done = runPlaybackTest(video, signal, STREAM);
  sources[0].open();
  await until(() => sources[0].readyState === 'ended', 'the clip appended');
  assert.equal(video.listening, 4, 'listening for the end, a failure, the first frame and a wait');
  assert.equal(held.size, 1);
  assert.equal(timers.size, 1, 'and counting down to a stall');

  leave();
  const reports = await done;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].stream.fault, 'stopped');
  assert.equal(reports[0].file, null);
  assert.equal(video.src, '');
  assert.equal(video.emptied, 1);
  assert.deepEqual(revoked, ['blob:panel/1']);
  assert.equal(video.played.length, 1, 'and nothing is started afterwards');
  assert.equal(video.listening, 0);
  assert.equal(held.size, 0);
  assert.equal(timers.size, 0);
});

test('leaving mid-download cancels it', async (t) => {
  const { leave, signal } = leavable();
  // A clip that never finishes arriving.
  const { video, sources, cancelled } = engine(t, { delay: (url) => (url === H264.file.url ? Infinity : 0) });
  const done = runPlaybackTest(video, signal, STREAM);
  sources[0].open();
  await tick();

  leave();
  const reports = await done;
  assert.equal(reports[0].stream.fault, 'stopped');
  assert.deepEqual(cancelled, [`GET ${H264.file.url}`]);
  assert.equal(video.emptied, 1);
});

test('leaving while a clip plays from its address stops there', async (t) => {
  const { leave, signal, held } = leavable();
  // The server has not yet said whether it has the clip.
  const { video, cancelled } = engine(t, { delay: () => Infinity });
  const done = runPlaybackTest(video, signal, FILE_ONLY);
  await until(() => video.played.length === 1, 'the first clip started');

  leave();
  const reports = await done;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].file.fault, 'stopped');
  assert.deepEqual(cancelled, [`HEAD ${H264.file.url}`], 'and it is no longer being asked');
  assert.equal(video.played.length, 1, 'and the next format is not started');
  assert.equal(video.emptied, 1);
  assert.equal(video.listening, 0);
  assert.equal(held.size, 0);
});

test('leaving during a film-rate second stops there too', async (t) => {
  const leaving = new AbortController();
  // H.264 and the VP9 clip play; the VP9 film-rate second is left running.
  const { video, sources } = engine(t, {
    plays: (what) => {
      if (what.path === 'stream' && what.types.length === 1 && what.types[0] === VP9.picture) leaving.abort();
      return true;
    },
  });
  const reports = await runPlaybackTest(video, leaving.signal, STREAM);

  assert.deepEqual(reports.map((r) => r.format.id), ['h264', 'vp9']);
  assert.equal(reports[1].stream.completed, true);
  assert.equal(reports[1].film.fault, 'stopped');
  assert.equal(reports[1].file, null, 'not reached');
  assert.equal(sources.length, 3);
  assert.equal(video.emptied, 4, 'both ways of the first format, then the clip and the second it was left in');
});

test('a clip that stops moving is a stall, not a button that never comes back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { video } = engine(t);
  const done = runPlaybackTest(video, new AbortController().signal, FILE_ONLY);

  const stalled = [2.34, 0, 4.2, 4.9];
  for (const [n, at] of stalled.entries()) {
    await until(() => video.played.length === n + 1, `clip ${n + 1} started`);
    video.currentTime = at;
    t.mock.timers.tick(14_999);
    await tick();
    assert.equal(video.played.length, n + 1, 'given its full fifteen seconds');
    t.mock.timers.tick(1);
  }

  const results = (await done).map((r) => r.file);
  assert.deepEqual(
    results.map((r) => [r.completed, r.fault, r.problem]),
    [
      [false, 'playback', 'stalled at 2.3 s'],
      [false, 'playback', 'never started'],
      [false, 'playback', 'stalled at 4.2 s'],
      // Played, and `ended` never came: a quirk, not a failure to decode.
      [true, null, null],
    ],
  );
  assert.equal(results[0].reached, 2.34);
  assert.equal(results[0].took, null, 'it never reported a first frame');
  assert.equal(video.emptied, 4);
  assert.equal(video.listening, 0);
});

test('an attempt ends once, and what arrives late for it does not touch the next clip', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { leave, signal } = leavable();
  // The engine fails the clip, and the server never says whether it had it.
  const { video } = engine(t, { delay: () => Infinity });
  const done = runPlaybackTest(video, signal, FILE_ONLY);
  await until(() => video.played.length === 1, 'the first clip started');
  video.fail(4, NO_STREAMS);
  await tick();
  assert.equal(video.played.length, 1, 'still waiting on the server');

  // Fifteen seconds end the wait. That cancels the question, whose answer
  // then arrives for an attempt that is over.
  t.mock.timers.tick(15_000);
  await until(() => video.played.length === 2, 'the second clip started');
  await tick();
  await tick();
  assert.equal(video.src, VP9.file.url, 'the second clip still has the element');
  assert.equal(video.emptied, 1);

  leave();
  const reports = await done;
  assert.equal(reports[0].file.problem, 'never started');
  assert.equal(reports[1].file.fault, 'stopped');
});

test('waiting after the first frame is the decoder falling behind, and is counted and timed', async (t) => {
  // The engine's clock, in milliseconds, moved by hand.
  let clock = 400;
  t.mock.method(performance, 'now', () => clock);
  const { video, sources } = engine(t);
  const done = runPlaybackTest(video, new AbortController().signal, STREAM);

  // Every player waits before its first frame. That is not a stall.
  video.dispatchEvent(new Event('waiting'));
  sources[0].open();
  await until(() => sources[0].readyState === 'ended', 'the clip appended');
  clock = 1_000;
  video.dispatchEvent(new Event('playing'));
  video.dispatchEvent(new Event('waiting'));
  clock = 3_000;
  video.dispatchEvent(new Event('playing'));
  video.dispatchEvent(new Event('waiting'));
  clock = 6_012;
  // One clip is enough here: the next is refused, which ends the run.
  video.refusePlay = 'NotAllowedError';
  video.playThrough({ dropped: 31 });

  const [{ stream }] = await done;
  assert.equal(stream.completed, true);
  assert.equal(stream.stalls, 2);
  assert.equal(stream.dropped, 31);
  // In seconds, from the first frame: not from the press, and not from the
  // frame that followed the last wait. The waiting is part of what it took.
  assert.equal(stream.took, 5.012);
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
  const none = { file: false, stream: false };

  // A Room Navigator: everything but the licensed codecs.
  answers({ [VP9.file.type]: 'probably', [VP8.file.type]: 'probably', [AV1.file.type]: 'probably' });
  const streamed = [];
  globalThis.MediaSource.isTypeSupported = (type) => (streamed.push(type), !type.startsWith('video/mp4'));
  assert.deepEqual(playbackSupport(), {
    formats: { h264: none, vp9: { file: true, stream: true }, vp8: { file: true, stream: true }, av1: { file: true, stream: true } },
    hls: false,
  });
  assert.deepEqual(asked, [...FORMATS.map((f) => f.file.type), 'application/vnd.apple.mpegurl']);
  assert.ok(streamed.includes(OPUS) && streamed.includes(VP9.picture), 'a stream is asked about track by track');

  // A stream needs every one of its tracks: picture without sound is no film.
  globalThis.MediaSource.isTypeSupported = (type) => type !== OPUS;
  assert.deepEqual(
    Object.values(playbackSupport().formats).map((f) => f.stream),
    [true, false, false, false],
  );

  // An engine with HLS of its own, and without Media Source at all.
  answers({ [H264.file.type]: 'probably', 'application/vnd.apple.mpegurl': 'maybe' });
  delete globalThis.MediaSource;
  assert.deepEqual(playbackSupport(), {
    formats: { h264: { file: true, stream: false }, vp9: none, vp8: none, av1: none },
    hls: true,
  });

  // No document to ask is "no", not a throw on the Settings screen.
  globalThis.document = undefined;
  assert.deepEqual(playbackSupport(), { formats: { h264: none, vp9: none, vp8: none, av1: none }, hls: false });
});

test('what the engine knows of the hardware is asked, and its silence is not an answer', async (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const as = (value) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
  t.after(() => (saved ? Object.defineProperty(globalThis, 'navigator', saved) : delete globalThis.navigator));

  const asked = [];
  as({
    mediaCapabilities: {
      decodingInfo: async (config) => {
        asked.push(config);
        const type = config.video.contentType;
        if (type === H264.picture) return { supported: false, smooth: false, powerEfficient: false };
        return { supported: true, smooth: true, powerEfficient: type === VP9.picture };
      },
    },
    mediaDevices: {
      enumerateDevices: async () => [{ kind: 'audioinput' }, { kind: 'audiooutput' }, { kind: 'audiooutput' }],
    },
  });
  assert.deepEqual(await playbackDevice(), {
    // Not played at all is not "decoded in software".
    hardware: { h264: null, vp9: true, vp8: false, av1: false },
    outputs: 2,
  });
  assert.deepEqual(asked.map((c) => c.video.contentType), FORMATS.map((f) => f.picture));
  assert.deepEqual(asked[1], {
    type: 'media-source',
    video: { contentType: VP9.picture, width: 1280, height: 720, bitrate: 2_000_000, framerate: 25 },
  });

  as({ mediaCapabilities: { decodingInfo: async () => ({ supported: true, powerEfficient: false }) }, mediaDevices: { enumerateDevices: async () => [] } });
  assert.equal((await playbackDevice()).outputs, 0, 'an engine that lists nothing has nothing to play through');

  // A page on plain HTTP has no mediaDevices; an old engine neither API.
  as({});
  assert.deepEqual(await playbackDevice(), {
    hardware: { h264: null, vp9: null, vp8: null, av1: null },
    outputs: null,
  });
});
