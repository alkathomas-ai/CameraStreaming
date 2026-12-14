from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=BASE_DIR / ".env", extra="ignore")

    # --- App ---
    app_name: str = "CCTV"
    database_url: str = f"sqlite:///{BASE_DIR / 'data' / 'cctv.db'}"
    cors_origins: list[str] = ["http://localhost:5173", "http://127.0.0.1:5173"]

    # --- MediaMTX ---
    mediamtx_api_url: str = "http://127.0.0.1:9997"
    mediamtx_api_user: str | None = None
    mediamtx_api_pass: str | None = None
    # Ports the *browser* uses to reach MediaMTX. Host defaults to the host the UI was loaded from.
    mediamtx_public_host: str | None = None
    mediamtx_webrtc_port: int = 8889
    mediamtx_hls_port: int = 8888
    mediamtx_rtsp_port: int = 8554
    # How often (s) camera paths are re-pushed to MediaMTX (survives MediaMTX restarts).
    mediamtx_sync_interval: float = 15.0

    # --- Transcoding (H.264 -> H.265) ---
    # ffmpeg binary as seen by the MediaMTX process (runOnDemand runs inside MediaMTX).
    ffmpeg_bin: str = "ffmpeg"
    ffprobe_bin: str = "ffprobe"
    # libx265 | hevc_vaapi | hevc_qsv | hevc_nvenc
    h265_encoder: str = "libx265"
    h265_bitrate: str = "2M"
    h265_preset: str = "ultrafast"
    h265_gop: int = 50
    vaapi_device: str = "/dev/dri/renderD128"

    # --- Browser fallback (H.265 -> H.264) for browsers that can't decode HEVC ---
    # libx264 | h264_vaapi | h264_qsv | h264_nvenc
    web_encoder: str = "libx264"
    web_bitrate: str = "3M"
    web_max_height: int = 1080  # downscale 4K etc. for the browser; 0 = keep source size

    # --- Recording / playback (MediaMTX recorder + playback server) ---
    # Directory MediaMTX writes recordings to; the backend reads it for storage stats / cleanup.
    # Must be the same directory for both processes (mount it into the MediaMTX container in Docker).
    recordings_dir: str = str(BASE_DIR.parent / "recordings")
    record_segment_duration: str = "10m"  # one file per 10 min -> retention deletes in 10-min steps
    record_part_duration: str = "1s"
    mediamtx_playback_url: str = "http://127.0.0.1:9996"
    # Transcode H.265 recordings to H.264 for browsers without HEVC (uses WEB_ENCODER / WEB_BITRATE).

    # --- Object detection (YOLOX on ONNX Runtime, sampled frames) ---
    # yolox_nano | yolox_tiny | yolox_s | yolox_m | yolox_l | yolox_x, or a path to a YOLOX-format .onnx
    detection_model: str = "yolox_s"
    detection_confidence: float = 0.5  # minimum score, 0..1
    # COCO class names and/or groups: person, vehicle (bicycle car motorcycle bus truck), animal; "*" = all 80
    detection_classes: str = "person,vehicle,animal"
    detection_interval: float = 1.0  # seconds between analysed frames per camera
    # Decode only keyframes (I-frames): much cheaper, but frames are then at most one per GOP
    # (typically 1-4 s). Set false to sample exactly every DETECTION_INTERVAL.
    detection_keyframes_only: bool = True
    detection_stream: str = "sub"  # sub | main — sub falls back to main when there is no working sub stream
    detection_frame_width: int = 960  # frames are downscaled to this width before analysis / snapshots
    detection_threads: int = 4  # ONNX Runtime CPU threads (shared by all cameras)
    detection_event_gap: float = 30.0  # seconds without the object before a new event starts
    detection_retention_days: int = 30  # events + snapshots

    # --- ONVIF ---
    discovery_timeout: float = 3.0
    onvif_timeout: float = 8.0


@lru_cache
def get_settings() -> Settings:
    return Settings()
