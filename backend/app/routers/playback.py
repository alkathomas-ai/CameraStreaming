"""Playback of MediaMTX recordings.

MediaMTX records each camera's path as fMP4 segments (original codec, no CPU cost) and its playback
server (127.0.0.1:9996, not exposed) serves them:
  GET /list?path=cam1&start=..&end=..                 -> [{start, duration}] contiguous spans
  GET /get?path=cam1&start=..&duration=..&format=fmp4 -> media for a time window

The backend proxies those through ffmpeg so the browser always gets a clean fragmented MP4 that it
can play progressively: stream copy for H.264 (and H.265 where the browser decodes HEVC), or an
H.264 transcode for H.265 recordings on browsers without HEVC support.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlmodel import Session

from ..config import get_settings
from ..db import get_session
from ..models import Camera
from ..services.mediamtx import record_codec, record_path

router = APIRouter(prefix="/api/playback", tags=["playback"])
settings = get_settings()
log = logging.getLogger(__name__)

MAX_WINDOW = 3 * 3600  # seconds per request
CHUNK = 64 * 1024


def _camera(session: Session, cam_id: int) -> Camera:
    cam = session.get(Camera, cam_id)
    if not cam:
        raise HTTPException(404, "Camera not found")
    return cam


def _parse_time(value: str) -> datetime:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(422, f"Invalid time: {value!r}") from None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def _rfc3339(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


@router.get("/{cam_id}/recordings")
async def list_recordings(
    cam_id: int,
    start: str | None = Query(None, description="ISO time; default: everything"),
    end: str | None = Query(None),
    session: Session = Depends(get_session),
):
    """Recorded spans of a camera, optionally limited to [start, end]."""
    cam = _camera(session, cam_id)
    path = record_path(cam)
    params = {"path": path}
    if start:
        params["start"] = _rfc3339(_parse_time(start))
    if end:
        params["end"] = _rfc3339(_parse_time(end))
    try:
        async with httpx.AsyncClient(base_url=settings.mediamtx_playback_url, timeout=10) as c:
            r = await c.get("/list", params=params)
    except httpx.HTTPError as e:
        raise HTTPException(503, f"MediaMTX playback server unreachable: {e}") from None
    if r.status_code == 404 or (r.status_code == 400 and "no such file" in r.text):
        spans = []  # path unknown, never recorded, or nothing in range
    elif r.status_code >= 400:
        raise HTTPException(502, f"MediaMTX playback: {r.status_code} {r.text.strip()}")
    else:
        spans = [{"start": s["start"], "duration": float(s["duration"])} for s in r.json()]
    return {
        "camera_id": cam.id,
        "path": path,
        "codec": record_codec(cam),
        "recording": bool(cam.record_enabled and cam.enabled),
        "spans": spans,
    }


def _ffmpeg_args(src: str, codec: str | None, transcode: bool) -> list[str]:
    if transcode:
        br = settings.web_bitrate
        h = settings.web_max_height
        venc = (["-vf", f"scale=-2:min({h}\\,ih)"] if h else []) + [
            "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-pix_fmt", "yuv420p",
            "-b:v", br, "-maxrate", br, "-bufsize", br, "-g", "50", "-bf", "0",
        ]
        if settings.web_encoder == "h264_nvenc":
            venc = ["-c:v", "h264_nvenc", "-preset", "p1", "-b:v", br, "-g", "50", "-bf", "0"]
        elif settings.web_encoder == "h264_qsv":
            venc = ["-c:v", "h264_qsv", "-preset", "veryfast", "-b:v", br, "-g", "50", "-bf", "0"]
    else:
        venc = ["-c:v", "copy"] + (["-tag:v", "hvc1"] if codec == "H265" else [])
    return [
        settings.ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-nostdin",
        "-i", src,
        "-map", "0:v:0", *venc, "-an",
        "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        "pipe:1",
    ]


async def _ffmpeg_stream(args: list[str]):
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    assert proc.stdout and proc.stderr
    sent = 0
    try:
        while chunk := await proc.stdout.read(CHUNK):
            sent += len(chunk)
            yield chunk
        await proc.wait()
        if proc.returncode and not sent:
            log.warning("playback ffmpeg failed: %s", (await proc.stderr.read()).decode(errors="replace")[-500:])
    finally:  # client went away (seek / close) -> stop ffmpeg
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()


async def _open(cam: Camera, start: str, duration: float, transcode: bool, filename: str | None):
    if shutil.which(settings.ffmpeg_bin) is None:
        raise HTTPException(500, "ffmpeg not found")
    t0 = _parse_time(start)
    duration = max(1.0, min(duration, MAX_WINDOW))
    q = {"path": record_path(cam), "start": _rfc3339(t0), "duration": f"{duration:.3f}", "format": "fmp4"}
    src = f"{settings.mediamtx_playback_url}/get?{urlencode(q)}"

    # Fail fast with a proper status when there is no footage (ffmpeg would only say "invalid data").
    try:
        async with httpx.AsyncClient(timeout=10) as c:
            async with c.stream("GET", src) as r:
                if r.status_code >= 400:
                    body = (await r.aread()).decode(errors="replace").strip()
                    raise HTTPException(404 if r.status_code in (400, 404) else 502, body or "No recording at this time")
    except httpx.HTTPError as e:
        raise HTTPException(503, f"MediaMTX playback server unreachable: {e}") from None

    headers = {"Cache-Control": "no-store", "X-Transcoded": "1" if transcode else "0"}
    if filename:
        headers["Content-Disposition"] = f'attachment; filename="{filename}"'
    args = _ffmpeg_args(src, record_codec(cam), transcode)
    return StreamingResponse(_ffmpeg_stream(args), media_type="video/mp4", headers=headers)


@router.get("/{cam_id}/stream")
async def stream(
    cam_id: int,
    start: str,
    duration: float = Query(1800, gt=0),
    transcode: bool = Query(False, description="Re-encode H.265 to H.264 for browsers without HEVC"),
    session: Session = Depends(get_session),
):
    """Fragmented MP4 of the recording from `start` for `duration` seconds (progressive playback)."""
    cam = _camera(session, cam_id)
    return await _open(cam, start, duration, transcode and record_codec(cam) != "H264", None)


@router.get("/{cam_id}/download")
async def download(
    cam_id: int,
    start: str,
    duration: float = Query(300, gt=0),
    session: Session = Depends(get_session),
):
    """Download a clip in the original codec (MP4)."""
    cam = _camera(session, cam_id)
    t0 = _parse_time(start).astimezone()
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in cam.name)[:60]
    name = f"{safe}_{t0:%Y%m%d_%H%M%S}_{int(duration)}s.mp4"
    return await _open(cam, start, duration, False, name)


def _dir_size(root: Path) -> int:
    total = 0
    for p in root.rglob("*"):
        with contextlib.suppress(OSError):
            if p.is_file():
                total += p.stat().st_size
    return total


@router.get("/storage")
async def storage():
    root = Path(settings.recordings_dir)
    root.mkdir(parents=True, exist_ok=True)
    used = await asyncio.to_thread(_dir_size, root)
    du = shutil.disk_usage(root)
    return {"dir": str(root), "used_bytes": used, "free_bytes": du.free, "total_bytes": du.total}


def delete_recordings(cam_id: int) -> None:
    """Remove all footage of a camera (called when the camera is deleted)."""
    root = Path(settings.recordings_dir)
    for name in (f"cam{cam_id}", f"cam{cam_id}_sub"):
        d = root / name
        if d.is_dir() and d.resolve().parent == root.resolve():
            shutil.rmtree(d, ignore_errors=True)

