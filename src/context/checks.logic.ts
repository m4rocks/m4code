import type { Entry } from "@/protocol/Entry";

export interface CheckRun {
  command: string;
  state: "running" | "passed" | "failed";
}

/** Commands whose outcome says whether the work holds: tests, types, lint and builds, by the tools that run them. */
const CHECK = /\b(?:tests?|spec|lint|type-?check|tsc|clippy|vitest|jest|pytest|playwright|rspec|eslint|oxlint|biome|ruff|mypy|build|check)\b/i;
/** Commands that only name one of those words: reading, searching or committing. */
const ASIDE = /^\s*(?:cat|less|head|tail|sed|awk|rg|grep|find|ls|echo|git|gh|cd|rm|cp|mv|mkdir|open|curl)\b/;

/** The part of a command line that does the checking, without a leading `cd …` or environment. */
function core(command: string): string {
  const parts = command.split(/\s*(?:&&|;)\s*/).filter((part) => part !== "");
  return (parts.find((part) => CHECK.test(part) && !ASIDE.test(part)) ?? "").trim();
}

/**
 * How each check the session ran last came out, latest first. An edit after a run does not clear it: the card says what
 * was last seen, and the conversation says when.
 */
export function latestChecks(entries: readonly Entry[], limit: number): CheckRun[] {
  const found = new Map<string, CheckRun>();
  for (let at = entries.length - 1; at >= 0 && found.size < limit; at -= 1) {
    const entry = entries[at]!;
    if (!("Tool" in entry) || entry.Tool.kind !== "execute") continue;
    const { details, status } = entry.Tool;
    const command = core(details?.command ?? "");
    if (command === "" || found.has(command)) continue;
    // A call that was cut off says nothing about the code.
    if (status === "Ended") continue;
    const code = details?.exit_code ?? null;
    found.set(command, {
      command,
      state: status === "Pending" || status === "Running" || details?.terminal_running ? "running" : status === "Failed" || (code !== null && code !== 0) ? "failed" : "passed",
    });
  }
  return [...found.values()];
}
