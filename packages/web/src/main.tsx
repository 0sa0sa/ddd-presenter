import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// The code font ships with the app (no font CDN: works offline and on closed networks). Japanese text uses the
// platform's UI font; a bundled Japanese web font would add ~200 kB of render-blocking CSS.
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import { App } from "./App.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
