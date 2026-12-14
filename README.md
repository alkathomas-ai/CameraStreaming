# Claude CCTV — Live Streaming

A CCTV live-view web app: **React (Vite + TS)** frontend, **FastAPI** backend, **MediaMTX** media server.
Light & dark themes inspired by Claude's design language.

## Features

- **ONVIF discovery** — WS-Discovery multicast probe on every server network interface.
- **ONVIF RTSP URL retrieval** — WS-Security (digest) auth with HTTP-Digest fallback, camera clock sync,
  Media2 profiles (H.265 aware) with Media1 fallback, `GetStreamUri` per profile, main/sub stream selection.
- **Manual RTSP cameras** with an ffprobe "Test" button (codec / resolution / fps detection).
- **MediaMTX relay** — each camera becomes `camN` (main) and `camN_sub` (sub) paths, pushed through the
  MediaMTX control API and re-synced every 15 s (survives MediaMTX restarts).
- **H.264 → H.265 transcoding** — optional `camN_h265` path; MediaMTX starts ffmpeg **on demand** when someone
  watches and stops it when nobody does. Encoder: `libx265`, `hevc_vaapi`, `hevc_qsv` or `hevc_nvenc`.
- **Live view** — 1/4/9/16 grids with paging, WebRTC (WHEP, sub-second latency) with automatic HLS fallback,
  auto reconnect, sub-stream in grids / main stream when maximised, per-tile stream switch, fullscreen.
- Health panel (API / MediaMTX / ffmpeg), light / dark / system theme.

## Architecture

```
Camera (RTSP, H.264/H.265) ──► MediaMTX ──► WebRTC :8889 / HLS :8888 ──► Browser (React)
                                  │  ▲
                 runOnDemand ffmpeg│  │ camN_h265 (HEVC)
                                  ▼  │
                               ffmpeg (libx265 / vaapi / qsv / nvenc)

FastAPI :8000  ── ONVIF (WS-Discovery + SOAP) ──► cameras
               ── control API :9997 ──► MediaMTX (paths camN, camN_sub, camN_h265)
               ── SQLite (cameras)
```

## Requirements

- Python 3.10+, Node 20.19+, `ffmpeg`/`ffprobe` on PATH (with libx265 or a HW HEVC encoder)
- MediaMTX ≥ 1.22 (`scripts/get-mediamtx.sh` downloads it)

## Quick start (development)

```bash
# 1. Backend deps
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && cd ..
# 2. Frontend deps
cd frontend && npm install && cd ..
# 3. Run everything (MediaMTX + API :8000 + UI :5173)
./scripts/dev.sh
```

Open http://localhost:5173 → **Discover** → *Scan network* → *Connect* (enter camera credentials) →
pick main/sub profiles → *Add camera*.

No camera handy? `./scripts/test-camera.sh` publishes a fake H.264 camera to
`rtsp://127.0.0.1:8554/testcam` (+ `testcam_low`); add it via **Cameras → Add camera**.

### Production

```bash
cd frontend && npm run build        # backend serves frontend/dist automatically
cd ../backend && .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000
```

## Ports

| Port | Service |
|------|---------|
| 8000 | FastAPI (UI in production) |
| 5173 | Vite dev server |
| 8554 | MediaMTX RTSP (re-stream: `rtsp://server:8554/cam1`) |
| 8889 | MediaMTX WebRTC/WHEP (HTTP) |
| 8189/udp | WebRTC media (ICE) |
| 8888 | MediaMTX HLS |
| 9997 | MediaMTX control API (localhost only) |
| 9996 | MediaMTX playback server (localhost only, proxied as `/api/playback`) |

Browsers must reach 8889, 8189/udp and 8888 on the server. If clients are on another network/NAT, set
`webrtcAdditionalHosts` in `mediamtx/mediamtx.yml` and `MEDIAMTX_PUBLIC_HOST` in `backend/.env`.

## H.265 in the browser

Many browsers can't decode HEVC (e.g. Chrome/Firefox without hardware HEVC support). For every H.265 stream —
a camera's native H.265 main/sub stream, or the transcoded `camN_h265` — the backend also publishes an
H.264 rendition `<path>_web`, produced **on demand by ffmpeg** inside MediaMTX (decode H.265 → encode H.264,
downscaled to `WEB_MAX_HEIGHT`). The player picks automatically:

1. Browser decodes HEVC over WebRTC → play the H.265 stream directly.
2. Browser decodes HEVC via MSE (e.g. Safari) → H.265 over HLS.
3. Otherwise → the `_web` H.264 rendition over WebRTC; the tile shows an **H.265→H.264** badge.

Stream codecs are auto-detected from the live stream, so manually added cameras with an unknown codec work too.
The H.265 originals stay untouched for re-streaming and recording.

CPU `libx265` is expensive (~1 core per 1080p stream at `ultrafast`). For many cameras, set
`H265_ENCODER=hevc_vaapi` (Intel/AMD iGPU) or `hevc_nvenc` (NVIDIA).

## Recording & playback

Turn on **Record** per camera (camera card or edit dialog). MediaMTX then records that camera's main (or sub)
path continuously as 10-minute fMP4 segments in `RECORDINGS_DIR/<path>/` (default `./recordings`), in the
**original codec** — no transcoding, almost no CPU. Old segments are deleted after the camera's retention
(days, `0` = forever). Disk use: roughly bitrate × time, e.g. 4 Mbit/s ≈ 43 GB per camera per day.

The **Playback** page shows a 24 h / 6 h / 1 h timeline of recorded spans for a camera and day. Click to seek,
use previous/next clip, 0.5×–4× speed, and download a clip in original quality. The backend proxies MediaMTX's
playback server through ffmpeg into a progressive fragmented MP4: stream copy for H.264, or for H.265 when
the browser decodes HEVC; otherwise it's transcoded to H.264 on the fly (`WEB_ENCODER`, badge **H.265→H.264**).

Deleting a camera deletes its recordings (`DELETE /api/cameras/{id}?keep_recordings=true` keeps them).

## Configuration

See `backend/.env.example`. MediaMTX settings live in `mediamtx/mediamtx.yml` — camera paths are managed by the
backend, don't add them there: the backend creates `camN`, `camN_sub`, `camN_h265`, `*_web` and their
recording settings at runtime through the control API (credentials stay out of the file, changes apply
without a restart, and a restarted MediaMTX is re-populated within 15 s).

## API

Interactive docs at http://localhost:8000/docs. Main endpoints:

- `POST /api/onvif/discover` · `POST /api/onvif/probe`
- `GET/POST /api/cameras` · `PATCH/DELETE /api/cameras/{id}`
- `GET /api/streams/status` · `POST /api/streams/test`
- `GET /api/playback/{id}/recordings?start=&end=` · `GET /api/playback/{id}/stream?start=&duration=&transcode=`
- `GET /api/playback/{id}/download?start=&duration=` · `GET /api/playback/storage`
- `GET /api/system/health` · `GET /api/system/config`

## Roadmap

- [x] Recording (MediaMTX recorder, fMP4 segments, per-camera retention)
- [x] Playback timeline, speed control, clip download
- [ ] Multi-camera synchronized playback, event/motion markers on the timeline
- [ ] User authentication, encrypted camera credentials
- [ ] PTZ control, snapshots, motion events
