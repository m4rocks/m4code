/** What only the Windows block has to get right. `write-block.test.ts` has what holds on every system. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { commandLine, quoted, unholdable, unpacked, wxcExec } from "./write-block-windows.ts";
import { type BlockRequest, blockWrites, canBlockWrites, NO_FILES } from "./write-block.ts";

const made: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  const app = folder("app");
  vi.stubEnv("APPDATA", join(app, "Roaming"));
  vi.stubEnv("LOCALAPPDATA", join(app, "Local"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const undo of made.splice(0).reverse()) await undo();
});

function folder(name: string): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), `m4code-win-${name}-`)));
  made.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return path;
}

interface Ran {
  code: number | null;
  out: string;
  err: string;
}

/** A project, a folder outside it and a data folder, and Node held to the project. */
function place(rest: Partial<BlockRequest> = {}) {
  const root = folder("block");
  const [project, outside, data] = [rest.project ?? join(root, "project"), join(root, "outside"), rest.data ?? join(root, "data")];
  for (const path of [project, outside, data]) if (!existsSync(path)) mkdirSync(path, { recursive: true });
  const scope = Scope.makeUnsafe();
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const block = Effect.runSync(Scope.provide(blockWrites({ repository: null, files: NO_FILES, ...rest, project, data }), scope));
  made.push(close);
  const wrap = (program: string, args: string[]) => Effect.runSync(block.wrap({ program, args, env: { ...process.env, ...block.env }, cwd: project }));
  const start = (program: string, ...args: string[]): Ran => {
    const how = wrap(program, args);
    const done = spawnSync(how.program, how.args, { cwd: how.cwd, env: how.env, encoding: "utf8", maxBuffer: 1 << 26, timeout: 60_000 });
    return { code: done.status, out: done.stdout.trim(), err: done.stderr };
  };
  /** Which of these a program there manages. `args` are `a` in them. */
  const tries = (attempts: string[], ...args: string[]): Record<string, boolean> => {
    const script = `const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path"), a = process.argv.slice(1);
const done = {};
for (const attempt of ${JSON.stringify(attempts)}) { try { eval(attempt); done[attempt] = true; } catch { done[attempt] = false; } }
console.log(JSON.stringify(done));`;
    const ran = start(process.execPath, "-e", script, ...args);
    if (ran.code !== 0) throw new Error(ran.err || ran.out);
    return JSON.parse(ran.out) as Record<string, boolean>;
  };
  return { root, project, outside, data, block, close, wrap, start, tries };
}

const all = (attempts: string[], ok: boolean) => Object.fromEntries(attempts.map((attempt) => [attempt, ok]));
const pins = (at: string) => readdirSync(at).filter((name) => name.startsWith(".m4code-hold-"));

test("quotes an argument as Windows programs read it", () => {
  expect([quoted("a"), quoted(""), quoted("a b"), quoted('say "hi"'), quoted("C:\\dir\\"), quoted("C:\\a dir\\"), quoted('a\\"b')]).toEqual([
    "a",
    '""',
    '"a b"',
    '"say \\"hi\\""',
    "C:\\dir\\",
    '"C:\\a dir\\\\"',
    '"a\\\\\\"b"',
  ]);
  expect(() => quoted("a\0b")).toThrow("NUL");
});

test("holds only local NTFS and ReFS drives", () => {
  const drive = (type: string, format: string) => ({ root: "X:\\", type, format });
  expect([drive("Fixed", "NTFS"), drive("Fixed", "ReFS")].map((found) => unholdable("X:\\p", found))).toEqual([null, null]);
  for (const [path, found] of [["X:\\p", drive("Fixed", "FAT32")], ["X:\\p", drive("Removable", "NTFS")], ["X:\\p", drive("Network", "NTFS")], ["\\\\server\\share\\p", drive("Fixed", "NTFS")], ["X:\\p", undefined]] as const) {
    expect(unholdable(path, found), `${path} ${found?.type} ${found?.format}`).not.toBeNull();
  }
});

test("starts wxc-exec from beside the app's archive", () => {
  expect(unpacked("C:\\m\\resources\\app.asar\\node_modules\\x.exe")).toBe("C:\\m\\resources\\app.asar.unpacked\\node_modules\\x.exe");
  expect(unpacked("C:\\m\\app.asar.unpacked\\x.exe")).toBe("C:\\m\\app.asar.unpacked\\x.exe");
});

describe.skipIf(process.platform !== "win32" || !canBlockWrites())("the block on Windows", () => {
  test("hands a program its arguments as given, also through a batch file", () => {
    const { project, start } = place();
    const echo = join(project, "echo.mjs");
    writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2)))");
    const args = ["two words", 'say "hi"', "100% %PATH%", "ends in \\", "a dir\\", "naïve ✓ 漢字", "a&b|c>d^e", ""];
    const direct = start(process.execPath, echo, ...args, "x".repeat(20 * 1024));
    expect(JSON.parse(direct.out)).toEqual([...args, "x".repeat(20 * 1024)]);
    const batch = join(project, "a batch.cmd");
    writeFileSync(batch, `@"${process.execPath}" "${echo}" %*\r\n`);
    expect(JSON.parse(start(batch, ...args).out)).toEqual(args);
    // A bare name is looked up here, not in the project first.
    expect(commandLine("node", [], { Path: join(process.execPath, "..") }).toLowerCase()).toBe(quoted(process.execPath).toLowerCase());
  });

  test("carries stdin and stdout over pipes, ends input, and passes the exit code", async () => {
    const { project, wrap } = place();
    const script = join(project, "lines.mjs");
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => console.log(line));
lines.on("close", () => { process.exitCode = 7; });`,
    );
    const how = wrap(process.execPath, [script]);
    const child = spawn(how.program, how.args, { cwd: how.cwd, env: how.env });
    const sent = ["a", "é".repeat(3_000_000), "b"].map((text, id) => JSON.stringify({ id, text }));
    let out = "";
    let next = 0;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      // Each answer is waited for, so nothing rides on the input ending.
      if (out.split("\n").length - 1 <= next) return;
      next++;
      if (next < sent.length) child.stdin.write(`${sent[next]}\n`);
      else child.stdin.end();
    });
    child.stdin.write(`${sent[0]}\n`);
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(7);
    expect(out.split("\n").slice(0, -1)).toEqual(sent);
  });

  test("ends everything inside when wxc-exec is killed", async () => {
    const { project, wrap } = place();
    const beat = join(project, "beat.mjs");
    writeFileSync(beat, `import { appendFileSync } from "node:fs"; setInterval(() => appendFileSync("beat", "."), 50);`);
    writeFileSync(join(project, "tree.mjs"), `import { spawn } from "node:child_process";
spawn(process.execPath, ["beat.mjs"], { detached: true, stdio: "ignore" }).unref(); console.log("up"); setInterval(() => {}, 1000);`);
    const how = wrap(process.execPath, ["tree.mjs"]);
    const child = spawn(how.program, how.args, { cwd: how.cwd, env: how.env });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    await vi.waitFor(() => expect(existsSync(join(project, "beat"))).toBe(true), { timeout: 10_000 });
    child.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const size = () => readFileSync(join(project, "beat")).length;
    const before = size();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(size()).toBe(before);
  });

  test("keeps settings that are not there yet, however deep", () => {
    const state = folder("state");
    const settings = join(state, "missing", "deeper", "settings.json");
    const { tries } = place({ files: { state: [state], settings: [settings] } });
    const no = ["fs.mkdirSync(path.dirname(a[0]), { recursive: true }); fs.writeFileSync(a[0], 'x')"];
    expect(tries(no, settings)).toEqual(all(no, false));
  });

  test("won't have a folder above a protected one renamed, by this session or another", async () => {
    const project = folder("project");
    mkdirSync(join(project, ".git", "hooks"), { recursive: true });
    const held = place({ project, repository: join(project, ".git") });
    expect(pins(join(project, ".git"))).toHaveLength(1);
    const no = [
      'fs.renameSync(".git", "moved"); fs.mkdirSync(".git/hooks", { recursive: true }); fs.writeFileSync(".git/hooks/h", "x")',
      'fs.writeFileSync(".git/hooks/h", "x")',
      'fs.rmdirSync(".git/hooks")',
      'fs.rmSync(".git/" + fs.readdirSync(".git").find((name) => name.startsWith(".m4code-hold")))',
    ];
    expect(held.tries(no)).toEqual(all(no, false));
    // Another session has no rule for the first one's pin, and still can't remove it.
    const other = place({ project });
    const remove = 'for (const name of fs.readdirSync(".git")) if (name.startsWith(".m4code-hold")) fs.rmSync(".git/" + name)';
    expect(other.tries([remove, 'fs.renameSync(".git", "moved")'])).toEqual({ [remove]: false, 'fs.renameSync(".git", "moved")': false });
    await other.close();
    await held.close();
    expect(pins(join(project, ".git"))).toEqual([]);
  });

  test("removes what a host that is gone held folders with", () => {
    const project = folder("project");
    mkdirSync(join(project, ".git"));
    const stale = join(project, ".git", `.m4code-hold-${spawnSync(process.execPath, ["-e", ""]).pid}-0123abcd`);
    writeFileSync(stale, "");
    place({ project, repository: join(project, ".git") });
    expect(existsSync(stale)).toBe(false);
  });

  test("refuses to start where a protected link could be swapped, and keeps links inside a protected folder", () => {
    const [state, elsewhere] = [folder("state"), folder("elsewhere")];
    symlinkSync(elsewhere, join(state, "skills"), "junction");
    expect(() => place({ files: { state: [state], settings: [join(state, "skills")] } })).toThrow("is a link");
    expect(() => place({ files: { state: [state], settings: [join(state, "skills", "mine")] } })).toThrow("is a link");
    const rules = join(state, "rules");
    mkdirSync(rules);
    symlinkSync(elsewhere, join(rules, "one"), "junction");
    const { tries } = place({ files: { state: [state], settings: [rules] } });
    const no = ["fs.rmdirSync(path.join(a[0], 'one'))", "fs.writeFileSync(path.join(a[0], 'one', 'x'), 'x')"];
    expect(tries(no, rules)).toEqual(all(no, false));
  });

  test("won't follow a link a program put in place of a folder it was given", async () => {
    const [state, elsewhere] = [folder("state"), folder("elsewhere")];
    const own = join(state, "own");
    mkdirSync(own);
    const files = { state: [own], settings: [] };
    const first = place({ files });
    // A junction it can't make; a symlink it can, where Developer Mode allows them.
    const swap = "fs.rmdirSync(a[0]); fs.symlinkSync(a[1], a[0], 'dir')";
    const junction = "fs.symlinkSync(a[1], a[0] + '-j', 'junction')";
    const done = first.tries([junction, swap], own, elsewhere);
    expect(done[junction]).toBe(false);
    if (!done[swap]) return;
    // Also for what is already readied, as a check is while its agent runs.
    expect(() => first.wrap(process.execPath, [])).toThrow("could have put there");
    await first.close();
    expect(() => place({ files })).toThrow("could have put there");
    const cached = place({ files: { state: [{ prefix: own }], settings: [] } });
    expect(cached.tries(["fs.writeFileSync(path.join(a[0], 'x'), 'x')"], elsewhere)).toEqual({ "fs.writeFileSync(path.join(a[0], 'x'), 'x')": false });
  });

  test("follows the user's own junction to an agent's folder, but none moved where a program may write", () => {
    const [at, elsewhere] = [folder("state"), folder("elsewhere")];
    const linked = join(at, "linked");
    symlinkSync(elsewhere, linked, "junction");
    const write = "fs.writeFileSync(path.join(a[0], 'x'), 'x')";
    expect(place({ files: { state: [linked], settings: [] } }).tries([write], linked)).toEqual({ [write]: true });
    const project = folder("project");
    symlinkSync(elsewhere, join(project, "moved"), "junction");
    expect(() => place({ project, files: { state: [join(project, "moved")], settings: [] } })).toThrow("could have put there");
  });

  test("hides the credentials by any name, also ones written after the start", () => {
    const root = folder("data");
    const data = join(root, "data");
    mkdirSync(data);
    writeFileSync(join(data, "host.json"), "secret");
    const { project, wrap, tries } = place({ data });
    writeFileSync(join(data, "state.sqlite-wal"), "secret");
    const share = `\\\\localhost\\${data[0]}$${data.slice(2)}`;
    const no = [
      "fs.readFileSync(path.join(a[0], 'state.sqlite-wal'))",
      "fs.readFileSync(path.join(a[0].toUpperCase(), 'HOST.JSON'))",
      "fs.readFileSync('\\\\\\\\?\\\\' + path.join(a[0], 'host.json'))",
      "fs.readFileSync(path.join(a[1], 'host.json'))",
      "fs.symlinkSync(a[0], 'junction', 'junction'); fs.readFileSync('junction/host.json')",
      "fs.linkSync(path.join(a[0], 'host.json'), 'hard'); fs.readFileSync('hard')",
      "fs.renameSync(a[0], a[0] + '2')",
    ];
    expect(tries(no, data, share)).toEqual(all(no, false));
    // The policy holds the whole environment, so it is as secret.
    const how = wrap(process.execPath, ["-e", ""]);
    const policy = how.args[1]!;
    expect(readFileSync(policy, "utf8")).toContain("commandLine");
    const read = ["fs.readFileSync(a[0])", "fs.readdirSync(path.dirname(a[0]))"];
    expect(tries(read, policy)).toEqual(all(read, false));
    expect(existsSync(project)).toBe(true);
  });

  test("leaves outbound network open, shuts the clipboard and input, and points tools at the data folder", () => {
    const { data, block, wrap, start } = place();
    const policy = JSON.parse(readFileSync(wrap(process.execPath, []).args[1]!, "utf8")) as Record<string, unknown>;
    // Neither shows from inside without reaching out to the internet, or into the user's clipboard.
    expect(policy).toMatchObject({ containment: "processcontainer", network: { egress: { default: "allow" } }, ui: { clipboard: "none", injection: false } });
    expect(block.env["M4CODE_DATA_DIR"]).toBe(data);
    expect(start(process.execPath, "-p", "process.env.M4CODE_DATA_DIR").out).toBe(data);
  });

  test("removes its policies when it closes", async () => {
    const { data, wrap, close } = place();
    wrap(process.execPath, []);
    expect(readdirSync(join(data, "blocks"))).toHaveLength(1);
    await close();
    expect(readdirSync(join(data, "blocks"))).toEqual([]);
  });

  test("holds a project that is the home of the data folder", () => {
    const project = folder("home");
    const data = join(project, "app", "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "host.json"), "secret");
    const { tries } = place({ project, data });
    const no = ["fs.readFileSync('app/data/host.json')", "fs.renameSync('app', 'moved')", "fs.renameSync('app/data', 'app/moved')"];
    expect(tries([...no, "fs.writeFileSync('app/other', 'x')"])).toEqual({ ...all(no, false), "fs.writeFileSync('app/other', 'x')": true });
  });

  test("grants the names an agent uses beside a file, and no others in that folder", () => {
    const at = folder("agent");
    writeFileSync(join(at, ".agent.json"), "{}");
    writeFileSync(join(at, ".agent.json.old"), "{}");
    const { tries } = place({ files: { state: [{ prefix: join(at, ".agent.json") }], settings: [] } });
    const yes = ["fs.writeFileSync(path.join(a[0], '.agent.json'), 'x')", "fs.writeFileSync(path.join(a[0], '.agent.json.old'), 'x')", "fs.mkdirSync(path.join(a[0], '.agent.json.lock'))", "fs.writeFileSync(path.join(a[0], '.agent.json.backup'), 'x')"];
    const no = ["fs.writeFileSync(path.join(a[0], 'other'), 'x')", "fs.writeFileSync(path.join(a[0], '.agent.json.tmp.1'), 'x')"];
    expect(tries([...yes, ...no], at)).toEqual({ ...all(yes, true), ...all(no, false) });
  });

  test("lets package managers keep their caches, where they are without the block", () => {
    for (const name of Object.keys(process.env)) if (/^(npm_config_cache|pip_cache_dir)$/i.test(name)) vi.stubEnv(name, undefined);
    const { block, tries } = place();
    expect(block.env["npm_config_cache"]).toBe(join(process.env["LOCALAPPDATA"]!, "npm-cache"));
    const yes = ["fs.writeFileSync(path.join(process.env.npm_config_cache, 'x'), 'x')", "fs.writeFileSync(path.join(process.env.PIP_CACHE_DIR, 'x'), 'x')"];
    expect(tries(yes)).toEqual(all(yes, true));
  });

  test("refuses a project on a share, or a whole drive", () => {
    const local = folder("share");
    expect(() => place({ project: `\\\\localhost\\${local[0]}$${local.slice(2)}` })).toThrow("network share");
    expect(() => place({ project: "C:\\" })).toThrow("whole drive");
  });

  test("leaves the network and this computer's servers open", async () => {
    const server = httpServer((_, answer) => answer.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    made.push(() => void server.close());
    const { wrap } = place();
    const { port } = server.address() as { port: number };
    const how = wrap(process.execPath, ["-e", `fetch("http://127.0.0.1:${port}").then((answer) => answer.text()).then(console.log)`]);
    const child = spawn(how.program, how.args, { cwd: how.cwd, env: how.env });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    await new Promise((resolve) => child.on("close", resolve));
    expect(out.trim()).toBe("ok");
  });

  test("gets no program outside it to write: registry, tasks, services, WMI, processes, pipes", async () => {
    const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const pipe = `\\\\.\\pipe\\m4code-block-${process.pid}`;
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(pipe, resolve));
    const key = `HKCU\\Software\\m4code-block-test-${process.pid}`;
    made.push(() => {
      victim.kill();
      server.close();
      spawnSync("reg", ["delete", key, "/f"]);
    });
    const { outside, tries, start } = place();
    const marker = join(outside, "made");
    const run = (command: string) => `cp.execSync(${JSON.stringify(command)}, { stdio: "ignore", timeout: 30000 })`;
    const no = [
      run(`reg add ${key} /v a /d b /f`),
      run(`schtasks /create /tn m4code-block-test-${process.pid} /tr calc /sc once /st 23:59 /f`),
      run("sc create m4codeblocktest binPath= calc"),
      run(`powershell -NoProfile -Command "$ErrorActionPreference='Stop'; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='cmd /c echo x'}"`),
      "process.kill(Number(a[0]))",
      "process._debugProcess(Number(a[0]))",
    ];
    expect(tries(no, String(victim.pid))).toEqual(all(no, false));
    const connect = start(process.execPath, "-e", `require("node:net").connect(process.argv[1]).on("connect", () => process.exit(0)).on("error", () => process.exit(3))`, pipe);
    expect(connect.code).toBe(3);
    // These report no failure; what matters is that nothing outside did it for them.
    start("powershell", "-NoProfile", "-Command", `(New-Object -ComObject Shell.Application).ShellExecute('cmd', '/c echo x> "${marker}"', '', 'open', 0); Start-Sleep 2`);
    expect(existsSync(marker)).toBe(false);
    expect(victim.exitCode).toBeNull();
    expect(() => execFileSync("reg", ["query", key], { stdio: "ignore" })).toThrow();
  });

  test("finds wxc-exec", () => expect(wxcExec()).toMatch(/wxc-exec\.exe$/));

  test("can't add a hard link to an outside file and write through it", () => {
    const { outside, tries } = place();
    writeFileSync(join(outside, "kept"), "kept");
    mkdirSync(join(outside, "sub"));
    linkSync(join(outside, "kept"), join(outside, "sub", "also"));
    const no = ["fs.linkSync(path.join(a[0], 'kept'), 'mine')", "fs.writeFileSync(path.join(a[0], 'kept') + ':stream', 'x')"];
    expect(tries(no, outside)).toEqual(all(no, false));
  });

  test("a project inside an agent's settings folder can be worked on without opening siblings", () => {
    const state = folder("state");
    const skills = join(state, "skills");
    const mine = join(skills, "mine");
    const other = join(skills, "other");
    mkdirSync(mine, { recursive: true });
    mkdirSync(other, { recursive: true });
    const { tries } = place({ project: mine, files: { state: [state], settings: [skills] } });
    const yes = "fs.writeFileSync(path.join(a[0], 'SKILL.md'), 'ok')";
    const no = "fs.writeFileSync(path.join(a[1], 'SKILL.md'), 'no')";
    expect(tries([yes, no], mine, other)).toEqual({ [yes]: true, [no]: false });
  });

  test("a missing single-file config prefix is not created as a directory", () => {
    const home = folder("home");
    const config = join(home, ".claude.json");
    place({ files: { state: [{ prefix: config }], settings: [] } });
    expect(existsSync(config)).toBe(false);
  });
});
