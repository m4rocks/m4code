import type { ConnectionInfo, Platform, PlatformKind } from "@/platform";

const TOKEN_PARAM = "token";

/** Reads `?token=` once, then strips it so the token does not stay in the address bar or the history. */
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
    token: takeToken(),
  }),
  openExternal: async (url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  notify: async (title: string, body: string) => {
    if (!("Notification" in window)) return;
    if (Notification.permission === "default") await Notification.requestPermission();
    if (Notification.permission === "granted") new Notification(title, { body });
  },
  pickFolder: async () => null,
  window: null,
};
