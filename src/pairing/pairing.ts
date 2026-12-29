import type { HostDescriptor } from "@/protocol/HostDescriptor";
import { isTailscaleHost, machineLabel, pageCanReach, savedHostToken, type SavedHost } from "@/runtime/hosts";
import { isHeadless } from "@/runtime/networkState";
import { PROTOCOL_VERSION } from "@/runtime/rpc";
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

/** What made pairing fail, so the screen can say what to do next instead of one generic sentence. */
export type PairFailureKind = "mixed-content" | "unreachable" | "not-m4code" | "protocol-mismatch" | "refused" | "incomplete";

/** An actionable reading of a failed attempt: what happened, and the next step. */
export interface PairDiagnostic {
  kind: PairFailureKind;
  message: string;
  hint?: string;
}

/** What came of one attempt: the host's own sentence when it refuses, so the reason is never guessed at. */
export type PairOutcome =
  | { ok: true; host: SavedHost }
  | { ok: false; message: string; kind: PairFailureKind; hint?: string };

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
  // A token the page was opened with counts as much as the cookie does.
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const base = httpBase(wsUrl);
  try {
    // The dedicated auth probe: 204 (or 200) means this client holds a device, 401 means it holds none.
    const response = await fetch(`${base}/.well-known/m4code/auth`, { method: "GET", headers });
    if (response.status !== 404) return response.status === 401;
    // A host from before the auth endpoint existed: its attachments probe answers 401 unpaired, 404 paired (the auth
    // check runs before the lookup, so any id will do).
    const fallback = await fetch(`${base}/attachments/pairing`, { method: "GET", headers });
    return fallback.status === 401;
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

/** Whether unknown JSON has the shape of a host descriptor, so another server's JSON is not mistaken for one. */
export function isHostDescriptor(value: unknown): value is HostDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<HostDescriptor>;
  return (
    typeof candidate.environmentId === "string" &&
    typeof candidate.hostName === "string" &&
    typeof candidate.protocolVersion === "number" &&
    Array.isArray(candidate.capabilities)
  );
}

/** The next step for a host that did not answer, tailored to how its address is reached. */
function unreachableHint(wsUrl: string, cause?: unknown): string {
  let hostname = "";
  try {
    hostname = new URL(wsUrl).hostname;
  } catch {
    return "Check the address and that the host is still running, then try again.";
  }
  const timedOut = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
  const timeout = timedOut ? " The request timed out; the host may be asleep or the link slow." : "";
  if (/\.ts\.net$/i.test(hostname)) {
    return `Check that Tailscale is connected on both devices, that the name matches the desktop's exactly, and that the desktop is awake and its firewall allows the port.${timeout}`;
  }
  if (isTailscaleHost(hostname)) {
    return `Check that Tailscale is connected on both devices and that the desktop is awake and reachable at this address.${timeout}`;
  }
  return `Check that the host is still running, then try again.${timeout}`;
}

/**
 * What to tell the user when a pairing request failed before the host answered: probe the host's public descriptor to
 * tell an unreachable Tailscale host from a wrong address, a server that is not m4code, or a protocol mismatch.
 */
export async function diagnosePairingFailure(wsUrl: string, cause?: unknown): Promise<PairDiagnostic> {
  // An HTTPS page cannot reach a plain http:// host at all: the request never leaves the browser.
  if (!pageCanReach(wsUrl)) {
    return {
      kind: "mixed-content",
      message: "This page is served over HTTPS, and browsers block it from reaching a plain http:// host.",
      hint: "Enable Tailscale HTTPS on the desktop (m4code Settings → Devices → Remote access), then use its *.ts.net HTTPS name here.",
    };
  }
  let response: Response;
  try {
    response = await fetch(`${httpBase(wsUrl)}/.well-known/m4code/host`, {
      credentials: "omit",
      signal: AbortSignal.timeout(PAIR_TIMEOUT_MS),
    });
  } catch {
    return { kind: "unreachable", message: "Cannot reach the host.", hint: unreachableHint(wsUrl, cause) };
  }
  const descriptor: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!isHostDescriptor(descriptor)) {
    return {
      kind: "not-m4code",
      message: "That address is reachable, but it is not an m4code host (check the port or URL).",
    };
  }
  if (descriptor.protocolVersion !== PROTOCOL_VERSION) {
    return {
      kind: "protocol-mismatch",
      message: "Update m4code on this device or the host.",
      hint: `This client speaks protocol ${PROTOCOL_VERSION}; the host speaks ${descriptor.protocolVersion}.`,
    };
  }
  // Reachable, an m4code host on the right protocol: the pair request itself did not finish (it timed out mid-flight).
  return { kind: "incomplete", message: "The host is reachable, but pairing did not finish. Try again." };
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
  } catch (error) {
    const diagnostic = await diagnosePairingFailure(wsUrl, error);
    return { ok: false, message: diagnostic.message, kind: diagnostic.kind, hint: diagnostic.hint };
  }
  const body = (await response.json().catch(() => null)) as Partial<Record<"token" | "hostName" | "environmentId" | "error", unknown>> | null;
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  if (!response.ok) {
    if (response.status === 426) {
      return { ok: false, message: "Update m4code on this device or the host.", kind: "protocol-mismatch" };
    }
    // 401/403/404/429: a bad or expired code, pairing closed, or rate-limited — the host's own sentence says which.
    return { ok: false, message: text(body?.error) ?? refusalSentence(response.status), kind: "refused" };
  }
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
  if (status === 429) return "Too many pairing attempts. Wait a moment, then try again.";
  if (status >= 500) return "The host could not finish pairing. Try again.";
  return "That code was refused. Open pairing on the host and try again.";
}
