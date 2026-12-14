import { Camera, Cctv, Film, Monitor, Moon, Radar, Sun, SunMoon } from "lucide-react";
import { NavLink, Outlet } from "react-router-dom";
import { type ThemePref, useApp } from "../lib/app";

const THEMES: { id: ThemePref; icon: typeof Sun; label: string }[] = [
  { id: "light",  icon: Sun,     label: "Light"  },
  { id: "dark",   icon: Moon,    label: "Dark"   },
  { id: "system", icon: SunMoon, label: "System" },
];

export default function Layout() {
  const { theme, setTheme, cameras } = useApp();
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <Cctv size={20} strokeWidth={2} />
          </div>
          <div className="brand-text">
            <div className="brand-name">CCTV</div>
            <div className="brand-sub">Video surveillance</div>
          </div>
        </div>

        <nav className="nav">
          <NavLink to="/live" title="Live View">
            <Monitor size={18} strokeWidth={2} />
            <span>Live View</span>
          </NavLink>
          <NavLink to="/cameras" title={`Cameras${cameras.length ? ` (${cameras.length})` : ""}`}>
            <Camera size={18} strokeWidth={2} />
            <span>Cameras</span>
            {cameras.length > 0 && <span className="nav-count">{cameras.length}</span>}
          </NavLink>
          <NavLink to="/discover" title="Discover">
            <Radar size={18} strokeWidth={2} />
            <span>Discover</span>
          </NavLink>
          <NavLink to="/playback" title="Playback">
            <Film size={18} strokeWidth={2} />
            <span>Playback</span>
          </NavLink>
        </nav>

        <div className="sidebar-foot">
          <div className="nav-section">Theme</div>
          <div className="seg">
            {THEMES.map(({ id, icon: Icon, label }) => (
              <button key={id} className={theme === id ? "on" : ""} onClick={() => setTheme(id)} title={label} aria-label={`${label} theme`} aria-pressed={theme === id}>
                <Icon size={16} />
              </button>
            ))}
          </div>
        </div>
      </aside>

      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}
