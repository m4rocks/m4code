/**
 * Read-only Antigravity subagents. Antigravity has no read-only mode: in its default mode it writes files in the
 * workspace without asking, and `agy acp` takes no per-session settings. What it does honour is a PreToolUse hook that
 * answers `deny`, read from the `config/hooks.json` of its Gemini folder. So a read-only run starts agy with
 * `--gemini-dir` pointing at a folder in m4code's data, whose hook runs this host with `--acp --read-only-hook`, which
 * lets through only the tools that read or search. Sign-in lives in the system keyring, so the run stays signed in;
 * the user's own Antigravity rules, skills and MCP servers, kept in their own Gemini folder, don't load.
 *
 * agy runs a hook that fails, or that says nothing, as if it had allowed the tool. So the hook script answers `deny`
 * itself unless the check gave an answer.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { at, text } from "../../base/json.ts";
import { ARCHITECTURE_TOOLS, LSP_TOOLS, m4codeToolName, WORKSPACE_TOOL } from "../../mcp/tool-names.ts";

export const HOOK_ARGS = ["--acp", "--read-only-hook"] as const;

/** The tools that only read or search, by the names agy gives them. Anything else, the shell and every edit among
 * them, is denied, so a tool agy adds later is refused until it is listed here. */
const READ_TOOLS: readonly string[] = [
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "view_content_chunk",
  "list_dir",
  "list_directory",
  "grep_search",
  "find_by_name",
  "code_search",
  "codebase_search",
  "find_all_references",
  "search_web",
  "web_search",
  "read_url",
  "read_url_content",
];

/** m4code's own tools that only read, which every read-only worker may call. */
const OWN_READ_TOOLS: readonly string[] = [...LSP_TOOLS, ...ARCHITECTURE_TOOLS, WORKSPACE_TOOL];

/** ASCII only: the script echoes it through cmd, whose code page could garble anything else into JSON agy can't
 * read. */
export const DENIED =
  "m4code runs this Antigravity subagent read-only: it can read and search, but not change files or run commands. Turn on Allow edits in Settings > Custom subagents to let it.";

export type Decision = { readonly decision: "allow" } | { readonly decision: "deny"; readonly reason: string };

/** What the hook answers for a PreToolUse payload: allow a reading tool, deny the rest and anything unreadable. */
export function decision(payload: string): Decision {
  let name: string | null = null;
  try {
    name = text(at(JSON.parse(payload) as unknown, "toolCall", "name"));
  } catch {
    // Unreadable: denied below.
  }
  const own = name === null ? null : m4codeToolName(name);
  const reads = name !== null && (READ_TOOLS.includes(name) || (own !== null && OWN_READ_TOOLS.includes(own)));
  return reads ? { decision: "allow" } : { decision: "deny", reason: DENIED };
}

/** The most of a payload that is read. */
const PAYLOAD_LIMIT = 1 << 20;

/** `--acp --read-only-hook`: one PreToolUse payload on stdin, the decision on stdout. */
export async function runHook(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const parts: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk);
      parts.push(bytes);
      length += bytes.length;
      if (length >= PAYLOAD_LIMIT) break;
    }
  } catch {
    // What could not be read is denied.
  }
  output.write(`${JSON.stringify(decision(Buffer.concat(parts).subarray(0, PAYLOAD_LIMIT).toString("utf8")))}\n`);
}

/** How to start the check: this host, run as a script. */
export interface HookCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Text for `echo` in a batch file: the characters cmd treats specially are escaped where no quote hides them. */
function echoed(value: string): string {
  let quoted = false;
  return Array.from(value, (char) => {
    if (char === '"') quoted = !quoted;
    if (char === "%") return "%%";
    return !quoted && "&|<>^()".includes(char) ? `^${char}` : char;
  }).join("");
}

const shellQuoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const ANSWER_START = '{"decision":';

/** Runs the check, and denies when it can't be started, dies or says nothing. */
export function hookScript(command: HookCommand, windows: boolean = process.platform === "win32"): string {
  const denied = JSON.stringify({ decision: "deny", reason: DENIED });
  const env = Object.entries(command.env);
  const words = [command.program, ...command.args];
  if (windows) {
    const system = "%SystemRoot%\\System32";
    // One variable a word. cmd reads each side of a pipe a second time, which would expand a `%NAME%` in a path, but
    // what a variable expands to there is not read again.
    const set = words.map((word, at) => `set "M4CODE_CHECK_${at}=${word.replaceAll("%", "%%")}"`);
    const line = words.map((_, at) => `"%%M4CODE_CHECK_${at}%%"`).join(" ");
    return [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      // The paths below are UTF-8; cmd reads a batch file in the console's code page.
      `${system}\\chcp.com 65001 >nul`,
      // Set for the check alone: it never reaches agy or what agy starts.
      ...env.map(([name, value]) => `set "${name}=${value}"`),
      ...set,
      // The parentheses matter: without them a program that is not there ends the script before the `||`.
      `(${line}) | ${system}\\findstr.exe /b /l /c:"{\\"decision\\":" || echo ${echoed(denied)}`,
      "",
    ].join("\r\n");
  }
  const assigned = env.map(([name, value]) => `${name}=${shellQuoted(value)} `).join("");
  return [
    "#!/bin/sh",
    `answer=$(${assigned}${words.map(shellQuoted).join(" ")}) || answer=`,
    "case $answer in",
    `${shellQuoted(ANSWER_START)}*) printf '%s\\n' "$answer" ;;`,
    `*) echo ${shellQuoted(denied)} ;;`,
    "esac",
    "",
  ].join("\n");
}

/** agy starts the hook from its own working folder, not the hook's, so the script is named by its full path, quoted
 * for a path with spaces. */
const hooksJson = (script: string) =>
  JSON.stringify({
    "m4code-read-only": { PreToolUse: [{ matcher: "*", hooks: [{ command: `"${script}"`, timeout: 10 }] }] },
  });

/**
 * Writes `body` to `path` unless it is there already. Another read-only subagent may be running the hook at this
 * moment, and a hook file it reads half-written gives agy no answer, which agy takes as allowed. So the file is
 * written beside it and moved over it whole.
 */
function publish(path: string, body: string): void {
  try {
    if (readFileSync(path, "utf8") === body) return;
  } catch {
    // Not there yet.
  }
  const staged = `${path.slice(0, path.length - extname(path).length)}.${randomUUID()}.tmp`;
  writeFileSync(staged, body);
  try {
    if (process.platform !== "win32") chmodSync(staged, 0o755);
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

const SCRIPT_NAME = process.platform === "win32" ? "read-only-hook.cmd" : "read-only-hook.sh";

function prepareWithHook(gemini: string, body: string): string {
  const config = join(gemini, "config");
  mkdirSync(config, { recursive: true });
  const script = join(config, SCRIPT_NAME);
  publish(script, body);
  publish(join(config, "hooks.json"), hooksJson(script));
  return gemini;
}

/** The Gemini folder read-only runs use, made ready with the hook. Throws what the file system threw. */
export const prepareReadOnly = (dataDir: string, command: HookCommand): string =>
  prepareWithHook(join(dataDir, "antigravity-read-only"), hookScript(command));

/** Isolated text-generation settings: no personal extensions and no tools, including reading tools. */
export function prepareTextGeneration(dataDir: string): string {
  const denied = JSON.stringify({ decision: "deny", reason: "Tools are disabled during text generation." });
  const body = process.platform === "win32" ? `@echo off\r\necho ${denied}\r\n` : `#!/bin/sh\necho '${denied}'\n`;
  return prepareWithHook(join(dataDir, "antigravity-text-generation"), body);
}
