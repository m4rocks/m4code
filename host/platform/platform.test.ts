import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { run, start } from "./command.ts";
import { expandEnv, openInEditor } from "./editor.ts";
import { ensureLoginPath, findExecutable, pathBetweenMarkers, pathFromShell, rebuiltPath, reloadPath, which } from "./find.ts";
import { gitBranch } from "./git-branch.ts";
import { linkDir, removeDirLink } from "./links.ts";
import { hostName, machineKind } from "./machine.ts";
import { cleanPath, isSameOrUnder, joinPaths, normalize, pathKey, splitPaths } from "./paths.ts";
import { powershellArgs } from "./powershell.ts";
import { appProgram, ownCommand, processRunning, spawnDetached, withoutDeletedMark } from "./process.ts";
import { defaultShell, prepareChildEnv } from "./shell.ts";
import { wakeCommand, wakeLock } from "./wake-lock.ts";

const WINDOWS = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "m4code platform "));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await new Promise((done) => setTimeout(done, 50));
  }
  return true;
}

describe("paths", () => {
  it("rebuild a PATH with the fresh folders first and keep the rest once", () => {
    const current = ["extra", "shared", "extra"].join(delimiter);
    expect(splitPaths(rebuiltPath(["fresh", "shared", ""], current))).toEqual(["fresh", "shared", "extra"]);
    if (WINDOWS) {
      expect(splitPaths(rebuiltPath(["C:/Tools/Bin"], "c:\\tools\\bin\\"))).toEqual(["C:/Tools/Bin"]);
      expect(splitPaths('"a;b";c')).toEqual(["a;b", "c"]);
      expect(joinPaths(["a;b", "c"])).toBe('"a;b";c');
      expect(joinPaths(['a"'])).toBeNull();
    }
  });

  it("find the shell's PATH between the markers", () => {
    const output = "Welcome!\n<<m4code-path/usr/bin:/opt/toolsm4code-path>>\nbye\n";
    expect(pathBetweenMarkers(output)).toBe("/usr/bin:/opt/tools");
    expect(pathBetweenMarkers("<<m4code-pathm4code-path>>")).toBe("");
    expect(pathBetweenMarkers("no markers")).toBeNull();
    expect(pathBetweenMarkers("<<m4code-path/usr/bin")).toBeNull();
  });

  it("compare containment whatever the separators and trailing slash", () => {
    expect(isSameOrUnder("C:/a/b/c", "C:/a/b")).toBe(true);
    expect(isSameOrUnder("C:/a/b", "C:/a/b/")).toBe(true);
    expect(isSameOrUnder("C:/a/bc", "C:/a/b")).toBe(false);
    expect(pathKey("C:\\A\\b\\")).toBe(WINDOWS ? "c:/a/b" : "C:/A/b");
  });

  it("normalise as Rust's path components did", () => {
    if (!WINDOWS) {
      expect(["/a//b/./c/", "/", "./a/.", "a/../b"].map(normalize)).toEqual(["/a/b/c", "/", "./a", "a/../b"]);
      return;
    }
    expect(["C:/a//b/./c/", "C:\\", "C:", "\\x\\", "./a/.", "a\\..\\b"].map(normalize)).toEqual([
      "C:\\a\\b\\c",
      "C:\\",
      "C:",
      "\\x",
      ".\\a",
      "a\\..\\b",
    ]);
    expect(normalize("\\\\server\\share\\x\\")).toBe("\\\\server\\share\\x");
  });

  it("strip the verbatim prefix only where the path means the same without it", () => {
    if (!WINDOWS) return;
    expect(cleanPath("\\\\?\\C:\\a\\b")).toBe("C:\\a\\b");
    for (const kept of ["\\\\?\\UNC\\s\\x", "\\\\?\\C:\\a\\nul.txt", "\\\\?\\C:\\a.\\b", `\\\\?\\C:\\${"a".repeat(300)}`]) {
      expect(cleanPath(kept)).toBe(kept);
    }
  });
});

describe("programs", () => {
  it("are found on the PATH, and by where they are", async () => {
    const dir = join(root, "bin");
    mkdirSync(dir);
    const file = join(dir, WINDOWS ? "tool.CMD" : "tool");
    writeFileSync(file, "", { mode: 0o755 });
    expect(which("tool", dir)?.toLowerCase()).toBe(file.toLowerCase());
    expect(which(join(dir, "tool"))?.toLowerCase()).toBe(file.toLowerCase());
    expect([which("missing", dir), which("", dir), which("bin", root)]).toEqual([null, null, null]);
    expect(await Effect.runPromise(findExecutable("node"))).not.toBeNull();
    expect(await Effect.runPromise(findExecutable("m4code-no-such-program"))).toBeNull();
  });

  it("see the registry's PATH after a reload", { timeout: 30_000 }, async () => {
    if (!WINDOWS) return;
    const before = process.env["PATH"];
    try {
      process.env["PATH"] = root;
      await Effect.runPromise(reloadPath);
      expect(splitPaths(process.env["PATH"]!).map(pathKey)).toContain(pathKey(`${process.env["SystemRoot"]}\\System32`));
      expect(splitPaths(process.env["PATH"]!)).toContain(root);
    } finally {
      process.env["PATH"] = before;
    }
    await Effect.runPromise(ensureLoginPath);
  });

  it("read a login shell's PATH, and give up on one that does not finish", { timeout: 30_000 }, async () => {
    const fake = (name: string, windows: string, unix: string) => {
      const path = join(root, WINDOWS ? `${name}.cmd` : name);
      writeFileSync(path, WINDOWS ? `@echo off\r\n${windows}\r\n` : `#!/bin/sh\n${unix}\n`, { mode: 0o755 });
      return path;
    };
    const quick = fake("quick", "echo hello ^<^<m4code-path/a:/bm4code-path^>^>", "echo 'hello <<m4code-path/a:/bm4code-path>>'");
    expect(await Effect.runPromise(pathFromShell(quick, "x", 10_000))).toBe("/a:/b");
    const slow = fake("slow", "ping -n 30 127.0.0.1 >nul", "sleep 30");
    const start = Date.now();
    expect(await Effect.runPromise(pathFromShell(slow, "x", 300))).toBeNull();
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(await Effect.runPromise(pathFromShell(join(root, "no-shell"), "x", 1000))).toBeNull();
  });

  it("start detached", async () => {
    const mark = join(root, "detached");
    await Effect.runPromise(spawnDetached(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], 'x')", mark]));
    expect(await until(() => existsSync(mark))).toBe(true);
    await expect(Effect.runPromise(spawnDetached(join(root, "nothing"), []))).rejects.toThrow("ENOENT");
  });

  it("name this program and how to start it again", () => {
    expect(ownCommand()).toEqual({ program: process.execPath, args: [resolve(process.argv[1]!)], env: {} });
    expect(appProgram()).toBe(process.execPath);
    expect(withoutDeletedMark("/nowhere/m4code (deleted)")).toBe("/nowhere/m4code");
    expect(withoutDeletedMark(process.execPath)).toBe(process.execPath);
    expect([processRunning(process.pid), processRunning(0), processRunning(0x7ffffff0)]).toEqual([true, false, false]);
  });

  it("start clean of the parent's terminal and Claude variables", () => {
    const env: NodeJS.ProcessEnv = { CLAUDECODE: "1", NO_COLOR: "1", CLAUDE_CODE_SESSION_ID: "s", KITTY_PID: "1", CLAUDE_CONFIG_DIR: "c" };
    prepareChildEnv(env);
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: "c", TERM_PROGRAM: "m4code", TERM_PROGRAM_VERSION: env["TERM_PROGRAM_VERSION"], COLORTERM: "truecolor" });
    const own: NodeJS.ProcessEnv = { NO_COLOR: "1", COLORTERM: "x" };
    prepareChildEnv(own);
    expect([own["NO_COLOR"], own["COLORTERM"]]).toEqual(["1", "x"]);
  });

  it("open a terminal in the shell the user picked", async () => {
    expect((await Effect.runPromise(defaultShell("myshell"))).program).toBe("myshell");
    const fallback = await Effect.runPromise(defaultShell(null));
    if (WINDOWS) expect(fallback.args).toEqual(["-NoLogo"]);
    else expect(fallback.args).toEqual(["-l"]);
  });

  it("say which editor is missing", async () => {
    expect(expandEnv("%NOPE_M4%\\x 100%")).toBe("\\x 100%");
    const before = { PATH: process.env["PATH"], LOCALAPPDATA: process.env["LOCALAPPDATA"], ProgramFiles: process.env["ProgramFiles"] };
    if (!WINDOWS) return;
    try {
      Object.assign(process.env, { PATH: root, LOCALAPPDATA: root, ProgramFiles: root });
      await expect(Effect.runPromise(openInEditor("Zed", root))).rejects.toThrow("Zed was not found on this machine");
    } finally {
      Object.assign(process.env, before);
    }
  });
});

describe("the machine", () => {
  it("has a name and a kind", { timeout: 30_000 }, async () => {
    expect(await Effect.runPromise(hostName)).toBeTruthy();
    expect(["laptop", "desktop"]).toContain(await Effect.runPromise(machineKind));
  });

  /** The first line the lock's program prints, which says the lock is held. */
  const held = (stdout: NodeJS.ReadableStream) => new Promise<string>((done) => stdout.once("data", (c: Buffer) => done(c.toString().trim())));

  it("holds a wake lock that ends when its input closes", { timeout: 30_000 }, async () => {
    if (!WINDOWS) return;
    const { program, args } = wakeCommand("win32", process.pid);
    const child = start(program, args, { stdio: ["pipe", "pipe", "pipe"] });
    const gone = new Promise<number | null>((done) => child.once("exit", done));
    expect(await held(child.stdout!)).toBe("held");
    child.stdin!.end();
    expect(await gone).toBe(0);
  });

  it("lets go of the wake lock when the host is killed", { timeout: 40_000 }, async () => {
    const script = join(root, "waker.mjs");
    const pidFile = join(root, "waker.pid");
    const lockUrl = JSON.stringify(new URL("./wake-lock.ts", import.meta.url).href);
    const commandUrl = JSON.stringify(new URL("./command.ts", import.meta.url).href);
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
import { start } from ${commandUrl};
import { wakeCommand } from ${lockUrl};
const { program, args } = wakeCommand(process.platform, process.pid);
const child = start(program, args, { stdio: ["pipe", "pipe", "ignore"] });
child.stdout.once("data", () => writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)));
setInterval(() => {}, 1000);`,
    );
    if (!WINDOWS) return;
    const host = spawn(process.execPath, [script], { stdio: "inherit" });
    try {
      expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 30_000)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(processRunning(pid)).toBe(true);
      host.kill("SIGKILL");
      expect(await until(() => !processRunning(pid))).toBe(true);
    } finally {
      host.kill("SIGKILL");
    }
  });

  it("takes the wake lock for a scope without waiting for it, and lets the scope close", { timeout: 30_000 }, async () => {
    await expect(Effect.runPromise(Effect.scoped(wakeLock))).resolves.toBeUndefined();
  });
});

describe("directory links", () => {
  it("are removed with live or missing targets, leaving the target alone", () => {
    const target = join(root, "target");
    const link = join(root, "link");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    linkDir(target, link);
    expect(readFileSync(join(link, "keep.txt"), "utf8")).toBe("keep");
    expect(() => linkDir(target, link)).toThrow("EEXIST");
    removeDirLink(link);
    expect(() => lstatSync(link)).toThrow("ENOENT");
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
    rmSync(target, { recursive: true });
    linkDir(target, link);
    removeDirLink(link);
    expect(() => lstatSync(link)).toThrow("ENOENT");
  });
});

describe("removing a directory link", () => {
  it("removes an empty folder, and refuses one with something in it", () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    // A junction is a folder to Windows; elsewhere only a link is taken, never a folder.
    if (process.platform === "win32") removeDirLink(empty);
    else expect(() => removeDirLink(empty)).toThrow();
    expect(existsSync(empty)).toBe(process.platform !== "win32");
    const full = join(root, "full");
    mkdirSync(full);
    writeFileSync(join(full, "x"), "");
    expect(() => removeDirLink(full)).toThrow(process.platform === "win32" ? "ENOTEMPTY" : "");
    expect(existsSync(join(full, "x"))).toBe(true);
  });
});

describe("the branch", () => {
  const git = (cwd: string, ...args: string[]) =>
    Effect.runPromise(run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd }));

  it("is read from the repository, a worktree and a subfolder", { timeout: 30_000 }, async () => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    await git(repo, "init", "-b", "main");
    expect(gitBranch(repo)).toBeNull();
    await git(repo, "commit", "--allow-empty", "-m", "one");
    expect(gitBranch(join(repo, "sub"))).toBe("main");
    await git(repo, "worktree", "add", "-b", "feature/x", join(root, "tree"));
    expect(gitBranch(join(root, "tree"))).toBe("feature/x");
    await git(repo, "pack-refs", "--all");
    expect([gitBranch(repo), gitBranch(join(root, "tree"))]).toEqual(["main", "feature/x"]);
    await git(repo, "checkout", "--detach");
    expect(gitBranch(repo)).toBeNull();
    expect(gitBranch(join(root, "nowhere"))).toBeNull();
  });
});

describe("powershellArgs", () => {
  it("hides the Windows console window for non-interactive commands", () => {
    expect(powershellArgs("Write-Output ok")).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      "Write-Output ok",
    ]);
  });
});
