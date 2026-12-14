"""MediaMTX integration: path naming, ffmpeg transcode commands, config sync via the v3 control API."""

from __future__ import annotations

import asyncio
import logging
import re
import shlex
from urllib.parse import quote, urlparse, urlunparse

import httpx
from sqlmodel import Session, select

from ..config import get_settings
from ..db import engine
from ..models import Camera

log = logging.getLogger(__name__)
settings = get_settings()

MANAGED_PATH = re.compile(r"^cam\d+(_sub|_h265)?(_web)?$")


# ------------------------------------------------------------------ naming
def path_main(cam_id: int) -> str:
    return f"cam{cam_id}"


def path_sub(cam_id: int) -> str:
    return f"cam{cam_id}_sub"


def path_h265(cam_id: int) -> str:
    return f"cam{cam_id}_h265"


def path_web(path: str) -> str:
    """Browser-compatible H.264 rendition of an (H.265) path."""
    return f"{path}_web"


def needs_web(codec: str | None) -> bool:
    # Unknown codec -> provide the fallback too; it is on-demand so it costs nothing unless used.
    return codec in ("H265", None)


def stream_paths(cam: Camera) -> dict[str, str | None]:
    """Logical stream -> MediaMTX path the browser should play (+ H.264 '_web' fallbacks for HEVC)."""
    assert cam.id is not None
    main = path_main(cam.id)
    sub = path_sub(cam.id) if cam.sub_url else None
    main_web = path_web(main) if needs_web(cam.main_codec) else None
    sub_web = path_web(sub) if sub and needs_web(cam.sub_codec) else None

    h265 = h265_web = None
    if cam.main_codec == "H265":
        h265, h265_web = main, main_web  # already HEVC, no transcode needed
    elif cam.h265_enabled:
        h265 = path_h265(cam.id)
        h265_web = path_web(h265)
    return {"main": main, "sub": sub, "h265": h265, "main_web": main_web, "sub_web": sub_web, "h265_web": h265_web}


def record_path(cam: Camera) -> str:
    """MediaMTX path that is recorded (and played back) for this camera."""
    assert cam.id is not None
    return path_sub(cam.id) if cam.record_stream == "sub" and cam.sub_url else path_main(cam.id)


def record_codec(cam: Camera) -> str | None:
    return cam.sub_codec if record_path(cam).endswith("_sub") else cam.main_codec


def recording_conf(cam: Camera, path: str) -> dict:
    """Recorder settings for a source path. recordPath is always set so old footage stays playable
    after recording is switched off (the playback server locates files through it)."""
    days = max(0, cam.record_retention_days or 0)
    return {
        "record": bool(cam.record_enabled and cam.enabled and path == record_path(cam)),
        "recordPath": f"{settings.recordings_dir.rstrip('/')}/%path/%Y-%m-%d_%H-%M-%S-%f",
        "recordFormat": "fmp4",
        "recordPartDuration": settings.record_part_duration,
        "recordSegmentDuration": settings.record_segment_duration,
        "recordDeleteAfter": f"{days}d" if days else "0s",
    }


def with_credentials(url: str, username: str | None, password: str | None) -> str:
    if not username:
        return url
    u = urlparse(url)
    if u.username:  # URL already carries credentials
        return url
    host = u.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    port = f":{u.port}" if u.port else ""
    creds = quote(username, safe="") + (":" + quote(password or "", safe="") if password else "")
    return urlunparse(u._replace(netloc=f"{creds}@{host}{port}"))


def strip_credentials(url: str) -> tuple[str, str | None, str | None]:
    u = urlparse(url)
    if not u.username:
        return url, None, None
    from urllib.parse import unquote

    host = u.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    port = f":{u.port}" if u.port else ""
    return urlunparse(u._replace(netloc=f"{host}{port}")), unquote(u.username), unquote(u.password or "")


# ------------------------------------------------------------------ transcoding
def _join(args: list[str]) -> str:
    # $VARS are expanded by MediaMTX, so leave those unquoted.
    return " ".join(a if "$" in a else shlex.quote(a) for a in args)


def h264_ffmpeg_command(source_path: str) -> str:
    """Decode an H.265 path and re-encode to H.264 so any browser can play it (runOnDemand)."""
    src = f"rtsp://127.0.0.1:$RTSP_PORT/{source_path}"
    out = "rtsp://127.0.0.1:$RTSP_PORT/$MTX_PATH"
    enc = settings.web_encoder
    gop = str(settings.h265_gop)
    br = settings.web_bitrate
    h = settings.web_max_height
    scale = f"scale=-2:min({h}\\,ih)" if h else None

    pre: list[str] = []
    if enc == "h264_vaapi":
        pre = ["-vaapi_device", settings.vaapi_device]
        venc = ["-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-b:v", br, "-g", gop, "-bf", "0"]
    elif enc == "h264_qsv":
        venc = (["-vf", scale] if scale else []) + ["-c:v", "h264_qsv", "-preset", "veryfast", "-b:v", br, "-g", gop, "-bf", "0"]
    elif enc == "h264_nvenc":
        venc = (["-vf", scale] if scale else []) + ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll", "-b:v", br, "-g", gop, "-bf", "0"]
    else:  # libx264 (CPU)
        venc = (["-vf", scale] if scale else []) + [
            "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "main",
            "-pix_fmt", "yuv420p", "-b:v", br, "-maxrate", br, "-bufsize", br,
            "-g", gop, "-keyint_min", gop, "-bf", "0",
        ]
    return _join([
        settings.ffmpeg_bin, "-hide_banner", "-loglevel", "error",
        *pre, "-rtsp_transport", "tcp", "-i", src,
        "-an", *venc, "-f", "rtsp", "-rtsp_transport", "tcp", out,
    ])


def h265_ffmpeg_command(source_path: str) -> str:
    """ffmpeg command run by MediaMTX (runOnDemand). $RTSP_PORT / $MTX_PATH are expanded by MediaMTX."""
    src = f"rtsp://127.0.0.1:$RTSP_PORT/{source_path}"
    out = "rtsp://127.0.0.1:$RTSP_PORT/$MTX_PATH"
    enc = settings.h265_encoder
    gop = str(settings.h265_gop)
    br = settings.h265_bitrate

    pre: list[str] = []
    if enc == "hevc_vaapi":
        pre = ["-vaapi_device", settings.vaapi_device]
        venc = ["-vf", "format=nv12,hwupload", "-c:v", "hevc_vaapi", "-b:v", br, "-g", gop, "-bf", "0"]
    elif enc == "hevc_qsv":
        venc = ["-c:v", "hevc_qsv", "-preset", "veryfast", "-b:v", br, "-g", gop, "-bf", "0"]
    elif enc == "hevc_nvenc":
        venc = ["-c:v", "hevc_nvenc", "-preset", "p1", "-tune", "ll", "-b:v", br, "-g", gop, "-bf", "0"]
    else:  # libx265 (CPU)
        venc = [
            "-c:v", "libx265", "-preset", settings.h265_preset, "-tune", "zerolatency",
            "-pix_fmt", "yuv420p", "-b:v", br,
            "-x265-params", f"keyint={gop}:min-keyint={gop}:bframes=0:repeat-headers=1:log-level=error",
        ]

    args = [
        settings.ffmpeg_bin, "-hide_banner", "-loglevel", "error",
        *pre, "-rtsp_transport", "tcp", "-i", src,
        "-an", *venc, "-tag:v", "hvc1",
        "-f", "rtsp", "-rtsp_transport", "tcp", out,
    ]
    return _join(args)


# ------------------------------------------------------------------ desired config
def desired_paths(cameras: list[Camera]) -> dict[str, dict]:
    paths: dict[str, dict] = {}
    for cam in cameras:
        if cam.id is None:
            continue
        if not cam.enabled:
            # Not pulled from the camera, but keep the recorded path known so its footage stays playable.
            rp = record_path(cam)
            paths[rp] = {"source": "publisher", **recording_conf(cam, rp)}
            continue
        common = {"rtspTransport": cam.rtsp_transport, "sourceOnDemand": False}
        main = path_main(cam.id)
        paths[main] = {"source": with_credentials(cam.main_url, cam.username, cam.password), **common, **recording_conf(cam, main)}
        if cam.sub_url:
            sub = path_sub(cam.id)
            paths[sub] = {"source": with_credentials(cam.sub_url, cam.username, cam.password), **common, **recording_conf(cam, sub)}
        if cam.h265_enabled and cam.main_codec != "H265":
            paths[path_h265(cam.id)] = _on_demand(h265_ffmpeg_command(path_main(cam.id)))
        # H.265 -> H.264 renditions for browsers without HEVC decoding.
        sp = stream_paths(cam)
        for src_key in ("main", "sub", "h265"):
            src, web = sp[src_key], sp[f"{src_key}_web"]
            if src and web and web not in paths:
                paths[web] = _on_demand(h264_ffmpeg_command(src), timeout="30s")
    return paths


def _on_demand(cmd: str, timeout: str = "20s") -> dict:
    return {
        "source": "publisher",
        "runOnDemand": cmd,
        "runOnDemandRestart": True,
        "runOnDemandStartTimeout": timeout,
        "runOnDemandCloseAfter": "10s",
    }


# ------------------------------------------------------------------ config comparison
_DUR = re.compile(r"^(\d+(?:\.\d+)?(?:d|h|ms|m|s|us|µs|ns))+$")
_DUR_PART = re.compile(r"(\d+(?:\.\d+)?)(d|h|ms|m|s|us|µs|ns)")
_UNIT = {"d": 86400, "h": 3600, "m": 60, "s": 1, "ms": 1e-3, "us": 1e-6, "µs": 1e-6, "ns": 1e-9}


def _dur_seconds(v: object) -> float | None:
    if not isinstance(v, str) or not _DUR.match(v):
        return None
    return sum(float(n) * _UNIT[u] for n, u in _DUR_PART.findall(v))


def _same(cur: object, want: object) -> bool:
    """MediaMTX echoes durations in its own format ("10m" -> "10m0s"), so compare those by value."""
    if cur == want:
        return True
    a, b = _dur_seconds(cur), _dur_seconds(want)
    return a is not None and a == b


# ------------------------------------------------------------------ API client
class MediaMTX:
    def __init__(self) -> None:
        auth = (settings.mediamtx_api_user, settings.mediamtx_api_pass or "") if settings.mediamtx_api_user else None
        self.client = httpx.AsyncClient(base_url=settings.mediamtx_api_url, timeout=5.0, auth=auth)
        self._lock = asyncio.Lock()
        self.last_error: str | None = None

    async def close(self) -> None:
        await self.client.aclose()

    async def _list_all(self, endpoint: str) -> list[dict]:
        items: list[dict] = []
        page = 0
        while True:
            r = await self.client.get(endpoint, params={"page": page, "itemsPerPage": 200})
            r.raise_for_status()
            data = r.json()
            items.extend(data.get("items") or [])
            page += 1
            if page >= int(data.get("pageCount") or 1):
                return items

    async def is_online(self) -> bool:
        try:
            r = await self.client.get("/v3/config/global/get")
            return r.status_code == 200
        except httpx.HTTPError:
            return False

    async def path_status(self) -> dict[str, dict]:
        try:
            return {p["name"]: p for p in await self._list_all("/v3/paths/list")}
        except httpx.HTTPError as e:
            self.last_error = str(e)
            return {}

    async def sync(self) -> None:
        """Reconcile MediaMTX path config with the camera table, then learn codecs from live streams."""
        async with self._lock:
            await self._reconcile()
            if self.last_error is None and await self._detect_codecs():
                await self._reconcile()  # codec changes may add/remove '_web' renditions

    async def _detect_codecs(self) -> bool:
        """Set main/sub codec from what the camera actually sends (MediaMTX track info)."""
        status = await self.path_status()
        changed = False
        with Session(engine) as s:
            for cam in s.exec(select(Camera)).all():
                assert cam.id is not None
                for attr, path in (("main_codec", path_main(cam.id)), ("sub_codec", path_sub(cam.id))):
                    st = status.get(path)
                    if not st or not st.get("ready"):
                        continue
                    codec = next((t for t in st.get("tracks") or [] if t in ("H264", "H265")), None)
                    if codec and getattr(cam, attr) != codec:
                        log.info("camera %s: detected %s=%s", cam.id, attr, codec)
                        setattr(cam, attr, codec)
                        if attr == "main_codec" and codec == "H265":
                            cam.h265_enabled = False  # native HEVC, transcode unnecessary
                        s.add(cam)
                        changed = True
            if changed:
                s.commit()
        return changed

    async def _reconcile(self) -> None:
        with Session(engine) as s:
            cameras = list(s.exec(select(Camera)).all())
        want = desired_paths(cameras)
        try:
            current = {p["name"]: p for p in await self._list_all("/v3/config/paths/list")}
            for name, conf in want.items():
                cur = current.get(name)
                if cur is None:
                    await self._req("POST", f"/v3/config/paths/add/{name}", conf)
                elif not all(_same(cur.get(k), v) for k, v in conf.items()):
                    await self._req("POST", f"/v3/config/paths/replace/{name}", conf)
            for name in current:
                if MANAGED_PATH.match(name) and name not in want:
                    await self._req("DELETE", f"/v3/config/paths/delete/{name}")
            self.last_error = None
        except httpx.HTTPError as e:
            if self.last_error != str(e):
                log.warning("MediaMTX sync failed: %s", e)
            self.last_error = str(e)

    async def _req(self, method: str, url: str, body: dict | None = None) -> None:
        r = await self.client.request(method, url, json=body)
        if r.status_code >= 400:
            log.error("MediaMTX %s %s -> %s %s", method, url, r.status_code, r.text)
            r.raise_for_status()

    async def run_sync_loop(self) -> None:
        while True:
            await self.sync()
            await asyncio.sleep(settings.mediamtx_sync_interval)


mediamtx = MediaMTX()
