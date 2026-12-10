// Checks the layering rules of issue #170 §4 that one crate cannot enforce by itself. Run by `just check` and CI.
//
//   node scripts/module-edges.ts
//
// - Nothing uses `shell` except the binary that starts it.
// - `protocol` holds data only: no I/O, async runtime, database, host or store.
// - `store` does not use `host`.
// - `#[cfg(feature = "gui")]` appears only in `shell/`, plus the lines in `lib.rs` and `main.rs` that declare and call it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..", "src-tauri", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".rs") ? [path] : [];
  });
}

interface Rule {
  /** Files the rule applies to, as paths relative to src-tauri/src. */
  applies: (path: string) => boolean;
  forbidden: RegExp;
  why: string;
}

const rules: Rule[] = [
  {
    applies: (path) => !path.startsWith("shell/") && path !== "main.rs" && path !== "lib.rs",
    forbidden: /\b(crate|m4code_lib)::shell\b/,
    why: "nothing uses shell",
  },
  {
    applies: (path) => path.startsWith("protocol/"),
    forbidden: /\b(tokio|rusqlite|std::fs|std::process|std::net|crate::host|crate::store)\b/,
    why: "protocol holds data only",
  },
  {
    applies: (path) => path === "store.rs" || path.startsWith("store/"),
    forbidden: /\bcrate::host\b/,
    why: "store does not use host",
  },
  {
    applies: (path) => !path.startsWith("shell/") && path !== "main.rs" && path !== "lib.rs",
    forbidden: /feature\s*=\s*"gui"/,
    why: "only shell compiles with the gui feature",
  },
  {
    applies: (path) => !path.startsWith("shell/"),
    forbidden: /\b(tauri|tauri_plugin_\w+|gtk|webkit2gtk)::/,
    why: "only shell uses Tauri",
  },
];

const failures: string[] = [];
for (const path of files(root)) {
  const rel = relative(root, path).replaceAll("\\", "/");
  const lines = readFileSync(path, "utf8").split("\n");
  for (const rule of rules) {
    if (!rule.applies(rel)) continue;
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith("//")) return;
      if (rule.forbidden.test(line)) failures.push(`src-tauri/src/${rel}:${index + 1}: ${rule.why}: ${line.trim()}`);
    });
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("module edges: ok");
