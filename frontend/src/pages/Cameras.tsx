import { Pencil, Plus, Radar, Trash2, Video } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import CameraForm from "../components/CameraForm";
import VideoPlayer from "../components/VideoPlayer";
import { api, type Camera, type PathStatus, resolveStream } from "../lib/api";
import { useApp, useLocalState } from "../lib/app";
import { rtspUrl } from "../lib/media";

function StreamRow({ label, status, detail, url }: { label: string; status: PathStatus | null | undefined; detail: string; url: string }) {
  const cls = !status ? "" : status.ready ? "ok" : "warn";
  return (
    <div className="stream-row">
      <span className="label">
        <span className={`dot ${cls}`} title={!status ? "Not configured" : status.ready ? "Live" : "Idle / connecting"} />
        {label}
      </span>
      <span className="info">
        <span className="detail">{detail}</span>
        <span className="url" title={url}>{url}</span>
      </span>
    </div>
  );
}

function CameraCard({ cam, preview, onEdit }: { cam: Camera; preview: boolean; onEdit: () => void }) {
  const { status, reloadCameras, config } = useApp();
  const st = status[String(cam.id)];
  const [busy, setBusy] = useState(false);

  async function patch(body: Partial<Camera>) {
    setBusy(true);
    try { await api.updateCamera(cam.id, body); await reloadCameras(); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!confirm(`Delete camera "${cam.name}"?\n\nIts recordings will be deleted too.`)) return;
    await api.deleteCamera(cam.id);
    await reloadCameras();
  }

  // Preview the light sub stream; fall back to main when the sub stream is not delivering.
  const { path, codec, fallback } = resolveStream(cam, st?.sub?.ready || !st?.main?.ready ? "sub" : "main");
  const fmt = (codec: string | null, res: string | null) => [codec, res].filter(Boolean).join(" · ") || "—";

  return (
    <div className="card cam-card">
      <div className={`cam-thumb tile${preview && cam.enabled ? "" : " is-offline"}`}>
        {preview && cam.enabled ? (
          <VideoPlayer path={path} codec={codec} fallbackPath={fallback} />
        ) : (
          <div className="tile-overlay"><span className="icon-box"><Video size={20} /></span><span>{cam.enabled ? "Preview off" : "Camera disabled"}</span></div>
        )}
        <div className="tile-top">
          <span className={`status-pill ${!cam.enabled ? "is-off" : st?.main?.ready ? "is-live" : "is-down"}`}>
            {cam.enabled && st?.main?.ready && <span className="live-dot" />}
            {!cam.enabled ? "Disabled" : st?.main?.ready ? "Live" : "Offline"}
          </span>
          {cam.enabled && cam.record_enabled && (
            <span className={`status-pill is-rec${st?.[cam.record_stream]?.ready ? "" : " is-idle"}`} title={`Recording ${cam.record_stream} stream · ${cam.record_retention_days ? `kept ${cam.record_retention_days} d` : "kept forever"}`}>
              <span className="rec-dot" />REC
            </span>
          )}
        </div>
      </div>

      <div className="cam-info">
        <div className="cam-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 title={cam.name}>{cam.name}</h3>
            <div className="cam-meta">
              {[cam.manufacturer, cam.model].filter(Boolean).join(" ") || "Manual RTSP"}
              {cam.host && <> · <span className="mono">{cam.host}</span></>}
            </div>
          </div>
          <button className="btn btn-ghost btn-sm btn-icon" title="Edit" aria-label="Edit camera" onClick={onEdit}>
            <Pencil size={16} />
          </button>
          <button className="btn btn-ghost btn-sm btn-icon btn-danger" title="Delete" aria-label="Delete camera" onClick={remove}>
            <Trash2 size={16} />
          </button>
        </div>

        <div className="stream-rows">
          <StreamRow label="Main" status={st?.main} detail={fmt(cam.main_codec, cam.main_resolution)} url={rtspUrl(config, cam.streams.main)} />
          {cam.streams.sub && (
            <StreamRow label="Sub" status={st?.sub} detail={fmt(cam.sub_codec, cam.sub_resolution)} url={rtspUrl(config, cam.streams.sub)} />
          )}
          {cam.streams.h265 && (
            <StreamRow
              label="H.265"
              status={st?.h265}
              detail={cam.main_codec === "H265" ? "native" : st?.h265?.ready ? "transcoding" : "on demand"}
              url={rtspUrl(config, cam.streams.h265)}
            />
          )}
        </div>

        <div className="cam-foot">
          <label>
            <span className="switch">
              <input
                type="checkbox"
                checked={cam.h265_enabled || cam.main_codec === "H265"}
                disabled={busy || cam.main_codec === "H265"}
                onChange={(e) => patch({ h265_enabled: e.target.checked })}
              />
              <span />
            </span>
            H.265
          </label>
          <label title="Continuous recording">
            <span className="switch">
              <input type="checkbox" checked={cam.record_enabled} disabled={busy} onChange={(e) => patch({ record_enabled: e.target.checked })} />
              <span />
            </span>
            Record
          </label>
          <label>
            Enabled
            <span className="switch">
              <input type="checkbox" checked={cam.enabled} disabled={busy} onChange={(e) => patch({ enabled: e.target.checked })} />
              <span />
            </span>
          </label>
        </div>
      </div>
    </div>
  );
}

export default function Cameras() {
  const { cameras, camerasLoaded } = useApp();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<Camera | "new" | null>(null);
  const [preview, setPreview] = useLocalState("cameras.preview", true);

  useEffect(() => {
    if (params.get("add")) {
      setEditing("new");
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  return (
    <div className="screen">
      <header className="page-header">
        <div className="page-header-text">
          <h1>Cameras</h1>
          <p>Manage camera streams and MediaMTX relay paths.</p>
        </div>
        <div className="page-header-actions">
          <label className="toggle-chip">
            Previews
            <span className="switch">
              <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
              <span />
            </span>
          </label>
          <Link className="btn" to="/discover">
            <Radar size={16} /> Discover
          </Link>
          <button className="btn btn-primary" onClick={() => setEditing("new")}>
            <Plus size={16} strokeWidth={2.4} /> Add camera
          </button>
        </div>
      </header>

      <div className="page">

      {camerasLoaded && cameras.length === 0 ? (
        <div className="empty">
          <div className="empty-icon"><Video size={30} strokeWidth={1.8} /></div>
          <h2>No cameras configured</h2>
          <p>Scan your network for ONVIF cameras or add an RTSP URL directly.</p>
          <div className="row">
            <Link className="btn btn-primary btn-lg" to="/discover"><Radar size={16} /> Discover cameras</Link>
            <button className="btn btn-lg" onClick={() => setEditing("new")}><Plus size={16} /> Add manually</button>
          </div>
        </div>
      ) : (
        <div className="cam-grid">
          {cameras.map((c) => (
            <CameraCard key={c.id} cam={c} preview={preview} onEdit={() => setEditing(c)} />
          ))}
        </div>
      )}
      </div>

      {editing && <CameraForm camera={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
