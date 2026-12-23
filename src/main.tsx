import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { warming } from "@/lib/warm";
import "@/ui/theme.css";

import { App } from "./App";

// No browser menu on right click: it offers Reload and Inspect, which mean nothing in the app. Text fields keep it for
// paste and spelling, and the app's own context menus open as before, since they handle the event first.
document.addEventListener("contextmenu", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;
  event.preventDefault();
});

// On the Home Screen the app is an app, not a page: a pinch or a double tap must not zoom its window. `touch-action` in
// theme.css says the same; iOS lets a pinch that starts on two elements through that, and Safari's own tab keeps its zoom.
if (matchMedia("(display-mode: standalone)").matches) {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport !== null) viewport.content += ", maximum-scale=1, user-scalable=no";
  document.addEventListener("gesturestart", (event) => event.preventDefault());
}

// A part of the app loaded on demand (a diff, the palette) can be gone after a release while an installed app stays open.
// One reload brings the new release; a second failure within the minute is left to the error screen rather than looped.
window.addEventListener("vite:preloadError", () => {
  if (warming()) return;
  const last = Number(sessionStorage.getItem("m4code.reloadedForRelease") ?? 0);
  if (Date.now() - last < 60_000) return;
  sessionStorage.setItem("m4code.reloadedForRelease", String(Date.now()));
  location.reload();
});

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
