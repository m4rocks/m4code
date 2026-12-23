import { describe, expect, it } from "vite-plus/test";

import * as tree from "./components.ts";
import { prompt, units } from "./digest.ts";

const node = (id: string, parent: string | null, members: string[]): tree.Node => ({
  id, name: id, purpose: "", parent, members, explored: false, pinned: false,
});
const stored = (...components: tree.Node[]): tree.Stored => ({ components, moves: {} });
const owners = (state: tree.Stored, files: string[]) => {
  const resolved = tree.resolve(state, files);
  return resolved.owners.map((o) => (o === null ? null : resolved.components[o]!.id));
};
const value = <A>(changed: tree.Changed<A>): A => {
  if ("error" in changed) throw new Error(changed.error);
  return changed.value;
};

describe("components", () => {
  it("lets children only split their parent's files and drops empty ones", () => {
    const scan = ["src/host/rpc.rs", "src/host/session.rs", "src/harness/claude.rs", "src/lib.rs", "build.rs"];
    const state = stored(
      node("host", null, ["src/host/"]),
      node("harness", null, ["src/harness/", "src/lib.rs"]),
      node("rpc", "host", ["src/host/rpc.rs", "src/harness/"]),
      node("empty", null, ["docs/"]),
      node("orphan", "gone", ["build.rs"]),
    );
    const resolved = tree.resolve(state, scan);
    expect(resolved.components.map((c) => c.id)).toEqual(["host", "rpc", "harness"]);
    expect(resolved.components[1]!.parent).toBe(0);
    expect(owners(state, scan)).toEqual(["rpc", "host", "harness", "harness", null]);
  });

  it("checks a proposal against the scan and keeps ids and pins", () => {
    const scan = ["src/a/x.rs", "src/a/y.rs", "src/b/z.rs", "src/c.rs"];
    const state = stored(
      { ...node("alpha", null, ["src/a/"]), explored: true },
      node("inner", "alpha", ["src/a/x.rs"]),
      node("beta", null, ["src/b/"]),
      { ...node("cee", null, ["src/c.rs"]), pinned: true },
    );
    const reply = `Here you go:
\`\`\`json
{"components": [
  {"id": "Core Parts", "name": "Core", "purpose": "The   core.", "members": ["./src/a", "src/missing/", "../etc/"]},
  {"name": "Bee", "members": ["src/b/z.rs"]},
  {"name": "Ghost", "members": ["nowhere/"]},
  {"name": "cee", "members": ["src/c.rs"]}
]}
\`\`\``;
    const next = value(tree.apply(state, scan, null, reply));
    expect(next.components.map((n) => n.id)).toEqual(["inner", "cee", "alpha", "beta"]);
    const core = next.components.find((n) => n.id === "alpha")!;
    expect([core.name, core.purpose, core.members, core.explored]).toEqual(["Core", "The core.", ["src/a/"], true]);
    expect(tree.apply(state, scan, null, '{"components":[{"name":"Only","members":["nowhere/"]}]}')).toHaveProperty("error");
    expect(tree.apply(state, scan, null, "no json")).toEqual({ error: "The model's reply held no JSON." });
    expect(tree.apply(state, scan, null, "{}")).toHaveProperty("error");
    expect(tree.apply(state, scan, "gone", reply)).toEqual({ error: "That component is no longer in the map." });
    expect(tree.apply(stored(), scan, null, '{"components":[{"name":"A","members":["src/a/"]}]}')).toEqual({
      error: "The model named fewer than two parts that match the project's files.",
    });
  });

  it("holds a level to sixteen parts", () => {
    const scan = Array.from({ length: 20 }, (_, i) => `f${i}.rs`);
    const reply = JSON.stringify({ components: scan.map((file) => ({ name: file, members: [file] })) });
    expect(value(tree.apply(stored(), scan, null, reply)).components).toHaveLength(16);
  });

  it("replaces only that component's children when zooming", () => {
    const scan = ["src/a/x.rs", "src/a/y.rs", "src/b/z.rs"];
    const state = stored(node("alpha", null, ["src/a/"]), node("beta", null, ["src/b/"]), node("old", "alpha", ["src/a/x.rs"]));
    const reply = '{"components":[{"name":"Ex","members":["src/a/x.rs","src/b/z.rs"]},{"name":"Why","members":["src/a/y.rs"]}]}';
    const next = value(tree.apply(state, scan, "alpha", reply));
    expect(owners(next, scan)).toEqual(["old", "why", "beta"]);
    expect(next.components.find((n) => n.id === "alpha")!.explored).toBe(true);
    expect(next.components.find((n) => n.id === "old")!.name).toBe("Ex");
  });

  it("moves to any level and survives mapping again", () => {
    const scan = ["src/a/w.rs", "src/a/x.rs", "src/b/v.rs", "src/b/y.rs", "src/b/deep/z.rs"];
    let state = stored(node("a", null, ["src/a/"]), node("b", null, ["src/b/"]), node("b1", "b", ["src/b/"]));
    state = value(tree.assign(state, scan, "src/a/x.rs", "b1"));
    state = value(tree.assign(state, scan, "src/b/y.rs", "b"));
    state = value(tree.assign(state, scan, "src/b/deep", "a"));
    expect(Object.keys(state.moves)).toEqual(["src/a/x.rs", "src/b/deep/", "src/b/y.rs"]);
    const expected = ["a", "b1", "b1", "b", "a"];
    expect(owners(state, scan)).toEqual(expected);
    expect(tree.assign(state, scan, "nope.rs", "b")).toEqual({ error: "That path is not a scanned file or folder." });
    const next = value(tree.apply(state, scan, null, '{"components":[{"name":"A","members":["src/a/"]},{"name":"B","members":["src/b/"]}]}'));
    expect(owners(next, scan)).toEqual(expected);
    const renamed = value(tree.rename(state, "a", "  Alpha  Team "));
    expect([renamed.components[0]!.name, renamed.components[0]!.pinned]).toEqual(["Alpha Team", true]);
    expect(tree.rename(state, "a", "  ")).toEqual({ error: "Give the component a name." });
  });

  it("keeps a pinned part's files and the old breakdown when one fails", () => {
    const scan = ["src/auth/login.rs", "src/auth/token.rs", "src/app.rs"];
    const state = stored({ ...node("auth", null, ["src/auth/"]), pinned: true }, node("app", null, ["src/app.rs"]), node("old", "app", ["src/app.rs"]));
    const next = value(tree.apply(state, scan, null, '{"components":[{"name":"Login","members":["src/auth/login.rs","src/app.rs"]}]}'));
    expect(owners(next, scan)).toEqual(["auth", "auth", "old"]);
    expect(next.components.find((n) => n.members[0] === "src/app.rs" && n.parent === null)!.id).toBe("app");
    expect(tree.apply(state, scan, "app", '{"components":[{"name":"Ghost","members":["nowhere/"]}]}')).toHaveProperty("error");
  });

  it("matches ids on partitioned files and leaves no orphans", () => {
    const scan = ["src/a/1.rs", "src/a/2.rs", "src/a/sub/3.rs", "src/a/sub/4.rs", "src/a/sub/5.rs"];
    const state = stored(node("coarse", null, ["src/a/1.rs", "src/a/2.rs"]), node("fine", null, ["src/a/sub/"]), node("kid", "fine", ["src/a/sub/3.rs"]));
    const next = value(tree.apply(state, scan, null, '{"components":[{"name":"Whole","members":["src/a/"]},{"name":"Sub","members":["src/a/sub/"]}]}'));
    expect(next.components.map((n) => [n.id, n.name])).toEqual([["kid", "kid"], ["coarse", "Whole"], ["fine", "Sub"]]);
    const two = value(tree.apply(state, scan, null, '{"components":[{"name":"One","members":["src/a/1.rs"]},{"name":"Two","members":["src/a/2.rs"]}]}'));
    expect(two.components.every((n) => n.parent === null)).toBe(true);
  });

  it("slugs plainly and reads a stored map back", () => {
    expect([tree.slug("Session Host (RPC)!"), tree.slug("  --  "), tree.slug("認証")]).toEqual(["session-host-rpc", "component", "component"]);
    const raw = { components: [{ id: "a", name: "A", purpose: "", members: ["a/"] }] };
    expect(tree.decodeStored(raw)).toEqual({ components: [node("a", null, ["a/"])].map((n) => ({ ...n, name: "A" })), moves: {} });
    expect(tree.decodeStored({ components: [{ id: 1 }] })).toEqual(tree.EMPTY);
    expect(tree.decodeStored(null)).toEqual(tree.EMPTY);
  });

  it("splits the largest folder while the units fit", () => {
    const names = (paths: string[], limit: number) => units(paths, limit).map(([unit, from, to]) => `${unit} ${to - from}`);
    const paths = ["src/a/deep/z.rs", "src/a/x.rs", "src/a/y.rs", "src/b/w.rs", "src/lib.rs"];
    expect(names(paths, 3)).toEqual(["src/a/ 3", "src/b/ 1", "src/lib.rs 1"]);
    expect(names(paths, 6)).toEqual(["src/a/deep/ 1", "src/a/x.rs 1", "src/a/y.rs 1", "src/b/ 1", "src/lib.rs 1"]);
    expect(names(paths, 1)).toEqual(["src/a/ 3", "src/b/ 1", "src/lib.rs 1"]);
    expect(names(["go.sum.go", "main.go"], 5)).toEqual(["go.sum.go 1", "main.go 1"]);
    expect(names(["a/b-c.rs", "a/b.rs", "a/b/x.rs", "a/b/y.rs"], 3)).toEqual(["a/b-c.rs 1", "a/b.rs 1", "a/b/ 2"]);
  });
});

describe("the outline a model reads", () => {
  it("lists units, their definitions, what is kept and what crosses the boundary", () => {
    const files = ["src/a/x.rs", "src/a/y.rs", "src/b.rs", "src/c.rs", "other.rs"];
    const scan = {
      files,
      symbols: [
        { file: 0, line: 1, name: "run", kind: "fn" },
        { file: 1, line: 1, name: "Thing", kind: "struct" },
        { file: 1, line: 2, name: "run", kind: "fn" },
      ],
      imports: [
        { from: 0, to: 2, line: 1, specifier: "" },
        { from: 1, to: 2, line: 1, specifier: "" },
        { from: 0, to: 3, line: 2, specifier: "" },
        { from: 4, to: 0, line: 1, specifier: "" },
      ],
      truncated: false,
      skipped: 0,
      components: [],
      owners: [],
      project: "",
      job: null,
    };
    const whole = node("all", null, ["src/"]);
    const kept = { ...node("cee", "all", ["src/c.rs"]), pinned: true };
    const resolved = tree.resolve(stored(whole, kept), files);
    const text = prompt({ project: "p", readme: "Read me", scan, resolved, scope: 0, existing: [], pinned: [kept] });
    expect(text).toBe(
      "Project: p\n\nREADME (start):\nRead me\n" +
        '\nTask: divide the component "all" () into 2 to 10 sub-components. Its place in the map: all.\n' +
        "\nComponents the user named, which stay as they are; their files are not in the outline:\n- cee: cee members src/c.rs\n" +
        "\nOutline: 3 source files in 3 units. Each line: unit, file count, main definitions.\n" +
        "- src/a/x.rs: run\n- src/a/y.rs: Thing, run\n- src/b.rs\n" +
        "\nImports between units (importer -> imported: count):\n- src/a/x.rs -> src/b.rs: 1\n- src/a/y.rs -> src/b.rs: 1\n" +
        "\nImports across this component's boundary:\n- used by unassigned files: 1\n- uses cee: 1\n",
    );
  });
});
