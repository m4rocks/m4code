import { beforeEach, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolDetails } from "@/protocol/ToolDetails";

import { newCall } from "../harness/thread/entry.ts";
import { isHiddenPrompt } from "../harness/thread/prompt.ts";
import { detailsOf, withDetails } from "../harness/thread/tool.ts";
import { LoopMonitor, loopNudgePrompt, VERIFY_NUDGE_PROMPT } from "./loop-monitor.ts";

const call = (id: string, rest: Partial<ToolCall>, details: Partial<ToolDetails> = {}): ToolCall => {
  const made: ToolCall = { ...newCall(id), status: "Done", ...rest };
  return withDetails(made, { ...detailsOf(made), ...details });
};
const run = (id: string, command: string, exit: number | null) =>
  call(id, { title: `Bash ${command}`, kind: "execute", status: exit === null || exit === 0 ? "Done" : "Failed" }, { command, exit_code: exit });
const edit = (id: string, file: string) => call(id, { title: `Edit ${file}`, kind: "edit", locations: [[file, 10]] });
const read = (id: string, from: number, to: number) => call(id, { title: "Read a.rs", kind: "read", locations: [["a.rs", from]] }, { end_line: to });

let monitor = new LoopMonitor();
beforeEach(() => {
  monitor = new LoopMonitor();
});
const observe = (...calls: ToolCall[]) => calls.map((one) => monitor.observe(one)).at(-1);
const three = { nudge: { failures: 3 } };

it("leaves several edits to one file and reads in steps alone", () => {
  for (const one of [edit("1", "a"), edit("2", "a"), edit("3", "a"), edit("4", "a"), read("5", 1, 100), read("6", 101, 200), read("7", 201, 300)]) {
    expect(monitor.observe(one)).toBeNull();
  }
});

it("nudges at the third failure in a row, with reads in between, then holds off", () => {
  expect(observe(run("1", "test a", 101), read("2", 1, 50), run("3", "test b", 101), read("4", 51, 100))).toBeNull();
  expect(observe(run("5", "test c", 101))).toEqual(three);
  monitor.noteNudged();
  expect(observe(run("6", "test d", 101), run("7", "test e", 101), run("8", "test f", 101), run("9", "test g", 101))).toBeNull();
});

it("nudges at most twice in a turn", () => {
  let id = 0;
  const fail = (count: number) => Array.from({ length: count }, () => observe(run(String(id++), `test ${id}`, 101))).at(-1);
  expect(fail(3)).toEqual(three);
  monitor.noteNudged();
  expect(fail(6)).toEqual({ nudge: { failures: 6 } });
  monitor.noteNudged();
  expect(fail(12)).toBeNull();
  monitor.resetTurn();
  expect(fail(3)).toEqual(three);
});

it("starts the count over after a passing command or an edit", () => {
  expect(observe(run("1", "a", 101), run("2", "b", 101), edit("3", "x"), run("4", "c", 101), run("5", "d", 0), run("6", "e", 101), run("7", "f", 101))).toBeNull();
  expect(observe(run("8", "g", 101))).toEqual(three);
});

it("counts a failure that shows up late once", () => {
  expect(observe(run("1", "a", null), run("1", "a", 101), run("1", "a", 101), run("2", "b", 101))).toBeNull();
  expect(observe(run("3", "c", 101))).toEqual(three);
});

it("takes exit code 1 of a query for an answer", () => {
  expect(observe(run("1", "grep other log", 1), run("2", "/usr/bin/diff a b", 1), run("3", "[ -f a ]", 1), run("4", "grep x log", 2), run("5", "grep x log", 2))).toBeNull();
  expect(observe(run("6", "grep x log", 2))).toEqual(three);
});

it("sees a loop only when something in it fails", () => {
  const cycle = (prefix: string, exit: number) => [0, 1, 2].flatMap((at) => [edit(`${prefix}e${at}`, "x"), run(`${prefix}x${at}`, "cargo check", exit)]);
  expect(observe(...cycle("ok", 0))).toBeNull();
  monitor.resetTurn();
  expect(observe(...cycle("bad", 101).slice(0, -1))).toBeNull();
  expect(observe(cycle("bad", 101).at(-1) as ToolCall)).toEqual({ nudge: "loop" });
});

it("resets once the agent delegates by itself", () => {
  observe(run("1", "a", 101), run("2", "b", 101));
  expect(observe(call("3", { title: "m4code: delegate" }))).toBe("delegated");
  expect(observe(run("4", "c", 101))).toBeNull();
});

it("ignores calls that have not settled", () => {
  expect(observe(...["1", "2", "3"].map((id) => ({ ...run(id, "a", 101), status: "Running" as const })))).toBeNull();
});

it("only ever tells the agent, never the user", () => {
  for (const reason of [{ failures: 3 }, { editFailures: 2, file: "src/a.ts" }, "loop"] as const) {
    expect(isHiddenPrompt(loopNudgePrompt(reason))).toBe(true);
    expect(isHiddenPrompt(loopNudgePrompt(reason, true))).toBe(true);
  }
  expect(loopNudgePrompt({ failures: 3 })).toContain("delegate");
  expect(loopNudgePrompt({ editFailures: 2, file: "src/a.ts" })).toContain("Re-read");
  expect(isHiddenPrompt(VERIFY_NUDGE_PROMPT)).toBe(true);
});

it("nudges on failed edits only in Close tier, clearing on read or successful edit", () => {
  const failedEdit = (id: string, file: string) =>
    call(id, { title: `Edit ${file}`, kind: "edit", status: "Failed", locations: [[file, 10]] });
  const readFile = (id: string, file: string) =>
    call(id, { title: `Read ${file}`, kind: "read", locations: [[file, 1]] });

  // Standard tier ignores failed edits
  expect(monitor.observe(failedEdit("1", "a.ts"))).toBeNull();
  expect(monitor.observe(failedEdit("2", "a.ts"))).toBeNull();
  expect(monitor.observe(failedEdit("3", "a.ts"))).toBeNull();

  // Close tier nudges on 2 failed edits to the same file without a read in between
  monitor.resetTask();
  expect(monitor.observe(failedEdit("1", "a.ts"), { close: true })).toBeNull();
  expect(monitor.observe(failedEdit("2", "a.ts"), { close: true })).toEqual({
    nudge: { editFailures: 2, file: "a.ts" },
  });

  // Reading the file clears the same-file count, but 3 total consecutive failed edits still nudges
  monitor.resetTask();
  expect(monitor.observe(failedEdit("1", "a.ts"), { close: true })).toBeNull();
  expect(monitor.observe(readFile("2", "a.ts"), { close: true })).toBeNull();
  expect(monitor.observe(failedEdit("3", "a.ts"), { close: true })).toBeNull();
  expect(monitor.observe(readFile("4", "a.ts"), { close: true })).toBeNull();
  expect(monitor.observe(failedEdit("5", "b.ts"), { close: true })).toEqual({
    nudge: { editFailures: 3, file: "b.ts" },
  });
});

it("tracks unverified code edits, skips docs-only edits, and requires a passing check after the last edit", () => {
  // Docs-only edit does not ask for verification
  monitor.observe(edit("1", "README.md"), { close: true });
  monitor.observe(edit("2", "PRIVACY.md"), { close: true });
  expect(monitor.needsVerification()).toBe(false);

  // An early passing check before code edits does not satisfy later edits
  monitor.observe(run("3", "bun test", 0), { close: true });
  monitor.observe(edit("4", "src/app.ts"), { close: true });
  expect(monitor.needsVerification()).toBe(true);

  // A failing check does not clear needsVerification
  monitor.observe(run("5", "bun test", 1), { close: true });
  expect(monitor.needsVerification()).toBe(true);

  // A passing raw shell check after the edit clears it
  monitor.observe(run("6", "bun test", 0), { close: true });
  expect(monitor.needsVerification()).toBe(false);

  // Another edit re-arms it, and noteVerifyNudged caps it at once per task
  monitor.observe(edit("7", "src/app.ts"), { close: true });
  expect(monitor.needsVerification()).toBe(true);
  monitor.noteVerifyNudged();
  expect(monitor.needsVerification()).toBe(false);

  // resetTurn keeps per-task caps; resetTask clears them
  monitor.noteRestarted();
  expect(monitor.canRestart()).toBe(false);
  monitor.resetTurn();
  expect(monitor.canRestart()).toBe(false);
  expect(monitor.needsVerification()).toBe(false);
  monitor.resetTask();
  expect(monitor.canRestart()).toBe(true);
});
