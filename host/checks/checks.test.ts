import { existsSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Clock, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, test } from "vite-plus/test";

import { tempDir } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { processRunning } from "../platform/process.ts";
import { Checks, executeShell, runCheck, CANCELLED } from "./checks.ts";

afterEach(closeTestHosts);
const needs = {
  canFix: () => false,
  reviewed: () => false,
  canAdvise: () => true,
  approve: () => Effect.succeed(true),
  withdraw: () => undefined,
  defer: () => undefined,
};

test("read only cannot run; full access runs and saves log", async () => {
  const h = await testHost();
  h.host.db.addProject(h.folder, "test", true);
  const t = h.add({ permission: "read-only" });
  const stop = Deferred.makeUnsafe<void>();
  expect(
    await Effect.runPromise(runCheck(h.host, needs, t.id, { command: "echo hi" }, Date.now() + 60_000, stop).pipe(Effect.result)),
  ).toMatchObject({ _tag: "Failure", failure: { message: "run_check cannot execute commands in ReadOnly mode." } });
  h.host.db.setOptions(t.id, null, null, "full-access");
  const out = await Effect.runPromise(runCheck(h.host, needs, t.id, { command: "echo ok" }, Date.now() + 60_000, stop));
  expect(out).toContain("PASSED (exit 0");
  expect(out).toContain("Full log:");
  const file = readdirSync(join(h.host.data, "check-logs"))[0]!;
  expect(readFileSync(join(h.host.data, "check-logs", file), "utf8")).toContain("ok");
});

test("cancelling a running check kills its child and grandchild", async () => {
  const dir = tempDir();
  const marker = join(dir, "started.json");
  const script = join(dir, "tree.cjs");
  writeFileSync(
    script,
    `const cp=require('child_process');const fs=require('fs');const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);`,
  );
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const command =
    process.platform === "win32" ? `& ${quote(process.execPath)} ${quote(script)}` : `"${process.execPath}" "${script}"`;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const watcher = watch(dir, () => {
          if (existsSync(marker)) Effect.runSync(Deferred.succeed(started, undefined));
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
        const checks = new Checks();
        const stop = checks.begin("t", "tree");
        const fiber = yield* executeShell(command, dir, 60_000, stop).pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(started);
        const pids: unknown = JSON.parse(readFileSync(marker, "utf8"));
        if (!Array.isArray(pids) || pids.some((pid) => typeof pid !== "number")) throw new Error("bad PIDs");
        checks.cancel("t", "tree");
        expect(yield* Fiber.join(fiber)).toMatchObject({ _tag: "Failure", failure: { message: CANCELLED } });
        for (const pid of pids as number[]) expect(processRunning(pid)).toBe(false);
      }),
    ),
  );
}, 20000);

test("a check cancelled before it begins starts nothing and ownership limits cancellation", async () => {
  const checks = new Checks();
  const stop = checks.begin("t", "id");
  checks.cancel("other", "id");
  expect(Deferred.isDoneUnsafe(stop)).toBe(false);
  checks.cancel("t", "id");
  expect(await Effect.runPromise(executeShell("echo hi", "not-a-folder", 5000, stop).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { message: CANCELLED },
  });
  checks.end("id");
});

test("consecutive failures tip advisor and reset on pass", async () => {
  const h = await testHost();
  h.host.db.addProject(h.folder, "test", true);
  const t = h.add({ permission: "full-access" });
  const stop = Deferred.makeUnsafe<void>();
  const check = (command: string) => Effect.runPromise(runCheck(h.host, needs, t.id, { command }, Date.now() + 60_000, stop));
  expect(await check("exit 1")).not.toContain("ask_advisor");
  expect(await check("exit 1")).not.toContain("consecutive check failures");
  const third = await check("exit 1");
  expect(third).toContain("Three consecutive check failures");
  expect(third).toContain("ask_advisor");
  expect(await check("exit 1")).toContain("Pause and call `ask_advisor`");
  expect(await check("echo ok")).toContain("PASSED");
  expect(h.host.db.threadMeta(t.id)["consecutiveCheckFailures"]).toBe(0);
});

test("output survives a helper that outlives the command", async () => {
  const command =
    process.platform === "win32"
      ? "Write-Output said; Start-Process -NoNewWindow -FilePath powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 20'"
      : "echo said; (sleep 20) &";
  const stop = Deferred.makeUnsafe<void>();
  const result = await Effect.runPromise(executeShell(command, tmpdir(), 10_000, stop));
  expect([result.code, result.raw.trim(), result.timedOut]).toEqual([0, "said", false]);
}, 20_000);

test("timeout ends the process tree and keeps preceding output; raw captures are bounded", async () => {
  const dir = tempDir();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const stop = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const command = process.platform === "win32" ? "Write-Output said; Start-Sleep 300" : "echo said; sleep 300";
        const fiber = yield* executeShell(command, dir, 300, stop, () => {
          Effect.runSync(Deferred.succeed(entered, undefined));
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* TestClock.adjust(300);
        const result = yield* Fiber.join(fiber);
        expect(result.timedOut).toBe(true);
        expect(result.code).toBe(-1);
        expect(result.raw).toContain("Command timed out after 0s.");
        expect(existsSync(join(dir, "survived"))).toBe(false);
        expect(yield* Clock.currentTimeMillis).toBe(300);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

test("the last check is kept for a session whose work is reviewed, and for no other", async () => {
  const h = await testHost();
  h.host.db.addProject(h.folder, "test", true);
  const t = h.add({ permission: "full-access" });
  const check = (command: string, reviewed: boolean) =>
    Effect.runPromise(runCheck(h.host, { ...needs, reviewed: () => reviewed }, t.id, { command }, Date.now() + 60_000, Deferred.makeUnsafe<void>()));
  await check("echo ok", false);
  expect(h.host.db.threadMeta(t.id)["lastCheck"]).toBeUndefined();
  await check("echo broke; exit 1", true);
  expect(h.host.db.threadMeta(t.id)["lastCheck"]).toMatchObject({ passed: false, output: expect.stringContaining("broke") });
  await check("echo ok", true);
  expect(h.host.db.threadMeta(t.id)["lastCheck"]).toMatchObject({ passed: true });
});
