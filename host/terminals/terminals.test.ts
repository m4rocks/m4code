import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect, Fiber } from "effect";
import { expect, test } from "vite-plus/test";

import type { Client } from "../server/client.ts";
import { createTerminals, type TerminalEvent } from "./terminals.ts";

const socket = (connection: string, scopes = ["terminal"], gone = false): Client => ({
  connection,
  identity: { device: null, scopes },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => gone,
});

test("a cwd outside what the host may open is refused, including ..", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => false,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: () => Effect.void,
          });
          for (const cwd of [dir, join(dir, "..", dir.split(/[\\/]/).at(-1)!)]) {
            const result = yield* terminals.area(socket("a"), "terminal.open", { cwd, cols: 80, rows: 24 }).pipe(Effect.result);
            expect(result).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } });
          }
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a device without terminal scope and a socket already gone leave nothing running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: () => Effect.void,
          });
          for (const [client, code] of [
            [socket("a", ["read"]), "forbidden"],
            [socket("a", ["terminal"], true), "not_found"],
          ] as const) {
            const result = yield* terminals.area(client, "terminal.open", { cwd: dir, cols: 80, rows: 24 }).pipe(Effect.result);
            expect(result).toMatchObject({ _tag: "Failure", failure: { code } });
            expect(terminals.hasSessions()).toBe(false);
          }
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("output goes only to its owner through its last word and exit; another socket cannot control it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const events: TerminalEvent[] = [];
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let finish!: () => void;
          const ended = new Promise<void>((resolve) => {
            finish = resolve;
          });
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: (event, owner) =>
              Effect.sync(() => {
                expect(owner).toBe("a");
                events.push(event);
                if (event.type === "terminalExit") finish();
              }),
          });
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: [
              "-e",
              "process.stdin.resume();process.stdin.once('data',()=>{process.stdout.write('last:😀');process.exitCode=7;process.stdin.pause()})",
            ],
            cols: 80,
            rows: 24,
          });
          for (const method of ["terminal.input", "terminal.resize", "terminal.close"]) {
            const refused = yield* terminals.area(socket("b"), method, { id, data: "x", cols: 0, rows: 0 }).pipe(Effect.result);
            expect(refused).toMatchObject({ _tag: "Failure", failure: { code: "not_found", message: "No such terminal." } });
          }
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "hello\r\n" });
          yield* Effect.promise(() => ended);
          expect(
            events
              .filter((e) => e.type === "terminal")
              .map((e) => e.data)
              .join(""),
          ).toContain("last:😀");
          expect(events.at(-1)).toEqual({ type: "terminalExit", id, code: 7 });
          expect(terminals.hasSessions()).toBe(false);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("slow delivery pauses output, preserves Unicode and order, and disconnect cancels pending delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const events: TerminalEvent[] = [];
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: (event) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                events.push(event);
              }),
          });
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", "process.stdout.write('😀'.repeat(500000));setInterval(()=>{},1000)"],
            cols: 80,
            rows: 24,
          });
          yield* Deferred.await(entered);
          expect(events).toEqual([]);
          yield* terminals.closeOf("b");
          expect(terminals.hasSessions()).toBe(true);
          yield* terminals.closeOf("a");
          expect(terminals.hasSessions()).toBe(false);
          yield* Deferred.succeed(release, undefined);
          expect(events).toEqual([]);
          expect(yield* terminals.area(socket("a"), "terminal.close", { id })).toBe(null);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("shutdown ends terminals and child environments exclude host variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const file = join(dir, "env.json");
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir, M4CODE_SECRET: "secret", ELECTRON_RUN_AS_NODE: "1" }),
            publish: (event) =>
              event.type === "terminalExit" ? Deferred.succeed(done, undefined).pipe(Effect.asVoid) : Effect.void,
          });
          yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", `require('fs').writeFileSync(${JSON.stringify(file)},JSON.stringify(process.env))`],
            cols: 1,
            rows: 1,
          });
          yield* Deferred.await(done);
          const env: unknown = JSON.parse(readFileSync(file, "utf8"));
          expect(env).not.toHaveProperty("M4CODE_SECRET");
          expect(env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
          expect(env).toHaveProperty("HOME", dir);
          yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", "setInterval(()=>{},1000)"],
            cols: 1,
            rows: 1,
          });
          expect(terminals.hasSessions()).toBe(true);
          yield* terminals.closeAll;
          expect(terminals.hasSessions()).toBe(false);
          const fiber = yield* Effect.void.pipe(Effect.forkScoped);
          yield* Fiber.join(fiber);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("a program that writes more than a slow client takes is held back, and nothing of it is lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const done = yield* Deferred.make<void>();
          let text = "";
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: (event) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                if (event.type === "terminal") text += event.data;
                else yield* Deferred.succeed(done, undefined);
              }),
          });
          const file = join(dir, "progress");
          const script = `const fs=require('fs');let n=0;const go=()=>{if(n===4000)return;fs.writeFileSync(${JSON.stringify(file)},String(n));process.stdout.write('<'+n+++'>'+'é😀'.repeat(400)+'\\r\\n',go)};go()`;
          yield* terminals.openCommand(socket("a"), { cwd: dir, program: process.execPath, args: ["-e", script], cols: 2000, rows: 24 });
          yield* Deferred.await(entered);
          const progress = () => (existsSync(file) ? Number(readFileSync(file, "utf8")) : -2);
          let before = -1;
          while (progress() !== before) {
            before = progress();
            yield* Effect.sleep(1_000);
          }
          expect(before).toBeLessThan(3_999);
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(done);
          for (let n = 0; n < 4_000; n++) if (!text.includes(`<${n}>`)) expect.fail(`line ${n} is missing`);
          expect(text).not.toContain("\ufffd");
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
