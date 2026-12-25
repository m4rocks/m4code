import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";

import { alone, probe, probeLock, probeServer } from "./probe.ts";
import { adapterOf } from "./registry.ts";
import { fakeProgram, scratch, scriptedAgent, throwawayHome, WINDOWS } from "./test-kit.ts";

const folder = scratch("probe");
throwawayHome(() => folder("home"));
const run = Effect.runPromise;

async function ask(harness: Harness, replies: string) {
  const agent = scriptedAgent(folder(), replies);
  const cwd = folder();
  const catalog = await run(probeServer(adapterOf(harness), { server: agent, cwd, env: [] }));
  const sent = readFileSync(agent.sent, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
  return { catalog, sent, cwd };
}

const session = (configOptions: object[], extra: object = {}) => JSON.stringify({ result: { sessionId: "s1", configOptions, ...extra } });
const picker = (...options: object[]) => ({ id: "model", category: "model", options });

describe("asking an agent for its models", () => {
  const listed = `{ initialize: { result: {} }, "session/new": ${session([picker({ value: "default", name: "Default (Opus)" }, { value: "sonnet", name: "Sonnet 4.6" })])},
    "session/set_config_option": { result: {} }, "session/delete": { result: {} } }`;
  const sonnet = [{ efforts: null, id: "sonnet", name: "Sonnet 4.6" }];

  it("cleans up the session OpenCode would keep", { timeout: 30_000 }, async () => {
    const { catalog, sent, cwd } = await ask("opencode", listed);
    expect(catalog.models).toEqual(sonnet);
    expect(sent.map((m) => m.method)).toEqual(["initialize", "session/new", "session/set_config_option", "session/delete"]);
    expect(sent[0]!.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "m4code" },
    });
    expect(sent[1]!.params).toEqual({ cwd, mcpServers: [] });
  });

  it("keeps Claude from saving it at all", { timeout: 30_000 }, async () => {
    const { catalog, sent } = await ask("claude", listed);
    expect(catalog.models).toEqual(sonnet);
    expect(sent[1]!.params).toHaveProperty("_meta.claudeCode.options.persistSession", false);
    expect(sent.map((m) => m.method)).not.toContain("session/delete");
  });

  const efforts = `{ initialize: { result: {} }, "session/new": ${session([picker({ value: "large", name: "Large" }, { value: "small", name: "Small" }, { value: "plain", name: "Plain" })])},
    "session/set_config_option": (params) => ({ result: { large: { configOptions: [{ category: "thought_level", options: [{ value: "high" }, { value: "max" }, { value: "odd" }] }] },
      small: { configOptions: [{ category: "thought_level", options: [{ value: "low" }] }] }, plain: { configOptions: [] } }[params.value] }) }`;

  it("reads the efforts of each model", { timeout: 30_000 }, async () => {
    for (const harness of ["claude", "antigravity"] as const) {
      const { catalog } = await ask(harness, efforts);
      expect(catalog.models.map((m) => m.efforts)).toEqual([["high", "max"], ["low"], []]);
    }
  });

  it("does not change Vibe's saved model", { timeout: 30_000 }, async () => {
    const options = [
      { id: "model", category: "model", currentValue: "local", options: [{ value: "local" }, { value: "cloud", _meta: { thinking_levels: ["off", "low", "high", "max"] } }, { value: "unknown" }] },
      { id: "thinking", category: "thought_level", options: [{ value: "high" }] },
    ];
    const { catalog, sent } = await ask("vibe", `{ initialize: { result: {} }, "session/new": ${session(options)}, "session/delete": { result: {} } }`);
    expect(catalog.models.map((m) => m.efforts)).toEqual([["high"], ["low", "high", "max"], null]);
    expect(sent.map((m) => m.method)).not.toContain("session/set_config_option");
  });

  it("reads the modes from the session's modes, else its options", { timeout: 30_000 }, async () => {
    const mode = { id: "mode", category: "mode", options: [{ value: "plan", name: "Plan" }] };
    const replies = (extra: object) => `{ initialize: { result: {} }, "session/new": ${session([picker({ value: "m" }), mode], extra)}, "session/set_config_option": { error: { code: 1, message: "no" } } }`;
    expect((await ask("claude", replies({ modes: { availableModes: [{ id: "auto", name: "Auto" }] } }))).catalog.modes).toEqual([["auto", "Auto"]]);
    const { catalog } = await ask("claude", replies({}));
    expect(catalog).toEqual({ models: [{ efforts: null, id: "m", name: "" }], modes: [["plan", "Plan"]] });
  });

  const failing = (harness: Harness, replies: string) => expect(ask(harness, replies)).rejects;

  it("says why it could not, in the agent's words", { timeout: 60_000 }, async () => {
    const answered = (error: object) => `{ initialize: { result: {} }, "session/new": { error: ${JSON.stringify(error)} } }`;
    const limit = "You've hit your usage limit. Try again at 5:18 PM.";
    await failing("codex", answered({ code: -32603, message: "Internal error", data: { message: limit } })).toThrow(`codex-acp: ${limit}`);
    await failing("codex", answered({ code: -32603, message: "Internal error" })).toThrow("codex-acp: Internal error");
    await failing("codex", answered({ code: -32000, message: "no" })).toThrow("Codex isn't signed in. Run `codex login`, then try again.");
    await failing("codex", `{ initialize: { result: {} }, "session/new": ${session([])} }`).toThrow("codex-acp listed no models");
    await failing("codex", `{ initialize: () => { process.stderr.write("\\nboom\\n"); process.exit(2); } }`).toThrow(
      "codex-acp exited before Codex answered: boom",
    );
    await failing("codex", `{ initialize: () => process.exit(0) }`).toThrow(/^codex-acp exited before Codex answered$/);
    await expect(
      run(probeServer(adapterOf("codex"), { server: { program: folder("none"), args: [] }, cwd: folder(), env: [] })),
    ).rejects.toThrow("codex-acp could not start (");
  });

  it("uses the host's stand-in agent, without the harness's own programs", { timeout: 30_000 }, async () => {
    const agent = scriptedAgent(folder(), `{ initialize: { result: {} }, "session/new": ${session([picker({ value: "fake" })])}, "session/set_config_option": { result: {} } }`);
    const script = fakeProgram(folder(), "fake", `await import(${JSON.stringify(new URL(`file://${agent.args[0]!.replaceAll("\\", "/")}`).href)});`);
    process.env["M4CODE_ACP_SERVER"] = script;
    if (!WINDOWS) process.env["PATH"] = `/usr/bin:${process.env["PATH"]}`;
    const catalog = await run(probe({ cwd: folder(), configured: () => null })(adapterOf("claude")));
    expect(catalog.models.map((m) => m.id)).toEqual(["fake"]);
  });

  it("runs one probe per harness at a time", { timeout: 30_000 }, async () => {
    const lock = probeLock("codex");
    expect(probeLock("codex")).toBe(lock);
    expect(probeLock("claude")).not.toBe(lock);
    const held = await run(lock.withPermit(lock.withPermitsIfAvailable(1)(Effect.succeed(1))));
    expect(held._tag).toBe("None");
    expect(await run(alone("codex", Effect.succeed(1)))).toBe(1);
    expect(await run(lock.withPermit(alone("codex", Effect.succeed(1))))).toBeNull();
  });

  const realSettle = (ms = 20) => Effect.promise(() => new Promise<void>((done) => setTimeout(done, ms)));
  const realWait = (ready: () => boolean, timeoutMs = 5_000) =>
    Effect.promise(
      () =>
        new Promise<void>((done, fail) => {
          const started = Date.now();
          const look = () => {
            if (ready()) return done();
            if (Date.now() - started > timeoutMs) return fail(new Error("timed out waiting"));
            setTimeout(look, 10);
          };
          look();
        }),
    );
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };

  it("ends an agent that never answers after a minute, process tree and all", { timeout: 30_000 }, async () => {
    const dir = folder();
    const pidFile = join(dir, "pid");
    const readyFile = join(dir, "ready");
    const program = fakeProgram(
      dir,
      "silent",
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
createInterface({ input: process.stdin }).on("line", () => writeFileSync(${JSON.stringify(readyFile)}, "ready"));
setInterval(() => {}, 1000);
`,
    );
    const adapter = adapterOf("claude");
    await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          probeServer(adapter, { server: { program, args: [] }, cwd: dir, env: [] }),
        );
        yield* realWait(() => existsSync(readyFile));
        yield* TestClock.adjust("60 seconds");
        for (let round = 0; round < 3; round++) {
          yield* realSettle();
          yield* TestClock.adjust("3 seconds");
        }
        const error = yield* Effect.flip(Fiber.join(fiber));
        expect(error.message).toBe(`${adapter.serverName} didn't answer within 60 seconds`);
        const pid = Number(readFileSync(pidFile, "utf8"));
        yield* realWait(() => !alive(pid));
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("waits for an agent that answers late", { timeout: 30_000 }, async () => {
    const dir = folder();
    const readyFile = join(dir, "ready");
    const goFile = join(dir, "go");
    const program = fakeProgram(
      dir,
      "late",
      `import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) return;
  if (message.method === "initialize") {
    writeFileSync(${JSON.stringify(readyFile)}, "ready");
    while (!existsSync(${JSON.stringify(goFile)})) await new Promise((done) => setTimeout(done, 10));
    say({ id: message.id, result: {} });
  } else if (message.method === "session/new") {
    say({ id: message.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", options: [{ value: "late", name: "Late" }] }] } });
  } else if (message.method === "session/set_config_option" || message.method === "session/delete") {
    say({ id: message.id, result: {} });
  }
});
`,
    );
    const adapter = adapterOf("claude");
    const catalog = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          probeServer(adapter, { server: { program, args: [] }, cwd: dir, env: [] }),
        );
        yield* realWait(() => existsSync(readyFile));
        yield* TestClock.adjust("30 seconds");
        writeFileSync(goFile, "go");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(catalog.models.map((model) => model.id)).toEqual(["late"]);
  });

  it("answers on the second probe after failing the first run", { timeout: 30_000 }, async () => {
    const dir = folder();
    const runsFile = join(dir, "runs");
    const program = fakeProgram(
      dir,
      "flaky",
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const runs = existsSync(${JSON.stringify(runsFile)})
  ? readFileSync(${JSON.stringify(runsFile)}, "utf8").split("\\n").filter(Boolean).length
  : 0;
appendFileSync(${JSON.stringify(runsFile)}, "run\\n");
if (runs === 0) {
  process.stderr.write("first run failed\\n");
  process.exit(1);
}
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) return;
  if (message.method === "initialize") say({ id: message.id, result: {} });
  else if (message.method === "session/new") {
    say({ id: message.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", options: [{ value: "recovered", name: "Recovered" }] }] } });
  } else if (message.method === "session/set_config_option" || message.method === "session/delete") {
    say({ id: message.id, result: {} });
  }
});
`,
    );
    const adapter = adapterOf("claude");
    const first = await run(
      Effect.flip(probeServer(adapter, { server: { program, args: [] }, cwd: dir, env: [] })),
    );
    expect(first.message).toContain("first run failed");
    const second = await run(probeServer(adapter, { server: { program, args: [] }, cwd: dir, env: [] }));
    expect(second.models.map((model) => model.id)).toEqual(["recovered"]);
  });
});
