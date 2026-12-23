import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { Client } from "../server/client.ts";
import { tempDir } from "../git/test-repo.ts";
import { gh } from "../github/cli.ts";
import { githubMethods, searchText, decodeChange } from "./github-methods.ts";
import { refuse } from "../base/errors.ts";

const client: Client = {
  connection: "a",
  identity: { device: null, scopes: ["read", "write"] },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => false,
};
/** A `gh` that only ever hands out a token; the API itself is the injected `fetch`. */
function fakeGh(cwd: string): string {
  const script = join(cwd, "gh.cjs");
  writeFileSync(script, "process.stdout.write('fake-token');");
  const exe = join(cwd, process.platform === "win32" ? "gh.cmd" : "gh");
  writeFileSync(
    exe,
    process.platform === "win32"
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(exe, 0o755);
  return exe;
}

test("the filters become one scoped search", () => {
  expect(
    searchText({
      state: "open",
      search: "  crash in editor ",
      author: " ana ",
      label: "needs review",
      assignee: null,
      milestone: "1.0",
    }),
  ).toBe('is:open author:ana label:"needs review" milestone:1.0 crash in editor');
});

test("issue creation and item listing use an injected transport without real accounts", async () => {
  const cwd = tempDir();
  const exe = fakeGh(cwd);
  const seen: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("expected JSON body");
    const body: unknown = JSON.parse(init.body);
    seen.push(body);
    if (typeof body === "object" && body !== null && "query" in body)
      return new Response(
        JSON.stringify({
          data: {
            open: { issueCount: 2 },
            closed: { issueCount: 5 },
            search: { issueCount: 2, pageInfo: { hasNextPage: true, endCursor: "cursor-2" }, nodes: [] },
          },
        }),
      );
    return new Response('{"number":42}');
  };
  const area = githubMethods(
    { folders: { allows: () => true } },
    { gh: () => Effect.succeed({ ...gh(exe, cwd, "fake.example"), fetch: fetcher }) },
  );
  expect(await Effect.runPromise(area(client, "github.createIssue", { cwd, repo: "o/r", title: " Bug ", body: "details" }))).toBe(
    42,
  );
  expect(seen[0]).toEqual({ title: "Bug", body: "details" });
  expect(
    await Effect.runPromise(
      area(client, "github.items", { cwd, repo: "o/r", kind: "pulls", state: "open", label: "needs review" }),
    ),
  ).toMatchObject({ total: 2, open: 2, closed: 5, next: "cursor-2" });
  expect(seen[1]).toHaveProperty("variables.q", 'repo:o/r is:pr is:open label:"needs review" sort:created-desc');
});

test("kind state and blank changes are refused before contacting github", async () => {
  const cwd = tempDir();
  const area = githubMethods(
    { folders: { allows: () => true } },
    {
      gh: () => {
        throw new Error("must not run gh");
      },
    },
  );
  for (const [method, params, message] of [
    ["github.items", { cwd, kind: "bad", state: "open" }, "Kind must be issues or pulls, not bad."],
    ["github.items", { cwd, kind: "pulls", state: "bad" }, "State must be open, closed or merged, not bad."],
    ["github.change", { cwd, number: 1, change: { type: "comment", body: " " } }, "A comment needs some text."],
    [
      "github.change",
      { cwd, number: 1, change: { type: "review", verdict: "requestChanges", body: "", head: "abc" } },
      "Say what should change first.",
    ],
    ["github.createIssue", { cwd, title: "", body: "" }, "An issue needs a title."],
  ] as const)
    expect(await Effect.runPromise(area(client, method, params).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "bad_request", message },
    });
  expect(decodeChange({ type: "autoMerge", id: "P_1", method: null })).toEqual({ type: "autoMerge", id: "P_1", method: null });
  expect(() => decodeChange({ type: "merge", method: "unsafe", head: "abc" })).toThrow();
});
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("each refusal carries the code that tells a client which screen to draw", async () => {
  const cwd = tempDir();
  const answers = (status: number, body: unknown) => {
    const fetcher: typeof fetch = async () => new Response(JSON.stringify(body), { status });
    return githubMethods(
      { folders: { allows: (path) => path === cwd } },
      { gh: () => Effect.succeed({ ...gh(fakeGh(cwd), cwd), fetch: fetcher }) },
    );
  };
  const refusal = (area: ReturnType<typeof githubMethods>, method: string, params: unknown) =>
    Effect.runPromise(area(client, method, params).pipe(Effect.flip));

  const empty = answers(200, { data: { repository: null } });
  expect(await refusal(empty, "github.repo", { cwd, repo: "o/r" })).toMatchObject({
    code: "not_found",
    message: "GitHub has no repository o/r.",
  });
  expect(await refusal(empty, "github.detail", { cwd, repo: "o/r", number: 3 })).toMatchObject({
    code: "not_found",
    message: "GitHub has no issue or pull request #3.",
  });
  for (const repo of ["o", "o/", "/r", "o/r/x", "o_o/r", "o/r?x"])
    expect(await refusal(empty, "github.choices", { cwd, repo })).toMatchObject({
      code: "bad_request",
      message: "Invalid GitHub repository.",
    });
  expect(await refusal(empty, "github.fork", { cwd })).toMatchObject({ code: "unsupported" });
  expect(await refusal(empty, "github.choices", { cwd: tempDir(), repo: "o/r" })).toMatchObject({ code: "forbidden" });
  expect(await refusal(answers(200, {}), "github.createIssue", { cwd, repo: "o/r", title: "Bug", body: "" })).toMatchObject({
    code: "failed",
    message: "GitHub did not say which issue it opened.",
  });
  const limited = answers(403, { message: "API rate limit exceeded" });
  expect(await refusal(limited, "github.choices", { cwd, repo: "o/r" })).toMatchObject({
    code: "failed",
    message: "API rate limit exceeded",
  });

  const missing = githubMethods({ folders: { allows: () => true } }, { gh: () => refuse("unsupported", "no gh") });
  expect(await refusal(missing, "github.repo", { cwd })).toMatchObject({ code: "unsupported" });
}, 60_000);
