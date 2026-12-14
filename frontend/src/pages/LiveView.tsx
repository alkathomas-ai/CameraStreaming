import {
  ChevronLeft, ChevronRight, Expand, Grid2x2, Grid3x3,
  LayoutGrid, Maximize2, Minimize2, Plus, Radar, Square, Video,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import VideoPlayer, { type PlayerInfo } from "../components/VideoPlayer";
import { type Camera, resolveStream, type StreamKind } from "../lib/api";
import { useApp, useLocalState } from "../lib/app";
import type { Protocol } from "../lib/media";

type Quality = "auto" | StreamKind;

const LAYOUTS = [
  { n: 1,  icon: Square     },
  { n: 4,  icon: Grid2x2    },
  { n: 9,  icon: Grid3x3    },
  { n: 16, icon: LayoutGrid },
] as const;

const STREAM_LABEL: Record<StreamKind, string> = { main: "MAIN", sub: "SUB", h265: "H.265" };

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="clock">
      {now.toLocaleDateString(undefined, { month: "short", day: "2-digit" })}{" "}
      {now.toLocaleTimeString(undefined, { hour12: false })}
    </span>
  );
}

function toggleFullscreen(el: HTMLElement | null) {
  if (!el) return;
  if (document.fullscreenElement) void document.exitFullscreen();
  else void el.requestFullscreen();
}

interface TileProps {
  cam: Camera;
  quality: Quality;
  single: boolean;
  protocol: Protocol;
  onMaximize: () => void;
  maximized: boolean;
}

function Tile({ cam, quality, single, protocol, onMaximize, maximized }: TileProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [override, setOverride] = useState<StreamKind | null>(null);
  const [info, setInfo] = useState<PlayerInfo>({ protocol: null, resolution: null, state: "connecting", transcoded: false });

  const wanted: StreamKind = override ?? (quality === "auto" ? (single ? "main" : "sub") : quality);
  const { kind, path, codec, fallback } = resolveStream(cam, wanted);
  const onInfo = useCallback((i: PlayerInfo) => setInfo(i), []);

  return (
    <div className={`tile${info.state === "playing" ? "" : " is-offline"}`} ref={ref} onDoubleClick={onMaximize}>
      <VideoPlayer key={`${path}-${protocol}`} path={path} protocol={protocol} codec={codec} fallbackPath={fallback} onInfo={onInfo} />

      <div className="tile-top">
        {info.state === "playing" ? <span className="live-dot" /> : <span className="tile-dot" />}
        <span className="tile-name">{cam.name}</span>
        <span className="tile-chips">
          <span className="tile-chip">{STREAM_LABEL[kind]}</span>
          {info.transcoded && <span className="tile-chip" title="H.265→H.264 transcode">H.265 → H.264</span>}
          {info.protocol && <span className={`tile-chip${info.protocol === "WebRTC" ? " webrtc" : ""}`}>{info.protocol}</span>}
        </span>
      </div>

      <div className="tile-bottom">
        <span className="small" style={{ opacity: 0.8 }}>{info.resolution ?? ""}</span>
        <span className="spacer" />
        <select
          className="tile-select"
          value={override ?? "default"}
          onChange={(e) => setOverride(e.target.value === "default" ? null : (e.target.value as StreamKind))}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <option value="default">Default</option>
          <option value="main">Main</option>
          {cam.streams.sub  && <option value="sub">Sub</option>}
          {cam.streams.h265 && <option value="h265">H.265</option>}
        </select>
        <button className="tile-btn" title={maximized ? "Back to grid" : "Maximize"} onClick={onMaximize}>
          {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button className="tile-btn" title="Fullscreen" onClick={() => toggleFullscreen(ref.current)}>
          <Expand size={14} />
        </button>
      </div>
    </div>
  );
}

export default function LiveView() {
  const { cameras, camerasLoaded, status } = useApp();
  const [layout,   setLayout]   = useLocalState<number>("live.layout",   4);
  const [quality]  = useLocalState<Quality>("live.quality",  "auto");
  const [protocol] = useLocalState<Protocol>("live.protocol", "auto");
  const [page,     setPage]     = useState(0);
  const [focused,  setFocused]  = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const live       = useMemo(() => cameras.filter((c) => c.enabled), [cameras]);
  const online     = live.filter((c) => status[String(c.id)]?.main?.ready).length;
  const focusedCam = focused !== null ? live.find((c) => c.id === focused) : undefined;
  const perPage    = focusedCam ? 1 : layout;
  const pages      = Math.max(1, Math.ceil(live.length / perPage));
  const current    = Math.min(page, pages - 1);
  const visible    = focusedCam ? [focusedCam] : live.slice(current * perPage, current * perPage + perPage);
  const cols       = Math.ceil(Math.sqrt(perPage));
  const slots      = focusedCam ? 1 : Math.max(perPage, 1);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === "Escape"     && focused !== null) setFocused(null);
      if (e.key === "ArrowRight") setPage((p) => Math.min(p + 1, pages - 1));
      if (e.key === "ArrowLeft")  setPage((p) => Math.max(p - 1, 0));
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [focused, pages]);

  if (camerasLoaded && live.length === 0) {
    return (
      <div className="screen">
        <header className="page-header">
          <div className="page-header-text">
            <h1>Live View</h1>
            <p>Watch your cameras in real time.</p>
          </div>
        </header>
        <div className="page">
        <div className="empty">
          <div className="empty-icon"><Video size={30} strokeWidth={1.8} /></div>
          <h2>No cameras active</h2>
          <p>Discover ONVIF cameras on your network, or add an RTSP stream manually.</p>
          <div className="row">
            <Link className="btn btn-primary btn-lg" to="/discover"><Radar size={16} /> Discover cameras</Link>
            <Link className="btn btn-lg" to="/cameras?add=1"><Plus size={16} /> Add manually</Link>
          </div>
        </div>
        </div>
      </div>
    );
  }

  return (
    <div className="live">
      {/* ── Top bar ── */}
      <div className="live-bar">
        {/* title + count */}
        <div className="live-title">
          <h1>Live View</h1>
          <span className={`online-pill${online ? " ok" : ""}`} title="Cameras currently streaming">
            <span className={`dot${online ? " ok" : ""}`} />
            {online}/{live.length} online
          </span>
          <Clock />
        </div>
        <div className="live-controls">

        {/* quality */}
        {/* <div className="seg" title="Stream quality">
          {(["auto", "main", "sub", "h265"] as Quality[]).map((q) => (
            <button key={q} className={quality === q ? "on" : ""} onClick={() => setQuality(q)}>
              {q === "auto" ? "Auto" : STREAM_LABEL[q as StreamKind]}
            </button>
          ))}
        </div> */}

        {/* transport */}
        {/* <div className="seg" title="Transport">
          {(["auto", "webrtc", "hls"] as Protocol[]).map((p) => (
            <button key={p} className={protocol === p ? "on" : ""} onClick={() => setProtocol(p)}>
              {p === "auto" ? "Auto" : p === "webrtc" ? "WebRTC" : "HLS"}
            </button>
          ))}
        </div> */}

        {/* layout */}
        <div className="seg" title="Grid layout">
          {LAYOUTS.map(({ n, icon: Icon }) => (
            <button
              key={n}
              className={!focusedCam && layout === n ? "on" : ""}
              onClick={() => { setLayout(n); setFocused(null); setPage(0); }}
              title={`${n} camera${n > 1 ? "s" : ""}`}
            >
              <Icon size={14} />
            </button>
          ))}
        </div>

        {/* pagination */}
        {pages > 1 && !focusedCam && (
          <div className="pager">
            <button className="btn btn-icon" title="Previous page" disabled={current === 0} onClick={() => setPage(current - 1)}>
              <ChevronLeft size={16} />
            </button>
            <span>{current + 1}/{pages}</span>
            <button className="btn btn-icon" title="Next page" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
              <ChevronRight size={16} />
            </button>
          </div>
        )}

        <button className="btn btn-icon" style={{ borderColor: "var(--border)" }} title="Fullscreen" aria-label="Fullscreen" onClick={() => toggleFullscreen(gridRef.current)}>
          <Expand size={16} />
        </button>

        <Link to="/cameras?add=1" className="fab" title="Add camera" aria-label="Add camera">
          <Plus size={16} strokeWidth={2.4} />
        </Link>
        </div>
      </div>

      {/* ── Grid ── */}
      <div className="live-grid-wrap" ref={gridRef}>
        <div
          className="live-grid"
          style={{
            gridTemplateColumns: `repeat(${focusedCam ? 1 : cols}, minmax(0, 1fr))`,
            gridTemplateRows:    `repeat(${focusedCam ? 1 : cols}, minmax(0, 1fr))`,
          }}
        >
          {Array.from({ length: slots }).map((_, i) => {
            const cam = visible[i];
            if (!cam) return (
              <Link key={`empty-${i}`} to="/cameras?add=1" className="tile empty-slot" title="Add camera">
                <span className="empty-slot-inner"><span className="icon-box"><Video size={20} /></span><span>No camera</span></span>
              </Link>
            );
            return (
              <Tile
                key={cam.id}
                cam={cam}
                quality={quality}
                single={perPage === 1}
                protocol={protocol}
                maximized={!!focusedCam}
                onMaximize={() => setFocused(focusedCam ? null : cam.id)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
