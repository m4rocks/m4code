import { describe, expect, it } from "vite-plus/test";

import type { GitFile } from "@/protocol/GitFile";

import {
  buildTree,
  changeKind,
  changeLabel,
  changeLetter,
  directoryPaths,
  pathsOverlap,
  pathsTouch,
  treeTotals,
  visibleRows,
  type DirectoryNode,
  type FileNode,
} from "./changes.logic";

function file(path: string, status = " M", added = 0, removed = 0): GitFile {
  return { path, status, added, removed };
}

function names(nodes: { name: string }[]): string[] {
  return nodes.map((node) => node.name);
}

describe("changeKind", () => {
  it("reads porcelain's letters", () => {
    expect(changeKind(" M")).toBe("modified");
    expect(changeKind("M ")).toBe("modified");
    expect(changeKind("MM")).toBe("modified");
    expect(changeKind("A ")).toBe("added");
    expect(changeKind(" D")).toBe("deleted");
    expect(changeKind("R ")).toBe("renamed");
  });

  it("gives untracked and conflicted their own states", () => {
    expect(changeKind("??")).toBe("untracked");
    expect(changeKind("UU")).toBe("conflict");
    expect(changeKind("AA")).toBe("conflict");
    expect(changeKind("DD")).toBe("conflict");
  });

  it("lets the worktree letter win when both are set", () => {
    expect(changeKind("AM")).toBe("modified");
    expect(changeKind("MA")).toBe("added");
  });

  it("treats an empty status as a modification", () => {
    expect(changeKind("  ")).toBe("modified");
  });

  it("has one letter and one word per kind", () => {
    expect(changeLetter("untracked")).toBe("U");
    expect(changeLetter("conflict")).toBe("!");
    expect(changeLabel("conflict")).toBe("Conflicted");
    expect(changeLabel("added")).toBe("Added");
  });
});

describe("buildTree", () => {
  it("nests flat paths into folders", () => {
    const tree = buildTree([file("src/runtime/api.ts"), file("src/App.tsx"), file("README.md")]);
    expect(names(tree)).toEqual(["src", "README.md"]);
    const src = tree[0] as DirectoryNode;
    expect(names(src.children)).toEqual(["runtime", "App.tsx"]);
    const runtime = src.children[0] as DirectoryNode;
    expect((runtime.children[0] as FileNode).path).toBe("src/runtime/api.ts");
  });

  it("puts folders before files and sorts each group", () => {
    const tree = buildTree([file("b.ts"), file("a/z.ts"), file("a.ts"), file("a/b.ts")]);
    expect(names(tree)).toEqual(["a", "a.ts", "b.ts"]);
    expect(names((tree[0] as DirectoryNode).children)).toEqual(["b.ts", "z.ts"]);
  });

  it("sums added and removed up the folders", () => {
    const tree = buildTree([file("src/a.ts", " M", 3, 1), file("src/b/c.ts", " M", 2, 4)]);
    const src = tree[0] as DirectoryNode;
    expect(src.added).toBe(5);
    expect(src.removed).toBe(5);
    expect(src.files).toBe(2);
    expect(treeTotals(tree)).toEqual({ added: 5, removed: 5, files: 2 });
  });

  it("keeps a deleted file in the tree it left", () => {
    const tree = buildTree([file("docs/gone.md", " D", 0, 12)]);
    const docs = tree[0] as DirectoryNode;
    const gone = docs.children[0] as FileNode;
    expect(gone.change.kind).toBe("deleted");
    expect(docs.removed).toBe(12);
  });

  it("normalizes Windows separators", () => {
    const tree = buildTree([file("src\\runtime\\api.ts")]);
    const src = tree[0] as DirectoryNode;
    expect(src.path).toBe("src");
    expect((src.children[0] as DirectoryNode).path).toBe("src/runtime");
  });

  it("has nothing for an empty tree", () => {
    expect(buildTree([])).toEqual([]);
    expect(treeTotals([])).toEqual({ added: 0, removed: 0, files: 0 });
  });
});

describe("visibleRows", () => {
  const tree = buildTree([file("src/runtime/api.ts"), file("docs/readme.md")]);

  it("shows every folder open when nothing is collapsed", () => {
    const rows = visibleRows(tree, new Set());
    expect(rows.map((row) => [row.node.name, row.depth])).toEqual([
      ["docs", 0],
      ["readme.md", 1],
      ["src", 0],
      ["runtime", 1],
      ["api.ts", 2],
    ]);
  });

  it("hides the children of a collapsed folder", () => {
    const rows = visibleRows(tree, new Set(["src"]));
    expect(rows.map((row) => row.node.name)).toEqual(["docs", "readme.md", "src"]);
  });

  it("lists every folder for a collapse-all control", () => {
    expect(directoryPaths(tree)).toEqual(["docs", "src", "src/runtime"]);
  });
});

describe("pathsOverlap", () => {
  it("matches a folder with itself and with either direction of nesting", () => {
    expect(pathsOverlap("/work/app", "/work/app")).toBe(true);
    expect(pathsOverlap("/work/app", "/work")).toBe(true);
    expect(pathsOverlap("/work", "/work/app")).toBe(true);
  });

  it("ignores a sibling with the same prefix", () => {
    expect(pathsOverlap("/work/app", "/work/application")).toBe(false);
  });

  it("tolerates trailing separators and Windows paths", () => {
    expect(pathsOverlap("/work/app/", "/work/app")).toBe(true);
    expect(pathsOverlap("C:\\work\\app", "C:/work")).toBe(true);
  });

  it("never matches an empty path", () => {
    expect(pathsOverlap("", "/work")).toBe(false);
  });
});

describe("pathsTouch", () => {
  it("resolves the reported paths against the folder the host watched", () => {
    // The host sends paths relative to the project root, so `src/app.ts` is `/work/app/src/app.ts` here.
    expect(pathsTouch("/work/app", ["src/app.ts"], "/work/app")).toBe(true);
    expect(pathsTouch("/work/app", ["src/app.ts"], "/work/app/src")).toBe(true);
    expect(pathsTouch("/work/app", ["src/app.ts"], "/work/app/test")).toBe(false);
  });

  it("takes an absolute path as it is", () => {
    expect(pathsTouch("/work/app", ["/elsewhere/x.ts"], "/elsewhere")).toBe(true);
    expect(pathsTouch("/work/app", ["/elsewhere/x.ts"], "/work/app")).toBe(false);
  });

  it("falls back to the root when the event names no paths", () => {
    expect(pathsTouch("/work/app", [], "/work/app/src")).toBe(true);
    expect(pathsTouch("/work/app", [], "/elsewhere")).toBe(false);
  });
});
