import { createHash } from "node:crypto";

import { Effect } from "effect";

import type { CloseChange } from "@/protocol/CloseChange";
import type { ConversationCheckpoint } from "@/protocol/ConversationCheckpoint";
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import * as logging from "../logging.ts";
import { messageOf, refuse, RpcError } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { versionRefusal } from "../base/protocol.ts";
import { isBusy, newThread } from "../core/sessions.ts";
import { gitMaybe } from "../git/exec.ts";
import { detect } from "../git/info.ts";
import { notice } from "../harness/thread/entry.ts";
import { makeChatFolder } from "../threads/chats.ts";
import type { Host } from "../host.ts";
import type { Db } from "../store/db.ts";
import type { Area } from "../rpc/dispatch.ts";
import { read } from "../rpc/params.ts";
import * as d from "../store/decode.ts";
import { enabledHarnessesList } from "../store/settings.ts";
import type { StoredPeer } from "../store/peers.ts";
import type { Identity } from "../server/auth.ts";
import type { PeerAnswer } from "../server/http.ts";
import { THREAD_COLUMNS, threadRow } from "../store/threads.ts";
import { entry, entryOrigin } from "../store/wire.ts";
import { startingOptions } from "../threads/create.ts";
import { deleteMoved, publishClose, waitUntil } from "../threads/end.ts";
import { createNetwork } from "./network.ts";
import type { PeerTransport } from "./peers.ts";
import { threadSummary } from "./wire.ts";

const BLOCK = 256 * 1024;
const MAX_BLOCKS = 256;
/**
 * What is kept here of a controlled computer's sessions. Its word is not trusted, and without an end to it one could
 * fill this computer's disk with sessions it makes up. Past it, its sessions are listed but no longer copied.
 */
const CONTROLLED_LIMITS = {
  /** Blocks held at once, and fetched in an hour: 2 GB at most. */
  blocks: 8192,
  /** Every row about its sessions together, without their blocks. */
  rowsBytes: 8 * 1024 * 1024,
  rowBytes: 16 * 1024,
};
const conflict = (message: string) => refuse("conflict", message);
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const sql = <A>(work: () => A): Effect.Effect<A, RpcError> =>
  Effect.try({ try: work, catch: (e) => (e instanceof RpcError ? e : refuse("failed", messageOf(e))) });
/** Lets everything else that waits have its turn. */
const pause = Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve)));
type Heads = Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>>;
interface Batch {
  readonly rows?: readonly Replica[];
  readonly changes?: readonly CloseChange[];
}
interface Inventory {
  readonly heads: Heads;
  readonly rows: Replica[];
  readonly changes: CloseChange[];
}
interface Continue {
  readonly hostId: string;
  readonly id: string;
  readonly version: number;
  /** Null for a session with no project. */
  readonly projectId: string | null;
  readonly confirmed: boolean;
}

const closeChange: d.Decoder<CloseChange> = (raw) => {
  const p = d.object(raw);
  return {
    hostId: d.required(p, "hostId", d.string),
    id: d.required(p, "id", d.string),
    guard: d.required(p, "guard", d.i64),
    order: d.required(p, "order", d.i64),
    op: d.required(p, "op", d.string),
    closedAt: d.maybe(p, "closedAt", d.i64),
    snoozedUntil: d.maybe(p, "snoozedUntil", d.i64),
    lastActivity: d.required(p, "lastActivity", d.i64),
  };
};
const checkpoint: d.Decoder<ConversationCheckpoint> = (raw) => {
  const p = d.object(raw);
  return {
    version: d.required(p, "version", d.i64),
    savedAt: d.required(p, "savedAt", d.i64),
    branch: d.maybe(p, "branch", d.string),
    head: d.maybe(p, "head", d.string),
    dirty: d.maybe(p, "dirty", d.boolean),
    blocks: d.required(p, "blocks", (list) => {
      if (Array.isArray(list) && list.length > MAX_BLOCKS) throw new d.Invalid("too many conversation blocks");
      return d.array(d.string)(list);
    }),
    ...(p["chunks"] == null ? {} : { chunks: d.array(d.string)(p["chunks"]) }),
  };
};
const source = (raw: unknown) => {
  const p = d.object(raw);
  return {
    hostId: d.required(p, "hostId", d.string),
    id: d.required(p, "id", d.string),
    version: d.required(p, "version", d.i64),
  };
};
const replica: d.Decoder<Replica> = (raw) => {
  const p = d.object(raw);
  const cp = d.maybe(p, "checkpoint", checkpoint);
  const decision = d.maybe(p, "decision", closeChange);
  const parent = d.maybe(p, "continuedFrom", source);
  return {
    hostId: d.required(p, "hostId", d.string),
    hostName: d.required(p, "hostName", d.label),
    id: d.required(p, "id", d.string),
    version: d.required(p, "version", d.i64),
    guard: d.required(p, "guard", d.i64),
    contentVersion: d.required(p, "contentVersion", d.i64),
    floor: d.required(p, "floor", d.i64),
    summary: d.maybe(p, "summary", threadSummary),
    projectName: d.maybe(p, "projectName", d.string),
    ...(cp === null ? {} : { checkpoint: cp }),
    ...(decision === null ? {} : { decision }),
    ...(parent === null ? {} : { continuedFrom: parent }),
  };
};
const decodeBatch = (raw: unknown): Batch => {
  const p = d.object(raw);
  return { rows: d.optional(p, "rows", d.array(replica), []), changes: d.optional(p, "changes", d.array(closeChange), []) };
};
const heads = d.sortedMap(d.sortedMap(d.pair(d.i64, d.i64)));
const newer = (a: CloseChange, b: CloseChange): boolean =>
  a.guard > b.guard || (a.guard === b.guard && (a.order > b.order || (a.order === b.order && a.op > b.op)));
const relevant = (row: Replica, edit: CloseChange) =>
  row.summary !== null && edit.guard >= row.guard && (row.decision === undefined || newer(edit, row.decision));

export const checkout = (path: string): Effect.Effect<{ branch: string | null; head: string | null; dirty: boolean | null }> =>
  Effect.gen(function* () {
    const git = yield* detect(path);
    if (git === null) return { branch: null, head: null, dirty: null };
    const head = yield* gitMaybe(path, ["rev-parse", "HEAD"]);
    const state = yield* gitMaybe(path, ["status", "--porcelain", "--untracked-files=all"]);
    return { branch: git.branch, head: head?.trim() ?? null, dirty: state === null ? null : state.trim() !== "" };
  });

/**
 * Gives a session just stored the history it was moved or continued with: the entries, a closing notice, and the note that
 * its agent reads them as a hand-off first. Call inside the transaction that made the session.
 */
export function seedImportedHistory(
  db: Db,
  threadId: string,
  entries: readonly (readonly [Entry, number | null, EntryOrigin | null])[],
  fromHost: string,
  words: string,
  extraMeta: Readonly<Record<string, unknown>> = {},
  lastVisitedAt: number | null = null,
): void {
  // Written with `prepare`, which throws: a failure has to undo the whole transaction.
  const meta = { ...db.threadMeta(threadId), seedHistory: entries.length > 0, seedFrom: `device ${fromHost}`, ...extraMeta };
  db.prepare("UPDATE threads SET meta=?2,last_visited_at=COALESCE(?3,last_visited_at) WHERE id=?1").run(
    threadId,
    JSON.stringify(meta),
    lastVisitedAt,
  );
  const insert = db.prepare("INSERT INTO thread_items(thread_id,position,item,created_at,origin) VALUES(?1,?2,?3,?4,?5)");
  for (const [position, [item, at, origin]] of entries.entries()) {
    insert.run(threadId, position, JSON.stringify(item), at, origin === null ? null : JSON.stringify(origin));
  }
  insert.run(threadId, entries.length, JSON.stringify(notice(words, false)), Date.now(), null);
}

export interface ReplicationNeeds {
  readonly transport?: PeerTransport;
  readonly limits?: typeof CONTROLLED_LIMITS;
}
export function createReplication(host: Host, needs: ReplicationNeeds = {}) {
  const db = host.db;
  const network = createNetwork({ db, environmentId: host.environmentId });
  const linked = (owner: string): boolean => db.prepare("SELECT 1 FROM peers WHERE host_id=?1").get(owner) !== undefined;
  const cached = (owner: string, id: string): Replica | null => {
    const row = db.prepare("SELECT data FROM session_replicas WHERE owner=?1 AND id=?2").get(owner, id);
    return row === undefined ? null : replica(JSON.parse(d.string(row["data"])));
  };
  const blockNow = (hash: string): string => {
    const row = db.prepare("SELECT data FROM session_blocks WHERE hash=?1").get(hash);
    if (row === undefined) throw refuse("failed", "Query returned no rows");
    return d.string(row["data"]);
  };
  const stage = (hash: string, data: string): void => {
    db.prepare(
      "INSERT INTO session_blocks VALUES(?1,?2,?3) ON CONFLICT(hash) DO UPDATE SET touched=excluded.touched WHERE touched>0",
    ).run(hash, data, Date.now());
  };
  const upload = (hash: string, data: string, enforceCap = true): Effect.Effect<void, RpcError> =>
    sql(() => {
      if (Buffer.byteLength(data) > BLOCK || digest(data) !== hash) throw conflict("Invalid conversation block.");
      db.prepare("DELETE FROM session_blocks WHERE touched>0 AND touched<?1").run(Date.now() - 3_600_000);
      if (
        enforceCap &&
        Number(db.prepare("SELECT COUNT(*) AS n FROM session_blocks WHERE touched>0").get()?.["n"]) >= MAX_BLOCKS * 4
      )
        throw conflict("Too many unfinished conversation transfers.");
      stage(hash, data);
    });
  const commitBlocks = (cp: ConversationCheckpoint): void => {
    if (cp.chunks !== undefined || cp.blocks.length === 0 || cp.blocks.length > MAX_BLOCKS) throw conflict("Invalid checkpoint.");
    for (const hash of cp.blocks)
      if (Number(db.prepare("UPDATE session_blocks SET touched=0 WHERE hash=?1").run(hash).changes) === 0)
        throw conflict("Incomplete conversation. Sync again.");
  };
  const store = (incoming: Replica): boolean => {
    let row = structuredClone(incoming);
    if (row.summary !== null && (row.summary.id !== row.id || row.summary.parentId !== null))
      throw conflict("Invalid session summary.");
    const previous = cached(row.hostId, row.id);
    if (previous !== null) {
      if (previous.summary === null) return false;
      const best = (previous.checkpoint?.version ?? 0) > (row.checkpoint?.version ?? 0) ? previous.checkpoint : row.checkpoint;
      if (row.version <= previous.version) {
        if (
          best === undefined ||
          (previous.checkpoint !== undefined &&
            (best.version < previous.checkpoint.version ||
              (best.version === previous.checkpoint.version && best.savedAt <= previous.checkpoint.savedAt)))
        )
          return false;
        row = previous;
      }
      if (best === undefined) delete row.checkpoint;
      else row.checkpoint = best;
    }
    if (row.summary === null || (row.checkpoint !== undefined && row.checkpoint.version < row.floor)) delete row.checkpoint;
    if (row.checkpoint !== undefined) {
      if (row.checkpoint.version > row.contentVersion) throw conflict("Invalid checkpoint revision.");
      commitBlocks(row.checkpoint);
    }
    db.prepare(
      "INSERT INTO session_replicas VALUES(?1,?2,?3,?4) ON CONFLICT(owner,id) DO UPDATE SET version=excluded.version,data=excluded.data",
    ).run(row.hostId, row.id, row.version, JSON.stringify(row));
    const pending = db.prepare("SELECT data FROM close_changes WHERE owner=?1 AND id=?2").get(row.hostId, row.id);
    if (pending !== undefined && !relevant(row, closeChange(JSON.parse(d.string(pending["data"])))))
      db.prepare("DELETE FROM close_changes WHERE owner=?1 AND id=?2").run(row.hostId, row.id);
    return true;
  };
  const inventory = (known: Heads, peer: string | null = null, snoozes = true): Effect.Effect<Inventory, RpcError> =>
    sql(() => {
      const resultHeads: Record<string, Record<string, readonly [number, number]>> = Object.create(null) as Record<
        string,
        Record<string, readonly [number, number]>
      >;
      const rows: Replica[] = [];
      const add = (row: Replica) => {
        const versions = [row.version, row.checkpoint?.version ?? 0] as const;
        const mine = resultHeads[row.hostId] ?? (Object.create(null) as Record<string, readonly [number, number]>);
        mine[row.id] = versions;
        resultHeads[row.hostId] = mine;
        const old = Object.hasOwn(known, row.hostId) ? known[row.hostId]?.[row.id] : undefined;
        if (old?.[0] !== versions[0] || old[1] !== versions[1]) rows.push(row);
      };
      for (const row of db
        .prepare("SELECT *, COALESCE(json_extract(checkpoint, '$.version'), 0) AS cp_version FROM session_versions")
        .all()) {
        const id = d.string(row["id"]);
        const held = Object.hasOwn(known, host.environmentId) ? known[host.environmentId]?.[id] : undefined;
        // The checkpoint version comes from the store here, so a session the caller already holds is skipped without
        // parsing its checkpoint at all; the parse below runs only for one that will be sent.
        if (held?.[0] === Number(row["version"]) && held[1] === Number(row["cp_version"] ?? 0)) {
          // The caller has this one: nothing of it is read.
          (resultHeads[host.environmentId] ??= Object.create(null) as Record<string, readonly [number, number]>)[id] = held;
          continue;
        }
        const cp = row["checkpoint"] == null ? null : checkpoint(JSON.parse(d.string(row["checkpoint"])));
        const deleted = Number(row["deleted"]) !== 0;
        const thread = deleted
          ? null
          : db
              .prepare(
                `SELECT ${THREAD_COLUMNS}, (SELECT name FROM projects WHERE projects.id=threads.project_id) AS project_name,meta FROM threads WHERE id=?1`,
              )
              .get(id);
        if (!deleted && thread === undefined) throw conflict("The source session is gone.");
        const decision = row["decision"] == null ? null : closeChange(JSON.parse(d.string(row["decision"])));
        const parent =
          thread?.["meta"] == null ? null : d.attempt(source, at(JSON.parse(d.string(thread["meta"])), "continuedFromReplica"));
        add({
          id,
          hostId: host.environmentId,
          hostName: host.hostName,
          version: Number(row["version"]),
          guard: Number(row["guard"]),
          contentVersion: Number(row["content"]),
          floor: Number(row["floor"]),
          summary: thread == null ? null : threadRow(thread),
          projectName: thread?.["project_name"] == null ? null : d.string(thread["project_name"]),
          ...(cp === null ? {} : { checkpoint: cp }),
          ...(decision === null ? {} : { decision }),
          ...(parent === null ? {} : { continuedFrom: parent }),
        });
      }
      if (peer === null) {
        const metaRows = db
          .prepare("SELECT owner, id, version, COALESCE(json_extract(data, '$.checkpoint.version'), 0) AS cp_version FROM session_replicas")
          .all();
        const readData = db.prepare("SELECT data FROM session_replicas WHERE owner=?1 AND id=?2");
        for (const meta of metaRows) {
          const owner = d.string(meta["owner"]);
          const id = d.string(meta["id"]);
          const versions = [Number(meta["version"]), Number(meta["cp_version"])] as const;
          const mine = resultHeads[owner] ?? (Object.create(null) as Record<string, readonly [number, number]>);
          mine[id] = versions;
          resultHeads[owner] = mine;
          const old = Object.hasOwn(known, owner) ? known[owner]?.[id] : undefined;
          if (old?.[0] === versions[0] && old[1] === versions[1]) continue;
          const full = readData.get(owner, id);
          if (full !== undefined) rows.push(replica(JSON.parse(d.string(full["data"]))));
        }
      }
      const changes = db
        .prepare("SELECT data FROM close_changes")
        .all()
        .map((row) => closeChange(JSON.parse(d.string(row["data"]))))
        // A desktop from before snoozes travelled would read one as a reopen.
        .filter((edit) => (peer === null || edit.hostId === peer) && (snoozes || edit.snoozedUntil == null));
      return { heads: resultHeads, rows, changes };
    });
  const snapshot = (id: string, version: number): Effect.Effect<ConversationCheckpoint, RpcError> =>
    Effect.gen(function* () {
      const thread = yield* sql(() => {
        const row = db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id=?1`).get(id);
        if (row === undefined) throw conflict("The source session is gone.");
        return threadRow(row);
      });
      if (isBusy(thread.status)) return yield* conflict("Wait for the current turn to finish.");
      const git = yield* checkout(thread.cwd);
      // Read in batches with a pause after each, so a long conversation does not hold up everyone else. The revision is
      // checked again before every batch.
      const parts: string[] = [];
      let size = 2;
      let from = 0;
      for (;;) {
        const items = yield* sql(() => {
          const row = db.prepare("SELECT content,status FROM session_versions JOIN threads USING(id) WHERE id=?1").get(id);
          if (
            row === undefined ||
            Number(row["content"]) !== version ||
            ["working", "starting", "needsYou"].includes(d.string(row["status"]))
          )
            throw conflict("The conversation changed. Sync again.");
          return db
            .prepare(
              "SELECT position,item,created_at,origin FROM thread_items WHERE thread_id=?1 AND position>=?2 ORDER BY position LIMIT 200",
            )
            .all(id, from);
        });
        if (items.length === 0) break;
        for (const item of items) {
          from = Number(item["position"]) + 1;
          const stamp = item["created_at"] == null ? "null" : String(item["created_at"]);
          const origin = item["origin"] == null ? "null" : d.string(item["origin"]);
          const part = `[${d.string(item["item"])},${stamp},${origin}]`;
          size += Buffer.byteLength(part) + (parts.length === 0 ? 0 : 1);
          if (size > BLOCK * MAX_BLOCKS) return yield* conflict("Conversation exceeds the offline storage limit.");
          parts.push(part);
        }
        yield* pause;
      }
      const data = Buffer.from(`[${parts.join(",")}]`, "utf8");
      const blocks: string[] = [];
      for (let start = 0; start < data.length; ) {
        let end = Math.min(data.length, start + BLOCK);
        // A continuation byte belongs to the character before it.
        while (end < data.length && ((data[end] ?? 0) & 0xc0) === 0x80) end--;
        const part = data.toString("utf8", start, end);
        const hash = digest(part);
        yield* sql(() => stage(hash, part));
        blocks.push(hash);
        start = end;
        yield* pause;
      }
      return yield* sql(() => {
        const cp = { version, savedAt: Date.now(), ...git, blocks };
        db.transaction(() => {
          if (
            Number(
              db
                .prepare("UPDATE session_versions SET checkpoint=?2 WHERE id=?1 AND content=?3 AND deleted=0")
                .run(id, JSON.stringify(cp), version).changes,
            ) === 0
          )
            throw conflict("Conversation changed during capture.");
          commitBlocks(cp);
        });
        return cp;
      });
    });
  const linkNow = (a: string, b: string): boolean => {
    if (a === "" || b === "" || a === b) return false;
    const pair = Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0 ? ([a, b] as const) : ([b, a] as const);
    return (
      Number(
        db.prepare("INSERT OR IGNORE INTO thread_links(thread_a,thread_b,created_at) VALUES(?1,?2,?3)").run(...pair, Date.now())
          .changes,
      ) > 0
    );
  };
  /** Sessions being deleted because they went on elsewhere: two desktops can bring that news at once. */
  const leaving = new Set<string>();
  /** Deletes this desktop's copy of a session that went on elsewhere from `version`, unless it has moved on since. */
  const leave = (id: string, version: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (leaving.has(id)) return;
      leaving.add(id);
      const whole = () => Number(db.prepare("SELECT content FROM session_versions WHERE id=?1").get(id)?.["content"]) === version;
      const deleted = yield* deleteMoved(host, id, whole).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            logging.log("WARN", "deleting a moved session failed", { threadId: id, error: error.message });
            return false;
          }),
        ),
        Effect.ensuring(Effect.sync(() => leaving.delete(id))),
      );
      // One that stays is listed beside the session that continues it.
      if (!deleted) host.live.publishState(id);
    });
  const apply = (batch: Batch): Effect.Effect<{ stale: string[]; unlinked: string[]; moved: string[] }, RpcError> =>
    Effect.gen(function* () {
      const published: [string, boolean][] = [];
      const relayed: CloseChange[] = [];
      const continued = new Map<string, number>();
      let replicasUpdated = false;
      const result = yield* sql(() =>
        db.transaction(() => {
          const stale: string[] = [];
          const unlinked: string[] = [];
          for (const row of batch.rows ?? []) {
            if (!linked(row.hostId)) {
              unlinked.push(row.hostId);
              continue;
            }
            if (
              row.continuedFrom?.hostId === host.environmentId &&
              row.summary !== null &&
              cached(row.hostId, row.id) === null &&
              db.prepare("SELECT 1 FROM threads WHERE id=?1").get(row.continuedFrom.id) !== undefined &&
              linkNow(row.continuedFrom.id, row.id)
            )
              continued.set(row.continuedFrom.id, row.continuedFrom.version);
            if (store(row)) replicasUpdated = true;
          }
          for (const edit of batch.changes ?? []) {
            const data = JSON.stringify(edit);
            if (edit.hostId !== host.environmentId) {
              if (!linked(edit.hostId)) {
                unlinked.push(edit.hostId);
                continue;
              }
              const old = db.prepare("SELECT data FROM close_changes WHERE owner=?1 AND id=?2").get(edit.hostId, edit.id);
              if (old !== undefined && !newer(edit, closeChange(JSON.parse(d.string(old["data"]))))) continue;
              const row = cached(edit.hostId, edit.id);
              if (row !== null && !relevant(row, edit)) {
                stale.push(edit.op);
                continue;
              }
              db.prepare("INSERT OR REPLACE INTO close_changes VALUES(?1,?2,?3)").run(edit.hostId, edit.id, data);
              relayed.push(edit);
              continue;
            }
            const state = db
              .prepare("SELECT guard,decision,last_activity,status FROM session_versions JOIN threads USING(id) WHERE id=?1")
              .get(edit.id);
            if (state === undefined) {
              stale.push(edit.op);
              continue;
            }
            const guard = Number(state["guard"]);
            const previous = state["decision"] == null ? null : closeChange(JSON.parse(d.string(state["decision"])));
            if (previous !== null && !newer(edit, previous)) continue;
            if (
              guard !== edit.guard ||
              Number(state["last_activity"]) > edit.lastActivity ||
              ["starting", "working"].includes(d.string(state["status"]))
            ) {
              if (guard === edit.guard)
                db.prepare("UPDATE session_versions SET version=version+1,guard=guard+1,decision=NULL WHERE id=?1").run(edit.id);
              stale.push(edit.op);
              continue;
            }
            const closed = edit.closedAt !== null;
            db.prepare("UPDATE threads SET closed_at=?2,snoozed_until=?3 WHERE id=?1")
              .run(edit.id, closed ? Date.now() : null, closed ? null : edit.snoozedUntil || null);
            db.prepare("UPDATE session_versions SET decision=?2,guard=?3 WHERE id=?1").run(edit.id, data, guard);
            published.push([edit.id, closed]);
          }
          return { stale, unlinked };
        }),
      );
      for (const change of relayed) host.events.publish({ type: "closeChange", change });
      if (replicasUpdated) host.events.publish({ type: "replicasChanged" });
      // Before the closes: closing can write to a conversation, which would then look as if it had moved on.
      for (const [id, version] of continued) yield* leave(id, version);
      for (const [id, closed] of published) publishClose(host, id, closed);
      const moved: string[] = [];
      for (const { continuedFrom } of batch.rows ?? []) {
        if (continuedFrom?.hostId !== host.environmentId) continue;
        yield* waitUntil(() => !leaving.has(continuedFrom.id), 10_000, 50);
        if (db.thread(continuedFrom.id) === null) moved.push(continuedFrom.id);
      }
      return { ...result, moved };
    });
  const resume = (request: Continue): Effect.Effect<{ thread: ThreadSummary } | { warning: string }, RpcError> =>
    Effect.gen(function* () {
      const project = request.projectId === null ? null : host.db.projects().find((p) => p.id === request.projectId && p.trusted);
      if (project === undefined) return yield* conflict("Choose a trusted project on the destination.");
      const cwd = project === null ? null : yield* host.folders.workspace(project.path, false);
      const git = cwd === null ? null : yield* checkout(cwd);
      const info = cwd === null ? null : yield* detect(cwd);
      // What `continuations` keys a session with no project by: a null would never match its retry.
      const key = project?.id ?? "";
      const existing = () => {
        const result = db
          .prepare("SELECT thread FROM continuations WHERE owner=?1 AND source=?2 AND revision=?3 AND project=?4")
          .get(request.hostId, request.id, request.version, key);
        if (result === undefined) return null;
        const row = db.prepare(`SELECT ${THREAD_COLUMNS} FROM threads WHERE id=?1`).get(d.string(result["thread"]));
        if (row === undefined) throw conflict("The continuation was deleted.");
        return threadRow(row);
      };
      const load = () => {
        const row = cached(request.hostId, request.id);
        if (row === null) throw conflict("Sync this session first.");
        if (row.summary === null) throw conflict("The source was deleted.");
        const cp = row.checkpoint;
        if (cp?.version !== request.version) throw conflict("The checkpoint changed. Try again.");
        return { row, source: row.summary, cp };
      };
      const loaded = yield* sql(() => {
        const retried = existing();
        if (retried !== null) return { retried };
        const loaded = load();
        return { loaded };
      });
      if (loaded.retried !== undefined) return { thread: loaded.retried };
      const { row, source: sourceThread, cp } = loaded.loaded!;
      if (request.projectId === null && sourceThread.projectId != null) return yield* conflict("Choose a trusted project on the destination.");
      const warnings: string[] = [];
      if (git !== null) {
        if (cp.dirty === true) warnings.push("Changes on the source computer are not included.");
        if (git.dirty === true) warnings.push("The destination has uncommitted changes.");
        if (cp.head !== git.head) warnings.push("The two checkouts are at different commits.");
        if (cp.head === null && git.head === null) warnings.push("Git could not verify that these projects match.");
      }
      if (cp.version !== row.contentVersion) warnings.push("Only an earlier conversation checkpoint is available.");
      if (warnings.length > 0 && !request.confirmed) return { warning: `${warnings.join(" ")} Continue${cwd === null ? "" : ` in ${cwd}`}?` };
      const data = yield* sql(() => cp.blocks.map(blockNow).join(""));
      const imported = yield* sql(() => {
        try {
          const raw: unknown = JSON.parse(data);
          return d.array((value): readonly [Entry, number | null, EntryOrigin | null] => {
            if (!Array.isArray(value) || value.length !== 3) throw new Error("expected entry tuple");
            return [entry(value[0]), d.nullable(d.i64)(value[1]), d.nullable(entryOrigin)(value[2])];
          })(raw);
        } catch {
          throw conflict("Update m4code on this desktop to continue this conversation.");
        }
      });
      const result = yield* sql(() =>
        db.transaction(() => {
          const retried = existing();
          if (retried !== null) return retried;
          const current = load();
          const settings = host.settings.current;
          const harness = enabledHarnessesList(settings).includes(current.source.harness)
            ? current.source.harness
            : settings.harness;
          const made = newThread(cwd ?? "", project?.id ?? null, harness);
          const thread = cwd === null ? { ...made, cwd: makeChatFolder(host, made.id) } : made;
          Object.assign(
            thread,
            startingOptions(settings, {
              harness,
              model: harness === current.source.harness ? current.source.model : null,
              effort: harness === current.source.harness ? current.source.effort : null,
              permission: null,
              parented: false,
              // One held to its project where it came from stays held here.
              projectOnly: sourceThread.projectOnly === true ? true : null,
            }),
            { title: sourceThread.title, worktree: info?.isWorktree === true ? cwd : null },
          );
          db.insertThread(thread);
          linkNow(thread.id, request.id);
          seedImportedHistory(
            db,
            thread.id,
            imported,
            row.hostName,
            `Continued from ${row.hostName}${project === null ? "" : ` in ${project.name}`}.`,
            { continuedFromReplica: { hostId: request.hostId, id: request.id, version: request.version } },
            thread.lastVisitedAt,
          );
          db.prepare("INSERT INTO continuations VALUES(?1,?2,?3,?4,?5)").run(
            request.hostId,
            request.id,
            request.version,
            key,
            thread.id,
          );
          return thread;
        }),
      );
      host.live.publishNew(result);
      return { thread: result };
    });
  const area: Area = (_client, method, params) =>
    Effect.gen(function* () {
      switch (method) {
        case "replicas.list":
          return yield* inventory(yield* read(params, (p) => d.required(p, "known", heads)));
        case "replicas.snapshot":
          return yield* snapshot(
            text(at(params, "id")) ?? "",
            typeof at(params, "version") === "number" ? d.i64(at(params, "version")) : 0,
          );
        case "replicas.block":
          return yield* sql(() => blockNow(text(at(params, "hash")) ?? ""));
        case "replicas.missing": {
          const hashes = yield* read(params, (p) => d.required(p, "blocks", d.array(d.string)));
          return yield* sql(() =>
            hashes.filter((hash) => db.prepare("SELECT 1 FROM session_blocks WHERE hash=?1").get(hash) === undefined),
          );
        }
        case "replicas.upload":
          yield* upload(text(at(params, "hash")) ?? "", text(at(params, "data")) ?? "");
          return null;
        case "replicas.apply":
          return yield* apply(yield* read(params, decodeBatch));
        case "replicas.continue":
          return yield* resume(
            yield* read(params, (p) => ({
              hostId: d.required(p, "hostId", d.string),
              id: d.required(p, "id", d.string),
              version: d.required(p, "version", d.i64),
              projectId: d.required(p, "projectId", d.nullable(d.string)),
              confirmed: d.optional(p, "confirmed", d.boolean, false),
            })),
          );
        default:
          return yield* refuse("bad_request", "Unknown replication method.");
      }
    });
  const peerRead = (sender: string, body: unknown): Effect.Effect<unknown, RpcError> =>
    Effect.gen(function* () {
      const refusal = versionRefusal(body);
      if (refusal !== null) return yield* refusal;
      switch (at(body, "method")) {
        case "list":
          {
          const { known, snoozes } = yield* read(body, (p) => ({
            known: d.required(p, "known", heads),
            snoozes: d.optional(p, "snoozes", d.boolean, false),
          }));
          return yield* inventory(known, sender, snoozes);
        }
        case "snapshot":
          return yield* snapshot(
            text(at(body, "id")) ?? "",
            typeof at(body, "version") === "number" ? d.i64(at(body, "version")) : 0,
          );
        case "block":
          return yield* sql(() => {
            const row = db
              .prepare(
                "SELECT b.data FROM session_blocks b WHERE b.hash=?1 AND EXISTS(SELECT 1 FROM session_versions sv,json_each(sv.checkpoint,'$.blocks') j WHERE sv.checkpoint IS NOT NULL AND j.value=b.hash)",
              )
              .get(text(at(body, "hash")) ?? "");
            if (row === undefined) throw refuse("failed", "Query returned no rows");
            return d.string(row["data"]);
          });
        default:
          return yield* conflict("Unknown session request.");
      }
    });
  const inFlight = new Set<string>();
  const failedPulls = new Map<string, number>();
  const limits = needs.limits ?? CONTROLLED_LIMITS;
  /** Blocks fetched from each controlled computer since `since`, whether or not their session was stored in the end. */
  const fetched = new Map<string, { since: number; blocks: number }>();
  /** The rows of a controlled computer that fit beside those `held`, in place of the ones they update. */
  const fitting = (rows: readonly Replica[], held: readonly Replica[]): Replica[] => {
    const size = ({ checkpoint: _cp, ...row }: Replica) => Buffer.byteLength(JSON.stringify(row));
    const sizes = new Map(held.map((row) => [row.id, size(row)]));
    let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    return rows.filter((row) => {
      const bytes = size(row);
      const grows = bytes - (sizes.get(row.id) ?? 0);
      if (bytes > limits.rowBytes || (grows > 0 && total + grows > limits.rowsBytes)) return false;
      sizes.set(row.id, bytes);
      total += grows;
      return true;
    });
  };
  const pull = (peer: StoredPeer): Effect.Effect<void, RpcError> =>
    Effect.gen(function* () {
      const transport = needs.transport;
      if (transport === undefined) return yield* refuse("failed", "Session replication transport is not configured.");
      const fetch = (body: object) =>
        transport
          .request("POST", `${peer.address}/session-sync/v2`, peer.token, { ...body, protocolVersion: 2 })
          .pipe(Effect.mapError((e) => refuse("failed", e.message)));
      const held = yield* sql(() =>
        db
          .prepare("SELECT data FROM session_replicas WHERE owner=?1")
          .all(peer.hostId)
          .map((row) => replica(JSON.parse(d.string(row["data"])))),
      );
      const known: Record<string, Record<string, readonly [number, number]>> = {};
      // One whose last transfer did not finish is asked for again.
      for (const row of held)
        if (row.summary === null || isBusy(row.summary.status) || (row.checkpoint?.version ?? 0) === row.contentVersion) {
          known[peer.hostId] ??= {};
          known[peer.hostId]![row.id] = [row.version, row.checkpoint?.version ?? 0];
        }
      const incoming = yield* fetch({ method: "list", known, snoozes: true }).pipe(Effect.flatMap((raw) => sql(() => decodeBatch(raw))));
      if (db.peer(peer.hostId)?.token !== peer.token) return;
      // A controlled peer may show its own sessions, but its close changes, and its claim to continue a session of this
      // host's (which deletes it here), are its word against this host's own.
      const controlledPeer = network.accessOf(peer.hostId) === "controlled";
      const own = (incoming.rows ?? [])
        .filter((row) => row.hostId === peer.hostId)
        .map(({ continuedFrom, ...row }) => (controlledPeer || continuedFrom === undefined ? row : { ...row, continuedFrom }));
      const rows = controlledPeer ? fitting(own, held) : own;
      const kept = new Set(controlledPeer ? held.flatMap((row) => row.checkpoint?.blocks ?? []) : []);
      const mayFetch = (): boolean => {
        if (!controlledPeer) return true;
        const last = fetched.get(peer.hostId);
        const hour = last !== undefined && Date.now() - last.since < 3_600_000 ? last : { since: Date.now(), blocks: 0 };
        if (kept.size >= limits.blocks || hour.blocks >= limits.blocks) return false;
        fetched.set(peer.hostId, { ...hour, blocks: hour.blocks + 1 });
        return true;
      };
      const snapshots = rows.filter((row) => row.summary !== null && !isBusy(row.summary.status)).map((row) => ({ ...row }));
      yield* apply({
        rows: rows.map(({ checkpoint: _cp, ...row }) => row),
        changes: controlledPeer ? [] : (incoming.changes ?? []).filter((edit) => edit.hostId === host.environmentId),
      });
      let attempts = 0;
      for (const row of snapshots.sort((a, b) => (b.summary?.lastActivity ?? 0) - (a.summary?.lastActivity ?? 0))) {
        if (db.peer(peer.hostId)?.token !== peer.token) break;
        const key = `${peer.hostId}\0${row.id}`;
        if (failedPulls.get(key) === row.contentVersion) continue;
        const transfer = Effect.gen(function* () {
          const cp =
            row.checkpoint?.version === row.contentVersion
              ? row.checkpoint
              : yield* fetch({ method: "snapshot", id: row.id, version: row.contentVersion }).pipe(
                  Effect.flatMap((raw) => sql(() => checkpoint(raw))),
                );
          for (const hash of cp.blocks) {
            if (db.prepare("SELECT 1 FROM session_blocks WHERE hash=?1").get(hash) !== undefined) continue;
            if (!mayFetch()) return yield* refuse("failed", "That computer has sent as much as is kept of it.");
            const data = yield* fetch({ method: "block", hash });
            yield* upload(hash, text(data) ?? "", false);
            kept.add(hash);
          }
          yield* apply({ rows: [{ ...row, checkpoint: cp }] });
          failedPulls.delete(key);
        }).pipe(
          Effect.catch((e) =>
            Effect.sync(() => {
              if (e.message.toLowerCase().includes("limit")) failedPulls.set(key, row.contentVersion);
            }),
          ),
        );
        yield* transfer;
        if (++attempts === 8) break;
      }
    });
  const schedulePull = (peer: StoredPeer): void => {
    if (inFlight.has(peer.hostId)) return;
    inFlight.add(peer.hostId);
    host.fork(
      pull(peer).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            inFlight.delete(peer.hostId);
          }),
        ),
      ),
    );
  };
  const peerHttp = (caller: Identity, body: unknown): Effect.Effect<PeerAnswer> =>
    Effect.gen(function* () {
      const refusal = versionRefusal(body);
      if (refusal !== null) return { status: 400, body: { error: refusal.message } };
      // A controller's token carries the controlled host's own calls without a peer row (rule 10).
      const sender =
        caller.device === null
          ? null
          : (db.peers().find((p) => p.returnDeviceId === caller.device)?.hostId ?? db.hostOfDevice(caller.device));
      if (!caller.scopes.includes("orchestrate") || sender === null) return { status: 403, body: null };
      if (!network.trusts(sender)) return { status: 403, body: null };
      const reply = yield* peerRead(sender, body);
      return { status: 200, body: reply };
    }).pipe(Effect.catch((e) => Effect.succeed({ status: 400, body: { error: e.message } })));
  return {
    area,
    inventory,
    snapshot,
    apply,
    upload,
    block: (hash: string) => sql(() => blockNow(hash)),
    continue: resume,
    peerRead,
    peerHttp,
    pull,
    schedulePull,
  };
}
