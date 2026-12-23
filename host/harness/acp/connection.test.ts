import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";

import { Effect, Exit, Scope } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { type AgentEvent, type Connection, connect, launch, sessionOf } from "./connection.ts";
import { looksLikeAuthError } from "./errors.ts";
import { initializeParams, initialMode, permissionOutcome, reopenMethod } from "./messages.ts";

const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
});

const inScope = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> => {
  const scope = await Effect.runPromise(Scope.make());
  scopes.push(scope);
  return Effect.runPromise(Scope.provide(effect, scope));
};

/** A connection to an agent this test plays: what it says, what it hears, and the events that came of it. */
async function played(stdin?: Writable) {
  const says = new PassThrough();
  const hears = new PassThrough();
  const stderr = new PassThrough();
  const events: AgentEvent[] = [];
  const agent = await inScope(connect({ stdout: says, stdin: stdin ?? hears, stderr }, (event) => events.push(event)));
  let heard = "";
  hears.on("data", (chunk) => (heard += String(chunk)));
  return {
    agent,
    events,
    stderr,
    says,
    say: (message: object) => says.write(`${JSON.stringify(message)}\n`),
    heard: () => heard.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const ask = (agent: Connection, method: string, params: unknown = {}) => Effect.runPromise(agent.request(method, params));
const refused = (agent: Connection, method: string) => Effect.runPromise(Effect.flip(agent.request(method, {})));

describe("a connection", () => {
  it("skips lines that are not the protocol, whatever their encoding", async () => {
    const { agent, says, say } = await played();
    const answer = ask(agent, "initialize");
    says.write(Buffer.from([0x6c, 0x6f, 0x67, 0xff, 0x0a]));
    says.write("Welcome to the agent\n");
    say({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(await answer).toEqual({ ok: true });
  });

  it("puts a message together from pieces, also through a character", async () => {
    const { events, says } = await played();
    const line = Buffer.from(`${JSON.stringify({ method: "session/update", params: { sessionId: "s", update: { text: "é😀" } } })}\n`);
    for (const byte of line) says.write(Buffer.from([byte]));
    await expect.poll(() => events).toEqual([{ type: "update", sessionId: "s", update: { text: "é😀" } }]);
  });

  it("answers requests by their own id, in any order", async () => {
    const { agent, say, heard } = await played();
    const both = Promise.all([ask(agent, "a"), ask(agent, "b")]);
    await expect.poll(heard).toMatchObject([{ jsonrpc: "2.0", id: 1, method: "a" }, { id: 2, method: "b" }]);
    say({ id: 2, result: "second" });
    say({ id: 1 });
    say({ id: 77, result: "nobody asked" });
    expect(await both).toEqual([null, "second"]);
  });

  it("queues every update before the reply that followed it", async () => {
    const { agent, events, says } = await played();
    let seen = -1;
    const turn = ask(agent, "session/prompt").then(() => (seen = events.length));
    const update = JSON.stringify({ method: "session/update", params: { sessionId: "s", update: {} } });
    says.write(`${update}\n${update}\n${JSON.stringify({ id: 1, result: {} })}\n`);
    await turn;
    expect(seen).toBe(2);
  });

  it("asks for permission, answers it, and refuses what it does not offer", async () => {
    const { agent, events, say, heard } = await played();
    say({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s1", options: [] } });
    say({ id: 98, method: "elicitation/create", params: { sessionId: "s2" } });
    say({ id: 99, method: "fs/read_text_file", params: {} });
    await expect.poll(() => events.map((event) => [event.type, sessionOf(event)])).toEqual([["permission", "s1"], ["elicitation", "s2"]]);
    agent.respond("perm-1", permissionOutcome("allow"));
    agent.respond(98, permissionOutcome(null));
    await expect.poll(() => heard().length).toBe(3);
    expect(heard()).toEqual([
      { jsonrpc: "2.0", id: 99, error: { code: -32601, message: "method not found" } },
      { jsonrpc: "2.0", id: "perm-1", result: { outcome: { outcome: "selected", optionId: "allow" } } },
      { jsonrpc: "2.0", id: 98, result: { outcome: { outcome: "cancelled" } } },
    ]);
  });

  it("passes on sign-in changes and the agent's own notifications", async () => {
    const { events, say } = await played();
    say({ method: "auth/status_update", params: { signedIn: false } });
    say({ method: "_x/thing", params: 1 });
    await expect.poll(() => events).toEqual([
      { type: "authentication", params: { signedIn: false } },
      { type: "extension", method: "_x/thing", params: 1 },
    ]);
  });

  it("keeps an error's code and data, and says when it is about signing in", async () => {
    const { agent, events, say } = await played();
    const failed = refused(agent, "session/new");
    say({ id: 1, error: { code: -32000, message: "Credentials unavailable", data: { provider: "codex" } } });
    expect((await failed).message).toBe("Authentication required: Credentials unavailable");
    expect(events).toEqual([{ type: "requestFailed", error: { code: -32000, message: "Credentials unavailable", data: { provider: "codex" } } }]);
  });

  it("shows the detail behind a generic internal error", async () => {
    const { agent, events, say } = await played();
    const limit = "You've hit your usage limit. Try again at 5:18 PM.";
    const first = refused(agent, "a");
    say({ id: 1, error: { code: -32603, message: "Internal error", data: { message: ` ${limit} `, codexErrorInfo: "usageLimitExceeded" } } });
    expect((await first).message).toBe(limit);
    expect(events).toEqual([
      { type: "requestFailed", error: { code: -32603, message: "Internal error", data: { message: ` ${limit} `, codexErrorInfo: "usageLimitExceeded" } } },
    ]);
    const second = refused(agent, "b");
    say({ id: 2, error: { code: -32603, message: "Internal error" } });
    expect((await second).message).toBe("Internal error");
  });

  it("answers everyone waiting when the agent's input breaks, even while its output is open", async () => {
    const broken = new Writable({ write: (_chunk, _encoding, done) => done(new Error("EPIPE")) });
    const { agent, events } = await played(broken);
    expect((await refused(agent, "initialize")).message).toBe("The connection to the agent failed: EPIPE");
    expect(events).toEqual([{ type: "exited", reason: "The connection to the agent failed: EPIPE" }]);
    expect((await refused(agent, "again")).message).toBe("the agent stopped");
  });

  it("explains a lost connection with the agent's last five lines", async () => {
    const { agent, events, stderr, says } = await played();
    const waiting = refused(agent, "session/prompt");
    stderr.write("1\n2\n3\n  4  \n\n6\n");
    says.end();
    expect((await waiting).message).toBe("the agent stopped");
    await expect.poll(() => events).toEqual([{ type: "exited", reason: "2\n3\n4\n6" }]);
  });

  it("says nothing about an end that was asked for", async () => {
    const { agent, events, says } = await played();
    const waiting = refused(agent, "session/prompt");
    await Effect.runPromise(agent.terminate);
    expect((await waiting).message).toBe("the agent stopped");
    says.end();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events).toEqual([]);
  });
});

describe("an agent's process", () => {
  const program = (script: string) => ({ program: process.execPath, args: ["-e", script], cwd: process.cwd(), env: process.env });

  it("reports how it ended and what it said last", async () => {
    const events: AgentEvent[] = [];
    await inScope(launch(program("console.error('no config found'); process.exitCode = 3"), (event) => events.push(event)));
    await expect.poll(() => events, { timeout: 5000 }).toEqual([{ type: "processExited", code: 3, message: "no config found" }]);
  });

  it("names a program that could not start", async () => {
    const how = { ...program(""), program: "/nowhere/some-agent" };
    const error = await Effect.runPromise(Effect.flip(Effect.scoped(launch(how, () => undefined))));
    expect(error.message).toMatch(/^some-agent could not start: .*ENOENT/);
  });

  it("gets to stop by itself, and is ended when it does not", async () => {
    const stopIn = async (script: string) => {
      const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
      const agent = await inScope(connect({ stdin: child.stdin, stdout: child.stdout, process: child }, () => undefined));
      await new Promise((resolve) => child.stdout.once("data", resolve));
      const began = performance.now();
      await Promise.all([Effect.runPromise(agent.terminate), Effect.runPromise(agent.terminate)]);
      return { took: performance.now() - began, code: child.exitCode, gone: child.exitCode !== null || child.signalCode !== null };
    };
    const polite = await stopIn("console.log('up'); process.stdin.resume().on('end', () => process.exit(7))");
    expect(polite).toMatchObject({ code: 7, gone: true });
    expect(polite.took).toBeLessThan(2500);
    const stubborn = await stopIn("console.log('up'); setInterval(() => {}, 1000)");
    expect(stubborn.took).toBeGreaterThan(2900);
    expect(stubborn.gone).toBe(true);
  }, 15_000);
});

it("tells a harness that is signed out from a tool that is", () => {
  const said = ["HTTP 403: repository access denied", "MCP server github returned HTTP 401 Unauthorized", "Unable to parse refresh token metadata"];
  expect(said.map(looksLikeAuthError)).toEqual([false, false, false]);
  expect(["Your refresh token has expired", "refresh_token_reused: please sign in again", "HTTP 401"].map(looksLikeAuthError)).toEqual([true, true, true]);
});

it("offers an adapter's extensions beside its own", () => {
  const merged = initializeParams({ "opencode/child-session-updates": true });
  expect(merged).toMatchObject({
    protocolVersion: 1,
    clientCapabilities: {
      terminal: false,
      elicitation: { form: {} },
      session: { compaction: {} },
      subagents: {},
      _meta: { terminal_output: true, terminal_output_delta: true, "opencode/child-session-updates": true },
    },
    clientInfo: { name: "m4code", version: expect.stringMatching(/^\d+\.\d+\.\d+/) },
  });
});

it("sets the starting mode only for agents that take it", () => {
  const takes = { sessionCapabilities: { options: {} } };
  expect(initialMode(takes, "plan")).toEqual({ configOptions: [{ configId: "mode", value: "plan" }] });
  expect([initialMode(takes, null), initialMode({}, "plan")]).toEqual([{}, {}]);
});

it("reopens a session the preferred way when it can", () => {
  const load = { loadSession: true };
  const resume = { sessionCapabilities: { resume: {} } };
  const both = { ...load, ...resume };
  expect([reopenMethod(both, "load"), reopenMethod(both, "resume"), reopenMethod(load, "resume"), reopenMethod(resume, "load"), reopenMethod({}, "load")]).toEqual(["load", "resume", "load", "resume", null]);
});
