#!/usr/bin/env bash
#
# Regenerate panel/public/playback-test.mp4, the clip behind
# Settings -> Video playback (panel/src/media/playback-test.ts).
#
# A committed binary, which this repository otherwise avoids: H.264 cannot be
# produced without an encoder, and the image carries none. So the file is small
# and this is exactly how it was made, and panel/test/playback-clip.test.mjs
# reads the codecs back out of it so the panel never probes for one thing and
# plays another.
#
# What it is, and why each part:
#
#  - H.264 High@3.1 at 1280x720 with AAC-LC stereo: what Plex's transcoder
#    sends a browser, and the codec string in CLIP_TYPE.
#  - Fragmented MP4 with the header first: one file that both plays from its
#    address and can be appended to a Media Source buffer whole.
#  - Colour bars with a white line crossing once, left to right, in five
#    seconds: movement that is obviously smooth or obviously not, and a
#    picture whose end is visible.
#  - A steady 880 Hz tone at about -10 dBFS: high enough for a small speaker,
#    quiet enough for five seconds of it on a loud one.
#
#   scripts/make-playback-clip.sh          (needs ffmpeg with libx264)
set -euo pipefail

out="$(cd "$(dirname "$0")/.." && pwd)/panel/public/playback-test.mp4"
seconds=5

ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i "smptehdbars=size=1280x720:rate=25" \
  -f lavfi -i "color=c=white:size=24x720:rate=25" \
  -f lavfi -i "sine=frequency=880:sample_rate=48000:duration=${seconds},volume=3,aformat=channel_layouts=stereo" \
  -filter_complex "[0][1]overlay=x='t*(1280-24)/${seconds}':y=0,format=yuv420p[v]" \
  -map "[v]" -map 2:a -t "${seconds}" \
  -c:v libx264 -profile:v high -level 3.1 -preset slow -crf 26 \
  -g 25 -keyint_min 25 -sc_threshold 0 \
  -c:a aac -b:a 64k -ar 48000 -ac 2 \
  -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -movflags +frag_keyframe+empty_moov+default_base_moof \
  "${out}"

printf '%s: %s bytes\n' "${out}" "$(wc -c < "${out}")"
