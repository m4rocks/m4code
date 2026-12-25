import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Lower layers must not depend on the machinery that assembles or serves them.
type Rule = { folder: string; forbidden: string[]; why: string };
const SERVING = ["rpc", "server", "bridge", "peers"];
const RUNNING = ["session", "threads", "agents", "core", "harness", ...SERVING];
const rules: Rule[] = [
  { folder: "base", forbidden: ["*"], why: "base is independent of other host modules" },
  { folder: "store", forbidden: ["platform", "git", "files", "mcp", ...RUNNING], why: "the store knows only its data" },
  { folder: "platform", forbidden: ["git", "files", "mcp", ...RUNNING], why: "platform code knows nothing of sessions" },
  { folder: "git", forbidden: RUNNING, why: "git works on folders, not sessions" },
  { folder: "files", forbidden: RUNNING, why: "files work on folders, not sessions" },
  { folder: "harness", forbidden: RUNNING.filter((name) => name !== "harness"), why: "adapters are driven by a session and never reach back" },
  { folder: "session", forbidden: ["threads", "agents", ...SERVING], why: "a session reaches the rest of the host through its ports" },
  { folder: "core", forbidden: ["threads", "agents", ...SERVING], why: "the core is used by the calls, not the other way round" },
  { folder: "server", forbidden: ["session", "threads", "agents", "rpc", "bridge", "peers"], why: "the server carries messages without knowing them" },
];

export type Import = { specifier: string; line: number; typeOnly: boolean };

// Imports and re-exports may span lines; comments are blanked to preserve offsets.
export function scanImports(source: string): Import[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (comment) => comment.replace(/[^\r\n]/g, " "));
  const pattern = /\b(import|export)\s+(type\s+)?(?:[^;"']*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  return Array.from(clean.matchAll(pattern), (match) => ({
    specifier: match[3] ?? match[4],
    line: clean.slice(0, match.index).split("\n").length,
    typeOnly: Boolean(match[2]),
  }));
}

export function violations(file: string, source: string, root: string): string[] {
  const host = resolve(root, "host");
  const origin = relative(host, resolve(root, file)).split(sep)[0];
  const result: string[] = [];
  for (const item of scanImports(source)) {
    const spec = item.specifier;
    let rule = "";
    if (spec === "electron" || spec.startsWith("electron/")) rule = "host must not import electron";
    else if (spec.startsWith("@/") && !(spec.startsWith("@/protocol/") && item.typeOnly)) rule = "host may import only protocol types from src";
    else if (spec.startsWith(".")) {
      const target = resolve(dirname(resolve(root, file)), spec);
      const fromRoot = relative(root, target).split(sep);
      if (fromRoot[0] === "src") rule = "host may import only protocol types from src via @/protocol";
      const parts = relative(host, target).split(sep);
      const targetFolder = parts[0] ?? "";
      const assembles = ["main.ts", "start.ts", "compose.ts", "test-host.ts"];
      // A shared test kit (`test-*.ts`) builds its hosts from the test host, as the tests that use it would.
      const kit = /(^|[\\/])test-[\w-]+\.ts$/.test(file) && targetFolder === "test-host.ts";
      if (parts.length === 1 && assembles.includes(targetFolder) && !assembles.includes(origin ?? "") && !kit) rule = "only the entry points assemble the host";
      for (const entry of rules) {
        if (origin === entry.folder && targetFolder !== origin && !targetFolder.startsWith("..") && (entry.forbidden.includes("*") || entry.forbidden.includes(targetFolder))) rule = entry.why;
      }
    }
    if (rule) result.push(`${file}:${item.line}: ${rule} (${spec})`);
  }
  return result;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.[cm]?tsx?$/.test(entry.name) && !/\.(?:test|spec)\.[cm]?tsx?$/.test(entry.name) ? [path] : [];
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const errors = files(resolve(root, "host")).flatMap((file) => violations(relative(root, file), readFileSync(file, "utf8"), root));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Host import rules passed");
}
