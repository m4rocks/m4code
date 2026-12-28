import type { HostDescriptor } from "@/protocol/HostDescriptor";
import { machineLabel, savedHostToken, type SavedHost } from "@/runtime/hosts";
import { isHeadless } from "@/runtime/networkState";
import { httpBase } from "@/runtime/upload";

/**
 * Pairing a browser or a phone. The socket needs a token and the desktop window gets one through the platform seam; a browser
 * arrives with nothing, so the host refuses its WebSocket upgrade. `POST /pair` trades a six-digit code for the
 * `HttpOnly` cookie the socket then carries, which is the only thing that can change that answer.
 */

/** The hosted web client a phone opens to pair. */
const HOSTED_WEB_URL = "https://code.m4.rocks";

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

/** What came of one attempt: the host's own sentence when it refuses, so the reason is never guessed at. */
type PairOutcome =
  | { ok: true; host: SavedHost }
  | { ok: false; message: string };

/** The host compares digits, so `123 456` from a grouped input is the same code as `123456`. */
export function normalizeCode(input: string): string {
  return input.replace(/\D/g, "").slice(0, 6);
}

export function isCompleteCode(code: string): boolean {
  return normalizeCode(code).length === 6;
}

export { deviceNameFromUserAgent } from "@/runtime/hosts";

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

/**
 * The public descriptor of the host at `httpBaseUrl`, asked without credentials so a saved token is never sent to an
 * address that now belongs to another machine.
 */
export async function hostDescriptor(httpBaseUrl: string): Promise<HostDescriptor | null> {
  try {
    const response = await fetch(`${httpBaseUrl}/.well-known/m4code/host`, {
      credentials: "omit",
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as HostDescriptor;
  } catch {
    // Nothing there, or something that is not an m4code host: either way no descriptor.
    return null;
  }
}

/**
 * Whether the host at `httpBaseUrl` describes itself as a headless server. Null when it cannot be asked, so callers
 * can keep their default instead of guessing.
 */
export async function hostIsHeadless(httpBaseUrl: string): Promise<boolean | null> {
  const descriptor = await hostDescriptor(httpBaseUrl);
  if (descriptor === null || !Array.isArray(descriptor.capabilities)) return null;
  return isHeadless(descriptor);
}

/**
 * Whether the host at `wsUrl` says it is `environmentId`. Asked without credentials, so a saved token is never sent to
 * an address that now belongs to another machine.
 */
export async function answersAs(wsUrl: string, environmentId: string): Promise<boolean> {
  try {
    const descriptor = await hostDescriptor(httpBase(wsUrl));
    return descriptor?.environmentId === environmentId;
  } catch {
    // Nothing there, or something that is not an m4code host: either way not the one asked for.
    return false;
  }
}

/**
 * Trades `code` for this client's token on a host, which comes back ready to save. `known` is what the caller already
 * knows the host as, for an answer that does not name it.
 */
export async function pair(wsUrl: string, code: string, name: string, known?: { id: string; name: string }): Promise<PairOutcome> {
  let response: Response;
  try {
    response = await fetch(`${httpBase(wsUrl)}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Pairing again with a host this client already holds a token for hands that token in, so the host drops the
      // device it named instead of listing this client twice.
      body: JSON.stringify({ code: normalizeCode(code), name: name.trim(), replaces: savedHostToken(wsUrl, known?.id) }),
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, message: "Cannot reach the host. Check that it is still running, then try again." };
  }
  const body = (await response.json().catch(() => null)) as Partial<Record<"token" | "hostName" | "environmentId" | "error", unknown>> | null;
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  if (!response.ok) return { ok: false, message: text(body?.error) ?? refusalSentence(response.status) };
  return {
    ok: true,
    host: {
      id: text(body?.environmentId) ?? known?.id ?? wsUrl,
      name: text(body?.hostName) ?? known?.name ?? machineLabel(wsUrl),
      url: wsUrl,
      token: text(body?.token) ?? "",
    },
  };
}

/** When the host answered without a sentence of its own. */
function refusalSentence(status: number): string {
  if (status === 404) return "This host has no pairing endpoint. Update it, then try again.";
  if (status >= 500) return "The host could not finish pairing. Try again.";
  return "That code was refused. Open pairing on the host and try again.";
}
