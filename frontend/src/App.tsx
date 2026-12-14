import { Navigate, Route, Routes } from "react-router-dom";
import Layout from "./components/Layout";
import Cameras from "./pages/Cameras";
import Discover from "./pages/Discover";
import LiveView from "./pages/LiveView";
import Playback from "./pages/Playback";

export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Navigate to="/live" replace />} />
        <Route path="/live" element={<LiveView />} />
        <Route path="/cameras" element={<Cameras />} />
        <Route path="/discover" element={<Discover />} />
        <Route path="/playback" element={<Playback />} />
        <Route path="*" element={<Navigate to="/live" replace />} />
      </Route>
    </Routes>
  );
}
