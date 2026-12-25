/** Reading what a completion reviewer answered. Anything but a clear verdict is no review at all. */

export type Verdict =
  | { readonly kind: "approved" }
  | { readonly kind: "changes"; readonly findings: string; readonly count: number }
  | { readonly kind: "incomplete"; readonly reason: string };

/** A line without the Markdown around it. */
const plain = (line: string): string =>
  line
    .replaceAll("**", "")
    .replaceAll("__", "")
    .replace(/^[\s>#*_`-]+|[\s*_`.!]+$/g, "");

/** `APPROVE`, `REQUEST_CHANGES`, or null for any other line. */
const verdictOf = (line: string): string | null => /^verdict\s*:\s*(approve|request_changes)$/i.exec(plain(line))?.[1]?.toUpperCase() ?? null;

/** The required fixes listed, as far as they are a list: its items at the left margin. */
function countFindings(body: string): number {
  const lines = body.split("\n");
  const from = lines.findIndex((line) => /required fixes/i.test(line));
  const rest = lines.slice(from + 1);
  const to = rest.findIndex((line) => /optional improvements/i.test(line));
  return rest.slice(0, to < 0 ? rest.length : to).filter((line) => /^(\d+[.)]|[-*+]|#{3,}\s*\d+[.)])\s+\S/.test(line)).length;
}

type Head =
  | { readonly kind: "approve" | "changes"; readonly body: string }
  | { readonly kind: "incomplete"; readonly reason: string };

const incomplete = (reason: string) => ({ kind: "incomplete" as const, reason });

/** The one verdict a reply opens with, and what follows it. */
function headOf(reply: string): Head {
  const lines = reply.split("\n").map((line) => line.trimEnd());
  const first = lines.findIndex((line) => plain(line) !== "");
  if (first < 0) return incomplete("the reviewer gave an empty answer");
  const verdict = verdictOf(lines[first] ?? "");
  if (verdict === null) return incomplete("the reviewer's answer did not start with a verdict");
  const body = lines.slice(first + 1).join("\n").trim();
  if (body.split("\n").some((line) => (verdictOf(line) ?? verdict) !== verdict)) return incomplete("the reviewer gave two verdicts");
  if (verdict === "APPROVE") return { kind: "approve", body };
  return body === "" ? incomplete("the reviewer asked for changes without naming any") : { kind: "changes", body };
}

/** A completion review's verdict: an approval has to be all it says. */
export function parseVerdict(reply: string): Verdict {
  const head = headOf(reply);
  if (head.kind === "incomplete") return head;
  if (head.kind === "changes") return { kind: "changes", findings: head.body, count: countFindings(head.body) };
  return head.body.split("\n").every((line) => plain(line) === "") ? { kind: "approved" } : incomplete("the reviewer approved and went on to say more");
}

export interface Coverage {
  readonly verdict: "approved" | "changes" | "incomplete";
  /** Why it is incomplete. */
  readonly reason: string | null;
  /** What it found, or what it checked. */
  readonly evidence: string;
  /** Files of the scope it did not say it reviewed. */
  readonly uncovered: readonly string[];
}

const SECTION = /^(covered|evidence)\s*:?\s*(.*)$/i;

/** A path as a reviewer may write it in a list. */
const pathOf = (item: string): string =>
  item
    .trim()
    .replace(/^[-*+]\s+|^\d+[.)]\s+/, "")
    .replace(/^[`*]+|[`*]+$/g, "")
    .replace(/:\d+(-\d+)?$/, "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");

/**
 * A diff review of `scope`: its verdict, what it says it covered under `COVERED:`, and the rest. An approval clears the
 * change only when it covers every file of it.
 */
export function parseCoverage(reply: string, scope: readonly string[]): Coverage {
  const head = headOf(reply);
  if (head.kind === "incomplete") return { verdict: "incomplete", reason: head.reason, evidence: reply.trim(), uncovered: scope };
  const covered = new Set<string>();
  const rest: string[] = [];
  let section: "covered" | "evidence" | null = null;
  for (const line of head.body.split("\n")) {
    const opened = SECTION.exec(plain(line));
    if (opened) section = (opened[1] ?? "").toLowerCase() as "covered" | "evidence";
    const words = opened ? (opened[2] ?? "") : line;
    if (section === "covered") {
      for (const item of words.split(",")) {
        const path = pathOf(item);
        if (path !== "") covered.add(path);
      }
    }
    else if (words.trim() !== "") rest.push(section === null ? line : words);
    // Words before either heading are the findings of a change request, and no part of a clean approval.
    if (section === null && head.kind === "approve" && plain(line) !== "") {
      return { verdict: "incomplete", reason: "the reviewer approved and went on to say more", evidence: head.body, uncovered: scope };
    }
  }
  const uncovered = scope.filter((path) => !covered.has(path));
  const evidence = rest.join("\n").trim();
  if (head.kind === "changes") return { verdict: "changes", reason: null, evidence, uncovered };
  const objects = /required fixes|must fix|not lgtm/i.test(evidence);
  const reason = objects
    ? "the reviewer approved and objected at once"
    : covered.size === 0
      ? "the reviewer did not say what it covered"
      : uncovered.length > 0
        ? "the reviewer approved only part of the change"
        : null;
  return { verdict: reason === null ? "approved" : "incomplete", reason, evidence, uncovered };
}
