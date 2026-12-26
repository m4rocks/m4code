import { warming } from "@/lib/warm";

const RELOAD_KEY = "m4code.reloadedForRelease";
const RELOAD_COOLDOWN_MS = 60_000;
const CACHE_NAME = "m4code";
const ENTRY_ASSET = /^\/assets\/index-[^/]+\.js$/;

let checking = false;

function pathOf(src: string | null): string | null {
  if (!src) return null;
  try {
    return new URL(src, location.href).pathname;
  } catch {
    return src;
  }
}

/** The running entry script's path, which a fresh release's HTML stops referencing. */
function runningEntryPath(): string | null {
  return pathOf(document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src") ?? null);
}

/** The entry module script a page names, or null for anything without our built `/assets/index-*.js` entry. */
function entryFromHtml(html: string): string | null {
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const script of page.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const path = pathOf(script.getAttribute("src"));
    if (path !== null && ENTRY_ASSET.test(path)) return path;
  }
  return null;
}

const REFRESH_TIMEOUT_MS = 30_000;

/**
 * Has the service worker keep the new release, assets and all, before the reload relies on it. False when it could
 * not, so the page that works is left in place. True without a worker, where the reload goes to the network anyway.
 */
async function keptByWorker(entry: string): Promise<boolean> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return true;
  const channel = new MessageChannel();
  await new Promise<void>((resolve) => {
    const limit = setTimeout(resolve, REFRESH_TIMEOUT_MS);
    channel.port1.onmessage = () => {
      clearTimeout(limit);
      resolve();
    };
    worker.postMessage({ type: "refresh" }, [channel.port2]);
  });
  channel.port1.close();
  const kept = await (await caches.open(CACHE_NAME)).match("/");
  return kept !== undefined && entryFromHtml(await kept.text()) === entry;
}

/**
 * Reloads for a release that replaced the running entry script. A failed preload is not proof of a release: offline,
 * an unreachable or non-HTML answer, HTML without our entry script, or HTML still naming the running script all keep
 * the open conversation.
 */
export async function reloadIfStaleRelease(): Promise<void> {
  if (checking || warming()) return;
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  if (Date.now() - last < RELOAD_COOLDOWN_MS) return;
  const running = runningEntryPath();
  if (running === null) return;
  checking = true;
  try {
    const response = await fetch("/", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return;
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) return;
    const next = entryFromHtml(await response.text());
    if (next === null || next === running) return;
    if (!(await keptByWorker(next))) return;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    location.reload();
  } catch {
    // Offline or an unreadable answer: the current page keeps working.
  } finally {
    checking = false;
  }
}
