import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { ToolCall } from "@/protocol/ToolCall";

import { at, isObject, text } from "../base/json.ts";

export const isRepoName = (value: string): boolean => /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(value);
const parsed = (raw: string | null | undefined): unknown => {
  try {
    return raw == null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
};
function item(repo: string | null, pull: boolean, raw: unknown): AttachedGithub | null {
  const value = typeof raw === "string" ? raw.replace(/^#/, "") : raw;
  if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "string" && !/^\+?\d+$/.test(value)))
    return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0 || number > 0xffff_ffff || (repo !== null && !isRepoName(repo))) return null;
  return { ...(repo === null ? {} : { repo }), pull, number };
}
export function githubUrl(value: string): AttachedGithub | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/([^/?#]+)/.exec(value);
  return match === null ? null : item(match[1]!, match[2] === "pull", match[3]);
}

/** Shell quoting and comments only: never evaluates expansions, and rejects an unfinished quote or escape. */
function words(command: string): string[] | null {
  const result: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let n = 0; n < command.length; n++) {
    const c = command[n]!;
    if (c === "\\" && quote !== "'") {
      const next = command[++n];
      if (next === undefined) return null;
      // Inside double quotes a backslash only escapes the characters a shell would otherwise act on.
      word += quote === '"' && !'$`"\\'.includes(next) ? c + next : next;
      started = true;
    } else if (quote !== "") {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === " " || c === "\t") {
      if (started) result.push(word);
      word = "";
      started = false;
    } else if (c === "#" && !started) {
      break;
    } else {
      word += c;
      started = true;
    }
  }
  if (quote !== "") return null;
  if (started) result.push(word);
  return result;
}

/** A number GitHub sent as a number; the text "7" in an answer is not one. */
const answered = (repo: string | null, pull: boolean, raw: unknown) => (typeof raw === "number" ? item(repo, pull, raw) : null);

function created(response: unknown, repo: string, pull: boolean): AttachedGithub | null {
  const result = at(response, "structuredContent") ?? response;
  const content = at(result, "content");
  const raw = text(at(Array.isArray(content) ? content[0] : null, "text")) ?? text(result);
  const object = parsed(raw) ?? result;
  const numbered = answered(repo, pull, at(object, "number"));
  if (numbered !== null) return numbered;
  const url = text(at(object, "html_url")) ?? text(at(object, "url")) ?? raw;
  const found = url === null ? null : githubUrl(url);
  return found?.pull === pull && found.repo?.toLowerCase() === repo.toLowerCase() ? found : null;
}

export function target(call: ToolCall): AttachedGithub | null {
  const details = call.details;
  if (details === undefined) return null;
  if (details.server !== null || call.kind === "fetch") {
    const request = parsed(details.request);
    const args = at(request, "arguments") ?? request;
    if (call.kind === "fetch" && details.server === null) {
      const url = text(at(args, "url"));
      return url === null ? null : githubUrl(url);
    }
    let name = (text(at(request, "tool")) ?? call.title).split("__").at(-1)!.split(": ").at(-1)!;
    if (!(details.server?.toLowerCase() === "github" || (details.server === "codex_apps" && name.startsWith("github_"))))
      return null;
    name = name.replace(/^github_/, "");
    const pulls = [
      "create_pull_request",
      "get_pull_request",
      "pull_request_read",
      "get_pr_info",
      "fetch_pr",
      "fetch_pr_patch",
      "fetch_pr_comments",
      "list_pr_changed_filenames",
      "update_pull_request",
      "merge_pull_request",
      "pull_request_review_write",
      "add_review_to_pr",
      "add_comment_to_pr",
      "list_pull_request_reviews",
    ];
    const issues = [
      "create_issue",
      "get_issue",
      "issue_read",
      "issue_write",
      "fetch_issue",
      "fetch_issue_comments",
      "update_issue",
      "add_comment_to_issue",
      "add_issue_comment",
    ];
    const pull = pulls.includes(name) || (name === "add_comment_to_issue" && typeof at(args, "pr_number") === "number");
    if (!pull && !issues.includes(name)) return null;
    const response = parsed(details.response);
    if (at(response, "isError") === true || at(response, "is_error") === true) return null;
    const owner = text(at(args, "owner"));
    const repository = text(at(args, "repo"));
    const repo =
      text(at(args, "repository_full_name")) ??
      text(at(args, "repo_full_name")) ??
      (owner !== null && repository !== null ? `${owner}/${repository}` : null);
    if (repo === null) return null;
    for (const key of ["pullNumber", "pull_number", "pr_number", "issue_number", "issueNumber", "number"])
      if (isObject(args) && Object.hasOwn(args, key)) return item(repo, pull, args[key]);
    return name.startsWith("create_") || name === "issue_write" ? created(response, repo, pull) : null;
  }
  const command = details.command?.trim();
  if (command === undefined || !/^(gh|gh\.exe) /.test(command) || /[;|&\n\r`]/.test(command)) return null;
  const tokens = words(command);
  if (tokens === null) return null;
  let repo: string | null = null;
  const args: string[] = [];
  for (let n = 1; n < tokens.length; n++) {
    const word = tokens[n]!;
    if (word === "-R" || word === "--repo") {
      repo = tokens[++n] ?? null;
      if (repo === null) return null;
    } else if (
      [
        "--json",
        "--jq",
        "-q",
        "--template",
        "-t",
        "--body",
        "-b",
        "--body-file",
        "-F",
        "--title",
        "--base",
        "-B",
        "--head",
        "-H",
        "--limit",
        "-L",
      ].includes(word)
    ) {
      if (++n >= tokens.length) return null;
    } else if (word.startsWith("--repo=")) repo = word.slice(7);
    else if (!word.startsWith("-")) args.push(word);
  }
  if (args[0] === "api" && args.length === 2) {
    const match = /^\/?repos\/([^/]+\/[^/]+)\/(pulls|issues)\/([^/?]+)(?:\?.*)?$/.exec(args[1]!);
    return match === null ? null : item(match[1]!, match[2] === "pulls", match[3]);
  }
  if (args[0] !== "pr" && args[0] !== "issue") return null;
  const pull = args[0] === "pr";
  const output = details.stdout ?? details.output;
  if (args[1] === "view" && pull && args.length === 2) {
    const result = parsed(output);
    const url = text(at(result, "url"));
    if (url !== null) {
      const found = githubUrl(url);
      return found?.pull === true ? found : null;
    }
    return answered(repo, true, at(result, "number"));
  }
  if (args[1] === "create") {
    const first = (output ?? call.content.find((part) => "Text" in part)?.Text)?.trim().split(/\r?\n/)[0];
    const found = first === undefined ? null : githubUrl(first);
    return found?.pull === pull ? found : null;
  }
  if (
    ![
      "view",
      "comment",
      "edit",
      "close",
      "reopen",
      "merge",
      "review",
      "checkout",
      "checks",
      "diff",
      "ready",
      "lock",
      "unlock",
      "pin",
      "unpin",
      "develop",
    ].includes(args[1] ?? "") ||
    args[2] === undefined
  )
    return null;
  const found = githubUrl(args[2]);
  return found?.pull === pull ? found : item(repo, pull, args[2]);
}

/** Explicit PR/issue references and link destinations, never a bare number in prose. */
export function mentions(text: string): AttachedGithub[] {
  const parts = text.split("[").map((part) => {
    const split = part.indexOf("](");
    return split >= 0 && part.slice(split + 2).startsWith("https://github.com/") ? part.slice(split + 2) : part;
  });
  const found: AttachedGithub[] = [];
  let previous = "";
  let before = "";
  for (const token of parts.flatMap((part) => part.split(/[\s[\]<>()`,;*]+/)).filter(Boolean)) {
    const word = token.replace(/[.:!?]+$/, "");
    let result = githubUrl(word);
    if (word.startsWith("#")) {
      const pull = previous.toLowerCase() === "pr" || (before.toLowerCase() === "pull" && previous.toLowerCase() === "request");
      if (pull || previous.toLowerCase() === "issue") result = item(null, pull, word);
    }
    if (result !== null) found.push(result);
    before = previous;
    previous = word;
  }
  return found;
}
