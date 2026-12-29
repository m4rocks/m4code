// `message.send`, the queue, permission requests, questions and what each turn leaves in the conversation.

import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { Host } from "./lib/host.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const row = (id: string) => client.threads[id];
const state = (id: string) => client.states[id];
const queued = (id: string) => (state(id)?.queued ?? []).map((q: Json) => q.text);
const users = (id: string) => (client.entries[id] ?? []).flatMap((e) => e?.User ?? []);
const tool = (id: string, call: string) => client.entries[id]?.find((e) => e?.Tool?.id === call)?.Tool;

describe("message.send", () => {
  test("to an idle session: sent", async () => {
    const thread = await client.chat(host.work);
    expect(await client.send(thread.id, "next")).toEqual({ queued: false, outcome: "sent" });
    await client.replied(thread.id, "ok: next");
  });

  test("to a busy session: queued, and it runs when the turn ends", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    expect(await client.send(thread.id, "after this")).toEqual({ queued: true, outcome: "queued" });
    await client.until("in the queue", () => queued(thread.id).join() === "after this");
    expect(users(thread.id)).not.toContain("after this");
    await client.release(thread.id);
    await client.replied(thread.id, "ok: after this");
    expect(queued(thread.id)).toEqual([]);
  });

  test("steered into the running turn", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    expect(await client.send(thread.id, "also this", { steer: true })).toEqual({ queued: false, outcome: "steered" });
    await client.until("in the conversation", () => users(thread.id).includes("also this"));
    await client.release(thread.id).catch(() => undefined);
    await client.until("idle", () => row(thread.id).status === "idle");
    // The agent echoes what was steered into it; the conversation holds it once.
    expect(users(thread.id).filter((text) => text === "also this")).toHaveLength(1);
  });

  test("a slash command is never steered: it queues", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    expect(await client.send(thread.id, "  /compact", { steer: true })).toEqual({ queued: true, outcome: "queued" });
    await client.release(thread.id);
    await client.until("idle", () => row(thread.id).status === "idle" && queued(thread.id).length === 0);
  });

  test("messages to one session are taken in the order they were sent", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    const texts = Array.from({ length: 20 }, (_, i) => `message ${i}`);
    await Promise.all(texts.map((text) => client.send(thread.id, text)));
    await client.until("all queued", () => queued(thread.id).length === 20);
    expect(queued(thread.id)).toEqual(texts);
    await client.call("threads.delete", { id: thread.id });
  });

  test("refusals: nothing to send, unknown thread, missing fields", async () => {
    const thread = await client.chat(host.work);
    await refuses(client.send(thread.id, "  \n "), "bad_request", "Nothing to send.");
    await refuses(client.send("nope", "x"), "not_found", "No such thread.");
    await refuses(client.call("message.send", { threadId: thread.id }), "bad_request", /^Bad parameters: missing field/);
  });

  test("with a handoff on an idle session: it moves and sends", async () => {
    const thread = await client.chat(host.work);
    expect(await client.send(thread.id, "over to you", { handoff: { harness: "codex", model: "fake-fast", effort: "high" } })).toEqual({ queued: false, outcome: "sent" });
    // The new agent is seeded with a brief that mentions "tool steps", a keyword the fake agent answers with `looked`.
    await client.replied(thread.id, "looked");
    expect(row(thread.id)).toMatchObject({ harness: "codex", model: "fake-fast", effort: "high" });
    expect(client.text(thread.id)).toContain("Handed off from Claude Code to Codex.");
    expect(users(thread.id)).toContain("over to you");
    expect(host.sent("over to you")).toBe(1);
  });

  test("with a handoff on a busy session: queued, or restarted when steering", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    const handoff = { harness: "codex", model: null, effort: null };
    expect(await client.send(thread.id, "later there", { handoff })).toEqual({ queued: true, outcome: "queued" });
    expect(row(thread.id).harness).toBe("claude");
    await client.release(thread.id);
    await client.until("moved", () => row(thread.id).harness === "codex" && users(thread.id).includes("later there") && row(thread.id).status === "idle");

    const other = await client.chat(host.work);
    await client.busy(other.id);
    expect(await client.send(other.id, "right now", { handoff, steer: true })).toEqual({ queued: false, outcome: "restarted" });
    await client.until("moved at once", () => row(other.id).harness === "codex" && users(other.id).includes("right now") && row(other.id).status === "idle");
  });

  test("with a handoff to the same harness: only its options", async () => {
    const thread = await client.chat(host.work);
    await client.send(thread.id, "same place", { handoff: { harness: "claude", model: "fake-fast", effort: "high" } });
    await client.replied(thread.id, "ok: same place");
    expect(row(thread.id)).toMatchObject({ harness: "claude", model: "fake-fast", effort: "high" });
  });
});

describe("the queue", () => {
  async function queuedBehind() {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    await client.send(thread.id, "first in line");
    await client.send(thread.id, "second in line");
    await client.until("both queued", () => queued(thread.id).length === 2);
    return { thread, ids: state(thread.id).queued.map((q: Json) => q.id) as string[] };
  }

  test("queue.remove takes a message back", async () => {
    const { thread, ids } = await queuedBehind();
    expect(await client.call("queue.remove", { threadId: thread.id, id: ids[0] })).toBeNull();
    await client.until("one left", () => queued(thread.id).join() === "second in line");
    await client.release(thread.id);
    await client.replied(thread.id, "ok: second in line");
    expect(host.sent("first in line")).toBe(0);
  });

  test("queue.sendNow promotes a waiting message", async () => {
    const { thread, ids } = await queuedBehind();
    expect(await client.call("queue.sendNow", { threadId: thread.id, id: ids[1] })).toBeNull();
    // While a turn runs, sending now means steering into it.
    await client.until("it went first", () => users(thread.id).includes("second in line"));
    await client.until("only the other waits", () => queued(thread.id).join() === "first in line");
    await client.release(thread.id).catch(() => undefined);
    await client.until("all done", () => users(thread.id).includes("first in line") && row(thread.id).status === "idle");
    expect(users(thread.id).indexOf("second in line")).toBeLessThan(users(thread.id).indexOf("first in line"));
  });

  test("an id that is not waiting is ignored", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("queue.sendNow", { threadId: thread.id, id: "nope" })).toBeNull();
    expect(await client.call("queue.remove", { threadId: thread.id, id: "nope" })).toBeNull();
    expect(await client.call("queue.remove", { threadId: "nope", id: "nope" })).toBeNull();
    await refuses(client.call("queue.remove", { id: "x" }), "bad_request", /^Bad parameters: missing field `threadId`/);
  });
});

describe("approval.respond", () => {
  test("the request names the tool and its options", async () => {
    const thread = await client.chat(host.work);
    const request = await client.busy(thread.id);
    expect(request).toMatchObject({ kind: "permission", title: "Write notes.txt" });
    expect(request.options.map((o: Json) => [o.id, o.kind])).toEqual([["allow", "allow_once"], ["reject", "reject_once"]]);
    expect(row(thread.id).status).toBe("needsYou");
    await client.release(thread.id);
  });

  for (const [optionId, reply, status] of [["reject", "skipped", "Failed"], [null, "skipped", "Failed"], ["allow", "wrote it", "Done"]] as const) {
    test(`optionId ${optionId} answers "${reply}"`, async () => {
      const thread = await client.chat(host.work);
      await client.busy(thread.id);
      await client.release(thread.id, optionId);
      await client.replied(thread.id, reply);
      expect(tool(thread.id, "t1").status).toBe(status);
      expect(state(thread.id).pending).toEqual([]);
    });
  }

  test("an unknown request id changes nothing", async () => {
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    expect(await client.call("approval.respond", { threadId: thread.id, requestId: "nope", optionId: "allow" })).toBeNull();
    await client.call("threads.get", { id: thread.id });
    expect(state(thread.id).pending).toHaveLength(1);
    await client.release(thread.id);
  });

  test("a session that is not running is a conflict", async () => {
    await refuses(client.call("approval.respond", { threadId: "nope", requestId: "x", optionId: null }), "conflict", "That session is no longer running.");
    await refuses(client.call("question.respond", { threadId: "nope", requestId: "x", answers: null }), "conflict", "That session is no longer running.");
  });
});

describe("question.respond", () => {
  async function asked(prompt = "a question") {
    const thread = await client.chat(host.work);
    await client.send(thread.id, prompt);
    return { thread, question: await client.pendingOf(thread.id, "question") };
  }
  const answer = (threadId: string, requestId: string, answers: Json) => client.call("question.respond", { threadId, requestId, answers });

  test("an answer reaches the agent", async () => {
    const { thread, question } = await asked();
    expect(await answer(thread.id, question.id, { colour: "red" })).toBeNull();
    await client.replied(thread.id, "you chose red");
  });

  test("null declines", async () => {
    const { thread, question } = await asked();
    await answer(thread.id, question.id, null);
    await client.replied(thread.id, "no answer");
  });

  test("a form's options arrive with their descriptions, and several answers go back", async () => {
    const { thread, question } = await asked("a long question");
    const text = JSON.stringify(question);
    expect(text).toContain("Calm and neutral; the safest default for links and focus rings.");
    expect(text).toContain("Which finishes?");
    await answer(thread.id, question.id, { colour: "violet", finish: ["matte", "satin"] });
    await client.replied(thread.id, "you chose violet");
  });

  test("an answer that is no object is refused", async () => {
    const { thread, question } = await asked();
    await refuses(answer(thread.id, question.id, "red"), "bad_request", /^Bad parameters:/);
    await answer(thread.id, question.id, null);
  });
});

describe("what a turn leaves", () => {
  test("starting the agent is the first turn's first tool call", async () => {
    const thread = await client.chat(host.work);
    expect(client.entries[thread.id][1].Tool).toMatchObject({ title: "Starting Claude Code", status: "Done" });
  });

  test("a tool call with its output", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "use a tool", "listed");
    expect(tool(thread.id, "ls1")).toMatchObject({ title: "Run ls", kind: "execute", status: "Done" });
    expect(JSON.stringify(tool(thread.id, "ls1").content)).toContain("file1\\nfile2");
  });

  test("a thought", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "think it over", "done thinking");
    expect(client.entries[thread.id]).toContainEqual({ Thought: "considering..." });
  });

  test("a plan", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "make a plan", "planned");
    await client.until("the plan", () => state(thread.id).plan.length === 2);
    expect(state(thread.id).plan.map((p: Json) => [p.text, p.status])).toEqual([["Read code", "completed"], ["Write fix", "in_progress"]]);
  });

  test("several steps in one turn", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "take steps", "looked");
    const kinds = client.entries[thread.id].slice(-4).map((e) => Object.keys(e)[0]);
    expect(kinds).toEqual(["Thought", "Tool", "Tool", "Agent"]);
  });

  test("usage, context and the harness's commands, config and modes", async () => {
    const thread = await client.chat(host.work);
    await client.until("usage", () => row(thread.id).tokens === 1240);
    expect(row(thread.id).context).toEqual({ used: 1200, size: 200000 });
    await client.until("cache usage", () => state(thread.id).cacheUsage.turns === 1);
    expect(state(thread.id).cacheUsage).toMatchObject({ turns: 1, input_tokens: 1200, output_tokens: 40, cached_read_tokens: 800 });
    expect(state(thread.id).commands).toEqual([{ name: "compact", description: "Compact context" }]);
    expect(state(thread.id).config.map((c: Json) => c.category)).toEqual(["model", "thought_level"]);
    expect(state(thread.id).modes.length).toBe(6);
  });

  test("the first message titles the session", async () => {
    const thread = await client.chat(host.work, "Please name me after this");
    expect(row(thread.id).title).toBe("Please name me after this");
  });

  test("an agent that dies fails the session, and the next message starts it again", async () => {
    const thread = await client.chat(host.work);
    await client.send(thread.id, "please crash");
    await client.until("failed", () => row(thread.id).status === "failed");
    expect(client.entries[thread.id].at(-1)!.Notice).toMatchObject({ error: true });
    await client.say(thread.id, "back again");
  });
});

describe("offline replay idempotency (commandId)", () => {
  test("replaying message.send with the same commandId over a new socket sends it only once", async () => {
    const thread = await client.chat(host.work);
    const commandId = `cmd-send-${Date.now()}`;
    const first = await client.send(thread.id, "dedup me", { commandId });
    expect(first).toEqual({ queued: false, outcome: "sent" });
    await client.replied(thread.id, "ok: dedup me");

    const reconnected = await host.connect();
    const replay = await reconnected.send(thread.id, "dedup me", { commandId });
    expect(replay).toEqual(first);
    expect(host.sent("dedup me")).toBe(1);
    expect(users(thread.id).filter((text) => text === "dedup me")).toHaveLength(1);
    await reconnected.close();
  });

  test("replaying threads.create with the same commandId over a new socket returns the same thread", async () => {
    const commandId = `cmd-create-${Date.now()}`;
    const first = await client.create(host.work, { prompt: "dedup create", commandId });
    expect(typeof first.id).toBe("string");
    await client.replied(first.id, "ok: dedup create");

    const reconnected = await host.connect();
    const replay = await reconnected.call("threads.create", {
      cwd: host.work,
      harness: "claude",
      attachments: [],
      side: false,
      worktree: false,
      prompt: "dedup create",
      commandId,
    });
    expect(replay.id).toBe(first.id);
    expect(host.sent("dedup create")).toBe(1);
    await reconnected.close();
  });
});
