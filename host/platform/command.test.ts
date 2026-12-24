import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { childEnv, killTree, run, start } from "./command.ts";

const folder = mkdtempSync(join(tmpdir(), "m4code command "));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const node = process.execPath;
const echo = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("run", () => {
  it("answers with the exit code and both outputs", async () => {
    const result = await Effect.runPromise(run(node, ["-e", "console.log('out'); console.error('err'); process.exit(3)"]));
    expect([result.code, result.stdout.toString().trim(), result.stderr.trim()]).toEqual([3, "out", "err"]);
  });

  it("writes the input and closes it", async () => {
    const result = await Effect.runPromise(run(node, ["-e", "process.stdin.pipe(process.stdout)"], { input: "héllo" }));
    expect(result.stdout.toString()).toBe("héllo");
  });

  it("says why a program did not start", async () => {
    const error = await Effect.runPromise(Effect.flip(run(join(folder, "missing"), [])));
    expect(error.message).toContain("ENOENT");
  });

  it("ends the program and what it started when interrupted", async () => {
    const pids = join(folder, "pids");
    const script = `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid); setInterval(() => {}, 1000);`;
    const fiber = Effect.runFork(run(node, ["-e", script]));
    const { readFileSync, existsSync } = await import("node:fs");
    await expect.poll(() => existsSync(pids) && readFileSync(pids, "utf8").includes(" "), { timeout: 10_000 }).toBe(true);
    const started = readFileSync(pids, "utf8").split(" ").map(Number);
    expect(started.map(alive)).toEqual([true, true]);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await expect.poll(() => started.map(alive), { timeout: 10_000 }).toEqual([false, false]);
  });

  it("ends a background program a command left behind after the command itself exited", async () => {
    const pids = join(folder, "left-behind-pids");
    // The background program detaches itself so it does not share the command's console or group; it must still
    // belong to the command's job, so ending the command (even after it exited) ends it too.
    const script = `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
      require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid); setTimeout(() => process.exit(0), 100);`;
    const result = await Effect.runPromise(run(node, ["-e", script]));
    expect(result.code).toBe(0);
    const { readFileSync, existsSync } = await import("node:fs");
    await expect.poll(() => existsSync(pids), { timeout: 10_000 }).toBe(true);
    const started = readFileSync(pids, "utf8").split(" ").map(Number);
    await expect.poll(() => started.map(alive), { timeout: 10_000 }).toEqual([false, false]);
  });

  it("ends only what belongs to the command when it has already exited", async () => {
    const pids = join(folder, "scoped-pids");
    const script = `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });
      require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid); setTimeout(() => process.exit(0), 100);`;
    const child = start(node, ["-e", script], { stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
    const unrelated = spawn(node, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    try {
      await expect.poll(() => child.exitCode, { timeout: 10_000 }).not.toBeNull();
      const { readFileSync, existsSync } = await import("node:fs");
      await expect.poll(() => existsSync(pids), { timeout: 10_000 }).toBe(true);
      const started = readFileSync(pids, "utf8").split(" ").map(Number);
      expect(alive(unrelated.pid!)).toBe(true);
      await killTree(child);
      await expect.poll(() => started.map(alive), { timeout: 10_000 }).toEqual([false, false]);
      expect(alive(unrelated.pid!)).toBe(true);
    } finally {
      if (alive(unrelated.pid!)) unrelated.kill("SIGKILL");
    }
  });
});

describe.runIf(process.platform === "win32")("a batch file", () => {
  const args = ["plain", "two words", 'a "quoted" one', "%PATH%", "100% & echo no", "a^b|c>d", "back\\slash\\", 'end\\"', "", "!x!", "ünï"];

  it("gets every argument as it was given", async () => {
    const batch = join(folder, "show args.cmd");
    writeFileSync(join(folder, "show.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    writeFileSync(batch, `@"${node}" "%~dp0show.js" %*\r\n`);
    const result = await Effect.runPromise(run(batch, args));
    expect(JSON.parse(result.stdout.toString())).toEqual(args);
  });

  it("passes plain words unquoted, keeps sensible arguments quoted, and reports a failed exit", async () => {
    const batch = join(folder, "words.cmd");
    writeFileSync(batch, `@echo off\r\necho %*>>"%~dp0words.log"\r\nif "%1"=="auth" if "%2"=="fail" exit /b 3\r\nexit /b 0\r\n`);
    const log = join(folder, "words.log");
    writeFileSync(log, "");
    expect((await Effect.runPromise(run(batch, ["auth", "logout", "two words", "a&b", "100%"]))).code).toBe(0);
    expect(readFileSync(log, "utf8").trim()).toBe('auth logout "two words" "a&b" "100%"');
    expect((await Effect.runPromise(run(batch, ["auth", "fail"]))).code).toBe(3);
  });

  it("refuses an argument with a line break, which would start a second command", async () => {
    const error = await Effect.runPromise(Effect.flip(run(join(folder, "show args.cmd"), ["a\r\ncalc"])));
    expect(error.message).toContain("line break");
  });
});

it("passes the same arguments to an ordinary program", async () => {
  const args = ["two words", 'a "quoted" one', "%PATH%"];
  const result = await Effect.runPromise(run(node, ["-e", echo, ...args]));
  expect(JSON.parse(result.stdout.toString())).toEqual(args);
});

it("never hands down the variable that turns Electron into Node", () => {
  process.env["ELECTRON_RUN_AS_NODE"] = "1";
  try {
    expect(childEnv()["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(childEnv({ ELECTRON_RUN_AS_NODE: "1" })["ELECTRON_RUN_AS_NODE"]).toBe("1");
    expect("REMOVED" in childEnv({ REMOVED: undefined })).toBe(false);
  } finally {
    delete process.env["ELECTRON_RUN_AS_NODE"];
  }
});
