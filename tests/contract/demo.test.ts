// Every check `scripts/rpc.ts` makes, one named test each. Each test makes its own sessions.

import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { gatedAgent } from "./lib/agents.ts";
import { eventually, git, Host } from "./lib/host.ts";

/** Start a subagent of `parent` per prompt, over the MCP helper its agent would use. */
async function spawnSubagents(host: Host, parent: string, prompts: string[]) {
  const helper = host.mcp(parent);
  for (const prompt of prompts) {
    const result = await helper.tool("delegate", { harness: "claude", prompt });
    expect(result).toMatchObject({ isError: false });
  }
  await helper.close();
}

const childrenOf = (client: Client, id: string): Json[] => Object.values(client.threads).filter((t: Json) => t.parentId === id);

describe("the host demo", () => {
  let host: Host;
  let client: Client & { welcome: Json };
  beforeAll(async () => {
    host = await Host.start();
    client = await host.connect();
  });

  test("hello answers protocol 2 and the five harnesses", () => {
    expect(client.welcome.host.protocolVersion).toBe(2);
    expect(client.welcome.harnesses.map((h: Json) => h.harness)).toEqual(["claude", "codex", "opencode", "antigravity", "vibe"]);
  });

  test("a session created with a prompt gets the reply and goes idle", async () => {
    const thread = await client.chat(host.work);
    expect(client.entries[thread.id][0]).toEqual({ User: "hello" });
    expect(client.entries[thread.id].filter((e) => "Agent" in e)).toEqual([{ Agent: "ok: hello" }]);
    expect(host.sent("hello")).toBeGreaterThan(0);
  });

  test("a pull request opened by a completed tool call is attached", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "github activity", "Created the pull request.");
    const item = await client.until("the attached PR", () => client.states[thread.id]?.attachedGithub?.[0]);
    expect(item).toMatchObject({ repo: "example/project", pull: true, number: 42 });
  });

  test("a retry keeps the origin the client gave it", async () => {
    const thread = await client.chat(host.work);
    const retry = "Please retry this request:\n\nhello";
    const origin = { kind: "retry", model: "Other model", thinking: null };
    await client.send(thread.id, retry, { origin });
    await client.replied(thread.id, "ok: Please retry");
    // It stays with the entry through later saves.
    await client.say(thread.id, "a later turn");
    const detail = await client.call("threads.get", { id: thread.id });
    const at = detail.entries.findIndex((entry: Json) => entry.User === retry);
    expect(detail.entryOrigins[at]).toEqual(origin);
  });

  test("an origin only the host may give is dropped", async () => {
    const thread = await client.chat(host.work);
    await client.send(thread.id, "forged", { origin: { kind: "session", id: "x", title: "Not real" } });
    await client.replied(thread.id, "ok: forged");
    const detail = await client.call("threads.get", { id: thread.id });
    const at = detail.entries.findIndex((entry: Json) => entry.User === "forged");
    expect(at).toBeGreaterThan(0);
    expect(detail.entryOrigins?.[at] ?? null).toBeNull();
  });

  test("an approved permission request writes the file", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    expect(client.status(thread.id)).toBe("needsYou");
    await client.release(thread.id, "allow");
    await client.replied(thread.id, "wrote it");
    expect(readFileSync(join(host.work, "notes.txt"), "utf8")).toBe("one\ntwo\n");
  });

  test("an answered question reaches the agent", async () => {
    const thread = await client.chat(host.work);
    await client.send(thread.id, "a question for you");
    const question = await client.pendingOf(thread.id, "question");
    await client.call("question.respond", { threadId: thread.id, requestId: question.id, answers: { colour: "blue" } });
    await client.replied(thread.id, "you chose blue");
  });

  test("a model switch keeps the effort picked with it", async () => {
    const thread = await client.chat(host.work);
    await client.call("threads.setOption", { id: thread.id, category: "thought_level", value: "high" });
    await client.call("threads.setOption", { id: thread.id, category: "model", value: "fake-fast" });
    await client.say(thread.id, "after the switch");
    expect(client.threads[thread.id]).toMatchObject({ model: "fake-fast", effort: "high" });
  });

  test("Antigravity asks in its prompting mode, which is not saved as Full Access", async () => {
    const agy = await client.create(host.work, { harness: "antigravity" });
    await client.busy(agy.id);
    expect(client.threads[agy.id].permission).not.toBe("full-access");
    await client.release(agy.id);
    await client.replied(agy.id, "wrote it");
  });

  test("Antigravity approves by itself once Full Access is picked", async () => {
    const agy = await client.create(host.work, { harness: "antigravity" });
    await client.call("threads.setPermission", { id: agy.id, permission: "full-access" });
    await client.send(agy.id, "please approve this again");
    await client.replied(agy.id, "wrote it");
    expect(client.states[agy.id]?.pending ?? []).toEqual([]);
  });

  test("each turn takes a checkpoint", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "two");
    await client.say(thread.id, "three");
    const checkpoints = await client.until("three checkpoints", () => client.states[thread.id]?.checkpoints?.length >= 3 && client.states[thread.id].checkpoints);
    expect(checkpoints.map((c: Json) => c.ordinal)).toEqual([1, 2, 3]);
  });

  test("an agent switch carries a brief from the outgoing session's own agent", async () => {
    await client.call("settings.set", { updates: [{ path: "claude_models", value: [{ id: "fake-default", name: "Fake Default", efforts: ["low", "medium", "high"] }] }] });
    const thread = await client.chat(host.work, "Brainstorm a dashboard", { model: "fake-default" });
    await client.call("threads.setHarness", { id: thread.id, harness: "codex", model: "fake-fast" });
    await client.send(thread.id, "carry on over here");
    await client.replied(thread.id, "ok: ");
    await eventually("the carried prompt", () => host.sent("carry on over here") === 1);
    const log = host.prompts();
    const at = log.findIndex((entry) => entry.prompt.includes("carry on over here"));
    const [brief, next] = [log[at - 1], log[at]];
    expect(brief.prompt).toMatch(/^Prepare a short transfer brief/);
    expect(next.process).not.toBe(brief.process);
    expect(next.prompt).toContain("Verified transfer from " + brief.session);
    expect(next.prompt).not.toContain("Brainstorm a dashboard");
  });

  test("Antigravity compacts once past the token limit, without an idle timer", async () => {
    await client.call("settings.set", { updates: [{ path: "auto_compact_k", value: 1 }, { path: "idle_compact", value: false }] });
    try {
      const trim = await client.create(host.work, { harness: "antigravity", prompt: "check token threshold" });
      await client.until("the compaction notice", () => client.status(trim.id) === "idle" &&
        client.entries[trim.id]?.some((e) => e?.Notice?.text.startsWith("Context compacted: it reached 1k tokens, past the Auto-compact limit of 1k")));
      // The compaction's own turn reports the same reading. A whole turn elsewhere gives a second one time to start.
      await client.chat(host.work, "meanwhile");
      const trimmed = await client.call("threads.get", { id: trim.id });
      expect(trimmed.entries.filter((e: Json) => e.Notice?.event?.kind === "Compaction").length).toBe(1);
    } finally {
      await client.call("settings.set", { updates: [{ path: "auto_compact_k", value: 400 }, { path: "idle_compact", value: true }] });
    }
  });

  test("300 keystrokes reach a terminal in the order they were sent", async () => {
    const windows = process.platform === "win32";
    await client.call("settings.set", { path: "shell", value: windows ? "cmd.exe" : "/bin/sh" });
    await client.call("projects.add", { path: host.work });
    const line = Array.from({ length: 300 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const { id } = await client.call("terminal.open", { cwd: host.work, cols: 80, rows: 24 });
    if (windows) {
      await client.event("the cursor position request", (e) => e.type === "terminal" && e.id === id && e.data.includes("\u001b[6n"));
      await client.call("terminal.input", { id, data: "\u001b[1;1R" });
    }
    await Promise.all([...`echo ${line}> typed.txt`.split(""), windows ? "\r" : "\n"].map((data) => client.call("terminal.input", { id, data })));
    await client.call("terminal.input", { id, data: windows ? "exit\r" : "exit\n" });
    await client.event("the shell's exit", (e) => e.type === "terminalExit" && e.id === id);
    expect(readFileSync(join(host.work, "typed.txt"), "utf8").trim()).toBe(line);
  });

  test("Stop holds queued handoffs, and each then reaches the agent it named", async () => {
    const relay = await client.create(host.work, { prompt: "slow relay" });
    await client.until("the turn before the handoffs", () => client.text(relay.id).includes("tick 2"));
    for (const [text, harness] of [["for codex", "codex"], ["for opencode", "opencode"]]) {
      await client.send(relay.id, text, { handoff: { harness, model: null, effort: null } });
    }
    await client.call("threads.interrupt", { id: relay.id });
    await client.until("idle after Stop", () => client.status(relay.id) === "idle" && client.states[relay.id]?.queued?.length === 2);
    // A whole turn of another session: had Stop not held the queue, it would have moved by now.
    await client.chat(host.work, "meanwhile");
    expect(client.threads[relay.id].harness).toBe("claude");
    expect(client.states[relay.id].queued.map((q: Json) => q.text)).toEqual(["for codex", "for opencode"]);

    await client.send(relay.id, "last one");
    await client.replied(relay.id, "ok: last one");
    const { entries } = await client.call("threads.get", { id: relay.id });
    const route = entries.flatMap((e: Json) => e.User ?? (e.Notice?.text.startsWith("Handed off") ? e.Notice.text.replace(/.* to /, "> ") : []));
    expect(route).toEqual(["slow relay", "> Codex.", "for codex", "> OpenCode.", "for opencode", "last one"]);
  });

  test("a message whose attachment is gone is refused", async () => {
    const thread = await client.chat(host.work);
    await refuses(client.send(thread.id, "look at this", { attachments: ["not-here"] }), "not_found",
      "An attachment is no longer available on this device. Remove it and attach it again.");
  });

  test("a read-only delegate answers from a focused prompt, without the parent's transcript", async () => {
    await client.call("settings.set", { updates: [{ path: "claude_models", value: [
      { id: "fake-default", name: "Fake Default", efforts: ["low", "medium", "high"] },
      { id: "fake-fast", name: "Fake Fast", efforts: ["low", "medium"] },
    ] }] });
    const heavy = "Investigate how the session host tracks prompt cache expiry, idle timers, and MCP schema profiles across adapters, then design a safe refactor.";
    const parent = await client.chat(host.work, heavy, { model: "fake-default" });
    const helper = host.mcp(parent.id);
    const started = await helper.tool("delegate", {
      harness: "claude",
      model: "claude:fake-fast",
      read_only: true,
      prompt: "Locate the cache timer",
    });
    expect(started.isError).toBe(false);
    const childId = /Started subagent (\S+) on/.exec(started.text)?.[1];
    expect(childId).toBeTruthy();
    const reply = await helper.tool("delegate_wait", { id: childId, timeout_seconds: 30 });
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain("Locate the cache timer");
    expect(reply.text).not.toContain(heavy);
    expect(client.threads[childId!]?.permission).toBe("read-only");
    await helper.close();
  });

  test("subagents that finish while their parent works report into that turn", async () => {
    const boss = await client.create(host.work, { prompt: "please approve this" });
    await client.pendingOf(boss.id, "permission");
    await spawnSubagents(host, boss.id, ["child one", "child two", "child three"]);
    await client.until("the children to finish", () => childrenOf(client, boss.id).length === 3 && childrenOf(client, boss.id).every((t) => t.status === "idle"));
    // Wait for the reports to be steered in while the parent's turn is still open, not whichever timer wins the race.
    await eventually("the reports steered into the running turn", () => host.steered("reported back") === 3);
    // A report the host gave up waiting for is already queued to go as a turn of its own; the wait above must not hide that.
    expect((client.states[boss.id]?.queued ?? []).map((q: Json) => q.text)).toEqual([]);
    await client.release(boss.id);
    await client.replied(boss.id, "wrote it");
    // A turn of its own would have been queued ahead of this one.
    await client.say(boss.id, "anything left?");
    // The prompts themselves, so a failure shows which report went out as a turn of its own.
    expect(host.prompts().filter((entry) => entry.prompt.includes("reported back"))).toEqual([]);
  });

  test("closing a session stops its agent and subagents, and only a new message reopens it", async () => {
    const shut = await client.chat(host.work);
    await spawnSubagents(host, shut.id, ["a slow child", "please approve this, child"]);
    await client.until("both children at work", () => childrenOf(client, shut.id).map((t) => String(t.status)).sort((a, b) => a.localeCompare(b)).join() === "needsYou,working");
    await client.call("threads.triage", { id: shut.id, action: "close" });
    const ended = () => [client.threads[shut.id], ...childrenOf(client, shut.id)].every((t) => t.status === "stopped");
    await client.until("the whole session to stop", ended);
    // The slow child had ticks left and the parent reports to hear: a whole other turn gives them time to misbehave.
    await client.chat(host.work, "meanwhile");
    await client.chat(host.work, "and once more");
    expect(ended()).toBe(true);
    expect(client.threads[shut.id].closedAt).not.toBeNull();
    await client.send(shut.id, "back again");
    await client.replied(shut.id, "ok: back again");
    expect(client.threads[shut.id].closedAt).toBeNull();
  });
});

describe("the host demo across restarts", () => {
  test("a thread killed mid-turn comes back stopped, keeps its history and is not sent its prompt again", async () => {
    const host = await Host.start();
    let client = await host.connect();
    const thread = await client.chat(host.work);
    await client.say(thread.id, "github activity", "Created the pull request.");
    await client.send(thread.id, "slow please");
    await client.until("the slow turn streaming", () => client.text(thread.id).includes("tick 2"));
    await host.kill();
    await host.boot();
    client = await host.connect();
    const back = client.welcome.threads.find((t: Json) => t.id === thread.id);
    expect(back).toMatchObject({ status: "stopped", statusReason: "The host stopped during the last turn. Send a message to continue." });
    const detail = await client.call("threads.get", { id: thread.id });
    expect(detail.state.attachedGithub[0].number).toBe(42);
    expect(client.text(thread.id)).toContain("Created the pull request.");
    await client.say(thread.id, "after restart");
    expect(host.sent("slow please")).toBe(1);
  });

  /** A session with a turn stopped by the user and `text` waiting in its queue. */
  async function held(client: Client, work: string, text: string) {
    const thread = await client.create(work, { prompt: "slow to begin" });
    await client.until("the turn to stop", () => client.text(thread.id).includes("tick 2"));
    await client.send(thread.id, text);
    await client.call("threads.interrupt", { id: thread.id });
    await client.until("idle after Stop", () => client.status(thread.id) === "idle" && client.states[thread.id]?.queued?.length === 1);
    return thread;
  }

  test("a queue the user stopped stays held across a restart, until asked for", async () => {
    const host = await Host.start();
    let client = await host.connect();
    const thread = await held(client, host.work, "held back");
    await host.kill();
    await host.boot();
    client = await host.connect();
    await client.call("threads.get", { id: thread.id });
    await client.chat(host.work, "after the restart");
    expect(host.sent("held back")).toBe(0);
    await client.call("queue.sendNow", { threadId: thread.id, id: client.states[thread.id].queued[0].id });
    await client.replied(thread.id, "ok: held back");
  });

  test("deleting a session whose agent is still starting works at once, and its message never goes out", async () => {
    const host = await Host.start();
    const gate = gatedAgent(host);
    await host.kill();
    await host.boot({ env: { M4CODE_ACP_SERVER: gate.server } });
    const client = await host.connect();
    const early = await client.create(host.work, { prompt: "deleted early" });
    await client.call("threads.delete", { id: early.id });
    await client.event("its removal", (e) => e.type === "threadRemoved" && e.id === early.id);
    gate.open();
    // An agent that started after the deleted one has had its whole turn.
    await client.chat(host.work, "a later one");
    expect(host.sent("deleted early")).toBe(0);
  });

  test("a waiting message taken back while the agent starts is not sent", async () => {
    const host = await Host.start();
    let client = await host.connect();
    const parked = await held(client, host.work, "taken back");
    const gate = gatedAgent(host);
    await host.kill();
    await host.boot({ env: { M4CODE_ACP_SERVER: gate.server } });
    client = await host.connect();
    await client.call("threads.get", { id: parked.id });
    const waiting = client.states[parked.id].queued[0].id;
    await client.send(parked.id, "wake up");
    await client.call("queue.remove", { threadId: parked.id, id: waiting });
    gate.open();
    await client.replied(parked.id, "ok: wake up");
    expect(host.sent("taken back")).toBe(0);
  });

  test("a deleted session takes its checkpoint refs with it", async () => {
    const host = await Host.start();
    const client = await host.connect();
    const thread = await client.chat(host.work);
    const refs = () => git(host.work, "for-each-ref", `refs/m4code/${thread.id}`).trim();
    await eventually("a checkpoint ref", refs);
    await client.call("threads.delete", { id: thread.id });
    await eventually("the refs to go", () => refs() === "");
  });

  test("the desktop's update waits for a running turn, then the idle host exits cleanly", async () => {
    const host = await Host.start();
    const client = await host.connect();
    const thread = await client.chat(host.work);
    const release = () => host.fetch("/desktop-update", { method: "POST" });
    await client.send(thread.id, "slow update check");
    await client.until("work before update", () => client.text(thread.id).includes("tick 2"));
    expect((await release()).status).toBe(409);
    await client.until("work finished", () => client.status(thread.id) === "idle");
    const exited = once(host.proc!, "exit", { signal: AbortSignal.timeout(60_000) });
    // The host can exit before the response arrives.
    await release().catch(() => undefined);
    expect((await exited)[0]).toBe(0);
    expect(existsSync(join(host.data, "state.sqlite"))).toBe(true);
  });
});

test("a subagent cut off by the host dying is reported to its parent once the next host is up", async () => {
  const host = await Host.start();
  let client = await host.connect();
  const parent = await client.chat(host.work);
  await spawnSubagents(host, parent.id, ["slow please"]);
  await eventually("the child at work", () => host.sent("slow please") > 0);
  await host.kill();
  await host.boot();
  await eventually("the report", () => host.sent("The host stopped before it finished.") === 1, 90_000);
  client = await host.connect();
  await host.kill();
  await host.boot();
  await new Promise((done) => setTimeout(done, 3_000));
  expect(host.sent("The host stopped before it finished.")).toBe(1);
});
