#!/usr/bin/env bash
# Publish a fake H.264 "camera" to MediaMTX at rtsp://127.0.0.1:8554/testcam (and a low-res /testcam_low)
# so you can try the UI without real hardware. Add it in the UI with "Add manually".
set -euo pipefail
ffmpeg -hide_banner -loglevel warning -re \
  -f lavfi -i "testsrc2=size=1920x1080:rate=25" \
  -f lavfi -i "testsrc2=size=640x360:rate=25" \
  -map 0:v -c:v libx264 -preset ultrafast -tune zerolatency -g 50 -bf 0 -b:v 3M -f rtsp -rtsp_transport tcp rtsp://127.0.0.1:8554/testcam \
  -map 1:v -c:v libx264 -preset ultrafast -tune zerolatency -g 50 -bf 0 -b:v 600k -f rtsp -rtsp_transport tcp rtsp://127.0.0.1:8554/testcam_low
