import type { ConnectionInfo, Platform, PlatformKind } from "@/platform";

const TOKEN_PARAM = "token";

/**
 * Reads `?token=` once, then strips it so the token does not stay in the address bar or the history. The token is
 * kept for the page's life: every reconnect, upload and probe needs it, and a page served by the Vite dev server (or
 * opened before the host set its cookie) has nothing else.
 */
let pageToken: string | null | undefined;

function token(): string | null {
  if (pageToken === undefined) pageToken = takeToken();
  return pageToken;
}

function takeToken(): string | null {
  const url = new URL(location.href);
  const token = url.searchParams.get(TOKEN_PARAM);
  if (!token) return null;
  url.searchParams.delete(TOKEN_PARAM);
  const search = url.searchParams.toString();
  history.replaceState(null, "", `${url.pathname}${search ? `?${search}` : ""}${url.hash}`);
  return token;
}

function connectionUrl(): string {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/ws`;
}

// The installed app's worker (`public/sw.js`): offline start, notices and push. Not under the dev server, whose modules
// it would cache over live reload.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((error: unknown) => console.warn("no service worker", error));
}

function kind(): PlatformKind {
  const coarse = matchMedia("(pointer: coarse)").matches;
  const narrow = matchMedia("(max-width: 767px)").matches;
  return coarse && narrow ? "mobile" : "browser";
}

/** A browser tab served by the host: cookie auth, no window controls, no native pickers. */
export const platform: Platform = {
  kind: kind(),
  platformName: "web",
  connection: async (): Promise<ConnectionInfo> => ({
    url: connectionUrl(),
    token: token(),
  }),
  openExternal: async (url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  // Permission is asked for from Settings, Notifications, in answer to a tap: iOS refuses to ask at any other time.
  notify: async (title: string, body: string, threadId: string | null) => {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const worker = (await navigator.serviceWorker?.getRegistration())?.active;
    // Through the worker where there is one, which Android requires and which makes a tap open the session.
    if (worker) worker.postMessage({ type: "notify", title, body, threadId });
    else new Notification(title, { body });
  },
  pickFolder: null,
  window: null,
  registerShortcuts: null,
  onNativeShortcut: null,
};
