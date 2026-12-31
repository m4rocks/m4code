import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { refused, repo, run, tempDir, write } from "../git/test-repo.ts";
import { linkDir } from "../platform/links.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { type Access, guarded, guardedImage } from "./access.ts";
import * as entries from "./entries.ts";

const accessTo = (...roots: string[]): Access => ({
  allows: (path) => roots.some((root) => isSameOrUnder(path, root)),
  roots: () => roots,
});

const host = () => {
  const data = tempDir();
  const work = join(data, "work");
  mkdirSync(work);
  return { data, work, access: accessTo(data), at: (name: string) => join(work, name) };
};

const code = async <A>(effect: Parameters<typeof refused<A, { code: string }>>[0]) => (await refused(effect)).code;

describe("files", () => {
  it("lets an image live outside the projects but not in a system folder", async () => {
    const { data, access } = host();
    const shot = join(data, "shot.png");
    write(data, { "shot.png": "x" });
    const system = process.platform === "win32" ? "C:/Windows/system.png" : "/etc/system.png";
    const reserved = (path: string) => /Windows|etc/.test(path);
    expect(await run(guardedImage(access, shot, reserved))).toBe(shot);
    const elsewhere = tempDir();
    expect(await run(guardedImage(accessTo(data), join(elsewhere, "a.png"), () => false))).toBe(join(elsewhere, "a.png"));
    expect(await code(guardedImage(access, system, reserved))).toBe("forbidden");
    expect(await code(guarded(access, system))).toBe("forbidden");
  });

  it("creates, moves, copies and deletes without overwriting", async () => {
    const { work, access, at } = host();
    await run(entries.createEntry(access, at("a.txt"), false));
    await run(entries.createEntry(access, at("dir"), true));
    expect(await code(entries.createEntry(access, at("a.txt"), false))).toBe("conflict");
    expect((await refused(entries.createEntry(access, at("dir"), true))).message).toBe(`${at("dir")} already exists.`);
    write(work, { "a.txt": "kept" });
    expect(await run(entries.copyInto(access, at("a.txt"), work))).toBe(at("a copy.txt"));
    expect(await run(entries.copyInto(access, at("a.txt"), work))).toBe(at("a copy 2.txt"));
    expect(await code(entries.renameEntry(access, at("a copy.txt"), at("a.txt")))).toBe("conflict");
    await run(entries.renameEntry(access, at("a copy.txt"), at("dir/b.txt")));
    expect([existsSync(at("dir/b.txt")), existsSync(at("a copy.txt"))]).toEqual([true, false]);
    expect(await code(entries.renameEntry(access, at("dir"), at("dir/inner")))).toBe("bad_request");
    expect(await code(entries.copyInto(access, at("dir"), at("dir")))).toBe("bad_request");
    await run(entries.deleteEntry(access, at("dir")));
    expect(existsSync(at("dir"))).toBe(false);
    expect(await code(entries.deleteEntry(access, at("dir")))).toBe("not_found");
  });

  it("changes a name's case and copies and deletes a linked folder as a link", async () => {
    const { work, access, at } = host();
    mkdirSync(at("src.v1/real"), { recursive: true });
    write(work, { "readme.md": "kept", "other.md": "other", "src.v1/real/f": "x" });
    await run(entries.renameEntry(access, at("readme.md"), at("README.md")));
    expect(readdirSync(work)).toContain("README.md");
    expect(readdirSync(work)).not.toContain("readme.md");
    expect(readFileSync(at("README.md"), "utf8")).toBe("kept");
    for (const to of ["README.md", "other.md"]) {
      expect(await code(entries.renameEntry(access, at("README.md"), at(to))), to).toBe("conflict");
    }
    linkDir(at("src.v1/real"), at("src.v1/link"));
    expect(await run(entries.copyInto(access, at("src.v1"), work))).toBe(at("src.v1 copy"));
    expect(lstatSync(at("src.v1 copy/link")).isSymbolicLink()).toBe(true);
    expect(existsSync(at("src.v1 copy/link/f"))).toBe(true);
    await run(entries.deleteEntry(access, at("src.v1/link")));
    expect(existsSync(at("src.v1/link"))).toBe(false);
    await run(entries.deleteEntry(access, at("src.v1 copy")));
    expect(existsSync(at("src.v1/real/f"))).toBe(true);
  });

  it("never deletes a root or a folder that holds one", async () => {
    const { data, work, access } = host();
    expect(await code(entries.deleteEntry(access, data))).toBe("forbidden");
    expect(await code(entries.deleteEntry(accessTo(data, join(work, "project")), work))).toBe("forbidden");
    expect(existsSync(work)).toBe(true);
  });

  it("refuses a save over newer text", async () => {
    const { work, access, at } = host();
    const path = at("a.txt");
    write(work, { "a.txt": "read" });
    const save = (text: string, expected: string) => entries.writeText(access, { path, text, expected });
    const now = () => readFileSync(path, "utf8");
    await run(save("mine", "read"));
    write(work, { "a.txt": "the agent's" });
    expect((await refused(save("mine again", "mine"))).message).toBe("This file changed on disk since you opened it.");
    expect(now()).toBe("the agent's");
    await run(save("mine again", "the agent's"));
    rmSync(path);
    expect((await refused(save("mine", "mine again"))).message).toBe("This file was deleted since you opened it.");
    expect(existsSync(path)).toBe(false);
    const again = entries.writeText(access, { path, text: "mine", absent: true });
    await run(again);
    write(work, { "a.txt": "the agent's" });
    expect(await code(again)).toBe("conflict");
    expect(now()).toBe("the agent's");
    expect(readdirSync(work)).toEqual(["a.txt"]);
    expect(await code(entries.writeText(access, { path: at("no/a"), text: "x" }))).toBe("not_found");
  });

  it("reads text, and says binary or too large", async () => {
    const { work, at } = host();
    write(work, {
      text: "\ufeffhé",
      nul: "a\0b",
      latin: new Uint8Array([233]),
      big: "x".repeat(5 * 1024 * 1024 + 1),
      late: `${"x".repeat(9000)}\0`,
    });
    const content = (name: string) => run(entries.readFile(at(name)));
    expect(await content("text")).toEqual({ text: "\ufeffhé", binary: false, size: 6 });
    expect(await content("nul")).toEqual({ text: null, binary: true, size: 3 });
    expect(await content("latin")).toEqual({ text: null, binary: true, size: 1 });
    expect(await content("big")).toEqual({ text: null, binary: false, size: 5 * 1024 * 1024 + 1 });
    expect((await content("late")).text).toHaveLength(9001);
    expect(await code(entries.readFile(at("none")))).toBe("not_found");
    expect(await code(entries.readFile(work))).toBe("bad_request");
  });

  it("accepts a path under a root the host's own guard does not know by that name", async () => {
    const data = tempDir();
    const access: Access = { allows: () => false, roots: () => [data] };
    expect(await run(guarded(access, data))).toBe(data);
  });

  it("refuses a path outside home, projects and the data folder", async () => {
    const { data, access } = host();
    const outside = tempDir();
    write(outside, { "notes.txt": "x" });
    const file = join(outside, "notes.txt");
    expect(await code(guarded(access, file))).toBe("forbidden");
    expect(await code(entries.writeText(access, { path: file, text: "y" }))).toBe("forbidden");
    expect(readFileSync(file, "utf8")).toBe("x");
    const escape = `${data}/../${basename(outside)}/notes.txt`;
    expect(await code(guarded(access, escape))).toBe("forbidden");
    expect(await code(guarded(access, ""))).toBe("bad_request");
    expect(await code(guarded(access, join(data, "no", "a")))).toBe("not_found");
  });

  it("opens a linked root under both names and refuses a link that leads out of it", async () => {
    const real = tempDir();
    const outside = tempDir();
    const alias = join(tempDir(), "alias");
    linkDir(real, alias);
    write(real, { "a.txt": "x" });
    // Stored by the name through the link, as `/tmp` or `/var` projects are on macOS.
    const access: Access = { allows: () => false, roots: () => [alias] };
    for (const name of [real, alias]) expect(await run(guarded(access, join(name, "a.txt")))).toBe(join(real, "a.txt"));
    linkDir(outside, join(real, "out"));
    expect(await code(guarded(access, join(alias, "out")))).toBe("forbidden");
    expect(await code(guarded(access, join(real, "out", "new.txt")))).toBe("forbidden");
    // A link to nothing yet: writing through it would make its target.
    linkDir(join(outside, "later"), join(real, "dangling"));
    expect(await code(guarded(access, join(real, "dangling")))).toBe("forbidden");
  });

  it.skipIf(process.platform === "win32")("resolves a credential folder again after it becomes a symlink", async () => {
    const homeDir = tempDir();
    const creds = join(homeDir, "creds");
    mkdirSync(creds, { recursive: true });
    write(creds, { "id_rsa": "secret" });
    write(homeDir, { "readme.txt": "hi" });
    const previousHome = process.env["HOME"];
    process.env["HOME"] = homeDir;
    vi.resetModules();
    try {
      const fresh = await import("./access.ts");
      expect(await run(fresh.guarded(accessTo(homeDir), join(homeDir, "readme.txt")))).toBe(join(homeDir, "readme.txt"));
      symlinkSync(creds, join(homeDir, ".ssh"), "dir");
      expect(await code(fresh.guarded(accessTo(homeDir), join(homeDir, ".ssh", "id_rsa")))).toBe("forbidden");
    } finally {
      if (previousHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previousHome;
      vi.resetModules();
    }
  });

  it("keeps a listing inside its project", async () => {
    const { data, access } = host();
    write(data, { "project/a.rs": "", "elsewhere/b": "" });
    expect(await run(entries.listFolder(access, join(data, "project"), null))).toHaveLength(1);
    expect(await code(entries.listFolder(access, join(data, "project"), join(data, "elsewhere")))).toBe("forbidden");
    expect(await code(entries.listFolder(access, data, join(data, "project", "a.rs")))).toBe("bad_request");
    expect(await code(entries.listFolder(access, data, join(data, "none")))).toBe("not_found");
  });

  it("keeps ignored entries in a listing and marks them", async () => {
    const { data, access } = host();
    const project = await repo(join(data, "project"));
    write(project, { ".gitignore": "target/\n", "target/a": "", "a.rs": "" });
    const listed = await run(entries.listFolder(access, project, null));
    expect(listed.map((e) => [e.name, e.ignored, e.dir])).toEqual([["target", true, true], [".gitignore", false, false], ["a.rs", false, false]]);
    const inside = await run(entries.listFolder(access, project, join(project, "target")));
    expect(inside.map((e) => e.ignored)).toEqual([true]);
  });

  it("browses no higher than home, without dot files", async () => {
    const home = tempDir();
    write(home, { ".hidden": "", "b/.git/x": "", "A": "", "c": "" });
    const access = accessTo(home, tempDir());
    const top = await run(entries.browse(access, null, home));
    expect([top.path, top.parent, top.entries.map((e) => e.name)]).toEqual([home, null, ["b", "A", "c"]]);
    expect((await run(entries.browse(access, join(home, "b"), home))).parent).toBe(home);
    expect((await refused(entries.browse(access, access.roots()[1]!, home))).message).toBe("That folder is outside your home.");
  });

  it.skipIf(process.platform === "win32")("copies a link and not what it points to", async () => {
    const { work, access, at } = host();
    const outside = tempDir();
    write(outside, { "secret.txt": "secret" });
    symlinkSync(join(outside, "secret.txt"), at("leak"));
    symlinkSync(outside, at("folder"));
    for (const name of ["leak", "folder"]) {
      await run(entries.copyInto(access, at(name), work));
      expect(readlinkSync(at(`${name} copy`))).toBe(readlinkSync(at(name)));
    }
  });

  it("refuses to move a protected project root", async () => {
    const { data, work } = host();
    const access = accessTo(data, work);
    const error = await refused(entries.renameEntry(access, work, join(data, "work-moved")));
    expect(error.code).toBe("forbidden");
  });
});
