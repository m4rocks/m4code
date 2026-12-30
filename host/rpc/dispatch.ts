import { createHash } from "node:crypto";

import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { allowsScope } from "../server/auth.ts";
import type { Client, Dispatch } from "../server/client.ts";
import type { ReceiptBinding } from "../store/commands.ts";
import type { Db } from "../store/db.ts";
import { scopeOf } from "./scopes.ts";

/** Answers the calls of one area: `git.`, `files.`, `threads.`. */
export type Area = (client: Client, method: string, params: unknown) => Effect.Effect<unknown, RpcError>;

/** Per-keystroke calls (a terminal's, a language server's) keep no receipt: it would be a row for each character typed.
 * The `mesh.*` calls keep none here either: a relayed call's `commandId` lives in its inner params and is claimed
 * only on the peer that runs it, never on the host that relays it. `question.respond` can carry a password, which a
 * stored hash of its parameters would let someone guess; a question takes one answer, so a retry changes nothing. */
const NO_RECEIPT: ReadonlySet<string> = new Set([
  "terminal.input", "terminal.resize", "terminal.attach", "terminal.detach", "terminal.list", "lsp.send",
  "mesh.call", "mesh.subscribe", "mesh.unsubscribe",
  "question.respond",
]);

/** The id a changing call carries so that a retry gets the first result. */
function receiptId(method: string, params: unknown): string | null {
  return NO_RECEIPT.has(method) ? null : text(at(params, "commandId")) || null;
}

/** The session a changing call is about, so its receipt goes when the session does. A delete's own receipt belongs to
 * nobody: the row it names is the one going away. */
function receiptThread(method: string, params: unknown): string | null {
  if (method === "threads.delete") return null;
  return text(at(params, method.startsWith("threads.") ? "id" : "threadId"));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === "commandId") continue;
      out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return value;
}

function bindingOf(client: Client, method: string, params: unknown): ReceiptBinding {
  const caller = client.proxyOrigin ?? (client.identity.device === null ? "window" : `device:${client.identity.device}`);
  const fingerprint = createHash("sha256")
    .update(`${method}\0${JSON.stringify(canonicalValue(params))}`, "utf8")
    .digest("hex");
  return { method, caller, fingerprint };
}

function bindingMatches(stored: ReceiptBinding, incoming: ReceiptBinding): boolean {
  if (stored.method !== null && stored.method !== incoming.method) return false;
  if (stored.caller !== null && stored.caller !== incoming.caller) return false;
  if (stored.fingerprint !== null && stored.fingerprint !== incoming.fingerprint) return false;
  return true;
}

const MAX_MEMORY_RECEIPTS = 1_000;

/**
 * Every call goes through here: it is checked against the caller's scopes before it reaches its area, and one that changes
 * something and carries a `commandId` runs once. `areas` are found by what is before the method's first dot.
 */
export function makeDispatch(db: Db, areas: ReadonlyMap<string, Area>): Dispatch {
  // In-memory fallback so a transient SQLite commit failure after a successful mutation never lets a retry run twice.
  const settled = new Map<string, { readonly result: unknown; readonly binding: ReceiptBinding }>();
  const remember = (id: string, result: unknown, binding: ReceiptBinding): void => {
    if (settled.size >= MAX_MEMORY_RECEIPTS) {
      const oldest = settled.keys().next().value;
      if (oldest !== undefined) settled.delete(oldest);
    }
    settled.set(id, { result, binding });
  };

  /**
   * Run a command once, however often it is sent. While another call holds its id, wait for that one's result, however long it
   * takes (a clone, a worktree): the caller sent it again after a dropped socket, and would otherwise be told that a command
   * which worked had failed. A call that fails lets go of the id, and then this one runs it.
   */
  const once = (
    id: string,
    thread: string | null,
    method: string,
    binding: ReceiptBinding,
    call: Effect.Effect<unknown, RpcError>,
  ): Effect.Effect<unknown, RpcError> =>
    Effect.gen(function* () {
      for (let pause = 50; ; pause = Math.min(pause * 2, 1_000)) {
        const memory = settled.get(id);
        if (memory !== undefined) {
          if (!bindingMatches(memory.binding, binding))
            return yield* refuse("conflict", "That commandId was already used for a different request.");
          return memory.result;
        }
        const receipt = db.receiptWithBinding(id);
        if (receipt !== null) {
          if (!bindingMatches(receipt[2], binding))
            return yield* refuse("conflict", "That commandId was already used for a different request.");
          return receipt[1];
        }
        if (db.claimCommand(id, thread, binding)) break;
        yield* Effect.sleep(pause);
      }
      return yield* call.pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const value = result ?? null;
            remember(id, value, binding);
            try {
              db.commitCommand(id, thread, method, null, value, binding);
            } catch {
              // The command worked and `settled` still guards retries in this process even if SQLite commit failed.
            }
          }),
        ),
        // Lets go of the id unless the result was stored, also when the call broke, so a waiting retry can run it.
        Effect.ensuring(Effect.sync(() => db.releaseCommand(id))),
      );
    });

  return (client, method, params) =>
    Effect.suspend(() => {
      const scope = scopeOf(method);
      if (!allowsScope(client.identity, scope)) {
        return refuse("forbidden", `This device may not ${method} (needs the ${scope} scope).`);
      }
      const area = areas.get(method.split(".")[0] ?? "");
      if (area === undefined) return refuse("unsupported", `Unknown method ${method}.`);
      const id = scope === "read" ? null : receiptId(method, params);
      const call = area(client, method, params);
      return id === null ? call : once(id, receiptThread(method, params), method, bindingOf(client, method, params), call);
    });
}
