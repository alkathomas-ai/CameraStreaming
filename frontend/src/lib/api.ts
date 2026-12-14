export type Codec = "H264" | "H265" | string;
export type StreamKind = "main" | "sub" | "h265";

export interface StreamPaths {
  main: string;
  sub: string | null;
  h265: string | null;
  /** H.264 renditions of HEVC streams (server-side ffmpeg), for browsers without H.265 decoding. */
  main_web: string | null;
  sub_web: string | null;
  h265_web: string | null;
}

export interface Camera {
  id: number;
  name: string;
  host: string | null;
  onvif_port: number | null;
  username: string | null;
  has_password: boolean;
  manufacturer: string | null;
  model: string | null;
  main_url: string;
  main_codec: Codec | null;
  main_resolution: string | null;
  sub_url: string | null;
  sub_codec: Codec | null;
  sub_resolution: string | null;
  h265_enabled: boolean;
  rtsp_transport: "tcp" | "udp" | "automatic";
  enabled: boolean;
  record_enabled: boolean;
  record_stream: "main" | "sub";
  /** 0 = keep forever */
  record_retention_days: number;
  streams: StreamPaths;
  /** MediaMTX path whose recordings are played back */
  record_path: string;
}

export type CameraInput = Partial<Omit<Camera, "id" | "streams" | "has_password" | "record_path">> & { password?: string | null };

export interface RecordingSpan {
  start: string; // ISO
  duration: number; // seconds
}

export interface Recordings {
  camera_id: number;
  path: string;
  codec: Codec | null;
  recording: boolean;
  spans: RecordingSpan[];
}

export interface Storage {
  dir: string;
  used_bytes: number;
  free_bytes: number;
  total_bytes: number;
}

export interface PathStatus {
  ready: boolean;
  tracks: string[];
  readers: number;
  bytes_received: number;
  bytes_sent: number;
  ready_time: string | null;
}
export type StreamStatus = Record<string, Record<StreamKind, PathStatus | null>>;

export interface DiscoveredDevice {
  address: string;
  host: string;
  port: number;
  xaddrs: string[];
  name: string | null;
  hardware: string | null;
  location: string | null;
  already_added: boolean;
}

export interface OnvifProfile {
  token: string;
  name: string;
  encoding: Codec | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  bitrate_kbps: number | null;
  rtsp_url: string | null;
  resolution: string | null;
}

export interface OnvifProbeResult {
  device: { Manufacturer?: string; Model?: string; FirmwareVersion?: string; SerialNumber?: string };
  profiles: OnvifProfile[];
}

export interface SystemConfig {
  app_name: string;
  mediamtx: { public_host: string | null; webrtc_port: number; hls_port: number; rtsp_port: number };
  h265_encoder: string;
}

export interface Health {
  api: boolean;
  mediamtx: boolean;
  mediamtx_error: string | null;
  ffmpeg: boolean;
  ffprobe: boolean;
  h265_encoder: string;
}

export interface ProbeResult {
  ok: boolean;
  error?: string;
  codec?: Codec;
  resolution?: string;
  fps?: number;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail ?? j);
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, msg || `HTTP ${res.status}`);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

export const api = {
  cameras: () => req<Camera[]>("GET", "/api/cameras"),
  createCamera: (c: CameraInput) => req<Camera>("POST", "/api/cameras", c),
  updateCamera: (id: number, c: CameraInput) => req<Camera>("PATCH", `/api/cameras/${id}`, c),
  deleteCamera: (id: number, keepRecordings = false) =>
    req<void>("DELETE", `/api/cameras/${id}${keepRecordings ? "?keep_recordings=true" : ""}`),
  recordings: (id: number, start?: Date, end?: Date) => {
    const q = new URLSearchParams();
    if (start) q.set("start", start.toISOString());
    if (end) q.set("end", end.toISOString());
    return req<Recordings>("GET", `/api/playback/${id}/recordings?${q}`);
  },
  storage: () => req<Storage>("GET", "/api/playback/storage"),
  status: () => req<StreamStatus>("GET", "/api/streams/status"),
  testStream: (url: string, username?: string, password?: string, rtsp_transport = "tcp", camera_id?: number) =>
    req<ProbeResult>("POST", "/api/streams/test", { url, username, password, rtsp_transport, camera_id }),
  discover: (timeout?: number) =>
    req<DiscoveredDevice[]>("POST", `/api/onvif/discover${timeout ? `?timeout=${timeout}` : ""}`),
  probe: (host: string, port: number, username: string, password: string) =>
    req<OnvifProbeResult>("POST", "/api/onvif/probe", { host, port, username, password }),
  config: () => req<SystemConfig>("GET", "/api/system/config"),
  health: () => req<Health>("GET", "/api/system/health"),
};

/** Progressive fMP4 of a recording window (`transcode` = H.265 -> H.264 on the server). */
export function playbackUrl(id: number, start: Date, duration: number, transcode: boolean) {
  const q = new URLSearchParams({ start: start.toISOString(), duration: String(Math.round(duration)), transcode: String(transcode) });
  return `/api/playback/${id}/stream?${q}`;
}

export function downloadUrl(id: number, start: Date, duration: number) {
  const q = new URLSearchParams({ start: start.toISOString(), duration: String(Math.round(duration)) });
  return `/api/playback/${id}/download?${q}`;
}

export interface ResolvedStream {
  kind: StreamKind;
  path: string;
  codec: Codec | null;
  /** H.264 fallback path, when the stream is (or may be) HEVC. */
  fallback: string | null;
}

/** Resolve which MediaMTX path to play for a camera + requested stream (with graceful fallback). */
export function resolveStream(cam: Camera, kind: StreamKind): ResolvedStream {
  const s = cam.streams;
  if (kind === "h265" && s.h265) return { kind, path: s.h265, codec: "H265", fallback: s.h265_web };
  if (kind === "sub" && s.sub) return { kind, path: s.sub, codec: cam.sub_codec, fallback: s.sub_web };
  return { kind: "main", path: s.main, codec: cam.main_codec, fallback: s.main_web };
}
