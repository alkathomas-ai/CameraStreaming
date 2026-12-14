import Hls from "hls.js";
import { RotateCw, VideoOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useApp } from "../lib/app";
import { browserSupportsHevcMse, browserSupportsHevcWebrtc, hlsUrl, type Protocol, whepUrl } from "../lib/media";
import { WhepClient, WhepError } from "../lib/whep";

type State = "connecting" | "playing" | "retrying" | "error";
export interface PlayerInfo {
  protocol: "WebRTC" | "HLS" | null;
  resolution: string | null;
  state: State;
  /** True when playing the server-transcoded H.264 rendition instead of the HEVC original. */
  transcoded: boolean;
}

interface Props {
  path: string;
  protocol?: Protocol;
  /** Codec of the stream, if known ("H264" / "H265") — used to pick a transport the browser can decode. */
  codec?: string | null;
  /** H.264 rendition (server-side ffmpeg H.265 -> H.264), used when the browser can't decode HEVC. */
  fallbackPath?: string | null;
  muted?: boolean;
  onInfo?: (info: PlayerInfo) => void;
}

/**
 * Live player: WebRTC (WHEP) first for sub-second latency, HLS fallback
 * (e.g. when the browser cannot decode H.265 over WebRTC). Auto-reconnects.
 */
export default function VideoPlayer({ path, protocol = "auto", codec, fallbackPath, muted = true, onInfo }: Props) {
  const { config } = useApp();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<State>("connecting");
  const [active, setActive] = useState<"WebRTC" | "HLS" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolution, setResolution] = useState<string | null>(null);
  const [transcoded, setTranscoded] = useState(false);

  const onInfoRef = useRef(onInfo);
  onInfoRef.current = onInfo;
  useEffect(() => {
    onInfoRef.current?.({ protocol: active, resolution, state, transcoded });
  }, [active, resolution, state, transcoded]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !config) return;

    let disposed = false;
    let whep: WhepClient | null = null;
    let hls: Hls | null = null;
    let retryTimer: number | undefined;
    let stallTimer: number | undefined;
    let attempt = 0;
    const hevc = codec === "H265";
    const canWebrtcHevc = browserSupportsHevcWebrtc();
    const canMseHevc = browserSupportsHevcMse() || video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') !== "";
    let current = path;
    let useHls = protocol === "hls";

    /** Switch to the server-side H.264 rendition. Returns false if none exists. */
    const useFallback = () => {
      if (!fallbackPath || current === fallbackPath) return false;
      current = fallbackPath;
      useHls = protocol === "hls";
      setTranscoded(true);
      return true;
    };

    if (hevc) {
      const webrtcOk = protocol !== "hls" && canWebrtcHevc;
      const hlsOk = protocol !== "webrtc" && canMseHevc;
      if (!webrtcOk && !hlsOk) useFallback(); // browser can't decode HEVC at all -> ffmpeg H.264
      else if (!webrtcOk) useHls = true; // native HEVC over HLS (e.g. Safari)
    }
    setTranscoded(current !== path);

    const cleanup = () => {
      whep?.close();
      whep = null;
      hls?.destroy();
      hls = null;
      window.clearTimeout(stallTimer);
      video.srcObject = null;
      video.removeAttribute("src");
    };

    const scheduleRetry = (msg: string) => {
      if (disposed) return;
      cleanup();
      setError(msg);
      setState("retrying");
      const delay = Math.min(2000 * 2 ** attempt, 15000);
      attempt++;
      retryTimer = window.setTimeout(connect, delay);
    };

    const onPlaying = () => {
      attempt = 0;
      setError(null);
      setState("playing");
    };

    const startWebrtc = async () => {
      setActive("WebRTC");
      whep = new WhepClient(
        whepUrl(config, current),
        (stream) => {
          if (video.srcObject !== stream) video.srcObject = stream;
          video.play().catch(() => {});
        },
        (e) => scheduleRetry(e.message),
      );
      try {
        await whep.start();
        // If no frames arrive in time, treat as failure.
        stallTimer = window.setTimeout(() => {
          if (!disposed && video.readyState < 2) scheduleRetry("No video received");
        }, 10000);
      } catch (e) {
        if (disposed) return;
        const sdpFailure = !(e instanceof WhepError) && /description|sdp/i.test((e as Error).message);
        if ((e instanceof WhepError && e.codecUnsupported) || sdpFailure) {
          // Browser can't decode this codec over WebRTC: try native HLS (if HEVC MSE works), else the H.264 rendition.
          const switched = protocol === "auto" && canMseHevc && current !== fallbackPath ? ((useHls = true), true) : useFallback();
          if (switched) {
            cleanup();
            connect();
            return;
          }
        }
        scheduleRetry(e instanceof WhepError && e.notFound ? "Stream offline" : (e as Error).message);
      }
    };

    const startHls = () => {
      setActive("HLS");
      if (hevc && current === path && !canMseHevc) {
        if (useFallback()) {
          void startWebrtcOrHls();
          return;
        }
        setState("error");
        setError("This browser can't decode H.265/HEVC and no H.264 rendition is available.");
        return;
      }
      const src = hlsUrl(config, current);
      if (Hls.isSupported()) {
        hls = new Hls({ liveSyncDurationCount: 2, lowLatencyMode: true, backBufferLength: 10 });
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          const reason =
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ? "Stream offline" : `HLS: ${data.details}`;
          scheduleRetry(reason);
        });
        hls.loadSource(src);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = src; // Safari native HLS (supports HEVC)
        video.play().catch(() => {});
      } else {
        setState("error");
        setError("HLS not supported in this browser");
      }
    };

    function startWebrtcOrHls() {
      if (useHls) startHls();
      else void startWebrtc();
    }

    function connect() {
      if (disposed) return;
      setState(attempt === 0 ? "connecting" : "retrying");
      startWebrtcOrHls();
    }

    const onResize = () => setResolution(video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : null);
    const onVideoError = () => scheduleRetry("Playback error");
    video.addEventListener("playing", onPlaying);
    video.addEventListener("resize", onResize);
    video.addEventListener("loadedmetadata", onResize);
    video.addEventListener("error", onVideoError);

    connect();

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("resize", onResize);
      video.removeEventListener("loadedmetadata", onResize);
      video.removeEventListener("error", onVideoError);
      cleanup();
    };
  }, [path, protocol, codec, fallbackPath, config]);

  return (
    <>
      <video ref={videoRef} muted={muted} autoPlay playsInline disablePictureInPicture />
      {state !== "playing" && (
        <div className="tile-overlay">
          {state === "error" ? (
            <>
              <span className="icon-box error"><VideoOff size={20} /></span>
              <span>{error}</span>
            </>
          ) : state === "connecting" ? (
            <>
              <RotateCw size={22} className="spin" />
              <span>Connecting…</span>
            </>
          ) : (
            <>
              <span className="icon-box warn"><RotateCw size={20} className="spin" /></span>
              <span>{error ?? "Reconnecting"} — retrying…</span>
            </>
          )}
        </div>
      )}
    </>
  );
}
