import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { adapterOf } from "./registry.ts";
import { agentEnv, find, locate, subagentServer } from "./subagents.ts";
import { fakeProgram, scratch, throwawayHome, WINDOWS } from "./test-kit.ts";

const folder = scratch("subagents");
let home = "";
throwawayHome(() => (home = folder("home")));
const run = Effect.runPromise;
const provider = adapterOf("antigravity").provider!;

describe("an agent's program", () => {
  it("is found on the PATH, else where its Windows installer puts it", { timeout: 60_000 }, async () => {
    const before = process.env["PATH"];
    try {
      const bin = folder("bin");
      process.env["PATH"] = bin;
      expect(await run(find("m4code-none"))).toBeNull();
      if (WINDOWS) {
        const installed = join(home, "localappdata", "agy", "bin", "agy.exe");
        mkdirSync(dirname(installed), { recursive: true });
        writeFileSync(installed, "");
        process.env["PATH"] = folder("empty");
        const found = await run(locate({ ...provider, program: "m4code-agy" }));
        expect(found).toBe(installed);
      }
      process.env["PATH"] = bin;
      const agy = fakeProgram(bin, "m4code-agy", "");
      expect((await run(locate({ ...provider, program: "m4code-agy" })))?.toLowerCase()).toBe(agy.toLowerCase());
      expect((await run(subagentServer({ ...provider, program: "m4code-agy" }))).args).toEqual(["acp"]);
      await expect(run(subagentServer({ ...provider, program: "m4code-missing", windowsFallback: null }))).rejects.toThrow(
        "agy was not found. Antigravity subagents need the Antigravity CLI installed.",
      );
    } finally {
      process.env["PATH"] = before;
    }
  });

  it("starts with what it is given, and never as Electron's Node by accident", async () => {
    process.env["ELECTRON_RUN_AS_NODE"] = "1";
    const env = await run(agentEnv([["A", "1"], ["A", "2"]]));
    expect([env["A"], env["ELECTRON_RUN_AS_NODE"]]).toEqual(["2", undefined]);
  });
});
