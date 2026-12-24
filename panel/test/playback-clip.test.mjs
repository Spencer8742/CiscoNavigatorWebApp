import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

/**
 * The clip behind Settings → Video playback is a binary nobody can read in
 * a diff, so this reads it instead.
 *
 * The panel asks the engine "can you play CLIP_TYPE?" and then plays the
 * file. If the two ever disagree — the clip re-encoded at another profile,
 * or the string edited on its own — the screen would report an answer to a
 * question about a different video, and nothing would look wrong. The codec
 * strings are therefore rebuilt here from the bytes of the file itself.
 *
 * It also has to be the right shape: header first, then fragments. That is
 * what lets one file be appended to a Media Source buffer whole and also be
 * played from its address by a server that does not answer range requests.
 */

const bundle = await build({
  entryPoints: [new URL('../src/media/playback-test.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const { CLIP_TYPE, CLIP_URL } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

// Read from the address the panel plays: everything in panel/public is
// served from the root, so a clip renamed on one side only is not found.
const clip = readFileSync(new URL(`../public${CLIP_URL}`, import.meta.url));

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
function sampleEntry(nth, fixedFields) {
  const stsd = descend(clip, ['moov', ['trak', nth], 'mdia', 'minf', 'stbl', 'stsd']);
  const [entry] = boxes(clip, stsd.start + 8, stsd.end);
  return { type: entry.type, inside: boxes(clip, entry.start + fixedFields, entry.end) };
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

test('the header comes first and the media in fragments', () => {
  const top = boxes(clip).map((b) => b.type);
  assert.deepEqual(top.slice(0, 2), ['ftyp', 'moov']);
  assert.ok(top.indexOf('moof') > 1, 'a movie fragment follows the header');
  assert.ok(top.indexOf('mdat') > top.indexOf('moof'), 'no media before the first fragment');
  assert.ok(boxes(clip, ...range(descend(clip, ['moov']))).some((b) => b.type === 'mvex'), 'declared as fragmented');
});

test('the codecs in the file are the ones the panel asks about', () => {
  const video = sampleEntry(0, 78);
  assert.equal(video.type, 'avc1');
  const avcC = video.inside.find((b) => b.type === 'avcC');
  assert.ok(avcC, 'an avcC box in the video sample entry');
  // configurationVersion, then profile, constraint flags and level: the
  // three bytes a codec string spells out in hex.
  const avc = `avc1.${clip.toString('hex', avcC.start + 1, avcC.start + 4)}`;

  const audio = sampleEntry(1, 28);
  assert.equal(audio.type, 'mp4a');
  const esds = audio.inside.find((b) => b.type === 'esds');
  assert.ok(esds, 'an esds box in the audio sample entry');
  const es = descriptor(clip, esds.start + 4);
  assert.equal(es.tag, 0x03, 'an ES descriptor');
  const config = descriptor(clip, es.start + 3);
  assert.equal(config.tag, 0x04, 'a decoder config descriptor');
  const objectType = clip[config.start];
  const specific = descriptor(clip, config.start + 13);
  assert.equal(specific.tag, 0x05, 'decoder specific info');
  // AudioSpecificConfig opens with the five-bit audio object type.
  const aac = `mp4a.${objectType.toString(16)}.${clip[specific.start] >> 3}`;

  assert.equal(`video/mp4; codecs="${avc}, ${aac}"`, CLIP_TYPE);
});

test('it stays small enough to live in the repository', () => {
  assert.ok(clip.length < 150 * 1024, `${clip.length} bytes`);
});

function range(box) {
  return [box.start, box.end];
}
