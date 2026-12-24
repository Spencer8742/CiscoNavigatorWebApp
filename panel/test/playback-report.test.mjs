import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

/**
 * The words Settings → Video playback puts on the screen.
 *
 * They are read off a wall and typed into a message, and what gets built
 * next depends on them. So each line is pinned here against the result that
 * should produce it — above all the ones that look like success and are
 * not: a clip that ran to its end with a track dropped, a film that played
 * with a third of its frames missing.
 */

const bundle = await build({
  entryPoints: [new URL('../src/media/playback-report.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { claimed, how, verdict, smoothness, soundTrack, soundOutput, hardwareDecoding } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

/** An attempt that played through, with whatever differs. */
function played(over = {}) {
  return {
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
    took: 5.0,
    ...over,
  };
}

function failed(problem, detail = null, fault = 'playback') {
  return played({ completed: false, fault, problem, detail, reached: 0, width: 0, height: 0, frames: 0, audioBytes: 0, took: null });
}

const NO_STREAMS = 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS: FFmpegDemuxer: no supported streams';

test('what the engine claims, before anything plays', () => {
  assert.deepEqual(claimed({ file: true, stream: true }), { text: 'supported', tone: 'ok' });
  assert.deepEqual(claimed({ file: true, stream: false }), { text: 'supported as a file only', tone: 'warn' });
  assert.deepEqual(claimed({ file: false, stream: true }), { text: 'supported as a stream only', tone: 'warn' });
  assert.deepEqual(claimed({ file: false, stream: false }), { text: 'not supported', tone: 'danger' });
});

test('the step under way', () => {
  assert.equal(how({ step: 'stream' }), 'as a stream');
  assert.equal(how({ step: 'file' }), 'as a file');
  assert.equal(how({ step: 'film' }), 'at film rate');
});

test('a format that plays both ways is the only one in green', () => {
  assert.deepEqual(verdict({ stream: played(), file: played({ path: 'file' }) }), {
    text: 'played as a stream and as a file',
    tone: 'ok',
    notes: [],
  });
});

test('a format the engine has no decoder for says so once, in the engine’s words', () => {
  // A Room Navigator and H.264: never offered to Media Source, refused as a file.
  assert.deepEqual(verdict({ stream: null, file: failed('cannot be played by this engine', NO_STREAMS) }), {
    text: 'cannot be played by this engine',
    tone: 'danger',
    notes: [NO_STREAMS],
  });
  // Tried both ways and failed both ways alike: one account stands for both.
  assert.deepEqual(
    verdict({ stream: failed('cannot be played by this engine', NO_STREAMS), file: failed('cannot be played by this engine', NO_STREAMS) }),
    { text: 'cannot be played by this engine', tone: 'danger', notes: [NO_STREAMS] },
  );
  assert.deepEqual(verdict({ stream: failed('never started'), file: failed('never started') }), {
    text: 'never started',
    tone: 'danger',
    notes: [],
  });
});

test('two different failures are each said, under the way they happened', () => {
  const decode = 'PIPELINE_ERROR_DECODE: VP9 decode error';
  assert.deepEqual(verdict({ stream: failed('failed while decoding', decode), file: failed('cannot be played by this engine', NO_STREAMS) }), {
    text: 'did not play',
    tone: 'danger',
    notes: [`As a stream: ${decode}`, `As a file: ${NO_STREAMS}`],
  });
  // The engine's reason for one is not printed under the other's few words.
  assert.deepEqual(verdict({ stream: failed('failed while decoding', decode), file: failed('never started') }), {
    text: 'did not play',
    tone: 'danger',
    notes: [`As a stream: ${decode}`, 'As a file: never started'],
  });
  // The same few words with different reasons are still two findings.
  assert.deepEqual(
    verdict({ stream: failed('failed while decoding', decode), file: failed('failed while decoding', 'PIPELINE_ERROR_READ') }).notes,
    [`As a stream: ${decode}`, 'As a file: PIPELINE_ERROR_READ'],
  );
});

test('one way only names the way, and why the other failed', () => {
  const refused = 'CHUNK_DEMUXER_ERROR_APPEND_FAILED: Got a block with a timecode before the previous block.';
  assert.deepEqual(verdict({ stream: failed('failed while decoding', refused), file: played({ path: 'file' }) }), {
    text: 'played as a file only',
    tone: 'warn',
    notes: [`As a stream: ${refused}`],
  });
  assert.deepEqual(verdict({ stream: played(), file: failed('cannot be played by this engine', NO_STREAMS) }), {
    text: 'played as a stream only',
    tone: 'warn',
    notes: [`As a file: ${NO_STREAMS}`],
  });
  // With nothing from the engine, the few words the test has.
  assert.deepEqual(verdict({ stream: failed('stalled at 2.3 s'), file: played({ path: 'file' }) }).notes, [
    'As a stream: stalled at 2.3 s',
  ]);
  // An engine without Media Source for the format was never asked to stream it.
  assert.deepEqual(verdict({ stream: null, file: played({ path: 'file' }) }), {
    text: 'played as a file only',
    tone: 'warn',
    notes: ['As a stream: not taken by Media Source'],
  });
});

test('"only" is about the engine, not about a clip that could not be had', () => {
  const missing = failed('missing from the server', null, 'clip');
  // The server lacks one of the two files: the other way was never really tried.
  assert.deepEqual(verdict({ stream: played(), file: missing }), {
    text: 'played as a stream',
    tone: 'warn',
    notes: ['As a file: missing from the server'],
  });
  assert.deepEqual(verdict({ stream: failed('could not be downloaded', null, 'clip'), file: played({ path: 'file' }) }), {
    text: 'played as a file',
    tone: 'warn',
    notes: ['As a stream: could not be downloaded'],
  });
  // A network that went away mid-test: what the engine made of half a clip
  // is kept, behind the reason it was only half.
  assert.deepEqual(verdict({ stream: played(), file: failed('could not be downloaded', 'MEDIA_ELEMENT_ERROR: Format error', 'clip') }), {
    text: 'played as a stream',
    tone: 'warn',
    notes: ['As a file: could not be downloaded (MEDIA_ELEMENT_ERROR: Format error)'],
  });
  assert.deepEqual(verdict({ stream: null, file: failed('could not be downloaded', 'MEDIA_ELEMENT_ERROR: Format error', 'clip') }), {
    text: 'could not be downloaded',
    tone: 'danger',
    notes: ['MEDIA_ELEMENT_ERROR: Format error'],
  });
  // A browser that wanted a touch before the second clip.
  const touch = 'This browser plays sound only from a touch. Press the button again.';
  assert.deepEqual(verdict({ stream: played(), file: failed('blocked by the browser', touch, 'blocked') }), {
    text: 'played as a stream',
    tone: 'warn',
    notes: [`As a file: ${touch}`],
  });
  // And before the first: nothing has failed, and it is not shown as if it had.
  assert.deepEqual(verdict({ stream: failed('blocked by the browser', touch, 'blocked'), file: null }), {
    text: 'blocked by the browser',
    tone: 'warn',
    notes: [touch],
  });
});

test('a track the engine dropped is not passed off as playing', () => {
  // What a build without the Opus decoder does with the file: no error at all.
  assert.deepEqual(verdict({ stream: played(), file: played({ path: 'file', audioBytes: 0 }) }), {
    text: 'played as a stream, as a file without sound',
    tone: 'warn',
    notes: [],
  });
  assert.deepEqual(verdict({ stream: played({ width: 0, height: 0, frames: 0 }), file: played({ path: 'file' }) }), {
    text: 'played as a stream with no picture, as a file',
    tone: 'warn',
    notes: [],
  });
  assert.equal(verdict({ stream: null, file: played({ path: 'file', audioBytes: 0 }) }).text, 'played as a file only, without sound');
  assert.equal(verdict({ stream: played({ frames: 0 }), file: null }).text, 'played as a stream, with no picture');
  // A picture with no size is no picture, whatever the frame counter says or
  // on an engine that keeps none.
  assert.equal(verdict({ stream: played({ width: 0, height: 0 }), file: null }).text, 'played as a stream, with no picture');
  assert.equal(verdict({ stream: played({ width: 0, height: 0, frames: null }), file: null }).text, 'played as a stream, with no picture');
  // An engine with no counter for sound is not accused of dropping it.
  assert.equal(verdict({ stream: played({ audioBytes: null }), file: played({ audioBytes: null }) }).tone, 'ok');
  assert.equal(verdict({ stream: played({ frames: null }), file: played({ frames: null }) }).tone, 'ok');
});

test('a test that was left is not a format that failed', () => {
  assert.deepEqual(verdict({ stream: failed('stopped', null, 'stopped'), file: null }), {
    text: 'stopped',
    tone: 'warn',
    notes: [],
  });
  // Left during the film-rate second: the stream had played, the file was never reached.
  assert.deepEqual(verdict({ stream: played(), file: null }), { text: 'played as a stream', tone: 'warn', notes: [] });
  assert.deepEqual(verdict({ stream: played(), file: failed('stopped', null, 'stopped') }), {
    text: 'played as a stream',
    tone: 'warn',
    notes: [],
  });
  // Left while the file played, after the stream had failed: the failure is what there is to say.
  assert.deepEqual(verdict({ stream: failed('failed while decoding', 'PIPELINE_ERROR_DECODE'), file: failed('stopped', null, 'stopped') }), {
    text: 'failed while decoding',
    tone: 'danger',
    notes: ['PIPELINE_ERROR_DECODE'],
  });
});

test('a server without the clip is the server’s problem', () => {
  const missing = failed('missing from the server', null, 'clip');
  assert.deepEqual(verdict({ stream: missing, file: missing }), { text: 'missing from the server', tone: 'danger', notes: [] });
});

test('the film-rate second: frames shown, frames lost, and any waiting', () => {
  assert.deepEqual(smoothness(played()), { text: '125 frames · 0 dropped', tone: 'ok' });
  assert.deepEqual(smoothness(played({ dropped: 12 })), { text: '125 frames · 12 dropped', tone: 'ok' });
  // More than a tenth lost is a film that would judder.
  assert.deepEqual(smoothness(played({ dropped: 13 })), { text: '125 frames · 13 dropped', tone: 'warn' });
  assert.deepEqual(smoothness(played({ stalls: 1 })), { text: '125 frames · 0 dropped · stalled once', tone: 'warn' });
  assert.deepEqual(smoothness(played({ dropped: 40, stalls: 3, took: 9.26 })), {
    text: '125 frames · 40 dropped · stalled 3 times · took 9.3 s',
    tone: 'warn',
  });
  // A second over is the decoder setting the pace; less is the clock's own slack.
  assert.deepEqual(smoothness(played({ took: 5.9 })), { text: '125 frames · 0 dropped', tone: 'ok' });
  assert.deepEqual(smoothness(played({ took: 6.1 })), { text: '125 frames · 0 dropped · took 6.1 s', tone: 'warn' });

  assert.deepEqual(smoothness(played({ frames: null, dropped: null })), { text: 'played' });
  assert.deepEqual(smoothness(played({ frames: 0 })), { text: 'played, with no picture', tone: 'danger' });
  assert.deepEqual(smoothness(played({ width: 0, height: 0 })), { text: 'played, with no picture', tone: 'danger' });
  assert.deepEqual(smoothness(failed('stalled at 1.2 s')), { text: 'stalled at 1.2 s', tone: 'danger' });
  assert.deepEqual(smoothness(failed('stopped', null, 'stopped')), { text: 'stopped', tone: 'warn' });
  assert.deepEqual(smoothness(failed('blocked by the browser', null, 'blocked')), { text: 'blocked by the browser', tone: 'warn' });
});

test('the tone is asked about once, and only once something has played', () => {
  const report = (stream, file) => ({ stream, file, film: null });
  assert.equal(soundTrack([]), null);
  assert.equal(soundTrack([report(null, failed('cannot be played by this engine'))]), null);

  const heard = { text: 'decoded — did you hear the tone?' };
  assert.deepEqual(soundTrack([report(null, failed('cannot be played by this engine')), report(played(), played())]), heard);
  // One way with sound is sound: the row for the format says which way had none.
  assert.deepEqual(soundTrack([report(played(), played({ audioBytes: 0 }))]), heard);
  assert.deepEqual(soundTrack([report(played({ audioBytes: 0 }), played())]), heard);
  // An engine without Media Source plays files only, and they count.
  assert.deepEqual(soundTrack([report(null, played())]), heard);
  assert.deepEqual(soundTrack([report(null, played({ audioBytes: 0 }))]), { text: 'not decoded', tone: 'danger' });
  assert.deepEqual(soundTrack([report(played({ audioBytes: 0 }), played({ audioBytes: 0 }))]), {
    text: 'not decoded',
    tone: 'danger',
  });
  // No counter to read: it played, and that is all that can be said.
  assert.deepEqual(soundTrack([report(played({ audioBytes: null }), null)]), { text: 'played — did you hear the tone?' });
});

test('what the engine lists to play sound through', () => {
  assert.equal(soundOutput({ outputs: null }), null);
  assert.deepEqual(soundOutput({ outputs: 0 }), { text: 'none listed by the engine', tone: 'warn' });
  assert.deepEqual(soundOutput({ outputs: 1 }), { text: 'listed by the engine' });
  assert.deepEqual(soundOutput({ outputs: 2 }), { text: 'listed by the engine' });
});

test('hardware decoding names the formats, or says none, or says nothing', () => {
  const all = { h264: { file: true, stream: true }, vp9: { file: true, stream: true }, vp8: { file: true, stream: true }, av1: { file: true, stream: true } };
  const none = { file: false, stream: false };

  assert.equal(hardwareDecoding({ hardware: { h264: true, vp9: true, vp8: false, av1: false } }, all), 'H.264, VP9');
  // A Room Navigator on stock Qt WebEngine: nothing licensed, nothing in hardware.
  assert.equal(hardwareDecoding({ hardware: { h264: null, vp9: false, vp8: false, av1: false } }, { ...all, h264: none }), 'none');
  // A decoder for a format the engine will not play is no use to anyone.
  assert.equal(hardwareDecoding({ hardware: { h264: true, vp9: false, vp8: false, av1: false } }, { ...all, h264: none }), 'none');
  // Played one way is played: the decoder is the same one either way.
  const oneWay = { ...all, vp9: { file: true, stream: false }, vp8: { file: false, stream: true } };
  assert.equal(hardwareDecoding({ hardware: { h264: false, vp9: true, vp8: true, av1: false } }, oneWay), 'VP9, VP8');
  // An engine that would not answer has not said "software".
  assert.equal(hardwareDecoding({ hardware: { h264: null, vp9: null, vp8: null, av1: null } }, all), null);
});
