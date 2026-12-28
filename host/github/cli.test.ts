import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { refused, repo, run, sh, tempDir, write, commitAll } from "../git/test-repo.ts";
import { apply } from "./change.ts";
import * as cli from "./cli.ts";
import { testProgram } from "../platform/test-program.ts";
import { openPr } from "./create.ts";

/** A `gh` that answers from a table and logs what it was asked and fed. */
function fakeGh(answers: Record<string, { out?: string; err?: string; code?: number }>) {
  const folder = tempDir();
  const script = join(folder, "gh.cjs");
  write(folder, {
    "gh.cjs": `const fs = require("fs");
const args = process.argv.slice(2);
const input = args.includes("--input") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(${JSON.stringify(join(folder, "log"))}, JSON.stringify([args, input]) + "\\n");
const answers = ${JSON.stringify(answers)};
const found = Object.entries(answers).find(([start]) => args.join(" ").startsWith(start));
const answer = found ? found[1] : { err: "unexpected " + args.join(" "), code: 1 };
process.stdout.write(answer.out ?? "");
process.stderr.write(answer.err ?? "");
process.exitCode = answer.code ?? 0;
`,
    "gh.cmd": `@"${process.execPath}" "${script}" %*\r\n`,
    "gh": `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  });
  const exe = join(folder, process.platform === "win32" ? "gh.cmd" : "gh");
  chmodSync(exe, 0o755);
  const log = (): [string[], string][] =>
    existsSync(join(folder, "log")) ? readFileSync(join(folder, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as [string[], string]) : [];
  return { at: cli.gh(exe, folder), log };
}

/** Each test has its own host, so none reads another's cached login. */
let hosts = 0;
const on = (at: cli.Gh, fetcher?: typeof fetch): cli.Gh => ({ ...at, host: `h${hosts++}.example`, ...(fetcher ? { fetch: fetcher } : {}) });

describe("gh", () => {
  it("joins GraphQL errors and classifies failures", () => {
    expect(cli.graphqlErrors('{"data":null,"errors":[{"message":"a"},{"message":"b"}]}')).toBe("a; b");
    expect(cli.graphqlErrors("nope")).toBeNull();
    expect(cli.classify("To get started with GitHub CLI, please run:  gh auth login")).toBe("signedOut");
    expect(cli.classify("none of the git remotes configured for this repository point to a known GitHub host")).toBe("notGithub");
    expect(cli.classify("boom")).toBe("other");
  });

  it("asks which repository a folder is", async () => {
    const { at } = fakeGh({ "repo view": { out: '{"nameWithOwner":"o/r","url":"https://ghe.example/o/r"}' } });
    expect(await run(cli.repository(at))).toEqual({ owner: "o", name: "r", url: "https://ghe.example/o/r", host: "ghe.example" });
    const none = fakeGh({ "repo view": { err: "no git remotes found\n", code: 1 } });
    expect(await refused(cli.repository(none.at))).toMatchObject({ kind: "notGithub", message: "no git remotes found" });
    expect(await refused(cli.repository(cli.gh(join(tempDir(), "absent.exe"), ".")))).toMatchObject({ kind: "noCli" });
  });

  it("says how a gh that fails without a word ended", async () => {
    const { at } = fakeGh({ "repo view": { code: 1 } });
    expect(await refused(cli.repository(at))).toMatchObject({ kind: "other", message: "gh said nothing and ended with 1" });
  });

  it("gives up on a read that never answers, and lets a write take its time", async () => {
    const folder = tempDir();
    // Answers nothing for the reads, and the checkout only after longer than a read is given.
    const exe = testProgram(folder, "gh", `setTimeout(() => {}, process.argv[2] === "pr" ? 1500 : 30000);`);
    const at = { ...cli.gh(exe, folder), patienceMs: 500 };
    expect(await refused(cli.repository(at))).toMatchObject({ kind: "other", message: "GitHub CLI (gh) did not answer in time. Try again." });
    await run(cli.checkout(at, 1));
  });

  it("goes through `gh api` without a login, with the body on its input", async () => {
    const { at, log } = fakeGh({ "auth token": { code: 1 }, "api --hostname": { out: '{"data":{"a":1}}' } });
    const bound = on(at);
    expect(await run(cli.graphql(bound, "query", { v: 'a "b"\n%PATH%' }))).toEqual({ a: 1 });
    await run(cli.graphql(bound, "query", {}));
    const asked = log();
    // The missing login is asked for once.
    expect(asked.map(([args]) => args[0])).toEqual(["auth", "api", "api"]);
    expect(asked[1]![0]).toEqual(["api", "--hostname", bound.host, "graphql", "--input", "-"]);
    expect(JSON.parse(asked[1]![1])).toEqual({ query: "query", variables: { v: 'a "b"\n%PATH%' } });
  });

  it("reaches the API itself with a login, and falls back to `gh` only for reads", async () => {
    const { at, log } = fakeGh({ "auth token": { out: "tok\n" }, "api": { out: '{"from":"gh"}' } });
    const seen: [string, string, string | null][] = [];
    let status = 200;
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push([init.method!, url, (init.headers as Record<string, string>)["Authorization"] ?? null]);
      return new Response(status === 200 ? '{"from":"api"}' : '{"message":"Not Found"}', { status });
    }) as typeof fetch;
    const bound = on(at, fetcher);
    expect(await run(cli.rest(bound, "GET", "/repos/o/r"))).toEqual({ from: "api" });
    expect(seen[0]).toEqual(["GET", `https://${bound.host}/api/v3/repos/o/r`, "Bearer tok"]);
    status = 404;
    expect(await refused(cli.rest(bound, "GET", "x"))).toMatchObject({ kind: "other", message: "Not Found" });
    status = 401;
    expect(await run(cli.rest(bound, "GET", "x"))).toEqual({ from: "gh" });
    const before = log().filter(([args]) => args[0] === "api").length;
    expect(await refused(cli.rest(bound, "POST", "x", {}))).toMatchObject({
      kind: "signedOut",
      message: "GitHub rejected the saved sign-in; nothing was changed.",
    });
    // A write is never sent twice.
    expect(log().filter(([args]) => args[0] === "api")).toHaveLength(before);
    // And a write asks for the login again.
    status = 200;
    await run(cli.rest(bound, "GET", "x"));
    const tokens = log().filter(([args]) => args[0] === "auth").length;
    await run(cli.rest(bound, "DELETE", "x"));
    expect(log().filter(([args]) => args[0] === "auth")).toHaveLength(tokens + 1);
  });

  it("does not retry a write whose request failed", async () => {
    const { at, log } = fakeGh({ "auth token": { out: "tok" }, "api": { out: "{}" } });
    const bound = on(at, (() => Promise.reject(new Error("offline"))) as typeof fetch);
    expect((await refused(cli.rest(bound, "PATCH", "x", {}))).message).toBe("request to GitHub failed: offline");
    expect(log().map(([args]) => args[0])).toEqual(["auth"]);
    expect(await run(cli.rest(bound, "GET", "x"))).toEqual({});
  });

  it("stops paging pull request files at a short page", async () => {
    const page = JSON.stringify(Array.from({ length: 100 }, () => ({})));
    const { at, log } = fakeGh({ "auth token": { code: 1 }, "api": { out: page } });
    const bound = on(at);
    expect(await run(cli.pullFiles(bound, cli.onGithub("o/r")!, 1, 3))).toHaveLength(300);
    expect(log().filter(([args]) => args[0] === "api")).toHaveLength(3);
  });

  it("checks that GitHub did what was asked", async () => {
    const { at } = fakeGh({ "auth token": { code: 1 }, "api": { out: '{"merged":false,"message":"Not mergeable"}' } });
    const bound = on(at);
    const merge = apply(bound, cli.onGithub("o/r")!, 1, { type: "merge", method: "merge", head: "a" });
    expect((await refused(merge)).message).toBe("Not mergeable");
  });

  it("opens a pull request, pushing the branch first", async () => {
    const origin = tempDir();
    await sh(origin, "init", "-q", "--bare", "-b", "main");
    const root = await repo();
    await commitAll(root, "one");
    await sh(root, "remote", "add", "origin", origin);
    await sh(root, "switch", "-qc", "topic");
    const answers = {
      "repo view": { out: '{"nameWithOwner":"o/r","url":"https://github.com/o/r"}' },
      "auth token": { code: 1 },
      "api -X GET repos/o/r": { out: '{"default_branch":"main"}' },
      "api graphql": { out: '{"data":{"repository":{"id":"R"},"createPullRequest":{"pullRequest":{"number":5}}}}' },
    };
    const { at, log } = fakeGh(answers);
    expect(await run(openPr({ ...at, cwd: root }, "T", "B", true))).toBe("https://github.com/o/r/pull/5");
    expect(await sh(origin, "for-each-ref", "--format=%(refname:short)")).toBe("topic\n");
    const sent = JSON.parse(log().at(-1)![1]) as { variables: unknown };
    expect(sent.variables).toEqual({ repo: "R", base: "main", head: "topic", title: "T", body: "B", draft: true });
  });
});
