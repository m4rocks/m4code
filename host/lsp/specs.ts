/** Language server definitions (`SERVERS`), lookup by Monaco language or file extension, and command resolution. */
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { writeAtomic } from "../datadir.ts";
import { findExecutable } from "../platform/find.ts";

export type Program =
  | { readonly kind: "typescript" }
  | { readonly kind: "onPath"; readonly binary: string; readonly args: readonly string[]; readonly install: string };

/** A language server the host can run: Monaco language ids, file extensions (`[ext, lspLanguageId]`), root markers, and program. */
export interface Spec {
  readonly name: string;
  readonly languages: readonly string[];
  readonly extensions: readonly (readonly [ext: string, languageId: string])[];
  readonly rootMarkers: readonly string[];
  readonly program: Program;
}

export const SERVERS: readonly Spec[] = [
  {
    name: "TypeScript",
    languages: ["typescript", "javascript"],
    extensions: [
      ["ts", "typescript"],
      ["tsx", "typescriptreact"],
      ["mts", "typescript"],
      ["cts", "typescript"],
      ["js", "javascript"],
      ["jsx", "javascriptreact"],
      ["mjs", "javascript"],
      ["cjs", "javascript"],
    ],
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
    program: { kind: "typescript" },
  },
  {
    name: "Rust",
    languages: ["rust"],
    extensions: [["rs", "rust"]],
    rootMarkers: ["Cargo.toml"],
    program: { kind: "onPath", binary: "rust-analyzer", args: [], install: "rustup component add rust-analyzer" },
  },
  {
    name: "Go",
    languages: ["go"],
    extensions: [["go", "go"]],
    rootMarkers: ["go.mod"],
    program: { kind: "onPath", binary: "gopls", args: [], install: "go install golang.org/x/tools/gopls@latest" },
  },
  {
    name: "Python",
    languages: ["python"],
    extensions: [
      ["py", "python"],
      ["pyi", "python"],
    ],
    rootMarkers: ["pyproject.toml", "pyrightconfig.json", "requirements.txt", "setup.py"],
    program: { kind: "onPath", binary: "pyright-langserver", args: ["--stdio"], install: "npm install -g pyright" },
  },
  {
    name: "C and C++",
    languages: ["c", "cpp"],
    extensions: [
      ["c", "c"],
      ["h", "c"],
      ["cc", "cpp"],
      ["cpp", "cpp"],
      ["cxx", "cpp"],
      ["hpp", "cpp"],
      ["hh", "cpp"],
      ["hxx", "cpp"],
    ],
    rootMarkers: ["compile_commands.json", "CMakeLists.txt"],
    program: { kind: "onPath", binary: "clangd", args: [], install: "install clangd from LLVM" },
  },
];

export function specForLanguage(language: string): Spec | null {
  return SERVERS.find((spec) => spec.languages.includes(language)) ?? null;
}

export function specForPath(filePath: string): readonly [spec: Spec, languageId: string] | null {
  const raw = extname(filePath);
  if (raw.length <= 1) return null;
  const ext = raw.slice(1).toLowerCase();
  for (const spec of SERVERS) {
    const hit = spec.extensions.find(([e]) => e === ext);
    if (hit !== undefined) return [spec, hit[1]];
  }
  return null;
}

/** Content-addressed folder name (64-bit FNV-1a, matching `harness/claude/helper.rs`). */
function hashedFolderName(prefix: string, source: string): string {
  const bytes = Buffer.from(source, "utf8");
  let hash = 0xcbf29ce484222325n;
  const prime = 0x0100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  }
  return `${prefix}-${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Write a bundled script into a content-hashed folder inside `dataDir`, leaving matching files untouched so dev and
 * release builds never overwrite each other.
 */
export function installBundledScript(dataDir: string, prefix: string, source: string): string {
  const path = join(dataDir, hashedFolderName(prefix, source), "helper.mjs");
  try {
    if (readFileSync(path, "utf8") === source) return path;
  } catch {
    // Missing or unreadable: write fresh below.
  }
  writeAtomic(path, source);
  return path;
}

const BUNDLED_TS_SERVER = fileURLToPath(new URL("./typescript-language-server.mjs", import.meta.url));
let cachedTsSource: string | null = null;

function readBundledTypeScriptServer(): string {
  cachedTsSource ??= readFileSync(BUNDLED_TS_SERVER, "utf8");
  return cachedTsSource;
}

/** Host capabilities required to locate and prepare a language server executable. */
export interface LspEnvironment {
  readonly dataDir: string;
  readonly findExecutable?: (name: string) => Effect.Effect<string | null>;
}

/** The program and its arguments for `spec`, or why it cannot run here. */
export const specCommand = (
  spec: Spec,
  env: LspEnvironment,
): Effect.Effect<readonly [program: string, args: readonly string[]], RpcError> =>
  Effect.gen(function* () {
    const find = env.findExecutable ?? findExecutable;
    if (spec.program.kind === "typescript") {
      const node = yield* find("node");
      if (node === null) {
        return yield* refuse("not_found", "Node.js was not found on PATH, so TypeScript has no language server.");
      }
      const script = yield* Effect.try({
        try: () => installBundledScript(env.dataDir, "typescript-language-server", readBundledTypeScriptServer()),
        catch: (error) => refuse("failed", `Could not prepare the language server: ${messageOf(error)}`),
      });
      return [node, [script, "--stdio"]] as const;
    }
    const { binary, args, install } = spec.program;
    const program = yield* find(binary);
    if (program === null) {
      return yield* refuse(
        "not_found",
        `${binary} was not found on PATH, so ${spec.name} has no language server. Install it with: ${install}`,
      );
    }
    return [program, [...args]] as const;
  });
