import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vite-plus/test";

import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { Db } from "./db.ts";
import { devicesEpoch, type PushSubscription } from "./devices.ts";
import { MAX_ATTACHED_GITHUB } from "./github.ts";
import { MIGRATIONS } from "./migrations.ts";
import { excerptAround } from "./search.ts";
import { nowMs, uuidV7 } from "./store.ts";

const folder = mkdtempSync(join(tmpdir(), "m4code store "));
const opened: Db[] = [];
let next = 0;
const path = (): string => join(folder, `${next++}`, "state.sqlite");
function open(at = path()): Db {
  const db = Db.open(at);
  opened.push(db);
  return db;
}
const memory = (): Db => open(":memory:");

afterAll(() => {
  for (const db of opened) if (db.connection.isOpen) db.close();
  rmSync(folder, { recursive: true, force: true });
});

const thread = (fields: Partial<ThreadSummary> & { id: string }): ThreadSummary => Object.assign({ id: "" }, BLANK, fields);

const BLANK = {
  projectId: null,
  cwd: "/w",
  title: "",
  harness: "claude",
  model: null,
  effort: null,
  permission: null,
  status: "stopped",
  statusReason: null,
  createdAt: 0,
  lastActivity: 0,
  lastVisitedAt: null,
  snoozedUntil: null,
  pinnedAt: null,
  closedAt: null,
  parentId: null,
  side: false,
  worktree: null,
  tokens: 0,
  costUsd: null,
  context: null,
  position: null,
  native: false,
} as const;

const queued = (id: string, createdAt: number, extra: Partial<QueuedMessage> = {}): QueuedMessage => ({
  id,
  text: id,
  attachments: [],
  createdAt,
  ...extra,
});

const enumerate = (entries: readonly Entry[]) => entries.map((entry, at) => [at, entry] as const);

describe("opening", () => {
  it("sets the pragmas the Rust host set", () => {
    const db = open();
    const pragma = (name: string) => Object.values(db.connection.prepare(`PRAGMA ${name}`).get()!)[0];
    expect([pragma("journal_mode"), pragma("synchronous"), pragma("busy_timeout"), pragma("foreign_keys")]).toEqual(["wal", 1, 5000, 1]);
  });

  // The fingerprint of every name and statement, taken from the Rust list: a released migration is never edited. A new
  // one changes it, and then the value here is replaced.
  it("keeps the migrations as they were released", () => {
    const all = MIGRATIONS.map(([name, sql]) => `${name}\0${sql}`).join("\0");
    expect([MIGRATIONS.length, createHash("sha256").update(all).digest("hex")]).toEqual([24, "68d5105e976f5b5f999969f8cddf5a464886b252497c00fb13afaa65b6095494"]);
  });

  it("records each migration once, and opening again adds none", () => {
    const at = path();
    open(at).close();
    const rows = open(at).connection.prepare("SELECT ordinal, name FROM migrations ORDER BY ordinal").all();
    expect(rows.map((r) => r["name"])).toEqual(MIGRATIONS.map(([name]) => name));
    expect(rows.map((r) => r["ordinal"])).toEqual(MIGRATIONS.map((_, i) => i + 1));
  });

  it("refuses a reordered ledger", () => {
    const at = path();
    open(at).close();
    const other = new DatabaseSync(at);
    other.exec("UPDATE migrations SET name = 'something_else' WHERE ordinal = 1");
    other.close();
    expect(() => Db.open(at)).toThrow(
      "The database's migration 1 is something_else, but this build's is 0001_initial. Refusing to open it.",
    );
  });

  it("refuses a newer database", () => {
    const at = path();
    open(at).close();
    const other = new DatabaseSync(at);
    other.exec("INSERT INTO migrations VALUES (99, '0099_future', 0)");
    other.close();
    expect(() => Db.open(at)).toThrow("The database was written by a newer m4code (migration 0099_future). Update m4code to open it.");
  });

  it("says which file it could not open", () => {
    expect(() => Db.open(folder)).toThrow(`Could not open ${folder}: `);
  });

  /** A database with the first `count` migrations applied, as an older build left it. */
  function older(count: number, rows: string): string {
    const at = join(mkdtempSync(join(folder, "older-")), "state.sqlite");
    const raw = new DatabaseSync(at);
    raw.exec("CREATE TABLE migrations (ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const [index, [name, sql]] of MIGRATIONS.slice(0, count).entries()) {
      raw.exec(sql);
      raw.prepare("INSERT INTO migrations VALUES (?, ?, 0)").run(index + 1, name);
    }
    raw.exec(rows);
    raw.close();
    return at;
  }

  it("moves handoffs waiting at an update into the queue", () => {
    const at = older(
      19,
      `INSERT INTO queued_messages (id, thread_id, text, created_at) VALUES ('q', 't', 'plain', 1);
       INSERT INTO pending_handoffs (id, thread_id, message, target) VALUES ('h', 't',
         '{"id":"h","text":"over to you","attachments":["a"],"createdAt":5}', '{"harness":"codex","model":"m","effort":null}');`,
    );
    expect(open(at).queued("t")).toEqual([
      { id: "q", text: "plain", attachments: [], createdAt: 1 },
      { id: "h", text: "over to you", attachments: ["a"], createdAt: 5, handoff: { harness: "codex", model: "m", effort: null } },
    ]);
  }, 60_000);

  it("keeps old rows and rewrites replicas when closing replaces archiving", () => {
    const at = older(
      18,
      `INSERT INTO threads (id, cwd, title, harness, status, created_at, last_activity, archived_at)
         VALUES ('t', '/w', 'Old', 'claude', 'closed', 1, 2, 42);
       INSERT INTO settings_kv (scope, path, value) VALUES
         ('environment', 'settings', '{"auto_archive_github":false}'), ('sync', 'auto_archive_github', '{"value":false}');
       INSERT INTO archive_changes (owner, id, data) VALUES ('peer', 't', '{"id":"t","archivedAt":42}');
       INSERT INTO session_replicas (owner, id, data) VALUES
         ('peer', 't', '{"summary":{"id":"t","status":"closed","archivedAt":42},"decision":{"archivedAt":null}}');
       UPDATE session_versions SET decision = '{"id":"t","archivedAt":42}' WHERE id = 't';`,
    );
    const db = open(at);
    expect(db.thread("t")).toMatchObject({ closedAt: 42, status: "stopped" });
    expect(db.setting("environment", "settings")).toEqual({ auto_close_github: false });
    expect(db.setting("sync", "auto_close_github")).not.toBeNull();
    expect(db.setting("sync", "auto_archive_github")).toBeNull();
    const data = (sql: string) => JSON.parse(db.connection.prepare(sql).get()!["data"] as string) as unknown;
    expect(data("SELECT data FROM close_changes")).toEqual({ id: "t", closedAt: 42 });
    expect(data("SELECT decision AS data FROM session_versions WHERE id = 't'")).toEqual({ id: "t", closedAt: 42 });
    expect(data("SELECT data FROM session_replicas")).toEqual({
      summary: { id: "t", status: "stopped", closedAt: 42 },
      decision: { closedAt: null },
    });
    const triggers = db.connection
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('github_closed','session_updated','session_guard','forget_replicas')",
      )
      .get()!;
    expect(triggers["n"]).toBe(4);
    db.connection.exec("INSERT INTO threads (id, cwd, title, harness, created_at, last_activity) VALUES ('new', '/w', 'New', 'claude', 1, 1)");
    expect(db.thread("new")?.status).toBe("stopped");
  });
});

describe("transactions", () => {
  it("rolls everything back when a part throws, nested ones included", () => {
    const db = memory();
    expect(() =>
      db.transaction(() => {
        db.insertThread(thread({ id: "a" }));
        db.transaction(() => db.saveEntries("a", [[0, { User: "hi" }]], 1));
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect([db.thread("a"), db.entries("a")]).toEqual([null, []]);
  });

  it("leaves no event when a command cannot be recorded", () => {
    const db = memory();
    db.connection.exec("DROP TABLE command_receipts");
    expect(() => db.commitCommand("c", null, "k", null, null)).toThrow("command_receipts");
    expect(db.connection.prepare("SELECT COUNT(*) AS n FROM events").get()!["n"]).toBe(0);
  });
});

describe("commands", () => {
  it("run once per id, and a retry returns the result", () => {
    const db = memory();
    expect(db.claimCommand("c1", "t1")).toBe(true);
    expect(db.claimCommand("c1", "t1")).toBe(false);
    expect(db.receipt("c1")).toBeNull();
    const first = db.commitCommand("c1", "t1", "thread.renamed", { title: "a" }, { ok: 1 });
    expect(db.receipt("c1")).toEqual([first, { ok: 1 }]);
    expect(db.claimCommand("c1", "t1")).toBe(false);
    db.releaseCommand("c1");
    expect(db.receipt("c1")).toEqual([first, { ok: 1 }]);
  });

  it("count events per stream", () => {
    const db = memory();
    db.commitCommand("a", "t", "k", 1, 1);
    db.commitCommand("b", null, "k", 1, 1);
    db.commitCommand("c", "t", "k", 1, 1);
    expect(db.connection.prepare("SELECT stream, stream_version FROM events ORDER BY sequence").all().map((r) => Object.values(r))).toEqual([
      ["thread:t", 1],
      ["workspace", 1],
      ["thread:t", 2],
    ]);
  });

  it("prune old results about no thread, and release open claims", () => {
    const db = memory();
    for (const [id, of] of [["free", null], ["owned", "t"]] as const) {
      expect(db.claimCommand(id, of)).toBe(true);
      db.commitCommand(id, of, "k", null, 1);
    }
    db.claimCommand("open", null);
    db.pruneReceipts(nowMs() + 1);
    expect([db.receipt("free"), db.receipt("owned") !== null, db.claimCommand("open", null)]).toEqual([null, true, false]);
    db.releaseAllCommands();
    expect([db.claimCommand("open", null), db.receipt("owned") !== null]).toEqual([true, true]);
  });

  it("free a claim whose call failed", () => {
    const db = memory();
    db.claimCommand("c", null);
    db.releaseCommand("c");
    expect(db.claimCommand("c", null)).toBe(true);
  });
});

describe("projects", () => {
  it("are added once per path, in order, and changed a column at a time", () => {
    const db = memory();
    const a = db.addProject("/b", "B", false);
    const b = db.addProject("/a", "A", true);
    expect(db.addProject("/b", "again", true)).toBe(a);
    expect(db.projects().map((p) => [p.id, p.name, p.trusted, p.branch, p.remote])).toEqual([
      [a, "B", false, null, null],
      [b, "A", true, null, null],
    ]);
    db.setProject(a, null, true);
    db.setProject(b, "A2", null);
    expect(db.projects().map((p) => [p.name, p.trusted])).toEqual([["B", true], ["A2", true]]);
    db.setProject(b, null, false);
    db.removeProject(a);
    expect(db.projects().map((p) => [p.name, p.trusted])).toEqual([["A2", false]]);
  });
});

describe("threads", () => {
  it("round trip with the wire shape, newest activity first", () => {
    const db = memory();
    const full = thread({
      id: "full",
      projectId: "p",
      title: "T",
      harness: "codex",
      model: "m",
      effort: "high",
      permission: "full-access",
      status: "idle",
      createdAt: 1,
      lastActivity: 5,
      parentId: "x",
      side: true,
      worktree: "/wt",
      native: true,
    });
    db.insertThread(thread({ id: "plain", lastActivity: 9 }));
    db.insertThread(full);
    expect(db.threads()).toEqual([thread({ id: "plain", lastActivity: 9 }), full]);
    expect(Object.keys(db.thread("full")!)).toEqual(Object.keys(thread({ id: "" })));
    expect(() => db.insertThread(full)).toThrow("UNIQUE");
  });

  it("read older and unknown names as serde did", () => {
    const db = memory();
    db.insertThread(thread({ id: "t" }));
    db.connection.exec("UPDATE threads SET harness = 'later', status = 'later', permission = 'plan' WHERE id = 't'");
    expect(db.thread("t")).toMatchObject({ harness: "claude", status: "stopped", permission: "read-only" });
  });

  it("write only their own columns", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", title: "New session", status: "idle" }));
    expect(db.setStatus("t", "working", "running", false)).toBe(true);
    db.setStamp("t", "pinned", 7);
    expect(db.setTitleIf("t", "New session", "a better name")).toBe(true);
    db.addUsage("t", 30, 0.5);
    db.addUsage("t", 12, null);
    db.setContext("t", { used: 400, size: 800 });
    db.touchActivity("t", 99);
    db.setOptions("t", "m", null, "auto");
    db.setOptions("t", null, "low", null);
    expect(db.thread("t")).toMatchObject({
      status: "working",
      statusReason: "running",
      pinnedAt: 7,
      title: "a better name",
      tokens: 42,
      costUsd: 0.5,
      context: { used: 400, size: 800 },
      lastActivity: 99,
      closedAt: null,
      model: "m",
      effort: "low",
      permission: "auto",
    });
    db.setHarness("t", "codex", null, null);
    db.setStamp("t", "position", 3);
    db.setStamp("t", "visited", 4);
    db.setFolder("t", "/x", "/x");
    expect(db.thread("t")).toMatchObject({ harness: "codex", model: null, effort: null, position: 3, lastVisitedAt: 4, cwd: "/x" });
    expect(db.setStamp("missing", "pinned", 1)).toBe(false);
  });

  it("do not let a generated title undo a rename", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", title: "New session" }));
    expect(db.setTitleIf("t", "New session", "the cut")).toBe(true);
    expect(db.setTitle("t", "my own name")).toBe(true);
    expect(db.setTitleIf("t", "the cut", "the model's name")).toBe(false);
    expect(db.thread("t")?.title).toBe("my own name");
  });

  it("wake from a snooze and reopen when a turn starts, and only then", () => {
    const db = memory();
    db.insertThread(thread({ id: "t" }));
    db.setStamp("t", "snoozed", 5000);
    db.setStamp("t", "closed", 4000);
    db.setStatus("t", "idle", null, false);
    expect(db.thread("t")).toMatchObject({ snoozedUntil: 5000, closedAt: 4000 });
    db.setStatus("t", "working", null, true);
    expect(db.thread("t")).toMatchObject({ snoozedUntil: null, closedAt: null });
  });

  it("remember a limit reset only while limited, and resume it once", () => {
    const db = memory();
    db.insertThread(thread({ id: "t" }));
    db.rememberLimitReset("t", 5);
    expect(db.limitReset("t")).toBeNull();
    db.setStatus("t", "limited", "spent", false);
    db.rememberLimitReset("t", 5);
    expect(db.limitReset("t")).toBe(5);
    db.setStamp("t", "closed", 1);
    expect(db.claimLimitResume("t")).toBe(false);
    db.setStamp("t", "closed", null);
    expect(db.claimLimitResume("t")).toBe(true);
    expect(db.claimLimitResume("t")).toBe(false);
    expect([db.limitReset("t"), db.thread("t")?.status]).toEqual([null, "idle"]);
  });

  it("list recent top-level sessions, closed ones too", () => {
    const db = memory();
    db.insertThread(thread({ id: "active", lastActivity: 30 }));
    db.insertThread(thread({ id: "closed", lastActivity: 20 }));
    db.setStamp("closed", "closed", 50);
    db.insertThread(thread({ id: "child", lastActivity: 40, parentId: "active" }));
    expect(db.recentThreads(10).map((t) => t.id)).toEqual(["active", "closed"]);
    expect(db.recentThreads(1).map((t) => t.id)).toEqual(["active"]);
  });

  it("take their rows with them when deleted", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", title: "x" }));
    db.saveEntries("t", [[0, { User: "hi" }]], 1);
    db.commitCommand("c", "t", "k", null, null);
    db.enqueue("t", queued("q", 1));
    db.linkSessions("t", "u");
    db.deleteThread("t");
    expect([db.thread("t"), db.entries("t"), db.receipt("c"), db.queued("t"), db.linkedSessions("u")]).toEqual([null, [], null, [], []]);
  });

  it("keep each writer's metadata keys, and only write a change", () => {
    const db = memory();
    db.insertThread(thread({ id: "t" }));
    for (const key of ["a", "b", "a"]) db.updateThreadMeta("t", (meta) => (meta[key] = ((meta[key] as number) ?? 0) + 1));
    expect(db.threadMeta("t")).toEqual({ a: 2, b: 1 });
    const version = () => db.connection.prepare("SELECT total_changes() AS n").get()!["n"];
    const before = version();
    expect(db.updateThreadMeta("t", (meta) => meta["a"])).toBe(2);
    expect(version()).toBe(before);
    expect(db.threadMeta("missing")).toEqual({});
    db.setSessionId("t", "s");
    expect(db.sessionId("t")).toBe("s");
  });

  it("claim a cleanup once everything attached was seen open and then closed", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", status: "idle" }));
    db.attachGithub("t", { pull: true, number: 1, state: "open" });
    expect(db.advanceCleanup("t", null, "ready")).toBe(false);
    db.setGithubStatus("t", null, true, 1, "x", "merged");
    db.enqueue("t", queued("q", 1));
    expect(db.advanceCleanup("t", null, "ready")).toBe(false);
    db.setQueued("q", "sent", null);
    expect(db.advanceCleanup("t", null, "ready")).toBe(true);
    expect(db.advanceCleanup("t", null, "ready")).toBe(false);
    expect(db.githubCleanup("t")).toBe("ready");
    expect(db.advanceCleanup("t", "ready", "done")).toBe(true);
    expect(db.thread("t")?.closedAt).toBeGreaterThan(0);
    // An item that was already closed when attached never closes a session on its own.
    db.insertThread(thread({ id: "late", status: "idle" }));
    db.attachGithub("late", { pull: true, number: 2, state: "closed" });
    expect(db.advanceCleanup("late", null, "ready")).toBe(false);
  });
});

describe("attached GitHub items", () => {
  it("deduplicate, update, detach and cap", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", status: "idle" }));
    const issue: AttachedGithub = { pull: false, number: 5 };
    expect(db.attachGithub("t", issue)).toBe(true);
    expect(db.attachGithub("t", issue)).toBe(false);
    expect(db.attachGithub("t", { pull: true, number: 5 })).toBe(true);
    expect(db.attachGithub("t", { repo: "Org/Repo", pull: false, number: 5 })).toBe(true);
    expect(db.attachGithub("t", { repo: "org/repo", pull: false, number: 5 })).toBe(false);
    expect(db.setGithubStatus("t", null, false, 5, "Fix build", "open")).toBe(true);
    expect(db.setGithubStatus("t", null, false, 5, "Fix build", "open")).toBe(false);
    expect(db.setGithubStatus("t", null, false, 5, "Fix build", "closed")).toBe(true);
    expect(db.detachGithub("t", "org/repo", false, 5)).toBe(true);
    expect(db.attachedGithub("t")).toEqual([
      { pull: false, number: 5, title: "Fix build", state: "closed" },
      { pull: true, number: 5 },
    ]);
    for (let n = 10; n < 35; n++) db.attachGithub("t", { pull: false, number: n });
    const items = db.attachedGithub("t");
    expect(items.length).toBe(MAX_ATTACHED_GITHUB);
    expect([items[0]!.number, items.at(-1)!.number]).toEqual([15, 34]);
    db.insertThread(thread({ id: "a", cwd: "/a" }));
    db.attachGithub("a", { repo: "o/r", pull: true, number: 1 });
    expect(db.threadsWithAttachedGithub().map(([id, cwd, list]) => [id, cwd, list.length])).toEqual([
      ["a", "/a", 1],
      ["t", "/w", 20],
    ]);
    db.deleteThread("t");
    expect(db.attachedGithub("t")).toEqual([]);
  });
});

describe("links", () => {
  it("are one per pair, both ways, oldest first", () => {
    const db = memory();
    expect(db.linkSessions("b", "a")).toBe(true);
    expect(db.linkSessions("a", "b")).toBe(false);
    expect([db.linkSessions("a", "a"), db.linkSessions("", "a")]).toEqual([false, false]);
    db.connection.exec("UPDATE thread_links SET created_at = 1");
    db.linkSessions("c", "a");
    expect(db.linkedSessions("a")).toEqual(["b", "c"]);
    expect([db.unlinkSessions("b", "a"), db.unlinkSessions("b", "a")]).toEqual([true, false]);
    expect(db.linkedSessions("a")).toEqual(["c"]);
  });
});

describe("conversation", () => {
  it("round trips and truncates", () => {
    const db = memory();
    const entries: Entry[] = [{ User: "hi" }, { Agent: "hello" }, { Agent: "more" }];
    db.saveEntries("t", enumerate(entries), 3);
    expect(db.entries("t")).toEqual(entries);
    db.saveEntries("t", [[1, { Agent: "changed" }]], 2);
    expect(db.entries("t")).toEqual([{ User: "hi" }, { Agent: "changed" }]);
    expect(db.entryTimestamps("t").every((at) => at !== null && at > 0)).toBe(true);
  });

  it("keeps a legacy review notice at its place, so appends do not overwrite later entries", () => {
    const db = memory();
    db.insertThread(thread({ id: "t" }));
    const items = [
      [0, '{"User":"first"}'],
      [1, '{"Notice":{"text":"Completion review: approved.","error":false,"event":{"kind":"Review","active":false},"threadId":"child"}}'],
      [2, '{"Agent":"second"}'],
    ] as const;
    for (const [position, item] of items) {
      db.connection
        .prepare("INSERT INTO thread_items (thread_id, position, item, created_at) VALUES (?1, ?2, ?3, 1)")
        .run("t", position, item);
    }
    const loaded = db.threadEntries("t");
    expect(loaded.entries).toEqual([
      { User: "first" },
      { Notice: { text: "Completion review: approved.", error: false, threadId: "child" } },
      { Agent: "second" },
    ]);
    expect([loaded.timestamps, loaded.origins]).toEqual([[1, 1, 1], [null, null, null]]);
    db.saveEntries("t", [[loaded.entries.length, { Agent: "appended" }]], loaded.entries.length + 1);
    expect(db.entries("t")).toEqual([
      { User: "first" },
      { Notice: { text: "Completion review: approved.", error: false, threadId: "child" } },
      { Agent: "second" },
      { Agent: "appended" },
    ]);
  });

  it("writes the bytes serde wrote, whatever order the fields were set in", () => {
    const db = memory();
    const entries = [
      { Notice: { threadId: "c", error: false, text: "n", event: null } },
      {
        Tool: {
          locations: [["/a", null], ["/b", 3]],
          content: [{ Diff: { new: "x", path: "/a" } }, { Image: { data: "", mime: "image/png" } }],
          status: "Done",
          kind: "edit",
          title: "Edit",
          id: "1",
          details: { terminal_running: false },
          background: false,
        },
      },
      { Tool: { id: "2", title: "Run", kind: "execute", status: "Running", content: [{ Text: "o" }], locations: [], child_thread_id: "c", background: true, details: { exit_code: 1 } } },
    ] as unknown as Entry[];
    db.saveEntries("t", enumerate(entries), 3);
    expect(db.connection.prepare("SELECT item FROM thread_items ORDER BY position").all().map((r) => r["item"])).toEqual([
      '{"Notice":{"text":"n","error":false,"threadId":"c"}}',
      '{"Tool":{"id":"1","title":"Edit","kind":"edit","status":"Done","content":[{"Diff":{"path":"/a","old":null,"new":"x"}},{"Image":{"mime":"image/png","data":""}}],"locations":[["/a",null],["/b",3]],"subagent":null}}',
      '{"Tool":{"id":"2","title":"Run","kind":"execute","status":"Running","content":[{"Text":"o"}],"locations":[],"subagent":null,"child_thread_id":"c","background":true,"details":{"command":null,"stdout":null,"stderr":null,"output":null,"elapsed_ms":null,"exit_code":1,"terminal_running":false,"end_line":null,"server":null,"request":null,"response":null}}}',
    ]);
  });

  it("leaves out rows it cannot read", () => {
    const db = memory();
    db.saveEntries("t", [[0, { User: "a" }]], 1);
    db.connection.exec(
      `INSERT INTO thread_items (thread_id, position, item) VALUES ('t', 1, 'not json'), ('t', 2, '{"Later":1}'), ('t', 3, '{"Thought":"b"}')`,
    );
    expect(db.entries("t")).toEqual([{ User: "a" }, { Thought: "b" }]);
  });

  it("keeps logical array indexes after unreadable rows in entriesFrom and lastUserIndex", () => {
    const db = memory();
    db.connection.exec(
      `INSERT INTO thread_items (thread_id, position, item) VALUES
        ('t', 0, '{"User":"start"}'), ('t', 1, 'not json'), ('t', 2, '{"Agent":"two"}'),
        ('t', 3, '{"Later":1}'), ('t', 4, '{"User":"last"}'), ('t', 5, '{"Agent":"tail"}')`,
    );
    expect(db.entries("t")).toEqual([{ User: "start" }, { Agent: "two" }, { User: "last" }, { Agent: "tail" }]);
    expect(db.entriesFrom("t", 0)).toEqual(db.entries("t"));
    expect(db.entriesFrom("t", 2)).toEqual([{ User: "last" }, { Agent: "tail" }]);
    expect(db.entriesFrom("t", 3)).toEqual([{ Agent: "tail" }]);
    expect(db.lastUserIndex("t")).toBe(2);
  });

  it("does not trust the SQL shape check for malformed tool content", () => {
    const db = memory();
    db.connection.exec(
      `INSERT INTO thread_items (thread_id, position, item) VALUES
        ('t', 0, '{"Tool":{"id":"1","title":"T","kind":"read","status":"Done","content":[{"Diff":{"path":"a"}}],"locations":[]}}'),
        ('t', 1, '{"Tool":{"id":"2","title":"T","kind":"read","status":"Done","content":[{"Audio":{}}],"locations":[]}}'),
        ('t', 2, '{"Tool":{"id":"3","title":"T","kind":"read","status":"Done","content":[{"Text":null}],"locations":[]}}'),
        ('t', 3, '{"User":"start"}'), ('t', 4, '{"Agent":"tail"}')`,
    );
    expect(db.entries("t")).toEqual([{ User: "start" }, { Agent: "tail" }]);
    expect(db.entriesFrom("t", 1)).toEqual([{ Agent: "tail" }]);
    expect(db.lastUserIndex("t")).toBe(0);
  });

  it("throws on SQL errors from claimCommand instead of reporting a conflict", () => {
    const db = memory();
    expect(db.claimCommand("cmd-1", null)).toBe(true);
    expect(db.claimCommand("cmd-1", null)).toBe(false);
    db.connection.exec("DROP TABLE command_receipts");
    expect(() => db.claimCommand("cmd-2", null)).toThrow();
  });

  it("keeps how an entry arrived, and its time, across later saves", () => {
    const db = memory();
    const entries: Entry[] = [{ User: "steered" }, { Agent: "ok" }];
    db.saveEntries("t", enumerate(entries), 2, new Map([[0, { kind: "steer" }]]));
    db.connection.exec("UPDATE thread_items SET created_at = 1");
    db.saveEntries("t", [[0, entries[0]!], [1, { Agent: "ok, more" }]], 2);
    expect(db.entryOrigins("t")).toEqual([{ kind: "steer" }, null]);
    expect(db.entryTimestamps("t")).toEqual([1, 1]);
    const origin: EntryOrigin = { kind: "session", id: "s", title: "Other" };
    db.enqueue("t", queued("q", 1, { origin }));
    expect(db.queued("t")).toEqual([queued("q", 1, { origin })]);
  });

  it("finds sessions holding every word, with a snippet", () => {
    const db = memory();
    db.insertThread(thread({ id: "t", lastActivity: 2 }));
    db.insertThread(thread({ id: "half", lastActivity: 1 }));
    db.insertThread(thread({ id: "child", parentId: "t" }));
    db.saveEntries("t", enumerate([{ User: "Alpha then BETA early" }, { Thought: "gamma" }, { Agent: "alpha and beta   late" }]), 3);
    db.saveEntries("half", [[0, { User: "alpha only" }]], 1);
    db.saveEntries("child", [[0, { User: "alpha beta" }]], 1);
    // Among entries with as many of the words, the oldest is the one shown.
    expect([...db.searchThreadSnippets(["alpha", "beta"])]).toEqual([["t", "Alpha then BETA early"]]);
    expect([...db.searchThreadSnippets(["gamma"])]).toEqual([]);
    expect([...db.searchThreadSnippets([])]).toEqual([]);
  });

  it("cuts a snippet around the hit, in characters", () => {
    const long = `${"a ".repeat(200)}needle ${"b ".repeat(200)}`;
    const cut = excerptAround(long, 400, 160);
    expect(cut.startsWith("…") && cut.endsWith("…") && cut.includes("needle")).toBe(true);
    expect(excerptAround("short   text\n", 0, 160)).toBe("short text");
    expect(excerptAround("😀".repeat(200), 0, 160)).toBe(`${"😀".repeat(160)}…`);
  });
});

describe("runs, checkpoints and usage", () => {
  it("keep a turn's place until a rewind cuts it off", () => {
    const db = memory();
    const first = db.startRun("t", "claude", null, null, null, 0);
    db.endRun(first, "completed", { in: 1 }, null);
    db.startRun("t", "claude", null, null, null, null);
    const second = db.startRun("t", "claude", null, null, null, 4);
    const spans = db.turnSpans("t");
    expect(spans.map((s) => s.entryIndex)).toEqual([0, 4]);
    expect([spans[0]!.endedAt !== null, spans[1]!.endedAt]).toEqual([true, null]);
    expect(db.interruptedRuns().map(([, id]) => id)).toEqual(["t", "t"]);
    db.unplaceRunsFrom("t", 4);
    expect(db.turnSpans("t").length).toBe(1);
    db.endRun(second, "failed", null, ["auth", "no"]);
    expect(db.connection.prepare("SELECT ordinal, error_class, usage_json FROM runs ORDER BY id").all().map((r) => Object.values(r))).toEqual([
      [1, null, '{"in":1}'],
      [2, null, null],
      [3, "auth", null],
    ]);
    db.addUsageSample("t", "claude", null, { input: 1, output: 2, cached: 3 }, null);
    expect(db.connection.prepare("SELECT input_tokens, output_tokens, cached_tokens FROM usage_samples").get()).toMatchObject({
      input_tokens: 1,
      output_tokens: 2,
      cached_tokens: 3,
    });
  });

  it("keep checkpoints per folder and drop the later ones", () => {
    const db = memory();
    const at = (ordinal: number) => ({ ordinal, gitRef: `refs/${ordinal}`, entryIndex: ordinal, createdAt: 1, prompt: "p" });
    db.addCheckpoint("t", "/r", at(2));
    db.addCheckpoint("t", "/r", at(1));
    expect(db.checkpoints("t")).toEqual([at(1), at(2)]);
    expect(db.checkpointRepo("t", 2)).toBe("/r");
    db.dropCheckpointsAfter("t", 1);
    expect([db.checkpoints("t").length, db.checkpointRepo("t", 2)]).toEqual([1, null]);
  });

  it("replace a harness's usage windows together, or not at all", () => {
    const db = memory();
    db.saveUsageWindow("codex", "old", "Old", 0.1, null, 300);
    db.saveUsageWindow("claude", "5h", "Five", null, 9, null);
    const fresh = { harness: "codex", id: "new", label: "New", usedPct: 50.5, resetsAt: 1, durationMins: 2, checkedAt: 3 };
    expect(() => db.replaceUsageWindows("codex", [fresh, fresh])).toThrow("UNIQUE");
    expect(db.usageWindows().map((w) => w.id).sort()).toEqual(["5h", "old"]);
    expect(db.usageWindows().find((w) => w.id === "old")?.usedPct).toBe(Math.fround(0.1));
    db.replaceUsageWindows("codex", [fresh]);
    expect(db.usageWindows().find((w) => w.harness === "codex")).toEqual(fresh);
  });
});

describe("queue", () => {
  it("puts follow-ups first, then by age, and promotes", () => {
    const db = memory();
    for (const [id, at] of [["a", 5], ["b", 6], ["c", 7]] as const) db.enqueue("t", queued(id, at));
    const ids = () => db.queued("t").map((m) => m.id);
    db.promoteQueued("t", "c");
    expect(ids()).toEqual(["c", "a", "b"]);
    db.enqueue("t", queued("s", 9, { origin: { kind: "steer" } }));
    db.enqueue("t", queued("n", 10, { origin: { kind: "answer" } }));
    expect(ids()).toEqual(["s", "n", "c", "a", "b"]);
  });

  it("updates where a message goes only while it waits", () => {
    const db = memory();
    db.enqueue("t", queued("q", 1));
    db.enqueue("t", queued("q", 2, { text: "other", origin: { kind: "steer" } }));
    expect(db.queued("t")).toEqual([queued("q", 1, { origin: { kind: "steer" } })]);
    db.setQueued("q", "sent", "edited");
    db.enqueue("t", queued("q", 1));
    expect([db.queuedState("q"), db.queuedState("never"), db.queued("t")]).toEqual(["sent", null, []]);
    expect(db.connection.prepare("SELECT text, origin FROM queued_messages").get()).toMatchObject({ text: "edited", origin: '{"kind":"steer"}' });
  });
});

describe("attachments", () => {
  it("stay with their entry until it is cut", () => {
    const db = memory();
    db.setEntryAttachments("t", 0, ["b", "a"]);
    db.setEntryAttachments("t", 4, ["c"]);
    expect(db.entryAttachments("t", 0)).toEqual(["b", "a"]);
    db.saveEntries("t", [], 4);
    expect([db.entryAttachments("t", 0).length, db.entryAttachments("t", 4).length]).toEqual([2, 0]);
  });

  it("are copied to a fork, which keeps them when the source is deleted", () => {
    const db = memory();
    for (const id of ["a", "b", "late"]) {
      db.addAttachment(id, `sha-${id}`, "a.png", "image/png", 1);
      expect(db.claimAttachment(id, "source")).toEqual([`sha-${id}`, "a.png", "image/png"]);
    }
    expect(db.claimAttachment("none", "source")).toBeNull();
    db.setEntryAttachments("source", 0, ["b", "a"]);
    db.setEntryAttachments("source", 4, ["late"]);
    db.copyEntryAttachments("source", "fork", 4);
    db.deleteThread("source");
    expect(db.entryAttachments("fork", 0).map((id) => db.attachmentSha(id))).toEqual(["sha-b", "sha-a"]);
    expect(db.entryAttachments("fork", 4)).toEqual([]);
  });

  it("keep what a queued message names past its expiry", () => {
    const db = memory();
    for (const id of ["queued", "loose"]) db.addAttachment(id, id, "a.png", "image/png", 1);
    db.connection.exec("UPDATE attachments SET expires_at = 0");
    db.enqueue("t", queued("q", 1, { attachments: ["queued"] }));
    expect(db.sweepAttachments()).toEqual(["queued"]);
  });
});

describe("settings table", () => {
  it("keeps JSON by scope and path", () => {
    const db = memory();
    db.setSetting("s", "b", { x: 1 });
    db.setSetting("s", "a", null);
    db.setSetting("s", "b", [2]);
    db.connection.exec("INSERT INTO settings_kv VALUES ('s', 'c', 'broken')");
    expect(db.setting("s", "b")).toEqual([2]);
    expect([db.setting("s", "c"), db.setting("s", "none")]).toEqual([null, null]);
    expect(db.settingsInScope("s")).toEqual([["a", null], ["b", [2]]]);
  });
});

describe("peers and devices", () => {
  const peer = {
    hostId: "h",
    hostName: "Desk",
    address: "http://a",
    token: "k",
    returnDeviceId: "d",
    lastReachedAt: null,
    lastError: null,
  };

  it("store a link and only update the one that was read", () => {
    const db = memory();
    db.upsertPeer(peer);
    expect(db.peer("h")).toEqual(peer);
    expect(db.updatePeerStatus({ ...peer, token: "other" }, null)).toBe(false);
    expect(db.updatePeerStatus({ ...peer, lastReachedAt: 7, lastError: "x" }, "http://b")).toBe(true);
    expect(db.peer("h")).toEqual({ ...peer, address: "http://b", lastReachedAt: 7, lastError: "x" });
    expect(db.connection.prepare("SELECT descriptor FROM peers").get()!["descriptor"]).toBe(
      '{"hostName":"Desk","returnDeviceId":"d","lastReachedAt":7,"lastError":"x"}',
    );
    db.moveReturnDevice("d", "e");
    expect(db.peers()[0]?.returnDeviceId).toBe("e");
    expect(db.removePeer("h")?.hostId).toBe("h");
    expect(db.removePeer("h")).toBeNull();
    db.upsertPeer({ ...peer, token: "" });
    expect(db.peers()).toEqual([]);
  });

  it("know a device by its token, and count revokes", () => {
    const db = memory();
    db.addDevice("d", "Safari", "hash", ["a", "b"], "p");
    db.addDevice("e", "Safari", "hash-e", [], null);
    expect(db.deviceFor("hash")).toEqual(["d", ["a", "b"]]);
    expect(db.deviceFor("hash-e")).toEqual(["e", []]);
    expect(db.deviceFor("nope")).toBeNull();
    expect(db.devicesOfPeer("Safari", "other")).toEqual(["e"]);
    db.setDeviceClient("d", "mobile", "client-1");
    db.setDeviceClient("d", null, null);
    expect(db.devices()[0]).toMatchObject({ clientKind: "mobile", clientId: "client-1", current: false, online: false, peerLink: false });
    expect(db.devices()[1]?.scopes).toEqual([""]);
    const before = devicesEpoch();
    db.revokeDevice("missing");
    expect(devicesEpoch()).toBe(before);
    db.revokeDevice("d");
    expect(devicesEpoch()).toBe(before + 1);
  });

  it("keep one push subscription per device, and never another's", () => {
    const db = memory();
    const subscription = (endpoint: string): PushSubscription => ({
      endpoint,
      p256dh: new Uint8Array(65).fill(4),
      auth: new Uint8Array(16).fill(1),
      vapidPrivate: new Uint8Array(32).fill(2),
      vapidPublic: new Uint8Array(65).fill(4),
    });
    db.addDevice("phone", "Phone", "hash-a", [], null);
    db.addDevice("tablet", "Tablet", "hash-b", [], null);
    db.savePushSubscription("phone", subscription("https://push.example/phone"));
    db.savePushSubscription("tablet", subscription("https://push.example/tablet"));
    db.removePushSubscriptionOf("tablet", "https://push.example/phone");
    db.savePushSubscription("tablet", { ...subscription("https://push.example/phone"), auth: new Uint8Array(16).fill(9) });
    // Nor change the keys the notices are encrypted with.
    expect(db.pushSubscriptions()).toEqual([subscription("https://push.example/phone")]);
    expect(db.connection.prepare("SELECT device_id FROM push_subscriptions").get()!["device_id"]).toBe("phone");
    db.savePushSubscription("tablet", subscription("https://push.example/tablet"));
    db.savePushSubscription("phone", subscription("https://push.example/phone-2"));
    db.savePushSubscription("phone", subscription("https://push.example/phone"));
    expect(db.pushSubscriptions().length).toBe(2);
    db.revokeDevice("phone");
    expect(db.pushSubscriptions()).toEqual([subscription("https://push.example/tablet")]);
    db.removePushSubscription("https://push.example/tablet");
    expect(db.pushSubscriptions()).toEqual([]);
  });
});

describe("ids", () => {
  it("sort in the order they were made", () => {
    const ids = Array.from({ length: 5000 }, uuidV7);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
