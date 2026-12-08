import { resolvePath } from "@/editor/editor.logic";
import type { GitFile } from "@/protocol/GitFile";

/**
 * The working tree as the Changes section draws it: one sorted tree from git's flat list of paths, plus the
 * porcelain status turned into a word and an icon kind.
 */

export type ChangeKind = "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflict";

export interface FileChange {
  path: string;
  status: string;
  kind: ChangeKind;
  added: number;
  removed: number;
}

export interface FileNode {
  kind: "file";
  name: string;
  path: string;
  change: FileChange;
}

export interface DirectoryNode {
  kind: "directory";
  name: string;
  path: string;
  children: TreeNode[];
  added: number;
  removed: number;
  files: number;
}

export type TreeNode = FileNode | DirectoryNode;

export interface TreeRow {
  node: TreeNode;
  depth: number;
}

/**
 * Porcelain's two letters, index then worktree. A conflict has its own state, `??` is untracked, and the
 * worktree letter wins when both are set, because that is what the working copy looks like now.
 */
export function changeKind(status: string): ChangeKind {
  const letters = status.replace(/\s+/g, "").toUpperCase();
  if (letters.length === 0) return "modified";
  if (letters.includes("?")) return "untracked";
  if (letters.includes("U") || letters === "AA" || letters === "DD") return "conflict";
  const last = letters[letters.length - 1];
  if (last === "A") return "added";
  if (last === "D") return "deleted";
  if (last === "R" || last === "C") return "renamed";
  return "modified";
}

export function changeLetter(kind: ChangeKind): string {
  switch (kind) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "U";
    case "conflict":
      return "!";
  }
}

export function changeLabel(kind: ChangeKind): string {
  switch (kind) {
    case "added":
      return "Added";
    case "modified":
      return "Modified";
    case "deleted":
      return "Deleted";
    case "renamed":
      return "Renamed";
    case "untracked":
      return "Untracked";
    case "conflict":
      return "Conflicted";
  }
}

interface MutableDirectory {
  kind: "directory";
  name: string;
  path: string;
  children: Map<string, MutableDirectory | FileNode>;
}

function compareNodes(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  return a.name.localeCompare(b.name, "en", { sensitivity: "base" });
}

function segmentOf(path: string): string[] {
  return path.replaceAll("\\", "/").split("/").filter((segment) => segment.length > 0);
}

function finalize(directory: MutableDirectory): DirectoryNode {
  const children = [...directory.children.values()].map(finalizeChild).sort(compareNodes);
  let added = 0;
  let removed = 0;
  let files = 0;
  for (const child of children) {
    if (child.kind === "file") {
      added += child.change.added;
      removed += child.change.removed;
      files += 1;
    } else {
      added += child.added;
      removed += child.removed;
      files += child.files;
    }
  }
  return { kind: "directory", name: directory.name, path: directory.path, children, added, removed, files };
}

function finalizeChild(node: MutableDirectory | FileNode): TreeNode {
  return node.kind === "directory" ? finalize(node) : node;
}

const ROOT = "";

/** A tree from git's flat paths: directories first, alphabetical at every level, totals summed per folder. */
export function buildTree(files: GitFile[]): TreeNode[] {
  const root: MutableDirectory = { kind: "directory", name: ROOT, path: ROOT, children: new Map() };
  for (const file of files) {
    const segments = segmentOf(file.path);
    if (segments.length === 0) continue;
    let directory = root;
    for (const segment of segments.slice(0, -1)) {
      const path = directory.path === ROOT ? segment : `${directory.path}/${segment}`;
      const existing = directory.children.get(segment);
      if (existing !== undefined && existing.kind === "directory") {
        directory = existing;
        continue;
      }
      const created: MutableDirectory = { kind: "directory", name: segment, path, children: new Map() };
      directory.children.set(segment, created);
      directory = created;
    }
    const name = segments[segments.length - 1] ?? file.path;
    directory.children.set(name, {
      kind: "file",
      name,
      path: file.path,
      change: {
        path: file.path,
        status: file.status,
        kind: changeKind(file.status),
        added: file.added,
        removed: file.removed,
      },
    });
  }
  return finalize(root).children;
}

/** Every folder in the tree, so the section can collapse or expand the lot. */
export function directoryPaths(nodes: TreeNode[]): string[] {
  const paths: string[] = [];
  for (const node of nodes) {
    if (node.kind !== "directory") continue;
    paths.push(node.path, ...directoryPaths(node.children));
  }
  return paths;
}

/** The rows to draw, in order, skipping what sits inside a collapsed folder. */
export function visibleRows(nodes: TreeNode[], collapsed: ReadonlySet<string>, depth = 0): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    if (node.kind === "directory" && !collapsed.has(node.path)) {
      rows.push(...visibleRows(node.children, collapsed, depth + 1));
    }
  }
  return rows;
}

/** Totals across the whole tree, as git's own summary line counts them. */
export function treeTotals(nodes: TreeNode[]): { added: number; removed: number; files: number } {
  let added = 0;
  let removed = 0;
  let files = 0;
  for (const node of nodes) {
    if (node.kind === "file") {
      added += node.change.added;
      removed += node.change.removed;
      files += 1;
    } else {
      added += node.added;
      removed += node.removed;
      files += node.files;
    }
  }
  return { added, removed, files };
}

/**
 * Whether a `filesChanged` root covers a working folder: the shell reports the project root, which may be the
 * session's folder, its parent, or (inside a worktree) its child.
 */
export function pathsOverlap(a: string, b: string): boolean {
  const left = a.replaceAll("\\", "/").replace(/\/$/, "");
  const right = b.replaceAll("\\", "/").replace(/\/$/, "");
  if (left.length === 0 || right.length === 0) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * Whether an event that changed `paths` under `root` touched something inside `target`. The paths are relative to
 * the folder the host watched, so each one is made absolute against `root` first; an event with no paths means the
 * whole folder moved and the root alone is the answer.
 */
export function pathsTouch(root: string, paths: string[], target: string): boolean {
  if (paths.length === 0) return pathsOverlap(root, target);
  return paths.some((path) => pathsOverlap(resolvePath(root, path), target));
}
