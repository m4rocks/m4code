/** The map as agents and the export read it. */
import type { Architecture } from "@/protocol/Architecture";

import { chainOf, type Resolved, shared } from "../files/components.ts";
import { byBytes } from "../git/order.ts";

interface Count {
  readonly id: string;
  readonly imports: number;
}

/**
 * Each component with its parent, purpose, size, and the imports to its siblings. A sibling dependency counts the imports
 * between files of the two subtrees, so it is the same number the diagram shows at that level. `files` lists each
 * component's own files, for the export and a single component; `only` keeps one component and those under it.
 */
export function outline(scan: Architecture, resolved: Resolved, only: number | null, files: boolean) {
  const count = resolved.components.length;
  const sizes: number[] = Array.from({ length: count }, () => 0);
  const own: string[][] = Array.from({ length: count }, () => []);
  const unassigned: string[] = [];
  for (const [file, owner] of resolved.owners.entries()) {
    for (const component of chainOf(resolved, owner)) sizes[component] = (sizes[component] ?? 0) + 1;
    (owner === null ? unassigned : own[owner])?.push(scan.files[file] as string);
  }
  const depends: Map<number, number>[] = Array.from({ length: count }, () => new Map());
  for (const { from, to } of scan.imports) {
    const a = chainOf(resolved, resolved.owners[from] ?? null);
    const b = chainOf(resolved, resolved.owners[to] ?? null);
    const split = shared(a, b);
    const [x, y] = [a[split], b[split]];
    if (x !== undefined && y !== undefined) depends[x]?.set(y, (depends[x]?.get(y) ?? 0) + 1);
  }
  const usedBy: Map<number, number>[] = Array.from({ length: count }, () => new Map());
  for (const [from, targets] of depends.entries()) for (const [to, imports] of targets) usedBy[to]?.set(from, imports);
  const listed = (counts: Map<number, number> | undefined): Count[] =>
    [...(counts ?? [])]
      .map(([component, imports]) => ({ id: resolved.components[component]?.id ?? "", imports }))
      .sort((a, b) => b.imports - a.imports || byBytes(a.id, b.id));
  const components = resolved.components.flatMap((component, i) =>
    only !== null && !chainOf(resolved, i).includes(only)
      ? []
      : [
          {
            id: component.id,
            name: component.name,
            purpose: component.purpose,
            parent: component.parent === null ? null : (resolved.components[component.parent]?.id ?? null),
            files: sizes[i] ?? 0,
            dependsOn: listed(depends[i]),
            usedBy: listed(usedBy[i]),
            ...(files ? { ownFiles: own[i] ?? [] } : {}),
          },
        ],
  );
  return { components, unassignedFiles: unassigned.length, ...(files && only === null ? { unassigned } : {}) };
}

/**
 * What `architecture_lookup` says about a file or folder: every component that owns part of it, the deepest one that holds
 * all of it with its place in the tree, and how much of it no component claims. Null when the scan has no such path.
 */
export function lookup(scan: Architecture, resolved: Resolved, path: string) {
  const folder = `${path.replace(/\/+$/, "")}/`;
  const owners = scan.files.flatMap((file, i) => (file === path || file.startsWith(folder) ? [resolved.owners[i] ?? null] : []));
  if (owners.length === 0) return null;
  const assigned = owners.filter((owner) => owner !== null);
  const ids = [...new Set(assigned.map((owner) => resolved.components[owner]?.id ?? ""))].sort(byBytes);
  const unassigned = owners.length - assigned.length;
  // The chain all the assigned files share; it ends at the component holding the whole path.
  let common: readonly number[] | null = null;
  for (const owner of assigned) {
    const chain = chainOf(resolved, owner);
    common = common === null ? chain : common.slice(0, shared(common, chain));
  }
  if (unassigned > 0 || common === null) common = [];
  const deepest = common.at(-1);
  return {
    path,
    files: owners.length,
    unassignedFiles: unassigned,
    components: ids,
    chain: common.map((component) => resolved.components[component]?.id ?? ""),
    component: deepest === undefined ? null : (outline(scan, resolved, deepest, false).components[0] ?? null),
  };
}
