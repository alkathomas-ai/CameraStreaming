import { Cctv, CheckCircle2, KeyRound, Loader2, Plus, Radar, Search } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import Modal from "../components/Modal";
import { api, ApiError, type DiscoveredDevice, type OnvifProbeResult, type OnvifProfile } from "../lib/api";
import { useApp } from "../lib/app";

interface Target {
  host: string;
  port: number;
  name: string;
}

function profileLabel(p: OnvifProfile) {
  return [p.encoding, p.resolution, p.fps ? `${p.fps} fps` : null, p.bitrate_kbps ? `${p.bitrate_kbps} kbps` : null]
    .filter(Boolean)
    .join(" · ");
}

function ConnectDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  const { reloadCameras } = useApp();
  const navigate = useNavigate();
  const [host, setHost] = useState(target.host);
  const [port, setPort] = useState(target.port);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<OnvifProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(target.name);
  const [mainTok, setMainTok] = useState<string>("");
  const [subTok, setSubTok] = useState<string>("");
  const [h265, setH265] = useState(false);
  const [saving, setSaving] = useState(false);

  async function probe() {
    setProbing(true);
    setError(null);
    setResult(null);
    try {
      const r = await api.probe(host.trim(), port, username, password);
      const usable = r.profiles.filter((p) => p.rtsp_url);
      if (!usable.length) throw new Error("Device returned no RTSP stream profiles.");
      setResult({ ...r, profiles: usable });
      setMainTok(usable[0].token);
      setSubTok(usable.length > 1 ? usable[usable.length - 1].token : "");
      const model = [r.device.Manufacturer, r.device.Model].filter(Boolean).join(" ");
      if (!name || name === host) setName(model || host);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? "Authentication failed — check username/password." : (e as Error).message);
    } finally {
      setProbing(false);
    }
  }

  const main = result?.profiles.find((p) => p.token === mainTok);
  const sub = result?.profiles.find((p) => p.token === subTok);

  async function add() {
    if (!main?.rtsp_url) return;
    setSaving(true);
    setError(null);
    try {
      await api.createCamera({
        name: name.trim() || host,
        host: host.trim(),
        onvif_port: port,
        username,
        password,
        manufacturer: result?.device.Manufacturer ?? null,
        model: result?.device.Model ?? null,
        main_url: main.rtsp_url,
        main_codec: main.encoding,
        main_resolution: main.resolution,
        sub_url: sub?.rtsp_url ?? null,
        sub_codec: sub?.encoding ?? null,
        sub_resolution: sub?.resolution ?? null,
        h265_enabled: h265 && main.encoding !== "H265",
        rtsp_transport: "tcp",
        enabled: true,
      });
      await reloadCameras();
      onClose();
      navigate("/live");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      wide
      title={result ? "Select streams" : "Connect to ONVIF camera"}
      onClose={onClose}
      footer={
        result ? (
          <>
            <button className="btn" onClick={() => setResult(null)}>
              Back
            </button>
            <button className="btn btn-primary" onClick={add} disabled={saving || !main}>
              {saving ? <Loader2 size={15} className="spin" /> : <Plus size={15} />} Add camera
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={probe} disabled={probing || !host}>
              {probing ? <Loader2 size={15} className="spin" /> : <KeyRound size={15} />} Connect
            </button>
          </>
        )
      }
    >
      {!result ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void probe();
          }}
        >
          <div className="grid-2">
            <div className="field">
              <label>IP address / hostname</label>
              <input className="input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.64" autoFocus={!host} />
            </div>
            <div className="field">
              <label>ONVIF port</label>
              <input className="input" type="number" value={port} onChange={(e) => setPort(Number(e.target.value) || 80)} />
            </div>
            <div className="field">
              <label>Username</label>
              <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
            </div>
            <div className="field">
              <label>Password</label>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" autoFocus={!!host} />
            </div>
          </div>
          <div className="alert alert-info small">
            We'll query device information and media profiles (ONVIF Media2, falling back to Media1) and fetch each profile's RTSP URL.
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          <button type="submit" hidden />
        </form>
      ) : (
        <div className="stack">
          <div className="row small muted">
            <CheckCircle2 size={15} color="var(--success)" />
            Connected to {[result.device.Manufacturer, result.device.Model].filter(Boolean).join(" ") || host}
            {result.device.FirmwareVersion && <span className="faint">· FW {result.device.FirmwareVersion}</span>}
          </div>
          <div className="field">
            <label>Camera name</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="card" style={{ boxShadow: "none", overflow: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Main</th>
                  <th>Sub</th>
                  <th>Profile</th>
                  <th>Video</th>
                  <th>RTSP URL</th>
                </tr>
              </thead>
              <tbody>
                {result.profiles.map((p) => (
                  <tr key={p.token}>
                    <td>
                      <input type="radio" name="main" checked={mainTok === p.token} onChange={() => setMainTok(p.token)} />
                    </td>
                    <td>
                      <input type="radio" name="sub" checked={subTok === p.token} onChange={() => setSubTok(p.token)} />
                    </td>
                    <td style={{ fontWeight: 500 }}>{p.name}</td>
                    <td>
                      {p.encoding && <span className={`badge ${p.encoding === "H265" ? "badge-accent" : ""}`}>{p.encoding}</span>}{" "}
                      <span className="small muted">{profileLabel(p).replace(`${p.encoding} · `, "")}</span>
                    </td>
                    <td className="mono faint" style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={p.rtsp_url ?? ""}>
                      {p.rtsp_url}
                    </td>
                  </tr>
                ))}
                <tr>
                  <td />
                  <td>
                    <input type="radio" name="sub" checked={subTok === ""} onChange={() => setSubTok("")} />
                  </td>
                  <td colSpan={3} className="muted">
                    No sub stream
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <label className="row-between card card-pad" style={{ boxShadow: "none" }}>
            <div>
              <div style={{ fontWeight: 500 }}>Also publish an H.265 stream</div>
              <div className="small muted">
                {main?.encoding === "H265" ? "Main stream is already H.265." : "Transcode the main H.264 stream to HEVC on demand."}
              </div>
            </div>
            <span className="switch">
              <input type="checkbox" checked={h265 && main?.encoding !== "H265"} disabled={main?.encoding === "H265"} onChange={(e) => setH265(e.target.checked)} />
              <span />
            </span>
          </label>
          {error && <div className="alert alert-error">{error}</div>}
        </div>
      )}
    </Modal>
  );
}

export default function Discover() {
  const [devices, setDevices] = useState<DiscoveredDevice[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(null);

  async function scan() {
    setScanning(true);
    setError(null);
    try {
      setDevices(await api.discover(4));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="screen">
      <header className="page-header">
        <div className="page-header-text">
          <h1>Discover</h1>
          <p>Find ONVIF cameras on your local network using WS-Discovery.</p>
        </div>
        <div className="page-header-actions">
          <button className="btn" onClick={() => setTarget({ host: "", port: 80, name: "" })}>
            <Search size={16} /> Add by IP
          </button>
          <button className="btn btn-primary" onClick={scan} disabled={scanning}>
            {scanning ? <Loader2 size={16} className="spin" /> : <Radar size={16} />} {scanning ? "Scanning…" : "Scan network"}
          </button>
        </div>
      </header>

      <div className="page">
      {error && <div className="alert alert-error" style={{ marginBottom: 16 }}>{error}</div>}

      {devices === null ? (
        <div className="empty">
          <div className="empty-icon">
            <Radar size={30} strokeWidth={1.8} className={scanning ? "spin" : undefined} />
          </div>
          <h2>{scanning ? "Scanning your subnet…" : "Scan for cameras"}</h2>
          <p>
            Discovers ONVIF cameras on the same subnet — use <b>Add by IP</b> for cameras on other networks.
          </p>
          <button className="btn btn-primary btn-lg" style={{ marginTop: 8 }} onClick={scan} disabled={scanning}>
            {scanning ? <Loader2 size={16} className="spin" /> : <Radar size={16} />} Scan network
          </button>
        </div>
      ) : devices.length === 0 ? (
        <div className="empty">
          <div className="empty-icon">
            <Radar size={30} strokeWidth={1.8} />
          </div>
          <h2>No ONVIF devices found</h2>
          <p>Make sure ONVIF is enabled on the camera and it's on the same subnet, or use <b>Add by IP</b>.</p>
          <button className="btn btn-primary btn-lg" style={{ marginTop: 8 }} onClick={scan} disabled={scanning}>
            {scanning ? <Loader2 size={16} className="spin" /> : <Radar size={16} />} Scan again
          </button>
        </div>
      ) : (
        <>
          <p className="muted small section-label">
            Found {devices.length} device{devices.length > 1 ? "s" : ""}
          </p>
          <div className="device-list">
            {devices.map((d) => (
              <div key={d.address} className="card device">
                <div className="row">
                  <div className="device-icon">
                    <Cctv size={20} />
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h3 className="ellipsis">{d.name || d.hardware || "ONVIF camera"}</h3>
                    <div className="small mono faint">
                      {d.host}:{d.port}
                    </div>
                  </div>
                  {d.already_added && <span className="badge badge-success">Added</span>}
                </div>
                <div className="row small muted" style={{ flexWrap: "wrap", gap: 6 }}>
                  {d.hardware && d.hardware !== d.name && <span className="badge">{d.hardware}</span>}
                  {d.location && <span className="badge">{d.location}</span>}
                </div>
                <button
                  className={`btn device-btn ${d.already_added ? "" : "btn-primary"}`}
                  onClick={() => setTarget({ host: d.host, port: d.port, name: d.name || d.hardware || d.host })}
                >
                  <KeyRound size={15} /> {d.already_added ? "Add again" : "Connect"}
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      </div>

      {target && <ConnectDialog target={target} onClose={() => setTarget(null)} />}
    </div>
  );
}
