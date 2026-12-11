import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@/ui/theme.css";

import { App } from "./App";

// No browser menu on right click: it offers Reload and Inspect, which mean nothing in the app. Text fields keep it for
// paste and spelling, and the app's own context menus open as before, since they handle the event first.
document.addEventListener("contextmenu", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;
  event.preventDefault();
});

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
