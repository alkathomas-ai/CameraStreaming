import asyncio

from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, select

from ..config import get_settings
from ..db import get_session
from ..models import Camera
from ..onvif.client import OnvifAuthError, OnvifClient, OnvifError, fix_rtsp_host
from ..onvif.discovery import discover
from ..schemas import OnvifProbeRequest

router = APIRouter(prefix="/api/onvif", tags=["onvif"])
settings = get_settings()


@router.post("/discover")
async def discover_devices(timeout: float | None = None, session: Session = Depends(get_session)):
    """WS-Discovery multicast probe on all local interfaces."""
    t = min(max(timeout or settings.discovery_timeout, 1.0), 15.0)
    devices = await asyncio.to_thread(discover, t)
    known_hosts = {c.host for c in session.exec(select(Camera)).all() if c.host}
    return [{**d.to_dict(), "already_added": d.host in known_hosts} for d in devices]


@router.post("/probe")
async def probe_device(req: OnvifProbeRequest):
    """Authenticate to an ONVIF device and fetch device info + media profiles with RTSP URIs."""
    async with OnvifClient(req.host, req.port, req.username, req.password, timeout=settings.onvif_timeout) as cli:
        try:
            await cli.sync_time()
            try:
                info = await cli.get_device_information()
            except OnvifAuthError:
                raise
            except OnvifError:
                info = {}
            profiles = await cli.get_profiles()
        except OnvifAuthError as e:
            raise HTTPException(401, str(e))
        except OnvifError as e:
            raise HTTPException(502, str(e))

    out = []
    for p in profiles:
        d = p.to_dict()
        d["rtsp_url"] = fix_rtsp_host(p.rtsp_url, req.host)
        out.append(d)
    # Highest resolution first -> natural main/sub choice in the UI.
    out.sort(key=lambda d: (d["width"] or 0) * (d["height"] or 0), reverse=True)
    return {"device": info, "profiles": out}
