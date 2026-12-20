#!/usr/bin/env bash
set -euo pipefail

# Reproducible media preparation script for the ASCII Rickroll website.
# Usage: ./scripts/prepare-media.sh <input-video-path> [output-mp4-path]
#
# Crops the 16:9 letterboxed/pillarboxed YouTube master to its native 4:3 active
# frame (476x356 -> 320x240) and encodes a compact H.264 + AAC fast-start MP4
# suitable for instant streaming on static hosts (GitHub Pages / Cloudflare Pages).

INPUT="${1:?Usage: $0 <input-video-path> [output-mp4-path]}"
OUTPUT="${2:-assets/rickroll.mp4}"

mkdir -p "$(dirname "$OUTPUT")"

ffmpeg -y -i "$INPUT" \
  -vf "crop=476:356:82:2,scale=320:240:flags=lanczos,setsar=1" \
  -c:v libx264 -profile:v main -level 3.1 -pix_fmt yuv420p \
  -crf 25 -preset slow -g 50 \
  -c:a aac -b:a 96k -ac 2 -ar 44100 \
  -movflags +faststart \
  "$OUTPUT"

echo "Prepared $OUTPUT ($(du -h "$OUTPUT" | cut -f1))"
