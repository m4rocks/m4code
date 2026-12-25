import { expect, test } from "vite-plus/test";

import { newCall } from "../harness/thread/entry.ts";
import { mentions, target } from "./activity.ts";

test("follows explicit target and not comment or search result", () => {
  const command = (cmd: string, output: string) =>
    target({
      ...newCall("t"),
      details: {
        command: cmd,
        output,
        stdout: null,
        stderr: null,
        elapsed_ms: null,
        exit_code: null,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    });
  for (const cmd of [
    "gh pr view --json title 12 -R org/repo",
    "gh -R org/repo pr comment 12 --body 'see #13 or use -R other/repo'",
    "gh pr diff https://github.com/org/repo/pull/12/files",
    "gh api repos/org/repo/pulls/12",
  ])
    expect(command(cmd, "")).toEqual({ repo: "org/repo", pull: true, number: 12 });
  const url = "https://github.com/org/repo/issues/42";
  for (const cmd of [
    "gh issue list",
    "gh search issues test",
    "gh api repos/org/repo/issues/42/comments",
    "echo gh issue view 42",
    "gh issue view 42 || true",
    "gh issue view 42; echo ok",
    "gh issue view 0",
    "gh issue view 42 -R bad/owner/repo",
    "gh issue create --web",
  ])
    expect(command(cmd, cmd.endsWith("--web") ? "" : url)).toBe(null);
  expect(command("gh issue create --title bug", url)).toEqual({ repo: "org/repo", pull: false, number: 42 });
  expect(command("gh pr view --json number", '{"number":37}')).toEqual({ pull: true, number: 37 });
});

test("only direct github calls supply targets", () => {
  const call = newCall("t");
  call.title = "mcp__github__pull_request_read";
  call.details = {
    command: null,
    stdout: null,
    stderr: null,
    output: null,
    elapsed_ms: null,
    exit_code: null,
    terminal_running: false,
    end_line: null,
    server: "github",
    request: '{"owner":"o","repo":"r","pullNumber":7}',
    response: null,
  };
  expect(target(call)).toEqual({ repo: "o/r", pull: true, number: 7 });
  call.details.response = '{"isError":true}';
  expect(target(call)).toBe(null);
  call.details.response = null;
  call.title = "search_pull_requests";
  expect(target(call)).toBe(null);
  call.kind = "fetch";
  call.details.server = null;
  call.details.request = '{"url":"https://github.com/o/r/issues/3#issuecomment-99"}';
  expect(target(call)).toEqual({ repo: "o/r", pull: false, number: 3 });
});

test("reads a command line as a shell would, and only numbers GitHub sent as numbers", () => {
  const command = (cmd: string, output = "") =>
    target({
      ...newCall("t"),
      details: {
        command: cmd,
        output,
        stdout: null,
        stderr: null,
        elapsed_ms: null,
        exit_code: null,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    });
  // A comment ends the command; inside double quotes a backslash before a letter stays.
  expect(command("gh pr view --json number # for the report", '{"number":4}')).toEqual({ pull: true, number: 4 });
  expect(command('gh pr comment 5 -R "or\\g/repo"')).toBe(null);
  expect(command("gh pr comment 5 -R or\\g/repo")).toEqual({ repo: "org/repo", pull: true, number: 5 });
  expect(command('gh pr view 6 --body "unfinished')).toBe(null);
  expect(command("gh pr view --json number", '{"number":"37"}')).toBe(null);
});

test("messages name items only by link or with PR, pull request or issue before the number", () => {
  expect(mentions("PR #1, pull request #2; Issue #3! build #4 and #5 and request #6")).toEqual([
    { pull: true, number: 1 },
    { pull: true, number: 2 },
    { pull: false, number: 3 },
  ]);
  expect(mentions("[see this](https://github.com/o/r/issues/9) and `https://github.com/o/r/pull/10`.")).toEqual([
    { repo: "o/r", pull: false, number: 9 },
    { repo: "o/r", pull: true, number: 10 },
  ]);
  expect(mentions("https://github.com/o/r/pull/0 https://github.com/o/r/wiki/1 http://github.com/o/r/pull/2")).toEqual([]);
});
