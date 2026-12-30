/**
 * `lsp.*`: language servers for the editor (CONTRACT.md). The host runs the server for a file's language in a project
 * folder (`SERVERS` says which program serves which languages) and relays its JSON-RPC both ways: `lsp.send` writes
 * messages to the server, and what the server writes comes back as `lsp` events to the socket that started it, and to
 * no other.
 */
import { statSync } from "node:fs";
import type { Writable } from "node:stream";

import { Effect, Exit, Scope, Semaphore } from "effect";

import type { Event } from "@/protocol/Event";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";

import { refuse, type RpcError } from "../base/errors.ts";
import { isObject, text } from "../base/json.ts";
import { v7 } from "../base/uuid.ts";
import { type Access, guarded } from "../files/access.ts";
import { childEnv, startScoped } from "../platform/command.ts";
import { loginPathEnv } from "../platform/find.ts";
import { decodeFileUris, frameMessage, reactLanguage, readMessages, rooted, trueCaseUri, writeBuffer } from "./framing.ts";
import { type LspEnvironment, type Spec, specCommand, specForLanguage } from "./specs.ts";

export type LspEvent = Extract<Event, { type: "lsp" | "lspExit" }>;

/** Identity and liveness of the RPC connection invoking `lsp.*`. */
export interface LspCaller {
  readonly connection: string;
  readonly isGone: () => boolean;
}

/** Sink for server-to-client `lsp` and `lspExit` events targeted to the owning socket. */
export interface LspPublisher {
  readonly publishTo: (event: LspEvent, connection: string | null) => void;
}

/** Host dependencies required by the editor LSP relay (`lsp.start`, `lsp.send`, `lsp.stop`). */
export interface LspRelayHost extends LspEnvironment {
  readonly access: Access;
  readonly publisher: LspPublisher;
  /** Optional override for resolving a spec's server command (defaults to `specCommand`). */
  readonly resolveCommand?: (spec: Spec) => Effect.Effect<readonly [program: string, args: readonly string[]], RpcError>;
  /** Optional override for login-shell PATH injection (defaults to `loginPathEnv`). */
  readonly loginPath?: Effect.Effect<{ readonly PATH?: string }>;
}

interface RunningServer {
  readonly root: string;
  readonly stdin: Writable;
  readonly writeLock: Semaphore.Semaphore;
  /** Lowercased document URIs to the file's real one (see `trueCaseUri`), kept because every keystroke sends one. */
  readonly cased: Map<string, string>;
  readonly scope: Scope.Closeable;
}

export interface LanguageServers {
  readonly call: (method: string, params: unknown, caller: LspCaller | null) => Effect.Effect<unknown, RpcError>;
  /** Stop every server `connection` started, so none outlives the socket that drove it. */
  readonly closeOf: (connection: string) => Effect.Effect<void>;
}

const noSuchServer = (): RpcError => refuse("not_found", "No such language server.");
const badParams = (detail: string): RpcError => refuse("bad_request", `Bad parameters: ${detail}`);

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function parseStartParams(params: unknown): Effect.Effect<{ readonly root: string; readonly language: string }, RpcError> {
  if (!isObject(params)) return Effect.fail(badParams("expected object"));
  const root = text(params["root"]);
  const language = text(params["language"]);
  if (root === null || language === null) return Effect.fail(badParams("expected string `root` and `language`"));
  return Effect.succeed({ root, language });
}

function parseSendParams(params: unknown): Effect.Effect<{ readonly id: string; readonly messages: readonly unknown[] }, RpcError> {
  if (!isObject(params)) return Effect.fail(badParams("expected object"));
  const id = text(params["id"]);
  const messages = params["messages"];
  if (id === null || !Array.isArray(messages)) return Effect.fail(badParams("expected string `id` and array `messages`"));
  return Effect.succeed({ id, messages });
}

function parseStopParams(params: unknown): Effect.Effect<{ readonly id: string }, RpcError> {
  if (!isObject(params)) return Effect.fail(badParams("expected object"));
  const id = text(params["id"]);
  if (id === null) return Effect.fail(badParams("expected string `id`"));
  return Effect.succeed({ id });
}

/**
 * Creates the editor LSP relay living inside the current `Scope`. Every started language server runs in a child scope
 * forked from this one, so closing the parent scope ends every server's process tree via `startScoped`.
 */
export const createLanguageServers = (host: LspRelayHost): Effect.Effect<LanguageServers, never, Scope.Scope> =>
  Effect.gen(function* () {
    const parentScope = yield* Scope.Scope;
    const servers = new Map<string, RunningServer>();
    /** Server id to the socket that started it: its messages go there alone, and it ends with that socket. */
    const owners = new Map<string, string>();

    const forget = (id: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const server = servers.get(id);
        servers.delete(id);
        owners.delete(id);
        return server === undefined ? Effect.void : Scope.close(server.scope, Exit.void);
      });

    const start = (params: unknown, caller: LspCaller | null): Effect.Effect<unknown, RpcError> =>
      Effect.gen(function* () {
        const { root: rawRoot, language } = yield* parseStartParams(params);
        const spec = specForLanguage(language);
        if (spec === null) return yield* refuse("unsupported", `There is no language server for ${language}.`);
        const root = yield* guarded(host.access, rawRoot);
        if (!isDirectory(root)) return yield* refuse("not_found", "That folder does not exist.");
        const [program, args] = yield* host.resolveCommand ? host.resolveCommand(spec) : specCommand(spec, host);
        const pathEnv = yield* host.loginPath ?? loginPathEnv;

        const serverScope = yield* Scope.fork(parentScope);
        const started = yield* startScoped(program, args, {
          cwd: root,
          env: childEnv(pathEnv),
          stdio: ["pipe", "pipe", "ignore"],
        }).pipe(
          Scope.provide(serverScope),
          Effect.mapError((error) => refuse("failed", `The ${spec.name} language server did not start: ${error.message}`)),
          Effect.onError(() => Scope.close(serverScope, Exit.void)),
        );

        const { stdin, stdout } = started;
        if (stdin === null || stdout === null) {
          yield* Scope.close(serverScope, Exit.void);
          return yield* refuse("failed", "The language server has no pipes.");
        }
        stdin.on("error", () => undefined);

        const id = v7();
        const owner = caller?.connection ?? null;
        const writeLock = yield* Semaphore.make(1);
        servers.set(id, { root, stdin, writeLock, cased: new Map(), scope: serverScope });
        if (owner !== null) owners.set(id, owner);

        const detach = readMessages(
          stdout,
          (message) => {
            decodeFileUris(message);
            host.publisher.publishTo({ type: "lsp", id, message: message as JsonValue }, owner);
          },
          () => {
            // The server ended (or wrote something unreadable): forget it and say so, so the editor can start another.
            Effect.runFork(forget(id));
          },
        );
        yield* Scope.addFinalizer(
          serverScope,
          Effect.sync(() => {
            detach();
            host.publisher.publishTo({ type: "lspExit", id }, owner);
          }),
        );

        // The socket closed while this started, perhaps before the server was there for `closeOf` to find.
        if (caller?.isGone() === true) {
          yield* forget(id);
          return yield* noSuchServer();
        }
        return { id, languages: [...spec.languages] };
      });

    const send = (params: unknown, caller: LspCaller | null): Effect.Effect<unknown, RpcError> =>
      Effect.gen(function* () {
        const { id, messages } = yield* parseSendParams(params);
        const owner = owners.get(id);
        if (owner !== undefined && caller !== null && owner !== caller.connection) return yield* noSuchServer();
        const server = servers.get(id);
        if (server === undefined) return yield* noSuchServer();

        const frames: Buffer[] = [];
        for (const raw of messages) {
          const method = isObject(raw) ? text(raw["method"]) : null;
          let message: unknown = raw;
          if (method === "initialize") {
            message = structuredClone(raw);
            rooted(message, server.root);
          } else if (method === "textDocument/didOpen" || method === "textDocument/didChange" || method === "textDocument/didClose") {
            if (isObject(raw) && isObject(raw["params"]) && isObject(raw["params"]["textDocument"])) {
              const doc = raw["params"]["textDocument"] as Record<string, unknown>;
              const uri = text(doc["uri"]);
              if (uri !== null) {
                let real = server.cased.get(uri);
                if (real === undefined) {
                  const found = trueCaseUri(uri);
                  if (found !== null) {
                    server.cased.set(uri, found);
                    real = found;
                  }
                }
                if (real !== undefined && real !== uri) {
                  message = { ...raw, params: { ...raw["params"], textDocument: { ...doc, uri: real } } };
                }
              }
            }
            reactLanguage(message);
          }
          frames.push(frameMessage(message));
        }

        if (frames.length > 0) {
          const payload = frames.length === 1 ? frames[0]! : Buffer.concat(frames);
          yield* server.writeLock
            .withPermit(writeBuffer(server.stdin, payload))
            .pipe(Effect.mapError((error) => refuse("failed", `The language server stopped listening: ${error.message}`)));
        }
        return null;
      });

    const stop = (params: unknown, caller: LspCaller | null): Effect.Effect<unknown, RpcError> =>
      Effect.gen(function* () {
        const { id } = yield* parseStopParams(params);
        const owner = owners.get(id);
        if (owner !== undefined && owner !== (caller?.connection ?? null)) {
          return yield* noSuchServer();
        }
        yield* forget(id);
        return null;
      });

    const closeOf = (connection: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const ids = [...owners.entries()].filter(([, owner]) => owner === connection).map(([id]) => id);
        for (const id of ids) yield* forget(id);
      });

    return {
      call: (method, params, caller) => {
        switch (method) {
          case "lsp.start":
            return start(params, caller);
          case "lsp.send":
            return send(params, caller);
          case "lsp.stop":
            return stop(params, caller);
          default:
            return Effect.fail(refuse("unsupported", `${method} is not available.`));
        }
      },
      closeOf,
    };
  });
