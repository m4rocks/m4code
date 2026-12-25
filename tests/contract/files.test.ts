// `fs.browse`, `files.*` and `architecture.*`, checked on the disk itself.

import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { git, Host, outsideDir } from "./lib/host.ts";

let host: Host;
let client: Client;
let outside: string;
let counter = 0;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
  await client.call("projects.add", { path: host.work });
  outside = outsideDir();
  writeFileSync(join(outside, "secret.txt"), "secret");
});

const OUTSIDE = "That path is outside what this host can open.";
/** A fresh folder of the project holding `files`. */
function folder(files: Record<string, string | Buffer> = {}): string {
  const root = join(host.work, `f${++counter}`);
  mkdirSync(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}
const names = (entries: Json[]) => entries.map((e) => e.name);

describe("files.list", () => {
  test("folders first, then names ignoring case; dot files kept, .git left out, ignored ones marked", async () => {
    const root = folder({ "b.txt": "", "A.txt": "", ".env": "", "zeta/x": "", "Beta/y": "", "skip.log": "", ".gitignore": "*.log\n" });
    git(root, "init", "-q");
    const entries = await client.call("files.list", { root });
    expect(names(entries)).toEqual(["Beta", "zeta", ".env", ".gitignore", "A.txt", "b.txt", "skip.log"]);
    expect(entries[0]).toEqual({ name: "Beta", path: join(root, "Beta"), dir: true, ignored: false });
    expect(entries.filter((e: Json) => e.ignored).map((e: Json) => e.name)).toEqual(["skip.log"]);
  });

  test("a folder below the root", async () => {
    const root = folder({ "sub/inner.txt": "" });
    expect(names(await client.call("files.list", { root, path: join(root, "sub") }))).toEqual(["inner.txt"]);
  });

  test("a path that leaves the root is refused, inside the host or not", async () => {
    const root = folder();
    await refuses(client.call("files.list", { root, path: host.work }), "forbidden", "That folder is not in this project.");
    await refuses(client.call("files.list", { root, path: join(root, "..") }), "forbidden", "That folder is not in this project.");
    await refuses(client.call("files.list", { root: outside }), "forbidden", OUTSIDE);
  });

  test("a file, or a folder that is not there", async () => {
    const root = folder({ "f.txt": "" });
    await refuses(client.call("files.list", { root: join(root, "f.txt") }), "bad_request", "That is a file, not a folder.");
    await refuses(client.call("files.list", { root: join(root, "gone") }), "not_found", "That folder does not exist.");
  });
});

describe("files.read", () => {
  test("text with its size in bytes", async () => {
    const root = folder({ "a.txt": "héllo\r\n" });
    expect(await client.call("files.read", { path: join(root, "a.txt") })).toEqual({ text: "héllo\r\n", binary: false, size: 8 });
  });

  test("a NUL or text that is not UTF-8 reads as binary", async () => {
    const root = folder({ "zero": Buffer.from([97, 0, 98]), "latin": Buffer.from([0xff, 0xfe, 0x41]) });
    expect(await client.call("files.read", { path: join(root, "zero") })).toEqual({ text: null, binary: true, size: 3 });
    expect(await client.call("files.read", { path: join(root, "latin") })).toEqual({ text: null, binary: true, size: 3 });
  });

  test("over 5 MiB there is no text, and at 5 MiB there is", async () => {
    const limit = 5 * 1024 * 1024;
    const root = folder({ "at": "a".repeat(limit), "over": "a".repeat(limit + 1) });
    expect((await client.call("files.read", { path: join(root, "at") })).text).toHaveLength(limit);
    expect(await client.call("files.read", { path: join(root, "over") })).toEqual({ text: null, binary: false, size: limit + 1 });
  });

  test("refusals: a folder, a missing file, a missing folder, outside", async () => {
    const root = folder();
    await refuses(client.call("files.read", { path: root }), "bad_request", "That is a folder, not a file.");
    await refuses(client.call("files.read", { path: join(root, "gone") }), "not_found", "There is no such file.");
    await refuses(client.call("files.read", { path: join(root, "no", "gone") }), "not_found", "That folder does not exist.");
    await refuses(client.call("files.read", { path: join(outside, "secret.txt") }), "forbidden", OUTSIDE);
  });

  test("the host's own data folder may be read", async () => {
    expect((await client.call("files.read", { path: join(host.data, "host.json") })).text).toContain(host.token);
  });

  test("a link out of the project is followed and refused", async () => {
    const root = folder();
    symlinkSync(outside, join(root, "out"), "junction");
    await refuses(client.call("files.read", { path: join(root, "out", "secret.txt") }), "forbidden", OUTSIDE);
  });
});

describe("files.write", () => {
  test("creates and replaces", async () => {
    const path = join(folder(), "new.txt");
    expect(await client.call("files.write", { path, text: "one" })).toBeNull();
    expect(await client.call("files.write", { path, text: "two" })).toBeNull();
    expect(readFileSync(path, "utf8")).toBe("two");
  });

  test("with `expected`, only over that text", async () => {
    const path = join(folder({ "a": "old" }), "a");
    await refuses(client.call("files.write", { path, text: "new", expected: "other" }), "conflict", "This file changed on disk since you opened it.");
    expect(readFileSync(path, "utf8")).toBe("old");
    await client.call("files.write", { path, text: "new", expected: "old" });
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  test("with `expected`, a deleted file is not brought back", async () => {
    const path = join(folder(), "gone");
    await refuses(client.call("files.write", { path, text: "x", expected: "old" }), "conflict", "This file was deleted since you opened it.");
    expect(existsSync(path)).toBe(false);
  });

  test("with `absent`, only where nothing is", async () => {
    const path = join(folder(), "back");
    await client.call("files.write", { path, text: "restored", absent: true });
    await refuses(client.call("files.write", { path, text: "again", absent: true }), "conflict", "This file was written again since it was deleted.");
    expect(readFileSync(path, "utf8")).toBe("restored");
  });

  test("no folder is made for a mistyped path, and nothing is written outside", async () => {
    await refuses(client.call("files.write", { path: join(folder(), "no", "a"), text: "x" }), "not_found", "That folder does not exist.");
    await refuses(client.call("files.write", { path: join(outside, "a"), text: "x" }), "forbidden", OUTSIDE);
    expect(existsSync(join(outside, "a"))).toBe(false);
  });
});

describe("files.create", () => {
  test("an empty file, or a folder", async () => {
    const root = folder();
    await client.call("files.create", { path: join(root, "f") });
    await client.call("files.create", { path: join(root, "d"), dir: true });
    expect(readFileSync(join(root, "f"), "utf8")).toBe("");
    expect(names(await client.call("files.list", { root }))).toEqual(["d", "f"]);
  });

  test("a taken name is a conflict, and what is there stays", async () => {
    const root = folder({ "f": "kept", "d/x": "" });
    await refuses(client.call("files.create", { path: join(root, "f") }), "conflict", `${join(root, "f")} already exists.`);
    await refuses(client.call("files.create", { path: join(root, "d"), dir: true }), "conflict", `${join(root, "d")} already exists.`);
    expect(readFileSync(join(root, "f"), "utf8")).toBe("kept");
  });

  test("a missing folder, or outside", async () => {
    await refuses(client.call("files.create", { path: join(folder(), "no", "f") }), "not_found", "That folder does not exist.");
    await refuses(client.call("files.create", { path: join(outside, "f") }), "forbidden", OUTSIDE);
  });
});

describe("files.rename", () => {
  test("moves a file, and a folder with what it holds", async () => {
    const root = folder({ "a": "1", "d/b": "2", "e/keep": "" });
    await client.call("files.rename", { from: join(root, "a"), to: join(root, "e", "a") });
    await client.call("files.rename", { from: join(root, "d"), to: join(root, "e", "d") });
    expect(readFileSync(join(root, "e", "a"), "utf8")).toBe("1");
    expect(readFileSync(join(root, "e", "d", "b"), "utf8")).toBe("2");
    expect(existsSync(join(root, "a"))).toBe(false);
  });

  test("never over another file, but a change of case goes through", async () => {
    const root = folder({ "a": "a", "b": "b" });
    await refuses(client.call("files.rename", { from: join(root, "a"), to: join(root, "b") }), "conflict", `${join(root, "b")} already exists.`);
    expect(readFileSync(join(root, "b"), "utf8")).toBe("b");
    await client.call("files.rename", { from: join(root, "a"), to: join(root, "A") });
    expect(names(await client.call("files.list", { root }))).toEqual(["A", "b"]);
  });

  test("not into itself, and not what is not there", async () => {
    const root = folder({ "d/x": "" });
    await refuses(client.call("files.rename", { from: join(root, "d"), to: join(root, "d", "inside") }), "bad_request", "A folder cannot move into itself.");
    await refuses(client.call("files.rename", { from: join(root, "gone"), to: join(root, "g") }), "not_found", `${join(root, "gone")} does not exist.`);
    await refuses(client.call("files.rename", { from: join(root, "d"), to: join(outside, "d") }), "forbidden", OUTSIDE);
  });
});

describe("files.copy", () => {
  test("takes the first free name, the extension kept at the end", async () => {
    const root = folder({ "a.tar.gz": "z", ".env": "e" });
    const copy = (name: string) => client.call("files.copy", { from: join(root, name), into: root });
    expect(await copy("a.tar.gz")).toBe(join(root, "a.tar copy.gz"));
    expect(await copy("a.tar.gz")).toBe(join(root, "a.tar copy 2.gz"));
    expect(await copy(".env")).toBe(join(root, ".env copy"));
    expect(readFileSync(join(root, "a.tar copy 2.gz"), "utf8")).toBe("z");
  });

  test("a folder is copied whole, and keeps its own name where that is free", async () => {
    const root = folder({ "d.v1/sub/x": "x", "to/keep": "" });
    expect(await client.call("files.copy", { from: join(root, "d.v1"), into: join(root, "to") })).toBe(join(root, "to", "d.v1"));
    expect(await client.call("files.copy", { from: join(root, "d.v1"), into: root })).toBe(join(root, "d.v1 copy"));
    expect(readFileSync(join(root, "to", "d.v1", "sub", "x"), "utf8")).toBe("x");
  });

  test("a link inside a copied folder is copied as a link", async () => {
    const root = folder({ "d/x": "", "to/keep": "" });
    symlinkSync(outside, join(root, "d", "link"), "junction");
    const copy = await client.call("files.copy", { from: join(root, "d"), into: join(root, "to") });
    expect(lstatSync(join(copy, "link")).isSymbolicLink()).toBe(true);
    await client.call("files.delete", { path: copy });
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret");
  });

  test("not into itself, not what is not there, not out of the host", async () => {
    const root = folder({ "d/x": "" });
    await refuses(client.call("files.copy", { from: join(root, "d"), into: join(root, "d") }), "bad_request", "A folder cannot be copied into itself.");
    await refuses(client.call("files.copy", { from: join(root, "gone"), into: root }), "not_found", `${join(root, "gone")} does not exist.`);
    await refuses(client.call("files.copy", { from: join(root, "d"), into: outside }), "forbidden", OUTSIDE);
  });
});

describe("files.delete", () => {
  const protectedFolder = "That folder holds a project or m4code's own data, so it is not deleted.";

  test("a file, and a folder with what it holds", async () => {
    const root = folder({ "a": "", "d/e/f": "" });
    await client.call("files.delete", { path: join(root, "a") });
    await client.call("files.delete", { path: join(root, "d") });
    expect(await client.call("files.list", { root })).toEqual([]);
  });

  test("a link goes, not what it points at", async () => {
    const root = folder({ "target/x": "x" });
    symlinkSync(join(root, "target"), join(root, "link"), "junction");
    await client.call("files.delete", { path: join(root, "link") });
    expect(existsSync(join(root, "link"))).toBe(false);
    expect(readFileSync(join(root, "target", "x"), "utf8")).toBe("x");
  });

  test("never a project, a folder that holds one, or the data folder", async () => {
    await refuses(client.call("files.delete", { path: host.work }), "forbidden", protectedFolder);
    await refuses(client.call("files.delete", { path: host.data }), "forbidden", protectedFolder);
    expect(existsSync(join(host.data, "state.sqlite"))).toBe(true);
  });

  test("not what is not there, nor outside", async () => {
    await refuses(client.call("files.delete", { path: join(folder(), "gone") }), "not_found", /does not exist\.$/);
    await refuses(client.call("files.delete", { path: join(outside, "secret.txt") }), "forbidden", OUTSIDE);
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
  });
});

describe("files.search and files.symbols", () => {
  test("search answers paths from the root with /, up to the limit", async () => {
    const root = folder({ "src/session.ts": "", "src/deep/session_store.ts": "", "other.md": "" });
    const found = await client.call("files.search", { root, query: "session" });
    expect(found).toEqual(["src/session.ts", "src/deep/session_store.ts"]);
    expect(await client.call("files.search", { root, query: "session", limit: 1 })).toEqual(["src/session.ts"]);
    expect(await client.call("files.search", { root, query: "zzzz" })).toEqual([]);
  });

  test("search leaves out what git ignores", async () => {
    const root = folder({ "keep.txt": "", "build/out.txt": "", ".gitignore": "build/\n" });
    git(root, "init", "-q");
    expect(await client.call("files.search", { root, query: "txt" })).toEqual(["keep.txt"]);
  });

  test("symbols: exact names first, then prefixes by length, then the rest", async () => {
    const root = folder({
      "a.ts": "export function rerun() {}\nexport async function running() {}\nconst run = 1\nclass Runner {}\nlet run2 = 1\n",
      "b.rs": "pub(crate) fn run(x: u8) {}\n// fn commented\n  struct 9bad;\n",
    });
    const found = await client.call("files.symbols", { root, query: " RUN " });
    expect(found.map((s: Json) => [s.name, s.kind, s.path, s.line])).toEqual([
      ["run", "const", "a.ts", 3],
      ["run", "fn", "b.rs", 1],
      ["Runner", "class", "a.ts", 4],
      ["running", "function", "a.ts", 2],
      ["rerun", "function", "a.ts", 1],
    ]);
    expect(await client.call("files.symbols", { root, query: "run", limit: 1 })).toHaveLength(1);
    expect(await client.call("files.symbols", { root, query: "  " })).toEqual([]);
  });

  test("both refuse a root outside the host", async () => {
    for (const method of ["files.search", "files.symbols", "files.architecture"]) {
      await refuses(client.call(method, { root: outside, query: "x" }), "forbidden", OUTSIDE);
    }
  });
});

describe("files.architecture and architecture.*", () => {
  const project = () => {
    const root = folder({
      "api/routes.ts": 'import { save } from "../store/db";\nexport function route() { save(); }\n',
      "api/auth.ts": "export function auth() {}\n",
      "store/db.ts": "export function save() {}\n",
      "README.md": "# Demo\n",
    });
    git(root, "init", "-q");
    return root;
  };
  const model = () => client.call("settings.set", { path: "architecture_model", value: { harness: "claude", id: "fake-default" } });
  const mapped = async (root: string, params: Json = {}) => {
    const mark = client.mark();
    expect(await client.call("architecture.derive", { root, ...params })).toBeNull();
    return client.event("the mapping's end", (e) => e.type === "architecture" && e.job.state !== "running" && e.job.status !== "running", mark);
  };

  test("a scan lists files, definitions and local imports, with no components yet", async () => {
    const root = project();
    const scan = await client.call("files.architecture", { root });
    expect(scan.files).toEqual(["api/auth.ts", "api/routes.ts", "store/db.ts"]);
    expect(scan.imports.map((i: Json) => [scan.files[i.from], scan.files[i.to]])).toEqual([["api/routes.ts", "store/db.ts"]]);
    expect(scan.components).toEqual([]);
    expect(scan.job ?? null).toBeNull();
    expect(scan.project.length).toBeGreaterThan(0);
  });

  test("derive without a chosen model is refused", async () => {
    const fresh = await Host.start();
    const other = await fresh.connect();
    await other.call("projects.add", { path: fresh.work });
    await refuses(other.call("architecture.derive", { root: fresh.work }), "failed", "Choose an architecture model in Settings → Sessions first.");
  });

  test("derive names components from the model's answer, with events for the run", async () => {
    await model();
    const root = project();
    const mark = client.mark();
    const last = await mapped(root);
    const jobs = client.events.slice(mark).filter((e) => e.type === "architecture").map((e) => e.job);
    expect(jobs).toHaveLength(2);
    expect(JSON.stringify(jobs[0])).toContain("running");
    expect(JSON.stringify(last.job)).toContain("finished");
    const scan = await client.call("files.architecture", { root });
    expect(scan.components.map((c: Json) => c.name).sort()).toEqual(["Auth Ts", "Routes Ts", "Store"]);
    expect(scan.owners).toHaveLength(scan.files.length);
    expect(last.project).toBe(scan.project);
  });

  test("a folder with no source files fails through the event", async () => {
    await model();
    const root = folder({ "notes.md": "" });
    const last = await mapped(root);
    expect(last.job).toMatchObject({ message: "No supported source files to map." });
  });

  test("an unknown component is not found, for derive, rename and assign", async () => {
    await model();
    const root = project();
    await refuses(client.call("architecture.derive", { root, component: "nope" }), "not_found", "That component is no longer in the map.");
    await refuses(client.call("architecture.rename", { root, component: "nope", name: "X" }), "failed", /component/);
    await refuses(client.call("architecture.assign", { root, component: "nope", path: "store" }), "failed", /component/);
  });

  test("rename and assign need both their names", async () => {
    const root = project();
    await refuses(client.call("architecture.rename", { root, component: "api" }), "bad_request", "Name a component and its new name.");
    await refuses(client.call("architecture.assign", { root, component: "api" }), "bad_request", "Name a component and a path.");
  });

  test("a rename stays through mapping again, and an assigned path moves", async () => {
    await model();
    const root = project();
    await mapped(root);
    let scan = await client.call("files.architecture", { root });
    const id = (name: string) => scan.components.find((c: Json) => c.name === name).id;
    const api = id("Routes Ts");
    await client.call("architecture.rename", { root, component: api, name: "Front door" });
    await client.call("architecture.assign", { root, component: api, path: "store/db.ts" });
    await mapped(root);
    scan = await client.call("files.architecture", { root });
    const front = scan.components.findIndex((c: Json) => c.id === api);
    expect(scan.components[front].name).toBe("Front door");
    expect(scan.owners[scan.files.indexOf("store/db.ts")]).toBe(front);
  });

  test("export writes the map with each component's files", async () => {
    await model();
    const root = project();
    await mapped(root);
    expect(await client.call("architecture.export", { root })).toEqual({ path: ".m4code/architecture.json" });
    const written = readFileSync(join(root, ".m4code", "architecture.json"), "utf8");
    expect(written.endsWith("}\n")).toBe(true);
    const map = JSON.parse(written);
    expect(map.components.map((c: Json) => [c.name, c.files, c.ownFiles])).toEqual(expect.arrayContaining([
      ["Auth Ts", 1, ["api/auth.ts"]],
      ["Routes Ts", 1, ["api/routes.ts"]],
      ["Store", 1, ["store/db.ts"]],
    ]));
    const api = map.components.find((c: Json) => c.name === "Routes Ts");
    expect(api.dependsOn).toEqual([{ id: map.components.find((c: Json) => c.name === "Store").id, imports: 1 }]);
    expect(map.unassignedFiles).toBe(0);
  });

  test("architecture calls refuse a root outside the host", async () => {
    for (const method of ["architecture.derive", "architecture.rename", "architecture.assign", "architecture.export"]) {
      await refuses(client.call(method, { root: outside, component: "a", name: "b", path: "c" }), "forbidden", OUTSIDE);
    }
  });
});

describe("fs.browse", () => {
  test("lists a folder under home, without dot entries, with the parent to go up to", async () => {
    const homed = await Host.start({ home: true });
    const other = await homed.connect();
    mkdirSync(join(homed.work, "seen"));
    writeFileSync(join(homed.work, ".hidden"), "");
    const listed = await other.call("fs.browse", { path: homed.work });
    expect(listed.path).toBe(homed.work);
    expect(listed.parent).toBe(dirname(homed.work));
    expect(names(listed.entries)).toEqual(["seen"]);
  });

  test("home itself has no parent", async () => {
    const homed = await Host.start({ home: true });
    const other = await homed.connect();
    const top = await other.call("fs.browse", {});
    expect(top.parent).toBeNull();
    expect(top.path.length).toBeGreaterThan(3);
  });

  test("a project outside home cannot be browsed, and neither can an unknown folder", async () => {
    const homed = await Host.start({ home: true });
    const other = await homed.connect();
    await refuses(other.call("fs.browse", { path: outside }), "forbidden", OUTSIDE);
    await other.call("projects.add", { path: outside });
    await refuses(other.call("fs.browse", { path: outside }), "forbidden", "That folder is outside your home.");
  });
});
