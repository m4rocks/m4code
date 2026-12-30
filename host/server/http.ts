import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, renameSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse, STATUS_CODES } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

import { Effect, type Scope } from "effect";
import { WebSocketServer } from "ws";

import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { HostDescriptor } from "@/protocol/HostDescriptor";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { codeNumber, LINKING_AT_ONCE, PROTOCOL_VERSION, versionRefusal } from "../base/protocol.ts";
import { v7 } from "../base/uuid.ts";
import type { Attachments } from "../core/attachments.ts";
import type { EventBus } from "../core/events.ts";
import { type Address, isLoopback, showAddress } from "../core/options.ts";
import { DEV } from "../datadir.ts";
import type { Db } from "../store/db.ts";
import { allowsScope, hashToken, type Auth, type Identity } from "./auth.ts";
import type { Dispatch } from "./client.ts";
import { ClientSocket } from "./socket.ts";
import { isTailnetIp } from "./tailscale.ts";

const MAX_FRAME = 8 * 1024 * 1024;
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_JSON = 2 * 1024 * 1024;
/** Another desktop sends its skills and what it learned along. */
const MAX_PEER_JSON = 10 * 1024 * 1024;

const FILE_NAME = "x-file-name";
const COOKIE = "m4code_token";

/** Where the desktop window's pages come from. */
export const WINDOW_ORIGIN = "m4code-window://app";
/** The window's origin, plus the Vite dev server's in dev builds, which may use the cookie from elsewhere. */
export const windowOrigins = (dev: boolean): ReadonlySet<string> =>
  new Set(dev ? [WINDOW_ORIGIN, "http://localhost:1420", "http://127.0.0.1:1420"] : [WINDOW_ORIGIN]);
const WINDOW_ORIGINS: ReadonlySet<string> = windowOrigins(DEV);

/** A refusal, in words. */
class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What a linked host may ask over plain HTTP. */
export type PeerPath =
  | "/sync" | "/sync/v2" | "/session-sync" | "/session-sync/v2" | "/peer-code" | "/peer-invite" | "/peer-unlink" | "/peer-bridge" | "/peer-update" | "/peer-update/v2" | "/peer-proxy" | "/peer-live";

/** The socket a `/peer-live` connection is handed to its owner as: the minimum `ws` gives below. */
export interface PeerLiveSocket {
  readonly send: (data: string, onFlushed?: () => void) => void;
  readonly close: () => void;
  readonly on: (event: "message" | "close" | "pong", listener: (data?: unknown) => void) => void;
  readonly ping?: () => void;
  readonly onPong?: (callback: () => void) => void;
  readonly terminate?: () => void;
  readonly bufferedAmount?: () => number;
}

export interface PeerAnswer {
  readonly status: number;
  /** Null sends no body. */
  readonly body: unknown;
}

export interface Paired {
  /** The device the caller got, or null for a computer that joined as controlled only: it gets no token. */
  readonly deviceId: string | null;
  /** The device the caller was here before. */
  readonly replaced: string | null;
  /** The caller is a desktop that wants this one to link back. */
  readonly peer: unknown;
  /** The caller is a computer, and says which (`{ environmentId, hostName }`), whether or not it wants a link back. */
  readonly host: unknown;
  /** What the code gives a computer. */
  readonly access: NetworkAccess;
  /** The user opened the code, rather than a linked computer. */
  readonly manual: boolean;
}

export interface ServerNeeds {
  readonly db: Db;
  readonly auth: Auth;
  readonly events: EventBus;
  readonly attachments: Attachments;
  readonly dispatch: Dispatch;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  readonly descriptor: () => HostDescriptor;
  readonly connected: (connection: string, deviceId: string) => void;
  readonly disconnected: (connection: string) => Effect.Effect<void>;
  readonly revocations: () => number;
  /** Answers why the pairing cannot stand, or null. */
  readonly paired: (pairing: Paired) => Effect.Effect<string | null>;
  /** The stamp of a computer's entry in the member list, which it is told when it pairs. */
  readonly stampOf: (hostId: string) => number | null;
  /** Answers a linked host. The caller may orchestrate; what else it may do is up to the answer. */
  readonly peer: (path: PeerPath, caller: Identity, body: unknown) => Effect.Effect<PeerAnswer>;
  /**
   * Answers `POST /peer-proxy` for a linked host (the live RPC proxy). Optional so a server without linked peers
   * answers it 404. `tokenHash` is `sha256` of the bearer token shown: the stored `token_hash` of the caller's
   * device row, and the HMAC key its scope proof was signed with.
   */
  readonly peerProxy?: (caller: Identity, tokenHash: string, body: unknown) => Effect.Effect<PeerAnswer>;
  /** Takes over a bearer-authenticated `GET /peer-live` socket for a linked host. Optional like `peerProxy`. */
  readonly peerLive?: (socket: PeerLiveSocket, caller: Identity, tokenHash: string, stillPaired: () => boolean) => void;
  /** The image file at a client's path, resolved and allowed. */
  readonly image: (path: string) => Effect.Effect<string, { readonly message: string }>;
  /** Ends the host for the installer once nothing runs in it. Null for a host that lives in a window. */
  readonly endForUpdate: Effect.Effect<void, Failure> | null;
  readonly remoteAccess: () => boolean;
}

const PEER_PATHS: ReadonlySet<string> = new Set<PeerPath>([
  "/sync", "/sync/v2", "/session-sync", "/session-sync/v2", "/peer-code", "/peer-invite", "/peer-unlink", "/peer-bridge", "/peer-update", "/peer-update/v2", "/peer-proxy",
]);
/** The paths a caller may lose its access by calling, and must still hear the answer of. They withhold the rest themselves. */
const MAY_END_ACCESS: ReadonlySet<string> = new Set<PeerPath>(["/sync", "/sync/v2", "/peer-unlink"]);
const VERSIONED: ReadonlySet<string> = new Set(["/sync", "/sync/v2", "/session-sync", "/session-sync/v2"]);

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

export function cookieIn(header: string | undefined, name: string): string | null {
  for (const pair of (header ?? "").split(";")) {
    const split = pair.indexOf("=");
    if (split > 0 && pair.slice(0, split).trim() === name) return pair.slice(split + 1).trim();
  }
  return null;
}

/**
 * The caller, from `?token=`, a bearer header or the cookie, with the token it showed. The cookie counts only from the
 * host's own origin or a window's, since a browser sends it along for any page; a token somebody passes on purpose is good
 * from anywhere, so hosted web clients reach a desktop over the tailnet.
 */
export function identify(
  auth: Auth,
  request: Pick<IncomingMessage, "headers">,
  query: string | null,
  allowedOrigins: ReadonlySet<string> = WINDOW_ORIGINS,
): { readonly identity: Identity; readonly token: string } {
  const { authorization, origin, host, cookie } = request.headers;
  let token = query ?? (authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null);
  if (token === null) {
    if (origin !== undefined && origin.split("://")[1] !== (host ?? "") && !allowedOrigins.has(origin)) {
      throw new Refused(403, "That origin may not connect to this host.");
    }
    token = cookieIn(cookie, COOKIE);
    if (token === null) throw new Refused(401, "Pair this device first.");
  }
  const identity = auth.check(token);
  if (identity === null) throw new Refused(401, "This device is not paired, or its pairing was revoked.");
  return { identity, token };
}

/** Only this machine and the tailnet may be listened to without being asked: a port opened by accident is the one mistake
 * this app cannot take back. */
export const isSafeBind = (ip: string): boolean => isLoopback(ip) || isTailnetIp(ip) || /^fd7a:/i.test(ip);

const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "tailscale-user-login"];

const DROP_WITHIN_MS = 10_000;

/** Reads the rest of a request without keeping it, until it ends, breaks or takes too long. */
const dropped = (request: IncomingMessage): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(limit);
      resolve();
    };
    const limit = setTimeout(done, DROP_WITHIN_MS);
    request.once("end", done).once("close", done).resume();
  });

class HostServer {
  readonly #needs: ServerNeeds;
  /** Refuse what a proxy passes on: `tailscale serve` may still point at this port from before remote access went off. */
  readonly #localOnly: boolean;
  readonly #sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    // Compress frames >= 1 KiB (hellos, thread snapshots, large diffs) without keeping per-socket zlib contexts in RAM.
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 3 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });
  readonly server: Server;

  constructor(needs: ServerNeeds, localOnly: boolean) {
    this.#needs = needs;
    this.#localOnly = localOnly;
    this.server = createServer((request, response) => void this.#answer(request, response));
    this.server.on("upgrade", (request, socket, head) => {
      socket.on("error", () => undefined);
      try {
        const liveUrl = new URL(request.url ?? "/", "http://host");
        if (liveUrl.pathname === "/peer-live") {
          if (liveUrl.searchParams.get("protocol") !== String(PROTOCOL_VERSION)) throw new Refused(426, "Update m4code");
          const { identity, token } = this.#admitLive(request);
          if (!allowsScope(identity, "orchestrate")) throw new Refused(403, "This device lacks orchestrate permission.");
          const peerLive = this.#needs.peerLive;
          if (peerLive === undefined) throw new Refused(404, "Not found");
          this.#sockets.handleUpgrade(request, socket, head, (opened) => {
            const stillPaired = () => this.#needs.auth.check(token) !== null;
            peerLive(
              {
                send: (data, onFlushed) => opened.send(data, () => onFlushed?.()),
                close: () => opened.close(),
                on: (event, listener) => {
                  opened.on(event, listener as (data?: Buffer) => void);
                },
                ping: () => opened.ping(),
                onPong: (callback) => {
                  opened.on("pong", () => callback());
                },
                terminate: () => opened.terminate(),
                bufferedAmount: () => opened.bufferedAmount,
              },
              identity,
              hashToken(token),
              stillPaired,
            );
          });
          return;
        }
        const { identity, token } = this.#admit(request);
        this.#sockets.handleUpgrade(request, socket, head, (opened) => {
          const { events, dispatch, fork, auth, revocations, disconnected, connected } = needs;
          const stillPaired = () => auth.check(token) !== null;
          const client = new ClientSocket(opened, identity, { events, dispatch, codeNumber, fork, stillPaired, revocations, closed: disconnected });
          if (identity.device !== null) connected(client.connection, identity.device);
        });
      } catch (error) {
        if (!(error instanceof Refused)) needs.fork(Effect.logError("a websocket upgrade broke", { path: request.url?.split("?")[0] }, error));
        const { status, message } = error instanceof Refused ? error : new Refused(500, "Something went wrong in m4code.");
        const phrase = STATUS_CODES[status] ?? "Error";
        socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
      }
    });
  }

  #admit(request: IncomingMessage): { readonly identity: Identity; readonly token: string } {
    this.#refuseForwarded(request);
    const url = new URL(request.url ?? "/", "http://host");
    if (url.pathname !== "/ws") throw new Refused(404, "Not found");
    if (url.searchParams.get("protocol") !== String(PROTOCOL_VERSION)) throw new Refused(426, "Update m4code");
    return identify(this.#needs.auth, request, url.searchParams.get("token"));
  }

  /**
   * The caller of `/peer-live`, from the bearer header only: never a query token (URLs leak), never the cookie
   * (this route belongs to a linked host, not a browser). A token this host left its network with still says so.
   */
  #admitLive(request: IncomingMessage): { readonly identity: Identity; readonly token: string } {
    this.#refuseForwarded(request);
    const authorization = request.headers.authorization;
    if (authorization?.startsWith("Bearer ") !== true) throw new Refused(401, "Pair this device first.");
    const token = authorization.slice("Bearer ".length);
    if (this.#needs.auth.leftWith(token)) throw new Refused(410, "This computer left the network.");
    const identity = this.#needs.auth.check(token);
    if (identity === null) throw new Refused(401, "This device is not paired, or its pairing was revoked.");
    return { identity, token };
  }

  #refuseForwarded(request: IncomingMessage): void {
    if (this.#localOnly && FORWARDED.some((header) => request.headers[header] !== undefined)) throw new Refused(403, "");
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.on("error", () => undefined);
    // Hosted web clients and other desktops call from their own origin, with their token.
    const { origin } = request.headers;
    if (origin !== undefined) response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    // Chromium asks this before a public page may call an address on the tailnet.
    if (request.headers["access-control-request-private-network"] === "true") {
      response.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    try {
      this.#refuseForwarded(request);
      if (request.method === "OPTIONS") {
        response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
        response.setHeader("Access-Control-Allow-Headers", `authorization,content-type,${FILE_NAME}`);
        response.writeHead(200).end();
        return;
      }
      response.setHeader("Access-Control-Expose-Headers", FILE_NAME);
      await this.#route(request, response);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!(error instanceof Refused)) this.#needs.fork(Effect.logError("a request broke", { path: request.url?.split("?")[0] }, error));
      const refused = error instanceof Refused ? error : new Refused(500, "Something went wrong in m4code.");
      const path = (request.url ?? "").split("?")[0] ?? "";
      // A refusal can come before the body is read (auth or size). A client that is still sending would only see its
      // connection break, so what it sends is dropped first, for as long as that is reasonable.
      if (!request.complete && !request.destroyed) await dropped(request);
      if (!request.complete) response.setHeader("Connection", "close");
      // Linked hosts and pairing clients read the reason from `error`.
      if (PEER_PATHS.has(path) || path === "/pair") await json(request, response, refused.status, { error: refused.message });
      else plain(response, refused.status, refused.message);
    }
  }

  async #route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://host");
    const { pathname: path, searchParams } = url;
    const gets = path === "/.well-known/m4code/host" || path === "/.well-known/m4code/auth" || path === "/ws" || path === "/peer-live" || path === "/files/image" || /^\/attachments\/[^/]+$/.test(path);
    const posts = path === "/desktop-update" || path === "/attachments" || path === "/pair" || PEER_PATHS.has(path);
    if (!gets && !posts) throw new Refused(404, "");
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (method !== (gets ? "GET" : "POST")) {
      response.setHeader("Allow", gets ? "GET,HEAD" : "POST");
      throw new Refused(405, "");
    }
    const token = searchParams.get("token");
    switch (path) {
      case "/.well-known/m4code/host":
        return await json(request, response, 200, this.#needs.descriptor());
      case "/.well-known/m4code/auth":
        // A client asking whether its token still stands, where a refused socket upgrade says nothing: 204 for any
        // paired identity, whatever its scopes, and the 401 identify refuses with for a missing, bad or revoked token.
        // No scope is checked and no query token is read: a bearer header counts from any origin, the cookie only from
        // this host's own, exactly as the other protected reads.
        identify(this.#needs.auth, request, null);
        response.writeHead(204).end();
        return;
      case "/peer-live":
        if (searchParams.get("protocol") !== String(PROTOCOL_VERSION)) throw new Refused(426, "Update m4code");
        this.#admitLive(request);
        throw new Refused(400, "This address takes WebSocket connections only.");
      case "/ws":
        this.#admit(request);
        throw new Refused(400, "This address takes WebSocket connections only.");
      case "/files/image": {
        // Required query field: a missing path is refused before auth, as the Rust query extractor does.
        if (searchParams.getAll("path").length !== 1) throw new Refused(400, "Failed to deserialize query string: missing field `path`");
        this.#allow(request, token, "read");
        return this.#sendImage(response, searchParams.get("path") ?? "");
      }
      case "/desktop-update":
        return this.#endForUpdate(request, response);
      case "/attachments":
        this.#allow(request, null, "write");
        return this.#upload(request, response);
      case "/pair":
        return this.#pair(request, response);
    }
    if (gets) {
      this.#allow(request, token, "read");
      let id: string;
      try {
        id = decodeURIComponent(path.slice("/attachments/".length));
      } catch {
        throw new Refused(400, "Invalid attachment id.");
      }
      return this.#download(response, id);
    }
    const shown = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice("Bearer ".length) : null;
    if (shown !== null && this.#needs.auth.leftWith(shown)) throw new Refused(410, "This computer left the network.");
    const caller = this.#allow(request, null, "orchestrate", "This device lacks orchestrate permission.");
    const body = await readJson(request, MAX_PEER_JSON);
    // The body and the answer can each take minutes: a caller revoked meanwhile gets nothing.
    this.#allow(request, null, "orchestrate");
    if (path === "/peer-proxy") {
      // Bearer only, like `/peer-live`: the token shown is also the HMAC key's source, and no other credential
      // (query, cookie) names it. The proxy itself re-checks trust, scopes and the method before anything runs.
      if (shown === null) throw new Refused(401, "Pair this device first.");
      const peerProxy = this.#needs.peerProxy;
      if (peerProxy === undefined) throw new Refused(404, "Not found");
      const proxied = await Effect.runPromise(peerProxy(caller, hashToken(shown), body));
      this.#allow(request, null, "orchestrate");
      if (proxied.body === null) response.writeHead(proxied.status).end();
      else await json(request, response, proxied.status, proxied.body);
      return;
    }
    const outdated = VERSIONED.has(path) ? versionRefusal(body) : null;
    if (outdated !== null) throw new Refused(400, outdated.message);
    const answer = await Effect.runPromise(this.#needs.peer(path as PeerPath, caller, body));
    if (!MAY_END_ACCESS.has(path)) this.#allow(request, null, "orchestrate");
    if (answer.body === null) response.writeHead(answer.status).end();
    else await json(request, response, answer.status, answer.body);
  }

  #allow(request: IncomingMessage, token: string | null, scope: string, otherwise = "This device may not do that."): Identity {
    const { identity } = identify(this.#needs.auth, request, token);
    if (!allowsScope(identity, scope)) throw new Refused(403, otherwise);
    return identity;
  }

  /** A paired device, a cookie or a browser must never be able to shut the host down. */
  async #endForUpdate(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { origin, cookie } = request.headers;
    const local = isLoopback((request.socket.remoteAddress ?? "").replace(/^::ffff:/, ""));
    let identity: Identity | null = null;
    try {
      identity = identify(this.#needs.auth, request, null).identity;
    } catch {
      // No token, a wrong one or a refused origin: all are forbidden here, never distinguished.
    }
    if (!local || origin !== undefined || cookie !== undefined || identity === null || identity.device !== null) {
      throw new Refused(403, "");
    }
    if (this.#needs.endForUpdate === null) throw new Refused(404, "");
    const why = await Effect.runPromise(Effect.match(this.#needs.endForUpdate, { onFailure: (error) => error.message, onSuccess: () => null }));
    if (why !== null) throw new Refused(409, why);
    response.writeHead(204).end();
  }

  /** Written beside the others as it comes in, and hashed on the way, so its size costs no memory. A host that stops
   * halfway never leaves half a file under its hash. */
  async #upload(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (Number(request.headers["content-length"] ?? 0) > MAX_UPLOAD) throw new Refused(413, "Attachments are limited to 50 MB.");
    const { db, attachments } = this.#needs;
    const id = v7();
    const partial = join(attachments.folder, `${id}.partial`);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      const measured = new Transform({
        transform: (chunk: Buffer, _encoding, done) => {
          bytes += chunk.length;
          if (bytes > MAX_UPLOAD) return done(new Refused(413, "Attachments are limited to 50 MB."));
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(request, measured, createWriteStream(partial, { flags: "wx" }));
      const sha = hash.digest("hex");
      const name = formDecode(headerText(request, FILE_NAME) ?? "file");
      const mime = headerText(request, "content-type") ?? "application/octet-stream";
      // The file and its row go in together, with nothing in between: the sweep deletes a file it finds no row for.
      if (!existsSync(attachments.path(sha))) renameSync(partial, attachments.path(sha));
      db.addAttachment(id, sha, name, mime, bytes);
      await rm(partial, { force: true }).catch(() => undefined);
      await json(request, response, 200, { id, name, mime, bytes });
    } catch (error) {
      if (error instanceof Refused) throw error;
      throw new Refused(500, `Could not store the file: ${messageOf(error)}`);
    } finally {
      await rm(partial, { force: true }).catch(() => undefined);
    }
  }

  async #download(response: ServerResponse, id: string): Promise<void> {
    const found = this.#needs.db.attachment(id);
    if (found === null) throw new Refused(404, "No such attachment.");
    const headers = {
      "Content-Type": found.mime,
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
      // The name goes back the way it came in, so a queued message can be put back in the composer whole.
      [FILE_NAME]: new URLSearchParams({ n: found.name }).toString().slice(2),
      // An attachment's id never names other bytes, so the client that fetched it once keeps it.
      "Cache-Control": "private, max-age=31536000, immutable",
    };
    await sendFile(response, this.#needs.attachments.path(found.sha), headers, new Refused(410, "That attachment expired."));
  }

  async #sendImage(response: ServerResponse, asked: string): Promise<void> {
    const found = await Effect.runPromise(
      Effect.match(this.#needs.image(asked), { onFailure: (error) => new Refused(403, error.message), onSuccess: (path) => path }),
    );
    if (typeof found !== "string") throw found;
    const type = IMAGE_TYPES[extname(found).toLowerCase()];
    if (type === undefined) throw new Refused(415, "Not a supported image file.");
    await sendFile(response, found, { "Content-Type": type, "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff" }, new Refused(404, "Image not found."));
  }

  /**
   * Trade a pairing code for a token. Nobody is asked who they are: the code says so. A desktop that sends a way back is
   * linked back to, so pairing two of them works both ways. A client pairing again gives up the device its old token
   * named, so it is listed once.
   */
  async #pair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const [code, name] = [text(at(body, "code")), text(at(body, "name"))];
    if (code === null || name === null) throw new Refused(422, "Pairing needs a `code` and a `name`.");
    const { auth, db } = this.#needs;
    const peer = at(body, "peer") ?? null;
    const replaces = text(at(body, "replaces")) ?? cookieIn(request.headers.cookie, COOKIE);
    const replaced = replaces === null ? null : (auth.check(replaces)?.device ?? null);
    const device = auth.redeem(code, name, replaces, { peer: isObject(peer), revokeReplaced: false });
    if (!("token" in device)) throw new Refused(403, device.message);
    // A defect in answering the pairing is a refusal all the same, so the device just minted is revoked below
    // rather than orphaned with a token nobody was ever given.
    const refusal = await Effect.runPromise(
      this.#needs.paired({
        deviceId: device.deviceId,
        replaced,
        peer,
        host: at(body, "host") ?? null,
        access: device.access,
        manual: device.manual,
      }).pipe(Effect.catchDefect(() => Effect.succeed("Something went wrong in m4code."))),
    );
    if (refusal !== null) {
      if (device.deviceId !== null) db.revokeDevice(device.deviceId);
      throw new Refused(refusal === LINKING_AT_ONCE ? 409 : 403, refusal);
    }
    // The old device goes only once the pairing stood.
    if (replaced !== null) db.revokeDevice(replaced);
    const { hostName, environmentId, address } = this.#needs.descriptor();
    if (device.token !== "") {
      response.setHeader("Set-Cookie", `${COOKIE}=${device.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
    }
    const caller = text(at(body, "host", "environmentId"));
    const stamp = caller === null ? null : this.#needs.stampOf(caller);
    await json(request, response, 200, { token: device.token, hostName, environmentId, address, access: device.access, ...(stamp === null ? {} : { stamp }) });
  }

  close(): void {
    for (const socket of this.#sockets.clients) socket.terminate();
    this.server.closeAllConnections();
    this.server.close();
  }
}

function plain(response: ServerResponse, status: number, words: string): void {
  if (words !== "") response.setHeader("Content-Type", "text/plain; charset=utf-8");
  response.writeHead(status).end(words);
}

const COMPRESS_MIN_BYTES = 1024;
const gzipAsync = promisify(gzip);

async function json(request: IncomingMessage, response: ServerResponse, status: number, body: unknown): Promise<void> {
  const payload = JSON.stringify(body);
  response.setHeader("Content-Type", "application/json");
  if (payload.length >= COMPRESS_MIN_BYTES && /\bgzip\b/i.test(request.headers["accept-encoding"] ?? "")) {
    const compressed = await gzipAsync(payload, { level: 3 });
    response.setHeader("Content-Encoding", "gzip");
    response.setHeader("Content-Length", compressed.length);
    response.writeHead(status).end(compressed);
    return;
  }
  response.writeHead(status).end(payload);
}

const headerText = (request: IncomingMessage, name: string): string | null => {
  const value = request.headers[name];
  return typeof value === "string" ? value : null;
};

const formDecode = (words: string): string => new URLSearchParams(`n=${words}`).get("n") ?? words;

async function readJson(request: IncomingMessage, limit = MAX_JSON): Promise<unknown> {
  if (!/^application\/(?:[^;]*\+)?json\b/i.test(request.headers["content-type"] ?? "")) throw new Refused(415, "Send this as application/json.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) throw new Refused(413, "That request is too large.");
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (isObject(body)) return body;
  } catch {
    // Said below.
  }
  throw new Refused(400, "That request is not a JSON object.");
}

async function sendFile(response: ServerResponse, path: string, headers: Record<string, string>, missing: Refused): Promise<void> {
  const file = await stat(path).catch(() => null);
  if (file === null || !file.isFile()) throw missing;
  if (file.size > MAX_UPLOAD) throw new Refused(413, "Image is too large.");
  const stream = createReadStream(path);
  await new Promise<void>((resolve, reject) => {
    stream.once("open", () => resolve());
    stream.once("error", () => reject(missing));
  });
  response.writeHead(200, { ...headers, "Content-Length": file.size });
  // A client that goes away while it reads is no error.
  await pipeline(stream, response).catch(() => response.destroy());
}

/** Listen on `address` until the scope closes. Answers the address it got. */
export const serve = (needs: ServerNeeds, address: Address, allowAnyBind: boolean): Effect.Effect<Address, Failure, Scope.Scope> =>
  Effect.gen(function* () {
    if (!allowAnyBind && !isSafeBind(address.ip)) {
      return yield* failure(
        `Refusing to listen on ${showAddress(address)}: only loopback and Tailscale (100.64.0.0/10) addresses are allowed without --allow-bind.`,
      );
    }
    const localOnly = isLoopback(address.ip) && !needs.remoteAccess();
    const opened = yield* Effect.acquireRelease(
      Effect.callback<HostServer, Failure>((resume) => {
        const host = new HostServer(needs, localOnly);
        host.server.once("error", (error) => resume(Effect.fail(failure(`Could not listen on ${showAddress(address)}: ${error.message}`, error))));
        host.server.listen({ host: address.ip, port: address.port, exclusive: true }, () => resume(Effect.succeed(host)));
      }),
      (host) => Effect.sync(() => host.close()),
    );
    const bound = opened.server.address() as AddressInfo;
    return { ip: bound.address, port: bound.port };
  });
