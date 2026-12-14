import { CheckCircle2, Loader2, PlugZap } from "lucide-react";
import { useState } from "react";
import { api, type Camera, type CameraInput, type ProbeResult } from "../lib/api";
import { useApp } from "../lib/app";
import Modal from "./Modal";

interface Props {
  camera?: Camera; // edit mode when set
  onClose: () => void;
  onSaved?: (c: Camera) => void;
}

type StreamField = "main" | "sub";

export default function CameraForm({ camera, onClose, onSaved }: Props) {
  const { reloadCameras } = useApp();
  const [f, setF] = useState<CameraInput>(() => ({
    name: camera?.name ?? "",
    main_url: camera?.main_url ?? "",
    main_codec: camera?.main_codec ?? null,
    main_resolution: camera?.main_resolution ?? null,
    sub_url: camera?.sub_url ?? "",
    sub_codec: camera?.sub_codec ?? null,
    sub_resolution: camera?.sub_resolution ?? null,
    username: camera?.username ?? "",
    password: undefined,
    rtsp_transport: camera?.rtsp_transport ?? "tcp",
    h265_enabled: camera?.h265_enabled ?? false,
    enabled: camera?.enabled ?? true,
    record_enabled: camera?.record_enabled ?? false,
    record_stream: camera?.record_stream ?? "main",
    record_retention_days: camera?.record_retention_days ?? 7,
  }));
  const [testing, setTesting] = useState<StreamField | null>(null);
  const [tests, setTests] = useState<Partial<Record<StreamField, ProbeResult>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof CameraInput>(k: K, v: CameraInput[K]) => setF((s) => ({ ...s, [k]: v }));

  async function test(which: StreamField) {
    const url = which === "main" ? f.main_url : f.sub_url;
    if (!url) return;
    setTesting(which);
    try {
      // When editing without retyping the password, the backend falls back to the stored one.
      const r = await api.testStream(url, f.username || undefined, f.password || undefined, f.rtsp_transport, camera?.id);
      setTests((t) => ({ ...t, [which]: r }));
      if (r.ok) {
        set(`${which}_codec` as const, r.codec ?? null);
        set(`${which}_resolution` as const, r.resolution ?? null);
      }
    } catch (e) {
      setTests((t) => ({ ...t, [which]: { ok: false, error: (e as Error).message } }));
    } finally {
      setTesting(null);
    }
  }

  async function save() {
    setError(null);
    if (!f.name?.trim() || !f.main_url?.trim()) {
      setError("Name and main stream URL are required.");
      return;
    }
    setSaving(true);
    try {
      const body: CameraInput = { ...f, sub_url: f.sub_url?.trim() || null };
      if (!body.sub_url) {
        body.sub_codec = null;
        body.sub_resolution = null;
        body.record_stream = "main";
      }
      if (camera && body.password === undefined) delete body.password;
      const saved = camera ? await api.updateCamera(camera.id, body) : await api.createCamera(body);
      await reloadCameras();
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const TestResult = ({ which }: { which: StreamField }) => {
    const r = tests[which];
    if (!r) return null;
    return r.ok ? (
      <div className="alert alert-ok row small">
        <CheckCircle2 size={14} /> {r.codec} · {r.resolution} {r.fps ? `· ${r.fps} fps` : ""}
      </div>
    ) : (
      <div className="alert alert-error small">{r.error}</div>
    );
  };

  const isH265Source = f.main_codec === "H265";

  return (
    <Modal
      title={camera ? `Edit ${camera.name}` : "Add camera"}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving && <Loader2 size={15} className="spin" />} {camera ? "Save changes" : "Add camera"}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="field">
          <label>Name</label>
          <input className="input" value={f.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Front gate" autoFocus />
        </div>
        <div className="grid-2">
          <div className="field">
            <label>Username</label>
            <input className="input" value={f.username ?? ""} onChange={(e) => set("username", e.target.value)} autoComplete="off" />
          </div>
          <div className="field">
            <label>Password</label>
            <input
              className="input"
              type="password"
              value={f.password ?? ""}
              onChange={(e) => set("password", e.target.value)}
              placeholder={camera?.has_password ? "•••••• (unchanged)" : ""}
              autoComplete="new-password"
            />
          </div>
        </div>

        {(["main", "sub"] as StreamField[]).map((which) => (
          <div className="field" key={which}>
            <label>
              {which === "main" ? "Main stream RTSP URL" : "Sub stream RTSP URL (optional, used in grid view)"}
            </label>
            <div className="row">
              <input
                className="input mono"
                value={(which === "main" ? f.main_url : f.sub_url) ?? ""}
                onChange={(e) => set(which === "main" ? "main_url" : "sub_url", e.target.value)}
                placeholder={`rtsp://192.168.1.64:554/Streaming/Channels/${which === "main" ? "101" : "102"}`}
              />
              <button className="btn" onClick={() => test(which)} disabled={!!testing || !(which === "main" ? f.main_url : f.sub_url)}>
                {testing === which ? <Loader2 size={15} className="spin" /> : <PlugZap size={15} />} Test
              </button>
            </div>
            <TestResult which={which} />
          </div>
        ))}

        <div className="grid-2">
          <div className="field">
            <label>RTSP transport</label>
            <select className="input" value={f.rtsp_transport} onChange={(e) => set("rtsp_transport", e.target.value as Camera["rtsp_transport"])}>
              <option value="tcp">TCP (recommended)</option>
              <option value="udp">UDP</option>
              <option value="automatic">Automatic</option>
            </select>
          </div>
          <div className="field">
            <label>Main stream codec</label>
            <select className="input" value={f.main_codec ?? ""} onChange={(e) => set("main_codec", e.target.value || null)}>
              <option value="">Unknown</option>
              <option value="H264">H.264</option>
              <option value="H265">H.265 / HEVC</option>
            </select>
          </div>
        </div>

        <div className="card card-pad stack" style={{ boxShadow: "none", gap: 12 }}>
          <label className="row-between">
            <div>
              <div style={{ fontWeight: 500 }}>H.264 → H.265 transcoding</div>
              <div className="small muted">
                {isH265Source
                  ? "Main stream is already H.265 — no transcoding needed."
                  : "Publishes an extra HEVC stream from the main stream (on-demand, via ffmpeg in MediaMTX)."}
              </div>
            </div>
            <span className="switch">
              <input type="checkbox" checked={!!f.h265_enabled && !isH265Source} disabled={isH265Source} onChange={(e) => set("h265_enabled", e.target.checked)} />
              <span />
            </span>
          </label>
          <label className="row-between">
            <div>
              <div style={{ fontWeight: 500 }}>Enabled</div>
              <div className="small muted">Disabled cameras are not pulled by MediaMTX.</div>
            </div>
            <span className="switch">
              <input type="checkbox" checked={!!f.enabled} onChange={(e) => set("enabled", e.target.checked)} />
              <span />
            </span>
          </label>
        </div>

        <div className="card card-pad stack" style={{ boxShadow: "none", gap: 12 }}>
          <label className="row-between">
            <div>
              <div style={{ fontWeight: 500 }}>Continuous recording</div>
              <div className="small muted">MediaMTX records the stream as-is (no transcoding) for playback.</div>
            </div>
            <span className="switch">
              <input type="checkbox" checked={!!f.record_enabled} onChange={(e) => set("record_enabled", e.target.checked)} />
              <span />
            </span>
          </label>
          {f.record_enabled && (
            <div className="grid-2">
              <div className="field">
                <label>Record stream</label>
                <select className="input" value={f.record_stream} onChange={(e) => set("record_stream", e.target.value as Camera["record_stream"])}>
                  <option value="main">Main (full quality)</option>
                  <option value="sub" disabled={!f.sub_url?.trim()}>Sub (smaller files)</option>
                </select>
              </div>
              <div className="field">
                <label>Keep recordings for (days)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={3650}
                  value={f.record_retention_days ?? 7}
                  onChange={(e) => set("record_retention_days", Math.max(0, Math.min(3650, Number(e.target.value) || 0)))}
                />
                <span className="hint">0 = keep forever (until the disk is full).</span>
              </div>
            </div>
          )}
        </div>

        {error && <div className="alert alert-error">{error}</div>}
      </div>
    </Modal>
  );
}
