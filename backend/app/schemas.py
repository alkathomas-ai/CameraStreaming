from datetime import datetime

from pydantic import BaseModel, Field

from .models import CameraBase


class CameraCreate(CameraBase):
    password: str | None = None


class CameraUpdate(BaseModel):
    name: str | None = None
    host: str | None = None
    onvif_port: int | None = None
    username: str | None = None
    password: str | None = None  # omit to keep, "" to clear
    main_url: str | None = None
    main_codec: str | None = None
    main_resolution: str | None = None
    sub_url: str | None = None
    sub_codec: str | None = None
    sub_resolution: str | None = None
    h265_enabled: bool | None = None
    rtsp_transport: str | None = None
    enabled: bool | None = None
    record_enabled: bool | None = None
    record_stream: str | None = Field(default=None, pattern="^(main|sub)$")
    record_retention_days: int | None = Field(default=None, ge=0, le=3650)


class StreamPaths(BaseModel):
    main: str
    sub: str | None
    h265: str | None
    # H.264 renditions of HEVC streams, for browsers without H.265 decoding
    main_web: str | None = None
    sub_web: str | None = None
    h265_web: str | None = None


class CameraRead(CameraBase):
    id: int
    has_password: bool
    streams: StreamPaths
    record_path: str  # MediaMTX path whose recordings are played back
    created_at: datetime
    updated_at: datetime


class OnvifProbeRequest(BaseModel):
    host: str
    port: int = 80
    username: str | None = None
    password: str | None = None


class RtspTestRequest(BaseModel):
    url: str
    username: str | None = None
    password: str | None = None
    rtsp_transport: str = Field(default="tcp", pattern="^(tcp|udp|automatic)$")
    camera_id: int | None = None  # use stored credentials of this camera when none are given
