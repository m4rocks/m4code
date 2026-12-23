/** Commit messages: what a model is told, what is taken from its reply, and the credits left out of it. */
import { Effect } from "effect";

import { type Failure, refuse, type RpcError } from "../base/errors.ts";
import { gitMaybe } from "./exec.ts";
import { gitLimited } from "./limit.ts";
import { root } from "./root.ts";

/** The most of a change that goes to a model, in the commit message. */
const MAX_PROMPT = 40_000;

export const SYSTEM =
  "You write git commit messages. Reply with the commit message only: no preamble, no code " +
  "fences, no quotes. First line: imperative summary, at most 72 characters. If the change warrants it, add a blank " +
  "line and a few short lines of explanation. Match the style of the recent commits when they are shown.";

/** How long the model has to write one. */
export const MESSAGE_TIMEOUT_MS = 45_000;

/** What the model needs for the message: what changed, and how this repository's messages read. */
export const messagePrompt = (cwd: string, paths: readonly string[] | null): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const tree = yield* root(cwd);
    const status = yield* gitLimited(tree, ["-c", "core.quotePath=false", "status", "--porcelain", "-uall"], paths);
    const recent = (yield* gitMaybe(tree, ["log", "-8", "--format=%s"])) ?? "";
    const patch = yield* gitLimited(tree, ["-c", "core.quotePath=false", "diff", "--no-color", "HEAD"], paths).pipe(
      Effect.orElseSucceed(() => ""),
    );
    const cut = shortened(patch);
    const more = cut.length < patch.length ? "\n[The changes are cut here.]" : "";
    return `Recent commit subjects:\n${recent}\n\nChanged files:\n${status}\n\nChanges:\n${cut}${more}\n\nWrite the commit message.`;
  });

/** The reply without the code fence a model sometimes adds anyway. */
export function cleaned(raw: string): string | null {
  let text = raw.trim();
  if (text.startsWith("```")) {
    const line = text.indexOf("\n");
    text = line < 0 ? "" : text.slice(line + 1).replace(/(?:```)+$/, "").trim();
  }
  return text === "" ? null : text;
}

/** The start of a long text, at most `MAX_PROMPT` bytes, cut on a character boundary. */
export function shortened(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_PROMPT) return text;
  let end = MAX_PROMPT;
  while (((bytes[end] as number) & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

/** Strip recognizable agent credits while keeping human trailers and examples in Markdown code blocks. */
export function withoutAgentCredits(text: string): string {
  let fence: [string, number] | null = null;
  let output = "";
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.trim();
    if (!raw.startsWith("    ") && !raw.startsWith("\t")) {
      if (fence) {
        const [mark, width]: [string, number] = fence;
        if (line.length >= width && Array.from(line).every((c) => c === mark)) fence = null;
      } else if (line.startsWith("```") || line.startsWith("~~~")) {
        const mark = line.charAt(0);
        const width = Array.from(line).findIndex((c) => c !== mark);
        fence = [mark, width < 0 ? line.length : width];
      } else if (agentCredit(line)) {
        continue;
      }
    }
    output += raw;
  }
  return output.length === text.length ? output : output.trimEnd();
}

const EMAILS = new Set([
  "noreply@anthropic.com", "claude@anthropic.com", "noreply@openai.com", "codex@openai.com", "cursoragent@cursor.com",
  "copilot@github.com", "noreply@opencode.ai", "opencode@opencode.ai", "antigravity@google.com", "vibe@mistral.ai",
]);
const TOOLS = new Set([
  "claude", "claude code", "codex", "openai codex", "cursor", "copilot", "github copilot", "opencode", "grok",
  "antigravity", "google antigravity", "vibe", "mistral vibe",
]);

function agentCredit(raw: string): boolean {
  const lower = raw.replace(/[A-Z]+/g, (upper) => upper.toLowerCase());
  const line = lower.replace(/^[-*] /, "");
  if (line.startsWith("co-authored-by:")) {
    const author = line.slice("co-authored-by:".length).trim();
    const at = author.lastIndexOf("<");
    if (author.endsWith(">") && at >= 0) {
      const [name, email] = [author.slice(0, at).trim(), author.slice(at + 1, -1)];
      return (
        EMAILS.has(email) ||
        ((name === "github copilot" || name === "copilot") && email === "noreply@github.com") ||
        /^[0-9]+\+copilot@users\.noreply\.github\.com$/.test(email)
      );
    }
  }
  const footer = line.replace(/^(?:🤖)+/u, "").trimStart();
  const generated = /^generated (?:with|by) (.*)$/s.exec(footer);
  if (!generated) return false;
  const tool = (generated[1] as string).replace(/[.!]+$/, "");
  const link = tool.startsWith("[") && tool.endsWith(")") ? tool.slice(1, -1).split("](https://") : [];
  return TOOLS.has(link.length > 1 ? (link[0] as string) : tool);
}

/**
 * `git.generateMessage`: a commit message for what changed in `cwd`. `complete` asks the side-job model, or is null
 * when none is chosen; `stripCredits` is the user's `disableAgentAttribution` setting. `paths` are ones `relatives`
 * accepted.
 */
export const generateMessage = (options: {
  readonly cwd: string;
  readonly paths: readonly string[] | null;
  readonly stripCredits: boolean;
  readonly complete: ((system: string, prompt: string) => Effect.Effect<string, RpcError>) | null;
}): Effect.Effect<string, RpcError> =>
  Effect.gen(function* () {
    if (options.complete === null) {
      return yield* refuse("unsupported", "Choose a text generation model in Settings to write commit messages.");
    }
    const prompt = yield* messagePrompt(options.cwd, options.paths).pipe(
      Effect.mapError((error) => refuse("failed", error.message)),
    );
    const reply = yield* options.complete(SYSTEM, prompt);
    const message = cleaned(options.stripCredits ? withoutAgentCredits(reply) : reply);
    if (message === null) return yield* refuse("failed", "The model wrote no commit message.");
    return message;
  });
