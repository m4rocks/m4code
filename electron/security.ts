/** What the window may do. Everything is refused unless it is named here. */

/** Only web and mail links leave the app; a `file:` or custom scheme from agent output must not launch programs. */
export const isExternal = (url: string): boolean => /^(https?:\/\/|mailto:)/.test(url);

/** `scheme://host`, which `URL.origin` gives only for web schemes. Null for what is no address. */
export function originOf(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}`;
  } catch {
    return null;
  }
}

/**
 * What the client uses: copying and pasting, and reaching the host on this machine and others on the tailnet, which
 * Chromium asks about for pages that do not come from the local network.
 */
const PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "local-network",
  "local-network-access",
  "loopback-network",
]);

export const allowsPermission = (permission: string, requester: string, page: string): boolean =>
  PERMISSIONS.has(permission) && originOf(requester) === page;
