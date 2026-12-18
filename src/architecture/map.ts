import type { Architecture } from "@/protocol/Architecture";
import type { ArchitectureJob } from "@/protocol/ArchitectureJob";
import type { Component } from "@/protocol/Component";

export type Connection = { from: string; to: string; line: number; specifier: string };
export type SourceMap = {
  files: string[];
  symbols: { path: string; name: string; kind: string; line: number }[];
  imports: Connection[];
  truncated: boolean;
  skipped: number;
};
/** The named components over a scan: each file's deepest owner, by index into `components` (`null` is unassigned). */
export type ComponentMap = SourceMap & {
  components: Component[];
  owners: (number | null)[];
  project: string;
  job: ArchitectureJob | null;
};

/** The host sends each path once and refers to it by index. Rows with a bad index are dropped. */
export function expand(wire: Architecture): ComponentMap {
  const { files } = wire;
  const symbols = wire.symbols.flatMap(({ file, name, kind, line }) => {
    const path = files[file];
    return path === undefined ? [] : [{ path, name, kind, line }];
  });
  const imports = wire.imports.flatMap(({ from, to, line, specifier }) => {
    const a = files[from], b = files[to];
    return a === undefined || b === undefined ? [] : [{ from: a, to: b, line, specifier }];
  });
  // Parents come before their children, so a parent index at or past a component's own is treated as none.
  const components = wire.components.map((c, i) => c.parent !== null && c.parent >= i ? { ...c, parent: null } : c);
  const owners = files.map((_, i) => {
    const owner = wire.owners[i] ?? null;
    return owner !== null && owner < components.length ? owner : null;
  });
  return {
    files, symbols, imports, truncated: wire.truncated, skipped: wire.skipped,
    components, owners, project: wire.project, job: wire.job,
  };
}

/** Shortest directed import chain. A path through modules does not imply a runtime call. */
export function trace(map: SourceMap, from: string, to: string) {
  const adjacency = new Map<string, Connection[]>();
  for (const edge of map.imports) {
    const edges = adjacency.get(edge.from) ?? [];
    edges.push(edge);
    adjacency.set(edge.from, edges);
  }
  const queue = [from];
  const previous = new Map<string, Connection>();
  for (const file of queue) {
    if (file === to) break;
    for (const edge of adjacency.get(file) ?? []) {
      if (edge.to === from || previous.has(edge.to)) continue;
      previous.set(edge.to, edge);
      queue.push(edge.to);
    }
  }
  const path: Connection[] = [];
  for (let edge = previous.get(to); edge; edge = previous.get(edge.from)) path.push(edge);
  return path.reverse();
}

// At folder level, collapse a neighbouring subtree to the first folder
// outside the focus. For a file, keep direct file-to-file relationships.
function neighbour(scope: string, file: string) {
  if (!scope.endsWith("/")) return file;
  const parts = scope.split("/");
  const target = file.split("/");
  const first = target.findIndex((part, i) => parts[i] !== part);
  return first < 0 || first === target.length - 1 ? file : target.slice(0, first + 1).join("/") + "/";
}

export function ranked(groups: Map<string, Connection[]>) {
  return [...groups].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
}

// Find a connected entry point even when the top level only contains
// independent source roots. Prefer the folder with the most distinct peers, and the shallower one on a tie.
export function startingScope(map: SourceMap) {
  const peers = new Map<string, Set<string>>();
  for (const { from, to } of map.imports) {
    const parts = from.split("/");
    for (let i = 1; i < parts.length; i++) {
      const path = parts.slice(0, i).join("/") + "/";
      if (to.startsWith(path)) continue;
      const targets = peers.get(path) ?? new Set<string>();
      targets.add(neighbour(path, to));
      peers.set(path, targets);
      break;
    }
  }
  const depth = (path: string) => path.split("/").length;
  return [...peers].sort((a, b) => b[1].size - a[1].size || depth(a[0]) - depth(b[0]) || a[0].localeCompare(b[0]))[0]?.[0]
    ?? map.imports[0]?.from ?? "";
}

// Folders end in / so "chat/" can never include "chatbot/".
export function contents(map: SourceMap, scope: string) {
  const members = new Map<string, number>();
  for (const file of map.files) {
    if (!file.startsWith(scope)) continue;
    const slash = file.indexOf("/", scope.length);
    const child = slash < 0 ? file : file.slice(0, slash + 1);
    members.set(child, (members.get(child) ?? 0) + 1);
  }
  return [...members].sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
}

export function connections(map: SourceMap, scope: string) {
  const inside = (file: string) => scope.endsWith("/") ? file.startsWith(scope) : file === scope;
  const incoming = new Map<string, Connection[]>();
  const outgoing = new Map<string, Connection[]>();
  for (const edge of map.imports) {
    const source = inside(edge.from);
    if (source === inside(edge.to)) continue;
    const groups = source ? outgoing : incoming;
    const other = neighbour(scope, source ? edge.to : edge.from);
    const group = groups.get(other) ?? [];
    group.push(edge);
    groups.set(other, group);
  }
  return { incoming, outgoing };
}

/** Exact names first, then prefixes, then other matches, shortest first. Files are ranked by their file name. */
export function search(map: SourceMap, query: string) {
  const needle = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(needle);
  const rank = (name: string) => {
    const lower = name.toLowerCase();
    const stem = lower.replace(/\.[^.]*$/, "");
    return lower === needle || stem === needle ? 0 : lower.startsWith(needle) ? 1 : 2;
  };
  const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  return [
    ...map.symbols.filter((s) => matches(s.name)).map(({ path, name, line }) => ({ path, name, line, key: name })),
    ...map.files.filter(matches).map((path) => ({ path, name: path, line: null, key: fileName(path) })),
  ]
    .sort((a, b) => rank(a.key) - rank(b.key) || a.key.length - b.key.length || a.path.localeCompare(b.path))
    .map(({ path, name, line }) => ({ path, name, line }));
}
