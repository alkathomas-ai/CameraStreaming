import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, type Camera, type Health, type StreamStatus, type SystemConfig } from "./api";

export type ThemePref = "light" | "dark" | "system";

interface AppCtx {
  config: SystemConfig | null;
  health: Health | null;
  cameras: Camera[];
  camerasLoaded: boolean;
  status: StreamStatus;
  reloadCameras: () => Promise<void>;
  theme: ThemePref;
  resolvedTheme: "light" | "dark";
  setTheme: (t: ThemePref) => void;
}

const Ctx = createContext<AppCtx | null>(null);

function systemTheme(): "light" | "dark" {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<SystemConfig | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [camerasLoaded, setCamerasLoaded] = useState(false);
  const [status, setStatus] = useState<StreamStatus>({});
  const [theme, setThemeState] = useState<ThemePref>(() => (localStorage.getItem("theme") as ThemePref) || "system");
  const [sys, setSys] = useState<"light" | "dark">(systemTheme);

  const resolvedTheme = theme === "system" ? sys : theme;

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const fn = () => setSys(mq.matches ? "dark" : "light");
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  const setTheme = useCallback((t: ThemePref) => {
    localStorage.setItem("theme", t);
    setThemeState(t);
  }, []);

  const reloadCameras = useCallback(async () => {
    try {
      setCameras(await api.cameras());
    } finally {
      setCamerasLoaded(true);
    }
  }, []);

  useEffect(() => {
    // Config is needed before any player can start; retry until the API is up.
    let t: number;
    const load = () =>
      api.config().then(setConfig).catch(() => {
        t = window.setTimeout(load, 3000);
      });
    load();
    reloadCameras().catch(() => {});
    return () => window.clearTimeout(t);
  }, [reloadCameras]);

  useEffect(() => {
    const poll = () => {
      api.health().then(setHealth).catch(() => setHealth(null));
      api.status().then(setStatus).catch(() => {});
    };
    // Codecs are auto-detected server-side; refresh cameras now and then to pick them up.
    const camId = window.setInterval(() => reloadCameras().catch(() => {}), 20000);
    poll();
    const id = window.setInterval(poll, 5000);
    return () => {
      window.clearInterval(id);
      window.clearInterval(camId);
    };
  }, [reloadCameras]);

  const value = useMemo(
    () => ({ config, health, cameras, camerasLoaded, status, reloadCameras, theme, resolvedTheme, setTheme }),
    [config, health, cameras, camerasLoaded, status, reloadCameras, theme, resolvedTheme, setTheme],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside AppProvider");
  return v;
}

/** Persisted UI preference. */
export function useLocalState<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s !== null ? (JSON.parse(s) as T) : initial;
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (nv: T) => {
      localStorage.setItem(key, JSON.stringify(nv));
      setV(nv);
    },
    [key],
  );
  return [v, set];
}
