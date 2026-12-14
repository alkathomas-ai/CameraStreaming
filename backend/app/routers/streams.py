import shutil

from fastapi import APIRouter, Depends
from sqlmodel import Session, select

from ..config import get_settings
from ..db import get_session
from ..models import Camera
from ..schemas import RtspTestRequest
from ..services.mediamtx import mediamtx, stream_paths, with_credentials
from ..services.probe import probe_rtsp

router = APIRouter(prefix="/api", tags=["streams"])
settings = get_settings()


def _summ(p: dict | None) -> dict | None:
    if not p:
        return None
    return {
        "ready": bool(p.get("ready")),
        "tracks": p.get("tracks") or [],
        "readers": len(p.get("readers") or []),
        "bytes_received": p.get("bytesReceived", 0),
        "bytes_sent": p.get("bytesSent", 0),
        "ready_time": p.get("readyTime"),
    }


@router.get("/streams/status")
async def streams_status(session: Session = Depends(get_session)):
    """Per-camera live status merged from MediaMTX /v3/paths/list."""
    status = await mediamtx.path_status()
    out = {}
    for cam in session.exec(select(Camera)).all():
        paths = stream_paths(cam)
        out[cam.id] = {k: (_summ(status.get(v)) if v else None) for k, v in paths.items()}
    return out


@router.post("/streams/test")
async def test_stream(req: RtspTestRequest, session: Session = Depends(get_session)):
    """ffprobe an RTSP URL (codec / resolution / fps)."""
    username, password = req.username, req.password
    if req.camera_id and not password and (cam := session.get(Camera, req.camera_id)):
        username, password = username or cam.username, cam.password
    return await probe_rtsp(with_credentials(req.url, username, password), req.rtsp_transport)


@router.get("/system/config")
async def system_config():
    return {
        "app_name": settings.app_name,
        "mediamtx": {
            "public_host": settings.mediamtx_public_host,
            "webrtc_port": settings.mediamtx_webrtc_port,
            "hls_port": settings.mediamtx_hls_port,
            "rtsp_port": settings.mediamtx_rtsp_port,
        },
        "h265_encoder": settings.h265_encoder,
        "recordings_dir": settings.recordings_dir,
    }


@router.get("/system/health")
async def health():
    online = await mediamtx.is_online()
    return {
        "api": True,
        "mediamtx": online,
        "mediamtx_error": None if online else (mediamtx.last_error or "unreachable"),
        "ffmpeg": shutil.which(settings.ffmpeg_bin) is not None,
        "ffprobe": shutil.which(settings.ffprobe_bin) is not None,
        "h265_encoder": settings.h265_encoder,
    }
