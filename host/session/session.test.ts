import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { failure } from "../base/errors.ts";
import { OneShot } from "../base/one-shot.ts";
import { Titles } from "../core/titles.ts";
import { type Adapter, EMPTY_PLAN } from "../harness/adapter.ts";
import { HANGS, makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "./bench.ts";
import type { SessionHost } from "./ports.ts";
import { queueStopped, setQueueStopped } from "./queue-state.ts";

type Made = ReturnType<typeof makeBench>;
const benches: Made[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (adapter: Adapter = testAdapter("claude"), override: Partial<SessionHost> = {}): Made => {
  const made = makeBench(adapter, override);
  benches.push(made);
  return made;
};
afterEach(async () => {
  for (const made of benches.splice(0)) await made.close();
});

/** What the conversation says, without the line that a harness started. */
const said = (entries: Entry[]) => entries.filter((entry) => !("Tool" in entry && entry.Tool.title.startsWith("Starting ")));

/** The plan in the last state published to clients, or undefined when none was. */
const publishedPlan = (b: Made) => {
  const state = b.published.findLast((event) => event.type === "state");
  return state?.type === "state" ? state.state.plan : undefined;
};

const MODEL_SESSION = {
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

const OLD_MODEL_SESSION = {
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

const NEW_MODEL_SESSION = {
  sessionId: "s1",
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "new",
      options: [
        { value: "old", name: "Old" },
        { value: "new", name: "New" },
      ],
    },
  ],
};

describe("a turn", () => {
  it("opens the agent, sends the message, streams the answer and ends", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    expect(b.status(thread.id)).toBe("working");
    expect(b.agent.promptText(0)).toMatch(/^hello\n\nm4code: guidance/);
    b.agent.says("Hi ");
    b.agent.says("there");
    b.agent.prompts[0]?.answer({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
    await b.settle();
    expect(b.status(thread.id)).toBe("idle");
    expect(said(b.entries(thread.id))).toEqual([{ User: "hello" }, { Agent: "Hi there" }]);
    expect(b.statuses(thread.id)).toEqual(["starting", "idle", "working", "idle"]);
    expect(b.notified).toEqual([{ threadId: thread.id, title: "New session", body: "Finished.", kind: "finished" }]);
    expect(b.db.thread(thread.id)).toMatchObject({ tokens: 15 });
    expect(b.db.checkpoints(thread.id)).toMatchObject([{ ordinal: 1, gitRef: "refs/test", entryIndex: 0, prompt: "hello" }]);
    expect(b.db.turnSpans(thread.id)).toMatchObject([{ entryIndex: 0 }]);
  });

  it("publishes every checkpoint and turn, not just the newest hundred", async () => {
    const b = bench();
    const thread = b.add();
    for (let i = 1; i <= 105; i++) {
      b.db.addCheckpoint(thread.id, "/repo", { ordinal: i, gitRef: `refs/test/${i}`, entryIndex: i - 1, createdAt: i, prompt: "p" });
      const run = b.db.startRun(thread.id, "claude", null, null, null, i - 1);
      b.db.endRun(run, "completed", null, null);
    }
    b.send(thread.id, "hello");
    await b.settle();
    const state = b.published.findLast((event) => event.type === "state");
    if (state?.type !== "state") throw new Error("No state was published.");
    expect(state.state.checkpoints.length).toBeGreaterThan(100);
    expect(state.state.checkpoints[0]?.ordinal).toBe(1);
    expect(state.state.turns.length).toBeGreaterThan(100);
  });

  it("publishes the agent's plan live, keeps it at the turn's end, and clears it for the next turn", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.update({
      sessionUpdate: "plan",
      entries: [
        { content: "Read code", status: "in_progress" },
        { content: "Write fix", status: "pending" },
      ],
    });
    await b.settle();
    expect(publishedPlan(b)).toEqual([
      { text: "Read code", status: "in_progress" },
      { text: "Write fix", status: "pending" },
    ]);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(publishedPlan(b)).toHaveLength(2);
    b.send(thread.id, "second");
    await b.settle();
    expect(b.agent.promptText(1)).toMatch(/^second/);
    expect(publishedPlan(b)).toEqual([]);
    b.agent.update({ sessionUpdate: "plan", entries: [{ content: "New plan", status: "pending" }] });
    await b.settle();
    expect(publishedPlan(b)).toEqual([{ text: "New plan", status: "pending" }]);
    b.agent.prompts[1]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(publishedPlan(b)).toEqual([{ text: "New plan", status: "pending" }]);
  });

  it("keeps the task across continuations, protects it during a brief and drops it on rewind", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "go");
    await b.settle();
    b.agent.update({ sessionUpdate: "plan", entries: [{ content: "Review", status: "in_progress" }] });
    await b.settle();
    for (const kind of ["answer", "limitResume"] as const) {
      b.agent.prompts.at(-1)!.answer({ stopReason: "end_turn" });
      await b.settle();
      b.send(id, "continue", { origin: { kind } });
      await b.settle();
      expect(publishedPlan(b)).toEqual([{ text: "Review", status: "in_progress" }]);
    }
    b.agent.prompts.at(-1)!.answer({ stopReason: "end_turn" });
    await b.settle();
    b.session(id).send({ type: "brief", reply: new OneShot<string>() });
    await b.settle();
    const state = b.published.findLast((event) => event.type === "state");
    if (state?.type !== "state" || state.state.turnStartedAt === null) throw new Error("No running brief");
    const reply = new OneShot<boolean>();
    b.session(id).send({ type: "progress", startedAt: state.state.turnStartedAt, plan: [], reply });
    await b.settle();
    expect(await Effect.runPromise(reply.wait)).toBe(false);
    expect(publishedPlan(b)).toHaveLength(1);
    b.session(id).send({ type: "truncate", length: 0 });
    await b.settle();
    expect(publishedPlan(b)).toEqual([]);
  });

  it("interrupts and restarts an interruptRestart harness with a hidden reminder when the plan goes stale", async () => {
    const base = testAdapter("vibe");
    const b = bench({ ...base, protocol: { ...base.protocol, liveSteering: () => "interruptRestart" } });
    const { id } = b.add();
    b.send(id, "work");
    await b.settle();
    b.agent.update({ sessionUpdate: "plan", entries: [{ content: "Implement fix", status: "in_progress" }, { content: "Verify", status: "pending" }] });
    await b.settle();
    for (let i = 0; i < 12; i++) {
      b.agent.update({ sessionUpdate: "tool_call", toolCallId: `v${i}`, title: `Read f${i}`, kind: "read", status: "completed" });
    }
    await b.settle();
    expect(b.agent.cancels).toBe(1);
    b.agent.prompts[0]!.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(b.agent.prompts).toHaveLength(2);
    expect(b.agent.promptText(1)).toContain("Your progress checklist has not been updated recently");
    expect(b.agent.promptText(1)).toContain("Implement fix");
    expect(publishedPlan(b)).toEqual([{ text: "Implement fix", status: "in_progress" }, { text: "Verify", status: "pending" }]);
  });

  it("does not restart a stopped turn when a late tool result crosses the stale-plan threshold", async () => {
    const base = testAdapter("vibe");
    const b = bench({ ...base, protocol: { ...base.protocol, liveSteering: () => "interruptRestart" } });
    const { id } = b.add();
    b.send(id, "work");
    await b.settle();
    b.agent.update({ sessionUpdate: "plan", entries: [{ content: "Implement fix", status: "in_progress" }] });
    await b.settle();
    for (let i = 0; i < 11; i++) {
      b.agent.update({ sessionUpdate: "tool_call", toolCallId: `s${i}`, title: `Read f${i}`, kind: "read", status: "completed" });
    }
    b.agent.update({ sessionUpdate: "tool_call", toolCallId: "s11", title: "Read f11", kind: "read", status: "in_progress" });
    await b.settle();
    b.session(id).send({ type: "interrupt" });
    await b.settle();
    // Late completion after explicit Stop must not queue a restart reminder.
    b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "s11", status: "completed" });
    await b.settle();
    b.agent.prompts[0]!.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(b.agent.prompts).toHaveLength(1);
  });

  it("keeps the 3-reminder cap across answer and limitResume continuations", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "work");
    await b.settle();
    b.agent.update({ sessionUpdate: "plan", entries: [{ content: "Ship", status: "in_progress" }] });
    await b.settle();
    let seq = 0;
    const settle12 = async () => {
      for (let i = 0; i < 12; i++) {
        b.agent.update({ sessionUpdate: "tool_call", toolCallId: `c${seq++}`, title: `Read f${seq}`, kind: "read", status: "completed" });
      }
      await b.settle();
    };
    for (let round = 0; round < 3; round++) {
      await settle12();
      expect(b.agent.steers).toHaveLength(round + 1);
      b.agent.steers[round]!.answer({ outcome: "injected" });
      await b.settle();
    }
    b.agent.prompts[0]!.answer({ stopReason: "end_turn" });
    await b.settle();
    b.send(id, "resume", { origin: { kind: "limitResume" } });
    await b.settle();
    await settle12();
    expect(b.agent.steers).toHaveLength(3);
  });

  it("publishes streamed words together, every 40 ms, and saves them within 250", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    await b.pass(300);
    b.published.length = 0;
    for (const word of ["a", "b", "c"]) b.agent.says(word);
    await b.settle();
    expect(b.published).toEqual([]);
    await b.pass(40);
    expect(b.published).toMatchObject([{ type: "entry", entry: { Agent: "abc" } }]);
    expect(said(b.entries(thread.id))).toEqual([{ User: "hello" }]);
    await b.pass(210);
    expect(said(b.entries(thread.id))).toEqual([{ User: "hello" }, { Agent: "abc" }]);
  });

  it("sends what waited straight after, without reading idle in between", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "first");
    await b.settle();
    b.published.length = 0;
    b.send(thread.id, "second");
    await b.settle();
    expect(b.db.queued(thread.id).map((message) => message.text)).toEqual(["second"]);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(b.agent.promptText(1)).toBe("second");
    expect(b.db.queued(thread.id)).toEqual([]);
    expect(b.statuses(thread.id)).not.toContain("idle");
    expect(b.notified).toEqual([]);
  });

  it("says why it failed, and tells the user", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.refuse("The model is overloaded.");
    await b.pass(250);
    expect(b.db.thread(thread.id)).toMatchObject({ status: "failed", statusReason: "The model is overloaded." });
    expect(said(b.entries(thread.id)).at(-1)).toEqual({ Notice: { text: "The model is overloaded.", error: true } });
    expect(b.notified).toMatchObject([{ kind: "failed", body: "The model is overloaded." }]);
  });

  it("rechecks the sign-in when starting the agent is turned away for authentication", async () => {
    const b = bench();
    const thread = b.add();
    b.onConnect = (agent) => {
      agent.replies["session/new"] = new Error("Not logged in");
    };
    b.send(thread.id, "hello");
    await b.settle();
    expect(b.calls).toContain("recheckSignIn claude");
    expect(b.db.thread(thread.id)?.status).toBe("failed");
  });
});

describe("the user", () => {
  it("steers a message into the running turn", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "also this", { steer: true });
    await b.settle();
    expect(b.agent.steers).toHaveLength(1);
    b.agent.steers[0]?.answer({ outcome: "injected" });
    await b.settle();
    await b.pass(250);
    expect(said(b.entries(thread.id))).toEqual([{ User: "hello" }, { User: "also this" }]);
    expect(b.db.entryOrigins(thread.id).at(-1)).toEqual({ kind: "steer" });
    expect(b.agent.cancels).toBe(0);
    expect(b.unheard).toContain(thread.id);
  });

  it("keeps a steer unheard through words already streaming, until an agent that says so has read it", async () => {
    const b = bench({ ...testAdapter("claude"), reportsSteersRead: true });
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "also this", { steer: true });
    await b.settle();
    b.agent.steers[0]?.answer({ outcome: "injected" });
    await b.settle();
    b.agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still talking" } });
    await b.settle();
    expect(b.unheard).toContain(thread.id);
    b.agent.update({ sessionUpdate: "_m4code/steers_read" });
    await b.settle();
    expect(b.unheard).not.toContain(thread.id);
  });

  it("says which steered message Stop dropped, and sends it nowhere", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "delete it all", { steer: true });
    await b.settle();
    b.agent.steers[0]?.answer({ outcome: "injected" });
    await b.settle();
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "cancelled", _meta: { m4code: { droppedSteers: ["delete it all", "a hidden nudge"] } } });
    await b.settle();
    await b.pass(250);
    const notices = JSON.stringify(b.entries(thread.id));
    expect(notices).toContain("Stopped before the agent read “delete it all”");
    expect(notices).not.toContain("a hidden nudge");
    expect(b.agent.prompts).toHaveLength(1);
  });

  it("restarts the turn with a steer the agent would not take", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "also this", { steer: true });
    await b.settle();
    b.agent.steers[0]?.answer({ outcome: "promptRequired" });
    await b.settle();
    expect(b.agent.cancels).toBe(1);
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(b.agent.promptText(1)).toBe("also this");
    expect(JSON.stringify(b.entries(thread.id))).not.toContain("Stopped.");
  });

  it("stops the turn, and what waited stays until they send again", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "later");
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    expect(b.agent.cancels).toBe(1);
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(b.status(thread.id)).toBe("idle");
    expect(b.agent.prompts).toHaveLength(1);
    expect(said(b.entries(thread.id)).at(-1)).toEqual({ Notice: { text: "Stopped.", error: false } });
    expect(b.db.queued(thread.id).map((message) => message.text)).toEqual(["later"]);
    b.send(thread.id, "go on");
    await b.settle();
    expect(b.agent.promptText(1)).toBe("later");
  });

  it("stops an agent that is still starting, and never sends it the message", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      agent.replies["session/new"] = HANGS;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    expect(b.status(thread.id)).toBe("starting");
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    expect(b.status(thread.id)).toBe("stopped");
    expect(b.agent.terminated).toBe(true);
    expect(b.agent.prompts).toHaveLength(0);
    expect(b.db.queued(thread.id).map((message) => message.text)).toEqual(["hello"]);
    b.onConnect = () => undefined;
    b.send(thread.id, "go on");
    await b.settle();
    expect(b.agents).toHaveLength(2);
    expect(b.agent.promptText(0)).toMatch(/^hello/);
  });

  it("sends what came after a stop that hit the start", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      agent.replies["session/new"] = HANGS;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.onConnect = () => undefined;
    b.session(thread.id).send({ type: "interrupt" });
    b.send(thread.id, "changed my mind");
    await b.settle();
    expect(b.agents).toHaveLength(2);
    expect(b.status(thread.id)).toBe("working");
  });

  it("ends an agent that does not stop when it is told to", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "later");
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    await b.pass("9 seconds");
    expect(b.status(thread.id)).toBe("working");
    expect(b.agent.terminated).toBe(false);
    await b.pass("1 second");
    expect(b.agent.terminated).toBe(true);
    expect(b.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: "Stopped" });
    expect(said(b.entries(thread.id)).at(-1)).toMatchObject({ Notice: { text: expect.stringContaining("did not stop") } });
    expect(b.agents).toHaveLength(1);
    expect(b.db.queued(thread.id).map((message) => message.text)).toEqual(["later"]);
    b.send(thread.id, "go on");
    await b.settle();
    expect(b.agent.others.map((asked) => asked.method)).toContain("session/load");
  });

  it("leaves the next turn alone when the stopped one ended in time", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    b.send(thread.id, "next");
    await b.settle();
    await b.pass("1 minute");
    expect(b.agent.terminated).toBe(false);
    expect(b.status(thread.id)).toBe("working");
  });

  it("still stops while a steered message waits for the agent's answer", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.send(thread.id, "also this", { steer: true });
    await b.settle();
    expect(b.agent.steers).toHaveLength(1);
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    expect(b.agent.cancels).toBe(1);
  });

  it("rolls back a model change the agent refuses and says why in the conversation", async () => {
    const b = bench(testAdapter("opencode"));
    b.onConnect = (agent) => {
      agent.replies["session/new"] = MODEL_SESSION;
      agent.replies["session/set_config_option"] = new Error("model not found: new");
    };
    const thread = b.add({ harness: "opencode" });
    b.session(thread.id);
    await b.settle();
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    await b.pass(250);
    expect(b.db.thread(thread.id)?.model).toBe("old");
    expect(said(b.entries(thread.id)).at(-1)).toMatchObject({
      Notice: { text: "Model could not be set to new: model not found: new", error: true },
    });
  });

  it.each([["sets", {}], ["still starts when the agent refuses", new Error("no such agent")]])(
    "%s an adapter's start option, before the first prompt and with nothing said about it",
    async (_what, reply) => {
      const b = bench(testAdapter("vibe", {}, { startOption: () => ({ id: "agent", value: "m4code" }) }));
      b.onConnect = (agent) => void (agent.replies["session/set_config_option"] = reply);
      const thread = b.add({ harness: "vibe" });
      b.send(thread.id, "hello");
      await b.settle();
      expect(b.agent.others.at(-1)).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId: "s1", configId: "agent", value: "m4code" },
      });
      expect(b.agent.prompts).toHaveLength(1);
      expect(JSON.stringify(b.entries(thread.id))).not.toContain("Notice");
    },
  );

  it("does not hold the next message behind an unanswered model change for long", async () => {
    const b = bench(testAdapter("opencode"));
    b.onConnect = (agent) => {
      agent.replies["session/new"] = MODEL_SESSION;
      agent.replies["session/set_config_option"] = HANGS;
    };
    const thread = b.add({ harness: "opencode" });
    b.session(thread.id);
    await b.settle();
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    b.send(thread.id, "next");
    await b.settle();
    expect(b.agent.prompts).toHaveLength(0);
    await b.pass("10 seconds");
    expect(b.db.thread(thread.id)?.model).toBe("old");
    expect(said(b.entries(thread.id))).toContainEqual({
      Notice: { text: "Model could not be set to new: Timed out while applying session options.", error: true },
    });
    expect(b.agent.promptText(0)).toMatch(/^next/);
  });

  it("stops while a model change is unanswered", async () => {
    const b = bench(testAdapter("opencode"));
    b.onConnect = (agent) => {
      agent.replies["session/new"] = MODEL_SESSION;
      agent.replies["session/set_config_option"] = HANGS;
    };
    const thread = b.add({ harness: "opencode" });
    b.session(thread.id);
    await b.settle();
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    await Effect.runPromise(b.session(thread.id).stop());
    expect(b.status(thread.id)).toBe("stopped");
    expect(b.agent.terminated).toBe(true);
  });

  it("restarts an idle agent that lacks a newly available model and resumes the conversation", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      if (b.agents.length === 0) agent.replies["session/new"] = OLD_MODEL_SESSION;
      else agent.replies["session/set_config_option"] = NEW_MODEL_SESSION;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.says("Hi");
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(said(b.entries(thread.id))).toEqual([{ User: "hello" }, { Agent: "Hi" }]);
    b.settings.claude_models = [{ id: "new", name: "New", efforts: null }];
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    await b.pass(250);
    expect(b.agents).toHaveLength(2);
    expect(b.agents[0]?.terminated).toBe(true);
    const restarted = b.agents[1]!;
    expect(restarted.others.map((asked) => asked.method)).toEqual(["initialize", "session/load", "session/set_config_option"]);
    expect(restarted.others[1]?.params).toMatchObject({ sessionId: "s1" });
    expect(restarted.others[2]?.params).toMatchObject({ configId: "model", value: "new" });
    expect(b.db.thread(thread.id)?.model).toBe("new");
    expect(said(b.entries(thread.id)).slice(0, 2)).toEqual([{ User: "hello" }, { Agent: "Hi" }]);
    expect(said(b.entries(thread.id))).toContainEqual({
      Notice: { text: "Switching to New needs a fresh Claude Code; restarting now.", error: false },
    });
  });

  it("defers a model restart until the running turn ends and keeps the new choice pending", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      if (b.agents.length === 0) agent.replies["session/new"] = OLD_MODEL_SESSION;
      else agent.replies["session/set_config_option"] = NEW_MODEL_SESSION;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.settings.claude_models = [{ id: "new", name: "New", efforts: null }];
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    await b.pass(250);
    expect(b.agents).toHaveLength(1);
    expect(b.agents[0]?.terminated).toBe(false);
    expect(b.db.thread(thread.id)?.model).toBe("new");
    expect(said(b.entries(thread.id))).toContainEqual({
      Notice: { text: "Switching to New needs a fresh Claude Code; it will restart when the current work ends.", error: false },
    });
    b.send(thread.id, "next");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    await b.pass(250);
    expect(b.agents).toHaveLength(2);
    expect(b.agents[0]?.terminated).toBe(true);
    expect(b.agents[1]?.others.map((asked) => asked.method)).toContain("session/load");
    expect(b.agents[1]?.promptText(0)).toMatch(/^next/);
    expect(b.db.thread(thread.id)?.model).toBe("new");
  });

  it("cancels a pending model restart when the session is stopped", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      if (b.agents.length === 0) agent.replies["session/new"] = OLD_MODEL_SESSION;
      else agent.replies["session/load"] = HANGS;
    };
    const thread = b.add();
    const handle = b.session(thread.id);
    await b.settle();
    b.settings.claude_models = [{ id: "new", name: "New", efforts: null }];
    b.db.setOptions(thread.id, "new", null, null);
    handle.send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    expect(b.agents).toHaveLength(2);
    expect(b.agents[1]?.terminated).toBe(false);
    await Effect.runPromise(handle.stop());
    expect(b.agents[1]?.terminated).toBe(true);
    expect(b.status(thread.id)).toBe("stopped");
    expect(b.db.thread(thread.id)?.model).toBe("old");
    expect(said(b.entries(thread.id))).toContainEqual({
      Notice: { text: "Switching to New was stopped.", error: false },
    });
  });

  it("cancels a pending model restart when the user stops it", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      if (b.agents.length === 0) agent.replies["session/new"] = OLD_MODEL_SESSION;
      else agent.replies["session/load"] = HANGS;
    };
    const thread = b.add();
    const handle = b.session(thread.id);
    await b.settle();
    b.settings.claude_models = [{ id: "new", name: "New", efforts: null }];
    b.db.setOptions(thread.id, "new", null, null);
    handle.send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    expect(b.agents).toHaveLength(2);
    handle.send({ type: "interrupt" });
    await b.settle();
    await Effect.runPromise(handle.stop());
    expect(b.agents[1]?.terminated).toBe(true);
    expect(b.status(thread.id)).toBe("stopped");
    expect(b.db.thread(thread.id)?.model).toBe("old");
    expect(said(b.entries(thread.id))).toContainEqual({
      Notice: { text: "Switching to New was stopped.", error: false },
    });
  });

  it("rolls back the model and says why when the new agent cannot resume the session", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      const index = b.agents.length;
      if (index === 0) agent.replies["session/new"] = OLD_MODEL_SESSION;
      else if (index === 1) agent.replies["session/load"] = new Error("the session is gone");
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    b.settings.claude_models = [{ id: "new", name: "New", efforts: null }];
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await b.settle();
    await b.pass(250);
    expect(b.agents).toHaveLength(3);
    expect(b.agents[1]?.terminated).toBe(true);
    expect(b.agents[2]?.others.map((asked) => asked.method)).toContain("session/load");
    expect(b.agents[2]?.others.find((asked) => asked.method === "session/load")?.params).toMatchObject({ sessionId: "s1" });
    expect(b.db.thread(thread.id)?.model).toBe("old");
    expect(said(b.entries(thread.id)).at(-1)).toMatchObject({
      Notice: {
        text: "Model could not be set to new: Claude Code could not reopen the session: the session is gone",
        error: true,
      },
    });
    b.send(thread.id, "again");
    await b.settle();
    expect(b.agents[2]?.promptText(0)).toMatch(/^again/);
  });

  it("answers a permission request, which the agent then gets", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    const options = [{ optionId: "yes", name: "Allow", kind: "allow_once" }];
    b.agent.emit({ type: "permission", id: 7, params: { sessionId: "s1", toolCall: { title: "Run rm", kind: "execute" }, options } });
    await b.settle();
    expect(b.status(thread.id)).toBe("needsYou");
    expect(b.notified).toMatchObject([{ kind: "needsYou", body: "Run rm" }]);
    const state = b.published.findLast((event) => event.type === "state");
    const pending = state?.type === "state" ? state.state.pending[0] : undefined;
    b.session(thread.id).send({ type: "approve", requestId: pending?.id ?? "", optionId: "yes" });
    await b.settle();
    expect(b.agent.answered).toEqual([{ id: 7, result: { outcome: { outcome: "selected", optionId: "yes" } } }]);
    expect(b.status(thread.id)).toBe("working");
  });

  it("a read-only worker's refused request is answered, and its cancelled turn says why", async () => {
    const b = bench();
    const thread = b.add({ permission: "read-only" });
    b.db.updateThreadMeta(thread.id, (meta) => {
      meta["mcpProfile"] = "readonly_worker";
      return meta;
    });
    b.send(thread.id, "hello");
    await b.settle();
    const options = [
      { optionId: "allow_once", name: "Yes", kind: "allow_once" },
      { optionId: "cancel", name: "No", kind: "reject_once" },
    ];
    b.agent.emit({ type: "permission", id: 7, params: { sessionId: "s1", toolCall: { title: "Get-Content secret.txt", kind: "execute" }, options } });
    await b.settle();
    expect(b.agent.answered).toEqual([{ id: 7, result: { outcome: { outcome: "selected", optionId: "cancel" } } }]);
    expect(b.status(thread.id)).toBe("working");
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(said(b.entries(thread.id)).at(-1)).toEqual({ Notice: { text: "Stopped: read-only mode refused Get-Content secret.txt.", error: true } });
  });

  it("a read-only worker stopped after an earlier refusal is not said to have ended on it", async () => {
    const b = bench();
    const thread = b.add({ permission: "read-only" });
    b.db.updateThreadMeta(thread.id, (meta) => {
      meta["mcpProfile"] = "readonly_worker";
      return meta;
    });
    b.send(thread.id, "hello");
    await b.settle();
    const options = [{ optionId: "decline", name: "No", kind: "reject_once" }];
    b.agent.emit({ type: "permission", id: 7, params: { sessionId: "s1", toolCall: { title: "Get-Content secret.txt", kind: "execute" }, options } });
    await b.settle();
    b.session(thread.id).send({ type: "interrupt" });
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    expect(said(b.entries(thread.id)).at(-1)).toEqual({ Notice: { text: "Stopped.", error: false } });
  });
});

describe("the end of an agent", () => {
  it("fails the turn with its last words, and the next message starts another agent that resumes", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.refuse("the agent stopped");
    b.agent.emit({ type: "processExited", code: 1, message: "out of memory" });
    await b.settle();
    expect(b.db.thread(thread.id)).toMatchObject({ status: "failed", statusReason: "The agent exited (code 1). out of memory" });
    b.send(thread.id, "again");
    await b.settle();
    expect(b.agents).toHaveLength(2);
    expect(b.agent.others.map((asked) => asked.method)).toEqual(["initialize", "session/load"]);
    expect(b.agent.promptText(0)).toMatch(/^again/);
  });

  it("a failed start says why and keeps the message", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      agent.replies["session/new"] = new Error("no such model");
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    expect(b.db.thread(thread.id)).toMatchObject({ status: "failed", statusReason: "Claude Code couldn't start a session: no such model" });
    expect(b.db.queued(thread.id).map((message) => message.text)).toEqual(["hello"]);
  });
});

describe("session params and early titles", () => {
  const PARAMS = { systemPrompt: { mode: "append", content: [{ type: "text", text: "preference" }] } };
  const withParams = () => testAdapter("claude", { prepare: () => Effect.succeed({ ...EMPTY_PLAN, params: PARAMS }) });
  const titled = (renameFromPrompt: boolean) => testAdapter("codex", {}, { renameMethod: "_session/rename", renameFromPrompt });

  /** A bench whose maybeTitle runs the real Titles, telling the running agent through the rename command. */
  const titledBench = (adapter: Adapter): Made => {
    const titles = new Titles({
      get db() {
        return b.db;
      },
      settings: () => b.settings,
      fork: () => undefined,
      publishRow: () => undefined,
      titlePending: () => undefined,
      rename: (id, title, fromPrompt) => b.session(id).send({ type: "rename", title, fromPrompt }),
      complete: () => Effect.succeed("unused"),
    });
    const b = bench(adapter, { maybeTitle: (id, prompt) => titles.fromPrompt(id, prompt) });
    return b;
  };

  it("sends the plan's params on session/new and on session/load", async () => {
    const b = bench(withParams());
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    expect(b.agent.others.find((asked) => asked.method === "session/new")?.params).toMatchObject(PARAMS);
    b.agent.prompts[0]?.refuse("the agent stopped");
    b.agent.emit({ type: "processExited", code: 1, message: "out of memory" });
    await b.settle();
    b.send(thread.id, "again");
    await b.settle();
    expect(b.agents).toHaveLength(2);
    expect(b.agent.others.find((asked) => asked.method === "session/load")?.params).toMatchObject({ ...PARAMS, sessionId: "s1" });
  });

  it("tells an opted-in agent a named thread's title when the session opens", async () => {
    const b = titledBench(titled(true));
    const thread = b.add({ title: "Named thread" });
    b.send(thread.id, "hello");
    await b.settle();
    const methods = b.agent.others.map((asked) => asked.method);
    expect(methods.indexOf("_session/rename")).toBeGreaterThan(methods.indexOf("session/new"));
    expect(b.agent.others.find((asked) => asked.method === "_session/rename")?.params).toEqual({ sessionId: "s1", title: "Named thread" });
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    // The thread already has a name, so the first prompt adds no second rename.
    expect(b.agent.others.filter((asked) => asked.method === "_session/rename")).toHaveLength(1);
  });

  it("tells an opted-in agent the title settled from the first prompt", async () => {
    const b = titledBench(titled(true));
    const thread = b.add();
    b.send(thread.id, "hello world");
    await b.settle();
    const renames = b.agent.others.filter((asked) => asked.method === "_session/rename");
    expect(renames).toHaveLength(1);
    expect(renames[0]?.params).toEqual({ sessionId: "s1", title: "hello world" });
    expect(b.db.thread(thread.id)?.title).toBe("hello world");
  });

  it("sends no early rename to an agent that did not opt in", async () => {
    const b = titledBench(testAdapter("claude", {}, { renameMethod: "_claude/rename_session" }));
    const named = b.add({ title: "Named thread" });
    b.send(named.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    const unnamed = b.add();
    b.send(unnamed.id, "hello world");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    const methods = b.agents.flatMap((agent) => agent.others.map((asked) => asked.method));
    expect(methods).not.toContain("_claude/rename_session");
    // The thread still takes the title; only the tell to the agent is gated.
    expect(b.db.thread(unnamed.id)?.title).toBe("hello world");
  });
});

describe("dismissing questions on send", () => {
  it("keeps an open question when an automated message arrives, and dismisses it for a user message", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "go");
    await b.settle();
    const reply = new OneShot<Readonly<Record<string, unknown>>>();
    b.session(id).send({
      type: "ask",
      shown: { kind: "question", id: "q1", title: "Password?", fields: [{ title: "Why", field: "answer", kind: { Secret: { command: "sudo ls", folder: "/tmp", admin: true } }, options: [], note: null }] },
      asker: { kind: "tool", reply },
    });
    await b.settle();
    const pendingNow = () => b.published.findLast((event) => event.type === "state");
    expect(pendingNow()).toMatchObject({ type: "state", state: { pending: [{ id: "q1" }] } });
    // Automated check/session messages must not cancel a waiting card.
    b.send(id, "background finished", { origin: { kind: "check" } });
    await b.settle();
    expect(pendingNow()).toMatchObject({ type: "state", state: { pending: [{ id: "q1" }] } });
    // A user message (no origin) moves past the card and dismisses it.
    b.send(id, "never mind");
    await b.settle();
    expect(pendingNow()).toMatchObject({ type: "state", state: { pending: [] } });
    expect(await Effect.runPromise(reply.wait)).toBeNull();
  });
});

describe("a message nobody asked to send now", () => {
  const unasked = (b: Made, id: string, attachments: string[] = []) => {
    b.session(id).send({ type: "send", message: { id: crypto.randomUUID(), text: "a capture", attachments, createdAt: 0 }, steer: true, unasked: true });
    return b.settle();
  };

  it("never cancels the turn: it waits where the agent takes messages only by restarting", async () => {
    for (const [adapter, attachments] of [
      [testAdapter("vibe", { steeringAcceptsAttachments: true }, { liveSteering: () => "interruptRestart" }), []],
      [testAdapter("codex"), ["picture"]],
    ] as const) {
      const b = bench(adapter);
      const { id } = b.add();
      b.send(id, "hello");
      await b.settle();
      await unasked(b, id, [...attachments]);
      expect([b.agent.cancels, b.agent.prompts.length]).toEqual([0, 1]);
      b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
      await b.settle();
      expect(b.agent.promptText(1)).toContain("a capture");
    }
  });

  it("leaves a queue the user stopped as it is, until they send again", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "hello");
    await b.settle();
    b.send(id, "work I stopped");
    b.session(id).send({ type: "interrupt" });
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "cancelled" });
    await b.settle();
    await unasked(b, id);
    expect(b.agent.prompts).toHaveLength(1);
    expect(b.db.queued(id).map(({ text }) => text)).toEqual(["work I stopped", "a capture"]);
    b.send(id, "go on");
    await b.settle();
    expect(b.agent.promptText(1)).toContain("work I stopped");
  });

  it("leaves a stopped queue stopped when the session ends before its agent is up", async () => {
    const b = bench();
    b.onConnect = (agent) => void (agent.replies["initialize"] = HANGS);
    const { id } = b.add();
    b.db.enqueue(id, { id: "m1", text: "work I stopped", attachments: [], createdAt: 0 });
    setQueueStopped(b.db, id, true);
    await unasked(b, id);
    await Effect.runPromise(b.session(id).stop());
    expect(b.db.queued(id).map(({ text }) => text)).toEqual(["work I stopped", "a capture"]);
    expect(queueStopped(b.db, id)).toBe(true);
  });

  it("does not end a turn held for work still running", async () => {
    const b = bench(testAdapter("claude", {}, { worksUnprompted: true }));
    const { id } = b.add();
    b.send(id, "hello");
    await b.settle();
    b.agent.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Build", kind: "execute", status: "in_progress" });
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(b.status(id)).toBe("working");
    await unasked(b, id);
    expect([b.agent.prompts.length, b.status(id), b.db.queued(id).length]).toEqual([1, "working", 1]);
    // The user's own message still does.
    b.send(id, "next");
    await b.settle();
    expect(b.agent.prompts).toHaveLength(2);
  });

  it("joins the turn where it can, and waits when the agent will not take it", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "hello");
    await b.settle();
    await unasked(b, id);
    b.agent.steers[0]?.answer({ outcome: "injected" });
    await b.settle();
    await unasked(b, id);
    b.agent.steers[1]?.answer({ outcome: "promptRequired" });
    await b.settle();
    expect([b.agent.steers.length, b.agent.cancels, b.agent.prompts.length]).toEqual([2, 0, 1]);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(b.agent.promptText(1)).toContain("a capture");
  });

  it("leaves a question asked while an earlier steer was on its way, and goes after the turn", async () => {
    const b = bench();
    const { id } = b.add();
    b.send(id, "hello");
    await b.settle();
    b.send(id, "also this", { steer: true });
    await b.settle();
    const reply = new OneShot<Readonly<Record<string, unknown>>>();
    b.session(id).send({
      type: "ask",
      shown: { kind: "question", id: "q1", title: "Which?", fields: [], options: [] } as never,
      asker: { kind: "tool", reply },
    });
    await unasked(b, id);
    b.agent.steers[0]?.answer({ outcome: "injected" });
    await b.settle();
    const state = b.published.findLast((event) => event.type === "state");
    expect(state).toMatchObject({ state: { pending: [{ id: "q1" }] } });
    expect([b.agent.steers.length, b.agent.cancels]).toEqual([1, 0]);
    b.session(id).send({ type: "answer", requestId: "q1", answers: { answer: "this" } });
    await b.settle();
    expect(await Effect.runPromise(reply.wait)).toEqual({ answer: "this" });
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await b.settle();
    expect(b.agent.promptText(1)).toContain("a capture");
  });
});

describe("a session that may write only in its project", () => {
  const programs = (b: Made) => b.launched.map(({ program, args }) => [program, ...args].join(" "));
  const notices = (b: Made, id: string) => b.entries(id).flatMap((entry) => ("Notice" in entry ? [entry.Notice.text] : []));
  const asks = (b: Made, id: string, on: boolean) => {
    b.db.setProjectOnly(id, on);
    b.session(id).send({ type: "setProjectOnly" });
  };
  const settled = async (b: Made) => {
    await b.settle();
    await b.pass(250);
  };
  /** An agent with a sandbox of its own, as Codex. */
  const sandboxed = (rest: Partial<Adapter> = {}) =>
    testAdapter("codex", {
      ownSandbox: {
        modes: { "read-only": { native: "plan" }, auto: { native: "profile" }, "full-access": { native: "bypassPermissions" }, aliases: {} },
        environment: () => Effect.succeed([["SANDBOX", "off"]]),
      },
      ...rest,
    });
  const modesSet = (b: Made) => b.agent.others.filter((asked) => asked.method === "session/set_mode").map((asked) => (asked.params as { modeId: string }).modeId);

  it("starts its agent inside the block, and others outside it", async () => {
    const b = bench();
    b.send(b.add({ projectOnly: true }).id, "hello");
    await b.settle();
    b.send(b.add().id, "hello");
    await b.settle();
    expect(programs(b)).toEqual(["block agent", "agent"]);
  });

  it("gives only a blocked process the plan its adapter keeps for the block", async () => {
    const b = bench(testAdapter("claude", { inBlock: (plan) => ({ ...plan, args: ["held"] }) }));
    b.send(b.add({ projectOnly: true }).id, "hello");
    await b.settle();
    b.send(b.add().id, "hello");
    await b.settle();
    expect(b.launched.map((how) => how.args.includes("held"))).toEqual([true, false]);
  });

  it("starts no agent when it can't be held there", async () => {
    const b = bench();
    Object.assign(b.host.launch, { block: () => Effect.fail(failure("no block here")) });
    const thread = b.add({ projectOnly: true });
    b.send(thread.id, "hello");
    await b.settle();
    expect([b.agents.length, b.db.thread(thread.id)]).toMatchObject([0, { status: "failed", statusReason: "no block here" }]);
  });

  it("restarts an idle agent when it is switched on, and again when off", async () => {
    const b = bench();
    const thread = b.add({ permission: "auto" });
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    asks(b, thread.id, true);
    await settled(b);
    expect(programs(b)).toEqual(["agent", "block agent"]);
    expect([b.agents[0]?.terminated, b.agent.others.map((asked) => asked.method).includes("session/load")]).toEqual([true, true]);
    expect(notices(b, thread.id)).toContain("Keeping its writes in this project needs a fresh Claude Code; restarting now.");
    asks(b, thread.id, false);
    await settled(b);
    expect(programs(b)).toEqual(["agent", "block agent", "agent"]);
    expect(notices(b, thread.id)).toContain("Letting it write outside this project needs a fresh Claude Code; restarting now.");
    expect(b.db.thread(thread.id)?.permission).toBe("auto");
  });

  it("waits for the turn to end, and the next message goes to the held agent", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    await settled(b);
    expect([programs(b), b.agent.terminated]).toEqual([["agent"], false]);
    b.send(thread.id, "next");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect(programs(b)).toEqual(["agent", "block agent"]);
    expect(b.agent.promptText(0)).toMatch(/^next/);
  });

  it("switched on and off again during a turn leaves the agent alone", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    asks(b, thread.id, false);
    await settled(b);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect([programs(b), b.agent.terminated]).toEqual([["agent"], false]);
  });

  it("does not fall back to an agent that could write anywhere when the restart fails", async () => {
    const b = bench();
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    Object.assign(b.host.launch, { block: () => Effect.fail(failure("no block here")) });
    asks(b, thread.id, true);
    await settled(b);
    expect([programs(b), b.agents[0]?.terminated, b.db.thread(thread.id)]).toMatchObject([["agent"], true, { status: "failed", statusReason: "no block here", projectOnly: true }]);
    // Nor does it try the way back a model change has.
    expect(notices(b, thread.id).filter((text) => text.startsWith("Model could not be set"))).toEqual([]);
  });

  it("keeps a model picked while the restart waits", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      agent.replies["session/new"] = MODEL_SESSION;
      agent.replies["session/load"] = MODEL_SESSION;
      agent.replies["session/set_config_option"] = NEW_MODEL_SESSION;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await settled(b);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect(programs(b)).toEqual(["agent", "block agent"]);
    expect(b.agent.others.at(-1)?.params).toMatchObject({ configId: "model", value: "new" });
    expect(b.db.thread(thread.id)).toMatchObject({ model: "new", projectOnly: true });
  });

  it("turns off an agent's own sandbox inside the block, where its modes are others", async () => {
    const b = bench(sandboxed());
    const thread = b.add({ projectOnly: true, permission: "auto" });
    b.send(thread.id, "hello");
    await b.settle();
    expect([programs(b), modesSet(b), b.db.thread(thread.id)?.permission]).toEqual([["block agent"], ["profile"], "auto"]);
    b.session(thread.id).send({ type: "setPermission", permission: "full-access" });
    await settled(b);
    expect([programs(b), modesSet(b), b.db.thread(thread.id)?.permission]).toEqual([["block agent"], ["profile", "bypassPermissions"], "full-access"]);
  });

  it("keeps an agent's own sandbox for read-only, and puts the block up when that ends", async () => {
    const b = bench(sandboxed());
    const thread = b.add({ projectOnly: true, permission: "read-only" });
    b.send(thread.id, "hello");
    await b.settle();
    expect([programs(b), modesSet(b)]).toEqual([["agent"], ["plan"]]);
    b.db.setOptions(thread.id, null, null, "auto");
    b.session(thread.id).send({ type: "setPermission", permission: "auto" });
    await settled(b);
    // Until the restart the agent stays read-only: it never runs in Auto without the block.
    expect([programs(b), modesSet(b), b.db.thread(thread.id)?.permission]).toEqual([["agent"], ["plan"], "auto"]);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect([programs(b), modesSet(b), b.db.thread(thread.id)?.permission]).toEqual([["agent", "block agent"], ["profile"], "auto"]);
  });

  it("sends no waiting message to an agent that was still starting when it was switched on", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      if (b.agents.length === 0) agent.replies["initialize"] = HANGS;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    b.agent.others[0]?.answer({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    await settled(b);
    expect([programs(b), b.agents[0]?.prompts.length]).toEqual([["agent", "block agent"], 0]);
    expect(b.agent.promptText(0)).toContain("hello");
  });

  it("does not start when the read-only mode that stands in for the block is refused", async () => {
    const b = bench(sandboxed());
    b.onConnect = (agent) => {
      agent.replies["session/new"] = { sessionId: "s1", modes: { currentModeId: "profile", availableModes: [{ id: "plan", name: "Plan" }, { id: "profile", name: "Auto" }] } };
      agent.replies["session/set_mode"] = new Error("no");
    };
    const thread = b.add({ projectOnly: true, permission: "read-only" });
    b.send(thread.id, "hello");
    await settled(b);
    expect([b.status(thread.id), b.agents.flatMap((agent) => agent.prompts)]).toEqual(["failed", []]);
  });

  it("holds an agent that leaves read-only by itself", async () => {
    const b = bench(sandboxed());
    const thread = b.add({ projectOnly: true, permission: "read-only" });
    b.send(thread.id, "hello");
    await b.settle();
    b.agent.update({ sessionUpdate: "current_mode_update", currentModeId: "bypassPermissions" });
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect(programs(b)).toEqual(["agent", "block agent"]);
  });

  it("gives a permission picked while the restart waited to the agent that stays", async () => {
    const b = bench();
    const thread = b.add({ permission: "auto" });
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    b.db.setOptions(thread.id, null, null, "full-access");
    b.session(thread.id).send({ type: "setPermission", permission: "full-access" });
    await b.settle();
    asks(b, thread.id, false);
    await settled(b);
    expect([programs(b), modesSet(b).at(-1), b.db.thread(thread.id)?.permission]).toEqual([["agent"], "bypassPermissions", "full-access"]);
  });

  it("says when the held agent would not take the model picked with it", async () => {
    const b = bench();
    b.onConnect = (agent) => {
      for (const method of ["session/new", "session/load", "session/set_config_option"]) agent.replies[method] = MODEL_SESSION;
    };
    const thread = b.add();
    b.send(thread.id, "hello");
    await b.settle();
    asks(b, thread.id, true);
    b.db.setOptions(thread.id, "new", null, null);
    b.session(thread.id).send({ type: "setOption", category: "model", value: "new" });
    await settled(b);
    b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
    await settled(b);
    expect([programs(b), b.db.thread(thread.id)?.model, b.status(thread.id)]).toEqual([["agent", "block agent"], "old", "idle"]);
    expect(notices(b, thread.id).some((text) => text.startsWith("Model could not be set to New"))).toBe(true);
  });
});
