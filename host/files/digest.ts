/** What the architecture model reads: the project, or one component of it, outlined as folder and file "units" with
 * their main definitions and the import counts between them. Raw scans run to hundreds of thousands of tokens, so a
 * folder is split into its children only while the outline stays within a fixed size. */
import type { Architecture } from "@/protocol/Architecture";

import { chainOf, type Node, openFiles, type Resolved, shared } from "./components.ts";
import { trim } from "./text.ts";

export const SYSTEM =
  "You map a software project's architecture into named components for a diagram that " +
  "people and coding agents navigate. Reply with one JSON object and nothing else: " +
  '{"components":[{"id":"kebab-case-id","name":"Short Name","purpose":"One sentence on what it is responsible for.","members":["folder/","file.ext"]}]}. ' +
  "Name each component for its responsibility (for example Session Host, Billing, Auth), not after its folder. " +
  "Members are units from the outline: a folder ends in / and takes everything under it, a file takes just itself. " +
  "Put every unit in exactly one component; a unit you leave out is shown as unassigned. " +
  "Group units that work together, guided by the imports between them. " +
  "When existing components are listed, reuse an id for the part it still describes.";

/** The longest outline sent; about 15k tokens. */
const BUDGET = 60_000;
const SYMBOLS_PER_UNIT = 6;
const EDGE_LINES = 200;

/** Definitions that say most about a unit come first. */
const TYPE_KINDS = new Set(["struct", "class", "interface", "trait", "enum", "type", "protocol", "object", "record", "union"]);

export interface Request {
  readonly project: string;
  readonly readme: string | null;
  readonly scan: Architecture;
  readonly resolved: Resolved;
  /** The component being broken down; null maps the whole project. */
  readonly scope: number | null;
  /** The components at this level now, which the model may keep. */
  readonly existing: readonly Node[];
  /** Components at this level the user named; they are kept as they are. */
  readonly pinned: readonly Node[];
}

export function prompt(request: Request): string {
  const scope = openFiles(request.resolved, request.scope, new Set(request.pinned.map((node) => node.id)));
  for (let limit = 160; ; limit = Math.floor((limit * 2) / 3)) {
    const text = render(request, scope, limit);
    if (Buffer.byteLength(text) <= BUDGET || limit <= 20) return Array.from(text).slice(0, BUDGET).join("");
  }
}

const tally = <K>(counts: Map<K, number>, key: K) => counts.set(key, (counts.get(key) ?? 0) + 1);

function render(request: Request, scope: readonly number[], limit: number): string {
  const { scan, resolved } = request;
  // `scope` keeps the scan's sorted order, so each unit is a contiguous run of it.
  const found = units(scope.map((i) => scan.files[i] as string), limit);
  const unitOf: (number | undefined)[] = scan.files.map(() => undefined);
  found.forEach(([, from, to], unit) => {
    for (let position = from; position < to; position++) unitOf[scope[position] as number] = unit;
  });
  const definitions: { plain: number; name: string }[][] = found.map(() => []);
  const seen = found.map(() => new Set<string>());
  for (const symbol of scan.symbols) {
    const unit = unitOf[symbol.file];
    if (unit === undefined || seen[unit]?.has(symbol.name)) continue;
    seen[unit]?.add(symbol.name);
    definitions[unit]?.push({ plain: TYPE_KINDS.has(symbol.kind) ? 0 : 1, name: symbol.name });
  }
  const scopeChain = request.scope === null ? [] : chainOf(resolved, request.scope);
  // The part of the project on the other side of a boundary import (outside the scope, or a pinned or moved file
  // inside it): the first component where its owner chain leaves the scope's chain, or -1 for an unassigned file.
  const neighbour = (file: number) => {
    const chain = chainOf(resolved, resolved.owners[file] ?? null);
    return chain[shared(chain, scopeChain)] ?? -1;
  };
  const pairs = new Map<string, number>();
  const outside = new Map<string, number>();
  for (const { from, to } of scan.imports) {
    const [a, b] = [unitOf[from], unitOf[to]];
    if (a !== undefined && b !== undefined) {
      if (a !== b) tally(pairs, `${a} ${b}`);
    } else if (a !== undefined) tally(outside, `1 ${neighbour(to)}`);
    else if (b !== undefined) tally(outside, `0 ${neighbour(from)}`);
  }
  /** Most imports first, then by the key's two numbers. */
  const ranked = (counts: Map<string, number>) =>
    [...counts]
      .map(([key, count]) => ({ key: key.split(" ").map(Number) as [number, number], count }))
      .sort((x, y) => y.count - x.count || x.key[0] - y.key[0] || x.key[1] - y.key[1]);

  let out = `Project: ${request.project}\n`;
  if (request.readme !== null && trim(request.readme) !== "") {
    out += `\nREADME (start):\n${Array.from(request.readme).slice(0, 2000).join("")}\n`;
  }
  if (request.scope === null) out += "\nTask: divide the whole project into 4 to 12 top-level components.\n";
  else {
    const component = resolved.components[request.scope] as Resolved["components"][number];
    const path = scopeChain.map((c) => resolved.components[c]?.name).join(" > ");
    out += `\nTask: divide the component "${component.name}" (${component.purpose}) into 2 to 10 sub-components. Its place in the map: ${path}.\n`;
  }
  if (request.existing.length > 0) {
    out += "\nComponents at this level now (reuse an id for the part it still describes):\n";
    for (const node of request.existing) out += `- ${node.id}: ${node.name} (${node.purpose}) members ${members(node)}\n`;
  }
  if (request.pinned.length > 0) {
    out += "\nComponents the user named, which stay as they are; their files are not in the outline:\n";
    for (const node of request.pinned) out += `- ${node.id}: ${node.name} members ${members(node)}\n`;
  }
  out += `\nOutline: ${scope.length} source files in ${found.length} units. Each line: unit, file count, main definitions.\n`;
  found.forEach(([path, from, to], unit) => {
    const names = (definitions[unit] ?? []).sort((a, b) => a.plain - b.plain).slice(0, SYMBOLS_PER_UNIT).map((d) => d.name);
    const size = path === "" || path.endsWith("/") ? ` (${to - from} files)` : "";
    out += `- ${path || "./"}${size}${names.length > 0 ? `: ${names.join(", ")}` : ""}\n`;
  });
  const between = ranked(pairs);
  if (between.length > 0) {
    out += "\nImports between units (importer -> imported: count):\n";
    for (const { key, count } of between.slice(0, EDGE_LINES)) out += `- ${found[key[0]]?.[0]} -> ${found[key[1]]?.[0]}: ${count}\n`;
  }
  const across = ranked(outside);
  if (across.length > 0) {
    out += "\nImports across this component's boundary:\n";
    for (const { key, count } of across.slice(0, 30)) {
      const name = key[1] < 0 ? "unassigned files" : resolved.components[key[1]]?.name;
      out += `- ${key[0] === 1 ? "uses" : "used by"} ${name}: ${count}\n`;
    }
  }
  return out;
}

/** A component's members for the prompt, a dozen at most, so a map of many moved files never crowds out the outline. */
function members(node: Node): string {
  const SHOWN = 12;
  const text = node.members.slice(0, SHOWN).join(", ");
  return node.members.length > SHOWN ? `${text} and ${node.members.length - SHOWN} more` : text;
}

/** A unit and the run of paths it holds. */
type Unit = readonly [path: string, from: number, to: number];

/** Folder units (ending in `/`) and file units that cover the sorted `paths`, at most `limit` of them where it can: the
 * largest folder is split into its subfolders and files while the count stays within the limit. A folder only splits
 * along its own run, so a split costs that run and allocates nothing per file. The first split always happens, so a
 * flat project still gets one unit per entry. */
export function units(paths: readonly string[], limit: number): Unit[] {
  const first = paths[0];
  if (first === undefined) return [];
  const folderEnd = (path: string) => path.lastIndexOf("/") + 1;
  let common = folderEnd(first);
  for (const path of paths) {
    while (common > 0 && !path.startsWith(first.slice(0, common))) common = folderEnd(first.slice(0, common - 1));
  }
  interface Open {
    path: string;
    from: number;
    to: number;
    splits: boolean;
  }
  const found: Open[] = [{ path: first.slice(0, common), from: 0, to: paths.length, splits: true }];
  for (;;) {
    let largest = -1;
    for (const [i, unit] of found.entries()) {
      if (!unit.splits) continue;
      const best = found[largest];
      const more = best ? unit.to - unit.from - (best.to - best.from) || best.path.length - unit.path.length : 1;
      if (more >= 0) largest = i;
    }
    const unit = found[largest];
    if (!unit) break;
    const children: Open[] = [];
    for (let position = unit.from; position < unit.to; position++) {
      const path = paths[position] as string;
      const slash = path.indexOf("/", unit.path.length);
      const child = slash < 0 ? path : path.slice(0, slash + 1);
      const last = children.at(-1);
      if (last?.path === child) last.to = position + 1;
      else children.push({ path: child, from: position, to: position + 1, splits: child.endsWith("/") });
    }
    if (unit.to - unit.from <= 1 || (found.length > 1 && found.length - 1 + children.length > limit)) {
      unit.splits = false;
      continue;
    }
    const tail = found.pop() as Open;
    if (largest < found.length) found[largest] = tail;
    found.push(...children);
  }
  return found.sort((a, b) => a.from - b.from).map((unit) => [unit.path, unit.from, unit.to]);
}
