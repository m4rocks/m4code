import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { GithubState } from "@/protocol/GithubState";

import { repo, sh, tempDir } from "../git/test-repo.ts";
import { newCall } from "../harness/thread/entry.ts";
import { start } from "../platform/command.ts";
import { testProgram } from "../platform/test-program.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { setClosed } from "../threads/end.ts";
import { CLEANUP, createAttachedGithub } from "./attached.ts";
import * as cli from "./cli.ts";

afterEach(closeTestHosts);
test("close needs open then closed and a fresh check after cleanup", async () => {
  const h = await testHost();
  const { id } = h.add();
  const g = createAttachedGithub(h.host, { sendCleanup: () => undefined, lookup: () => Effect.succeed(null) });
  for (const [pull, number] of [
    [true, 1],
    [false, 2],
  ] as const)
    h.host.live.attachGithub(id, { pull, number, state: "closed" });
  const answers = [
    { id, repo: null, pull: true, number: 1, title: "Fix", state: "merged" as const },
    { id, repo: null, pull: false, number: 2, title: "Bug", state: "closed" as const },
  ];
  g.applyAnswers(answers, []);
  expect(h.host.db.githubCleanup(id)).toBe(null);
  expect(h.host.db.advanceCleanup(id, null, "ready")).toBe(false);
  for (const a of answers) h.host.live.setGithubStatus(id, null, a.pull, a.number, a.title, "open");
  for (const a of answers) h.host.live.setGithubStatus(id, null, a.pull, a.number, a.title, a.state);
  expect(h.host.db.advanceCleanup(id, null, "ready")).toBe(true);
  g.applyAnswers(answers.slice(0, 1), [id]);
  g.applyAnswers(answers, []);
  expect(h.host.db.thread(id)?.closedAt).toBe(null);
  // Reopening an attached item clears its cleanup; closing it again needs a fresh check before the thread closes.
  h.host.live.setGithubStatus(id, null, false, 2, "Bug", "open");
  expect(h.host.db.githubCleanup(id)).toBe(null);
  h.host.live.setGithubStatus(id, null, false, 2, "Bug", "closed");
  expect(h.host.db.advanceCleanup(id, null, "ready")).toBe(true);
  g.applyAnswers(answers, [id]);
  expect(h.host.db.thread(id)?.closedAt).not.toBe(null);
  expect(setClosed(h.host, id, false)).toBeNull();
  expect(h.host.db.advanceCleanup(id, null, "pending")).toBe(false);
});

/** Runs the loop under a test clock, with a lookup the test scripts and can count. */
async function looping(
  h: TestHost,
  answer: (number: number) => readonly [string, GithubState] | null,
  scenario: (loop: {
    readonly asked: string[];
    readonly wake: Effect.Effect<void>;
    readonly after: (ms: number) => Effect.Effect<void>;
  }) => Effect.Effect<void>,
) {
  const asked: string[] = [];
  const attached = createAttachedGithub(h.host, {
    sendCleanup: () => undefined,
    lookup: (_cwd, _repo, number) => Effect.sync(() => (asked.push(`#${number}`), answer(number))),
  });
  const dir = join(h.host.data, "attach");
  mkdirSync(dir, { recursive: true });
  const real = (ms: number) => Effect.promise(() => new Promise<void>((done) => setTimeout(done, ms)));
  // A pass first empties the attach folder, so a consumed marker file shows that one has run.
  const settle = <R>(move: Effect.Effect<void, never, R>) =>
    Effect.gen(function* () {
      const marker = join(dir, "nobody.jsonl");
      writeFileSync(marker, "");
      yield* move;
      while (existsSync(marker)) yield* real(5);
      yield* real(20);
    });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* settle(attached.start);
        yield* scenario({
          asked,
          wake: settle(Effect.sync(attached.refresh)),
          after: (ms) =>
            Effect.gen(function* () {
              // All but the last step: each pickup tick has to finish before the next one can be due.
              for (let left = ms; left > 500; left -= 500) yield* settle(TestClock.adjust(500));
              yield* settle(TestClock.adjust(500));
            }),
        });
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
}

test("a wake asks only about sessions whose cleanup is ready or that are to be rechecked", async () => {
  const h = await testHost();
  const [first, second] = [h.add(), h.add()];
  h.host.live.attachGithub(first.id, { pull: false, number: 1 });
  h.host.live.attachGithub(second.id, { pull: false, number: 2 });
  await looping(
    h,
    (number) => [`item ${number}`, "open"],
    ({ asked, wake, after }) =>
      Effect.gen(function* () {
        expect(asked.sort()).toEqual(["#1", "#2"]);
        asked.length = 0;
        yield* wake;
        expect(asked).toEqual([]);

        h.host.presence.setViewing("laptop", first.id, true);
        h.host.presence.deferGithub(first.id);
        h.host.presence.setViewing("laptop", first.id, false);
        yield* wake;
        expect(asked).toEqual(["#1"]);
        asked.length = 0;

        h.host.live.setGithubStatus(second.id, null, false, 2, "item 2", "closed");
        expect(h.host.db.advanceCleanup(second.id, null, "ready")).toBe(true);
        // GitHub says it is open again, so nothing closes: only that the fresh check is made matters here.
        yield* wake;
        expect(asked).toEqual(["#2"]);
        asked.length = 0;

        // A new item without a title is due at once.
        h.host.live.attachGithub(first.id, { pull: false, number: 3 });
        yield* after(500);
        expect(asked.sort()).toEqual(["#1", "#2", "#3"]);
      }),
  );
});

test("answered items are asked again every two minutes, unanswered ones sooner and then less often", async () => {
  const h = await testHost();
  const { id } = h.add();
  h.host.live.attachGithub(id, { pull: false, number: 1 });
  let known = false;
  await looping(
    h,
    () => (known ? ["Bug", "open"] : null),
    ({ asked, after }) =>
      Effect.gen(function* () {
        expect(asked).toHaveLength(1);
        yield* after(29_500);
        expect(asked).toHaveLength(1);
        yield* after(500);
        expect(asked).toHaveLength(2);
        known = true;
        yield* after(60_000);
        expect(asked).toHaveLength(3);
        yield* after(119_500);
        expect(asked).toHaveLength(3);
        yield* after(500);
        expect(asked).toHaveLength(4);
      }),
  );
}, 60_000);

test("an item whose session folder is gone does not hurry everyone else's refresh", async () => {
  const h = await testHost();
  const here = h.add();
  const gone = h.add({ cwd: join(h.folder, "deleted") });
  h.host.live.attachGithub(here.id, { pull: false, number: 1, title: "Bug", state: "open" });
  h.host.live.attachGithub(gone.id, { pull: false, number: 2 });
  await looping(
    h,
    () => ["Bug", "open"],
    ({ asked, after }) =>
      Effect.gen(function* () {
        expect(asked).toEqual(["#1"]);
        yield* after(60_000);
        expect(asked).toEqual(["#1"]);
      }),
  );
}, 60_000);

test("a pass that breaks is logged and the next one still runs", async () => {
  const h = await testHost();
  const { id } = h.add();
  h.host.live.attachGithub(id, { pull: false, number: 1 });
  let broken = true;
  await looping(
    h,
    () => {
      if (broken) throw new Error("broke");
      return ["Bug", "open"];
    },
    ({ after }) =>
      Effect.gen(function* () {
        broken = false;
        yield* after(120_000);
        expect(h.host.db.attachedGithub(id)[0]?.title).toBe("Bug");
      }),
  );
}, 60_000);

test("closing sends the cleanup prompt once, and only when the setting is on", async () => {
  const h = await testHost();
  const { id } = h.add();
  const sent: string[] = [];
  const g = createAttachedGithub(h.host, { sendCleanup: (thread, prompt) => void sent.push(`${thread}: ${prompt}`) });
  h.host.live.attachGithub(id, { pull: true, number: 1, state: "open" });
  const merged = [{ id, repo: null, pull: true, number: 1, title: "Fix", state: "merged" as const }];
  expect(h.host.settings.set([["auto_close_github", false]], false)).toBe(null);
  g.applyAnswers(merged, []);
  expect(sent).toEqual([]);
  expect(h.host.db.attachedGithub(id)[0]).toMatchObject({ title: "Fix", state: "merged" });

  expect(h.host.settings.set([["auto_close_github", true]], false)).toBe(null);
  h.host.live.setGithubStatus(id, null, true, 1, "Fix", "open");
  g.applyAnswers(merged, []);
  expect(sent).toEqual([`${id}: ${CLEANUP}`]);
  expect(h.host.db.githubCleanup(id)).toBe("pending");
});

test("the folder's repository is asked for once per pass, and a named one keeps to github.com", async () => {
  const h = await testHost();
  const cwd = tempDir();
  const log = join(cwd, "calls.log");
  const exe = testProgram(
    cwd,
    "gh",
    `const a = process.argv.slice(2); require("node:fs").appendFileSync(${JSON.stringify(log)}, a.join(" ") + "\\n");
if (a[0] === "repo") process.stdout.write(JSON.stringify({ nameWithOwner: "o/r", url: "https://ghe.test.invalid/o/r" }));
else if (a[0] === "auth") process.stdout.write("token");`,
  );
  const urls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    urls.push(url as string);
    return new Response('{"title":"Bug","state":"open"}');
  };
  const { id } = h.add({ cwd });
  h.host.live.attachGithub(id, { pull: false, number: 1 });
  h.host.live.attachGithub(id, { pull: false, number: 2 });
  h.host.live.attachGithub(id, { repo: "other/thing", pull: false, number: 3 });
  const attached = createAttachedGithub(h.host, {
    sendCleanup: () => undefined,
    gh: () => Effect.succeed({ ...cli.gh(exe, cwd), fetch: fetcher }),
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* attached.start;
        while (h.host.db.attachedGithub(id).some((a) => a.title === undefined))
          yield* Effect.promise(() => new Promise<void>((done) => setTimeout(done, 10)));
      }),
    ),
  );
  expect(urls.sort()).toEqual([
    "https://api.github.com/repos/other/thing/issues/3",
    "https://ghe.test.invalid/api/v3/repos/o/r/issues/1",
    "https://ghe.test.invalid/api/v3/repos/o/r/issues/2",
  ]);
  expect(readFileSync(log, "utf8").match(/^repo view/gm)).toHaveLength(1);
}, 60_000);

test("observed calls and messages attach what they name, without collapsing a fork into its upstream", async () => {
  const h = await testHost();
  const fork = await repo();
  const upstream = await repo();
  await sh(fork, "remote", "add", "origin", "git@github.com:me/thing.git");
  await sh(upstream, "remote", "add", "origin", "https://github.com/them/thing.git");
  const { id } = h.add({ cwd: fork });
  const g = createAttachedGithub(h.host, { sendCleanup: () => undefined });
  const call = (command: string, exit_code: number | null = null, status: "Done" | "Failed" = "Done") => ({
    Tool: {
      ...newCall("t"),
      status,
      details: {
        command,
        output: null,
        stdout: null,
        stderr: null,
        elapsed_ms: null,
        exit_code,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    },
  });
  g.observe(id, fork, call("gh pr view 1 -R me/thing"), null);
  g.observe(id, fork, call("gh pr view 2 -R them/thing"), null);
  g.observe(id, fork, call("gh pr view 3"), upstream);
  g.observe(id, fork, call("gh pr view 4", 1), null);
  g.observe(id, fork, call("gh pr view 5", null, "Failed"), null);
  g.observe(id, fork, call("gh pr view 6"), join(fork, "no-such-folder", ".."));
  g.mentions(id, fork, "see [PR #9](https://github.com/me/thing/pull/7), issue #8. and #10");
  const numbers = () =>
    h.host.db
      .attachedGithub(id)
      .map((a) => `${a.repo ?? "."}#${a.number}`)
      .sort();
  await vi.waitFor(() => expect(numbers()).toHaveLength(6), { timeout: 20_000 });
  expect(numbers()).toEqual([".#1", ".#6", ".#7", ".#8", "them/thing#2", "them/thing#3"]);

  expect(h.host.settings.set([["m4code_tools_off", ["github"]]], false)).toBe(null);
  g.observe(id, fork, call("gh pr view 11"), null);
  g.mentions(id, fork, "issue #12");
  await new Promise((done) => setTimeout(done, 500));
  expect(numbers()).toHaveLength(6);
}, 60_000);

test("automatic close waits until every viewer leaves; closed while viewed retries after leaving", async () => {
  const h = await testHost();
  const { id } = h.add();
  const g = createAttachedGithub(h.host, { sendCleanup: () => undefined, lookup: () => Effect.succeed(null) });
  h.host.live.attachGithub(id, { pull: true, number: 1, state: "open" });
  const answers = [{ id, repo: null, pull: true, number: 1, title: "Fix", state: "merged" as const }];
  h.host.presence.setViewing("laptop", id, true);
  h.host.presence.setViewing("phone", id, true);
  g.applyAnswers(answers, []);
  expect(h.host.db.githubCleanup(id)).toBe(null);
  expect(h.host.db.advanceCleanup(id, null, "ready")).toBe(true);
  h.host.presence.setViewing("laptop", id, false);
  g.applyAnswers(answers, [id]);
  expect(h.host.db.thread(id)?.closedAt).toBe(null);
  h.host.presence.setViewing("phone", id, false);
  expect(h.host.presence.takeGithubRecheck().has(id)).toBe(true);
  g.applyAnswers(answers, [id]);
  expect(h.host.db.thread(id)?.closedAt).not.toBe(null);
});

test("drains MCP link and unlink files symmetrically", async () => {
  const h = await testHost();
  h.add({ id: "t-1" });
  h.add({ id: "t-2" });
  const g = createAttachedGithub(h.host, { sendCleanup: () => undefined, lookup: () => Effect.succeed(null) });
  const dir = join(h.host.data, "attach");
  mkdirSync(dir);
  writeFileSync(join(dir, "t-1.1.jsonl"), '{"link":"t-2"}\n');
  await Effect.runPromise(g.drain);
  expect(h.host.db.linkedSessions("t-1")).toEqual(["t-2"]);
  expect(h.host.db.linkedSessions("t-2")).toEqual(["t-1"]);
  writeFileSync(join(dir, "t-2.2.jsonl"), '{"unlink":"t-1"}\n');
  await Effect.runPromise(g.drain);
  expect(h.host.db.linkedSessions("t-1")).toEqual([]);
  expect(h.host.db.linkedSessions("t-2")).toEqual([]);
});

test("a partial attachment write is not read early, and concurrent writes are not lost", async () => {
  const h = await testHost();
  h.add({ id: "t-1" });
  h.add({ id: "t-2" });
  const g = createAttachedGithub(h.host, { sendCleanup: () => undefined, lookup: () => Effect.succeed(null) });
  const dir = join(h.host.data, "attach");
  mkdirSync(dir);
  // A writer that has not finished yet leaves a .tmp file, which the drain does not read.
  writeFileSync(join(dir, "t-1.abc.tmp"), '{"link":"t-2"}\n');
  await Effect.runPromise(g.drain);
  expect(h.host.db.linkedSessions("t-2")).toEqual([]);
  renameSync(join(dir, "t-1.abc.tmp"), join(dir, "t-1.abc.jsonl"));
  await Effect.runPromise(g.drain);
  expect(h.host.db.linkedSessions("t-2")).toEqual(["t-1"]);
  // A child process writes attachment files while the host drains, so the writes and drains really overlap.
  const total = 100;
  for (let n = 0; n < total; n++) h.add({ id: `s${n}` });
  const writer = join(tempDir(), "write-attachments.cjs");
  writeFileSync(
    writer,
    `const fs = require("node:fs");
const path = require("node:path");
const [dir, target, total] = process.argv.slice(2);
for (let n = 0; n < Number(total); n++) {
  const name = path.join(dir, "s" + n + "." + process.pid + "-" + n + ".tmp");
  fs.writeFileSync(name, JSON.stringify({ link: target }) + "\\n");
  fs.renameSync(name, name.slice(0, -4) + ".jsonl");
}
`,
  );
  const child = start(process.execPath, [writer, dir, "t-2", String(total)], { stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let done = false;
  void exited.then(() => {
    done = true;
  });
  while (!done) await Effect.runPromise(g.drain);
  expect(await exited).toBe(0);
  await Effect.runPromise(g.drain);
  expect(h.host.db.linkedSessions("t-2").filter((id) => id.startsWith("s")).sort()).toEqual(
    Array.from({ length: total }, (_, n) => `s${n}`).sort(),
  );
  expect(readdirSync(dir)).toEqual([]);
}, 30_000);
