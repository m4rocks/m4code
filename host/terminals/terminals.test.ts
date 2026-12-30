import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Deferred, Effect, Fiber } from "effect";
import { expect, test } from "vite-plus/test";

import type { Client } from "../server/client.ts";
import { Db } from "../store/db.ts";
import type { SavedTerminal } from "../store/terminals.ts";
import { createTerminals, ownerKeyOf, type TerminalEvent, type TerminalNeeds, type Terminals } from "./terminals.ts";

const socket = (connection: string, scopes = ["terminal"], gone = false, device: string = connection): Client => ({
  connection,
  identity: { device, scopes },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => gone,
});

/** Answers ConPTY's cursor position request, as a real client terminal does, before the program starts. */
function withCursor(
  holder: { terminals: Terminals | null },
  publish: (event: TerminalEvent, owner: string) => Effect.Effect<void>,
): TerminalNeeds["publish"] {
  const answered = new Set<string>();
  return (event, owner) =>
    Effect.gen(function* () {
      yield* publish(event, owner);
      if (event.type !== "terminal" || !event.data.includes("\u001b[6n") || answered.has(event.id)) return;
      const terminals = holder.terminals;
      if (terminals === null) return;
      answered.add(event.id);
      yield* terminals.area(socket(owner), "terminal.input", { id: event.id, data: "\u001b[1;1R" }).pipe(Effect.ignore);
    });
}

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

// Spawns a Node child through a pty; loading node-pty and starting a process on a busy machine can exceed 20 s.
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
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event, owner) =>
              Effect.sync(() => {
                expect(owner).toBe("a");
                events.push(event);
                if (event.type === "terminalExit") finish();
              }),
            ),
          });
          holder.terminals = terminals;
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
}, 60_000);

// ConPTY and cmd.exe start when the machine gets to them, which is not always within a few seconds.
test.runIf(process.platform === "win32")("asks the terminal where its cursor is and starts after the answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const ready = yield* Deferred.make<void>();
          let output = "";
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => "cmd.exe",
            env: () => ({ ...process.env, HOME: dir, USERPROFILE: dir }),
            publish: (event) =>
              Effect.gen(function* () {
                if (event.type !== "terminal") return;
                output += event.data;
                if (output.includes("\u001b[6n")) yield* Deferred.succeed(asked, undefined);
                if (output.includes("terminal-ok")) yield* Deferred.succeed(ready, undefined);
              }),
          });
          const id = yield* terminals.openCommand(socket("a"), { cwd: dir, program: "cmd.exe", args: [], cols: 80, rows: 24 });
          // ConPTY and cmd.exe take longer than a few seconds to start on a busy machine.
          expect((yield* Deferred.await(asked).pipe(Effect.timeoutOption("30 seconds")))._tag).toBe("Some");
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "\u001b[1;1R" });
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "echo terminal-ok\r" });
          expect((yield* Deferred.await(ready).pipe(Effect.timeoutOption("30 seconds")))._tag).toBe("Some");
          yield* terminals.area(socket("a"), "terminal.close", { id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test.runIf(process.platform === "win32")("a shell starts without a cursor answer and ignores a late answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const ready = yield* Deferred.make<void>();
          let output = "";
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => "cmd.exe",
            env: () => ({ ...process.env, HOME: dir, USERPROFILE: dir }),
            publish: (event) =>
              Effect.gen(function* () {
                if (event.type !== "terminal") return;
                output += event.data;
                if (output.includes("Microsoft Windows")) yield* Deferred.succeed(started, undefined);
                if (output.includes("late-ok")) yield* Deferred.succeed(ready, undefined);
              }),
          });
          const id = yield* terminals.openCommand(socket("a"), { cwd: dir, program: "cmd.exe", args: [], cols: 80, rows: 24 });
          expect((yield* Deferred.await(started).pipe(Effect.timeoutOption("30 seconds")))._tag).toBe("Some");
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "\u001b[1;1R" });
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "echo late-ok\r" });
          expect((yield* Deferred.await(ready).pipe(Effect.timeoutOption("30 seconds")))._tag).toBe("Some");
          yield* terminals.area(socket("a"), "terminal.close", { id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// Spawns a Node child that writes 2 MB through a pty; on a busy machine that can exceed 20 s.
test("slow delivery pauses output, preserves Unicode and order, and disconnect cancels pending delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const events: TerminalEvent[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                events.push(event);
              }),
            ),
          });
          holder.terminals = terminals;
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
}, 60_000);

// Starts two programs and kills their process trees on shutdown; that takes longer than 20 s on a busy machine.
test("shutdown ends terminals and child environments exclude host variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const file = join(dir, "env.json");
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir, M4CODE_SECRET: "secret", ELECTRON_RUN_AS_NODE: "1" }),
            publish: withCursor(holder, (event) =>
              event.type === "terminalExit" ? Deferred.succeed(done, undefined).pipe(Effect.asVoid) : Effect.void,
            ),
          });
          holder.terminals = terminals;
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
}, 60_000);

// The child writes 4,000 lines with a progress write for each; on a busy disk that can exceed a minute.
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
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                if (event.type === "terminal") text += event.data;
                else yield* Deferred.succeed(done, undefined);
              }),
            ),
          });
          holder.terminals = terminals;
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
}, 180_000);

/** Poll a in-memory check until it holds, as a slow machine starting a program may take a while. */
const waitFor = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 600; i++) {
      if (check()) return;
      yield* Effect.sleep(50);
    }
    expect.fail("timed out waiting");
  });

const wellFormed = (text: string): boolean => {
  for (let at = 0; at < text.length; ) {
    const points = text.codePointAt(at)!;
    if (points >= 0xd800 && points <= 0xdfff) return false;
    at += points > 0xffff ? 2 : 1;
  }
  return true;
};

test("a detached terminal keeps outputting, attach replays what was missed, then live output resumes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const seen: { owner: string; event: TerminalEvent }[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event, owner) => Effect.sync(() => void seen.push({ owner, event }))),
          });
          holder.terminals = terminals;
          // Written once the child has sent its answer to "two", which the terminal's own echo comes before.
          const answered = join(dir, "answered");
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: [
              "-e",
              `process.stdin.resume();process.stdin.on('data',d=>{const t=d.toString().trim();process.stdout.write('got:'+t+'\\n',()=>{if(t==='two')require('fs').writeFileSync(${JSON.stringify(answered)},'')})});setInterval(()=>{},1000)`,
            ],
            cols: 80,
            rows: 24,
          });
          const textOf = (owner: string, replay?: boolean) =>
            seen
              .filter(
                (s) =>
                  s.owner === owner &&
                  s.event.type === "terminal" &&
                  (replay === undefined || (replay ? s.event.replay === true : s.event.replay !== true)),
              )
              .map((s) => (s.event.type === "terminal" ? s.event.data : ""))
              .join("");
          const lastSeqOf = (owner: string) =>
            Math.max(
              0,
              ...seen.filter((s) => s.owner === owner && s.event.type === "terminal").map((s) => (s.event.type === "terminal" ? (s.event.seq ?? 0) : 0)),
            );
          yield* terminals.area(socket("a"), "terminal.input", { id, data: "one\r\n" });
          yield* waitFor(() => textOf("a").includes("got:one"));
          const seenAtDetach = lastSeqOf("a");
          expect(seenAtDetach).toBeGreaterThan(0);

          // The socket goes away: the process runs on, and a fresh socket of the same device drives it.
          yield* terminals.detachOf("a");
          const reconnected = socket("a2", ["terminal"], false, "a");
          yield* terminals.area(reconnected, "terminal.input", { id, data: "two\r\n" });
          // The list is the only witness while detached: its seq moves as output churns the ring.
          let listed: { seq: number; attached: boolean }[] = [];
          // Output is in once the child has answered and the seq has then stood still.
          for (let i = 0, quiet = 0; i < 600 && quiet < 10; i++) {
            const before = listed[0]?.seq ?? 0;
            listed = (yield* terminals.area(reconnected, "terminal.list", {})) as typeof listed;
            const seq = listed[0]?.seq ?? 0;
            quiet = existsSync(answered) && seq > seenAtDetach && seq === before ? quiet + 1 : 0;
            yield* Effect.sleep(50);
          }
          expect(listed).toMatchObject([{ id, attached: false, exited: false }]);
          expect(listed[0]!.seq).toBeGreaterThan(seenAtDetach);
          expect(textOf("a")).not.toContain("got:two");

          const attached = (yield* terminals.area(reconnected, "terminal.attach", {
            id,
            afterSeq: seenAtDetach,
          })) as { seq: number; truncated: boolean; fromSeq: number; exited: boolean };
          expect(attached.truncated).toBe(false);
          expect(attached.fromSeq).toBe(seenAtDetach + 1);
          expect(attached.exited).toBe(false);
          expect(textOf("a2", true)).toContain("got:two");
          const replaySeqs = seen
            .filter((s) => s.owner === "a2" && s.event.type === "terminal" && s.event.replay)
            .map((s) => (s.event.type === "terminal" ? s.event.seq : undefined));
          expect(replaySeqs.length).toBeGreaterThan(0);
          expect([...replaySeqs].sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual(replaySeqs);

          yield* terminals.area(reconnected, "terminal.input", { id, data: "three\r\n" });
          yield* waitFor(() => textOf("a2", false).includes("got:three"));
          const live = seen.filter((s) => s.owner === "a2" && s.event.type === "terminal" && !s.event.replay);
          expect(Math.max(...live.map((s) => (s.event.type === "terminal" ? (s.event.seq ?? 0) : 0)))).toBeGreaterThan(attached.seq);

          yield* terminals.area(reconnected, "terminal.close", { id });
          expect(yield* terminals.area(reconnected, "terminal.list", {})).toEqual([]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("the scrollback ring wraps without splitting a character and says it truncated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const seen: { owner: string; event: TerminalEvent }[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            maxScrollbackBytes: 128,
            publish: withCursor(holder, (event, owner) => Effect.sync(() => void seen.push({ owner, event }))),
          });
          holder.terminals = terminals;
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", "process.stdout.write('😀'.repeat(200)+'ENDMARKER');setInterval(()=>{},1000)"],
            cols: 80,
            rows: 24,
          });
          const liveText = () =>
            seen
              .filter((s) => s.event.type === "terminal")
              .map((s) => (s.event.type === "terminal" ? s.event.data : ""))
              .join("");
          yield* waitFor(() => liveText().includes("ENDMARKER"));

          const reconnected = socket("a2", ["terminal"], false, "a");
          const attached = (yield* terminals.area(reconnected, "terminal.attach", { id })) as {
            truncated: boolean;
            fromSeq: number;
            seq: number;
          };
          expect(attached.truncated).toBe(true);
          expect(attached.fromSeq).toBeGreaterThanOrEqual(1);
          const replayText = seen
            .filter((s) => s.owner === "a2" && s.event.type === "terminal" && s.event.replay)
            .map((s) => (s.event.type === "terminal" ? s.event.data : ""))
            .join("");
          expect(replayText.endsWith("ENDMARKER")).toBe(true);
          expect(Buffer.byteLength(replayText)).toBeLessThanOrEqual(128);
          expect(replayText).not.toContain("\ufffd");
          expect(wellFormed(replayText)).toBe(true);
          yield* terminals.area(reconnected, "terminal.close", { id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a retried open takes the same terminal, and another device cannot see or touch it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: () => Effect.void,
          });
          const opened = { cwd: dir, cols: 80, rows: 24, clientTerminalId: "tab-1" };
          const first = (yield* terminals.area(socket("a"), "terminal.open", opened)) as { id: string; seq: number; cols: number; rows: number };
          expect(first).toMatchObject({ seq: 0, cols: 80, rows: 24 });
          expect(first.id).toBeTruthy();
          const retried = (yield* terminals.area(socket("a2", ["terminal"], false, "a"), "terminal.open", opened)) as { id: string };
          expect(retried.id).toBe(first.id);
          const mine = (yield* terminals.area(socket("a"), "terminal.list", {})) as { id: string }[];
          expect(mine.map((t) => t.id)).toEqual([first.id]);

          const other = (yield* terminals.area(socket("b"), "terminal.open", opened)) as { id: string };
          expect(other.id).not.toBe(first.id);
          const others = (yield* terminals.area(socket("b"), "terminal.list", {})) as { id: string }[];
          expect(others.map((t) => t.id)).toEqual([other.id]);
          for (const method of ["terminal.attach", "terminal.input", "terminal.resize", "terminal.detach", "terminal.close"]) {
            const refused = yield* terminals.area(socket("b"), method, { id: first.id, data: "x", cols: 1, rows: 1 }).pipe(Effect.result);
            expect(refused).toMatchObject({ _tag: "Failure", failure: { code: "not_found", message: "No such terminal." } });
          }
          yield* terminals.area(socket("a"), "terminal.close", { id: first.id });
          yield* terminals.area(socket("b"), "terminal.close", { id: other.id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a detached terminal idle past its reaper is ended, and attaching in time saves it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const sleep = { program: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cols: 80, rows: 24 };
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const expiring = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            detachedTtlMs: 120,
            publish: () => Effect.void,
          });
          const gone = yield* expiring.openCommand(socket("a"), { cwd: dir, ...sleep });
          yield* expiring.detachOf("a");
          expect(expiring.hasSessions()).toBe(true);
          yield* waitFor(() => !expiring.hasSessions());
          expect(yield* expiring.area(socket("a"), "terminal.list", {})).toEqual([]);
          expect(yield* expiring.area(socket("a"), "terminal.attach", { id: gone }).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { code: "not_found" },
          });

          const saved = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            detachedTtlMs: 400,
            publish: () => Effect.void,
          });
          const kept = yield* saved.openCommand(socket("a"), { cwd: dir, ...sleep });
          yield* saved.detachOf("a");
          yield* Effect.sleep(50);
          yield* saved.area(socket("a2", ["terminal"], false, "a"), "terminal.attach", { id: kept });
          yield* Effect.sleep(600);
          expect(saved.hasSessions()).toBe(true);
          expect(yield* saved.area(socket("a"), "terminal.list", {})).toMatchObject([{ id: kept, attached: true, exited: false }]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a non-detachable command is ended when its socket goes, its exit firing once, even mid-delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const events: TerminalEvent[] = [];
          const exits: (number | null)[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                events.push(event);
              }),
            ),
          });
          holder.terminals = terminals;
          yield* terminals.openCommand(
            socket("a"),
            {
              cwd: dir,
              program: process.execPath,
              args: ["-e", "process.stdout.write('hello');setInterval(()=>{},1000)"],
              cols: 80,
              rows: 24,
            },
            (code) => Effect.sync(() => void exits.push(code)),
            { detachable: false },
          );
          yield* Deferred.await(entered);
          expect(events).toEqual([]);
          yield* terminals.detachOf("b");
          expect(terminals.hasSessions()).toBe(true);
          yield* terminals.detachOf("a");
          expect(terminals.hasSessions()).toBe(false);
          expect(exits).toEqual([null]);
          yield* Deferred.succeed(release, undefined);
          expect(events).toEqual([]);
          expect(exits).toEqual([null]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("the caps refuse openings past the host total and the owner's detached count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            maxTerminals: 2,
            maxDetachedPerOwner: 1,
            publish: () => Effect.void,
          });
          const open = (client: Client) => terminals.area(client, "terminal.open", { cwd: dir, cols: 80, rows: 24 });
          const first = (yield* open(socket("a"))) as { id: string };
          const second = (yield* open(socket("a"))) as { id: string };
          expect(yield* open(socket("a")).pipe(Effect.result)).toMatchObject({ _tag: "Failure", failure: { code: "too_large" } });

          yield* terminals.area(socket("a"), "terminal.detach", { id: first.id });
          yield* terminals.area(socket("a"), "terminal.close", { id: second.id });
          // One detached may stay behind; a second opening may not start while it does.
          expect(yield* open(socket("a")).pipe(Effect.result)).toMatchObject({ _tag: "Failure", failure: { code: "too_large" } });

          yield* terminals.area(socket("a2", ["terminal"], false, "a"), "terminal.attach", { id: first.id });
          const third = (yield* open(socket("a"))) as { id: string };
          expect(third.id).toBeTruthy();
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("owner key comes from Identity.device, not a stray deviceId field", () => {
  const base = socket("conn", ["terminal"], false, "dev-1");
  expect(ownerKeyOf(base)).toBe("direct:dev-1");
  const stray = { ...base, identity: { ...base.identity, deviceId: "stale" } as Client["identity"] };
  expect(ownerKeyOf(stray)).toBe("direct:dev-1");
  expect(ownerKeyOf({ ...base, identity: { device: null, scopes: ["terminal"] } })).toBe("direct:local-window");
});

test("concurrent openings cannot slip past the terminal cap, and a failed opening frees its slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            maxTerminals: 2,
            publish: () => Effect.void,
          });
          const failed = yield* terminals
            .openCommand(socket("a"), { cwd: dir, program: "/definitely-not-a-program-m4code", args: [], cols: 80, rows: 24 })
            .pipe(Effect.result);
          expect(failed).toMatchObject({ _tag: "Failure", failure: { code: "failed" } });

          const open = () =>
            terminals.area(socket("a"), "terminal.open", { cwd: dir, cols: 80, rows: 24 }).pipe(Effect.result);
          const results = yield* Effect.all([open(), open(), open(), open(), open(), open()], { concurrency: "unbounded" });
          expect(results.filter((r) => r._tag === "Success")).toHaveLength(2);
          const refusals = results.filter((r) => r._tag === "Failure");
          expect(refusals).toHaveLength(4);
          for (const refusal of refusals) expect(refusal).toMatchObject({ failure: { code: "too_large" } });

          const listed = (yield* terminals.area(socket("a"), "terminal.list", {})) as { id: string }[];
          expect(listed).toHaveLength(2);
          for (const terminal of listed) yield* terminals.area(socket("a"), "terminal.close", { id: terminal.id });

          const again = yield* open();
          expect(again._tag).toBe("Success");
          const after = (yield* terminals.area(socket("a"), "terminal.list", {})) as { id: string }[];
          expect(after).toHaveLength(1);
          yield* terminals.area(socket("a"), "terminal.close", { id: after[0]!.id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("concurrent retried openings for one clientTerminalId spawn one terminal, even after a failed attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: () => Effect.void,
          });
          const open = (cwd: string) =>
            terminals
              .area(socket("a"), "terminal.open", { cwd, cols: 80, rows: 24, clientTerminalId: "tab-concurrent" })
              .pipe(Effect.result);
          const idsOf = (results: readonly { _tag: string }[]) =>
            results.map((r) => (r._tag === "Success" ? ((r as unknown as { success: { id: string } }).success.id as string) : null));

          const results = yield* Effect.all([open(dir), open(dir), open(dir), open(dir)], { concurrency: "unbounded" });
          const ids = idsOf(results);
          expect(ids[0]).toBeTruthy();
          expect(new Set(ids).size).toBe(1);
          const listed = (yield* terminals.area(socket("a"), "terminal.list", {})) as { id: string }[];
          expect(listed.map((t) => t.id)).toEqual([ids[0]]);
          yield* terminals.area(socket("a"), "terminal.close", { id: listed[0]!.id });

          const missingFolder = join(dir, "no-such-folder");
          const failedResults = yield* Effect.all([open(missingFolder), open(missingFolder), open(missingFolder)], {
            concurrency: "unbounded",
          });
          for (const failed of failedResults) expect(failed).toMatchObject({ _tag: "Failure", failure: { code: "not_found" } });
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toEqual([]);

          const retried = yield* Effect.all([open(dir), open(dir), open(dir)], { concurrency: "unbounded" });
          const retriedIds = idsOf(retried);
          expect(retriedIds[0]).toBeTruthy();
          expect(retriedIds[0]).not.toBe(ids[0]);
          expect(new Set(retriedIds).size).toBe(1);
          const relisted = (yield* terminals.area(socket("a"), "terminal.list", {})) as { id: string }[];
          expect(relisted.map((t) => t.id)).toEqual([retriedIds[0]]);
          yield* terminals.area(socket("a"), "terminal.close", { id: relisted[0]!.id });
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a detached terminal driven by input or resize outlives detach + ttl, then expires once idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const sleep = { program: process.execPath, args: ["-e", "process.stdin.resume();setInterval(()=>{},1000)"], cols: 80, rows: 24 };
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            detachedTtlMs: 300,
            publish: () => Effect.void,
          });
          const byInput = yield* terminals.openCommand(socket("a"), { cwd: dir, ...sleep });
          const byResize = yield* terminals.openCommand(socket("a"), { cwd: dir, ...sleep });
          yield* terminals.detachOf("a");
          const driver = socket("a2", ["terminal"], false, "a");
          for (let i = 0; i < 8; i++) {
            yield* Effect.sleep(100);
            yield* terminals.area(driver, "terminal.input", { id: byInput, data: "x" });
            yield* terminals.area(driver, "terminal.resize", { id: byResize, cols: 81, rows: 24 });
          }
          const listed = (yield* terminals.area(driver, "terminal.list", {})) as { id: string; attached: boolean; exited: boolean }[];
          expect(listed.map((t) => t.id).sort()).toEqual([byInput, byResize].sort());
          expect(listed.every((t) => !t.attached && !t.exited)).toBe(true);
          yield* waitFor(() => !terminals.hasSessions());
          expect(yield* terminals.area(driver, "terminal.list", {})).toEqual([]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("closing a terminal during attach replay makes the attach answer not_found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const replayEntered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const seen: TerminalEvent[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event) =>
              Effect.gen(function* () {
                if (event.type === "terminal" && event.replay === true) {
                  yield* Deferred.succeed(replayEntered, undefined);
                  yield* Deferred.await(release);
                }
                seen.push(event);
              }),
            ),
          });
          holder.terminals = terminals;
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", "process.stdout.write('hello-replay');setInterval(()=>{},1000)"],
            cols: 80,
            rows: 24,
          });
          yield* waitFor(() =>
            seen.some((e) => e.type === "terminal" && e.data.includes("hello-replay") && e.replay !== true),
          );
          const fiber = yield* terminals
            .area(socket("a2", ["terminal"], false, "a"), "terminal.attach", { id, afterSeq: 0 })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(replayEntered);
          yield* terminals.area(socket("a"), "terminal.close", { id });
          const result = yield* Fiber.join(fiber).pipe(Effect.result, Effect.timeoutOption("10 seconds"));
          yield* Deferred.succeed(release, undefined);
          expect(result).toMatchObject({ _tag: "Some" });
          expect(result._tag === "Some" ? result.value : null).toMatchObject({
            _tag: "Failure",
            failure: { code: "not_found", message: "No such terminal." },
          });
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toEqual([]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a defect while replaying ends the terminal and wakes the attach with not_found instead of hanging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const seen: TerminalEvent[] = [];
          const holder: { terminals: Terminals | null } = { terminals: null };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: withCursor(holder, (event) =>
              Effect.suspend(() => {
                if (event.type === "terminal" && event.replay === true) return Effect.die(new Error("replay publish failed"));
                seen.push(event);
                return Effect.void;
              }),
            ),
          });
          holder.terminals = terminals;
          const id = yield* terminals.openCommand(socket("a"), {
            cwd: dir,
            program: process.execPath,
            args: ["-e", "process.stdout.write('hello-defect');setInterval(()=>{},1000)"],
            cols: 80,
            rows: 24,
          });
          yield* waitFor(() =>
            seen.some((e) => e.type === "terminal" && e.data.includes("hello-defect") && e.replay !== true),
          );
          const fiber = yield* terminals
            .area(socket("a2", ["terminal"], false, "a"), "terminal.attach", { id, afterSeq: 0 })
            .pipe(Effect.forkScoped);
          const result = yield* Fiber.join(fiber).pipe(Effect.result, Effect.timeoutOption("10 seconds"));
          expect(result).toMatchObject({ _tag: "Some" });
          expect(result._tag === "Some" ? result.value : null).toMatchObject({
            _tag: "Failure",
            failure: { code: "not_found", message: "No such terminal." },
          });
          yield* waitFor(() => !terminals.hasSessions());
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toEqual([]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a stopping host snapshots its live detachable terminals, and only those", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const sleep = { program: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cols: 80, rows: 24 };
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const written: SavedTerminal[][] = [];
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => null,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: () => Effect.void,
            saved: { write: (rows) => written.push([...rows]), read: () => [], clear: () => undefined },
          });
          const shell = yield* terminals.openCommand(socket("a"), { cwd: dir, ...sleep });
          const dialog = yield* terminals.openCommand(socket("a"), { cwd: dir, ...sleep }, undefined, { detachable: false });
          expect(terminals.hasUnresumable()).toBe(true);
          terminals.snapshot();
          expect(written).toHaveLength(1);
          expect(written[0]!.map((row) => row.id)).toEqual([shell]);
          expect(written[0]![0]).toMatchObject({ ownerKey: "direct:a", cwd: dir, clientTerminalId: null });
          // The snapshot froze the saved terminals: a second one writes nothing more.
          terminals.snapshot();
          expect(written[1]).toEqual([]);
          yield* terminals.area(socket("a"), "terminal.close", { id: dialog });
          expect(terminals.hasUnresumable()).toBe(false);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a saved terminal is respawned with its id, scrollback and owner; expired and forbidden rows are dropped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const real = realpathSync.native(dir);
  const forbidden = join(dir, "nope");
  mkdirSync(forbidden);
  const events: TerminalEvent[] = [];
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const now = Date.now();
          const row = (id: string, over: Partial<SavedTerminal>): SavedTerminal => ({
            id,
            ownerKey: "direct:a",
            clientTerminalId: "ctid-1",
            cwd: real,
            cols: 80,
            rows: 24,
            seq: 7,
            ring: [
              { seq: 6, data: "hello " },
              { seq: 7, data: "from-before" },
            ],
            partialFront: false,
            createdAt: now - 5_000,
            lastActivityAt: now - 1_000,
            savedAt: now,
            ...over,
          });
          const rows = [
            row("saved-1", {}),
            row("saved-2", { savedAt: now - 70_000 }),
            row("saved-3", { cwd: realpathSync.native(forbidden) }),
          ];
          const stored = { rows };
          const terminals = yield* createTerminals({
            allows: (path) => path === real,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            detachedTtlMs: 60_000,
            publish: (event) => Effect.sync(() => events.push(event)),
            saved: {
              write: () => undefined,
              read: () => stored.rows,
              clear: () => {
                stored.rows = [];
              },
            },
          });
          yield* terminals.restoreSaved;
          // Only saved-1 came back: the expired row and the folder the host may not open were dropped.
          expect(terminals.hasSessions()).toBe(true);
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toMatchObject([
            { id: "saved-1", cwd: real, attached: false, exited: false },
          ]);
          // The saved scrollback replays to its owner, from the saved seq.
          const attached = yield* terminals.area(socket("a"), "terminal.attach", { id: "saved-1", afterSeq: 0 });
          expect(attached).toMatchObject({ id: "saved-1", truncated: true, fromSeq: 6 });
          const replayed = events
            .filter((e): e is Extract<TerminalEvent, { type: "terminal" }> => e.type === "terminal" && e.id === "saved-1" && e.replay === true)
            .map((e) => e.data)
            .join("");
          expect(replayed).toContain("hello from-before");
          // A fresh open with the same clientTerminalId takes the restored terminal over, keeping its id.
          const opened = yield* terminals.area(socket("a"), "terminal.open", {
            cwd: real,
            cols: 80,
            rows: 24,
            clientTerminalId: "ctid-1",
          });
          expect(opened).toMatchObject({ id: "saved-1" });
          // A second restore before the commit adds nothing: the live terminals guard the rows.
          yield* terminals.restoreSaved;
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toHaveLength(1);
          // The rows stay saved until the restored terminals are known to be served.
          expect(stored.rows).toHaveLength(3);
          terminals.commitSaved();
          expect(stored.rows).toHaveLength(0);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a restored terminal nobody claims is ended at its hard deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const real = realpathSync.native(dir);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const now = Date.now();
          const row: SavedTerminal = {
            id: "saved-1",
            ownerKey: "direct:a",
            clientTerminalId: null,
            cwd: real,
            cols: 80,
            rows: 24,
            seq: 0,
            ring: [],
            partialFront: false,
            createdAt: now,
            lastActivityAt: now,
            savedAt: now - 300,
          };
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            detachedTtlMs: 400,
            publish: () => Effect.void,
            saved: { write: () => undefined, read: () => [row], clear: () => undefined },
          });
          yield* terminals.restoreSaved;
          expect(terminals.hasSessions()).toBe(true);
          // The deadline is savedAt + ttl, not extended by whatever the respawned shell writes.
          yield* waitFor(() => !terminals.hasSessions());
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toEqual([]);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a terminal survives a host restart through the store: saved at the stop, respawned at the next start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-"));
  const data = mkdtempSync(join(tmpdir(), "terminal-data-"));
  const real = realpathSync.native(dir);
  const written: SavedTerminal[][] = [];
  const db = Db.open(join(data, "state.sqlite"));
  const port = {
    write: (rows: readonly SavedTerminal[]) => {
      written.push([...rows]);
      db.saveSavedTerminals(rows);
    },
    read: () => db.readSavedTerminals(),
    clear: () => db.clearSavedTerminals(),
  };
  try {
    // The first host: a shell runs, writes, and is saved on the way out.
    let id = "";
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events: TerminalEvent[] = [];
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: (event) => Effect.sync(() => events.push(event)),
            saved: port,
          });
          id = yield* terminals.openCommand(socket("a"), {
            cwd: real,
            program: process.execPath,
            args: ["-e", "process.stdout.write('before-restart');setInterval(()=>{},1000)"],
            cols: 80,
            rows: 24,
          });
          yield* waitFor(() => events.some((e) => e.type === "terminal" && e.data.includes("before-restart")));
          terminals.snapshot();
        }),
      ),
    );
    expect(written).toHaveLength(1);
    expect(written[0]!.map((row) => row.id)).toEqual([id]);
    expect(written[0]![0]!.ring.map((chunk) => chunk.data).join("")).toContain("before-restart");

    // The next host: the saved terminal is respawned with its id and scrollback.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events: TerminalEvent[] = [];
          const terminals = yield* createTerminals({
            allows: () => true,
            shell: () => process.execPath,
            env: () => ({ HOME: dir, USERPROFILE: dir }),
            publish: (event) => Effect.sync(() => events.push(event)),
            saved: port,
          });
          yield* terminals.restoreSaved;
          expect(terminals.hasSessions()).toBe(true);
          expect(yield* terminals.area(socket("a"), "terminal.list", {})).toMatchObject([{ id, attached: false, exited: false }]);
          const attached = yield* terminals.area(socket("a"), "terminal.attach", { id, afterSeq: 0 });
          expect(attached).toMatchObject({ id, truncated: false, fromSeq: 1 });
          const replayed = events
            .filter((e): e is Extract<TerminalEvent, { type: "terminal" }> => e.type === "terminal" && e.id === id && e.replay === true)
            .map((e) => e.data)
            .join("");
          expect(replayed).toContain("before-restart");
          // The rows stay saved until the restored terminal is known to be served.
          expect(db.readSavedTerminals()).toHaveLength(1);
          terminals.commitSaved();
          expect(db.readSavedTerminals()).toEqual([]);
        }),
      ),
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
}, 60_000);
