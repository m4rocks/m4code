// The Rust fake agent (the reference) and the TypeScript port, fed the same scripted input, must write the same bytes.
//
//   M4CODE_FAKE_AGENT_BIN=/path/to/fake-agent vp test run --config tests/contract/vitest.config.ts tests/fake-agent
//
// Env: M4CODE_FAKE_AGENT_BIN (the reference binary; the suite is skipped when it is unset),
// M4CODE_FAKE_AGENT_TS (the port under test).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";

const RUST = process.env.M4CODE_FAKE_AGENT_BIN ?? "";
const PORT = process.env.M4CODE_FAKE_AGENT_TS ?? resolve(import.meta.dirname, "fake-agent.ts");
const suite = RUST === "" ? describe.skip : describe.concurrent;

// oxlint-disable-next-line typescript/no-explicit-any -- what the agents write is read as loose JSON.
type Json = any;
/** A step of a script: a line to send, or a condition on the output so far to wait for before the next one. */
/** A JSON line, `{ raw }`, `{ until }` or `{ eof: true }`. */
type Step = Json;
type Run = { lines: string[]; times: number[]; code: number | null; files: Record<string, string>; ms: number };

const root = mkdtempSync(join(tmpdir(), "m4code-parity-"));
let runs = 0;
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

async function run(command: string[], script: Step[], seed: Record<string, string> = {}): Promise<Run> {
  const dir = join(root, String(++runs));
  const state = join(dir, "state");
  const cwd = join(dir, "cwd");
  mkdirSync(state, { recursive: true });
  mkdirSync(cwd);
  for (const [name, text] of Object.entries(seed)) writeFileSync(join(state, name), text);
  const started = performance.now();
  const child = spawn(command[0], command.slice(1), {
    env: { ...process.env, FAKE_AGENT_STATE: state },
    stdio: ["pipe", "pipe", "inherit"],
    cwd,
  });
  const lines: string[] = [];
  const times: number[] = [];
  const parsed: Json[] = [];
  let changed = () => {};
  let rest = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    // Split on `\n` alone: the agents write U+2028 as it is.
    const complete = (rest + chunk).split("\n");
    rest = complete.pop()!;
    for (const line of complete) {
      lines.push(line);
      times.push(performance.now() - started);
      parsed.push(JSON.parse(line));
    }
    changed();
  });
  const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
  child.stdin!.on("error", () => {});
  // `$CWD` and `$STATE` stand for each run's own folders, escaped for a JSON string.
  const place = (text: string) =>
    text.replaceAll("$CWD", JSON.stringify(cwd).slice(1, -1)).replaceAll("$STATE", JSON.stringify(state).slice(1, -1));
  for (const step of script) {
    if (typeof step.until === "function") {
      const until = step.until as (lines: Json[]) => boolean;
      await new Promise<void>((done) => {
        changed = () => {
          if (until(parsed)) done();
        };
        changed();
        void closed.then(() => done());
      });
    } else if (step.eof) {
      child.stdin!.end();
    } else {
      child.stdin!.write(`${typeof step.raw === "string" ? step.raw : place(JSON.stringify(step))}\n`);
    }
  }
  child.stdin!.end();
  const code = await closed;
  const ms = performance.now() - started;
  const files: Record<string, string> = {};
  for (const name of readdirSync(state)) files[name] = readFileSync(join(state, name), "utf8");
  if (existsSync(join(cwd, "notes.txt"))) files["cwd/notes.txt"] = readFileSync(join(cwd, "notes.txt"), "utf8");
  // What differs between two runs: their folders, their process ids, and the OS's own words for a spawn failure.
  const normalize = (text: string) => {
    for (const [path, name] of [[cwd, "$CWD"], [state, "$STATE"]]) {
      const escaped = JSON.stringify(path).slice(1, -1);
      text = text.replaceAll(JSON.stringify(escaped).slice(1, -1), name).replaceAll(escaped, name).replaceAll(path, name);
    }
    return text
      .replace(/"process":\d+/g, '"process":0')
      .replace(/(could not start the MCP server: )[^"\\]*/g, "$1<os error>");
  };
  return {
    lines: lines.map(normalize),
    times,
    code,
    files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, normalize(text)])),
    ms,
  };
}

/** Runs `script` through both agents, requires the same bytes, files and exit code, and returns the reference's run. */
async function same(script: Step[], seed?: Record<string, string>): Promise<Run> {
  const [rust, port] = await Promise.all([run([RUST], script, seed), run([process.execPath, PORT], script, seed)]);
  expect(port.lines).toEqual(rust.lines);
  expect(port.code).toBe(rust.code);
  expect(port.files).toEqual(rust.files);
  return rust;
}

const request = (id: Json, method: string, params: Json = {}) => ({ jsonrpc: "2.0", id, method, params });
const newSession = (params: Json = { cwd: "$CWD", mcpServers: [] }) => request(1, "session/new", params);
const prompt = (id: number, text: string, sessionId = "fake-1") =>
  request(id, "session/prompt", { sessionId, prompt: [{ type: "text", text }] });
const answered = (id: number) => ({ until: (lines: Json[]) => lines.some((l) => l.id === id && !l.method) });
const asked = (method: string) => ({ until: (lines: Json[]) => lines.some((l) => l.method === method) });
const respond = (id: number, result: Json) => ({ jsonrpc: "2.0", id, result });
const cancel = { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "fake-1" } };
const said = (text: string) => ({ until: (lines: Json[]) => lines.some((l) => JSON.stringify(l).includes(text)) });

suite("handshake and session methods", () => {
  test("initialize, an unknown method, and the lines that are ignored", async () => {
    const run = await same([
      { raw: "" },
      { raw: "   " },
      { raw: "not json" },
      { raw: "[1,2]" },
      { raw: '"text"' },
      respond(7, {}),
      { jsonrpc: "2.0", method: "session/unknown" },
      { jsonrpc: "2.0", id: null, method: "initialize" },
      { id: 1, method: 5 },
      request(1, "initialize"),
      request("a", "nothing/here"),
      { raw: '  {"id":3,"method":"initialize"}  ' },
    ]);
    expect(run.lines).toHaveLength(3);
    expect(run.code).toBe(0);
  });

  test("session/new, with and without a folder, counts sessions", async () => {
    await same([newSession(), answered(1), request(2, "session/new", {}), answered(2), prompt(3, "hi", "fake-2")]);
  });

  test("session/set_mode and set_config_option", async () => {
    await same([
      newSession(),
      request(2, "session/set_mode", { sessionId: "fake-1", modeId: "plan" }),
      request(3, "session/set_config_option", { sessionId: "fake-1", configId: "effort", value: "high" }),
      request(4, "session/set_config_option", { sessionId: "fake-1", configId: "model", value: "fake-fast" }),
      request(5, "session/set_config_option", { sessionId: "fake-1", configId: "effort", value: 7 }),
      request(6, "session/set_config_option", { sessionId: "fake-1", configId: "effort", value: { b: 1, a: [true] } }),
      request(7, "session/set_config_option", { sessionId: "fake-1", configId: "effort", value: null }),
      request(8, "session/set_config_option", { sessionId: "fake-1", value: "x" }),
      request(9, "session/set_config_option", { sessionId: "other", configId: "model" }),
      request(10, "session/load", { sessionId: "fake-1" }),
    ]);
  });

  test("session/load replays stored history and session/resume does not", async () => {
    const seed = { "old.json": JSON.stringify([{ role: "user", text: "q" }, { role: "agent", text: "a" }, { role: 1 }, "x"]) };
    const load = await same([request(1, "session/load", { sessionId: "old", cwd: "$CWD" }), prompt(2, "more", "old")], seed);
    expect(load.lines[0]).toContain("user_message_chunk");
    const resume = await same([request(1, "session/resume", { sessionId: "old" }), prompt(2, "more", "old")], seed);
    expect(resume.lines[0]).not.toContain("user_message_chunk");
    await same([request(1, "session/load", { sessionId: "bad" }), request(2, "session/load", {})], { "bad.json": "{}" });
  });

  test("_session/steering", async () => {
    await same([newSession(), request(2, "_session/steering", { sessionId: "fake-1", prompt: "steer me" })]);
  });
});

suite("prompt keywords", () => {
  const simple: [string, string][] = [
    ["a plain prompt is echoed", "hello — \"quoted\" \\ \u2028 \u0001 é 🎉\nline"],
    ["transfer brief", "Prepare a short transfer brief for this session. crash"],
    ["limit", "hit the limit"],
    ["github activity", "github activity"],
    ["github activity with more text is a plain prompt", "github activity now"],
    ["steps", "take steps"],
    ["think", "think hard"],
    ["tool", "use a tool"],
    ["plan", "make a plan"],
    ["edit", "edit it"],
    ["keyword priority: think before tool", "think about a tool"],
    ["mcp without a server", "mcp list_models {}"],
    ["architecture", [
      "Map this.\nTask: divide the project.\nOutline: 12 units",
      "- src/host_core/ (40 files): a, b",
      "- src/ui-kit.v2 (7 files)",
      "- lib:two (x files)",
      "- z_/ (9 files)",
      "- a (+3 files)",
      "- b (3 files)",
      "- c",
      "- d (100 files)",
      "- e (2 files)",
      "- f (1 files)",
      "",
      "- ignored (500 files)",
    ].join("\r\n")],
  ];
  for (const [name, text] of simple) {
    test(name, async () => {
      await same([newSession(), prompt(2, text)]);
    });
  }

  test("a prompt as a string, as blocks with other kinds, and absent", async () => {
    await same([
      newSession(),
      request(2, "session/prompt", { sessionId: "fake-1", prompt: "as a string" }),
      request(3, "session/prompt", { sessionId: "fake-1", prompt: [{ type: "image", text: "no" }, { type: "text", text: "a" }, { type: "text", text: "b" }] }),
      request(4, "session/prompt", { sessionId: "fake-1" }),
      request(5, "session/prompt", {}),
    ]);
  });

  test("edit writes notes.txt in the session's folder", async () => {
    const run = await same([newSession(), prompt(2, "edit")]);
    expect(run.files["cwd/notes.txt"]).toBe("one\nTWO\nthree\n");
  });

  test("crash exits with code 3 after logging the prompt", async () => {
    const run = await same([newSession(), prompt(2, "please crash"), prompt(3, "never")]);
    expect(run.code).toBe(3);
    expect(run.files["prompts.jsonl"]).toContain("please crash");
  });

  for (const [name, result] of [
    ["allowed", { outcome: { outcome: "selected", optionId: "allow" } }],
    ["rejected", { outcome: { outcome: "selected", optionId: "reject" } }],
    ["dismissed", { outcome: { outcome: "cancelled" } }],
    ["answered with nothing", null],
  ] as const) {
    test(`approve ${name}`, async () => {
      await same([newSession(), prompt(2, "approve this"), asked("session/request_permission"), respond(1000, result)]);
    });
  }

  test("approve serves other requests while it waits, and ignores other ids", async () => {
    await same([
      newSession(),
      prompt(2, "approve this"),
      asked("session/request_permission"),
      request(3, "initialize"),
      respond(999, {}),
      request(4, "session/prompt", { sessionId: "fake-1", prompt: "nested" }),
      respond(1000, { outcome: { outcome: "selected", optionId: "allow" } }),
    ]);
  });

  test("a second permission request has the next id", async () => {
    await same([
      newSession(),
      prompt(2, "approve this"),
      respond(1000, {}),
      prompt(3, "a question"),
      respond(1001, { action: "accept", content: { colour: "red" } }),
    ]);
  });

  test("approve cancelled and approve at end of input", async () => {
    await same([newSession(), prompt(2, "approve this"), asked("session/request_permission"), cancel]);
    await same([newSession(), prompt(2, "approve this"), asked("session/request_permission"), { eof: true }]);
  });

  for (const [name, result] of [
    ["answered", { action: "accept", content: { colour: "blue" } }],
    ["declined", { action: "decline" }],
    ["accepted without a colour", { action: "accept", content: {} }],
  ] as const) {
    for (const text of ["a question", "a long question"]) {
      test(`${text} ${name}`, async () => {
        await same([newSession(), prompt(2, text), asked("elicitation/create"), respond(1000, result)]);
      });
    }
  }

  test("question cancelled and at end of input", async () => {
    await same([newSession(), prompt(2, "question"), asked("elicitation/create"), cancel]);
    await same([newSession(), prompt(2, "question"), asked("elicitation/create"), { eof: true }]);
  });

  test("slow ticks twenty times, spread over time and not in one burst", async () => {
    const script = [newSession(), prompt(2, "slow")];
    const [rust, port] = await Promise.all([run([RUST], script), run([process.execPath, PORT], script)]);
    expect(port.lines).toEqual(rust.lines);
    expect(port.files).toEqual(rust.files);
    // What matters is the ticks themselves: twenty of them, in order, spread over the turn rather than
    // arriving in one burst. Total wall-clock is not compared: on a busy machine each process's startup
    // and timer rounding stretch independently, so only lower bounds on the gaps are load-proof — a burst
    // breaks them, a slow machine only widens them.
    const ticks = (r: Run) =>
      r.lines.flatMap((line, i) => {
        const text = JSON.parse(line)?.params?.update?.content?.text as string | undefined;
        const n = typeof text === "string" ? /^tick (\d+) $/.exec(text) : null;
        return n ? [{ n: Number(n[1]), at: r.times[i] }] : [];
      });
    for (const r of [rust, port]) {
      const got = ticks(r);
      expect(got.map((t) => t.n)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      const gaps = got.slice(1).map((t, i) => t.at - got[i].at);
      // Nineteen waits of 150 ms between the first tick and the last, with slack for timer rounding.
      expect(got[19].at - got[0].at).toBeGreaterThan(19 * 150 * 0.8);
      expect(gaps.filter((gap) => gap >= 75).length).toBeGreaterThanOrEqual(15);
    }
  });

  // Where a cancel lands depends on timing, so what is compared is the shape: ticks, then `cancelled`.
  for (const keyword of ["slow", "essay", "noisy"]) {
    test(`${keyword} stops when cancelled`, async () => {
      const script = [newSession(), prompt(2, keyword), said(keyword === "noisy" ? "line 2 " : keyword === "essay" ? "Sentence 2 " : "tick 2 "), cancel];
      const runs = await Promise.all([run([RUST], script), run([process.execPath, PORT], script)]);
      const [rust, port] = runs.map((r) => ({ head: r.lines.slice(0, 4), tail: r.lines.at(-1), code: r.code, files: r.files }));
      expect(port).toEqual(rust);
      expect(rust.tail).toBe('{"jsonrpc":"2.0","id":2,"result":{"stopReason":"cancelled"}}');
      expect(Math.abs(runs[1].lines.length - runs[0].lines.length)).toBeLessThan(5);
    });
  }

  test("slow serves requests between ticks", async () => {
    const script = [newSession(), prompt(2, "slow"), said("tick 2 "), request(3, "initialize"), answered(3), cancel];
    for (const command of [[RUST], [process.execPath, PORT]]) {
      const { lines } = await run(command, script);
      const at = lines.findIndex((line) => line.includes('"id":3'));
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(lines.findIndex((line) => line.includes('"stopReason":"cancelled"')));
    }
  });

  test("slow runs on to its end when input closes", async () => {
    const run = await same([newSession(), prompt(2, "slow"), { eof: true }]);
    expect(run.lines.at(-1)).toContain('"stopReason":"end_turn"');
  });

  test("essay and noisy run whole", { timeout: 60_000 }, async () => {
    for (const keyword of ["essay", "noisy"]) {
      const script = [newSession(), prompt(2, keyword)];
      const [rust, port] = await Promise.all([run([RUST], script), run([process.execPath, PORT], script)]);
      expect(port.lines).toEqual(rust.lines);
      expect(rust.lines.length).toBeGreaterThan(400);
      expect(port.files).toEqual(rust.files);
      // 400 sleeps of 25 ms: how far the system rounds each up is its own, and differs between the two runtimes.
      expect(port.ms).toBeGreaterThan(400 * 25);
      expect(port.ms).toBeLessThan(rust.ms * 1.6);
    }
  });
});

suite("mcp calls", () => {
  // A stand-in MCP server: answers call id 2 the way its first argument says.
  const server = join(root, "mcp-server.mjs");
  writeFileSync(server, `
import { createInterface } from "node:readline";
const mode = process.argv[2];
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== 2) return;
  if (mode === "silent") process.exit(0);
  const say = (body) => console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, ...body }));
  console.log("noise");
  const text = JSON.stringify(message.params) + " " + process.env.MCP_EXTRA;
  if (mode === "ok") say({ result: { content: [{ type: "text", text }] } });
  if (mode === "refused") say({ result: { isError: true, content: [{ type: "text", text: "no" }] } });
  if (mode === "error") say({ error: { code: -1, message: "bad" } });
  if (mode === "bare") say({ result: { other: 1 } });
});
`);
  const given = (mode: string, command: string = process.execPath) => [
    { name: "other", command: "nope", args: [], env: [] },
    { name: "m4code", command, args: [server, mode], env: [{ name: "MCP_EXTRA", value: "from-env" }] },
  ];
  for (const mode of ["ok", "refused", "error", "bare", "silent"]) {
    test(`the server answers: ${mode}`, async () => {
      await same([
        newSession({ cwd: "$CWD", mcpServers: given(mode) }),
        prompt(2, 'mcp some_tool {"b":2,"a":"x"}'),
      ]);
    });
  }

  test("no arguments, bad arguments, a server that will not start, one without a command", async () => {
    await same([newSession({ mcpServers: given("ok") }), prompt(2, "mcp  lone"), prompt(3, "mcp t not json")]);
    await same([newSession({ mcpServers: given("ok", "m4code-no-such-program") }), prompt(2, "mcp t")]);
    await same([newSession({ mcpServers: [{ name: "m4code" }] }), prompt(2, "mcp t")]);
  });

  test("servers given at load and resume are the ones called", async () => {
    for (const method of ["session/load", "session/resume"]) {
      const run = await same([request(1, method, { sessionId: "s", mcpServers: given("ok") }), prompt(2, "mcp t", "s")]);
      expect(run.lines.join()).toContain("Called t.");
    }
  });
});
