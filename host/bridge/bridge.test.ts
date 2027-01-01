import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { Effect, Fiber } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { repo, sh, tempDir } from "../git/test-repo.ts";
import { askHost, DETACHED_ASK, takeRequests, registerBridgeSecret } from "../mcp/files.ts";
import { allTools } from "../mcp/tools.ts";
import { canBlockWrites } from "../platform/write-block.ts";
import { closeTestHosts, type TestHost } from "../test-host.ts";
import { turnEnds } from "../threads/end.ts";
import { createWorktrees } from "../threads/worktrees.ts";
import { HARNESSES } from "../store/wire.ts";
import { answer, linked, pending, requestOf, side, started, WAIT, SECRET } from "./test-side.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

test("starting a session needs a folder m4code may use", async () => {
  const { h, tool, refusal } = await side();
  const caller = h.add();
  expect(await refusal(caller, "start_code_session")).toContain("Say which project or folder");
  expect(await refusal(caller, "start_code_session", { folder: "/nowhere/at/all" })).toContain("No project or folder");
  const outside = tempDir();
  vi.spyOn(h.host.folders, "allows").mockReturnValue(false);
  expect(await refusal(caller, "start_code_session", { folder: outside })).toBe(
    "That folder is outside the folders m4code may use.",
  );
  vi.restoreAllMocks();
  h.host.db.addProject(h.folder, "Demo", true);
  expect(await refusal(caller, "start_code_session", { folder: "demo", effort: "huge" })).toContain("Choose low, medium");
  expect(await refusal(caller, "start_code_session", { folder: "demo", prompt: "x".repeat(20_001) })).toContain("too long");
  expect(await refusal(caller, "start_code_session", { folder: "demo", model: "nope" })).toContain("No model “nope”");
  expect(h.host.db.threads()).toHaveLength(1);
  expect(await tool(caller, "start_code_session", { folder: "DEMO" })).toMatch(/^Started “New session” \(id .+\) in .+\.$/);
  const [made] = h.host.db.threads().filter((thread) => thread.id !== caller.id);
  expect(h.host.db.linkedSessions(caller.id)).toEqual([made!.id]);
});

test("a linked session starts in its worktree and can wrap up without losing its pushed branch", async () => {
  const { a, b } = await linked();
  const project = await repo();
  writeFileSync(join(project, "a.txt"), "a");
  await sh(project, "add", ".");
  await sh(project, "commit", "-qm", "a");
  const projectId = b.h.host.db.addProject(project, "demo", true);
  const trees = createWorktrees(b.h.host, { store: join(b.h.folder, "worktrees") });
  vi.spyOn(b.h.host.worktrees, "startIn").mockImplementation(trees.startIn);
  const caller = a.h.add();
  const args = { device: "Studio Mac", folder: "demo", prompt: "Check the layout" };
  const reply = await a.tool(caller, "start_code_session", { ...args, worktree: "phone" });
  const thread = b.h.host.db.threads()[0]!;
  expect(thread).toMatchObject({ projectId, worktree: expect.stringMatching(/[/\\]phone$/) });
  expect(thread.cwd).toBe(thread.worktree);
  expect(reply).toContain(thread.cwd);
  expect(readFileSync(join(thread.cwd, "a.txt"), "utf8")).toBe("a");
  expect(a.sent[0]?.body.tool).toBe("start_worktree_session");
  await vi.waitFor(() => expect(b.h.agents[0]?.prompts).toHaveLength(1), WAIT);
  expect(b.h.agents[0]!.promptText(0)).toContain(args.prompt);

  const remote = tempDir();
  await sh(remote, "init", "--bare", "-q", "-b", "main");
  await sh(project, "remote", "add", "origin", remote);
  await sh(project, "push", "-q", "origin", "main");
  await sh(thread.cwd, "commit", "-qm", "layout", "--allow-empty");
  await sh(thread.cwd, "push", "-qu", "origin", "phone");
  const tip = await sh(remote, "rev-parse", "refs/heads/phone");

  await b.tool(thread, "switch_worktree", { worktree: "main" });
  b.h.agents[0]!.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(b.h.agents[1]?.prompts).toHaveLength(1), WAIT);
  expect(b.h.host.db.thread(thread.id)?.cwd).toBe(project);
  await b.tool(thread, "delete_worktree", { worktree: thread.cwd });
  expect(existsSync(thread.cwd)).toBe(false);
  expect(await sh(project, "rev-parse", "refs/heads/phone")).toBe(tip);
  await b.tool(thread, "close_session", { id: thread.id });
  b.h.agents[1]!.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(b.h.host.db.thread(thread.id)?.closedAt).not.toBe(null), WAIT);
});

test("an invalid worktree cannot silently start a session in the project", async () => {
  const { h, refusal } = await side();
  h.host.db.addProject(h.folder, "Demo", true);
  const caller = h.add();
  for (const worktree of ["", "main", "../escape", true]) {
    expect(await refusal(caller, "start_code_session", { folder: "demo", worktree })).toContain("worktree");
  }
  expect(h.host.db.threads()).toHaveLength(1);
});

test("an agent reaches another harness only where cross-harness subagents are on", async () => {
  const { h, refusal } = await side();
  h.host.db.addProject(h.folder, "demo", true);
  const caller = h.add({ harness: "codex" });
  const other = h.add({ harness: "claude" });
  expect(h.host.settings.set([["claude_models", [{ id: "opus", name: "Opus" }]]], false)).toBe(null);
  expect(h.host.settings.set([["custom_subagents.codex_cross_harness", false]], false)).toBe(null);
  await Effect.runPromise(h.host.harnesses.list);
  const off = "Cross-harness subagents are off for this session's harness in Settings → Harnesses.";
  expect(await refusal(caller, "start_code_session", { folder: "demo", model: "claude:opus" })).toBe(off);
  expect(await refusal(caller, "send_session_message", { id: other.id, message: "hi" })).toBe(off);
  expect(h.host.db.threads()).toHaveLength(2);
  expect(h.agents).toEqual([]);
});

test("search finds sessions by what was said and filters them, and reading pages through", async () => {
  const { h, tool } = await side();
  const first = h.add({ title: "Refactor auth", status: "idle", lastActivity: 200 });
  const second = h.add({ title: "Misc notes", harness: "codex", model: "gpt-5", lastActivity: 100 });
  h.host.db.setStamp(second.id, "closed", 150);
  h.host.live.appendEntries(second.id, [
    { User: "Why did the websocket reconnect loop stall on Safari?" },
    { Agent: "The cookie wasn't sent over cross-origin WebSocket upgrades." },
  ]);
  const found = await tool(first, "search_sessions", { query: "safari websocket" });
  expect(found).toContain(`id ${second.id}`);
  expect(found).toContain("match:");
  expect(found).toContain("· closed ·");
  expect(found).not.toContain(`id ${first.id}`);
  expect(await tool(first, "search_sessions", { query: "safari", include_closed: false })).toBe("Nothing matches.");
  const byHarness = await tool(first, "search_sessions", { harness: "codex" });
  expect(byHarness).toContain(`id ${second.id}`);
  expect(byHarness).not.toContain(`id ${first.id}`);
  const listed = await tool(first, "list_code_sessions", {});
  expect(listed).toContain("this session");
  expect(listed).not.toContain(second.id);
  expect(await tool(first, "list_code_sessions", { status: "closed", include_closed: true })).toContain(second.id);
  const page = await tool(first, "read_code_session", { id: second.id, start: 1, lines: 1 });
  expect(page).toContain("Showing lines 1–1 of 2");
  expect(page).toContain("Safari");
  expect(page).not.toContain("cookie");
  const past = await tool(first, "read_code_session", { id: second.id, start: 9 });
  expect(past).toContain("the conversation has 2 lines");
  expect(past).not.toContain("Showing");
});

test("messaging, closing and setting the effort of another session", async () => {
  const { h, tool, refusal } = await side();
  const caller = h.add({ title: "Caller" });
  const other = h.add({ title: "Other session" });
  expect(await refusal(caller, "send_session_message", { id: caller.id, message: "hi" })).toContain("this session itself");
  expect(await refusal(caller, "send_session_message", { id: "nobody", message: "hi" })).toContain("No session has that id");
  expect(await refusal(caller, "send_session_message", { id: other.id, message: " " })).toContain("Write the message");
  const native = h.add({ native: true, parentId: caller.id });
  expect(await refusal(caller, "send_session_message", { id: native.id, message: "hi" })).toContain("managed natively");
  expect(await tool(caller, "send_session_message", { id: other.id, message: "Please check the build." })).toContain(
    "Message sent to “Other session”",
  );
  await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), WAIT);
  expect(h.host.db.entries(other.id)[0]).toEqual({ User: "Please check the build." });

  expect(await tool(caller, "set_model", { id: other.id, effort: "high" })).toContain("Other session");
  expect(h.host.db.thread(other.id)?.effort).toBe("high");
  expect(h.host.db.thread(caller.id)?.effort).toBe(null);
  expect(await refusal(caller, "set_model", { id: other.id })).toContain("Give a model");

  await Effect.runPromise(h.host.sessions.stop([other.id], 5_000));
  expect(await tool(caller, "close_session", { id: other.id })).toContain("Closed");
  expect(h.host.db.thread(other.id)?.closedAt).not.toBe(null);
  expect(await tool(caller, "close_session", { id: other.id, closed: false })).toContain("Reopened");
  expect(h.host.db.thread(other.id)?.closedAt).toBe(null);
});

test("a wait answers with the reply to its own message, after whatever was running", async () => {
  const { h, tool } = await side();
  const caller = h.add();
  const { thread, agent } = await started(h, { title: "Busy" });
  const waiting = tool(caller, "send_session_message", { id: thread.id, message: "second", wait: true });
  await vi.waitFor(() => expect(h.host.db.queued(thread.id)).toHaveLength(1), WAIT);
  agent.says("answer to the first");
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  agent.says("answer to the second");
  agent.prompts[1]!.answer({ stopReason: "end_turn" });
  expect(await waiting).toBe(`Reply from “Busy” (id ${thread.id}):\n\nanswer to the second`);
});

test("closing this session waits for its turn, and keeps one with a message waiting", async () => {
  const { h, tool } = await side();
  const { thread, agent } = await started(h);
  expect(await tool(thread, "close_session", { id: thread.id })).toContain("closes when your turn ends");
  expect(h.host.db.thread(thread.id)?.closedAt).toBe(null);
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(h.host.db.thread(thread.id)?.closedAt).not.toBe(null), WAIT);

  const owed = h.add({ status: "idle" });
  h.host.db.enqueue(owed.id, { id: "q", text: "one more thing", attachments: [], createdAt: 1 });
  expect(await tool(owed, "close_session", { id: owed.id })).toContain("closes when your turn ends");
  await new Promise((done) => setTimeout(done, 1_200));
  expect(h.host.db.thread(owed.id)?.closedAt).toBe(null);
});

test("a session is found on a computer that shares this one's name", async () => {
  const { h, tool, refusal, sent } = await side({ request: () => Effect.succeed({ ok: true, text: "from the twin" }) });
  const here = h.add();
  h.host.db.upsertPeer({
    hostId: "twin",
    hostName: h.host.hostName,
    address: "http://twin",
    token: "t",
    returnDeviceId: null,
    lastReachedAt: 1,
    lastError: null,
  });
  h.host.peerBook.recordThreads("twin", [{ ...here, id: "there" }]);
  for (const device of [undefined, h.host.hostName]) {
    expect(await tool(here, "read_code_session", { id: "there", device })).toBe("from the twin");
    expect(await tool(here, "read_code_session", { id: here.id, device })).toContain("No conversation yet.");
  }
  expect(await refusal(here, "read_code_session", { id: "there", device: "nobody" })).toContain("No device “nobody”");
  expect(sent).toHaveLength(2);
});

test("a handoff waits until the turn that asked for it ends", async () => {
  const { h } = await side();
  const thread = h.add({ status: "working" });
  const waiting = Effect.runPromise(turnEnds(h.host, thread.id, 10_000, 5));
  setTimeout(() => h.host.db.setStatus(thread.id, "idle", null, false), 20);
  expect(await waiting).toBe(true);
  // A session that is gone counts as finished, and one still working past its patience does not.
  expect(await Effect.runPromise(turnEnds(h.host, "gone", 50, 5))).toBe(true);
  h.host.db.setStatus(thread.id, "working", null, false);
  expect(await Effect.runPromise(turnEnds(h.host, thread.id, 20, 5))).toBe(false);
});

test("reads, messages, closes and moves go across linked devices, and never a second hop", async () => {
  const { a, b } = await linked();
  const project = join(b.h.folder, "my-app");
  mkdirSync(project);
  b.h.host.db.addProject(project, "my-app", true);
  const source = join(a.h.folder, "my-app");
  mkdirSync(source);
  const projectId = a.h.host.db.addProject(source, "my-app", true);
  const other = a.h.add();
  const moving = a.h.add({ cwd: source, projectId, title: "Build release", effort: "high", status: "idle", permission: "auto" });
  a.h.host.live.appendEntries(moving.id, [{ User: "Prepare the release notes" }, { Agent: "Drafted the changelog for v1.0." }]);

  expect(await a.tool(other, "set_session_device", { id: moving.id, device: "Studio Mac" })).toContain("Studio Mac");
  expect(a.h.host.db.thread(moving.id)).toBe(null);
  const [moved, ...more] = b.h.host.db.threads();
  expect(more).toEqual([]);
  expect(moved).toMatchObject({ title: "Build release", effort: "high", permission: "auto", cwd: project });
  expect(b.h.host.db.threadMeta(moved!.id)).toMatchObject({ seedHistory: true });
  expect(b.h.host.db.entries(moved!.id)).toHaveLength(3);

  expect(await a.tool(other, "search_sessions", { device: "Studio Mac", query: "changelog" })).toContain(moved!.id);
  expect(await a.tool(other, "read_code_session", { device: "Studio Mac", id: moved!.id })).toContain("Drafted the changelog");
  expect(await a.tool(other, "close_session", { device: "Studio Mac", id: moved!.id })).toContain("Closed");
  expect(b.h.host.db.thread(moved!.id)?.closedAt).not.toBe(null);
  expect(await a.tool(other, "start_code_session", { device: "Studio Mac", folder: "my-app" })).toContain(
    "(on device Studio Mac)",
  );
  expect(await a.refusal(other, "read_code_session", { device: "Studio Mac", id: "nobody" })).toContain("No session has that id");
  expect(a.sent.every((one) => one.url === "http://studio/peer-bridge")).toBe(true);
  expect(b.sent).toEqual([]);
});

test("a moved session leaves no copy behind, on whichever device it was", async () => {
  const { a, b } = await linked();
  // It moves itself: its copy goes once its turn has ended.
  const { thread, agent } = await started(a.h, { projectId: null });
  b.h.host.db.addProject(b.h.folder, "far", true);
  expect(await a.tool(thread, "set_session_device", { device: "Studio Mac", folder: "far" })).toContain("End your turn now");
  expect(a.h.host.db.thread(thread.id)).not.toBe(null);
  agent.says("Moved.");
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(a.h.host.db.thread(thread.id)).toBe(null), WAIT);

  // One pulled over from the other desktop.
  const other = a.h.add();
  a.h.host.db.addProject(a.h.folder, "near", true);
  const far = b.h.add({ title: "Far", status: "idle" });
  b.h.host.live.appendEntries(far.id, [{ User: "hello" }]);
  const pull = { id: far.id, source_device: "Studio Mac", device: "local", folder: "near" };
  expect(await a.tool(other, "set_session_device", pull)).toContain("deleted the old copy");
  expect(b.h.host.db.thread(far.id)).toBe(null);

  // What the desktop moving a session says about it is not an agent's to say.
  const kept = b.h.add({ status: "idle" });
  await a.tool(other, "close_session", { device: "Studio Mac", id: kept.id, moved: 0 });
  expect(b.h.host.db.thread(kept.id)?.closedAt).toEqual(expect.any(Number));
  // One that heard more than travelled only closes.
  const grown = b.h.add({ status: "idle" });
  b.h.host.live.appendEntries(grown.id, [{ User: "one" }, { User: "two" }]);
  const said = await Effect.runPromise(b.bridge.peerHttp({ device: "d", scopes: ["orchestrate"] }, { tool: "close_session", args: { id: grown.id, moved: 1 } }));
  expect(said.body).toEqual({ ok: true, text: "closed" });
  expect(b.h.host.db.thread(grown.id)?.closedAt).toEqual(expect.any(Number));
});

test("a move is refused for a busy session, a queued message, this device and an unknown one", async () => {
  const { a, b } = await linked();
  const other = a.h.add();
  const busy = a.h.add({ status: "working", title: "Busy" });
  expect(await a.refusal(other, "set_session_device", { id: busy.id, device: "Studio Mac" })).toContain("is busy (working)");
  const queued = a.h.add({ title: "Waiting" });
  a.h.host.db.enqueue(queued.id, { id: "q", text: "later", attachments: [], createdAt: 1 });
  expect(await a.refusal(other, "set_session_device", { id: queued.id, device: "Studio Mac" })).toContain("has a queued message");
  expect(await a.tool(other, "set_session_device", { id: queued.id, device: "local" })).toContain("is already on");
  expect(await a.refusal(other, "set_session_device", { id: queued.id, device: "Nobody" })).toContain("No device “Nobody”");
  expect(await a.refusal(other, "set_session_device", { id: queued.id })).toContain("Name the target device");
  expect(b.h.host.db.threads()).toEqual([]);
  expect(a.h.host.db.thread(queued.id)?.closedAt).toBe(null);
});

test("/peer-bridge takes a caller that may orchestrate, and only the tools a desktop may forward", async () => {
  const { h, bridge } = await side();
  h.add();
  const ask = (scopes: readonly string[], body: unknown) =>
    Effect.runPromise(bridge.peerHttp({ device: "d", scopes: [...scopes] }, body));
  expect(await ask(["read", "write"], { tool: "list_code_sessions" })).toEqual({ status: 403, body: null });
  expect(await ask(["orchestrate"], {})).toMatchObject({ status: 400 });
  expect(await ask(["orchestrate"], "list_devices")).toMatchObject({ status: 400 });
  // Everything an agent's own server offers that a desktop never forwards.
  const forwarded = [
    "list_code_sessions",
    "search_sessions",
    "search_projects",
    "read_code_session",
    "list_models",
    "start_code_session",
    "send_session_message",
    "set_model",
    "close_session",
  ];
  const others = [...allTools(HARNESSES).map((tool) => tool.name), "ask_user_detach", "cancel_request", "set_tab_title"].filter(
    (tool) => !forwarded.includes(tool),
  );
  for (const tool of others) {
    expect(await ask(["orchestrate"], { tool, args: { command: "echo no", worktree: "x" } }), tool).toEqual({
      status: 200,
      body: { ok: false, text: `m4code peer bridge does not handle ${tool}.` },
    });
  }
  expect(await ask(["orchestrate"], { tool: "list_code_sessions", args: { device: "elsewhere" } })).toMatchObject({
    status: 200,
    body: { ok: true },
  });
});

test("a worker's profile limits what the host answers it, whatever reaches the request folder", async () => {
  const { h, tool, refusal } = await side();
  const parent = h.add();
  const every = [...allTools(HARNESSES).map((one) => one.name), "set_tab_title"];
  const allowed = {
    readonly_worker: [
      "architecture_map",
      "architecture_lookup",
      "lsp_diagnostics",
      "lsp_definition",
      "lsp_references",
      "lsp_symbols",
      "lsp_hover",
      "workspace_context",
    ],
    subagent: [
      "architecture_map",
      "architecture_lookup",
      "lsp_diagnostics",
      "lsp_definition",
      "lsp_references",
      "lsp_symbols",
      "lsp_hover",
      "workspace_context",
      "run_check",
      "read_code_session",
      "search_sessions",
    ],
  };
  for (const [profile, may] of [...Object.entries(allowed), ["nonsense", allowed.readonly_worker] as const]) {
    const worker = h.add({ parentId: parent.id, side: true, permission: "full-access" });
    h.host.db.setThreadMeta(worker.id, { mcpProfile: profile });
    for (const name of every.filter((name) => !may.includes(name))) {
      expect(await refusal(worker, name, { command: "echo no", id: parent.id }), `${profile} ${name}`).toBe(
        `This session may not use ${name}.`,
      );
    }
    expect(await tool(worker, "lsp_hover")).toBe("lsp_hover answered");
    expect(await tool(worker, "architecture_map")).toBe("architecture_map answered");
  }
  expect(h.agents).toEqual([]);
  expect(h.host.db.thread(parent.id)?.closedAt).toBe(null);
});

test("ask_user shows the question and answers with what was chosen, or says it was dismissed", async () => {
  const { h, tool, refusal } = await side();
  const idle = h.add();
  const question = { question: " Which? ", options: [{ label: "A", description: " first " }, "B", { label: " " }] };
  expect(await refusal(idle, "ask_user", question)).toBe("This session is not running, so nobody can see a question.");
  const { thread } = await started(h);
  for (const [args, message] of [
    [{ options: ["A"] }, "Give a non-empty `question`."],
    [{ question: "q" }, "Give at least one option in `options`."],
    [{ question: "q", options: [{ label: "" }] }, "Give at least one option in `options`."],
  ] as const) {
    expect(await refusal(thread, "ask_user", args)).toBe(message);
  }
  const asked = tool(thread, "ask_user", question);
  const shown = await pending(h, thread.id);
  expect(shown.fields).toEqual([
    {
      title: "Which?",
      field: "answer",
      kind: "Choice",
      note: { field: "other", value: null },
      options: [
        { value: "A", label: "A", description: "first" },
        { value: "B", label: "B", description: null },
      ],
    },
  ]);
  answer(h, thread.id, shown.id, "A");
  expect(await asked).toBe("A");

  const custom = tool(thread, "ask_user", question);
  const customShown = await pending(h, thread.id);
  h.host.sessions.tellRunning(thread.id, { type: "answer", requestId: customShown.id, answers: { other: " Mine " } });
  expect(await custom).toBe("Mine");
  const both = tool(thread, "ask_user", question);
  const bothShown = await pending(h, thread.id);
  h.host.sessions.tellRunning(thread.id, { type: "answer", requestId: bothShown.id, answers: { answer: "A", other: " Mine " } });
  expect(await both).toBe("A, Mine");

  const many = tool(thread, "ask_user", { ...question, multi_select: true });
  const second = await pending(h, thread.id);
  expect(second.fields[0]?.kind).toBe("MultiChoice");
  answer(h, thread.id, second.id, ["A", "B"]);
  expect(await many).toBe("A, B");
  const customMany = tool(thread, "ask_user", { ...question, multi_select: true });
  const third = await pending(h, thread.id);
  h.host.sessions.tellRunning(thread.id, { type: "answer", requestId: third.id, answers: { answer: ["A"], other: " Mine " } });
  expect(await customMany).toBe("A, Mine");

  const dismissed = refusal(thread, "ask_user", question);
  answer(h, thread.id, (await pending(h, thread.id)).id, null);
  expect(await dismissed).toBe("The user dismissed the question.");
});

test("a question nobody answered in time stays open, and its answer comes as a message", async () => {
  const { h, tool, refusal } = await side();
  const { thread, agent } = await started(h);
  await expect(tool(thread, "ask_user", { question: "Which?", options: ["A"] }, 1)).rejects.toMatchObject({
    message: DETACHED_ASK,
  });
  const shown = await pending(h, thread.id);
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await new Promise((done) => setTimeout(done, 100));
  expect(h.host.live.state(thread.id).pending).toHaveLength(1);
  answer(h, thread.id, shown.id, "A");
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT);
  expect(agent.promptText(1)).toContain("Which?");
  expect(await tool(thread, "ask_user_async", { question: "Later?", options: ["yes"] })).toContain("is showing in m4code");
  expect((await pending(h, thread.id)).title).toBe("Later?");
  expect(await refusal(h.add(), "ask_user_async", { question: "q", options: ["a"] })).toContain("is not running");
});

/** A session at `permission` whose turn runs, so that a question can be put to its user. */
// A check runs only in an allowed folder, and the temp folder is inside home on Windows only.
const checking = async (h: TestHost, permission: ThreadSummary["permission"]) => {
  h.host.db.addProject(h.folder, "test", true);
  return (await started(h, { permission })).thread;
};
const touch = (name: string) => (process.platform === "win32" ? `New-Item -ItemType File ${name} | Out-Null` : `touch ${name}`);

test("run_check runs nothing in a read-only session and asks in one that asks: only Allow runs it", async () => {
  const { h, tool, refusal } = await side();
  const readOnly = await checking(h, "read-only");
  expect(await refusal(readOnly, "run_check", { command: touch("ran") })).toBe(
    "run_check cannot execute commands in ReadOnly mode.",
  );
  expect(h.host.settings.set([["new_session.permission_mode", null]], false)).toBe(null);
  const unsaid = await checking(h, null);
  expect(await refusal(unsaid, "run_check", { command: touch("ran") })).toContain("ReadOnly");

  const asking = await checking(h, "auto");
  for (const choice of ["decline", "Allow", null]) {
    const run = refusal(asking, "run_check", { command: touch("ran") });
    const shown = await pending(h, asking.id);
    expect(shown.title).toContain(`Allow run_check in ${asking.cwd}?`);
    expect(shown.title).toContain("ran");
    answer(h, asking.id, shown.id, choice);
    expect(await run).toBe(
      choice === null ? "The approval prompt closed before an answer arrived." : "The user declined run_check for this command.",
    );
  }
  expect(readdirSync(asking.cwd)).not.toContain("ran");

  const allowed = tool(asking, "run_check", { command: touch("ran") });
  answer(h, asking.id, (await pending(h, asking.id)).id, "allow");
  expect(await allowed).toContain("check-logs");
  expect(readdirSync(asking.cwd)).toContain("ran");

  const full = await checking(h, "full-access");
  expect(await tool(full, "run_check", { command: touch("unasked") })).toContain("check-logs");
  expect(h.host.live.state(full.id).pending).toEqual([]);
});

test("cancelling a check takes its question away, and an approval out of time leaves it open and runs nothing", async () => {
  const { h, bridge, refusal } = await side();
  const asking = await checking(h, "auto");
  const stopped = refusal(asking, "run_check", { command: touch("ran") });
  await pending(h, asking.id);
  bridge.cancelChecks("another");
  expect(h.host.live.state(asking.id).pending).toHaveLength(1);
  bridge.cancelChecks(asking.id);
  expect(await stopped).toBe("The check was cancelled, and its command stopped.");
  await vi.waitFor(() => expect(h.host.live.state(asking.id).pending).toEqual([]), WAIT);

  const late = Effect.runPromise(Effect.flip(bridge.handle(requestOf(asking, "run_check", { command: touch("ran") }, 4))));
  const shown = await pending(h, asking.id);
  expect((await late).message).toBe("Timed out waiting for command approval.");
  expect(h.host.live.state(asking.id).pending).toHaveLength(1);
  answer(h, asking.id, shown.id, "allow");
  await new Promise((done) => setTimeout(done, 500));
  expect(readdirSync(asking.cwd)).not.toContain("ran");
});

test("the request folder is answered, and word of a caller giving up reaches the question and the check", async () => {
  const { h, bridge } = await side();
  h.host.db.addProject(h.folder, "test", true);
  const { thread, agent } = await started(h, { permission: "auto" });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* bridge.start;
        const data = h.host.data;
        const from = `code:${thread.id}`;
        registerBridgeSecret(thread.id, SECRET);
        const ask = (tool: string, args: unknown, signal?: AbortSignal) =>
          Effect.promise(() => askHost(data, from, tool, args, signal, undefined, SECRET));
        expect((yield* ask("list_devices", {})).text).toContain("this device");
        expect(yield* ask("nothing", {})).toEqual({ ok: false, text: "m4code has no answer for nothing." });

        // The helper gives up on a question the host already shows: it stays open for a later message.
        const question = new AbortController();
        const asked = yield* Effect.forkChild(ask("ask_user", { question: "Which?", options: ["A"] }, question.signal));
        const shown = yield* Effect.promise(() => pending(h, thread.id));
        question.abort();
        yield* Fiber.join(asked);
        yield* Effect.sleep(600);
        agent.prompts[0]!.answer({ stopReason: "end_turn" });
        yield* Effect.sleep(200);
        expect(h.host.live.state(thread.id).pending.map((one) => one.id)).toEqual([shown.id]);
        answer(h, thread.id, shown.id, "A");
        yield* Effect.promise(() => vi.waitFor(() => expect(agent.prompts).toHaveLength(2), WAIT));

        // And on a check: the question goes, and nothing runs.
        const check = new AbortController();
        const running = yield* Effect.forkChild(ask("run_check", { command: touch("ran") }, check.signal));
        yield* Effect.promise(() => pending(h, thread.id));
        check.abort();
        yield* Fiber.join(running);
        yield* Effect.promise(() => vi.waitFor(() => expect(h.host.live.state(thread.id).pending).toEqual([]), WAIT));
        expect(readdirSync(thread.cwd)).not.toContain("ran");
        expect(yield* Effect.promise(() => takeRequests(data))).toEqual([]);
      }),
    ),
  );
});

test("an agent lists and switches its worktrees, moving once its turn has ended", async () => {
  const { h, tool, refusal } = await side();
  const project = await repo();
  writeFileSync(join(project, "a.txt"), "a");
  await sh(project, "add", ".");
  await sh(project, "commit", "-qm", "a");
  const { thread, agent } = await started(h, { cwd: project });
  const listed = await tool(thread, "list_worktrees");
  expect(listed).toContain("- main · branch main · this session is here ·");
  expect(listed).toContain("to switch_worktree.");
  expect(await refusal(thread, "switch_worktree", {})).toContain("Name the worktree");
  expect(await refusal(thread, "switch_worktree", { worktree: "main" })).toBe("This session is already in that worktree.");
  expect(await tool(thread, "switch_worktree", { worktree: "fix", base: "current" })).toContain(
    "m4code makes the worktree and moves this session to fix",
  );
  expect(h.host.db.thread(thread.id)?.cwd).toBe(project);
  expect(h.host.holds.held(thread.id)).toBe(true);
  const notices = () => h.events.filter((event) => event.type === "notify" && event.kind === "finished");
  const before = h.agents.length;
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(h.agents[before]?.prompts).toHaveLength(1), WAIT);
  expect(notices()).toEqual([]);
  expect(h.agents[before]!.promptText(0)).toContain("[m4code notice] This session now works in fix (");
  expect(h.host.db.thread(thread.id)?.cwd).not.toBe(project);
  expect(h.host.holds.held(thread.id)).toBe(false);
  expect(readFileSync(join(h.host.db.thread(thread.id)!.cwd, "a.txt"), "utf8")).toBe("a");
  h.agents[before]!.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(
    () =>
      expect(notices()).toMatchObject([{ type: "notify", threadId: thread.id, body: "Finished.", kind: "finished" }]),
    WAIT,
  );
});

test("an agent deletes a worktree only when nothing busy or uncommitted is in it", async () => {
  const { h, tool, refusal } = await side();
  const project = await repo();
  writeFileSync(join(project, "a.txt"), "a");
  await sh(project, "add", ".");
  await sh(project, "commit", "-qm", "a");
  const caller = h.add({ cwd: project });
  const folder = join(tempDir(), "fix");
  await sh(project, "worktree", "add", "-b", "fix", folder);
  expect(await refusal(caller, "delete_worktree", {})).toContain("Name the worktree");
  expect(await refusal(caller, "delete_worktree", { worktree: "main" })).toContain("The main checkout cannot be deleted");
  expect(await refusal(caller, "delete_worktree", { worktree: "nope" })).toContain("No worktree called “nope”");
  const inside = h.add({ cwd: folder });
  expect(await refusal(inside, "delete_worktree", { worktree: "fix" })).toContain("This session is in that worktree");
  writeFileSync(join(folder, "b.txt"), "b");
  expect(await refusal(caller, "delete_worktree", { worktree: "fix" })).toContain("1 uncommitted file");
  const busy = await started(h, { cwd: folder, title: "Busy" });
  expect(await refusal(caller, "delete_worktree", { worktree: "fix", discard: true })).toContain(
    "Switch it to another worktree, or stop it, first",
  );
  await Effect.runPromise(h.host.sessions.stop([busy.thread.id], 5_000));
  expect(await tool(caller, "delete_worktree", { worktree: "fix", discard: true })).toContain("Removed worktree fix");
  expect(existsSync(folder)).toBe(false);
  expect(h.host.db.thread(inside.id)?.cwd).toBe(project);
});

test("list_models shows what each model takes and what is left of the limits", async () => {
  const { h, tool } = await side();
  const models = [
    { id: "claude-opus-4-6", name: "Opus", efforts: ["low", "medium", "high"] },
    { id: "claude-haiku-4-5", name: "Haiku", efforts: [] },
    { id: "claude-mystery", name: "Mystery" },
  ];
  expect(h.host.settings.set([["claude_models", models]], false)).toBe(null);
  const now = Date.now();
  h.host.db.saveUsageWindow("claude", "five_hour", "5-hour", 45, now + 240 * 60_000, 300);
  h.host.db.saveUsageWindow("codex", "five_hour", "5-hour", 10, now + 240 * 60_000, 300);
  const caller = h.add({ model: "claude-opus-4-6" });
  const text = await tool(caller, "list_models");
  expect(text).toContain("- claude:claude-opus-4-6 · Opus (Claude Code) · efforts: low, medium, high · current");
  expect(text).toContain("claude-haiku-4-5 · Haiku (Claude Code) · no effort control");
  expect(text.split("\n").find((line) => line.includes("claude-mystery"))).not.toContain("effort");
  expect(text).toContain("Usage & pace:");
  expect(text).toContain("Claude Code (claude): 5-hour: 45% used");
  expect(text).toContain("+25 pts ahead");
  expect(text).toContain("Codex (codex): 5-hour: 10% used");
});

test("an audit of a session adds times, results and workers, with secrets taken out", async () => {
  const { h, tool } = await side();
  const caller = h.add();
  const audited = h.add({ status: "idle" });
  const call = (id: string, title: string, kind: string, rest: object) => ({
    Tool: { id, title, kind, status: "Done" as const, content: [], locations: [], subagent: null, ...rest },
  });
  const details = { command: null, stderr: null, output: null, response: null, request: null, server: null, end_line: null };
  h.host.live.appendEntries(audited.id, [
    { User: "Deploy with API_KEY=abc123def" },
    call("t1", "curl -u admin:hunter2 https://example.test", "execute", {
      status: "Failed",
      details: { ...details, stdout: `${"noise ".repeat(100)}DB_PASSWORD=hunter2 denied`, elapsed_ms: 4_200, exit_code: 1, terminal_running: false },
    }),
    call("t2", "Read .env", "read", { content: [{ Text: "TOKEN=s3cr3tvalue\nPORT=80" }], child_thread_id: "child-1" }),
    { Notice: { text: "Spawned subagent Worker.", error: false, threadId: "child-2" } },
  ]);
  const plain = await tool(caller, "read_code_session", { id: audited.id });
  expect(plain).toContain("[tool] curl -u admin:hunter2 https://example.test (Failed)\n[tool] Read .env (Done)\n[m4code] Spawned subagent Worker.");
  expect(plain).not.toContain("→");
  const said = await tool(caller, "read_code_session", { id: audited.id, detail: true });
  for (const secret of ["abc123def", "hunter2", "s3cr3tvalue"]) expect(said).not.toContain(secret);
  expect(said).toMatch(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ user: Deploy with API_KEY=\[redacted\]/);
  expect(said).toContain("(Failed, 4.2s, exit 1)\n  → …");
  expect(said).toContain("DB_PASSWORD=[redacted] denied");
  expect(said).toContain("(Done, worker child-1)\n  → TOKEN=[redacted] PORT=80");
  expect(said).toContain("Spawned subagent Worker. (worker child-2)");
  expect(said.length).toBeLessThan(1_000);
  const page = await tool(caller, "read_code_session", { id: audited.id, detail: true, start: 3, lines: 1 });
  expect(page).toContain("Showing lines 3–3 of 4");
  expect(page).toContain("Read .env");
});

test("a session with no project travels to another device as one", async () => {
  const [from, to] = [await side(), await side()];
  const forwarded = async (at: typeof from, tool: string, args: object) => {
    const reply = await Effect.runPromise(at.bridge.peerHttp({ device: "d", scopes: ["orchestrate"] }, { tool, args }));
    return JSON.parse((reply.body as { text: string }).text);
  };
  const made = from.h.add({ projectId: null, cwd: join(from.h.folder, "scratch"), title: "Just talking" });
  from.h.host.db.saveEntries(made.id, [[0, { User: "hello" }]], 1);
  const transfer = await forwarded(from, "export_session", { id: made.id });
  expect(transfer.projectName).toBeNull();
  const arrived = await forwarded(to, "receive_session", { transfer });
  const row = to.h.host.db.thread(arrived.id);
  expect(row).toMatchObject({ projectId: null, title: "Just talking", cwd: join(to.h.host.data, "chats", arrived.id) });
  expect(arrived.folder).toBe(row?.cwd);
  expect(to.h.host.db.projects()).toEqual([]);
});

test("a session held to its project can't have the host or another session write for it", async () => {
  const { h, tool, refusal } = await side();
  const held = h.add({ projectOnly: true, permission: "full-access" });
  for (const name of ["run_as_admin", "run_with_secret", "start_code_session", "send_session_message", "set_session_device", "switch_worktree", "delete_worktree"])
    expect(await refusal(held, name, { id: "x" }), name).toBe(`The user lets this session write only in its project, so it may not use ${name}.`);
  expect(await tool(held, "list_devices")).toContain("this device");
});

test("a request with no secret, or for a session that was never started, is refused", async () => {
  const { h, bridge } = await side();
  const thread = h.add();
  const call = { ...requestOf(thread, "list_devices", {}) };
  const why = (request: typeof call) => Effect.runPromise(Effect.flip(bridge.handle(request))).then((error) => error.message);
  const { secret: _, ...bare } = call;
  expect(await why(bare)).toBe("Invalid session credential.");
  expect(await why({ ...bare, from: `code:${h.add().id}` })).toBe("Invalid session credential.");
});

test.skipIf(!canBlockWrites())("run_check is held to the project of the session that asks", async () => {
  const { h, tool } = await side();
  const outside = join(h.folder, "..", `${basename(h.folder)}-outside`);
  h.host.db.addProject(h.folder, "Demo", true);
  const command = `echo in > in.txt; echo out > "${outside}"`;
  const held = h.add({ projectOnly: true, permission: "full-access" });
  expect(await tool(held, "run_check", { command })).toMatch(/Operation not permitted|UnauthorizedAccessException/);
  expect([existsSync(join(h.folder, "in.txt")), existsSync(outside)]).toEqual([true, false]);
  await tool(h.add({ permission: "full-access" }), "run_check", { command });
  expect(existsSync(outside)).toBe(true);
  rmSync(outside);
});
