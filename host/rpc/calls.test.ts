import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { failure, refuse } from "../base/errors.ts";
import { OneShot } from "../base/one-shot.ts";
import { unsupported } from "../harness/capabilities.ts";
import type { Entry } from "@/protocol/Entry";
import { newCall } from "../harness/thread/entry.ts";
import { HANGS } from "../session/bench.ts";
import { queueStopped, setQueueStopped } from "../session/queue-state.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { structuredSummary } from "../threads/fresh.ts";
import { treeOf, isClosed } from "../threads/tree.ts";
import { scopeOf } from "./scopes.ts";

afterEach(closeTestHosts);

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
};
const NOTHING = { attachments: [], side: false, worktree: false };
const says = (threadId: string, text: string, rest: object = {}) => ({ threadId, text, attachments: [], steer: false, ...rest });
const git = (folder: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: folder, encoding: "utf8" }).trim();

describe("who may call what", () => {
  it("reading a page is reading, and what changes something or runs a program is not", () => {
    for (const method of ["harness.config", "harness.models", "platform.editors", "github.items", "git.status", "skills.list", "threads.get"]) expect([method, scopeOf(method)]).toEqual([method, "read"]);
    for (const method of ["github.change", "github.createIssue", "git.pull", "git.commit", "git.putFile", "skills.toggle", "message.send"]) expect([method, scopeOf(method)]).toEqual([method, "write"]);
    // A device with only `write` may write files; it must not be able to make the host run one of them. Unknown methods fail closed.
    for (const method of ["harness.set", "harness.setModels", "platform.openEditor", "platform.reveal", "settings.set", "devices.pair", "peers.link", "peers.setAccess", "devices.revoke", "replicas.anything", "nonsense"]) expect([method, scopeOf(method)]).toEqual([method, "orchestrate"]);
    expect(scopeOf("terminal.spawn")).toBe("terminal");
  });

  it("a call without its scope never reaches its area", async () => {
    const h = await testHost();
    const { id } = h.add();
    expect(await h.call(h.client(["read"]), "threads.rename", { id, title: "x" })).toMatchObject({ code: "forbidden", message: "This device may not threads.rename (needs the write scope)." });
    expect(h.host.db.thread(id)?.title).toBe("New session");
    expect(await h.call(h.client(), "nonsense.call", {})).toMatchObject({ code: "unsupported", message: "Unknown method nonsense.call." });
  });

  it("parameters that do not read are refused by name", async () => {
    const h = await testHost();
    expect(await h.call(h.client(), "threads.rename", { id: "x" })).toMatchObject({ code: "bad_request", message: "Bad parameters: missing field `title`" });
    expect(await h.call(h.client(), "threads.rename", null)).toMatchObject({ code: "bad_request" });
  });
});

describe("a command that is sent again", () => {
  it("returns the first result and does not run again, and refuses conflicting reuse", async () => {
    const h = await testHost();
    const { id } = h.add();
    const client = h.client();
    const rename = (title: string, commandId: string) => h.call(client, "threads.rename", { id, title, commandId });
    expect(await rename("one", "c1")).toBeNull();
    expect(await rename("one", "c1")).toBeNull();
    expect(await rename("two", "c1")).toMatchObject({ code: "conflict" });
    expect(h.host.db.thread(id)?.title).toBe("one");
    await rename("two", "c2");
    expect(h.host.db.thread(id)?.title).toBe("two");
  });

  it("waits for the call that runs it, and runs itself when that one failed", async () => {
    const h = await testHost();
    const gates = [new OneShot<string>(), new OneShot<string>()];
    let runs = 0;
    h.areas.set("slow", () => Effect.suspend(() => Effect.flatMap(gates[runs++]!.wait, (word) => (word === "fail" ? refuse("failed", "No.") : Effect.succeed(word)))));
    const again = () => h.call(h.client(), "slow.work", { commandId: "c" });
    const [first, second] = [again(), again()];
    await settle();
    expect(runs).toBe(1);
    gates[0]!.send("fail");
    expect(await first).toMatchObject({ message: "No." });
    await expect.poll(() => runs).toBe(2);
    gates[1]!.send("done");
    expect([await second, await again(), runs]).toEqual(["done", "done", 2]);
  });
});

describe("the greeting", () => {
  it("is for this version only", async () => {
    const h = await testHost();
    for (const params of [{}, { protocolVersion: 1 }, { protocolVersion: 3 }, null]) {
      expect(await h.call(h.client(), "host.hello", params)).toMatchObject({ code: "unsupported", message: "Update m4code" });
    }
    h.add();
    expect(await h.call(h.client(), "host.hello", { protocolVersion: 2 })).toMatchObject({
      host: { hostName: "test host", protocolVersion: 2, machine: "desktop" },
      threads: [{ title: "New session" }],
      harnesses: { length: 5 },
      settings: { harness: "claude" },
      peers: [],
    });
  });

  it("notes what a paired client is, with a bounded id", async () => {
    const h = await testHost();
    h.host.db.addDevice("d", "phone", "hash", ["read"], null);
    const client = h.client(["read"], "d");
    await h.call(client, "host.hello", { protocolVersion: 2, clientKind: "mobile", clientId: "c".repeat(65), appends: true });
    expect(await h.call(client, "devices.list", {})).toMatchObject([{ clientKind: "mobile", clientId: null, current: true }]);
    expect(client.appends).toBe(true);
  });
});

describe("opening a session", () => {
  it("says who looks at it until they leave", async () => {
    const h = await testHost();
    const { id } = h.add();
    const client = h.client(["read"]);
    expect(await h.call(client, "threads.get", { id })).toMatchObject({ summary: { id }, entries: [], state: { queued: [] } });
    expect(h.host.presence.isViewed(id)).toBe(true);
    await h.call(client, "threads.unsubscribe", { id });
    expect([h.host.presence.isViewed(id), client.subscriptions.size]).toEqual([false, 0]);
    client.gone = true;
    await h.call(client, "threads.get", { id });
    expect(h.host.presence.isViewed(id)).toBe(false);
    expect(await h.call(client, "threads.get", { id: "gone" })).toMatchObject({ code: "not_found", message: "No such thread." });
  });

  it("leaves pictures out for a client that asks for them itself", async () => {
    const h = await testHost();
    const { id } = h.add();
    const picture = (data: string) => ({ Image: { mime: "image/png", data } });
    const call = { ...newCall("shot"), content: [{ Text: "two" }, picture("AAAA"), picture("BBBB")] };
    h.host.db.saveEntries(id, [[0, { Tool: call }]], 1);
    const shown = async (client = h.client()) => ((await h.call(client, "threads.get", { id })) as { entries: { Tool: typeof call }[] }).entries[0]?.Tool.content;
    expect(await shown()).toEqual(call.content);
    const lazy = h.client();
    lazy.lazyImages = true;
    expect(await shown(lazy)).toEqual([{ Text: "two" }, picture(""), picture("")]);
    const image = (toolId: string, part: number) => h.call(lazy, "threads.toolImage", { id, toolId, part });
    expect(await image("shot", 2)).toBe("BBBB");
    for (const missing of [image("shot", 0), image("shot", 3), image("other", 1)]) expect(await missing).toMatchObject({ code: "not_found" });
  });
});

describe("a new session", () => {
  it("runs with its options and gets its first message", async () => {
    const h = await testHost();
    h.host.settings.set([["new_session.effort", "high"], ["new_session.model", "opus"]], false);
    const made = await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "hello" });
    expect(made).toMatchObject({ cwd: h.folder, model: "opus", effort: "high", harness: "claude", worktree: null });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.agents[0]?.promptText(0)).toMatch(/^hello\n/);
    expect(h.host.db.projects().map((project) => project.path)).toEqual([h.folder]);
    // Another agent does not take the default agent's model, and a session's child takes no default effort.
    expect(await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, harness: "codex", parentId: (made as { id: string }).id })).toMatchObject({ model: null, effort: null });
  });

  it("belongs to the deepest project, and one in a linked worktree to its main checkout's", async () => {
    const h = await testHost();
    const [outer, inner, tree] = [join(h.folder, "repo"), join(h.folder, "repo", "inner"), join(h.folder, "tree")];
    mkdirSync(inner, { recursive: true });
    git(outer, "init", "-q", "-b", "main");
    git(outer, "commit", "-q", "--allow-empty", "-m", "start");
    git(outer, "worktree", "add", "-q", tree);
    const [outerId, innerId] = [h.host.db.addProject(outer, "outer", true), h.host.db.addProject(inner, "inner", true)];
    const create = (cwd: string) => h.call(h.client(), "threads.create", { ...NOTHING, cwd });
    expect(await create(inner)).toMatchObject({ projectId: innerId, worktree: null });
    expect(await create(outer)).toMatchObject({ projectId: outerId, worktree: null });
    expect(await create(tree)).toMatchObject({ projectId: outerId, worktree: tree });
  });

  it("starts in the worktree it names, or a new one", async () => {
    const h = await testHost();
    const create = (rest: object) => h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, ...rest });
    expect(await create({ worktreeName: " fix ", worktreeBase: "current" })).toMatchObject({ cwd: join(h.folder, "fix"), worktree: join(h.folder, "fix") });
    expect(await create({ worktree: true })).toMatchObject({ worktree: join(h.folder, "new") });
    expect(await create({ worktreeName: "Main", worktree: false })).toMatchObject({ worktree: null });
    expect(h.asked.filter((words) => words.includes("worktree"))).toEqual(["worktree fix from current", "new worktree"]);
  });

  it("never runs on a whole file system, nor does a project", async () => {
    const h = await testHost();
    expect(await h.call(h.client(), "threads.create", { ...NOTHING, cwd: "/" })).toMatchObject({ code: "bad_request" });
    expect(await h.call(h.client(), "projects.add", { path: "/" })).toMatchObject({ code: "bad_request" });
    expect(await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, attachments: ["gone"] })).toMatchObject({ code: "not_found" });
    expect(h.host.db.threads()).toEqual([]);
  });

  it("names the session from its first prompt at once, with the title pending until a model answers", async () => {
    const reply = new OneShot<string>();
    let completions = 0;
    const h = await testHost({
      outside: {
        complete: () => {
          completions += 1;
          return Effect.map(reply.wait, (title) => title ?? "");
        },
      },
    });
    h.host.settings.set([["text_generation_model", { harness: "claude", id: "small" }]], false);
    const made = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "fix the login page" })) as ThreadSummary;
    // The provisional title and the pending mark are in the returned row from the start, not after the agent boots.
    expect(made.title).toBe("fix the login page");
    expect(made.titlePending).toBe(true);
    expect(h.host.db.thread(made.id)?.title).toBe("fix the login page");
    // Every published row before the model answers carries the provisional title and pending state (no un-pending flash).
    const rows = () => h.events.flatMap((event) => (event.type === "thread" && event.thread.id === made.id ? [event.thread] : []));
    expect(rows().length).toBeGreaterThan(0);
    for (const row of rows()) expect(row).toMatchObject({ title: "fix the login page", titlePending: true });
    // Let the agent boot and take the first turn: sendTurn's maybeTitle must not trigger a second completion.
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(completions).toBe(1);
    // When the model answers, the title is replaced and the pending mark clears.
    reply.send("Login page fix");
    await expect.poll(() => h.host.db.thread(made.id)?.title).toBe("Login page fix");
    await expect.poll(() => rows().at(-1)?.titlePending).toBeUndefined();
    expect(completions).toBe(1);
  });

  it("clears the pending mark and keeps the provisional title when title generation fails", async () => {
    const h = await testHost({ outside: { complete: () => Effect.fail(failure("boom")) } });
    h.host.settings.set([["text_generation_model", { harness: "claude", id: "small" }]], false);
    const made = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "fix the login page" })) as ThreadSummary;
    expect(made.title).toBe("fix the login page");
    const rows = () => h.events.flatMap((event) => (event.type === "thread" && event.thread.id === made.id ? [event.thread] : []));
    await expect.poll(() => rows().at(-1)?.titlePending).toBeUndefined();
    expect(h.host.db.thread(made.id)?.title).toBe("fix the login page");
  });

  it("leaves a slash command or a hidden first prompt untitled at creation", async () => {
    const h = await testHost({ outside: { complete: () => Effect.succeed("Model title") } });
    h.host.settings.set([["text_generation_model", { harness: "claude", id: "small" }]], false);
    const slash = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "/compact" })) as ThreadSummary;
    expect(slash.title).toBe("New session");
    expect(slash.titlePending).toBeUndefined();
    const hidden = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "[m4code notice] hello" })) as ThreadSummary;
    expect(hidden.title).toBe("New session");
    expect(hidden.titlePending).toBeUndefined();
  });

  it("cuts the provisional title from the first prompt even with no model to refine it", async () => {
    const h = await testHost();
    // No text_generation_model: the short title is set, but nothing is pending.
    const made = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder, prompt: "fix the login page" })) as ThreadSummary;
    expect(made.title).toBe("fix the login page");
    expect(made.titlePending).toBeUndefined();
  });

  it("keeps New session when no first prompt came with the creation", async () => {
    const h = await testHost();
    const made = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: h.folder })) as ThreadSummary;
    expect(made.title).toBe("New session");
    expect(made.titlePending).toBeUndefined();
  });
});

describe("sending", () => {
  it("answers how the message went", async () => {
    const h = await testHost();
    const { id } = h.add();
    const send = (text: string, rest: object = {}) => h.call(h.client(), "message.send", says(id, text, rest));
    expect(await send(" ")).toMatchObject({ code: "bad_request", message: "Nothing to send." });
    expect(await send("one")).toEqual({ queued: false, outcome: "sent" });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(await send("two")).toEqual({ queued: true, outcome: "queued" });
    expect(await send("three", { steer: true })).toEqual({ queued: false, outcome: "steered" });
    expect(await send(" /compact", { steer: true })).toEqual({ queued: true, outcome: "queued" });
    await expect.poll(() => h.agents[0]?.steers.length, { timeout: 15_000 }).toBe(1);
  });

  it("refuses to steer an agent that cannot be, and keeps only origins a client may claim", async () => {
    const h = await testHost({ adapters: { claude: { steering: "queueOnly", steeringReason: "It cannot." } } });
    const { id } = h.add();
    await h.call(h.client(), "message.send", says(id, "one", { origin: { kind: "limitResume" } }));
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.host.db.entryOrigins(id).filter((origin) => origin !== null)).toEqual([]);
    expect(await h.call(h.client(), "message.send", says(id, "two", { steer: true }))).toMatchObject({ code: "unsupported", message: "It cannot." });
  });

  it("moves an idle session to another agent first, and keeps what was said", async () => {
    const h = await testHost();
    const { id } = h.add();
    h.host.db.saveEntries(id, [[0, { User: "plan it" }], [1, { Agent: "step 1" }]], 2);
    const handoff = { harness: "codex", model: "gpt-5", effort: "high" };
    expect(await h.call(h.client(), "message.send", says(id, "now step 2", { handoff }))).toEqual({ queued: false, outcome: "sent" });
    expect(h.host.db.thread(id)).toMatchObject({ harness: "codex", model: "gpt-5", effort: "high" });
    expect(h.host.db.threadMeta(id)).toMatchObject({ seedFrom: "Claude Code" });
    expect(h.host.db.entries(id)[2]).toMatchObject({ Notice: { text: "Handed off from Claude Code to Codex." } });
    await expect.poll(() => h.agents.at(-1)?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.agents.at(-1)?.promptText(0)).toContain("step 1");
  });

  it("a message for another agent waits for the turn, then moves the session", async () => {
    const h = await testHost();
    const { id } = h.add();
    await h.call(h.client(), "message.send", says(id, "first"));
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    const handoff = { harness: "codex", model: null, effort: null };
    expect(await h.call(h.client(), "message.send", says(id, "second", { handoff }))).toEqual({ queued: true, outcome: "queued" });
    // One that follows names its agent too, so it keeps its place.
    expect(await h.call(h.client(), "message.send", says(id, "third", { handoff }))).toEqual({ queued: true, outcome: "queued" });
    expect(h.host.db.thread(id)?.harness).toBe("claude");
    h.agents[0]?.prompts[0]?.answer({ stopReason: "end_turn" });
    // While it still remembers, the agent that leaves writes what the next one has to know.
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(2);
    expect(h.agents[0]?.promptText(1)).toContain("Prepare a short transfer brief");
    h.agents[0]?.says("HANDOFF: the goal is X");
    h.agents[0]?.prompts[1]?.answer({ stopReason: "end_turn" });
    await expect.poll(() => h.agents.length, { timeout: 5_000 }).toBe(2);
    await expect.poll(() => h.agents[1]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.host.db.thread(id)?.harness).toBe("codex");
    expect(h.agents[1]?.promptText(0)).toContain("the goal is X");
    expect(h.agents[1]?.promptText(0)).toContain("second");
    expect(h.host.db.queued(id).map((message) => message.text)).toEqual(["third"]);
  });

  it("does not move where either agent will not", async () => {
    const h = await testHost();
    const codex = h.host.adapter("codex");
    const refusing = { ...codex.capabilities, fork: unsupported("Codex takes nobody in.", { url: "", sentence: "" }) };
    const strict = await testHost({ adapters: { codex: { capabilities: refusing } } });
    const { id } = strict.add();
    const target = { harness: "codex", model: null, effort: null };
    expect(await strict.call(strict.client(), "message.send", says(id, "go", { handoff: target }))).toMatchObject({ code: "unsupported", message: "Codex takes nobody in." });
    expect(await strict.call(strict.client(), "threads.setHarness", { id, ...target })).toMatchObject({ code: "unsupported" });
    expect(strict.agents).toEqual([]);
  });

  it("reverts a refused model change on the row and says why in the conversation", async () => {
    const h = await testHost();
    h.onConnect = (agent) => {
      agent.replies["session/new"] = {
        sessionId: "s1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "old",
            options: [
              { value: "old", name: "Old" },
              { value: "new", name: "New" },
            ],
          },
        ],
      };
      agent.replies["session/set_config_option"] = new Error("no such model");
    };
    const { id } = h.add();
    await h.call(h.client(), "message.send", says(id, "hello"));
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(await h.call(h.client(), "threads.setOption", { id, category: "model", value: "new" })).toBeNull();
    await expect.poll(() => h.host.db.thread(id)?.model).toBe("old");
    await expect.poll(() =>
      h.host.db.entries(id).some((entry) => "Notice" in entry && entry.Notice.error && entry.Notice.text.includes("could not be set")),
    ).toBe(true);
  });

  it("cancels a model restart when the thread is closed and restores the row", async () => {
    const h = await testHost();
    const oldSession = {
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "old",
          options: [{ value: "old", name: "Old" }],
        },
      ],
    };
    h.onConnect = (agent) => {
      if (h.agents.length === 0) agent.replies["session/new"] = oldSession;
      else agent.replies["session/load"] = HANGS;
    };
    const { id } = h.add();
    await h.call(h.client(), "threads.warm", { id });
    await expect.poll(() => h.agents[0]?.others.some((asked) => asked.method === "session/new"), { timeout: 15_000 }).toBe(true);
    expect(h.host.settings.set([["claude_models", [{ id: "new", name: "New", efforts: null }]]], false)).toBeNull();
    expect(await h.call(h.client(), "threads.setOption", { id, category: "model", value: "new" })).toBeNull();
    await expect.poll(() => h.agents.length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => h.agents[1]?.others.some((asked) => asked.method === "session/load"), { timeout: 15_000 }).toBe(true);
    expect(await h.call(h.client(), "threads.triage", { id, action: "close" })).toBeNull();
    await expect.poll(() => h.host.sessions.running(id), { timeout: 10_000 }).toBeNull();
    expect(h.agents[1]?.terminated).toBe(true);
    expect(h.host.db.thread(id)?.model).toBe("old");
  });

  it("takes queued messages back and sends a chosen one first", async () => {
    const h = await testHost();
    const { id } = h.add();
    const queue = (text: string): QueuedMessage => ({ id: text, text, attachments: [], createdAt: 0 });
    for (const text of ["a", "b", "c"]) h.host.db.enqueue(id, queue(text));
    await h.call(h.client(), "queue.remove", { threadId: id, id: "a" });
    await h.call(h.client(), "queue.sendNow", { threadId: id, id: "gone" });
    expect(h.agents).toEqual([]);
    await h.call(h.client(), "queue.sendNow", { threadId: id, id: "c" });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.agents[0]?.promptText(0)).toMatch(/^c\n/);
    expect(await h.call(h.client(), "approval.respond", { threadId: "none", requestId: "r", optionId: null })).toMatchObject({ code: "conflict" });
  });
});

describe("the list", () => {
  it("sorts sessions away and back", async () => {
    const h = await testHost();
    const { id } = h.add();
    const triage = async (action: string, rest: object = {}) => {
      const answer = await h.call(h.client(), "threads.triage", { id, action, ...rest });
      return answer ?? h.host.db.thread(id);
    };
    expect(await triage("move", { position: 5 })).toMatchObject({ position: 5 });
    expect(await triage("pin")).toMatchObject({ pinnedAt: expect.any(Number), position: null });
    expect(await triage("close")).toMatchObject({ closedAt: expect.any(Number), snoozedUntil: null });
    expect(await triage("snooze", { until: 99 })).toMatchObject({ snoozedUntil: 99, closedAt: null });
    expect(await triage("close")).toMatchObject({ closedAt: expect.any(Number), snoozedUntil: null });
    expect(await triage("reopen")).toMatchObject({ closedAt: null });
    expect(await triage("unread")).toMatchObject({ lastVisitedAt: 0 });
    expect(await triage("snooze")).toMatchObject({ message: "Snooze needs `until`." });
    expect(await triage("move")).toMatchObject({ message: "Move needs `position`." });
    expect(await triage("constructor")).toMatchObject({ message: "Unknown triage action constructor." });
    expect(h.asked).toContain("tell linked desktops");
  });

  it("closing ends the session and its subagents, and keeps what waited", async () => {
    const h = await testHost();
    const parent = h.add();
    const child = h.add({ parentId: parent.id });
    await h.call(h.client(), "message.send", says(parent.id, "work"));
    await h.call(h.client(), "message.send", says(child.id, "help"));
    await expect.poll(() => h.agents.filter((agent) => agent.prompts.length === 1).length, { timeout: 15_000 }).toBe(2);
    await h.call(h.client(), "message.send", says(parent.id, "later"));
    await h.call(h.client(), "threads.triage", { id: parent.id, action: "close" });
    await expect.poll(() => h.host.sessions.ids).toEqual([]);
    expect(h.agents.every((agent) => agent.terminated)).toBe(true);
    await expect.poll(() => h.asked).toContain(`remove if merged ${parent.id}`);
    expect(h.asked).toContain(`silence ${parent.id} ${child.id}`);
    expect(h.host.db.queued(parent.id).map((message) => message.text)).toEqual(["later"]);
    expect(h.agents).toHaveLength(2);
  });

  it("deleting takes the whole tree, deepest first, and tells sessions linked to it", async () => {
    const h = await testHost();
    const root = h.add();
    const child = h.add({ parentId: root.id });
    const grandchild = h.add({ parentId: child.id });
    const other = h.add();
    h.host.live.link(child.id, other.id);
    await h.call(h.client(), "message.send", says(child.id, "work"));
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    h.events.length = 0;
    expect(await h.call(h.client(), "threads.delete", { id: root.id })).toBeNull();
    expect(h.host.db.threads().map((thread) => thread.id)).toEqual([other.id]);
    expect(h.events.flatMap((event) => (event.type === "threadRemoved" ? [event.id] : []))).toEqual([grandchild.id, child.id, root.id]);
    expect(h.events.at(-1)).toMatchObject({ type: "state", threadId: other.id, state: { linkedSessions: [] } });
    expect(h.agents[0]?.terminated).toBe(true);
    expect(await h.call(h.client(), "threads.delete", { id: root.id })).toMatchObject({ code: "not_found" });
  });

  it("a damaged row that is its own ancestor ends no walk", async () => {
    const h = await testHost();
    const loop = h.add({ id: "loop", parentId: "loop" });
    const [a, b] = [h.add({ id: "a", parentId: "b" }), h.add({ id: "b", parentId: "a" })];
    const all = h.host.db.threads();
    expect(treeOf(all, loop.id)).toEqual(["loop"]);
    expect([...treeOf(all, a.id)].toSorted()).toEqual(["a", "b"]);
    expect([isClosed(all, loop), isClosed(all, b)]).toEqual([false, false]);
    expect(await h.call(h.client(), "threads.delete", { id: "loop" })).toBeNull();
  });
});

describe("rewinding", () => {
  const withCheckpoint = async (taken: (folder: string) => string) => {
    const h = await testHost();
    const work = join(h.folder, "work");
    mkdirSync(work);
    writeFileSync(join(work, "file.txt"), "own work");
    const thread = h.add({ cwd: work });
    h.host.db.saveEntries(thread.id, [[0, { User: "one" }], [1, { Agent: "1" }], [2, { User: "two" }], [3, { Agent: "2" }]], 4);
    h.host.db.setSessionId(thread.id, "s1");
    for (const [ordinal, entryIndex] of [[1, 0], [2, 2]] as const) {
      h.host.db.addCheckpoint(thread.id, taken(work), { ordinal, gitRef: "refs/none", entryIndex, createdAt: 0, prompt: "p" });
    }
    return { h, thread, work };
  };

  it("cuts the conversation, and the next agent starts from what is left", async () => {
    const { h, thread } = await withCheckpoint((work) => work);
    expect(await h.call(h.client(), "threads.rewind", { id: thread.id, ordinal: 2, files: false })).toBeNull();
    expect(h.host.db.entries(thread.id)).toEqual([{ User: "one" }, { Agent: "1" }]);
    expect(h.host.db.checkpoints(thread.id).map((made) => made.ordinal)).toEqual([1]);
    expect([h.host.db.sessionId(thread.id), h.host.db.threadMeta(thread.id)["seedHistory"]]).toEqual([null, true]);
    expect(h.events).toContainEqual({ type: "truncate", threadId: thread.id, len: 2 });
    expect(await h.call(h.client(), "threads.rewind", { id: thread.id, ordinal: 9, files: false })).toMatchObject({ message: "No such checkpoint." });
  });

  it("never puts files back into another checkout, nor cuts when it fails", async () => {
    const { h, thread, work } = await withCheckpoint((folder) => join(folder, "..", "elsewhere"));
    expect(await h.call(h.client(), "threads.rewind", { id: thread.id, ordinal: 1, files: true })).toMatchObject({ message: expect.stringContaining("Switch back") });
    expect(readFileSync(join(work, "file.txt"), "utf8")).toBe("own work");
    expect([h.host.db.checkpoints(thread.id).length, h.host.db.entries(thread.id).length, h.host.holds.held(thread.id)]).toEqual([2, 4, false]);
  });
});

describe("going on elsewhere", () => {
  it("a fork knows what the session knew up to an entry", async () => {
    const h = await testHost();
    const source = h.add({ title: "Work", model: "opus", worktree: "/tree" });
    h.host.db.saveEntries(source.id, [[0, { User: "a" }], [1, { Agent: "b" }], [2, { User: "c" }]], 3);
    const fork = (await h.call(h.client(), "threads.fork", { id: source.id, entryIndex: 1 })) as { id: string };
    expect(fork).toMatchObject({ title: "Work (fork)", model: "opus", worktree: "/tree", status: "stopped" });
    expect(h.host.db.entries(fork.id)).toEqual([{ User: "a" }, { Agent: "b" }]);
    expect(h.host.db.threadMeta(fork.id)).toEqual({ seedHistory: true });
    const whole = (await h.call(h.client(), "threads.fork", { id: source.id, entryIndex: 99 })) as { id: string };
    expect(h.host.db.entries(whole.id)).toHaveLength(3);
  });

  it("a fresh session starts from a summary, stored before its agent starts", async () => {
    const h = await testHost();
    let stored = 0;
    h.onConnect = () => void (stored = h.host.db.entries(h.host.db.threads().find((thread) => thread.title.endsWith("(cont.)"))?.id ?? "").length);
    h.host.db.addProject(h.folder, "test", true);
    const source = h.add({ title: "Outline" });
    const tool = { ...newCall("1"), title: "Read a.ts", kind: "read" };
    h.host.db.saveEntries(source.id, [[0, { User: "[m4code notice] hidden" }], [1, { User: "Add an outline\nplease" }], [2, { Tool: tool }], [3, { Tool: tool }], [4, { Agent: "It is in." }]], 5);
    const fresh = (await h.call(h.client(), "threads.continueFresh", { id: source.id })) as { id: string };
    expect(fresh).toMatchObject({ title: "Outline (cont.)" });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(stored).toBeGreaterThan(0);
    const prompt = h.agents[0]?.promptText(0) ?? "";
    expect(prompt).toContain("1. Add an outline\n");
    expect(prompt.match(/\[read\] Read a\.ts/g)).toHaveLength(1);
    expect(prompt).toContain("### Latest assistant response\nIt is in.");
    expect(h.host.db.linkedSessions(source.id)).toEqual([fresh.id]);
    h.host.db.setStatus(source.id, "needsYou", null, false);
    expect(await h.call(h.client(), "threads.continueFresh", { id: source.id })).toMatchObject({ code: "bad_request" });
  });
});

describe("stopping a turn over the wire", () => {
  it("also stops an agent that is still starting", async () => {
    const h = await testHost();
    h.onConnect = (agent) => {
      agent.replies["session/new"] = HANGS;
    };
    const { id } = h.add();
    await h.call(h.client(), "message.send", says(id, "hello"));
    await expect.poll(() => h.agents.length, { timeout: 15_000 }).toBe(1);
    await h.call(h.client(), "threads.interrupt", { id });
    await expect.poll(() => h.host.db.thread(id)?.status).toBe("stopped");
    expect(h.agents[0]?.prompts).toEqual([]);
  });
});

describe("settings, devices and projects", () => {
  it("one setting or several, shared ones told to linked desktops", async () => {
    const h = await testHost();
    const set = (params: object) => h.call(h.client(), "settings.set", params);
    expect(await set({ path: "scale", value: 120 })).toBeNull();
    expect(h.asked).toContain("tell linked desktops");
    expect(await set({ updates: [{ path: "start_on_login", value: true }, { path: "client.theme", value: "x" }] })).toBeNull();
    expect(h.asked).toContain("autostart true");
    expect(await h.call(h.client(["read"]), "settings.get", {})).toMatchObject({ scale: 120, start_on_login: true, client: { theme: "x" } });
    expect(await set({ updates: [] })).toMatchObject({ code: "bad_request" });
    expect(await set({ path: "scale" })).toMatchObject({ message: "Bad parameters: missing field `value`" });
    expect(await set({ path: "scale", value: "big" })).toMatchObject({ message: expect.stringContaining("That setting is not valid") });
  });

  it("pairing opens, a device is revoked, and push is for paired devices", async () => {
    const h = await testHost();
    expect(await h.call(h.client(), "devices.pair", {})).toMatchObject({ code: expect.stringMatching(/^\d{6}$/), url: expect.stringMatching(/^m4code:\/\/pair\?host=.*&code=\d{6}$/) });
    h.host.db.addDevice("d", "phone", "hash", ["read"], null);
    await h.call(h.client(), "devices.revoke", { id: "d" });
    expect(await h.call(h.client(), "devices.list", {})).toEqual([]);
    expect(await h.call(h.client(["read"]), "push.unsubscribe", { endpoint: "x" })).toMatchObject({ code: "unsupported" });
  });

  it("a project is added once, renamed and removed", async () => {
    const h = await testHost();
    const added = (await h.call(h.client(), "projects.add", { path: h.folder })) as { id: string };
    expect(added).toMatchObject({ path: h.folder, trusted: true });
    await h.call(h.client(), "projects.update", { id: added.id, name: "Mine" });
    expect(h.host.db.projects()).toMatchObject([{ name: "Mine", trusted: true }]);
    await h.call(h.client(), "projects.remove", { id: added.id });
    expect(h.host.db.projects()).toEqual([]);
    expect(h.asked.filter((words) => words === "sync skills")).toHaveLength(2);
  });
});

it("a summary without a model keeps the requests, the key tools and the last reply, and no notices", () => {
  const entries: Entry[] = [
    { User: "[m4code notice] hidden" },
    { User: "Add turn outline\nwith clickable rows" },
    { Thought: "internal reasoning" },
    { Tool: { ...newCall("1"), title: "Read timeline.logic.ts", kind: "read" } },
    { Tool: { ...newCall("2"), title: "Read timeline.logic.ts", kind: "read" } },
    { Agent: "The outline is in." },
  ];
  const summary = structuredSummary("Outline work", entries, 4000);
  expect(summary).toContain("1. Add turn outline");
  expect(summary).toContain("- [read] Read timeline.logic.ts");
  expect(summary.match(/Read timeline\.logic\.ts/g)).toHaveLength(1);
  expect(summary).toContain("### Latest assistant response\nThe outline is in.");
  expect(summary).not.toContain("hidden");
});

describe("a session with no project", () => {
  type Row = { id: string; cwd: string; projectId: string | null };
  const chat = async (h: Awaited<ReturnType<typeof testHost>>, rest: object = {}) =>
    (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: null, ...rest })) as Row;
  const move = (h: Awaited<ReturnType<typeof testHost>>, id: string, projectId: string) => h.call(h.client(), "threads.setProject", { id, projectId });

  it("works in a folder of its own and makes no project, nor does what is continued from it", async () => {
    const h = await testHost();
    const made = await chat(h);
    expect(made).toMatchObject({ projectId: null, cwd: join(h.host.data, "chats", made.id), worktree: null });
    expect(existsSync(made.cwd)).toBe(true);
    expect((await chat(h)).cwd).not.toBe(made.cwd);
    const next = (await h.call(h.client(), "threads.continueFresh", { id: made.id })) as Row;
    expect(next).toMatchObject({ projectId: null, cwd: made.cwd });
    expect(await h.call(h.client(), "threads.create", { ...NOTHING, cwd: made.cwd })).toMatchObject({ projectId: null });
    expect(h.host.db.projects()).toEqual([]);
    // Nor does it join a project that happens to hold the data folder.
    h.host.db.addProject(h.folder, "around", true);
    expect(await chat(h)).toMatchObject({ projectId: null });
  });

  it("moves to a project, where its agent starts over knowing what was said", async () => {
    const h = await testHost();
    // With suggestions off no brief is asked for, so the transcript goes over.
    h.host.db.setSetting("environment", "client", { intelligence: { suggestions: false } });
    const made = await chat(h, { prompt: "hello there" });
    await expect.poll(() => h.host.db.thread(made.id)?.status).toBe("working");
    const projectId = h.host.db.addProject(h.folder, "work", true);
    expect(await move(h, made.id, projectId)).toMatchObject({ code: "conflict", message: "Wait until the session finishes, then move it." });
    await expect.poll(() => h.agents[0]?.prompts.length).toBe(1);
    h.agents[0]!.prompts[0]!.answer({ stopReason: "end_turn" });
    await expect.poll(() => h.host.db.thread(made.id)?.status).toBe("idle");

    expect(await move(h, made.id, projectId)).toBeNull();
    expect(h.host.db.thread(made.id)).toMatchObject({ projectId, cwd: h.folder, worktree: null });
    expect(h.host.db.entries(made.id).slice(-2)).toEqual([{ WorkspaceBoundary: made.cwd }, { Notice: { text: "Moved to the project work.", error: false } }]);
    expect(existsSync(made.cwd)).toBe(false);

    await h.call(h.client(), "message.send", says(made.id, "carry on here"));
    await expect.poll(() => h.agents[1]?.prompts.length, { timeout: 15_000 }).toBe(1);
    const told = h.agents[1]!.promptText(0);
    expect(told).toContain(`session that ran in ${made.cwd}. You now work in a different folder.`);
    expect(told).toContain("User: hello there");
    expect(told).toContain("User's next message:\ncarry on here");
    expect(h.agents[1]!.others.map((asked) => asked.method).filter((method) => /^session\/(new|load|resume)$/.test(method))).toEqual(["session/new"]);
  });

  it("carries the brief of an agent that still remembers, and holds what is sent meanwhile for the new one", async () => {
    const h = await testHost();
    const made = await chat(h, { prompt: "hello there" });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    h.agents[0]!.prompts[0]!.answer({ stopReason: "end_turn" });
    await expect.poll(() => h.host.db.thread(made.id)?.status).toBe("idle");
    const moving = move(h, made.id, h.host.db.addProject(h.folder, "work", true));
    await expect.poll(() => h.agents[0]?.promptText(1), { timeout: 15_000 }).toContain("Prepare a short transfer brief");
    expect(await h.call(h.client(), "message.send", says(made.id, "carry on here"))).toMatchObject({ queued: true });
    h.agents[0]!.says("HANDOFF: the goal is X");
    h.agents[0]!.prompts[1]!.answer({ stopReason: "end_turn" });
    expect(await moving).toBeNull();
    expect(h.agents[0]!.terminated).toBe(true);
    await expect.poll(() => h.agents[1]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.agents[0]!.prompts).toHaveLength(2);
    expect(h.agents[1]!.promptText(0)).toContain("the goal is X");
    expect(h.agents[1]!.promptText(0)).toContain("carry on here");
    expect(h.host.db.thread(made.id)).toMatchObject({ cwd: h.folder });
    expect(h.host.holds.held(made.id)).toBe(false);
  });

  it("remembers the folder it left, and the brief, until an agent is told", async () => {
    const h = await testHost();
    const made = await chat(h);
    h.host.db.saveEntries(made.id, [[0, { User: "one" }], [1, { Agent: "two" }]], 2);
    mkdirSync(join(h.folder, "a"));
    mkdirSync(join(h.folder, "b"));
    const [a, b] = ["a", "b"].map((name) => h.host.db.addProject(join(h.folder, name), name, true));
    expect(await move(h, made.id, a!)).toBeNull();
    h.host.db.updateThreadMeta(made.id, (meta) => Object.assign(meta, { handoffBrief: "unread" }));
    expect(await move(h, made.id, b!)).toBeNull();
    expect(h.host.db.thread(made.id)).toMatchObject({ projectId: b });
    expect(h.host.db.threadMeta(made.id)).toMatchObject({ movedFrom: made.cwd, handoffBrief: "unread", seedHistory: true });
  });

  it.each(["running", "stopped"])("forgets a brief that a rewind cut into, with its session %s", async (session) => {
    const h = await testHost();
    const made = await chat(h);
    h.host.db.saveEntries(made.id, [[0, { User: "one" }], [1, { Agent: "two" }], [2, { User: "three" }]], 3);
    h.host.db.addCheckpoint(made.id, made.cwd, { ordinal: 1, gitRef: "refs/m4code/x", entryIndex: 2, createdAt: 0, prompt: "three" });
    await move(h, made.id, h.host.db.addProject(h.folder, "work", true));
    h.host.db.updateThreadMeta(made.id, (meta) => Object.assign(meta, { handoffBrief: "three was asked" }));
    if (session === "stopped") await Effect.runPromise(h.host.sessions.stop([made.id], 5_000));
    expect(await h.call(h.client(), "threads.rewind", { id: made.id, ordinal: 1, files: false })).toBeNull();
    await expect.poll(() => h.host.db.threadMeta(made.id)["handoffBrief"]).toBeUndefined();
  });

  it("drops the issues it named by number alone, and refuses a scratch folder as a project or a worktree of nothing", async () => {
    const h = await testHost();
    const made = await chat(h);
    h.host.live.attachGithub(made.id, { pull: true, number: 12 });
    h.host.live.attachGithub(made.id, { pull: false, number: 3, repo: "a/b" });
    await move(h, made.id, h.host.db.addProject(h.folder, "work", true));
    expect(h.host.db.attachedGithub(made.id).map((item) => item.number)).toEqual([3]);
    const other = await chat(h);
    expect(await h.call(h.client(), "projects.add", { path: other.cwd })).toMatchObject({ code: "bad_request" });
    for (const rest of [{ worktree: true }, { worktreeName: "fix" }]) {
      expect(await h.call(h.client(), "threads.create", { ...NOTHING, cwd: null, ...rest })).toMatchObject({ code: "bad_request" });
    }
    expect(readdirSync(join(h.host.data, "chats"))).toEqual([other.id]);
  });

  /** A chat whose first turn ended, being moved and waiting on its agent's brief. */
  const briefing = async (h: Awaited<ReturnType<typeof testHost>>) => {
    const made = await chat(h, { prompt: "hello there" });
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    h.agents[0]!.prompts[0]!.answer({ stopReason: "end_turn" });
    await expect.poll(() => h.host.db.thread(made.id)?.status).toBe("idle");
    const projectId = h.host.db.addProject(h.folder, "work", true);
    const moving = move(h, made.id, projectId);
    await expect.poll(() => h.agents[0]?.promptText(1), { timeout: 15_000 }).toContain("Prepare a short transfer brief");
    expect(await h.call(h.client(), "message.send", says(made.id, "carry on here"))).toMatchObject({ queued: true });
    const briefed = () => {
      h.agents[0]!.says("HANDOFF: the goal is X");
      h.agents[0]!.prompts[1]!.answer({ stopReason: "end_turn" });
    };
    return { made, projectId, moving, briefed };
  };

  it("leaves what was queued for the user when the move fails, rather than send it to the old folder", async () => {
    const h = await testHost();
    const { made, projectId, moving, briefed } = await briefing(h);
    h.host.db.removeProject(projectId);
    briefed();
    expect(await moving).toMatchObject({ code: "not_found" });
    await settle();
    expect(h.agents.flatMap((agent) => agent.prompts)).toHaveLength(2);
    expect(h.host.db.queued(made.id).map((message) => message.text)).toEqual(["carry on here"]);
    expect([h.host.holds.held(made.id), queueStopped(h.host.db, made.id)]).toEqual([false, true]);
  });

  it("moves a queue the user stopped without starting it", async () => {
    const h = await testHost();
    const { made, moving, briefed } = await briefing(h);
    setQueueStopped(h.host.db, made.id, true);
    briefed();
    expect(await moving).toBeNull();
    await settle();
    expect(h.agents.flatMap((agent) => agent.prompts)).toHaveLength(2);
    expect(h.host.db.queued(made.id).map((message) => message.text)).toEqual(["carry on here"]);
    expect([h.host.holds.held(made.id), queueStopped(h.host.db, made.id)]).toEqual([false, true]);
  });

  it("only moves a session of its own to a project that exists", async () => {
    const h = await testHost();
    const made = await chat(h);
    const projectId = h.host.db.addProject(h.folder, "work", true);
    const child = h.add({ parentId: made.id });
    expect(await move(h, child.id, projectId)).toMatchObject({ code: "bad_request" });
    expect(await move(h, made.id, "gone")).toMatchObject({ code: "not_found" });
    expect(await move(h, "gone", projectId)).toMatchObject({ code: "not_found" });
    expect(h.host.db.thread(made.id)).toMatchObject({ projectId: null, cwd: made.cwd });
  });

  it("removes its folder only when it is empty and no session is left in it", async () => {
    const h = await testHost();
    const erase = (id: string) => h.call(h.client(), "threads.delete", { id });
    const shared = await chat(h);
    const other = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: shared.cwd })) as Row;
    await erase(shared.id);
    expect(existsSync(shared.cwd)).toBe(true);
    await erase(other.id);
    expect(existsSync(shared.cwd)).toBe(false);
    const outer = await chat(h);
    mkdirSync(join(outer.cwd, "output"));
    const inner = (await h.call(h.client(), "threads.create", { ...NOTHING, cwd: join(outer.cwd, "output") })) as Row;
    await erase(inner.id);
    expect(existsSync(join(outer.cwd, "output"))).toBe(true);
    const kept = await chat(h);
    writeFileSync(join(kept.cwd, "notes.txt"), "mine");
    await erase(kept.id);
    expect(readFileSync(join(kept.cwd, "notes.txt"), "utf8")).toBe("mine");
  });
});
