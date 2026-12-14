import type { SystemConfig } from "./api";

export type Protocol = "auto" | "webrtc" | "hls";

function base(cfg: SystemConfig | null, port: number): string {
  const host = cfg?.mediamtx.public_host || window.location.hostname;
  const proto = window.location.protocol === "https:" ? "https:" : "http:";
  return `${proto}//${host}:${port}`;
}

export function whepUrl(cfg: SystemConfig | null, path: string) {
  return `${base(cfg, cfg?.mediamtx.webrtc_port ?? 8889)}/${path}/whep`;
}

export function hlsUrl(cfg: SystemConfig | null, path: string) {
  return `${base(cfg, cfg?.mediamtx.hls_port ?? 8888)}/${path}/index.m3u8`;
}

export function rtspUrl(cfg: SystemConfig | null, path: string) {
  const host = cfg?.mediamtx.public_host || window.location.hostname;
  return `rtsp://${host}:${cfg?.mediamtx.rtsp_port ?? 8554}/${path}`;
}

/** Can this browser decode HEVC via MSE (needed for H.265 over HLS)? */
export function browserSupportsHevcMse(): boolean {
  const MS = (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource;
  if (!MS) return false;
  return ["hvc1.1.6.L93.B0", "hev1.1.6.L93.B0", "hvc1.1.6.L120.90"].some((c) =>
    MS.isTypeSupported(`video/mp4; codecs="${c}"`),
  );
}

/** Does this browser offer H.265 in WebRTC? */
export function browserSupportsHevcWebrtc(): boolean {
  const caps = typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video") : null;
  return !!caps?.codecs.some((c) => /h265|hevc/i.test(c.mimeType));
}

/** Can a plain <video> element play HEVC in MP4 (used for recorded footage)? */
export function browserSupportsHevcFile(): boolean {
  const v = document.createElement("video");
  return ["hvc1.1.6.L93.B0", "hvc1.1.6.L120.90"].some((c) => v.canPlayType(`video/mp4; codecs="${c}"`) === "probably")
    || browserSupportsHevcMse();
}
