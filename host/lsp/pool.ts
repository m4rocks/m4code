/**
 * Shared, lazy, host-owned language servers for agent MCP queries (`lsp_*`).
 *
 * Runs independently of open Monaco tabs, reuses `SERVERS` and `frameMessage`, answers server-initiated LSP requests
 * (`workspace/configuration`, `workspace/workspaceFolders`, etc.), syncs disk edits cleanly under a lock, waits for
 * fresh diagnostics after edits, bounds cold-start waits and outputs, and reaps idle servers so language servers do
 * not linger in RAM.
 */
import { readdirSync, statSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { Clock, Deferred, Effect, Exit, Scope, Semaphore } from "effect";

import { type Failure, failure, messageOf, type RpcError } from "../base/errors.ts";
import { at, count, isObject, text } from "../base/json.ts";
import { type Access, canonical, guarded } from "../files/access.ts";
import { detect as detectGit, mainCheckout } from "../git/info.ts";
import { childEnv, startScoped } from "../platform/command.ts";
import { findExecutable, loginPathEnv } from "../platform/find.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import {
  formatDefinitions,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatReferences,
  formatWorkspaceSymbols,
  oneBasedPos,
  relDisplay,
  truncateOutput,
} from "./format.ts";
import { decodeFileUris, directoryUri, frameMessage, pathToUri, readMessages, uriToFilePath, writeBuffer } from "./framing.ts";
import { type LspEnvironment, SERVERS, type Spec, specCommand, specForLanguage, specForPath } from "./specs.ts";

/** Default idle lifetime before a host-owned LSP server is shut down. */
export const IDLE_TTL_MS = 600_000;
const INIT_TIMEOUT_MS = 8_000;
const QUERY_TIMEOUT_MS = 6_000;
const DIAG_WAIT_MS = 1_500;
const PULL_DIAG_TIMEOUT_MS = 3_000;
/** Files larger than this are rejected rather than synced to a language server. */
const MAX_SYNC_BYTES = 5 * 1024 * 1024;

/** Subset of a stored project needed to verify workspace trust for `lsp_*` tools. */
export interface LspProject {
  readonly id: string;
  readonly path: string;
  readonly trusted: boolean;
}

/** Subset of a stored thread needed to locate the calling agent's workspace. */
export interface LspThread {
  readonly cwd: string;
  readonly projectId: string | null;
}

/** Host dependencies required by the shared LSP pool and its `lsp_*` MCP tool dispatcher. */
export interface LspPoolHost extends LspEnvironment {
  readonly access: Access;
  readonly projects: () => readonly LspProject[];
  readonly thread: (id: string) => LspThread | null;
  /** Optional override for resolving a spec's server command (defaults to `specCommand`). */
  readonly resolveCommand?: (spec: Spec) => Effect.Effect<readonly [program: string, args: readonly string[]], RpcError>;
  /** Optional override for login-shell PATH injection (defaults to `loginPathEnv`). */
  readonly loginPath?: Effect.Effect<{ readonly PATH?: string }>;
}

interface FileStamp {
  version: number;
  mtimeNs: bigint;
  len: bigint;
}

interface DiagEntry {
  readonly generation: number;
  readonly items: readonly unknown[];
}

export interface SyncResult {
  readonly uri: string;
  readonly changed: boolean;
  readonly beforeGen: number;
}

export interface PoolClient {
  readonly name: string;
  readonly pid: number | undefined;
  readonly isAlive: () => boolean;
  readonly lastUsed: () => number;
  readonly touch: Effect.Effect<void>;
  readonly notify: (method: string, params: unknown) => Effect.Effect<void, Failure>;
  readonly request: (method: string, params: unknown, timeoutMs: number) => Effect.Effect<unknown, Failure>;
  readonly syncFile: (filePath: string, languageId: string) => Effect.Effect<SyncResult, Failure>;
  readonly waitFreshDiagnostics: (uri: string, sinceGen: number) => Effect.Effect<readonly unknown[] | null>;
}

export interface LspPool {
  readonly get: (root: string, spec: Spec) => Effect.Effect<PoolClient, Failure>;
  /** Drop language servers idle longer than `maxIdleMs`, closing their child scopes and killing their process trees. */
  readonly reapIdle: (maxIdleMs: number) => Effect.Effect<number>;
  /** Entry point for `lsp_*` MCP tools called by an agent in session `asking`. */
  readonly tool: (asking: string, toolName: string, args: unknown) => Effect.Effect<string, Failure>;
  /** PIDs of currently pooled servers, for inspection and tests. */
  readonly pids: () => readonly number[];
}

function serverRequestReply(method: string, params: unknown, workspaceFolders: readonly object[]): unknown {
  if (method === "workspace/configuration") {
    const items = at(params, "items");
    const len = Array.isArray(items) ? items.length : 0;
    return Array.from({ length: len }, () => null);
  }
  if (method === "workspace/workspaceFolders") return [...workspaceFolders];
  return null;
}

function fileUri(filePath: string): Effect.Effect<string, Failure> {
  const real = canonical(filePath) ?? filePath;
  const uri = pathToUri(real);
  return uri === null ? Effect.fail(failure(`Could not form a file URI for ${filePath}`)) : Effect.succeed(uri);
}

const uriKeyCache = new Map<string, string>();
const URI_KEY_CACHE_MAX = 4_096;

/** A URI's map key: its decoded, resolved path. Resolving is a filesystem call, so a successful answer is kept
 * (bounded); a fallback for a missing file is not cached, so it is resolved again once the file exists. */
export function normalizeUriKey(uri: string): string {
  const hit = uriKeyCache.get(uri);
  if (hit !== undefined) return hit;
  const filePath = uriToFilePath(uri);
  if (filePath === null) {
    const key = process.platform === "win32" ? uri.toLowerCase() : uri;
    if (uriKeyCache.size >= URI_KEY_CACHE_MAX) uriKeyCache.clear();
    uriKeyCache.set(uri, key);
    return key;
  }
  const real = canonical(filePath);
  const key = process.platform === "win32" ? (real ?? filePath).toLowerCase() : (real ?? filePath);
  if (real !== null) {
    if (uriKeyCache.size >= URI_KEY_CACHE_MAX) uriKeyCache.clear();
    uriKeyCache.set(uri, key);
  }
  return key;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Starts one pooled language server client in the current `Scope`; closing the scope kills its process tree. */
export const startPoolClient = (
  name: string,
  root: string,
  program: string,
  args: readonly string[],
  initTimeoutMs: number = INIT_TIMEOUT_MS,
  loginPath: Effect.Effect<{ readonly PATH?: string }> = loginPathEnv,
): Effect.Effect<PoolClient, Failure, Scope.Scope> =>
  Effect.gen(function* () {
    const pathEnv = yield* loginPath;
    const child = yield* startScoped(program, args, {
      cwd: root,
      env: childEnv(pathEnv),
      stdio: ["pipe", "pipe", "ignore"],
    }).pipe(Effect.mapError((error) => failure(`Could not start the ${name} language server: ${error.message}`, error)));

    const { stdin, stdout } = child;
    if (stdin === null || stdout === null) {
      return yield* failure(`The ${name} language server has no stdio pipes.`);
    }
    stdin.on("error", () => undefined);

    const rootUri = directoryUri(root);
    if (rootUri === null) return yield* failure(`Could not form a file URI for ${root}`);
    const rootName = basename(root);
    const workspaceFolders = [{ uri: rootUri, name: rootName }];

    const writeLock = yield* Semaphore.make(1);
    const openedLock = yield* Semaphore.make(1);
    const pending = new Map<number, Deferred.Deferred<unknown, Failure>>();
    const diagnostics = new Map<string, DiagEntry>();
    const diagWaiters = new Set<Deferred.Deferred<void>>();
    const opened = new Map<string, FileStamp>();
    let nextId = 1;
    let diagGen = 0;
    let alive = true;
    let lastUsedMs = yield* Clock.currentTimeMillis;

    const writeFrame = (body: unknown): Effect.Effect<void, Failure> =>
      writeLock
        .withPermit(writeBuffer(stdin, frameMessage(body)))
        .pipe(Effect.mapError((error) => failure(`The ${name} language server stopped listening: ${error.message}`, error)));

    const notifyDiagWaiters = () => {
      for (const waiter of diagWaiters) Effect.runFork(Deferred.succeed(waiter, undefined));
      diagWaiters.clear();
    };

    const failPending = (reason: string) => {
      const entries = [...pending.values()];
      pending.clear();
      for (const deferred of entries) Effect.runFork(Deferred.fail(deferred, failure(reason)));
    };

    const detach = readMessages(
      stdout,
      (msg) => {
        decodeFileUris(msg);
        if (!isObject(msg)) return;
        const method = text(msg["method"]);
        const hasId = Object.hasOwn(msg, "id") && msg["id"] !== undefined;
        const id = msg["id"];

        // Server-to-client request (has both `method` and `id`): answer it instead of treating as a response.
        if (method !== null && hasId) {
          const result = serverRequestReply(method, msg["params"], workspaceFolders);
          const reply = { jsonrpc: "2.0", id, result };
          Effect.runFork(writeFrame(reply).pipe(Effect.ignore));
          return;
        }

        // Response to a client request (`id` without `method`).
        if (method === null && hasId) {
          const respId = count(id);
          if (respId !== null) {
            const waiter = pending.get(respId);
            if (waiter !== undefined) {
              pending.delete(respId);
              Effect.runFork(Deferred.succeed(waiter, msg));
            }
          }
          return;
        }

        // Server notification (`method` without `id`).
        if (method === "textDocument/publishDiagnostics") {
          const uri = text(at(msg, "params", "uri"));
          if (uri !== null) {
            const rawItems = at(msg, "params", "diagnostics");
            const items = Array.isArray(rawItems) ? rawItems : [];
            diagGen += 1;
            diagnostics.set(normalizeUriKey(uri), { generation: diagGen, items });
            notifyDiagWaiters();
          }
        }
      },
      () => {
        alive = false;
        failPending("exited");
        notifyDiagWaiters();
      },
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        detach();
        alive = false;
        failPending("exited");
        notifyDiagWaiters();
      }),
    );

    const touch: Effect.Effect<void> = Clock.currentTimeMillis.pipe(Effect.tap((now) => Effect.sync(() => void (lastUsedMs = now))), Effect.asVoid);

    const notify = (method: string, params: unknown): Effect.Effect<void, Failure> =>
      touch.pipe(Effect.andThen(writeFrame({ jsonrpc: "2.0", method, params })));

    const request = (method: string, params: unknown, timeoutMs: number): Effect.Effect<unknown, Failure> =>
      Effect.gen(function* () {
        yield* touch;
        const id = nextId++;
        const waiter = yield* Deferred.make<unknown, Failure>();
        pending.set(id, waiter);
        yield* writeFrame({ jsonrpc: "2.0", id, method, params }).pipe(
          Effect.onError(() => Effect.sync(() => void pending.delete(id))),
        );
        const settled = yield* Deferred.await(waiter).pipe(
          Effect.mapError(() => failure(`The ${name} language server exited while answering ${method}.`)),
          Effect.timeoutOption(timeoutMs),
          Effect.onInterrupt(() => Effect.sync(() => void pending.delete(id))),
        );
        if (settled._tag === "None") {
          pending.delete(id);
          return yield* failure(`The ${name} language server is still indexing or timed out on ${method}; fall back to file search.`);
        }
        const msg = settled.value;
        const rpcErr = at(msg, "error");
        if (rpcErr !== undefined) {
          const errText = text(at(rpcErr, "message")) ?? "LSP error";
          return yield* failure(`${name} returned an error: ${errText}`);
        }
        return at(msg, "result") ?? null;
      });

    const syncFile = (filePath: string, languageId: string): Effect.Effect<SyncResult, Failure> =>
      openedLock.withPermit(
        Effect.gen(function* () {
          const meta = yield* Effect.try({
            try: () => statSync(filePath, { bigint: true }),
            catch: (error) => failure(`Could not read ${filePath}: ${messageOf(error)}`, error),
          });
          const uri = yield* fileUri(filePath);
          const key = normalizeUriKey(uri);
          const stamp = (openedAt: FileStamp) => openedAt.mtimeNs === meta.mtimeNs && openedAt.len === meta.size;
          const existing = opened.get(key);
          const tooLarge = (size: number) =>
            failure(`${filePath} is too large for the language server (${size} bytes, limit ${MAX_SYNC_BYTES}).`);
          const closeOpen = (): Effect.Effect<void, Failure> =>
            existing === undefined
              ? Effect.void
              : notify("textDocument/didClose", { textDocument: { uri } }).pipe(
                  Effect.tap(() => Effect.sync(() => void opened.delete(key))),
                );
          if (Number(meta.size) > MAX_SYNC_BYTES) {
            yield* closeOpen();
            return yield* tooLarge(Number(meta.size));
          }
          if (existing !== undefined && stamp(existing)) {
            return { uri, changed: false, beforeGen: diagGen };
          }
          const bytes = yield* Effect.tryPromise({
            try: () => readFileAsync(filePath),
            catch: (error) => failure(`Could not read ${filePath}: ${messageOf(error)}`, error),
          });
          if (bytes.byteLength > MAX_SYNC_BYTES) {
            yield* closeOpen();
            return yield* tooLarge(bytes.byteLength);
          }
          const source = bytes.toString("utf8");
          const beforeGen = diagGen;
          if (existing !== undefined) {
            const nextVersion = existing.version + 1;
            yield* notify("textDocument/didChange", {
              textDocument: { uri, version: nextVersion },
              contentChanges: [{ text: source }],
            });
            existing.version = nextVersion;
            existing.mtimeNs = meta.mtimeNs;
            existing.len = meta.size;
          } else {
            yield* notify("textDocument/didOpen", {
              textDocument: { uri, languageId, version: 1, text: source },
            });
            opened.set(key, { version: 1, mtimeNs: meta.mtimeNs, len: meta.size });
          }
          return { uri, changed: true, beforeGen };
        }),
      );

    const waitFreshDiagnostics = (uri: string, sinceGen: number): Effect.Effect<readonly unknown[] | null> =>
      Effect.gen(function* () {
        const key = normalizeUriKey(uri);
        const deadline = (yield* Clock.currentTimeMillis) + DIAG_WAIT_MS;
        for (;;) {
          const current = diagnostics.get(key);
          if (current !== undefined && current.generation > sinceGen) return current.items;
          const now = yield* Clock.currentTimeMillis;
          const remaining = deadline - now;
          if (remaining <= 0) return null;
          const signal = yield* Deferred.make<void>();
          diagWaiters.add(signal);
          // Re-check after registering so a notification published concurrently is never missed.
          const after = diagnostics.get(key);
          if (after !== undefined && after.generation > sinceGen) {
            diagWaiters.delete(signal);
            return after.items;
          }
          yield* Deferred.await(signal).pipe(
            Effect.timeoutOption(remaining),
            Effect.ensuring(Effect.sync(() => void diagWaiters.delete(signal))),
          );
        }
      });

    const initParams = {
      processId: process.pid,
      rootUri,
      rootPath: root,
      workspaceFolders,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true, symbol: {} },
        window: { workDoneProgress: true },
        textDocument: {
          synchronization: { didSave: false, dynamicRegistration: false },
          hover: { contentFormat: ["plaintext", "markdown"] },
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: {},
        },
      },
    };
    yield* request("initialize", initParams, initTimeoutMs).pipe(
      Effect.mapError((error) =>
        failure(`The ${name} language server is still starting or unavailable (${error.message}); fall back to file search.`, error),
      ),
    );
    yield* notify("initialized", {});

    return {
      name,
      pid: child.pid,
      isAlive: () => alive,
      lastUsed: () => lastUsedMs,
      touch,
      notify,
      request,
      syncFile,
      waitFreshDiagnostics,
    };
  });

const specInstalled = (spec: Spec, find: (name: string) => Effect.Effect<string | null>): Effect.Effect<boolean> =>
  Effect.map(find(spec.program.kind === "typescript" ? "node" : spec.program.binary), (found) => found !== null);

export const detectedSpecs = (
  cwd: string,
  find: (name: string) => Effect.Effect<string | null> = findExecutable,
): Effect.Effect<Spec[]> =>
  Effect.gen(function* () {
    let entries: string[];
    try {
      entries = readdirSync(cwd);
    } catch {
      entries = [];
    }
    const subdirs = entries
      .slice(0, 30)
      .map((name) => join(cwd, name))
      .filter(isDirectory);

    const found: Spec[] = [];
    for (const spec of SERVERS) {
      if (!(yield* specInstalled(spec, find))) continue;
      const rootHit =
        spec.rootMarkers.some((marker) => isFile(join(cwd, marker))) ||
        subdirs.some((dir) => spec.rootMarkers.some((marker) => isFile(join(dir, marker))));
      if (rootHit) found.push(spec);
    }
    if (found.length === 0) {
      for (const name of entries.slice(0, 40)) {
        const hit = specForPath(join(cwd, name));
        if (hit !== null && (yield* specInstalled(hit[0], find)) && !found.some((s) => s.name === hit[0].name)) {
          found.push(hit[0]);
        }
      }
    }
    return found;
  });

/** Fast check used at session startup to hide `lsp_*` tools when no language server is available for `cwd`. */
export const hasAvailableServer = (
  cwd: string,
  find: (name: string) => Effect.Effect<string | null> = findExecutable,
): Effect.Effect<boolean> => Effect.map(detectedSpecs(cwd, find), (specs) => specs.length > 0);

/** Nearest ancestor directory inside `workspace` holding one of `spec.rootMarkers`, or `workspace` itself. */
export function serverRootFor(workspace: string, spec: Spec, file: string | null): string {
  if (file !== null) {
    let dir = dirname(file);
    for (;;) {
      if (!isSameOrUnder(dir, workspace)) break;
      if (spec.rootMarkers.some((marker) => isFile(join(dir, marker)))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  if (spec.rootMarkers.some((marker) => isFile(join(workspace, marker)))) return workspace;
  try {
    for (const name of readdirSync(workspace).slice(0, 30)) {
      const candidate = join(workspace, name);
      if (isDirectory(candidate) && spec.rootMarkers.some((marker) => isFile(join(candidate, marker)))) {
        return candidate;
      }
    }
  } catch {
    // Fall back to `workspace`.
  }
  return workspace;
}

export const ensureTrustedWorkspace = (
  host: LspPoolHost,
  cwd: string,
  projectId: string | null,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const root = yield* guarded(host.access, cwd).pipe(Effect.mapError((error) => failure(error.message, error)));
    const projects = host.projects();
    const byId = projectId !== null && projects.some((project) => project.id === projectId && project.trusted);
    if (byId) return root;

    const git = yield* detectGit(root);
    const main = git === null ? null : (canonical(mainCheckout(git)) ?? mainCheckout(git));
    const byPath = projects
      .filter((project) => project.trusted)
      .some((project) => {
        const proj = canonical(project.path);
        return proj !== null && (isSameOrUnder(root, proj) || (main !== null && isSameOrUnder(main, proj)));
      });
    if (!byPath) return yield* failure("Language server tools only run inside trusted projects.");
    return root;
  });

export const resolveInWorkspace = (
  host: LspPoolHost,
  cwd: string,
  projectId: string | null,
  raw: string,
): Effect.Effect<readonly [workspace: string, file: string], Failure> =>
  Effect.gen(function* () {
    const root = yield* ensureTrustedWorkspace(host, cwd, projectId);
    const trimmed = raw.trim();
    const joined = isAbsolute(trimmed) ? trimmed : join(root, trimmed);
    const resolved = canonical(joined);
    if (resolved === null) return yield* failure(`File not found: ${raw}`);
    if (!isSameOrUnder(resolved, root)) return yield* failure(`Path escapes the session workspace: ${raw}`);
    if (!isFile(resolved)) return yield* failure(`Not a file: ${raw}`);
    return [root, resolved] as const;
  });

interface PooledEntry {
  readonly client: PoolClient;
  readonly scope: Scope.Closeable;
}

interface SyncedFile {
  readonly workspace: string;
  readonly rel: string;
  readonly client: PoolClient;
  readonly uri: string;
  readonly changed: boolean;
  readonly beforeGen: number;
}

const stillComputing = (synced: SyncedFile): string =>
  `${synced.rel}: diagnostics are still being computed by ${synced.client.name} (try again shortly or run a check).`;

function trimmedArg(args: unknown, key: string): string | null {
  const value = text(at(args, key))?.trim() ?? "";
  return value === "" ? null : value;
}

/** Creates an `LspPool` living inside the current `Scope`. Every pooled server ends when reaped or when the scope closes. */
export const createLspPool = (host: LspPoolHost): Effect.Effect<LspPool, never, Scope.Scope> =>
  Effect.gen(function* () {
    const parentScope = yield* Scope.Scope;
    const mapLock = yield* Semaphore.make(1);
    const clients = new Map<string, PooledEntry>();

    const poolKey = (root: string, specName: string): string => `${pathKey(root)}\0${specName}`;

    const get = (root: string, spec: Spec): Effect.Effect<PoolClient, Failure> =>
      Effect.gen(function* () {
        const key = poolKey(root, spec.name);
        const existing = yield* mapLock.withPermit(
          Effect.gen(function* () {
            const entry = clients.get(key);
            if (entry === undefined) return null;
            if (entry.client.isAlive()) {
              yield* entry.client.touch;
              return entry.client;
            }
            clients.delete(key);
            yield* Scope.close(entry.scope, Exit.void);
            return null;
          }),
        );
        if (existing !== null) return existing;

        const [program, args] = yield* (host.resolveCommand ? host.resolveCommand(spec) : specCommand(spec, host)).pipe(
          Effect.mapError((error) => failure(error.message, error)),
        );
        const clientScope = yield* Scope.fork(parentScope);
        const created = yield* startPoolClient(
          spec.name,
          root,
          program,
          args,
          INIT_TIMEOUT_MS,
          host.loginPath ?? loginPathEnv,
        ).pipe(Scope.provide(clientScope), Effect.onError(() => Scope.close(clientScope, Exit.void)));

        return yield* mapLock.withPermit(
          Effect.gen(function* () {
            const raced = clients.get(key);
            if (raced !== undefined) {
              if (raced.client.isAlive()) {
                yield* Scope.close(clientScope, Exit.void);
                return raced.client;
              }
              yield* Scope.close(raced.scope, Exit.void);
            }
            clients.set(key, { client: created, scope: clientScope });
            return created;
          }),
        );
      });

    const reapIdle = (maxIdleMs: number): Effect.Effect<number> =>
      Effect.gen(function* () {
        const cutoff = (yield* Clock.currentTimeMillis) - maxIdleMs;
        const dropped = yield* mapLock.withPermit(
          Effect.sync(() => {
            const toClose: PooledEntry[] = [];
            for (const [key, entry] of clients) {
              if (!entry.client.isAlive() || entry.client.lastUsed() <= cutoff) {
                clients.delete(key);
                toClose.push(entry);
              }
            }
            return toClose;
          }),
        );
        for (const entry of dropped) yield* Scope.close(entry.scope, Exit.void);
        return dropped.length;
      });

    const openAndSync = (cwd: string, projectId: string | null, raw: string): Effect.Effect<SyncedFile, Failure> =>
      Effect.gen(function* () {
        const [workspace, file] = yield* resolveInWorkspace(host, cwd, projectId, raw);
        const rel = relDisplay(workspace, file);
        const matched = specForPath(file);
        if (matched === null) return yield* failure(`No language server supports ${rel}.`);
        const [spec, langId] = matched;
        const root = serverRootFor(workspace, spec, file);
        const client = yield* get(root, spec);
        const { uri, changed, beforeGen } = yield* client.syncFile(file, langId);
        return { workspace, rel, client, uri, changed, beforeGen };
      });

    const tool = (asking: string, toolName: string, args: unknown): Effect.Effect<string, Failure> =>
      Effect.gen(function* () {
        const thread = host.thread(asking);
        if (thread === null) return yield* failure("m4code doesn't know this session.");

        let output: string;
        switch (toolName) {
          case "lsp_diagnostics": {
            const raw = trimmedArg(args, "path");
            if (raw === null) return yield* failure("Pass `path` (a file relative to the workspace) to inspect diagnostics.");
            const synced = yield* openAndSync(thread.cwd, thread.projectId, raw);
            const pulled = yield* synced.client
              .request("textDocument/diagnostic", { textDocument: { uri: synced.uri } }, PULL_DIAG_TIMEOUT_MS)
              .pipe(Effect.orElseSucceed(() => null));
            const pulledItems = at(pulled, "items");
            let items: readonly unknown[];
            if (Array.isArray(pulledItems)) {
              items = pulledItems;
            } else {
              const waited = yield* synced.client.waitFreshDiagnostics(synced.uri, synced.changed ? synced.beforeGen : 0);
              if (waited === null) return truncateOutput(stillComputing(synced));
              items = waited;
            }
            output = formatDiagnostics(synced.rel, items);
            break;
          }
          case "lsp_definition": {
            const raw = trimmedArg(args, "path");
            if (raw === null) return yield* failure("Pass `path`, `line`, and `column`.");
            const pos = oneBasedPos(args);
            if (pos === null) return yield* failure("Pass a 1-based `line`.");
            const synced = yield* openAndSync(thread.cwd, thread.projectId, raw);
            const result = yield* synced.client.request(
              "textDocument/definition",
              { textDocument: { uri: synced.uri }, position: { line: pos[0], character: pos[1] } },
              QUERY_TIMEOUT_MS,
            );
            output = formatDefinitions(synced.workspace, result);
            break;
          }
          case "lsp_references": {
            const raw = trimmedArg(args, "path");
            if (raw === null) return yield* failure("Pass `path`, `line`, and `column`.");
            const pos = oneBasedPos(args);
            if (pos === null) return yield* failure("Pass a 1-based `line`.");
            const rawLimit = count(at(args, "limit")) ?? 30;
            const limit = Math.min(100, Math.max(1, rawLimit));
            const synced = yield* openAndSync(thread.cwd, thread.projectId, raw);
            const result = yield* synced.client.request(
              "textDocument/references",
              {
                textDocument: { uri: synced.uri },
                position: { line: pos[0], character: pos[1] },
                context: { includeDeclaration: true },
              },
              QUERY_TIMEOUT_MS,
            );
            output = formatReferences(synced.workspace, result, limit);
            break;
          }
          case "lsp_symbols": {
            const raw = trimmedArg(args, "path");
            if (raw !== null) {
              const synced = yield* openAndSync(thread.cwd, thread.projectId, raw);
              const result = yield* synced.client.request(
                "textDocument/documentSymbol",
                { textDocument: { uri: synced.uri } },
                QUERY_TIMEOUT_MS,
              );
              output = formatDocumentSymbols(synced.rel, result);
            } else {
              const query = trimmedArg(args, "query");
              if (query === null) {
                return yield* failure("Pass either `path` (file outline) or `query` (workspace symbol search).");
              }
              const workspace = yield* ensureTrustedWorkspace(host, thread.cwd, thread.projectId);
              const lang = text(at(args, "language"));
              const detected = lang !== null ? specForLanguage(lang) : null;
              const spec = detected ?? (yield* detectedSpecs(workspace, host.findExecutable ?? findExecutable))[0] ?? null;
              if (spec === null) {
                return yield* failure("Pass `path` or `language` (no default language server detected for this workspace).");
              }
              const root = serverRootFor(workspace, spec, null);
              const client = yield* get(root, spec);
              const result = yield* client.request("workspace/symbol", { query }, QUERY_TIMEOUT_MS);
              output = formatWorkspaceSymbols(workspace, result);
            }
            break;
          }
          case "lsp_hover": {
            const raw = trimmedArg(args, "path");
            if (raw === null) return yield* failure("Pass `path`, `line`, and `column`.");
            const pos = oneBasedPos(args);
            if (pos === null) return yield* failure("Pass a 1-based `line`.");
            const synced = yield* openAndSync(thread.cwd, thread.projectId, raw);
            const result = yield* synced.client.request(
              "textDocument/hover",
              { textDocument: { uri: synced.uri }, position: { line: pos[0], character: pos[1] } },
              QUERY_TIMEOUT_MS,
            );
            output = formatHover(result);
            break;
          }
          default:
            return yield* failure(`m4code has no LSP tool ${toolName}.`);
        }
        return truncateOutput(output);
      });

    return {
      get,
      reapIdle,
      tool,
      pids: () => [...clients.values()].map((entry) => entry.client.pid).filter((pid): pid is number => pid !== undefined),
    };
  });
