/**
 * The stored component tree, how it resolves against a scan, and the checks a model's proposal passes before it is
 * kept. A component names folders and files ("members"), never import edges: those are counted from the scan.
 *
 * Resolution is hierarchical. A file goes to the top-level component with the longest member that matches it, then to
 * that component's child with the longest match, and so on. A child can therefore only own files its parent owns, and
 * every level partitions the files, whatever a model proposed or the project has become since. Two things the user
 * decided come first: a file or folder they moved goes straight to its component, and among siblings a component they
 * named (pinned) keeps every file it matches.
 */
import type { Component } from "@/protocol/Component";

import { byBytes } from "../git/order.ts";
import { trim, words } from "./text.ts";

/** The most components one level may hold; past it a map stops being a map. */
const LEVEL_LIMIT = 16;

export interface Node {
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly parent: string | null;
  /** Folders (ending in `/`) and files, relative to the project root. */
  readonly members: readonly string[];
  readonly explored: boolean;
  readonly pinned: boolean;
}

export interface Stored {
  readonly components: readonly Node[];
  /** Files and folders the user moved, to the id of the component that owns them. The longest matching path wins; a
   * move to a component that is gone is ignored. */
  readonly moves: Readonly<Record<string, string>>;
}

export const EMPTY: Stored = { components: [], moves: {} };

export type Changed<A> = { readonly value: A } | { readonly error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** A stored map read back; an empty one when it is not one. */
export function decodeStored(value: unknown): Stored {
  if (!isObject(value) || !Array.isArray(value["components"])) return EMPTY;
  const moves = value["moves"] ?? {};
  if (!isObject(moves) || !isStrings(Object.values(moves))) return EMPTY;
  const components: Node[] = [];
  for (const raw of value["components"] as unknown[]) {
    if (!isObject(raw)) return EMPTY;
    const { id, name, purpose, members } = raw;
    const [parent, explored, pinned] = [raw["parent"] ?? null, raw["explored"] ?? false, raw["pinned"] ?? false];
    if (typeof id !== "string" || typeof name !== "string" || typeof purpose !== "string" || !isStrings(members)) return EMPTY;
    if ((parent !== null && typeof parent !== "string") || typeof explored !== "boolean" || typeof pinned !== "boolean") {
      return EMPTY;
    }
    components.push({ id, name, purpose, parent, members, explored, pinned });
  }
  return { components, moves: moves as Record<string, string> };
}

/** The tree against one scan: the components that own files, parents first, and each file's deepest owner. */
export interface Resolved {
  readonly components: readonly Component[];
  readonly owners: readonly (number | null)[];
  /** Each component and its ancestors, root first. */
  readonly chains: readonly (readonly number[])[];
  /** The files whose owner the user chose. */
  readonly moved: readonly boolean[];
}

export function indexOf(resolved: Resolved, id: string): number | null {
  const at = resolved.components.findIndex((component) => component.id === id);
  return at < 0 ? null : at;
}

/** The component and its ancestors, root first; empty for none. */
export function chainOf(resolved: Resolved, at: number | null): readonly number[] {
  return at === null ? [] : (resolved.chains[at] as readonly number[]);
}

/** Whether `file` belongs to `scope` or one of its descendants; every file belongs to the whole project (null). */
function within(resolved: Resolved, file: number, scope: number | null): boolean {
  if (scope === null) return true;
  for (let at = resolved.owners[file] ?? null; at !== null; at = (resolved.components[at] as Component).parent) {
    if (at === scope) return true;
  }
  return false;
}

/** The files a mapping of `scope` may hand out: those under it, minus files the user moved and files a pinned
 * component at that level owns. The outline shows only these, and a proposal can only claim these. */
export function openFiles(resolved: Resolved, scope: number | null, pinned: ReadonlySet<string>): number[] {
  const depth = scope === null ? 0 : chainOf(resolved, scope).length;
  return resolved.owners.flatMap((owner, i) => {
    if (!within(resolved, i, scope) || resolved.moved[i]) return [];
    const here = chainOf(resolved, owner)[depth];
    return here === undefined || !pinned.has((resolved.components[here] as Component).id) ? [i] : [];
  });
}

/** How many leading components two chains share. */
export function shared(a: readonly number[], b: readonly number[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

const matches = (member: string, file: string) => (member.endsWith("/") ? file.startsWith(member) : member === file);

/** The child that claims `file`: a pinned child that matches it at all, otherwise the longest matching member, the
 * first child on a tie. */
function claim(nodes: readonly Node[], children: readonly number[], file: string): number | null {
  let best: { pinned: number; length: number; child: number } | null = null;
  for (const child of children) {
    const node = nodes[child] as Node;
    for (const member of node.members) {
      const [pinned, length] = [Number(node.pinned), Buffer.byteLength(member)];
      if (matches(member, file) && (!best || pinned > best.pinned || (pinned === best.pinned && length > best.length))) {
        best = { pinned, length, child };
      }
    }
  }
  return best?.child ?? null;
}

/** The component of the longest moved path that covers `file`. */
function movedTo(moves: Stored["moves"], file: string): string | null {
  let best: { length: number; id: string } | null = null;
  for (const [path, id] of Object.entries(moves)) {
    const length = Buffer.byteLength(path);
    if (matches(path, file) && (!best || length >= best.length)) best = { length, id };
  }
  return best?.id ?? null;
}

export function resolve(stored: Stored, files: readonly string[]): Resolved {
  const nodes = stored.components;
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  // Children by parent node, with the top level in the last slot.
  const top = nodes.length;
  const children: number[][] = Array.from({ length: top + 1 }, () => []);
  nodes.forEach((node, i) => {
    // A node whose parent is gone is unreachable, and so is everything under it.
    const parent = node.parent === null ? top : index.get(node.parent);
    if (parent !== undefined && parent !== i) (children[parent] as number[]).push(i);
  });
  const kids = (parent: number | null) => children[parent ?? top] as number[];
  // Each reachable node's chain from the top, for moves, which skip the descent.
  const nodeChain = new Map<number, number[]>();
  const walk: [number, number[]][] = kids(null).map((n) => [n, [n]]);
  for (let next = walk.pop(); next; next = walk.pop()) {
    const [node, chain] = next;
    if (nodeChain.has(node) || chain.length > top) continue;
    for (const child of kids(node)) walk.push([child, [...chain, child]]);
    nodeChain.set(node, chain);
  }
  const deepest: (number | null)[] = [];
  const moved: boolean[] = [];
  const owned: number[] = nodes.map(() => 0);
  for (const file of files) {
    const id = movedTo(stored.moves, file);
    const at = id === null ? undefined : index.get(id);
    const target = at === undefined ? undefined : nodeChain.get(at);
    moved.push(target !== undefined);
    if (target) {
      for (const n of target) owned[n] = (owned[n] as number) + 1;
      deepest.push(target.at(-1) ?? null);
      continue;
    }
    let owner: number | null = null;
    let level = kids(null);
    // Bounded by the node count, so a stored cycle cannot loop forever.
    for (let i = 0; i <= top; i++) {
      const child = claim(nodes, level, file);
      if (child === null) break;
      owned[child] = (owned[child] as number) + 1;
      owner = child;
      level = kids(child);
    }
    deepest.push(owner);
  }
  // Parents before children, keeping the stored order among siblings; a node that owns nothing is left out.
  const components: Component[] = [];
  const chains: number[][] = [];
  const wire = new Map<number, number>();
  const stack: [number, number | null][] = kids(null).map((n): [number, null] => [n, null]).reverse();
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [node, parent] = next;
    if (owned[node] === 0 || wire.has(node)) continue;
    const at = components.length;
    wire.set(node, at);
    const { id, name, purpose, explored, pinned } = nodes[node] as Node;
    components.push({ id, name, purpose, parent, explored, pinned });
    chains.push([...(parent === null ? [] : (chains[parent] as number[])), at]);
    for (const child of [...kids(node)].reverse()) stack.push([child, at]);
  }
  return { components, owners: deepest.map((n) => (n === null ? null : (wire.get(n) ?? null))), chains, moved };
}

interface Proposed {
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly members: readonly string[];
}

/** The JSON object in a model's reply, which may sit inside a code fence or follow a sentence. */
function parseProposal(reply: string): Changed<Proposed[]> {
  const [start, end] = [reply.indexOf("{"), reply.lastIndexOf("}")];
  if (start < 0 || end < 0) return { error: "The model's reply held no JSON." };
  const wrong = (why: string): Changed<Proposed[]> => ({ error: `The model's reply was not the requested JSON: ${why}` });
  let value: unknown;
  try {
    value = JSON.parse(reply.slice(start, end + 1));
  } catch (error) {
    return wrong((error as Error).message);
  }
  if (!isObject(value) || !Array.isArray(value["components"])) return wrong("missing field `components`");
  const parts: Proposed[] = [];
  for (const raw of value["components"] as unknown[]) {
    if (!isObject(raw)) return wrong("a component is not an object");
    const or = (key: string, fallback: unknown) => (raw[key] === undefined ? fallback : raw[key]);
    const [id, name, purpose, members] = [or("id", ""), or("name", ""), or("purpose", ""), or("members", [])];
    if (typeof id !== "string" || typeof name !== "string" || typeof purpose !== "string" || !isStrings(members)) {
      return wrong("a field has the wrong type");
    }
    parts.push({ id, name, purpose, members });
  }
  return { value: parts };
}

const clean = (text: string, limit: number) => Array.from(words(text).join(" ")).slice(0, limit).join("");

/** Lowercase ASCII letters, digits and dashes; a name with none of them (in another script, say) becomes
 * `component`. */
export function slug(text: string): string {
  const dashed = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return dashed.slice(0, 48).replace(/-+$/, "") || "component";
}

/** A member as the scan knows it: a file in scope, or a folder holding at least one. Null for anything else. */
function member(raw: string, scope: readonly string[]): string | null {
  const path = trim(raw).replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (path === "" || path.includes("..")) return null;
  if (!path.endsWith("/") && scope.includes(path)) return path;
  const folder = `${path.replace(/\/+$/, "")}/`;
  return scope.some((file) => file.startsWith(folder)) ? folder : null;
}

/** Drop nodes whose parent is gone, and everything under them, so a reused id never picks up a stale subtree. */
function pruneOrphans(stored: Stored): Stored {
  let components = stored.components;
  for (;;) {
    const ids = new Set(components.map((node) => node.id));
    const kept = components.filter((node) => node.parent === null || ids.has(node.parent));
    if (kept.length === components.length) break;
    components = kept;
  }
  const ids = new Set(components.map((node) => node.id));
  return { components, moves: Object.fromEntries(Object.entries(stored.moves).filter(([, id]) => ids.has(id))) };
}

interface Draft {
  readonly name: string;
  readonly purpose: string;
  readonly members: readonly string[];
  readonly named: string;
  readonly files: Set<number>;
}

/**
 * Replace the children of `scope` (the whole project's top level when null) with a model's proposal. Pinned components
 * and moved files stay as they are and are out of the proposal's reach. A proposed part keeps an old id when it names
 * it or owns at least half the same files, best matches first, so the subtree under it, a zoom position and an agent's
 * reference all survive.
 */
export function apply(stored: Stored, files: readonly string[], scope: string | null, reply: string): Changed<Stored> {
  const resolved = resolve(stored, files);
  const scopeIndex = scope === null ? null : indexOf(resolved, scope);
  if (scope !== null && scopeIndex === null) return { error: "That component is no longer in the map." };
  const depth = scopeIndex === null ? 0 : chainOf(resolved, scopeIndex).length;
  const level = stored.components.filter((node) => node.parent === scope);
  const pinned = level.filter((node) => node.pinned);
  // The component at this level that owns a file now, by wire index.
  const atLevel = (file: number) => chainOf(resolved, resolved.owners[file] ?? null)[depth];
  const inScope = openFiles(resolved, scopeIndex, new Set(pinned.map((node) => node.id)));
  const scopePaths = inScope.map((i) => files[i] as string);
  const replaced = level.filter((node) => !node.pinned);
  const replacedIds = new Set(replaced.map((node) => node.id));
  // The files each replaced component owns now, in one pass.
  const oldFiles = new Map<string, Set<number>>();
  for (const file of inScope) {
    const at = atLevel(file);
    const id = at === undefined ? undefined : (resolved.components[at] as Component).id;
    if (id === undefined || !replacedIds.has(id)) continue;
    const known = oldFiles.get(id);
    if (known) known.add(file);
    else oldFiles.set(id, new Set([file]));
  }

  const proposal = parseProposal(reply);
  if ("error" in proposal) return proposal;
  const drafts: Draft[] = [];
  for (const proposed of proposal.value) {
    // Only parts that name something count towards the level's limit.
    if (drafts.length + pinned.length >= LEVEL_LIMIT) break;
    const name = clean(proposed.name, 60);
    const members = [...new Set(proposed.members.flatMap((m) => member(m, scopePaths) ?? []))];
    if (name === "" || members.length === 0) continue;
    const named = slug(trim(proposed.id) === "" ? name : proposed.id);
    drafts.push({ name, purpose: clean(proposed.purpose, 200), members, named, files: new Set() });
  }
  // What each proposed part would own once its siblings take their longer members: the sets ids are matched on.
  for (const file of inScope) {
    let best: { length: number; draft: Draft } | null = null;
    for (const draft of drafts) {
      for (const m of draft.members) {
        const length = Buffer.byteLength(m);
        if (matches(m, files[file] as string) && (!best || length > best.length)) best = { length, draft };
      }
    }
    best?.draft.files.add(file);
  }
  const ids: (string | null)[] = drafts.map(() => null);
  const reused = new Set<string>();
  const reuse = (draft: number, old: string) => {
    if (ids[draft] !== null || reused.has(old)) return;
    reused.add(old);
    ids[draft] = old;
  };
  drafts.forEach((draft, d) => {
    if (replacedIds.has(draft.named)) reuse(d, draft.named);
  });
  const pairs: { overlap: number; draft: number; old: string }[] = [];
  drafts.forEach((draft, d) => {
    if (ids[d] !== null) return;
    for (const [old, owned] of oldFiles) {
      const both = [...owned].filter((file) => draft.files.has(file)).length;
      const overlap = both / Math.max(1, owned.size + draft.files.size - both);
      if (overlap >= 0.5) pairs.push({ overlap, draft: d, old });
    }
  });
  for (const pair of pairs.sort((a, b) => b.overlap - a.overlap || a.draft - b.draft)) reuse(pair.draft, pair.old);
  const taken = new Set(stored.components.map((node) => node.id));
  const fresh = drafts.map((draft, d): Node => {
    let id = ids[d] ?? null;
    if (id === null) {
      id = draft.named;
      for (let n = 2; taken.has(id); n++) id = `${draft.named}-${n}`;
      taken.add(id);
    }
    const explored = replaced.find((node) => node.id === id)?.explored ?? false;
    return { id, name: draft.name, purpose: draft.purpose, parent: scope, members: draft.members, explored, pinned: false };
  });
  // Everything outside the replaced level stays; a replaced part that did not come back takes its subtree with it.
  const kept = stored.components
    .filter((node) => !replacedIds.has(node.id))
    .map((node) => (node.id === scope ? { ...node, explored: true } : node));
  const next: Stored = { components: [...kept, ...fresh], moves: stored.moves };
  // A proposed part that ends up owning nothing (a longer member or a pinned part took its files) is not kept.
  const alive = new Set(resolve(next, files).components.map((component) => component.id));
  const freshIds = fresh.map((node) => node.id);
  const survivors = freshIds.filter((id) => alive.has(id)).length;
  const added = new Set(freshIds);
  const pruned = pruneOrphans({ ...next, components: next.components.filter((n) => !added.has(n.id) || alive.has(n.id)) });
  if (scope === null && survivors + pinned.length < 2) {
    return { error: "The model named fewer than two parts that match the project's files." };
  }
  if (scope !== null && survivors === 0) return { error: "The model named no sub-components that match this component's files." };
  return { value: pruned };
}

/** Name a component as the user wants it; mapping again keeps it as it is. */
export function rename(stored: Stored, id: string, name: string): Changed<Stored> {
  const at = stored.components.findIndex((node) => node.id === id);
  if (at < 0) return { error: "That component is no longer in the map." };
  const cleaned = clean(name, 60);
  if (cleaned === "") return { error: "Give the component a name." };
  const components = stored.components.map((node, i) => (i === at ? { ...node, name: cleaned, pinned: true } : node));
  return { value: { ...stored, components } };
}

/** Move a file or folder to component `id`, at any level. It stays there through any mapping until moved again. */
export function assign(stored: Stored, files: readonly string[], path: string, id: string): Changed<Stored> {
  const found = member(path, files);
  if (found === null) return { error: "That path is not a scanned file or folder." };
  if (!stored.components.some((node) => node.id === id)) return { error: "That component is no longer in the map." };
  const moves = Object.entries({ ...stored.moves, [found]: id }).sort(([a], [b]) => byBytes(a, b));
  return { value: { ...stored, moves: Object.fromEntries(moves) } };
}
