from datetime import datetime, timezone

from sqlmodel import Field, SQLModel


def _now() -> datetime:
    return datetime.now(timezone.utc)


class CameraBase(SQLModel):
    name: str
    host: str | None = None
    onvif_port: int | None = None
    username: str | None = None
    manufacturer: str | None = None
    model: str | None = None

    # Stream URLs are stored WITHOUT credentials; they are injected when pushed to MediaMTX.
    main_url: str
    main_codec: str | None = None
    main_resolution: str | None = None
    sub_url: str | None = None
    sub_codec: str | None = None
    sub_resolution: str | None = None

    # Publish an extra "<path>_h265" stream transcoded from the main stream.
    h265_enabled: bool = False
    rtsp_transport: str = "tcp"  # tcp | udp | automatic
    enabled: bool = True

    # Continuous recording by MediaMTX (fMP4 segments, original codec — no transcoding).
    record_enabled: bool = False
    record_stream: str = "main"  # main | sub
    record_retention_days: int = 7  # 0 = keep forever


class Camera(CameraBase, table=True):
    id: int | None = Field(default=None, primary_key=True)
    password: str | None = None
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)
