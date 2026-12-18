import type { ComponentMap, Connection } from "./map";

/**
 * One box on a level. `key` is a component id, or `own:` for files the opened component keeps itself, or
 * `unassigned` for files no component claimed. A ghost sits outside the opened component.
 */
export type LevelNode = {
  key: string;
  index: number | null;
  name: string;
  purpose: string;
  files: string[];
  ghost: boolean;
};
export type LevelLink = { from: string; to: string; imports: Connection[] };
export type Level = { nodes: LevelNode[]; links: LevelLink[] };

export const UNASSIGNED = "unassigned";
const OWN = "own:";

/** Each component's chain from the top level down to itself. */
export function chains(map: ComponentMap): number[][] {
  const out: number[][] = [];
  map.components.forEach((c, i) => out.push(c.parent === null ? [i] : [...(out[c.parent] ?? []), i]));
  return out;
}

/**
 * The boxes and arrows when `scope` is open: its children, the files it keeps itself, and the components outside it
 * that its files import or are imported by. Each arrow carries the import lines behind it, so its count is real.
 */
export function level(map: ComponentMap, scope: number | null): Level {
  const all = chains(map);
  const inside = scope === null ? [] : (all[scope] ?? []);
  const fileIndex = new Map(map.files.map((file, i) => [file, i]));
  const nodes = new Map<string, LevelNode>();
  const component = (index: number, ghost: boolean): LevelNode => {
    const c = map.components[index]!;
    return { key: c.id, index, name: c.name, purpose: c.purpose, files: [], ghost };
  };
  // Where a file shows on this level: the child of the scope it falls under, or the outside component where its chain
  // leaves the scope's chain.
  const place = (file: number): LevelNode => {
    const owner = map.owners[file] ?? null;
    const chain = owner === null ? [] : (all[owner] ?? []);
    let split = 0;
    while (split < inside.length && chain[split] === inside[split]) split++;
    const within = split === inside.length;
    const at = chain[split];
    let key: string;
    let make: () => LevelNode;
    if (at !== undefined) {
      key = map.components[at]!.id;
      make = () => component(at, !within);
    } else if (within && scope !== null) {
      const self = map.components[scope]!;
      key = OWN + self.id;
      make = () => ({ key, index: null, name: `${self.name} (own files)`, purpose: "Files no sub-component claims.", files: [], ghost: false });
    } else {
      key = UNASSIGNED;
      make = () => ({ key, index: null, name: "Unassigned", purpose: "Files no component claims.", files: [], ghost: scope !== null });
    }
    let node = nodes.get(key);
    if (!node) {
      node = make();
      nodes.set(key, node);
    }
    return node;
  };
  map.files.forEach((file, i) => {
    const node = place(i);
    if (!node.ghost) node.files.push(file);
  });
  const links = new Map<string, LevelLink>();
  for (const edge of map.imports) {
    const from = fileIndex.get(edge.from), to = fileIndex.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const a = place(from), b = place(to);
    if (a.key === b.key || (a.ghost && b.ghost)) continue;
    const id = a.key + "\n" + b.key;
    const link = links.get(id) ?? { from: a.key, to: b.key, imports: [] };
    link.imports.push(edge);
    links.set(id, link);
  }
  // A ghost only appears for an arrow; an outside component with no import to this scope adds nothing.
  const linked = new Set([...links.values()].flatMap((l) => [l.from, l.to]));
  return {
    nodes: [...nodes.values()].filter((n) => !n.ghost || linked.has(n.key)),
    links: [...links.values()].sort((x, y) => y.imports.length - x.imports.length),
  };
}

/** How many files a component owns, its sub-components' included. */
export function fileCounts(map: ComponentMap): number[] {
  const counts = map.components.map(() => 0);
  const all = chains(map);
  for (const owner of map.owners) {
    if (owner === null) continue;
    for (const c of all[owner] ?? []) counts[c]!++;
  }
  return counts;
}

/** Whether a model has given the component sub-components. */
export function hasChildren(map: ComponentMap, index: number): boolean {
  return map.components.some((c) => c.parent === index);
}
