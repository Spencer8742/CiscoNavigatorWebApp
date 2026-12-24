import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { build } from 'esbuild';

/**
 * The clips behind Settings → Video playback are binaries nobody can read in
 * a diff, so this reads them instead.
 *
 * The panel asks the engine "can you play this type?" and then plays a file.
 * If the two ever disagree — a clip re-encoded at another profile, or the
 * string edited on its own — the screen would report an answer to a question
 * about a different video, and nothing would look wrong. Every type is
 * therefore rebuilt here from the bytes of the file it is said of.
 *
 * They also have to be the right shape for the way they are played: an MP4
 * with its header first and its media in fragments, and a WebM given to
 * Media Source with no block earlier than the one before it, which is the
 * thing Chromium's stream parser refuses.
 */

const bundle = await build({
  entryPoints: [new URL('../src/media/playback-test.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { FORMATS } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const PUBLIC = new URL('../public/', import.meta.url);

// Read from the address the panel plays: everything in panel/public is
// served from the root, so a clip renamed on one side only is not found.
const read = (clip) => readFileSync(new URL(`.${clip.url}`, PUBLIC));

const [H264, ...WEBM] = FORMATS;
/** Every clip the panel names, once each: the sound track is shared. */
const CLIPS = [...new Map(FORMATS.flatMap((f) => [f.file, ...f.stream, ...(f.film ? [f.film] : [])]).map((c) => [c.url, c])).values()];
/** The ones appended to a Media Source buffer. */
const STREAMED = CLIPS.filter((c) => FORMATS.some((f) => f.stream.includes(c) || f.film === c));

// ---------------------------------------------------------------- MP4

/** The boxes laid end to end in `buf[from, to)`: an ISO BMFF container level. */
function boxes(buf, from = 0, to = buf.length) {
  const found = [];
  let at = from;
  while (at + 8 <= to) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    assert.ok(size >= 8 && at + size <= to, `box "${type}" at ${at} has a size that fits (${size})`);
    found.push({ type, start: at + 8, end: at + size });
    at += size;
  }
  assert.equal(at, to, 'the boxes account for every byte');
  return found;
}

/** Follow a path of box types down from the top, taking the nth where given. */
function descend(buf, path) {
  let level = boxes(buf);
  let box = null;
  for (const step of path) {
    const [type, nth = 0] = Array.isArray(step) ? step : [step];
    box = level.filter((b) => b.type === type)[nth];
    assert.ok(box, `a "${type}" box on the way to ${path.flat().join('/')}`);
    level = null;
    if (step !== path[path.length - 1]) {
      // stsd is a full box with an entry count; a sample entry has fixed fields first.
      const skip = type === 'stsd' ? 8 : 0;
      level = boxes(buf, box.start + skip, box.end);
    }
  }
  return box;
}

/** The sample entry of the nth track, and the boxes inside it. */
function sampleEntry(buf, nth, fixedFields) {
  const stsd = descend(buf, ['moov', ['trak', nth], 'mdia', 'minf', 'stbl', 'stsd']);
  const [entry] = boxes(buf, stsd.start + 8, stsd.end);
  return { type: entry.type, inside: boxes(buf, entry.start + fixedFields, entry.end) };
}

/** One MPEG-4 descriptor: a tag, then a length of up to four 7-bit bytes. */
function descriptor(buf, at) {
  const tag = buf[at];
  let length = 0;
  let i = at + 1;
  for (let n = 0; n < 4; n += 1) {
    const byte = buf[i];
    i += 1;
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { tag, start: i, end: i + length };
}

/** The id of the nth track, as its fragments name it. */
function trackId(buf, nth) {
  const tkhd = descend(buf, ['moov', ['trak', nth], 'tkhd']);
  // Version 1 keeps its two dates in eight bytes each, version 0 in four.
  return buf.readUInt32BE(tkhd.start + (buf[tkhd.start] === 1 ? 20 : 12));
}

/** How many samples a fragmented MP4 carries for each track id. */
function mp4Samples(buf) {
  const counts = new Map();
  for (const moof of boxes(buf).filter((b) => b.type === 'moof')) {
    for (const traf of boxes(buf, moof.start, moof.end).filter((b) => b.type === 'traf')) {
      const inside = boxes(buf, traf.start, traf.end);
      const tfhd = inside.find((b) => b.type === 'tfhd');
      assert.ok(tfhd, 'a tfhd box in every track fragment');
      const id = buf.readUInt32BE(tfhd.start + 4);
      for (const trun of inside.filter((b) => b.type === 'trun')) {
        counts.set(id, (counts.get(id) ?? 0) + buf.readUInt32BE(trun.start + 4));
      }
    }
  }
  return counts;
}

/** The type an MP4 holds, spelled the way an engine is asked about it. */
function mp4Type(buf) {
  const video = sampleEntry(buf, 0, 78);
  assert.equal(video.type, 'avc1');
  const avcC = video.inside.find((b) => b.type === 'avcC');
  assert.ok(avcC, 'an avcC box in the video sample entry');
  // configurationVersion, then profile, constraint flags and level: the
  // three bytes a codec string spells out in hex.
  const avc = `avc1.${buf.toString('hex', avcC.start + 1, avcC.start + 4)}`;

  const audio = sampleEntry(buf, 1, 28);
  assert.equal(audio.type, 'mp4a');
  const esds = audio.inside.find((b) => b.type === 'esds');
  assert.ok(esds, 'an esds box in the audio sample entry');
  const es = descriptor(buf, esds.start + 4);
  assert.equal(es.tag, 0x03, 'an ES descriptor');
  const config = descriptor(buf, es.start + 3);
  assert.equal(config.tag, 0x04, 'a decoder config descriptor');
  const objectType = buf[config.start];
  const specific = descriptor(buf, config.start + 13);
  assert.equal(specific.tag, 0x05, 'decoder specific info');
  // AudioSpecificConfig opens with the five-bit audio object type.
  const aac = `mp4a.${objectType.toString(16)}.${buf[specific.start] >> 3}`;

  return { type: `video/mp4; codecs="${avc}, ${aac}"`, picture: `video/mp4; codecs="${avc}"` };
}

// ---------------------------------------------------------------- WebM

const EBML = 0x1a45dfa3;
const DOCTYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
const TRACK = 0xae;
const TRACK_NUMBER = 0xd7;
const CODEC_ID = 0x86;
const CODEC_PRIVATE = 0x63a2;
const FRAME_NS = 0x23e383;
const VIDEO = 0xe0;
const WIDTH = 0xb0;
const HEIGHT = 0xba;
const CLUSTER = 0x1f43b675;
const CLUSTER_TIME = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;

/** The width of an EBML number from its first byte: one more than its leading zeros. */
const width = (byte) => Math.clz32(byte) - 23;

/** The elements laid end to end in `buf[from, to)`: one level of an EBML tree. */
function elements(buf, from = 0, to = buf.length) {
  const found = [];
  let at = from;
  while (at < to) {
    const idWidth = width(buf[at]);
    const id = buf.readUIntBE(at, idWidth);
    const sizeAt = at + idWidth;
    const sizeWidth = width(buf[sizeAt]);
    let size = buf[sizeAt] & (0xff >> sizeWidth);
    for (let i = 1; i < sizeWidth; i += 1) size = size * 256 + buf[sizeAt + i];
    const start = sizeAt + sizeWidth;
    assert.ok(start + size <= to, `element ${id.toString(16)} at ${at} has a size that fits (${size})`);
    found.push({ id, start, end: start + size });
    at = start + size;
  }
  assert.equal(at, to, 'the elements account for every byte');
  return found;
}

const child = (buf, parent, id) => elements(buf, parent.start, parent.end).find((e) => e.id === id);
const children = (buf, parent, id) => elements(buf, parent.start, parent.end).filter((e) => e.id === id);
const number = (buf, el) => buf.readUIntBE(el.start, el.end - el.start);

/** A WebM file, opened as far as its segment. */
function webm(buf) {
  const [head, segment, ...rest] = elements(buf);
  assert.equal(head.id, EBML);
  assert.equal(buf.toString('latin1', ...range(child(buf, head, DOCTYPE))), 'webm');
  assert.equal(segment.id, SEGMENT);
  assert.equal(rest.length, 0, 'one segment, and nothing after it');
  return {
    top: elements(buf, segment.start, segment.end),
    tracks: children(buf, child(buf, segment, TRACKS), TRACK),
    clusters: children(buf, segment, CLUSTER),
  };
}

/** The track with a picture in it, and the one without. */
const picture = (buf) => webm(buf).tracks.find((track) => child(buf, track, VIDEO));
const sound = (buf) => webm(buf).tracks.find((track) => !child(buf, track, VIDEO));

/** Every block in the file, in the order written: its track, its time in ms, whether a keyframe, where its frame starts. */
function blocks(buf) {
  const found = [];
  for (const cluster of webm(buf).clusters) {
    const base = number(buf, child(buf, cluster, CLUSTER_TIME));
    for (const el of elements(buf, cluster.start, cluster.end)) {
      // A block is written bare, or in a group when it has more to say: the
      // last packet of an Opus track is, to carry what is trimmed off its end.
      const block = el.id === BLOCK_GROUP ? child(buf, el, BLOCK) : el.id === SIMPLE_BLOCK ? el : null;
      if (!block) continue;
      const track = width(buf[block.start]);
      assert.equal(track, 1, 'a track number under 127');
      found.push({
        track: buf[block.start] & 0x7f,
        time: base + buf.readInt16BE(block.start + track),
        // Only a bare block has the flag. Every sound packet stands alone anyway.
        key: el.id === SIMPLE_BLOCK && (buf[block.start + track + 2] & 0x80) !== 0,
        frame: block.start + track + 3,
      });
    }
  }
  return found;
}

/** VP9 levels, lowest first: the most pixels per second, and per picture. */
const VP9_LEVELS = [
  ['10', 829_440, 36_864],
  ['11', 2_764_800, 73_856],
  ['20', 4_608_000, 122_880],
  ['21', 9_216_000, 245_760],
  ['30', 20_736_000, 552_960],
  ['31', 36_864_000, 983_040],
  ['40', 83_558_400, 2_228_224],
];

/** One track's codec, spelled the way an engine is asked about it. */
function codec(buf, track) {
  const id = buf.toString('latin1', ...range(child(buf, track, CODEC_ID)));
  if (id === 'A_OPUS') return 'opus';
  if (id === 'V_VP8') return 'vp8';
  if (id === 'V_AV1') {
    // av1C: a marker and version, then profile and level, then tier and depth.
    const at = child(buf, track, CODEC_PRIVATE).start;
    assert.equal(buf[at], 0x81, 'an av1C record');
    const profile = buf[at + 1] >> 5;
    const level = buf[at + 1] & 0x1f;
    const tier = buf[at + 2] & 0x80 ? 'H' : 'M';
    const depth = buf[at + 2] & 0x40 ? (buf[at + 2] & 0x20 ? 12 : 10) : 8;
    return `av01.${profile}.${String(level).padStart(2, '0')}${tier}.${String(depth).padStart(2, '0')}`;
  }
  assert.equal(id, 'V_VP9');
  // WebM does not say which VP9. The profile is in the first frame's header,
  // two bits after a two-bit marker, low bit first; profiles 0 and 1 are
  // eight-bit. The level is the lowest whose limits the picture fits.
  const mine = number(buf, child(buf, track, TRACK_NUMBER));
  const first = buf[blocks(buf).find((block) => block.track === mine).frame];
  assert.equal(first >> 6, 0b10, 'a VP9 frame');
  const profile = ((first >> 5) & 1) | (((first >> 4) & 1) << 1);
  assert.ok(profile < 2, 'an eight-bit profile');
  const video = child(buf, track, VIDEO);
  const pixels = number(buf, child(buf, video, WIDTH)) * number(buf, child(buf, video, HEIGHT));
  const perSecond = (pixels * 1e9) / number(buf, child(buf, track, FRAME_NS));
  const [level] = VP9_LEVELS.find(([, rate, picture]) => perSecond <= rate && pixels <= picture);
  return `vp09.${String(profile).padStart(2, '0')}.${level}.08`;
}

/** The type a WebM file holds: a video file if it has a picture, with every track's codec. */
function webmType(buf) {
  const { tracks } = webm(buf);
  const codecs = tracks.map((track) => codec(buf, track));
  const kind = tracks.some((track) => child(buf, track, VIDEO)) ? 'video' : 'audio';
  return `${kind}/webm; codecs="${codecs.join(', ')}"`;
}

// ---------------------------------------------------------------- the tests

test('the files in panel/public are exactly the clips the panel plays', () => {
  const served = readdirSync(PUBLIC).filter((name) => name.startsWith('playback-'));
  assert.deepEqual(served.sort(), CLIPS.map((c) => c.url.slice(1)).sort());
});

test('the script that makes them makes every one', () => {
  const script = readFileSync(new URL('../../scripts/make-playback-clips.sh', import.meta.url), 'utf8');
  for (const clip of CLIPS) assert.ok(script.includes(`encode ${clip.url.slice(1)} `), `${clip.url} is encoded by the script`);
});

test('the MP4 has its header first and its media in fragments', () => {
  const clip = read(H264.file);
  const top = boxes(clip).map((b) => b.type);
  assert.deepEqual(top.slice(0, 2), ['ftyp', 'moov']);
  assert.ok(top.indexOf('moof') > 1, 'a movie fragment follows the header');
  assert.ok(top.indexOf('mdat') > top.indexOf('moof'), 'no media before the first fragment');
  assert.ok(boxes(clip, ...range(descend(clip, ['moov']))).some((b) => b.type === 'mvex'), 'declared as fragmented');
  assert.deepEqual(H264.stream, [H264.file], 'and so is the one file for both ways of playing');
});

test('the codecs in each file are the ones the panel asks about', () => {
  const mp4 = mp4Type(read(H264.file));
  assert.equal(mp4.type, H264.file.type);
  assert.equal(mp4.picture, H264.picture);

  for (const format of WEBM) {
    assert.equal(webmType(read(format.file)), format.file.type, format.file.url);
    for (const track of format.stream) assert.equal(webmType(read(track)), track.type, track.url);
    assert.equal(webmType(read(format.film)), format.film.type, format.film.url);
    // The decoder is asked about the picture a stream is given.
    assert.equal(format.stream[0].type, format.picture);
    assert.equal(format.film.type, format.picture);
  }
});

test('every WebM has its header before its media', () => {
  for (const clip of CLIPS.filter((c) => c.url.endsWith('.webm'))) {
    const ids = webm(read(clip)).top.map((e) => e.id);
    assert.ok(ids.indexOf(INFO) < ids.indexOf(CLUSTER) && ids.indexOf(TRACKS) < ids.indexOf(CLUSTER), clip.url);
  }
});

test('nothing given to Media Source has a block before the one it follows', () => {
  // The whole WebM clips do, which is why a stream gets the tracks apart
  // (scripts/make-playback-clips.sh). Those are only ever played as files.
  for (const clip of STREAMED.filter((c) => c.url.endsWith('.webm'))) {
    const times = blocks(read(clip)).map((b) => b.time);
    assert.ok(times.length > 0, clip.url);
    assert.ok(times.every((time, i) => i === 0 || time >= times[i - 1]), `${clip.url} runs forwards`);
    assert.equal(webm(read(clip)).tracks.length, 1, `${clip.url} is one track, for one buffer`);
  }
});

test('every picture is 720p at 25 frames a second', () => {
  // The film-rate second too: the engine is asked about a decoder for 720p.
  const pictures = WEBM.flatMap((f) => [f.file, f.stream[0], f.film]);
  assert.equal(pictures.length, 9);
  for (const clip of pictures) {
    const buf = read(clip);
    const track = picture(buf);
    const video = child(buf, track, VIDEO);
    assert.deepEqual([number(buf, child(buf, video, WIDTH)), number(buf, child(buf, video, HEIGHT))], [1280, 720], clip.url);
    assert.equal(number(buf, child(buf, track, FRAME_NS)), 40_000_000, clip.url);
  }

  const mp4 = read(H264.file);
  const stsd = descend(mp4, ['moov', ['trak', 0], 'mdia', 'minf', 'stbl', 'stsd']);
  const [entry] = boxes(mp4, stsd.start + 8, stsd.end);
  // A visual sample entry: eight bytes of its own, sixteen reserved, then the size.
  assert.deepEqual([mp4.readUInt16BE(entry.start + 24), mp4.readUInt16BE(entry.start + 26)], [1280, 720]);
});

test('each clip runs five seconds, picture and sound', () => {
  // Wherever the picture is, alone or beside the sound: 125 frames, the last at 4.96 s.
  for (const clip of WEBM.flatMap((f) => [f.file, f.stream[0]])) {
    const buf = read(clip);
    const id = number(buf, child(buf, picture(buf), TRACK_NUMBER));
    const frames = blocks(buf).filter((b) => b.track === id);
    assert.equal(frames.length, 125, clip.url);
    assert.deepEqual([frames[0].time, frames[124].time], [0, 4960], clip.url);
    assert.ok(frames[0].key, `${clip.url} opens on a keyframe`);
  }

  // And the sound: Opus in 20 ms packets, from the start to the end.
  for (const clip of [WEBM[0].stream[1], ...WEBM.map((f) => f.file)]) {
    const buf = read(clip);
    const id = number(buf, child(buf, sound(buf), TRACK_NUMBER));
    const packets = blocks(buf).filter((b) => b.track === id);
    assert.ok(packets.length >= 250 && packets.length <= 252, `${clip.url} has ${packets.length} packets of sound`);
    assert.ok(packets[0].time <= 20, `${clip.url} has sound from the start`);
    const last = packets[packets.length - 1].time;
    assert.ok(last >= 4960 && last <= 5020, `${clip.url} has sound to the end (${last} ms)`);
  }

  // The MP4 says how many samples each fragment holds, track by track.
  const mp4 = read(H264.file);
  const samples = mp4Samples(mp4);
  assert.equal(samples.get(trackId(mp4, 0)), 125, 'frames of H.264');
  // AAC at 48 kHz is 1024 samples a frame: 5 s is 234.4 of them, plus the encoder's lead-in.
  const aac = samples.get(trackId(mp4, 1));
  assert.ok(aac >= 234 && aac <= 237, `${aac} frames of AAC`);
});

test('the film-rate second is one second, at about the bit rate of a film', () => {
  for (const { film } of WEBM) {
    const buf = read(film);
    const frames = blocks(buf);
    assert.equal(frames.length, 25, film.url);
    assert.deepEqual([frames[0].time, frames[24].time], [0, 960]);
    // One keyframe, at the start: appended again, each copy stands alone.
    assert.deepEqual(frames.map((f) => f.key), [true, ...Array(24).fill(false)], film.url);
    const megabits = (buf.length * 8) / 1e6;
    assert.ok(megabits > 1.8 && megabits < 2.2, `${film.url} is ${megabits.toFixed(2)} Mbit/s`);
  }
});

test('together they stay small enough to live in the repository', () => {
  const total = CLIPS.reduce((sum, clip) => sum + read(clip).length, 0);
  assert.ok(total < 1536 * 1024, `${total} bytes`);
});

function range(box) {
  return [box.start, box.end];
}
