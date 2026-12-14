"""ffprobe helper to validate an RTSP URL and detect its codec/resolution."""

from __future__ import annotations

import asyncio
import json
import re

from ..config import get_settings
from ..onvif.client import normalize_codec

settings = get_settings()

_CREDS = re.compile(r"(rtsps?://)[^/@\s]+@")


def redact(text: str) -> str:
    """Hide user:password in any RTSP URL inside a message."""
    return _CREDS.sub(r"\1***@", text)


async def probe_rtsp(url: str, transport: str = "tcp", timeout: float = 10.0) -> dict:
    args = [settings.ffprobe_bin, "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=codec_name,width,height,avg_frame_rate",
            "-of", "json"]
    if transport in ("tcp", "udp"):
        args += ["-rtsp_transport", transport]
    args += ["-timeout", str(int(timeout * 1_000_000)), url]
    try:
        proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout + 2)
    except FileNotFoundError:
        return {"ok": False, "error": "ffprobe not found on server"}
    except asyncio.TimeoutError:
        proc.kill()
        return {"ok": False, "error": "Timed out connecting to stream"}

    if proc.returncode != 0:
        msg = err.decode(errors="replace").strip().splitlines()
        return {"ok": False, "error": redact(msg[-1]) if msg else "ffprobe failed"}

    streams = json.loads(out or b"{}").get("streams") or []
    if not streams:
        return {"ok": False, "error": "No video stream found"}
    st = streams[0]
    fps = None
    if (r := st.get("avg_frame_rate")) and "/" in r:
        n, d = r.split("/")
        fps = round(int(n) / int(d), 2) if int(d) else None
    w, h = st.get("width"), st.get("height")
    return {
        "ok": True,
        "codec": normalize_codec(st.get("codec_name")),
        "resolution": f"{w}x{h}" if w and h else None,
        "fps": fps,
    }
