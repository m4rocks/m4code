// Rejects AI attribution in commit messages (issue #170 §15). Used as the git `commit-msg` hook and by
// `just check`, which reads the messages of commits not yet on origin/main.
//
//   node scripts/commit-msg.ts <message-file>      # as a hook
//   node scripts/commit-msg.ts --range <rev-range>  # check existing commits

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const forbidden = [
  /^co-authored-by:.*\b(claude|anthropic|openai|codex|copilot|gpt|gemini|deepseek|mistral)\b/im,
  /^claude-session:/im,
  /generated (with|by) \[?(claude|codex|copilot|chatgpt|an? ai)/i,
  /🤖/,
];

function problems(message: string): string[] {
  return forbidden.filter((pattern) => pattern.test(message)).map((pattern) => `matches ${pattern}`);
}

function messages(): { name: string; text: string }[] {
  const args = process.argv.slice(2);
  if (args[0] === "--range") {
    const log = execFileSync("git", ["log", "--format=%H%x00%B%x01", args[1] ?? "origin/main..HEAD"], { encoding: "utf8" });
    return log
      .split("\x01")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [hash, text] = entry.split("\x00");
        return { name: hash.slice(0, 10), text };
      });
  }
  return [{ name: args[0], text: readFileSync(args[0], "utf8") }];
}

let failed = false;
for (const { name, text } of messages()) {
  for (const problem of problems(text)) {
    console.error(`${name}: commit message carries AI attribution (${problem})`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
