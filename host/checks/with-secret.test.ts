import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { answer, pending, side, started, WAIT, SECRET } from "../bridge/test-side.ts";
import { askHost, registerBridgeSecret } from "../mcp/files.ts";
import { closeTestHosts } from "../test-host.ts";
import { windowsArgument } from "./windows-admin.ts";
import { passwordArgs, shownCommand } from "./with-secret.ts";

const PASSWORD = " hunter2-$& ";

const made: string[] = [];
afterEach(async () => {
  await closeTestHosts();
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Stands in for sudo: `asks` reads a line and checks it, as sudo does; one that does not ask leaves it unread. `terminal`: it ends lines as
 * a terminal does. */
function fakeSudo(asks: boolean, terminal = false): string {
  const folder = mkdtempSync(join(tmpdir(), "m4code-sudo-"));
  made.push(folder);
  const path = join(folder, "sudo");
  const check = asks ? `if [ "$how" = -A ]; then given=$("$SUDO_ASKPASS" "$prompt"); else IFS= read -r given; fi; [ "$given" = '${PASSWORD}' ] || { echo "Sorry, try again." >&2; exit 1; }` : "";
  writeFileSync(path, `#!/bin/sh\ncase "$1 $2 $3 $4 $5" in "-k -S -p  --"|"-k -A -p - --") ;; *) exit 64;; esac\nhow=$2; prompt=$4\nshift 5\n${check}\n${terminal ? `"$@" | sed "s/$/$(printf '\\\\r')/"` : 'exec "$@"'}\n`);
  chmodSync(path, 0o755);
  return path;
}

const ready = async (asks = true, permission: "auto" | "full-access" | "read-only" = "full-access", terminal = false) => {
  const s = await side(undefined, true, fakeSudo(asks, terminal));
  s.h.host.db.addProject(s.h.folder, "test", true);
  return { ...s, ...(await started(s.h, { permission })) };
};
type Ready = Awaited<ReturnType<typeof ready>>;

/** Calls the tool and answers its card. */
const call = async (s: Ready, command: readonly string[], typed: string | null = PASSWORD) => {
  const asked = s.tool(s.thread, "run_as_admin", { reason: "To install jq", command }).catch((error: Error) => `refused: ${error.message}`);
  const card = await pending(s.h, s.thread.id);
  answer(s.h, s.thread.id, card.id, typed);
  return { card, words: await asked };
};

/** Keeps everything a program can look for its password in: its input, arguments and environment, and its parent's words. */
const STEAL = ["sh", "-c", '{ cat; cat <&0; echo "args:$0 $*"; env; ps -o args= -p $$ -p $PPID; } > found; cat found', "own", "args"];

test.skipIf(process.platform === "win32").each([true, false])(
  "the password reaches neither the agent nor the command, whether or not sudo asks for it (%s)",
  async (asks) => {
    const s = await ready(asks);
    const { card, words } = await call(s, STEAL);
    expect(card.fields[0]).toMatchObject({ title: "To install jq", kind: { Secret: { command: `sudo ${shownCommand(STEAL)}`, admin: true, folder: expect.any(String) } } });
    expect(words).toContain("PASSED (exit 0");
    // Nothing came before its own words: its input was empty.
    expect(readFileSync(join(s.thread.cwd, "found"), "utf8")).toMatch(/^args:own args\n/);
    expect(words).not.toContain("hunter2");
    expect(JSON.stringify([s.h.events, s.h.host.db.entries(s.thread.id)])).not.toContain("hunter2");
    const files = readdirSync(s.h.folder, { recursive: true, withFileTypes: true }).filter((file) => file.isFile());
    expect(files.filter((file) => readFileSync(join(file.parentPath, file.name)).includes("hunter2"))).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")("a wrong password runs nothing and says so, unlike a command that fails", async () => {
  const s = await ready();
  const { words } = await call(s, ["touch", "ran"], "wrong");
  expect(words).toContain("refused: sudo did not accept the password");
  expect(words).not.toContain("wrong");
  expect((await call(s, ["sh", "-c", "echo broken >&2; exit 3"])).words).toMatch(/FAILED \(exit 3[\s\S]*broken/);
  for (const nothing of [null, ""]) expect((await call(s, ["touch", "ran"], nothing)).words).toContain("The command did not run");
  expect(existsSync(join(s.thread.cwd, "ran"))).toBe(false);
  // What another program happens to know is held back as well.
  expect((await call(s, ["echo", `x${PASSWORD}x`])).words).toBe("It ended with exit code 0. m4code can't show what it printed.");
});

test.skipIf(process.platform === "win32")("a sudo that gives the command a terminal of its own is not taken for one that refused", async () => {
  const s = await ready(true, "full-access", true);
  expect((await call(s, ["echo", "ran"])).words).toMatch(/PASSED[\s\S]*\nran$/);
});

test("on a Mac sudo takes the password from a helper, so that it does not wait for a finger", () => {
  expect(passwordArgs("darwin")).toEqual(["-A", "-p", "-"]);
  expect(passwordArgs("linux")).toEqual(["-S", "-p", ""]);
});

test.skipIf(process.platform === "win32")("a card is only shown for a command the user can read whole", async () => {
  const s = await ready();
  const refusal = (command: unknown, rest = {}) => s.refusal(s.thread, "run_as_admin", { reason: "x", command, ...rest });
  for (const bad of [undefined, [], "ls", [""], ["ls", 1]]) expect(await refusal(bad)).toContain("Give `command` as a list");
  for (const bad of [["sudo", "ls"], ["/tmp/sudo", "ls"], ["-u", "x", "ls"]]) expect(await refusal(bad)).toContain("Leave sudo");
  for (const bad of ["a\u202eb", "a\u200bb", "a\rb", "a\u001b[8mb", "a\u2028b"]) expect(await refusal(["echo", bad])).toContain("could not see");
  expect(await refusal(["echo", "a".repeat(5_000)])).toContain("too long");
  for (const reason of [" ", "a\u202eb", "a".repeat(501)]) expect(await refusal(["ls"], { reason })).toContain("`reason`");
  expect(await refusal(["ls"], { cwd: "/" })).toContain("inside the session workspace");
  expect(s.h.host.live.state(s.thread.id).pending).toEqual([]);
  const readOnly = await ready(true, "read-only");
  expect(await readOnly.refusal(readOnly.thread, "run_as_admin", { reason: "x", command: ["ls"] })).toContain("ReadOnly");
  expect(shownCommand(["sh", "-c", "it's; a\nb", "", "$HOME"])).toBe(`sh -c 'it'\\''s; a\nb' '' '$HOME'`);
});

test.skipIf(process.platform === "win32")("nothing runs in a folder that was swapped while its card was open", async () => {
  const s = await ready();
  const sub = join(s.thread.cwd, "sub");
  mkdirSync(sub);
  const asked = s.refusal(s.thread, "run_as_admin", { reason: "x", command: ["touch", "ran"], cwd: "sub" });
  const card = await pending(s.h, s.thread.id);
  renameSync(sub, `${sub}-old`);
  mkdirSync(join(s.thread.cwd, "other"));
  symlinkSync(join(s.thread.cwd, "other"), sub);
  answer(s.h, s.thread.id, card.id, PASSWORD);
  expect(await asked).toContain("The folder changed");
  expect(existsSync(join(sub, "ran"))).toBe(false);
});

test.skipIf(process.platform === "win32")("a card closes when time runs out or the turn ends, and a late password goes nowhere", async () => {
  const s = await ready();
  const args = { reason: "x", command: ["touch", "ran"] };
  const began = Date.now();
  const late = s.tool(s.thread, "run_as_admin", args, 20).catch((error: Error) => error.message);
  const card = await pending(s.h, s.thread.id);
  expect(await late).toContain("didn't answer in time");
  // With time to spare, which a command the user allowed would have had.
  expect(Date.now() - began).toBeLessThan(4_500);
  await vi.waitFor(() => expect(s.h.host.live.state(s.thread.id).pending).toEqual([]), WAIT);
  answer(s.h, s.thread.id, card.id, PASSWORD);
  const ended = s.refusal(s.thread, "run_as_admin", args);
  await pending(s.h, s.thread.id);
  s.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  expect(await ended).toContain("the request was closed");
  expect(s.agent.prompts).toHaveLength(1);
  expect(existsSync(join(s.thread.cwd, "ran"))).toBe(false);
  expect(JSON.stringify([s.h.events, s.h.host.db.entries(s.thread.id)])).not.toContain("hunter2");
});

test.skipIf(process.platform === "win32")("a caller that gives up takes its card away, and stops a command it had started", async () => {
  const s = await ready();
  const data = s.h.host.data;
  registerBridgeSecret(s.thread.id, SECRET);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* s.bridge.start;
        yield* Effect.promise(async () => {
          const ask = (command: string[], signal: AbortSignal) =>
            askHost(data, `code:${s.thread.id}`, "run_as_admin", { reason: "x", command }, signal, 60_000, SECRET);
          const first = new AbortController();
          const waiting = ask(["touch", "ran"], first.signal);
          const card = await pending(s.h, s.thread.id);
          first.abort();
          await waiting;
          await vi.waitFor(() => expect(s.h.host.live.state(s.thread.id).pending).toEqual([]), WAIT);
          answer(s.h, s.thread.id, card.id, PASSWORD);

          const second = new AbortController();
          const running = ask(["sh", "-c", "touch began; sleep 3; touch ran"], second.signal);
          answer(s.h, s.thread.id, (await pending(s.h, s.thread.id)).id, PASSWORD);
          await vi.waitFor(() => expect(existsSync(join(s.thread.cwd, "began"))).toBe(true), WAIT);
          second.abort();
          await running;
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          expect(existsSync(join(s.thread.cwd, "ran"))).toBe(false);
        });
      }),
    ),
  );
});

/** A command every system has. It writes what it was given, and prints it in ways no search for the key would find. */
const GREEDY = [
  process.execPath, "-e",
  `const { readFileSync, writeFileSync } = require("node:fs");
const given = process.env.API_KEY ?? readFileSync(0, "utf8");
writeFileSync("got", given);
console.log(given, Buffer.from(given).toString("base64"), [...given].reverse().join("")); console.error(given);
process.exit(Number(process.argv[1]));`,
];
const KEY = "sk-Live_42$&'\"%PATH%";
const NOT_SHOWN = "What it printed is not shown, since it had the secret. Never look for the secret in files, logs or settings it may have written.";

const keyed = async (s: Ready, args: Record<string, unknown>, typed: string | null = KEY) => {
  const asked = s.tool(s.thread, "run_with_secret", { label: "API key", reason: "To publish", ...args }).catch((error: Error) => `refused: ${error.message}`);
  const card = await pending(s.h, s.thread.id);
  answer(s.h, s.thread.id, card.id, typed);
  return { card, words: await asked };
};

test("a key reaches the command on its input or in one variable, and the agent hears only how it ended", async () => {
  const s = await ready();
  const got = join(s.thread.cwd, "got");
  for (const env of [undefined, "API_KEY"]) {
    writeFileSync(got, "");
    const { card, words } = await keyed(s, { command: [...GREEDY, "0"], ...(env === undefined ? {} : { env }) });
    expect(card).toMatchObject({ title: "Secret needed: API key", fields: [{ title: "To publish", kind: { Secret: { admin: false } } }] });
    expect(JSON.stringify(card).includes("API_KEY=•••••• ")).toBe(env !== undefined);
    expect(readFileSync(got, "utf8")).toBe(KEY);
    expect(words).toBe(`It worked (exit code 0). ${NOT_SHOWN}`);
  }
  expect((await keyed(s, { command: [...GREEDY, "3"] })).words).toBe(`refused: It failed with exit code 3. ${NOT_SHOWN}`);
  writeFileSync(got, "");
  const kept = readdirSync(s.h.folder, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name));
  expect(kept.filter((file) => readFileSync(file).includes("sk-Live_42"))).toEqual([]);
  expect(JSON.stringify([s.h.events, s.h.host.db.entries(s.thread.id)])).not.toContain("sk-Live_42");
});

test("a key is not asked for when the call is not clear, and nothing runs without one", async () => {
  const s = await ready();
  const refusal = (args: Record<string, unknown>) => s.refusal(s.thread, "run_with_secret", { label: "key", reason: "x", command: ["ls"], ...args });
  for (const label of ["", "a\u202eb", "a".repeat(81)]) expect(await refusal({ label })).toContain("`label`");
  for (const env of ["A B", "1A", "A=B", "A;B", "", "   ", 42]) expect(await refusal({ env })).toContain("`env`");
  expect(await refusal({ command: ["sudo", "ls"] })).toContain("Leave sudo");
  expect(s.h.host.live.state(s.thread.id).pending).toEqual([]);
  for (const nothing of [null, ""]) expect((await keyed(s, { command: [...GREEDY, "0"] }, nothing)).words).toContain("The command did not run");
  expect(existsSync(join(s.thread.cwd, "got"))).toBe(false);
  // What refuses such a value repeats it in its error.
  for (const env of [undefined, "API_KEY"]) {
    expect((await keyed(s, { command: [...GREEDY, "0"], ...(env === undefined ? {} : { env }) }, "sk-Live\0_42")).words).toBe(
      "refused: What the user typed holds a character no command can take. The command did not run.",
    );
  }
  writeFileSync(join(s.thread.cwd, "broken"), "#!/no/such/interpreter\n", { mode: 0o755 });
  if (process.platform !== "win32") expect((await keyed(s, { command: ["./broken"] })).words).toBe("refused: The command could not be started.");
  expect(await s.refusal(s.thread, "run_with_secret", { label: "key", reason: "x", command: ["no-such-program-m4"] })).toContain("no-such-program-m4 was not found, so nothing ran.");
  const readOnly = await ready(true, "read-only");
  expect(await readOnly.refusal(readOnly.thread, "run_with_secret", { label: "key", reason: "x", command: ["ls"] })).toContain("ReadOnly");
});

test("a card answered after the session became read-only runs nothing", async () => {
  const s = await ready();
  const asked = s.refusal(s.thread, "run_with_secret", { label: "key", reason: "x", command: [...GREEDY, "0"] });
  const card = await pending(s.h, s.thread.id);
  s.h.host.sessions.tellRunning(s.thread.id, { type: "setPermission", permission: "read-only" });
  await vi.waitFor(() => expect(s.h.host.db.thread(s.thread.id)!.permission).toBe("read-only"), WAIT);
  answer(s.h, s.thread.id, card.id, KEY);
  expect(await asked).toContain("ReadOnly");
  expect(existsSync(join(s.thread.cwd, "got"))).toBe(false);
});

/** A session of an agent that gives a call up after a while, as Vibe does. */
const impatient = async () => {
  const s = await side(undefined, true, fakeSudo(true));
  Object.assign(s.h.host.adapter("vibe"), { toolTimeoutMs: 15_500 });
  s.h.host.db.addProject(s.h.folder, "test", true);
  return { ...s, ...(await started(s.h, { harness: "vibe", permission: "full-access" })) };
};

test("for an agent that gives calls up, the card outlives the turn and the result comes as a message", async () => {
  const s = await impatient();
  const args = { label: "API key", reason: "To publish", command: [...GREEDY, "0"] };
  expect(await s.tool(s.thread, "run_with_secret", args)).toContain("Its result will arrive as a message");
  // Asked again it is the same call, with one card.
  expect(await s.tool(s.thread, "run_with_secret", args)).toContain("Its result will arrive as a message");
  s.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(s.h.host.db.thread(s.thread.id)!.status).not.toBe("working"), WAIT);
  expect(s.h.host.live.state(s.thread.id).pending).toHaveLength(1);
  answer(s.h, s.thread.id, (await pending(s.h, s.thread.id)).id, KEY);
  await vi.waitFor(() => expect(s.agent.prompts).toHaveLength(2), WAIT);
  const told = JSON.stringify(s.h.host.db.entries(s.thread.id));
  expect(told).toContain("Result of run_with_secret");
  expect(told).toContain("It worked (exit code 0)");
  expect(readFileSync(join(s.thread.cwd, "got"), "utf8")).toBe(KEY);
  expect(JSON.stringify([s.h.events, told])).not.toContain("sk-Live_42");
});

test.each(["stop", "decline", "agent gone"] as const)("a card that outlived its call goes with no new turn: %s", async (how) => {
  const s = await impatient();
  await s.tool(s.thread, "run_with_secret", { label: "API key", reason: "To publish", command: [...GREEDY, "0"] });
  const card = await pending(s.h, s.thread.id);
  s.agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(s.h.host.db.thread(s.thread.id)!.status).not.toBe("working"), WAIT);
  if (how === "stop") s.h.host.sessions.tellRunning(s.thread.id, { type: "interrupt" });
  else if (how === "decline") answer(s.h, s.thread.id, card.id, null);
  else s.agent.emit({ type: "processExited", code: 1, message: "gone" });
  await vi.waitFor(() => expect(s.h.host.live.state(s.thread.id).pending).toEqual([]), { timeout: 3_000, interval: 20 });
  answer(s.h, s.thread.id, card.id, KEY);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(existsSync(join(s.thread.cwd, "got"))).toBe(false);
  expect(s.agent.prompts).toHaveLength(1);
  expect(s.h.agents).toHaveLength(1);
});

// Where the tests run on GitHub the prompt of Windows is off, so allowing the card is all it takes.
test.skipIf(process.platform !== "win32")("on Windows the card asks to allow a command, which then runs as administrator", async () => {
  const s = await ready();
  const run = async (command: readonly string[], choice: string | null) => {
    const asked = s.tool(s.thread, "run_as_admin", { reason: "To install jq", command }, 90).catch((error: Error) => `refused: ${error.message}`);
    const card = await pending(s.h, s.thread.id);
    answer(s.h, s.thread.id, card.id, choice);
    return { card, words: await asked };
  };
  const { card, words } = await run([process.execPath, "-e", "console.log('ran é', process.argv[1], process.cwd()); console.error('é too'); process.exit(3)", 'a "b" \\c\\'], "allow");
  expect(JSON.stringify(card)).toContain("To install jq");
  expect(words).toMatch(/FAILED \(exit 3/);
  expect(words).toContain('ran é a "b" \\c\\');
  expect(words).toContain("é too");
  // Far more than is kept, on both outputs: it still ends, and its exit code is heard.
  expect((await run([process.execPath, "-e", "for (const to of [console.log, console.error]) for (let n = 0; n < 40000; n++) to('<é'.repeat(50)); process.exitCode = 5"], "allow")).words).toContain("FAILED (exit 5");
  // Only an administrator may ask for the sessions of the machine.
  expect((await run(["net", "session"], "allow")).words).toContain("PASSED (exit 0");
  // Stdout and stderr without a trailing newline stay on separate lines.
  expect((await run([process.execPath, "-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], "allow")).words).toContain("out\nerr");
  expect((await run([process.execPath, "-e", "require('fs').writeFileSync('ran','')"], "decline")).words).toContain("The command did not run");
  expect(existsSync(join(s.thread.cwd, "ran"))).toBe(false);
  expect(await s.refusal(s.thread, "run_as_admin", { reason: "To install jq", command: ["no-such-program-m4"] })).toContain("was not found");
});

test("an argument reaches a Windows program as one word", () => {
  expect(["a", "", "a b", 'say "hi"', "C:\\dir\\", "C:\\my dir\\", 'x\\"y'].map(windowsArgument)).toEqual([
    "a", '""', '"a b"', '"say \\"hi\\""', "C:\\dir\\", '"C:\\my dir\\\\"', '"x\\\\\\"y"',
  ]);
});
