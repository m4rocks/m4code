import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { Effect } from "effect";

import type { ErrorCode } from "@/protocol/ErrorCode";
import type { NetworkAccess } from "@/protocol/NetworkMember";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { PROTOCOL_VERSION } from "../base/protocol.ts";
import { scopeOf } from "../rpc/scopes.ts";
import type { Identity } from "../server/auth.ts";
import type { Client, Dispatch } from "../server/client.ts";
import type { PeerAnswer } from "../server/http.ts";

/**
 * Single-hop authenticated RPC proxying to a linked Full host (`peer-proxy-v1`).
 *
 * A client calls `mesh.call` on its own host A; A forwards the inner call to B over `POST /peer-proxy` with A's peer
 * bearer token and an HMAC scope proof. B is authoritative: it re-checks trust, the method allowlist, single-hop
 * rules and the caller's scopes (the intersection of the proof's scopes with A's peer-device scopes on B) before
 * dispatching to a virtual client. The shared HMAC key is `sha256(peerTokenForB)`: B stores exactly that hex string
 * as the device's `token_hash`, and A computes it from the token it holds, so neither side sends the key.
 */

export const PROOF_TTL_MS = 60_000;
export const PROOF_MAX_FUTURE_MS = 120_000;
export const PROXY_TIMEOUT_DEFAULT_MS = 30_000;
export const PROXY_TIMEOUT_MAX_MS = 125_000;

const ERROR_CODES: ReadonlySet<string> = new Set([
  "bad_request", "not_found", "unauthorized", "forbidden", "conflict", "unsupported", "too_large", "failed",
]);

/** Method areas that may cross a peer proxy. Everything else is refused, on A and again on B. */
const ALLOWED_PREFIXES: readonly string[] = [
  "threads.", "message.", "queue.", "approval.", "question.",
  "files.", "fs.", "git.", "worktrees.", "github.", "lsp.", "terminal.", "checks.", "architecture.",
];
/** Method areas that never cross, spelled out so a refusal says why rather than merely that nothing allows it. */
const FORBIDDEN_PREFIXES: readonly string[] = [
  "devices.", "peers.", "settings.", "projects.", "update.", "harness.", "platform.",
  "replicas.", "push.", "mesh.", "host.", "skills.", "insight.", "usage.", "intelligence.",
];

export const isProxyAllowed = (method: string): boolean =>
  !FORBIDDEN_PREFIXES.some((prefix) => method.startsWith(prefix)) &&
  ALLOWED_PREFIXES.some((prefix) => method.startsWith(prefix));

/** Why `method` may not be proxied, or null when it may. `mesh.*` gets the single-hop wording. */
export function proxyRefusal(method: string): RpcError | null {
  if (method.startsWith("mesh."))
    return refuse("forbidden", "A call proxied to another host cannot itself call mesh methods.");
  return isProxyAllowed(method) ? null : refuse("forbidden", `${method} cannot be called through a peer proxy.`);
}

/**
 * Why a request is not single-hop, or null when it is: a proxied request carrying a hop count, a via chain, or a
 * `mesh.*` inner method would chain hosts, which v1 never does.
 */
export function singleHopViolation(request: { readonly hop?: unknown; readonly via?: unknown; readonly method?: unknown }): string | null {
  if (typeof request.method === "string" && request.method.startsWith("mesh.")) return "mesh methods cannot be proxied.";
  if (typeof request.hop === "number" && request.hop >= 1) return "This request has already crossed a host.";
  const { via } = request;
  if ((Array.isArray(via) && via.length > 0) || (typeof via === "string" && via !== ""))
    return "This request has already crossed a host.";
  return null;
}

/** The durable origin a proxied call's terminals belong to, isolating remote clients from each other on B. */
export const proxyOriginFor = (sourceHostId: string, clientDeviceId: string, clientId: string): string =>
  `proxy:${sourceHostId}:${clientDeviceId || clientId || "local"}`;

/** Sorted, de-duplicated scopes: the canonical order the proof payload is signed over. */
export const sortedScopes = (scopes: Iterable<string>): string[] => [...new Set(scopes)].sort();

export const intersectScopes = (a: Iterable<string>, b: Iterable<string>): string[] => {
  const right = new Set(b);
  return sortedScopes([...a].filter((scope) => right.has(scope)));
};

/** `sha256(token)` as hex: the `token_hash` B stores for A's peer device, and so the shared HMAC key. */
export const peerKeyOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export interface ScopeProofFields {
  readonly sourceHostId: string;
  readonly clientDeviceId: string;
  readonly clientId: string;
  readonly method: string;
  readonly commandId?: string;
  readonly scopes: readonly string[];
  readonly exp: number;
  readonly nonce: string;
}

export interface ScopeProof extends ScopeProofFields {
  readonly mac: string;
}

/** The exact bytes A signs. Field order and the sorted scope list are the contract both sides share. */
export const proofPayload = (proof: ScopeProofFields): string =>
  `${proof.sourceHostId}|${proof.clientDeviceId}|${proof.clientId}|${proof.method}|${proof.commandId ?? ""}|${sortedScopes(proof.scopes).join(",")}|${proof.exp}|${proof.nonce}`;

/** Sign a proof with the shared key (`peerKeyOf` of the bearer token A authenticates to B with). */
export function signProof(keyHex: string, fields: ScopeProofFields): ScopeProof {
  const mac = createHmac("sha256", keyHex).update(proofPayload(fields), "utf8").digest("hex");
  return { ...fields, scopes: sortedScopes(fields.scopes), mac };
}

/** Sign a proof from the peer bearer token itself, as A does before sending. */
export const proofForToken = (token: string, fields: ScopeProofFields): ScopeProof => signProof(peerKeyOf(token), fields);

/**
 * Bounded replay memory: a nonce is spent until its proof expires. Past the bound an expired sweep runs first;
 * still full refuses new nonces rather than forgetting one that may be live.
 */
export class NonceGuard {
  readonly #seen = new Map<string, number>();
  static readonly LIMIT = 10_000;

  get size(): number {
    return this.#seen.size;
  }

  /** Whether `nonce` is fresh (and now spent) at `nowMs`. */
  fresh(nonce: string, exp: number, nowMs: number): boolean {
    for (const [seen, until] of this.#seen) if (until <= nowMs) this.#seen.delete(seen);
    if (this.#seen.has(nonce) || this.#seen.size >= NonceGuard.LIMIT) return false;
    this.#seen.set(nonce, exp);
    return true;
  }
}

export type ProofCheck =
  | { readonly ok: true; readonly proof: ScopeProof; readonly scopes: string[] }
  | { readonly ok: false; readonly error: RpcError };

const parseProof = (raw: unknown): ScopeProof | null => {
  if (!isObject(raw)) return null;
  const scopesRaw = raw["scopes"];
  const scopes =
    Array.isArray(scopesRaw) && scopesRaw.every((scope) => typeof scope === "string") ? (scopesRaw as string[]) : null;
  const expRaw = raw["exp"];
  const exp = typeof expRaw === "number" && Number.isFinite(expRaw) ? expRaw : null;
  const sourceHostId = text(raw["sourceHostId"]);
  const clientDeviceId = text(raw["clientDeviceId"]);
  const clientId = text(raw["clientId"]);
  const method = text(raw["method"]);
  const nonce = text(raw["nonce"]);
  const mac = text(raw["mac"]);
  if (
    sourceHostId === null || clientDeviceId === null || clientId === null || method === null ||
    scopes === null || exp === null || nonce === null || nonce === "" || mac === null
  )
    return null;
  return {
    sourceHostId,
    clientDeviceId,
    clientId,
    method,
    commandId: text(raw["commandId"]) ?? "",
    scopes,
    exp,
    nonce,
    mac,
  };
};

/**
 * Verify a scope proof on B: the HMAC under `keyHex` (A's device `token_hash`), the expiry window, and the nonce
 * (spent only once the MAC matches, so a forged proof cannot burn a real nonce). Answers the effective scopes:
 * the intersection of the peer device's scopes on B with the proof's scopes.
 */
export function verifyScopeProof(
  keyHex: string,
  raw: unknown,
  options: {
    readonly now: number;
    readonly nonces: NonceGuard;
    readonly peerScopes: readonly string[];
    readonly method: string;
  },
): ProofCheck {
  const proof = parseProof(raw);
  if (proof === null) return { ok: false, error: refuse("unauthorized", "The peer scope proof is missing or malformed.") };
  if (proof.method !== options.method)
    return { ok: false, error: refuse("unauthorized", "The peer scope proof was made for another call.") };
  if (proof.exp <= options.now) return { ok: false, error: refuse("unauthorized", "The peer scope proof has expired.") };
  if (proof.exp > options.now + PROOF_MAX_FUTURE_MS)
    return { ok: false, error: refuse("unauthorized", "The peer scope proof is stamped too far ahead.") };
  const expected = createHmac("sha256", keyHex).update(proofPayload(proof), "utf8").digest("hex");
  const [given, wanted] = [Buffer.from(proof.mac, "utf8"), Buffer.from(expected, "utf8")];
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted))
    return { ok: false, error: refuse("unauthorized", "The peer scope proof does not match.") };
  if (!options.nonces.fresh(proof.nonce, proof.exp, options.now))
    return { ok: false, error: refuse("unauthorized", "The peer scope proof was already used.") };
  return { ok: true, proof, scopes: intersectScopes(options.peerScopes, proof.scopes) };
}

export interface MeshPeerEnd {
  readonly address: string;
  readonly token: string;
}

export interface ProxyNeeds {
  readonly sourceHostId: string;
  /** This host's own network access: a Controlled host neither sends nor serves proxy calls. */
  readonly ownAccess: () => NetworkAccess;
  /** A directly linked trusted Full peer's end, or null. (Peer's `meshPeer`, in `peers.ts`.) */
  readonly peerFor: (hostId: string) => MeshPeerEnd | null;
  /** Re-validate a peer address before it is sent a token; defaults to stripping any path off an http(s) URL. */
  readonly normalizeOrigin?: (raw: string) => string | null;
  readonly now?: () => number;
  readonly clientIdOf?: (deviceId: string | null) => string;
  /** The live subscription of this caller to this target to bind terminal/lsp calls to, when it has one. */
  readonly liveIdFor?: (client: Client, targetHostId: string, explicit?: string) => string | null;
  readonly fetchImpl?: typeof fetch;
  readonly randomNonce?: () => string;
  // ---- B side ----
  readonly dispatch?: () => Dispatch | null;
  /** Why the peer caller may not use the proxy route at all (`peers.refusal`), or null. */
  readonly refusal?: (caller: Identity) => PeerAnswer | null;
  readonly peerSender?: (caller: Identity) => string | null;
  readonly isTrustedFull?: (hostId: string) => boolean;
  /** The live virtual client for `liveId` (from `live.ts`), already wearing `scopes`, when B holds one. */
  readonly liveClientFor?: (liveId: string, sourceHostId: string, scopes: readonly string[]) => Client | null;
  /** Tidy up after a one-off virtual client (what it was viewing), once its call has answered. */
  readonly releaseClient?: (connection: string) => void;
  readonly nonces?: NonceGuard;
}

export interface MeshProxy {
  /** `mesh.call` on A: checks the caller against the inner method, then forwards to B. */
  readonly call: (client: Client, params: unknown) => Effect.Effect<unknown, RpcError>;
  /** `POST /peer-proxy` on B: verifies everything again, then dispatches under a virtual client. */
  readonly serve: (caller: Identity, tokenHash: string, body: unknown) => Effect.Effect<PeerAnswer>;
}

const defaultNormalizeOrigin = (raw: string): string | null => {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
};

const envelopeError = (code: string, message: string): PeerAnswer => ({
  status: 200,
  body: { ok: false, error: { code, message } },
});

const refusalMessage = (answer: PeerAnswer): string =>
  text(at(answer.body, "error")) ?? text(at(answer.body, "error", "message")) ?? "This host refused the peer proxy call.";

export function createMeshProxy(needs: ProxyNeeds): MeshProxy {
  const now = needs.now ?? Date.now;
  const nonces = needs.nonces ?? new NonceGuard();
  const normalizeOrigin = needs.normalizeOrigin ?? defaultNormalizeOrigin;
  const fetchImpl = needs.fetchImpl ?? fetch;

  const call: MeshProxy["call"] = (client, params) =>
    Effect.gen(function* () {
      const asked = isObject(params) ? params : {};
      const targetHostId = text(at(asked, "targetHostId"));
      const method = text(at(asked, "method"));
      if (targetHostId === null || targetHostId === "") return yield* refuse("bad_request", "mesh.call needs a targetHostId.");
      if (method === null || method === "") return yield* refuse("bad_request", "mesh.call needs a method.");
      const inner: unknown = Object.hasOwn(asked, "params") ? asked["params"] : {};
      if (inner !== undefined && inner !== null && !isObject(inner))
        return yield* refuse("bad_request", "mesh.call params must be an object.");
      const innerParams = isObject(inner) ? inner : {};
      const hop = singleHopViolation({ hop: at(asked, "hop"), via: at(asked, "via"), method });
      if (hop !== null) return yield* refuse("forbidden", hop);
      const refused = proxyRefusal(method);
      if (refused !== null) return yield* refused;
      if (needs.ownAccess() !== "full") return yield* refuse("forbidden", "This computer is Controlled only.");
      const needed = scopeOf(method);
      if (!client.identity.scopes.includes(needed))
        return yield* refuse("forbidden", `This device may not ${method} (needs the ${needed} scope).`);
      const peer = needs.peerFor(targetHostId);
      if (peer === null) return yield* refuse("forbidden", "That peer is not a trusted Full host linked from here.");
      const address = normalizeOrigin(peer.address);
      if (address === null) return yield* refuse("failed", "That peer's address is not one this host may call.");
      const timeoutRaw = at(asked, "timeoutMs");
      let timeoutMs = PROXY_TIMEOUT_DEFAULT_MS;
      if (timeoutRaw !== undefined) {
        if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)
          return yield* refuse("bad_request", "mesh.call timeoutMs must be a positive number.");
        timeoutMs = Math.min(timeoutRaw, PROXY_TIMEOUT_MAX_MS);
      }
      const commandId = text(at(innerParams, "commandId")) ?? undefined;
      const deviceId = client.identity.device ?? "";
      const proof = proofForToken(peer.token, {
        sourceHostId: needs.sourceHostId,
        clientDeviceId: deviceId,
        clientId: needs.clientIdOf?.(client.identity.device) ?? "",
        method,
        ...(commandId === undefined ? {} : { commandId }),
        scopes: sortedScopes(client.identity.scopes),
        exp: now() + PROOF_TTL_MS,
        nonce: needs.randomNonce?.() ?? randomUUID(),
      });
      // Terminals and language servers are owned per connection on B, so their calls ride the caller's live
      // subscription when it has one; a thread read does too, as it subscribes the virtual client it runs under.
      const bindsLive =
        method.startsWith("terminal.") || method.startsWith("lsp.") || method === "threads.get" || method === "threads.unsubscribe";
      const explicit = text(at(asked, "liveId")) ?? text(at(innerParams, "liveId")) ?? undefined;
      // With a live manager wired, its answer is final: an explicit liveId that is not this caller's own
      // subscription must not be forwarded for someone else's virtual client to wear.
      const liveId = bindsLive
        ? needs.liveIdFor !== undefined
          ? needs.liveIdFor(client, targetHostId, explicit)
          : (explicit ?? null)
        : null;
      const body = {
        protocolVersion: PROTOCOL_VERSION,
        hostId: needs.sourceHostId,
        method,
        params: innerParams,
        ...(commandId === undefined ? {} : { commandId }),
        ...(liveId === null ? {} : { liveId }),
        proof,
        timeoutMs,
      };
      const reply = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchImpl(`${address}/peer-proxy`, {
            method: "POST",
            // A linked desktop never sends its caller, and the token it carries, somewhere else.
            redirect: "error",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${peer.token}` },
            body: JSON.stringify(body),
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          });
          return { status: response.status, raw: await response.text() };
        },
        catch: (error) => refuse("failed", `Could not reach that host: ${messageOf(error)}`),
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(reply.raw);
      } catch {
        if (reply.status === 502 || reply.status === 503 || reply.status === 504)
          return yield* refuse("failed", `Could not reach that host (HTTP ${reply.status} from its proxy).`);
        return yield* refuse("failed", "That host answered, but not in a form this host understands.");
      }
      if (isObject(parsed) && parsed["ok"] === true) return parsed["result"] ?? null;
      const error = isObject(parsed) ? at(parsed, "error") : undefined;
      if (isObject(error)) {
        const code = text(error["code"]);
        const message = text(error["message"]) ?? "That host refused the call.";
        if (code !== null && ERROR_CODES.has(code)) return yield* refuse(code as ErrorCode, message);
        return yield* refuse("failed", message);
      }
      const words = (typeof error === "string" ? error : "") || "That host refused the call.";
      if (reply.status === 401) return yield* refuse("unauthorized", words);
      if (reply.status === 403) return yield* refuse("forbidden", words);
      if (reply.status === 404) return yield* refuse("unsupported", "Update m4code on that host to call it live.");
      return yield* refuse("failed", words);
    });

  const serve: MeshProxy["serve"] = (caller, tokenHash, body) => {
    const fail = (error: RpcError): PeerAnswer => envelopeError(error.code, error.message);
    return Effect.gen(function* () {
      const refusedPeer = needs.refusal?.(caller) ?? null;
      if (refusedPeer !== null) return envelopeError("forbidden", refusalMessage(refusedPeer));
      if (needs.ownAccess() !== "full") return envelopeError("forbidden", "This computer is Controlled only.");
      if (!isObject(body)) return envelopeError("bad_request", "A peer proxy request is a JSON object.");
      if ((at(body, "protocolVersion") ?? 1) !== PROTOCOL_VERSION) return envelopeError("unsupported", "Update m4code");
      const method = text(at(body, "method"));
      if (method === null || method === "") return envelopeError("bad_request", "A peer proxy request names a method.");
      const hop = singleHopViolation({ hop: at(body, "hop"), via: at(body, "via"), method });
      if (hop !== null) return envelopeError("forbidden", hop);
      const methodRefused = proxyRefusal(method);
      if (methodRefused !== null) return fail(methodRefused);
      const sender = needs.peerSender?.(caller) ?? null;
      if (sender === null) return envelopeError("forbidden", "This device is not a linked computer's.");
      if (needs.isTrustedFull !== undefined && !needs.isTrustedFull(sender))
        return envelopeError("forbidden", "Only a trusted Full computer may be proxied to.");
      if (tokenHash === "") return envelopeError("unauthorized", "The peer scope proof has no key.");
      const check = verifyScopeProof(tokenHash, at(body, "proof"), {
        now: now(),
        nonces,
        peerScopes: caller.scopes,
        method,
      });
      if (!check.ok) return fail(check.error);
      if (check.proof.sourceHostId !== sender)
        return envelopeError("unauthorized", "The peer scope proof was made by another computer.");
      const needed = scopeOf(method);
      if (!check.scopes.includes(needed))
        return envelopeError("forbidden", `That device may not ${method} (needs the ${needed} scope).`);
      const dispatch = needs.dispatch?.() ?? null;
      if (dispatch === null) return envelopeError("failed", "This host is still starting.");
      const paramsRaw = at(body, "params");
      const params = isObject(paramsRaw) ? paramsRaw : {};
      const proxyOrigin = proxyOriginFor(check.proof.sourceHostId, check.proof.clientDeviceId, check.proof.clientId);
      const explicitLive = text(at(body, "liveId"));
      const liveClient = explicitLive === null ? null : (needs.liveClientFor?.(explicitLive, sender, check.scopes) ?? null);
      // A terminal or language server opened one-off would bind to a phantom virtual client with no socket
      // behind it, wedging output nobody can read and a server nobody owns: they need a live subscription.
      if (
        liveClient === null &&
        (method === "terminal.open" || method === "terminal.attach" || method === "lsp.start")
      )
        return envelopeError("bad_request", `${method} requires an active live mesh subscription.`);
      const client: Client = liveClient ?? {
        // Stable per remote client: language servers started by one-off calls are owned by connection, so the
        // owner's next call must arrive on the same name. Presence tidy-up below keeps it from lingering as a viewer.
        connection: `proxy-client:${proxyOrigin}`,
        identity: { device: caller.device, scopes: check.scopes },
        subscriptions: new Set(),
        appends: false,
        lazyImages: false,
        isGone: () => false,
        proxyOrigin,
      };
      const result = yield* dispatch(client, method, params).pipe(
        Effect.match({
          onFailure: (error: RpcError): PeerAnswer => fail(error),
          onSuccess: (value): PeerAnswer => ({ status: 200, body: { ok: true, result: value ?? null } }),
        }),
      );
      if (liveClient === null) {
        try {
          needs.releaseClient?.(client.connection);
        } catch {
          // Presence tidy-up must never turn an answered call into a refusal.
        }
      }
      return result;
    }).pipe(
      Effect.catchDefect(() => Effect.succeed(envelopeError("failed", "Something went wrong in m4code."))),
    );
  };

  return { call, serve };
}
