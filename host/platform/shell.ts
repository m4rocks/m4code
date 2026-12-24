/** The environment programs start in, and the shell of a new terminal. */
import { Effect } from "effect";

import pkg from "../../package.json" with { type: "json" };
import { findExecutable } from "./find.ts";

/** Strips parent-terminal and nested-Claude variables so child shells and agents start clean. Call once, at startup. */
export function prepareChildEnv(env: NodeJS.ProcessEnv = process.env): void {
  const fromClaudeShell = env["CLAUDECODE"] !== undefined;
  const exact = new Set([
    "WT_SESSION",
    "WT_PROFILE_ID",
    "VTE_VERSION",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
  ]);
  const prefixes = ["ITERM_", "KITTY_", "ALACRITTY_", "WEZTERM_", "CLAUDE_CODE_SESSION", "CLAUDE_CODE_MESSAGING", "CLAUDE_CODE_BRIDGE"];
  for (const name of Object.keys(env)) {
    if (exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix)) || (fromClaudeShell && name === "NO_COLOR")) {
      delete env[name];
    }
  }
  env["TERM_PROGRAM"] = "m4code";
  env["TERM_PROGRAM_VERSION"] = pkg.version;
  env["COLORTERM"] ??= "truecolor";
}

export interface ShellCommand {
  readonly program: string;
  readonly args: string[];
}

/** Program and arguments for new terminals: `custom` if set, else the user's default interactive shell. */
export const defaultShell = (custom: string | null): Effect.Effect<ShellCommand> =>
  Effect.gen(function* () {
    if (process.platform !== "win32") {
      return { program: (custom ?? process.env["SHELL"]) || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"), args: ["-l"] };
    }
    if (custom !== null && custom !== "") return { program: custom, args: [] };
    // PowerShell first, as Windows Terminal and VS Code do: cmd.exe has no colors, no completion menu and no syntax
    // highlighting. PowerShell 7 when it is installed, else the Windows PowerShell every Windows ships.
    const found = (yield* findExecutable("pwsh")) ?? (yield* findExecutable("powershell"));
    if (found !== null) return { program: found, args: ["-NoLogo"] };
    return { program: process.env["COMSPEC"] || (yield* findExecutable("cmd")) || "cmd.exe", args: [] };
  });
