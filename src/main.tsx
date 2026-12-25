import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { warming } from "@/lib/warm";
import "@/ui/theme.css";

import { blocksBrowserMenu } from "@/lib/contextMenu";
import { startRuntime } from "@/runtime/boot";
import { refreshReplicas } from "@/runtime/store";

import { App } from "./App";

// No browser menu on right click: it offers Reload and Inspect, which mean nothing in the app. Text fields keep it for
// paste and spelling, and the app's own context menus open as before, since they handle the event first. The desktop
// window leaves this to Electron, which builds the menu for fields, selections and links from `context-menu`.
const desktop = "m4code" in window;
document.addEventListener("contextmenu", (event) => {
  if (blocksBrowserMenu(event.target, desktop)) event.preventDefault();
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

// Hydrate remembered sessions from localStorage and begin connecting before the first React commit so iOS/web
// paints cached sessions immediately on frame 0 instead of flashing an empty list.
refreshReplicas();
void startRuntime();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
