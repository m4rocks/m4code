import { httpBase } from "@/runtime/upload";

/**
 * Pairing a browser or a phone. The socket needs a token and the desktop window gets one from Tauri; a browser
 * arrives with nothing, so the host refuses its WebSocket upgrade. `POST /pair` trades a six-digit code for the
 * `HttpOnly` cookie the socket then carries, which is the only thing that can change that answer.
 */

/** The hosted web client a phone opens to pair. */
export const HOSTED_WEB_URL = "https://code.m4.rocks";

/**
 * The link a phone scans to pair with a host: the hosted client, told which host and which code. Null when the host
 * has no `https://` address, since an HTTPS page cannot reach a plain `http://` one.
 */
export function pairingLink(hostAddress: string, code: string): string | null {
  if (!hostAddress.startsWith("https://")) return null;
  const link = new URL(HOSTED_WEB_URL);
  link.searchParams.set("host", new URL(hostAddress).host);
  link.searchParams.set("code", normalizeCode(code));
  return link.toString();
}

/** How long a pairing request may take. Without a limit a host that vanished mid-request holds the attempt forever. */
const PAIR_TIMEOUT_MS = 15_000;

/** Where `POST /pair` lives, derived from the socket URL the platform handed out. */
export function pairUrl(wsUrl: string): string {
  return `${httpBase(wsUrl)}/pair`;
}

/** What came of one attempt: the host's own sentence when it refuses, so the reason is never guessed at. */
export type PairOutcome =
  | { ok: true; token: string; hostName: string | null; environmentId: string | null }
  | { ok: false; message: string };

/** The host compares digits, so `123 456` from a grouped input is the same code as `123456`. */
export function normalizeCode(input: string): string {
  return input.replace(/\D/g, "").slice(0, 6);
}

export function isCompleteCode(code: string): boolean {
  return normalizeCode(code).length === 6;
}

/** A device row the user recognises in Settings → Devices, from the browser's user agent. */
export function deviceNameFromUserAgent(agent: string): string {
  const browser =
    /Edg\//.test(agent)
      ? "Edge"
      : /OPR\//.test(agent)
        ? "Opera"
        : /Firefox\//.test(agent)
          ? "Firefox"
          : /Chrome\//.test(agent)
            ? "Chrome"
            : /Safari\//.test(agent)
              ? "Safari"
              : "Browser";
  const system = /iPhone/.test(agent)
    ? "iPhone"
    : /iPad/.test(agent)
      ? "iPad"
      : /Android/.test(agent)
        ? "Android"
        : /Macintosh|Mac OS X/.test(agent)
          ? "macOS"
          : /Windows/.test(agent)
            ? "Windows"
            : /CrOS/.test(agent)
              ? "ChromeOS"
              : /Linux/.test(agent)
                ? "Linux"
                : "";
  return system === "" ? browser : `${browser} on ${system}`;
}

/**
 * Whether this browser holds no device. The host answers an unauthenticated request with 401; a refused WebSocket
 * upgrade reports nothing but a bare close, so this read-only request is the only way to tell the two apart.
 */
export async function isUnpaired(wsUrl: string, token: string | null = null): Promise<boolean> {
  try {
    // Any id: the auth check runs before the lookup, so 401 means unpaired and 404 means paired. A token the page
    // was opened with counts as much as the cookie does.
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    const response = await fetch(`${httpBase(wsUrl)}/attachments/pairing`, { method: "GET", headers });
    return response.status === 401;
  } catch {
    // Unreachable is not unpaired: the connection banner already says the host is away.
    return false;
  }
}

/** `replaces` is the token this client already holds on that host, if any (`savedHostToken`). */
export async function pair(wsUrl: string, code: string, name: string, replaces?: string): Promise<PairOutcome> {
  let response: Response;
  try {
    response = await fetch(pairUrl(wsUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Pairing again with a host this client already holds a token for hands that token in, so the host drops the
      // device it named instead of listing this client twice.
      body: JSON.stringify({ code: normalizeCode(code), name: name.trim(), replaces }),
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, message: "Cannot reach the host. Check that it is still running, then try again." };
  }
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as {
      token?: unknown;
      hostName?: unknown;
      environmentId?: unknown;
    } | null;
    return {
      ok: true,
      token: typeof body?.token === "string" ? body.token : "",
      hostName: typeof body?.hostName === "string" && body.hostName !== "" ? body.hostName : null,
      environmentId: typeof body?.environmentId === "string" && body.environmentId !== "" ? body.environmentId : null,
    };
  }
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (typeof body?.error === "string" && body.error !== "") return { ok: false, message: body.error };
  return { ok: false, message: refusalSentence(response.status) };
}

/** When the host answered without a sentence of its own. */
function refusalSentence(status: number): string {
  if (status === 404) return "This host has no pairing endpoint. Update it, then try again.";
  if (status >= 500) return "The host could not finish pairing. Try again.";
  return "That code was refused. Open pairing on the host and try again.";
}
