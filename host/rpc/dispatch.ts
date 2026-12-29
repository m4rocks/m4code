import { Effect } from "effect";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { allowsScope } from "../server/auth.ts";
import type { Client, Dispatch } from "../server/client.ts";
import type { Db } from "../store/db.ts";
import { scopeOf } from "./scopes.ts";

/** Answers the calls of one area: `git.`, `files.`, `threads.`. */
export type Area = (client: Client, method: string, params: unknown) => Effect.Effect<unknown, RpcError>;

/** Per-keystroke calls (a terminal's, a language server's) keep no receipt: it would be a row for each character typed.
 * The `mesh.*` calls keep none here either: a relayed call's `commandId` lives in its inner params and is claimed
 * only on the peer that runs it, never on the host that relays it. */
const NO_RECEIPT: ReadonlySet<string> = new Set([
  "terminal.input", "terminal.resize", "terminal.attach", "terminal.detach", "terminal.list", "lsp.send",
  "mesh.call", "mesh.subscribe", "mesh.unsubscribe",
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

/**
 * Run a command once, however often it is sent. While another call holds its id, wait for that one's result, however long it
 * takes (a clone, a worktree): the caller sent it again after a dropped socket, and would otherwise be told that a command
 * which worked had failed. A call that fails lets go of the id, and then this one runs it.
 */
const once = (db: Db, id: string, thread: string | null, method: string, call: Effect.Effect<unknown, RpcError>): Effect.Effect<unknown, RpcError> =>
  Effect.gen(function* () {
    for (let pause = 50; ; pause = Math.min(pause * 2, 1_000)) {
      const receipt = db.receipt(id);
      if (receipt !== null) return receipt[1];
      if (db.claimCommand(id, thread)) break;
      yield* Effect.sleep(pause);
    }
    return yield* call.pipe(
      Effect.tap((result) =>
        // The command worked, whatever becomes of its receipt.
        Effect.ignore(Effect.try(() => db.commitCommand(id, thread, method, null, result ?? null))),
      ),
      // Lets go of the id unless the result was stored, also when the call broke, so a waiting retry can run it.
      Effect.ensuring(Effect.sync(() => db.releaseCommand(id))),
    );
  });

/**
 * Every call goes through here: it is checked against the caller's scopes before it reaches its area, and one that changes
 * something and carries a `commandId` runs once. `areas` are found by what is before the method's first dot.
 */
export function makeDispatch(db: Db, areas: ReadonlyMap<string, Area>): Dispatch {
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
      return id === null ? call : once(db, id, receiptThread(method, params), method, call);
    });
}
