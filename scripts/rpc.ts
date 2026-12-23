// The M1 exit demo as a script (issue §12): a scripted JSON-RPC client driving a host against the fake ACP agent.
// Starts its own host on a throwaway data folder, so it never touches the real one.
//
//   node scripts/rpc.ts           # builds nothing; expects src-tauri/target/debug/{m4code,fake-agent}
//
// Steps: create a thread with a prompt, see the reply; answer a permission request; answer a question; kill the
// host mid-turn, restart it, and see the thread come back without a duplicate prompt.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { PROTOCOL_VERSION } from "../src/runtime/rpc.ts";

const root = resolve(import.meta.dirname, "..");
const debug = join(process.env.CARGO_TARGET_DIR || join(root, "src-tauri/target"), "debug");
const bin = join(debug, process.platform === "win32" ? "m4code.exe" : "m4code");
const fake = join(debug, process.platform === "win32" ? "fake-agent.exe" : "fake-agent");
const data = mkdtempSync(join(tmpdir(), "m4code-rpc-"));
const work = mkdtempSync(join(tmpdir(), "m4code-work-"));
// Checkpoints are git snapshots, so the project is a repository like a real one.
execFileSync("git", ["init", "-q", work]);
const fakeState = mkdtempSync(join(tmpdir(), "m4code-fake-"));

type Json = any;

// Every host this script starts, so a failure can stop them instead of leaving them holding the output pipe.
const hosts: ChildProcess[] = [];

/** Kill a host and wait until it has gone. */
async function stop(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  proc.kill(signal);
  await exited;
}

function startHost(server = fake): Promise<{ proc: ChildProcess; url: string; token: string }> {
  const proc = spawn(bin, ["--host", "--data", data], {
    env: { ...process.env, M4CODE_ACP_SERVER: server, FAKE_AGENT_STATE: fakeState, M4CODE_DATA_DIR: data },
    stdio: ["ignore", "pipe", "inherit"],
  });
  hosts.push(proc);
  return (async () => {
    // Listen rather than iterate: leaving a `for await` destroys the stream, and the host's next line would then
    // hit a closed pipe and kill it. The listener stays, so the pipe keeps draining and never stalls the host.
    await new Promise<void>((resolve, reject) => {
      let text = "";
      proc.stdout!.on("data", (chunk) => {
        text += String(chunk);
        if (/listening on http:\/\/\S+/.test(text)) resolve();
      });
      proc.once("exit", () => reject(new Error("host exited before listening: " + text)));
    });
    // The host keeps its token off the console; it writes it, with its address, to host.json in its data folder.
    const { token, url } = JSON.parse(readFileSync(join(data, "host.json"), "utf8")) as { token: string; url: string };
    return { proc, url: `${url}?protocol=${PROTOCOL_VERSION}&token=${token}`, token };
  })();
}

class Client {
  ws: WebSocket;
  next = 1;
  pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  listeners: ((event: Json) => void)[] = [];
  entries: Record<string, Json[]> = {};
  states: Record<string, Json> = {};
  threads: Record<string, Json> = {};

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onmessage = (message) => {
      const data = JSON.parse(String(message.data));
      if (data.method === "event") {
        const event = data.params;
        this.apply(event);
        for (const listener of this.listeners) listener(event);
        return;
      }
      const waiter = this.pending.get(data.id);
      if (!waiter) return;
      this.pending.delete(data.id);
      if (data.error) waiter.reject(new Error(`${data.error.data?.code}: ${data.error.message}`));
      else waiter.resolve(data.result);
    };
  }

  apply(event: Json) {
    if (event.type === "entry") (this.entries[event.threadId] ??= [])[event.index] = event.entry;
    if (event.type === "truncate") this.entries[event.threadId] = (this.entries[event.threadId] ?? []).slice(0, event.len);
    if (event.type === "state") this.states[event.threadId] = event.state;
    if (event.type === "thread") this.threads[event.thread.id] = event.thread;
  }

  open() {
    return new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(new Error("socket error " + e));
    });
  }

  async call(method: string, params: Json = {}): Promise<Json> {
    const id = this.next++;
    const during: Json[] = [];
    const tid = method === "threads.get" ? params.id : null;
    const capture = tid ? (event: Json) => {
      if (event.threadId === tid || event.thread?.id === tid) during.push(event);
    } : null;
    if (capture) this.listeners.push(capture);
    this.ws.send(JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: method === "host.hello" ? { ...params, protocolVersion: PROTOCOL_VERSION } : params,
    }));
    try {
      const result = await new Promise<Json>((resolve, reject) => this.pending.set(id, { resolve, reject }));
      if (tid && result?.summary) {
        this.threads[tid] = result.summary;
        this.states[tid] = result.state;
        this.entries[tid] = [...result.entries];
        for (const event of during) this.apply(event);
      }
      return result;
    } finally {
      if (capture) this.listeners = this.listeners.filter((l) => l !== capture);
    }
  }

  /// Resolve once `check` holds after some event; there is no timer here, only the host's own signals.
  until(what: string, check: () => boolean): Promise<void> {
    if (check()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`never saw: ${what}\nthreads: ${JSON.stringify(this.threads)}\nstates: ${JSON.stringify(this.states)}\nentries: ${JSON.stringify(this.entries).slice(0, 2000)}`)), 30_000);
      const listener = (event: Json) => {
        if (event?.type === "thread" && event.thread.status === "failed") {
          clearTimeout(timeout);
          reject(new Error(`thread failed while waiting for ${what}: ${event.thread.statusReason}`));
          return;
        }
        if (check()) {
          clearTimeout(timeout);
          this.listeners = this.listeners.filter((l) => l !== listener);
          resolve();
        }
      };
      this.listeners.push(listener);
    });
  }

  text(threadId: string): string {
    return JSON.stringify(this.entries[threadId] ?? []);
  }
}

function step(name: string) {
  console.log(`· ${name}`);
}

/** Starts a subagent of `parent` per prompt, over the MCP helper its agent would use. */
async function spawnSubagents(parent: string, prompts: string[]): Promise<void> {
  const spawner = spawn(bin, ["--mcp-title"], {
    env: { ...process.env, M4CODE_DATA_DIR: data, M4CODE_RECORD: parent, M4CODE_SUBAGENT_TARGETS: "claude" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  hosts.push(spawner);
  const answers = createInterface({ input: spawner.stdout });
  for (const prompt of prompts) {
    const response = once(answers, "line", { signal: AbortSignal.timeout(30_000) });
    spawner.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spawn_subagent", arguments: { harness: "claude", prompt } } }) + "\n");
    const { result } = JSON.parse((await response)[0]);
    if (result.isError) throw new Error("spawn_subagent failed: " + result.content[0].text);
  }
  answers.close();
  await stop(spawner);
}

async function main() {
  let host = await startHost();
  let client = new Client(host.url);
  await client.open();
  const welcome = await client.call("host.hello", { clientKind: "desktop", deviceName: "rpc.ts" });
  step(`hello: protocol ${welcome.host.protocolVersion}, ${welcome.harnesses.length} harnesses`);

  const thread = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "hello", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: thread.id });
  await client.until("the reply", () => client.text(thread.id).includes("ok: hello"));
  await client.until("idle", () => client.threads[thread.id]?.status === "idle");
  step("prompt answered");

  await client.call("message.send", { threadId: thread.id, text: "github activity", attachments: [], steer: false });
  await client.until("the created PR in the sidebar", () => client.states[thread.id]?.attachedGithub?.some(
    (item: Json) => item.repo === "example/project" && item.pull && item.number === 42,
  ));
  await client.until("idle after opening the PR", () => client.threads[thread.id]?.status === "idle");
  step("PR attached from a completed tool call");

  // A retry keeps the origin the client gave it; an origin only the host may give (another session) is dropped.
  const retry = "Please retry this request:\n\nhello";
  await client.call("message.send", { threadId: thread.id, text: retry, attachments: [], steer: false, origin: { kind: "retry", model: "Other model", thinking: null } });
  await client.until("the retry's reply", () => client.text(thread.id).includes("ok: Please retry"));
  await client.until("idle after the retry", () => client.threads[thread.id]?.status === "idle");
  await client.call("message.send", { threadId: thread.id, text: "forged", attachments: [], steer: false, origin: { kind: "session", id: "x", title: "Not real" } });
  await client.until("the forged message's reply", () => client.text(thread.id).includes("ok: forged"));
  await client.until("idle after the forged message", () => client.threads[thread.id]?.status === "idle");
  const marked = await client.call("threads.get", { id: thread.id });
  const originOf = (text: string) => marked.entryOrigins?.[marked.entries.findIndex((entry: Json) => entry.User === text)] ?? null;
  if (JSON.stringify(originOf(retry)) !== JSON.stringify({ kind: "retry", model: "Other model", thinking: null })) {
    throw new Error("the retry lost its origin: " + JSON.stringify(originOf(retry)));
  }
  if (originOf("forged") !== null) throw new Error("a client claimed another session's origin: " + JSON.stringify(originOf("forged")));
  step("a retry is marked as one, and a forged origin is dropped");

  await client.call("message.send", { threadId: thread.id, text: "please approve this", attachments: [], steer: false });
  await client.until("a permission request", () => (client.states[thread.id]?.pending ?? []).some((p: Json) => p.kind === "permission"));
  const permission = client.states[thread.id].pending[0];
  await client.call("approval.respond", { threadId: thread.id, requestId: permission.id, optionId: "allow" });
  await client.until("the approved edit", () => client.text(thread.id).includes("wrote it"));
  if (readFileSync(join(work, "notes.txt"), "utf8") !== "one\ntwo\n") throw new Error("notes.txt was not written");
  step("permission approved and the file written");

  await client.call("message.send", { threadId: thread.id, text: "a question for you", attachments: [], steer: false });
  await client.until("a question", () => (client.states[thread.id]?.pending ?? []).some((p: Json) => p.kind === "question"));
  const question = client.states[thread.id].pending[0];
  await client.call("question.respond", { threadId: thread.id, requestId: question.id, answers: { colour: "blue" } });
  await client.until("the answer", () => client.text(thread.id).includes("you chose blue"));
  step("question answered");

  // Both run in the session before the next prompt, so once that turn is over the row says what stuck.
  await client.call("threads.setOption", { id: thread.id, category: "thought_level", value: "high" });
  await client.call("threads.setOption", { id: thread.id, category: "model", value: "fake-fast" });
  await client.call("message.send", { threadId: thread.id, text: "after the switch", attachments: [], steer: false });
  await client.until("the reply after the switch", () => client.text(thread.id).includes("ok: after the switch"));
  await client.until("idle", () => client.threads[thread.id]?.status === "idle");
  const row = client.threads[thread.id];
  if (row.model !== "fake-fast" || row.effort !== "high") throw new Error(`a model switch lost the effort: ${row.model} at ${row.effort}`);
  step("effort kept over a model switch");

  // Antigravity's Full Access is its ordinary prompting mode with the host approving: only the user's pick may turn it on.
  const agy = await client.call("threads.create", { cwd: work, harness: "antigravity", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: agy.id });
  await client.call("message.send", { threadId: agy.id, text: "please approve this", attachments: [], steer: false });
  await client.until("Antigravity asking without Full Access", () => (client.states[agy.id]?.pending ?? []).some((p: Json) => p.kind === "permission"));
  if (client.threads[agy.id]?.permission === "full-access") throw new Error("the prompting mode was saved as Full Access");
  await client.call("approval.respond", { threadId: agy.id, requestId: client.states[agy.id].pending[0].id, optionId: "allow" });
  await client.until("idle", () => client.text(agy.id).includes("wrote it") && client.threads[agy.id]?.status === "idle");
  await client.call("threads.setPermission", { id: agy.id, permission: "full-access" });
  await client.call("message.send", { threadId: agy.id, text: "please approve this again", attachments: [], steer: false });
  await client.until("the edit approved without asking", () => client.text(agy.id).split("wrote it").length > 2);
  if ((client.states[agy.id]?.pending ?? []).length > 0) throw new Error("Full Access still asked");
  step("Antigravity asks until Full Access is picked, then approves itself");

  await client.until("checkpoints", () => (client.states[thread.id]?.checkpoints ?? []).length >= 3);
  step(`checkpoints: ${client.states[thread.id].checkpoints.length}`);

  await client.call("message.send", { threadId: thread.id, text: "slow please", attachments: [], steer: false });
  await client.until("the slow turn streaming", () => client.text(thread.id).includes("tick 2"));
  await stop(host.proc, "SIGKILL");
  step("host killed mid-turn");

  host = await startHost();
  client = new Client(host.url);
  await client.open();
  const again = await client.call("host.hello", { clientKind: "desktop", deviceName: "rpc.ts" });
  const back = again.threads.find((t: Json) => t.id === thread.id);
  if (!back) throw new Error("the thread did not survive the restart");
  step(`thread back after restart, status ${back.status}: ${back.statusReason ?? ""}`);
  const detail = await client.call("threads.get", { id: thread.id });
  if (detail.state.attachedGithub?.[0]?.number !== 42) throw new Error("the attached PR did not survive the restart");
  if (!client.text(thread.id).includes("you chose blue")) throw new Error("history lost");
  await client.call("message.send", { threadId: thread.id, text: "after restart", attachments: [], steer: false });
  await client.until("the reply after restart", () => client.text(thread.id).includes("ok: after restart"));
  const prompts = readFileSync(join(fakeState, "prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).prompt as string);
  const slow = prompts.filter((p) => p.includes("slow please")).length;
  if (slow !== 1) throw new Error(`the interrupted prompt was sent ${slow} times`);
  step("resumed with no duplicate prompt");

  await client.call("settings.set", { updates: [
    { path: "claude_models", value: [{ id: "fake-default", name: "Fake Default", efforts: ["low", "medium", "high"] }] },
  ] });
  const brainstorm = await client.call("threads.create", { cwd: work, harness: "claude", model: "fake-default", side: false, worktree: false, prompt: "Brainstorm a dashboard", attachments: [] });
  await client.call("threads.get", { id: brainstorm.id });
  // The reply first: a session also reads idle for a moment between its agent's start and its first message.
  await client.until("brainstorm complete", () => client.text(brainstorm.id).includes("ok: Brainstorm") && client.threads[brainstorm.id]?.status === "idle");

  await client.call("threads.setHarness", { id: brainstorm.id, harness: "codex", model: "fake-fast" });
  await client.call("message.send", { threadId: brainstorm.id, text: "continue here", attachments: [], steer: false });
  await client.until("transfer complete", () => client.text(brainstorm.id).includes("looked") && client.threads[brainstorm.id]?.status === "idle");
  const log = readFileSync(join(fakeState, "prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const [brief, next] = log.slice(-2);
  if (!brief.prompt.startsWith("Prepare a short transfer brief") || next.process === brief.process
    || !next.prompt.includes("Verified transfer from " + brief.session) || next.prompt.includes("Brainstorm a dashboard")) {
    throw new Error("The switch did not carry the outgoing session's live brief");
  }
  step("switching agents carried a live brief");

  await client.call("settings.set", { updates: [
    { path: "claude_models", value: [
      { id: "fake-default", name: "Fake Default", efforts: ["low", "medium", "high"] },
      { id: "fake-fast", name: "Fake Fast", efforts: ["low", "medium"] },
    ] },
  ] });
  const heavyPrompt = "Investigate how the session host tracks prompt cache expiry, idle timers, and MCP schema profiles across adapters, then design a safe refactor.";
  const scouted = await client.call("threads.create", { cwd: work, harness: "claude", model: "fake-default", side: false, worktree: false, prompt: heavyPrompt, attachments: [] });
  await client.call("threads.get", { id: scouted.id });
  await client.until("the session answered", () =>
    client.text(scouted.id).includes("ok: Investigate how the session host") && client.threads[scouted.id]?.status === "idle",
  );

  // Fake ACP reports 1,200 context tokens, including after /compact. That must never
  // start a second automatic compaction, even with a threshold below that reading.
  await client.call("settings.set", { updates: [
    { path: "auto_compact_k", value: 1 },
    { path: "idle_compact", value: false },
  ] });
  const trim = await client.call("threads.create", { cwd: work, harness: "antigravity", prompt: "check token threshold", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: trim.id });
  await client.until("token compaction", () => client.threads[trim.id]?.status === "idle" &&
    client.entries[trim.id]?.some((e) => e?.Notice?.text.startsWith("Context compacted: it reached 1k tokens, past the Auto-compact limit of 1k")));
  const trimmed = await client.call("threads.get", { id: trim.id });
  if (trimmed.entries.filter((e: Json) => e.Notice?.event?.kind === "Compaction").length !== 1) {
    throw new Error("expected one compaction after the threshold");
  }
  step("Antigravity compacted once at 1k without an idle timer");
  await client.call("settings.set", { updates: [{ path: "auto_compact_k", value: 400 }] });

  // Typing: every character is its own call, so the host must keep them in the order the socket had them.
  if (process.platform !== "win32") {
    await client.call("settings.set", { updates: [{ path: "shell", value: "/bin/sh" }] });
    const typed = join(work, "typed.txt");
    const line = Array.from({ length: 300 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const { id: terminal } = await client.call("terminal.open", { cwd: work, cols: 80, rows: 24 });
    await client.call("terminal.input", { id: terminal, data: "cat > typed.txt; exit\n" });
    const exited = new Promise<void>((resolve) => client.listeners.push((event) => {
      if (event.type === "terminalExit" && event.id === terminal) resolve();
    }));
    await Promise.all([...line, "\n", "\u0004"].map((data) => client.call("terminal.input", { id: terminal, data })));
    await exited;
    if (readFileSync(typed, "utf8").trim() !== line) throw new Error("typing arrived out of order: " + readFileSync(typed, "utf8"));
    step("300 keystrokes reached the terminal in order");
  }

  // A message for another agent waits in the queue like any other: Stop holds it, and each reaches the agent it names.
  const relay = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "slow relay", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: relay.id });
  await client.until("the turn before the handoffs", () => client.text(relay.id).includes("tick 2"));
  for (const [text, harness] of [["for codex", "codex"], ["for opencode", "opencode"]]) {
    await client.call("message.send", { threadId: relay.id, text, attachments: [], steer: false, handoff: { harness, model: null, effort: null } });
  }
  await client.call("threads.interrupt", { id: relay.id });
  await client.until("idle after Stop", () => client.threads[relay.id]?.status === "idle");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  if (client.threads[relay.id].harness !== "claude" || client.states[relay.id].queued.length !== 2) throw new Error("Stop did not hold the queued handoffs");
  await client.call("message.send", { threadId: relay.id, text: "last one", attachments: [], steer: false });
  await client.until("both handoffs", () => client.text(relay.id).includes("ok: last one") && client.threads[relay.id]?.status === "idle");
  const { entries: relayed } = await client.call("threads.get", { id: relay.id });
  const route = relayed.flatMap((e: Json) => e.User ?? (e.Notice?.text.startsWith("Handed off") ? e.Notice.text.replace(/.* to /, "> ") : []));
  if (route.join() !== "slow relay,> Codex.,for codex,> OpenCode.,for opencode,last one") throw new Error("handoffs went astray: " + route.join());
  step("Stop held two queued handoffs, and each then reached its own agent");

  const missing = await client.call("message.send", { threadId: thread.id, text: "look at this", attachments: ["not-here"], steer: false }).then(() => null, (why: Error) => why.message);
  if (!missing?.includes("attach it again")) throw new Error("a message lost its attachment without a word: " + missing);
  step("a message whose attachment is missing is refused");

  // Stop holds what waits in the queue, and a restart is not a reason to send it.
  const hold = async (text: string) => {
    const stopped = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "slow to begin", attachments: [], side: false, worktree: false });
    await client.call("threads.get", { id: stopped.id });
    await client.until("the turn to stop", () => client.text(stopped.id).includes("tick 2"));
    await client.call("message.send", { threadId: stopped.id, text, attachments: [], steer: false });
    await client.call("threads.interrupt", { id: stopped.id });
    await client.until("idle after Stop", () => client.threads[stopped.id]?.status === "idle" && client.states[stopped.id]?.queued?.length === 1);
    return stopped;
  };
  const held = await hold("held back");
  const parked = await hold("taken back");
  await stop(host.proc, "SIGKILL");
  let server = fake;
  if (process.platform !== "win32") {
    // An agent that takes two seconds to start, for what happens to a session meanwhile.
    server = join(fakeState, "slow-agent.sh");
    writeFileSync(server, `#!/bin/sh\nsleep 2\nexec "${fake}" "$@"\n`, { mode: 0o755 });
  }
  host = await startHost(server);
  client = new Client(host.url);
  await client.open();
  await client.call("host.hello", { clientKind: "desktop", deviceName: "rpc.ts" });
  const sent = (text: string) => readFileSync(join(fakeState, "prompts.jsonl"), "utf8").includes(text);

  // Deleting a session whose agent is still starting works at once, and its message never goes out.
  const early = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "deleted early", attachments: [], side: false, worktree: false });
  await client.call("threads.delete", { id: early.id });
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  if (sent("deleted early")) throw new Error("a session deleted while it started still sent its message");
  if (sent("held back")) throw new Error("a restart sent a message the user had stopped");
  step("Stop held across a restart, and a delete while starting sent nothing");

  // A waiting message taken back while the agent is still starting is not sent with the one that started it.
  await client.call("threads.get", { id: parked.id });
  const waiting = client.states[parked.id].queued[0].id;
  await client.call("message.send", { threadId: parked.id, text: "wake up", attachments: [], steer: false });
  await client.call("queue.remove", { threadId: parked.id, id: waiting });
  await client.until("the message that started it", () => client.text(parked.id).includes("ok: wake up") && client.threads[parked.id]?.status === "idle");
  if (sent("taken back")) throw new Error("a message taken back while the agent started was still sent");
  step("a message taken back while the agent starts is not sent");

  await client.call("threads.get", { id: held.id });
  await client.call("queue.sendNow", { threadId: held.id, id: client.states[held.id].queued[0].id });
  await client.until("the held message once asked for", () => client.text(held.id).includes("ok: held back") && client.threads[held.id]?.status === "idle");

  // A session's checkpoints are refs in the user's repository: they go with it.
  const refs = () => execFileSync("git", ["for-each-ref", `refs/m4code/${held.id}`], { cwd: work, encoding: "utf8" }).trim();
  if (!refs()) throw new Error("the session took no checkpoints");
  await client.call("threads.delete", { id: held.id });
  if (refs()) throw new Error("a deleted session left its checkpoints behind: " + refs());
  step("a deleted session takes its checkpoints with it");
  await client.call("threads.get", { id: scouted.id });

  // Keep stdin open until each response arrives. EOF cancels outstanding MCP requests.
  const helper = spawn(bin, ["--mcp-title"], {
    env: { ...process.env, M4CODE_DATA_DIR: data, M4CODE_RECORD: scouted.id, M4CODE_SUBAGENT_TARGETS: "claude" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  hosts.push(helper);
  const lines = createInterface({ input: helper.stdout });
  try {
    for (const [name, model, expected] of [
      ["scout_context", "claude:fake-fast", "[Context Scout pack]"],
      ["ask_advisor", "claude:fake-default", "Give a read-only second opinion"],
    ]) {
      const args = { question: "Locate the cache timer", model };
      const response = once(lines, "line", { signal: AbortSignal.timeout(30_000) });
      helper.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
      const { result } = JSON.parse((await response)[0]);
      const text = result.content[0].text;
      if (result.isError || !text.includes(expected) || !text.includes(args.question) || text.includes(heavyPrompt)) {
        throw new Error(`${name} returned unexpected context: ${text}`);
      }
    }
  } finally {
    lines.close();
    await stop(helper);
  }
  step("Scout and Advisor returned focused replies through MCP without the parent transcript");

  // Subagents that finish while their parent works report into that turn, not in a turn each once it is over.
  const boss = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "please approve this", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: boss.id });
  await client.until("the parent at work", () => client.states[boss.id]?.pending?.length === 1);
  await spawnSubagents(boss.id, ["child one", "child two", "child three"]);
  const childrenOf = (id: string) => Object.values(client.threads).filter((t: Json) => t.parentId === id);
  await client.until("the children to finish", () => childrenOf(boss.id).length === 3 && childrenOf(boss.id).every((t: Json) => t.status === "idle"));
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await client.call("approval.respond", { threadId: boss.id, requestId: client.states[boss.id].pending[0].id, optionId: "allow" });
  await client.until("the parent to finish", () => client.threads[boss.id]?.status === "idle");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (sent("reported back")) throw new Error("a subagent's report started a turn of its own after the parent's");
  step("three subagents reported into their parent's running turn");

  // Closing a session ends its agent and its subagents, and nothing they had left to say opens it again.
  const shut = await client.call("threads.create", { cwd: work, harness: "claude", prompt: "hello", attachments: [], side: false, worktree: false });
  await client.call("threads.get", { id: shut.id });
  await client.until("the session to be idle", () => client.threads[shut.id]?.status === "idle");
  await spawnSubagents(shut.id, ["a slow child", "please approve this, child"]);
  await client.until("both children at work", () => childrenOf(shut.id).map((t: Json) => t.status).sort().join() === "needsYou,working");
  await client.call("threads.triage", { id: shut.id, action: "close" });
  const ended = () => [client.threads[shut.id], ...childrenOf(shut.id)].every((t: Json) => t.status === "stopped");
  await client.until("the whole session to stop", ended);
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  if (!ended() || client.threads[shut.id].closedAt === null) throw new Error("a closed session came back: " + JSON.stringify(client.threads[shut.id]));
  await client.call("message.send", { threadId: shut.id, text: "back again", attachments: [], steer: false });
  await client.until("the closed session to answer a new message", () => client.text(shut.id).includes("ok: back again") && client.threads[shut.id].closedAt === null);
  step("closing a session stopped its agent and subagents, and only a new message reopened it");

  const releaseHost = () => fetch(`http://${new URL(host.url).host}/desktop-update`, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}` },
    signal: AbortSignal.timeout(10_000),
  });
  await client.call("message.send", { threadId: scouted.id, text: "slow update check", attachments: [], steer: false });
  await client.until("work before update", () => client.text(scouted.id).includes("tick 2"));
  if ((await releaseHost()).status !== 409) throw new Error("The updater did not protect the running turn");
  await client.until("work finished before update", () => client.threads[scouted.id]?.status === "idle");
  const exited = once(host.proc, "exit", { signal: AbortSignal.timeout(12_000) });
  // The host can exit before the HTTP response reaches the desktop.
  await releaseHost().catch(() => undefined);
  if ((await exited)[0] !== 0) throw new Error("The idle host did not exit cleanly for the update");
  step("desktop update waited for the live turn and released the idle host");
  console.log("M1 demo passed");
}

main().catch((error) => {
  console.error("M1 demo FAILED:", error.message);
  for (const proc of hosts) proc.kill("SIGKILL");
  process.exit(1);
});

