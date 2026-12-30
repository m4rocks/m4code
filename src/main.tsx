import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@/ui/theme.css";

import { blocksBrowserMenu } from "@/lib/contextMenu";
import { runLoopsOnBeat } from "@/lib/loopBeat";
import { reloadIfStaleRelease } from "@/lib/staleRelease";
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
// Reload only when a fresh release is actually out, and at most once a minute so a second failure reaches the error screen.
window.addEventListener("vite:preloadError", () => {
  void reloadIfStaleRelease();
});

runLoopsOnBeat();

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
