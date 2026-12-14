import {
  CalendarDays, Circle, Download, HardDrive, Loader2, Pause, Play, Radar, SkipBack, SkipForward, Video, VideoOff,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Codec, downloadUrl, playbackUrl, type Storage } from "../lib/api";
import { useApp, useLocalState } from "../lib/app";
import { browserSupportsHevcFile } from "../lib/media";

const WINDOW_S = 30 * 60; // footage requested per stream request
const SPEEDS = [0.5, 1, 2, 4];
const ZOOMS = [24, 6, 1]; // hours visible on the timeline
const CLIP_LENGTHS = [60, 300, 900, 1800];
const HOUR = 3_600_000;

interface Span { start: number; end: number } // epoch ms
interface Win { start: number; duration: number; src: string; transcode: boolean }

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour12: false });
const fmtHm = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
const fmtLen = (s: number) => (s >= 60 ? `${s / 60} min` : `${s} s`);
function fmtBytes(n: number) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

export default function Playback() {
  const { cameras, camerasLoaded, reloadCameras, status } = useApp();
  const [savedCam, setSavedCam] = useLocalState<number | null>("playback.camera", null);
  const cam = cameras.find((c) => c.id === savedCam) ?? cameras.find((c) => c.record_enabled) ?? cameras[0];

  const today = localDay(new Date());
  const [day, setDay] = useState(today);
  const d0 = useMemo(() => new Date(`${day}T00:00:00`).getTime(), [day]);
  const d1 = useMemo(() => { const d = new Date(d0); d.setDate(d.getDate() + 1); return d.getTime(); }, [d0]);

  const [spans, setSpans] = useState<Span[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [storage, setStorage] = useState<Storage | null>(null);
  const spansRef = useRef<Span[]>([]);
  const codecRef = useRef<Codec | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const [win, setWin] = useState<Win | null>(null);
  const baseRef = useRef(0); // media time of win.start
  const autoplayRef = useRef(false);
  const forceTranscode = useRef(false);
  const [playhead, setPlayhead] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [speed, setSpeed] = useLocalState("playback.speed", 1);
  const [zoom, setZoom] = useState(24);
  const [clipLen, setClipLen] = useLocalState("playback.clip", 300);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  const hevcOk = useMemo(() => browserSupportsHevcFile(), []);
  const [recBusy, setRecBusy] = useState(false);
  const [recError, setRecError] = useState<string | null>(null);

  // ── recordings of the selected day ──
  const loadList = useCallback(async (): Promise<Span[]> => {
    if (!cam) return [];
    try {
      const r = await api.recordings(cam.id, new Date(d0), new Date(d1));
      const list = r.spans
        .map((s) => { const st = Date.parse(s.start); return { start: st, end: st + s.duration * 1000 }; })
        .sort((a, b) => a.start - b.start);
      codecRef.current = r.codec;
      spansRef.current = list;
      setSpans(list);
      setListError(null);
      return list;
    } catch (e) {
      setListError((e as Error).message);
      return spansRef.current;
    } finally {
      setListLoaded(true);
    }
  }, [cam?.id, d0, d1]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadAt = useCallback((t: number, autoplay: boolean) => {
    if (!cam) return;
    const list = spansRef.current;
    let s = list.find((x) => t >= x.start && t < x.end - 2000);
    if (!s) {
      s = list.find((x) => x.start > t && x.end - x.start > 2000);
      if (s) t = s.start;
    }
    setPlayerError(null);
    setPlayhead(t);
    if (!s) {
      setWin(null);
      setBuffering(false);
      if (list.length) setPlayerError("No footage after this point");
      return;
    }
    const duration = Math.min(WINDOW_S, (s.end - t) / 1000);
    const transcode = forceTranscode.current || (codecRef.current === "H265" && !hevcOk);
    autoplayRef.current = autoplay;
    setBuffering(true);
    setWin({ start: t, duration, transcode, src: playbackUrl(cam.id, new Date(t), duration, transcode) });
  }, [cam, hevcOk]);

  // camera / day changed -> reset and position at the most relevant footage
  useEffect(() => {
    let cancelled = false;
    setWin(null); setPlayhead(null); setPlaying(false); setPlayerError(null);
    setSpans([]); spansRef.current = []; setListLoaded(false);
    forceTranscode.current = false;
    void loadList().then((list) => {
      if (cancelled || !list.length) return;
      const last = list[list.length - 1];
      // today: a few minutes before "now"; other days: the first recording of the day
      const t = day === today ? Math.max(last.start, last.end - 5 * 60_000) : list[0].start;
      loadAt(t, false);
    });
    return () => { cancelled = true; };
  }, [cam?.id, day]); // eslint-disable-line react-hooks/exhaustive-deps

  // today's recording keeps growing
  useEffect(() => {
    if (day !== today) return;
    const id = window.setInterval(() => void loadList(), 30_000);
    return () => window.clearInterval(id);
  }, [day, today, loadList]);

  useEffect(() => {
    const get = () => api.storage().then(setStorage).catch(() => {});
    get();
    const id = window.setInterval(get, 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = speed; }, [speed]);

  // ── player controls ──
  const seek = useCallback((t: number) => {
    const v = videoRef.current;
    t = Math.max(d0, Math.min(t, d1 - 1000));
    if (v && win) {
      const off = (t - win.start) / 1000 + baseRef.current;
      for (let i = 0; i < v.buffered.length; i++) {
        if (off >= v.buffered.start(i) && off <= v.buffered.end(i) - 0.25) {
          v.currentTime = off;
          setPlayhead(t);
          return;
        }
      }
    }
    loadAt(t, v ? !v.paused : false);
  }, [win, loadAt, d0, d1]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!win) { if (playhead !== null) loadAt(playhead, true); return; }
    if (v?.paused) void v.play().catch(() => {}); else v?.pause();
  }, [win, playhead, loadAt]);

  const prevStart = playhead === null ? undefined : [...spans].reverse().find((s) => s.start < playhead - 3000)?.start;
  const nextStart = playhead === null ? spans[0]?.start : spans.find((s) => s.start > playhead + 500)?.start;
  const inFootage = playhead !== null && spans.some((s) => playhead >= s.start && playhead < s.end);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLButtonElement) return;
      if (e.key === " ") { e.preventDefault(); togglePlay(); }
      if (playhead === null) return;
      if (e.key === "ArrowRight") seek(playhead + 10_000);
      if (e.key === "ArrowLeft") seek(playhead - 10_000);
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [togglePlay, seek, playhead]);

  // ── video element events ──
  const onLoadedData = () => {
    const v = videoRef.current!;
    baseRef.current = v.buffered.length ? v.buffered.start(0) : 0;
    v.playbackRate = speed;
    setBuffering(false);
    if (autoplayRef.current) void v.play().catch(() => {});
  };
  const onTimeUpdate = () => {
    const v = videoRef.current;
    if (v && win && !v.seeking) setPlayhead(win.start + (v.currentTime - baseRef.current) * 1000);
  };
  const onEnded = async () => {
    if (!win) return;
    const next = win.start + win.duration * 1000;
    await loadList(); // the last span may have grown meanwhile
    loadAt(next, true);
  };
  const onError = () => {
    if (!win) return;
    setBuffering(false);
    if (!win.transcode && codecRef.current !== "H264") {
      forceTranscode.current = true; // browser couldn't decode it -> let the server transcode to H.264
      loadAt(playhead ?? win.start, autoplayRef.current);
      return;
    }
    setPlayerError("Could not load footage at this time");
  };

  // ── timeline ──
  const viewMs = zoom * HOUR;
  const center = playhead ?? d0 + 12 * HOUR;
  const vs = zoom >= 24 ? d0 : Math.max(d0, Math.min(center - viewMs / 2, d1 - viewMs));
  const ve = zoom >= 24 ? d1 : vs + viewMs;
  const pct = (t: number) => ((t - vs) / (ve - vs)) * 100;
  const timeAt = (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(e.clientX - r.left, r.width));
    return { x, t: vs + (x / r.width) * (ve - vs) };
  };
  const minorStep = zoom >= 24 ? HOUR : zoom >= 6 ? HOUR / 2 : HOUR / 12;
  const minor: number[] = [];
  for (let t = Math.ceil(vs / minorStep) * minorStep; t < ve; t += minorStep) minor.push(t);
  const labels = [0, 1, 2, 3, 4].map((i) => vs + (i * (ve - vs)) / 4);

  // ── start / stop recording of the selected camera ──
  const setRecording = async (on: boolean) => {
    if (!cam) return;
    setRecBusy(true);
    setRecError(null);
    try {
      await api.updateCamera(cam.id, { record_enabled: on });
      await reloadCameras();
      // the first segment shows up on the timeline after a few seconds
      if (on && day === today) window.setTimeout(() => void loadList(), 6000);
    } catch (e) {
      setRecError((e as Error).message);
    } finally {
      setRecBusy(false);
    }
  };
  const recLive = !!cam && cam.record_enabled && !!status[String(cam.id)]?.[cam.record_stream]?.ready;

  // ── render ──
  if (camerasLoaded && cameras.length === 0) {
    return (
      <div className="screen">
        <PageHeader />
        <div className="page">
          <div className="empty">
            <div className="empty-icon"><Video size={30} strokeWidth={1.8} /></div>
            <h2>No cameras yet</h2>
            <p>Add a camera and turn on recording to review footage here.</p>
            <div className="row">
              <Link className="btn btn-primary btn-lg" to="/discover"><Radar size={16} /> Discover cameras</Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const noFootage = listLoaded && !spans.length;

  return (
    <div className="screen">
      <PageHeader>
        {storage && (
          <span className="pb-storage" title={storage.dir}>
            <HardDrive size={14} /> {fmtBytes(storage.used_bytes)} used · {fmtBytes(storage.free_bytes)} free
          </span>
        )}
        <label className="pb-field">
          Camera
          <select className="input" value={cam?.id ?? ""} onChange={(e) => setSavedCam(Number(e.target.value))}>
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>{c.name}{c.record_enabled ? "" : " (not recording)"}</option>
            ))}
          </select>
        </label>
        <label className="pb-date" title="Day">
          <CalendarDays size={16} />
          <input type="date" value={day} max={today} onChange={(e) => e.target.value && setDay(e.target.value)} />
        </label>
        {cam && (cam.record_enabled ? (
          <button
            className="btn pb-rec is-on"
            disabled={recBusy}
            onClick={() => void setRecording(false)}
            title={recLive ? "Recording now — click to stop (existing footage is kept)" : "Recording is on but the stream is not connected — click to stop"}
          >
            {recBusy ? <Loader2 size={16} className="spin" /> : <span className={`rec-dot${recLive ? "" : " idle"}`} />}
            Stop recording
          </button>
        ) : (
          <button
            className="btn btn-primary pb-rec"
            disabled={recBusy || !cam.enabled}
            onClick={() => void setRecording(true)}
            title={cam.enabled ? `Start continuous recording of the ${cam.record_stream} stream` : "Camera is disabled — enable it in Cameras first"}
          >
            {recBusy ? <Loader2 size={16} className="spin" /> : <Circle size={14} fill="currentColor" />}
            Start recording
          </button>
        ))}
      </PageHeader>
      {recError && <div className="alert alert-error" style={{ margin: "12px 28px 0" }}>{recError}</div>}

      <div className="pb-body">
        <div className="pb-player">
          {win && (
            <video
              ref={videoRef}
              key={win.src}
              src={win.src}
              muted
              playsInline
              preload="auto"
              onLoadedData={onLoadedData}
              onTimeUpdate={onTimeUpdate}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onWaiting={() => setBuffering(true)}
              onPlaying={() => setBuffering(false)}
              onEnded={() => void onEnded()}
              onError={onError}
              onClick={togglePlay}
            />
          )}
          {playhead !== null && <span className="pb-stamp">{fmtDate(playhead)} · {fmtTime(playhead)}</span>}
          <span className="pb-chips">
            {win?.transcode && <span className="tile-chip" title="Transcoded to H.264 on the server">H.265 → H.264</span>}
            {codecRef.current && !win?.transcode && win && <span className="tile-chip">{codecRef.current}</span>}
          </span>

          {(buffering || !listLoaded) && !playerError && (
            <div className="tile-overlay"><Loader2 size={24} className="spin" /><span>Loading footage…</span></div>
          )}
          {playerError && !buffering && (
            <div className="tile-overlay"><span className="icon-box warn"><VideoOff size={20} /></span><span>{playerError}</span></div>
          )}
          {noFootage && !buffering && (
            <div className="tile-overlay pb-empty">
              <span className="icon-box"><Video size={20} /></span>
              <span>{listError ?? `No recordings on ${fmtDate(d0)}`}</span>
              {cam && !cam.record_enabled && (
                <>
                  <span className="small muted">Recording is off for this camera.</span>
                  <button className="btn btn-primary" disabled={recBusy || !cam.enabled} onClick={() => void setRecording(true)}>
                    <Circle size={14} fill="currentColor" /> Start recording
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="pb-controls">
          <div className="pb-row">
            <button className="pb-skip" aria-label="Previous clip" title="Previous clip" disabled={prevStart === undefined} onClick={() => prevStart !== undefined && loadAt(prevStart, playing)}>
              <SkipBack size={18} fill="currentColor" />
            </button>
            <button className="pb-play" aria-label={playing ? "Pause" : "Play"} disabled={playhead === null} onClick={togglePlay}>
              {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" style={{ marginLeft: 2 }} />}
            </button>
            <button className="pb-skip" aria-label="Next clip" title="Next clip" disabled={nextStart === undefined} onClick={() => nextStart !== undefined && loadAt(nextStart, playing)}>
              <SkipForward size={18} fill="currentColor" />
            </button>
            <span className="pb-clock">{playhead !== null ? fmtTime(playhead) : "--:--:--"}</span>

            <div className="pb-row-end">
              <div className="seg" role="group" aria-label="Speed">
                {SPEEDS.map((s) => (
                  <button key={s} className={speed === s ? "on" : ""} aria-pressed={speed === s} onClick={() => setSpeed(s)}>{s}×</button>
                ))}
              </div>
              <div className="pb-download">
                <select className="input" value={clipLen} onChange={(e) => setClipLen(Number(e.target.value))} aria-label="Clip length">
                  {CLIP_LENGTHS.map((s) => <option key={s} value={s}>{fmtLen(s)}</option>)}
                </select>
                <a
                  className={`btn${inFootage && cam ? "" : " is-disabled"}`}
                  href={inFootage && cam && playhead !== null ? downloadUrl(cam.id, new Date(playhead), clipLen) : undefined}
                  download
                  title="Download a clip starting at the current position (original quality)"
                >
                  <Download size={16} /> Download
                </a>
              </div>
            </div>
          </div>

          <div className="pb-timeline">
            <div
              className="pb-track"
              onClick={(e) => seek(timeAt(e).t)}
              onMouseMove={(e) => setHover(timeAt(e))}
              onMouseLeave={() => setHover(null)}
              role="slider"
              aria-label="Timeline"
              aria-valuemin={vs}
              aria-valuemax={ve}
              aria-valuenow={playhead ?? vs}
              aria-valuetext={playhead !== null ? fmtTime(playhead) : "no position"}
            >
              {minor.map((t) => <span key={t} className="pb-tick" style={{ left: `${pct(t)}%` }} />)}
              {spans.filter((s) => s.end > vs && s.start < ve).map((s) => (
                <span
                  key={s.start}
                  className="pb-span"
                  style={{ left: `${Math.max(0, pct(s.start))}%`, width: `${Math.min(100, pct(s.end)) - Math.max(0, pct(s.start))}%` }}
                />
              ))}
              {playhead !== null && playhead >= vs && playhead <= ve && <span className="pb-head" style={{ left: `${pct(playhead)}%` }} />}
              {hover && <span className="pb-hover" style={{ left: hover.x }}>{fmtTime(hover.t)}</span>}
            </div>
            <div className="pb-labels">
              {labels.map((t, i) => <span key={i}>{t >= d1 ? "24:00" : fmtHm(t)}</span>)}
            </div>
            <div className="pb-legend">
              <span><i className="pb-swatch rec" />Recorded</span>
              <span><i className="pb-swatch" />No footage</span>
              <div className="seg pb-zoom" role="group" aria-label="Timeline zoom">
                {ZOOMS.map((z) => (
                  <button key={z} className={zoom === z ? "on" : ""} aria-pressed={zoom === z} onClick={() => setZoom(z)}>{z}h</button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PageHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="page-header-text">
        <h1>Playback</h1>
        <p>Review recorded footage by camera and time.</p>
      </div>
      {children && <div className="page-header-actions">{children}</div>}
    </header>
  );
}
