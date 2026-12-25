/** Candidate local imports, one family of languages at a time: what a source line names, and which scanned file that
 * resolves to. Only files in the scan can be targets, so a path taken from source text is never opened. */
import { byBytes } from "../git/order.ts";

const SCRIPT = ["ts", "tsx", "js", "jsx", "mjs", "mts", "cjs", "cts"] as const;

/** The languages whose imports the scan follows. Other scanned languages still give definitions. `jvm` is Java and
 * Kotlin, whose `import a.b.C` names a class in `a/b/C.java` or `C.kt`; `c` is C and C++, where only a quoted
 * `#include "x.h"` names a project header. */
export type Family = "script" | "rust" | "python" | "go" | "jvm" | "c";

const FAMILIES = new Map<string, Family>([
  ...[...SCRIPT, "vue", "svelte"].map((extension): [string, Family] => [extension, "script"]),
  ["rs", "rust"],
  ["py", "python"],
  ["go", "go"],
  ["java", "jvm"],
  ["kt", "jvm"],
  ["c", "c"],
  ["cpp", "c"],
  ["h", "c"],
  ["hpp", "c"],
]);

export const familyOf = (extension: string): Family | null => FAMILIES.get(extension) ?? null;

/** Reads one file's lines in order: TypeScript braces and Go blocks span several lines. */
export class Reader {
  #scriptBraces = false;
  #goBlock = false;

  /** A line too long to read ends any statement in progress. */
  skip(): void {
    this.#scriptBraces = false;
    this.#goBlock = false;
  }

  /** The things `line`, already trimmed, imports. */
  specifiers(family: Family, line: string): string[] {
    const one = (found: string | null) => (found === null ? [] : [found]);
    switch (family) {
      case "script": {
        const continuation = this.#scriptBraces && line.startsWith("} from ");
        if (["import {", "import type {", "export {"].some((prefix) => line.startsWith(prefix))) this.#scriptBraces = true;
        if (line.includes("}") || line.endsWith(";")) this.#scriptBraces = false;
        return one(scriptSpecifier(line, continuation));
      }
      case "rust":
        return rustSpecifiers(line);
      case "python":
        return pythonSpecifiers(line);
      case "go": {
        if (this.#goBlock) {
          if (!line.startsWith(")")) return one(quoted(line));
          this.#goBlock = false;
          return [];
        }
        if (!line.startsWith("import")) return [];
        const rest = line.slice("import".length).trimStart();
        if (!rest.startsWith("(")) return one(quoted(rest));
        this.#goBlock = !rest.includes(")");
        return [];
      }
      case "jvm": {
        if (!line.startsWith("import ")) return [];
        const rest = line.slice("import ".length).replace(/^static /, "");
        const path = rest.replace(/;+$/, "").split(/[ ;]/)[0] as string;
        // A wildcard names a package, not a file.
        return path === "" || path.endsWith("*") ? [] : [path];
      }
      case "c": {
        const path = /^#\s*include\s*"([^"]*)"/.exec(line)?.[1];
        return path === undefined ? [] : [path];
      }
    }
  }
}

/** The first `"…"` in a line: a Go import path, with or without an alias before it. */
function quoted(line: string): string | null {
  return /"([^"]*)"/.exec(line)?.[1] || null;
}

function rustSpecifiers(raw: string): string[] {
  const line = raw.replace(/^pub(?:\(crate\)|\(super\))? /, "");
  if (line.startsWith("mod ") && line.endsWith(";")) return [line.slice(0, -1)];
  if (!line.startsWith("use ") || !line.endsWith(";")) return [];
  const path = line.slice("use ".length, -1);
  if (!["crate::", "super::", "self::"].some((prefix) => path.startsWith(prefix))) return [];
  // `use crate::a::{b, c::D}` names several modules. Nested groups keep their prefix only.
  const open = path.indexOf("{");
  if (open < 0) return [path.split(" ")[0] as string];
  const prefix = path.slice(0, open).replace(/:+$/, "");
  const group = path.slice(open + 1);
  if (!group.endsWith("}")) return [prefix];
  const out = new Set<string>();
  let depth = 0;
  let item = "";
  for (const c of `${group.slice(0, -1)},`) {
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "," && depth === 0) {
      const name = (item.trim().split(/[{ ]/)[0] as string).trim().replace(/:+$/, "");
      out.add(name === "" || name === "self" ? prefix : `${prefix}::${name}`);
      item = "";
      continue;
    }
    if (depth === 0 || c !== "}") item += c;
  }
  return [...out];
}

function scriptSpecifier(line: string, continuation: boolean): string | null {
  let rest = line;
  if (!continuation) {
    const start = /^(?:import|export) /.exec(line);
    if (!start) return null;
    rest = line.slice(start[0].length);
  }
  const from = rest.indexOf(" from ");
  const tail = (from < 0 ? rest : rest.slice(from + " from ".length)).trimStart();
  const delimiter = tail[0];
  if (delimiter !== "'" && delimiter !== '"') return null;
  const end = tail.indexOf(delimiter, 1);
  if (end < 0) return null;
  const path = tail.slice(1, end);
  return ["./", "../", "@/"].some((prefix) => path.startsWith(prefix)) ? path : null;
}

/** `import a.b, c as d` gives `a.b` and `c`; `from .a import b, c` gives `.a.b` and `.a.c`, which resolve back to `.a`
 * when `b` is a name rather than a module. */
function pythonSpecifiers(line: string): string[] {
  const names = (list: string) =>
    list
      .replace(/^[() ]+|[() ]+$/g, "")
      .split(",")
      .map((part) => part.trim().split(/\s+/)[0] as string)
      .filter((name) => name !== "*" && name !== "");
  if (line.startsWith("import ")) return names(line.slice("import ".length));
  const at = line.indexOf(" import ");
  if (!line.startsWith("from ") || at < "from ".length) return [];
  const module = line.slice("from ".length, at).trim();
  const joiner = module.endsWith(".") ? "" : ".";
  const out = names(line.slice(at + " import ".length)).map((name) => `${module}${joiner}${name}`);
  return out.length > 0 ? out : [module];
}

/** Every scanned file under each of its path suffixes, so a dotted name finds its file without a walk per import. */
class SuffixIndex {
  #files = new Map<string, string[]>();

  insert(key: string, file: string): void {
    for (let start = 0; ; ) {
      const suffix = key.slice(start);
      const known = this.#files.get(suffix);
      if (known) known.push(file);
      else this.#files.set(suffix, [file]);
      const slash = suffix.indexOf("/");
      if (slash < 0) return;
      start += slash + 1;
    }
  }

  /** The file named by `key`, preferring the one that shares the most of the importer's folder. */
  find(key: string, from: string): string | null {
    const folder = from.split("/");
    const shared = (file: string) => {
      const parts = file.split("/");
      let n = 0;
      while (n < parts.length && parts[n] === folder[n]) n++;
      return n;
    };
    let best: { file: string; shared: number; length: number } | null = null;
    for (const file of this.#files.get(key) ?? []) {
      const found = { file, shared: shared(file), length: Buffer.byteLength(file) };
      if (!best || found.shared > best.shared || (found.shared === best.shared && found.length <= best.length)) best = found;
    }
    return best?.file ?? null;
  }
}

/** `a/./b/../c` is `a/c`; null when it climbs above the root. */
export function normalizeParts(path: string): string[] | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts;
}

/** What resolving needs beyond the scanned files: the TypeScript `@/` alias, each Go module, and the suffix indexes. */
export class Resolver {
  readonly #files: ReadonlySet<string>;
  readonly #sorted: readonly string[];
  readonly #alias: string | null;
  /** Go module folder (`""` or `dir/`) to its module path from `go.mod`. */
  readonly #goModules: ReadonlyMap<string, string>;
  /** Python modules by their path without extension; `__init__.py` under its package's path. */
  readonly #python = new SuffixIndex();
  /** Java and Kotlin classes by their path without extension. */
  readonly #jvm = new SuffixIndex();
  /** C and C++ files by their full path. */
  readonly #headers = new SuffixIndex();

  /** `files` in byte order. */
  constructor(files: readonly string[], alias: string | null, goModules: ReadonlyMap<string, string>) {
    this.#files = new Set(files);
    this.#sorted = files;
    this.#alias = alias;
    this.#goModules = goModules;
    for (const file of files) {
      const dot = file.lastIndexOf(".");
      if (dot < 0) continue;
      const stem = file.slice(0, dot);
      const family = familyOf(file.slice(dot + 1));
      if (family === "python") this.#python.insert(stem.replace(/\/__init__$/, ""), file);
      else if (family === "jvm") this.#jvm.insert(stem, file);
      else if (family === "c") this.#headers.insert(file, file);
    }
  }

  /** `base` is the Rust crate folder or the Go module folder the importing file belongs to. */
  resolve(family: Family, from: string, specifier: string, base: string | null): string | null {
    const to = this.#target(family, from, specifier, base);
    return to === from ? null : to;
  }

  #target(family: Family, from: string, specifier: string, base: string | null): string | null {
    switch (family) {
      case "script":
        return this.#script(from, specifier);
      case "rust":
        return base === null ? null : this.#rust(base, from, specifier);
      case "python":
        return this.#relativePython(from, specifier);
      case "go":
        return base === null ? null : this.#go(base, specifier);
      case "jvm":
        return dotted(this.#jvm, specifier.split("."), from);
      case "c": {
        const folder = from.slice(0, Math.max(0, from.lastIndexOf("/")));
        const local = normalizeParts(`${folder}/${specifier}`)?.join("/");
        if (local !== undefined && this.#files.has(local)) return local;
        return this.#headers.find(specifier.replace(/^(?:\.\/)+/, ""), from);
      }
    }
  }

  #relativePython(from: string, specifier: string): string | null {
    const dots = specifier.length - specifier.replace(/^\.+/, "").length;
    if (dots === 0) return dotted(this.#python, specifier.split("."), from);
    // One dot is the importer's own package; each further dot climbs one.
    const folder = from.split("/").slice(0, -1);
    for (let i = 1; i < dots; i++) if (folder.pop() === undefined) return null;
    const parts = specifier.slice(dots).split(".").filter((part) => part !== "");
    for (;;) {
      const path = [...folder, ...parts].join("/");
      for (const candidate of [`${path}.py`, `${path}/__init__.py`]) {
        if (this.#files.has(candidate)) return candidate;
      }
      if (parts.pop() === undefined) return null;
    }
  }

  /** A Go import names a package, which is a folder. The edge points at the folder's first source file. */
  #go(base: string, specifier: string): string | null {
    const module = this.#goModules.get(base);
    if (module === undefined) return null;
    let inside = "";
    if (specifier !== module) {
      if (!specifier.startsWith(`${module}/`)) return null;
      inside = specifier.slice(module.length + 1);
    }
    const folder = inside === "" ? base : `${base}${inside}/`;
    let low = 0;
    let high = this.#sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (byBytes(this.#sorted[middle] as string, folder) < 0) low = middle + 1;
      else high = middle;
    }
    for (let i = low; i < this.#sorted.length && (this.#sorted[i] as string).startsWith(folder); i++) {
      const file = this.#sorted[i] as string;
      if (!file.slice(folder.length).includes("/") && file.endsWith(".go") && !file.endsWith("_test.go")) return file;
    }
    return null;
  }

  /** `crate::`, `super::`, `self::` and `mod` resolve to the longest module path that is a scanned file. */
  #rust(crate: string, from: string, specifier: string): string | null {
    const slash = from.lastIndexOf("/");
    const [folder, file] = [from.slice(0, slash + 1), from.slice(slash + 1)];
    const crateRoot = file === "lib.rs" || file === "main.rs" || (folder === crate && folder.endsWith("bin/"));
    // The folder this file's own child modules live in.
    const own = crateRoot || file === "mod.rs" ? folder : `${folder}${file.replace(/(?:\.rs)+$/, "")}/`;
    let base = own;
    let module: string;
    if (specifier.startsWith("mod ")) module = specifier.slice("mod ".length);
    else if (specifier.startsWith("crate::")) {
      base = crate;
      module = specifier.slice("crate::".length).replaceAll("::", "/");
    } else if (specifier.startsWith("self::")) module = specifier.slice("self::".length).replaceAll("::", "/");
    else {
      let rest = specifier;
      while (rest.startsWith("super::")) {
        if (base.length <= crate.length) return null;
        const trimmed = base.replace(/\/+$/, "");
        base = trimmed.slice(0, trimmed.lastIndexOf("/") + 1);
        rest = rest.slice("super::".length);
      }
      module = rest.replaceAll("::", "/");
    }
    if (!base.startsWith(crate)) base = crate;
    while (module !== "") {
      for (const suffix of [".rs", "/mod.rs"]) {
        if (this.#files.has(`${base}${module}${suffix}`)) return `${base}${module}${suffix}`;
      }
      module = module.slice(0, Math.max(0, module.lastIndexOf("/")));
    }
    return null;
  }

  /** Relative and `@/` specifiers, trying the TypeScript extensions and `index` files. `@/` uses the root tsconfig's
   * `@/*` path, or else the nearest `src` folder above the importer. */
  #script(from: string, specifier: string): string | null {
    let parts = from.split("/").slice(0, -1);
    for (const [index, part] of specifier.split("/").entries()) {
      if (part === ".") continue;
      if (part === "..") {
        if (parts.pop() === undefined) return null;
      } else if (part === "@" && index === 0) {
        if (this.#alias !== null) parts = this.#alias.split("/").filter((p) => p !== "");
        else {
          const src = parts.lastIndexOf("src");
          if (src < 0) return null;
          parts.length = src + 1;
        }
      } else parts.push(part);
    }
    const path = parts.join("/");
    if (this.#files.has(path)) return path;
    const bare = path.replace(/\.js$/, "");
    for (const extension of SCRIPT) {
      for (const stem of ["", "/index"]) {
        if (this.#files.has(`${bare}${stem}.${extension}`)) return `${bare}${stem}.${extension}`;
      }
    }
    return null;
  }
}

/** The longest leading part of a dotted name that is a module: `a.b.Name` is `a/b`. A dotted name never shrinks to one
 * segment, because a bare tail such as `http` in `http.client` would match any project folder of that name. */
function dotted(index: SuffixIndex, parts: string[], from: string): string | null {
  const shortest = Math.min(parts.length, 2);
  while (parts.length >= shortest) {
    const found = index.find(parts.join("/"), from);
    if (found !== null) return found;
    parts.pop();
  }
  return null;
}
