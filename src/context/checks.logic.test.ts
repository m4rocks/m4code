import { expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { latestChecks } from "./checks.logic";

const run = (command: string, status = "Done", exit_code: number | null = 0): Entry =>
  ({ Tool: { id: "", title: "", kind: "execute", status, content: [], locations: [], subagent: null, details: { command, exit_code, terminal_running: false } } }) as unknown as Entry;

it("keeps each check's last outcome, latest first", () => {
  const entries = [
    run("vp test run src/composer", "Failed", 1),
    run("cd app && FOO=1 pnpm run typecheck"),
    run("git commit -m 'Fix the test'"),
    run("cat build.log"),
    run("ls"),
    run("vp test run src/composer"),
    run("cargo clippy", "Done", 101),
    run("pnpm lint", "Ended", null),
    run("cargo build", "Running", null),
  ];
  expect(latestChecks(entries, 5)).toEqual([
    { command: "cargo build", state: "running" },
    { command: "cargo clippy", state: "failed" },
    { command: "vp test run src/composer", state: "passed" },
    { command: "FOO=1 pnpm run typecheck", state: "passed" },
  ]);
  expect(latestChecks(entries, 2)).toHaveLength(2);
  expect(latestChecks([], 4)).toEqual([]);
});
