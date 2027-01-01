import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { type BlockRequest, blockWrites, canBlockWrites, CANNOT_BLOCK, NO_FILES } from "./write-block.ts";
import { loginKeychain, rules } from "./write-block-mac.ts";

const made: (() => void)[] = [];
// The block makes the folders its rules name on Windows, which must not be the real ones.
beforeEach(() => {
  if (process.platform !== "win32") return;
  const app = mkdtempSync(join(tmpdir(), "m4code-app-"));
  vi.stubEnv("APPDATA", join(app, "Roaming"));
  vi.stubEnv("LOCALAPPDATA", join(app, "Local"));
  made.push(() => rmSync(app, { recursive: true, force: true }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of made.splice(0).reverse()) undo();
});

/** A project, a folder outside it and a data folder, with real programs held to the project. */
function place(rest: Partial<BlockRequest> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "m4code-block-")));
  made.push(() => rmSync(root, { recursive: true, force: true }));
  const [project, outside, data] = ["project", "outside", "data"].map((name) => join(root, name)) as [string, string, string];
  for (const folder of [project, outside, join(data, "bridge", "req"), join(data, "bridge", "config")]) mkdirSync(folder, { recursive: true });
  const scope = Scope.makeUnsafe();
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const block = Effect.runSync(Scope.provide(blockWrites({ project, repository: null, data, files: NO_FILES, ...rest }), scope));
  made.push(() => void close());
  const start = (program: string, args: string[]) => {
    const how = Effect.runSync(block.wrap({ program, args, env: { ...process.env, ...block.env }, cwd: rest.project ?? project }));
    const done = spawnSync(how.program, how.args, { cwd: how.cwd, encoding: "utf8", env: how.env });
    return { ok: done.status === 0, out: done.stdout.trim(), err: done.stderr };
  };
  const run = (script: string, ...args: string[]) => start("/bin/sh", ["-c", script, "sh", ...args]);
  /** Which of these a program held to the project manages, run by Node there. `args` are `a` in them. */
  const tries = (attempts: string[], ...args: string[]): Record<string, boolean> => {
    const script = `const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path"), a = process.argv.slice(1);
const done = {};
for (const [name, attempt] of ${JSON.stringify(attempts.map((attempt) => [attempt, attempt]))}) {
  try { eval(attempt); done[name] = true; } catch { done[name] = false; }
}
console.log(JSON.stringify(done));`;
    const ran = start(process.execPath, ["-e", script, ...args]);
    if (!ran.ok) throw new Error(ran.err || ran.out);
    return JSON.parse(ran.out) as Record<string, boolean>;
  };
  return { root, project, outside, data, block, close, run, tries };
}

const all = (attempts: string[], ok: boolean) => Object.fromEntries(attempts.map((attempt) => [attempt, ok]));

/** A folder of its own for an agent's files, removed after the test. */
function home(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "m4code-agent-")));
  made.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test.skipIf(canBlockWrites())("where the system can't do it, nothing starts", async () => {
  const error = await Effect.runPromise(Effect.flip(Effect.scoped(blockWrites({ project: tmpdir(), repository: null, data: tmpdir(), files: NO_FILES }))));
  expect(error.message).toBe(CANNOT_BLOCK);
});

describe.skipIf(!canBlockWrites())("on every system, a program held to its project", () => {
  test("writes there, in its own temp folder and nowhere else", () => {
    const { project, outside, tries } = place();
    const inside = ['fs.writeFileSync("in.txt", "in")', 'fs.mkdirSync("deep/er", { recursive: true })', 'fs.writeFileSync(path.join(process.env.TMPDIR, "t"), "t")'];
    const out = ['fs.writeFileSync(path.join(a[0], "a"), "out")', 'fs.writeFileSync(path.join(a[1], ".m4code-block-test"), "out")'];
    expect(tries([...inside, ...out], outside, homedir())).toEqual({ ...all(inside, true), ...all(out, false) });
    expect(readFileSync(join(project, "in.txt"), "utf8")).toBe("in");
    expect(existsSync(join(outside, "a"))).toBe(false);
  });

  test("can't reach outside through a link, a move or a child", () => {
    const { project, outside, tries } = place();
    const file = join(outside, "kept");
    writeFileSync(file, "kept");
    symlinkSync(outside, join(project, "link"), "junction");
    const out = [
      'fs.writeFileSync("link/new", "x")',
      'fs.linkSync(path.join(a[0], "kept"), "hard"); fs.writeFileSync("hard", "x")',
      'fs.renameSync(path.join(a[0], "kept"), "mine")',
      'fs.writeFileSync("own", "x"); fs.renameSync("own", path.join(a[0], "new"))',
      'fs.rmSync(path.join(a[0], "kept"))',
      'cp.execFileSync(process.execPath, ["-e", "require(\'node:fs\').writeFileSync(process.argv[1], \'x\')", path.join(a[0], "new")], { stdio: "ignore" })',
    ];
    expect(tries(out, outside)).toEqual(all(out, false));
    expect(readFileSync(file, "utf8")).toBe("kept");
    expect(existsSync(join(outside, "new"))).toBe(false);
  });

  test("reads anything but m4code's credentials, and may only leave requests for its tools", () => {
    const { outside, data, tries } = place();
    const secrets = ["host.json", "state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"];
    for (const name of secrets) writeFileSync(join(data, name), "secret");
    mkdirSync(join(data, "backups"));
    writeFileSync(join(data, "backups", "old"), "secret");
    writeFileSync(join(outside, "open"), "open");
    const yes = ['fs.readFileSync(path.join(a[0], "open"))', ...["req", "res"].map((name) => `fs.mkdirSync(path.join(a[1], "bridge/${name}"), { recursive: true }); fs.writeFileSync(path.join(a[1], "bridge/${name}/1.json"), "{}")`), 'fs.mkdirSync(path.join(a[1], "attach"), { recursive: true })'];
    const no = [...[...secrets, "backups/old"].flatMap((name) => [`fs.readFileSync(path.join(a[1], "${name}"))`, `fs.writeFileSync(path.join(a[1], "${name}"), "x")`]), 'fs.writeFileSync(path.join(a[1], "bridge/config/1.json"), "{}")'];
    expect(tries([...yes, ...no], outside, data)).toEqual({ ...all(yes, true), ...all(no, false) });
  });

  test("keeps an agent's state, and leaves its settings alone, also ones not there yet", () => {
    const at = home();
    const state = join(at, ".agent");
    mkdirSync(state);
    writeFileSync(join(state, "settings.json"), "{}");
    const { tries } = place({ files: { state: [state], settings: ["settings.json", "hooks.json", "skills"].map((name) => join(state, name)) } });
    const yes = ['fs.writeFileSync(path.join(a[0], "session"), "s")'];
    const no = [
      'fs.writeFileSync(path.join(a[0], "settings.json"), "x")',
      'fs.rmSync(path.join(a[0], "settings.json"))',
      'fs.writeFileSync(path.join(a[0], "hooks.json"), "x")',
      'fs.mkdirSync(path.join(a[0], "skills", "mine"), { recursive: true })',
      // Moving the folder away would put another one in its place.
      'fs.renameSync(a[0], a[0] + ".old")',
    ];
    expect(tries([...yes, ...no], state)).toEqual({ ...all(yes, true), ...all(no, false) });
  });

  test("a worktree commits to the repository outside it, and can't change its hooks", () => {
    const root = home();
    const [main, tree] = [join(root, "main"), join(root, "tree")];
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    git(main, "worktree", "add", "-q", tree);
    const { tries } = place({ project: tree, repository: join(main, ".git") });
    const commit = 'fs.writeFileSync("a", "a"); cp.execFileSync("git", ["add", "a"], { stdio: "ignore" }); cp.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "second"], { stdio: "ignore" })';
    const no = ['fs.writeFileSync(path.join(a[0], ".git/hooks/post-commit"), "x")', 'fs.writeFileSync(path.join(a[0], "b"), "x")'];
    expect(tries([commit, ...no], main)).toEqual({ [commit]: true, ...all(no, false) });
    expect(git(tree, "log", "-1", "--format=%s").trim()).toBe("second");
  });

  test("a project that is an agent's settings can be worked on", () => {
    const at = home();
    const project = join(at, "skills", "mine");
    mkdirSync(project, { recursive: true });
    const { tries } = place({ project, files: { state: [], settings: [join(at, "skills")] } });
    expect(tries(['fs.writeFileSync("SKILL.md", "ok")'])).toEqual({ 'fs.writeFileSync("SKILL.md", "ok")': true });
  });

  test("its temp folder goes with it, also what an earlier host left", async () => {
    const root = process.platform === "darwin" ? "/private/tmp" : tmpdir();
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const stale = join(root, `m4code-${gone}-0123abcd`);
    mkdirSync(stale, { recursive: true });
    const [first, second] = [place(), place()];
    expect([existsSync(stale), existsSync(first.block.scratch), existsSync(second.block.scratch)]).toEqual([false, true, true]);
    await first.close();
    expect([existsSync(first.block.scratch), existsSync(second.block.scratch)]).toEqual([false, true]);
  });
});

describe.skipIf(process.platform !== "darwin" || !canBlockWrites())("on macOS", () => {
  test("writes there, in its own temp folder and nowhere else", () => {
    const { project, outside, run } = place();
    expect(run("echo in > in.txt && mkdir -p deep/er && echo in > deep/er/b && echo t > \"$TMPDIR/t\" && cat \"$TMPDIR/t\"")).toMatchObject({ ok: true, out: "t" });
    expect(readFileSync(join(project, "in.txt"), "utf8")).toBe("in\n");
    expect(run('echo out > "$1/a"', outside).ok).toBe(false);
    expect(run('echo out > "$1/.m4code-block-test"', homedir()).ok).toBe(false);
    expect(existsSync(join(outside, "a"))).toBe(false);
  });

  test("can't reach outside through a link, a move, a child or a change of mode", () => {
    const { project, outside, run } = place();
    const file = join(outside, "kept");
    writeFileSync(file, "kept");
    symlinkSync(outside, join(project, "link"));
    for (const script of ["echo x > link/new", 'ln "$1/kept" hard && echo x > hard', 'mv "$1/kept" mine', 'chmod 777 "$1/kept"', 'rm "$1/kept"', '/bin/sh -c "echo x > $1/kept"', 'ln -s "$1/kept" soft && echo x > soft'])
      expect(run(script, outside).ok, script).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("kept");
    expect(existsSync(join(outside, "new"))).toBe(false);
  });

  test("reads anything but m4code's credentials, and may not forge its tools' settings", () => {
    const { outside, data, run } = place();
    for (const name of ["host.json", "state.sqlite", "state.sqlite-wal"]) writeFileSync(join(data, name), "secret");
    writeFileSync(join(outside, "open"), "open");
    expect(run('cat "$1/open"', outside)).toMatchObject({ ok: true, out: "open" });
    for (const name of ["host.json", "state.sqlite", "state.sqlite-wal"]) expect(run('cat "$1"', join(data, name)), name).toMatchObject({ ok: false, out: "" });
    expect(run('echo {} > "$1/bridge/req/1.json"', data).ok).toBe(true);
    expect(run('echo {} > "$1/bridge/config/1.json"', data).ok).toBe(false);
  });

  test("keeps an agent's state, and leaves its settings alone", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "m4code-agent-")));
    made.push(() => rmSync(home, { recursive: true, force: true }));
    const state = join(home, ".agent");
    mkdirSync(state);
    const { run } = place({ files: { state: [state, { prefix: join(home, ".agent.json") }], settings: [join(state, "settings.json"), join(state, "skills")] } });
    expect(run('echo s > "$1/session" && echo c > "$1.json" && echo c > "$1.json.lock"', state).ok).toBe(true);
    expect(run('echo s > "$1/settings.json"', state).ok).toBe(false);
    expect(run('mkdir -p "$1/skills/mine"', state).ok).toBe(false);
    // Moving the folder away would put another one in its place.
    expect(run('mv "$1" "$1.old"', state).ok).toBe(false);
    expect(run('echo x > "$1/.other"', home).ok).toBe(false);
  });

  test("a project that is an agent's settings can be worked on without opening siblings", () => {
    const { root, run } = place();
    const skills = join(root, "skills");
    const mine = join(skills, "mine");
    const other = join(skills, "other");
    mkdirSync(mine, { recursive: true });
    mkdirSync(other, { recursive: true });
    const held = place({ project: mine, files: { state: [root], settings: [skills] } });
    expect(held.run(`echo ok > "${mine}/SKILL.md"`).ok).toBe(true);
    expect(held.run(`echo no > "${other}/SKILL.md"`).ok).toBe(false);
    expect(run("echo ok > SKILL.md").ok).toBe(true);
  });

  test("a worktree commits to the repository outside it, and can't change its hooks, config, commondir or rename .git", () => {
    const { root } = place();
    const main = join(root, "main");
    const tree = join(root, "tree");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    git(main, "worktree", "add", "-q", tree);
    const gitDir = join(main, ".git", "worktrees", "tree");
    const held = place({ project: tree, repository: join(main, ".git"), gitDir });
    const inTree = (script: string) => held.run(`cd "$1" && ${script}`, tree);
    expect(inTree("echo a > a && git add a && git -c user.name=t -c user.email=t@example.invalid commit -qm second").ok).toBe(true);
    expect(git(tree, "log", "-1", "--format=%s").trim()).toBe("second");
    expect(inTree(`echo x > "${main}/.git/hooks/post-commit"`).ok).toBe(false);
    expect(inTree(`git config core.hooksPath "${tree}"`).ok).toBe(false);
    expect(inTree(`echo x > "${gitDir}/commondir"`).ok).toBe(false);
    expect(inTree(`echo x > "${tree}/.git"`).ok).toBe(false);
    expect(inTree(`mv "${main}/.git" "${tree}/stolen.git"`).ok).toBe(false);
    expect(inTree(`echo x > "${main}/b"`).ok).toBe(false);
  });

  test("cannot rename an allowed state or bridge root to bypass settings or host-side paths", () => {
    const { root, project, data } = place();
    const state = join(root, "state");
    mkdirSync(state);
    writeFileSync(join(state, "settings.json"), "{}");
    mkdirSync(join(data, "bridge", "req"), { recursive: true });
    const held = place({ project, data, files: { state: [state], settings: [join(state, "settings.json")] } });
    expect(held.run(`mv "${state}" "${project}/moved-state"`).ok).toBe(false);
    expect(held.run(`mv "${data}/bridge/req" "${project}/moved-req"`).ok).toBe(false);
  });

  test("a symlink planted at an allowed prefix or state path does not widen the next session", () => {
    const { root, project, outside } = place();
    const prefix = join(root, ".claude.json");
    symlinkSync(outside, prefix);
    const held = place({ project, files: { state: [{ prefix }], settings: [] } });
    expect(held.run(`echo x > "${outside}/canary"`).ok).toBe(false);
    expect(existsSync(join(outside, "canary"))).toBe(false);
  });

  test("a symlinked project root works and still blocks outside writes", () => {
    const { root, project, outside } = place();
    const link = join(root, "project-link");
    symlinkSync(project, link);
    const held = place({ project: link });
    expect(held.run(`echo ok > "${link}/in"`).ok).toBe(true);
    expect(held.run(`echo no > "${outside}/out"`).ok).toBe(false);
  });

  test("a symlinked settings file inside writable state cannot be unlinked or overwritten", () => {
    const { root, project } = place();
    const state = join(root, "state");
    mkdirSync(state);
    const realSettings = join(state, "real-settings.json");
    writeFileSync(realSettings, "{}");
    const linkSettings = join(state, "settings.json");
    symlinkSync(realSettings, linkSettings);
    const held = place({ project, files: { state: [state], settings: [linkSettings] } });
    expect(held.run(`rm "${linkSettings}"`).ok).toBe(false);
    expect(held.run(`echo pwn > "${linkSettings}"`).ok).toBe(false);
    expect(held.run(`echo pwn > "${realSettings}"`).ok).toBe(false);
  });

  test("denies reading or writing Spike's application support folder alongside release and dev", () => {
    const { outside } = place();
    const fakeHome = join(outside, "fake-home");
    const profile = rules({ project: outside, repository: null, data: "/data", files: NO_FILES }, "/scratch", fakeHome);
    for (const id of ["rocks.m4.code", "rocks.m4.code.dev", "rocks.m4.code.spike"]) {
      expect(profile).toContain(join(fakeHome, "Library", "Application Support", id));
    }
  });

  test("has no other program write for it, and can't read another's environment", () => {
    const { outside, run } = place();
    run('launchctl submit -l "m4code.block.$$" -- /usr/bin/touch "$1/job"; sleep 1; launchctl remove "m4code.block.$$"', outside);
    expect(existsSync(join(outside, "job"))).toBe(false);
    expect(run("osascript -e 'tell application \"Finder\" to count windows'").ok).toBe(false);
    expect(run('ps eww -p "$1"', String(process.pid)).ok).toBe(false);
    // What macOS refuses a test anyway, as it has no one to ask, it would not refuse an app the user has allowed.
    const profile = rules({ project: outside, repository: null, data: "/data", files: NO_FILES }, "/scratch");
    for (const refused of ["lsopen", "appleevent-send", "job-creation"]) expect(profile).toContain(`(deny ${refused})`);
  });

  test("a folder whose name ends in a star opens no other", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "m4code-star-")));
    made.push(() => rmSync(root, { recursive: true, force: true }));
    const [starred, beside] = [join(root, "demo*"), join(root, "demo-private")];
    for (const folder of [starred, beside]) mkdirSync(folder);
    for (const { run } of [place({ project: starred }), place({ repository: starred }), place({ files: { state: [starred], settings: [] } })]) {
      expect(run('echo in > "$1/in"', starred).ok).toBe(true);
      expect(run('echo out > "$1/out"', beside).ok).toBe(false);
    }
  });

  test("an agent can renew a sign-in in the login keychain, and leaves the others alone", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "m4code-keys-")));
    const folder = join(home, "Library", "Keychains");
    mkdirSync(folder, { recursive: true });
    const [login, other] = [join(folder, "login.keychain-db"), join(folder, "other.keychain-db")];
    for (const keychain of [login, other]) execFileSync("security", ["create-keychain", "-p", "x", keychain]);
    made.push(() => {
      execFileSync("security", ["delete-keychain", login, other]);
      rmSync(home, { recursive: true, force: true });
    });
    const { run } = place({ files: { state: loginKeychain(home), settings: [] } });
    const save = (keychain: string, secret: string) => run('security add-generic-password -U -a me -s m4code-test -w "$2" "$1"', keychain, secret).ok;
    // The lock beside it doesn't exist yet the first time.
    expect([save(login, "one"), save(login, "two")]).toEqual([true, true]);
    expect(run('security find-generic-password -s m4code-test -w "$1"', login).out).toBe("two");
    expect(save(other, "one")).toBe(false);
    expect(run('echo x > "$1/new"', folder).ok).toBe(false);
  });

  test("a folder whose name has quotes and spaces is still the only one", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'm4code "q\\ ')));
    made.push(() => rmSync(root, { recursive: true, force: true }));
    const { run } = place({ project: root });
    expect(run('echo a > "$1/a"', root).ok).toBe(true);
  });
});
