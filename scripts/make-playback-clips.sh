#!/usr/bin/env bash
#
# Regenerate the clips behind Settings -> Video playback
# (panel/src/media/playback-test.ts), into panel/public.
#
# Committed binaries, which this repository otherwise avoids: video cannot be
# produced without an encoder, and the image carries none. So the files are
# small and this is exactly how they were made, and
# panel/test/playback-clip.test.mjs reads the codecs back out of each one so
# the panel never asks the engine about one thing and plays another.
#
# Four clips of one picture, to see and hear:
#
#  - H.264 High@3.1 with AAC-LC in MP4: what Plex's transcoder sends a
#    browser. A Room Navigator does not play it -- its Qt WebEngine is built
#    without the licensed codecs (docs/ROOMOS.md §9) -- and the clip stays so
#    that the screen says so on the device rather than in a document.
#  - VP9, VP8 and AV1, each with Opus, in WebM: what such an engine does
#    play, and so what video for it would have to be converted to. Three,
#    because which of them a given panel decodes is the thing to find out.
#
# Each is 1280x720 at 25 fps for five seconds:
#
#  - Colour bars with a white line crossing once, left to right: movement
#    that is obviously smooth or obviously not, and a picture whose end is
#    visible.
#  - A steady 880 Hz tone at about -10 dBFS: high enough for a small speaker,
#    quiet enough for five seconds of it on a loud one.
#  - A keyframe every second, and for MP4 the header first with the media in
#    fragments: one file that both plays from its address and can be appended
#    to a Media Source buffer whole.
#
# A WebM clip comes three ways: whole, and as its picture and its sound apart.
# Media Source refuses the whole one. ffmpeg interleaves packets by the time
# they carry, then writes Opus up to 7 ms later than that to make room for
# the codec's lead-in, so a sound block lands after a picture block it was
# placed before -- and Chromium's stream parser stops at the first block
# that runs backwards ("Got a block with a timecode before the previous
# block"). Played from its address the file is fine. So a stream is fed a
# buffer per track, as DASH does it, and each clip has its picture and its
# sound in a file apart for that. One sound track serves all three.
#
# Bars are no work to decode, though: nearly every block of every frame is a
# copy of the last. So three more, for the codecs a panel might be sent:
#
#  - One second of 720p at about 2 Mbit/s, the rate of a film: a detailed
#    still rocking slowly under grain, so every block moves by a fraction of
#    a pixel and carries a residual, as live action does.
#  - It ends where it began. The panel appends it to a Media Source buffer
#    five times over, which is five seconds of film-rate decoding out of a
#    quarter of a megabyte.
#  - No sound: the same second five times would click at every join.
#
#   scripts/make-playback-clips.sh
#
# Needs ffmpeg with libx264, libvpx, libsvtav1 and libopus. The output is
# byte-for-byte repeatable with the same ffmpeg; a different build may encode
# differently, which the test does not mind as long as the codecs are the same.
set -euo pipefail

out="$(cd "$(dirname "$0")/.." && pwd)/panel/public"
seconds=5

tone=(-f lavfi -i "sine=frequency=880:sample_rate=48000:duration=${seconds},volume=3,aformat=channel_layouts=stereo")
bars=(
  -f lavfi -i "smptehdbars=size=1280x720:rate=25"
  -f lavfi -i "color=c=white:size=24x720:rate=25"
  "${tone[@]}"
  -filter_complex "[0][1]overlay=x='t*(1280-24)/${seconds}':y=0,format=yuv420p[v]"
  -t "${seconds}"
)
both=(-map "[v]" -map 2:a)
picture=(-map "[v]")
keyframes=(-g 25 -keyint_min 25)
repeatable=(-map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact)

h264=(-c:v libx264 -profile:v high -level 3.1 -preset slow -crf 26 "${keyframes[@]}" -sc_threshold 0)
aac=(-c:a aac -b:a 64k -ar 48000 -ac 2)
vp9=(-c:v libvpx-vp9 -crf 34 -b:v 0 -deadline good -cpu-used 2 -row-mt 1 "${keyframes[@]}")
# No alternate reference frames: they are frames in the stream that are never
# shown, which would make the frame count disagree with the other clips'.
vp8=(-c:v libvpx -crf 20 -b:v 250k -deadline good -cpu-used 2 -auto-alt-ref 0 "${keyframes[@]}")
av1=(-c:v libsvtav1 -preset 6 -crf 38 "${keyframes[@]}")
opus=(-c:a libopus -b:a 64k -ac 2)

# SVT-AV1 prints its configuration whatever ffmpeg's log level; errors only.
export SVT_LOG=1

encode() {
  local file="$1"
  shift
  ffmpeg -hide_banner -loglevel error -y "$@" "${repeatable[@]}" "${out}/${file}"
  printf '%s: %s bytes\n' "${file}" "$(wc -c < "${out}/${file}")"
}

encode playback-h264-aac.mp4 "${bars[@]}" "${both[@]}" "${h264[@]}" "${aac[@]}" \
  -movflags +frag_keyframe+empty_moov+default_base_moof

# Whole, for playing from an address.
encode playback-vp9-opus.webm "${bars[@]}" "${both[@]}" "${vp9[@]}" "${opus[@]}"
encode playback-vp8-opus.webm "${bars[@]}" "${both[@]}" "${vp8[@]}" "${opus[@]}"
encode playback-av1-opus.webm "${bars[@]}" "${both[@]}" "${av1[@]}" "${opus[@]}"

# A track each, for Media Source. Encoded again rather than cut from the
# files above: the encoders repeat themselves exactly, and a copy would
# carry the whole clip's 7 ms over into each track.
encode playback-vp9.webm "${bars[@]}" "${picture[@]}" "${vp9[@]}"
encode playback-vp8.webm "${bars[@]}" "${picture[@]}" "${vp8[@]}"
encode playback-av1.webm "${bars[@]}" "${picture[@]}" "${av1[@]}"
encode playback-opus.webm "${tone[@]}" -t "${seconds}" "${opus[@]}"

# The film-rate second. A fixed quantiser each, found by trying: rate control
# has no time to settle in 25 frames, and lands anywhere from 1.6 to 6 Mbit/s.
film=(
  -f lavfi -i "mandelbrot=size=1440x810:rate=25:start_scale=0.02:end_scale=0.02:maxiter=400,trim=end_frame=1,loop=loop=-1:size=1,setpts=N/25/TB,rotate=a='0.03*sin(2*PI*t)',crop=1280:720,noise=alls=4:allf=t,format=yuv420p"
  -t 1 -an
)

encode playback-vp9-film.webm "${film[@]}" \
  -c:v libvpx-vp9 -crf 46 -b:v 0 -deadline good -cpu-used 2 -row-mt 1 "${keyframes[@]}"

encode playback-vp8-film.webm "${film[@]}" \
  -c:v libvpx -qmin 44 -qmax 44 -b:v 2000k -deadline good -cpu-used 2 -auto-alt-ref 0 "${keyframes[@]}"

encode playback-av1-film.webm "${film[@]}" \
  -c:v libsvtav1 -preset 6 -crf 44 "${keyframes[@]}"
