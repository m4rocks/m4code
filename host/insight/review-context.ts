/** What a completion review is given: which changes are worth one, how much of them fits, and the words around them. */
import { charCount, firstChars, lastChars } from "../base/text.ts";

const PRODUCTION_CHARS = 28_000;
const TEST_CHARS = 8_000;
const STAT_CHARS = 2_000;
export const CHECK_CHARS = 2_000;
const REQUEST_CHARS = 24_000;
/** With this much of a budget left, the next file is named rather than started. */
const SCRAP_CHARS = 200;
/** A change this small, in one file, is not worth a second model's time. */
const SMALL_LINES = 30;

const DOCUMENTATION = /\.(md|mdx|markdown|rst|adoc|txt)$|(^|\/)(licen[cs]e|changelog|authors|notice)$/i;
/** `.txt` files that build the program. */
const NOT_DOCUMENTATION = /(^|\/)(cmakelists|requirements[^/]*|constraints[^/]*)\.txt$/i;
const TEST = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i;

export const isDocumentation = (path: string): boolean => DOCUMENTATION.test(path) && !NOT_DOCUMENTATION.test(path);
export const isTest = (path: string): boolean => TEST.test(path);

export interface FilePatch {
  readonly path: string;
  readonly text: string;
}

export interface ReviewChanges {
  readonly stat: string;
  readonly production: string;
  readonly tests: string;
  /** Files the diff below holds part of, or nothing. */
  readonly unseen: readonly string[];
}

/** Lines added and removed, past each hunk's header. */
function changedLines(patch: string): readonly [added: number, removed: number] {
  let [added, removed, inside] = [0, 0, false];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inside = true;
    else if (inside && line.startsWith("+")) added++;
    else if (inside && line.startsWith("-")) removed++;
  }
  return [added, removed];
}

/** The files that fit a shared budget, in their order, the last of them cut at its end. */
function within(files: readonly FilePatch[], budget: number): { readonly text: string; readonly unseen: readonly string[] } {
  let [text, left] = ["", budget];
  const unseen: string[] = [];
  for (const file of files) {
    const size = charCount(file.text);
    if (size <= left) {
      text += file.text;
      left -= size;
    } else if (left > SCRAP_CHARS) {
      text += `${firstChars(file.text, left)}\n[cut here]\n`;
      left = 0;
      unseen.push(`${file.path} (cut)`);
    } else unseen.push(`${file.path} (omitted)`);
  }
  return { text, unseen };
}

/**
 * What to review of a change, given file by file with the context lines of production code (`wide`) and of tests
 * (`narrow`). Null when there is nothing worth a review: no code, or a few lines in one file.
 */
export function reviewChanges(wide: readonly FilePatch[], narrow: readonly FilePatch[]): ReviewChanges | null {
  const code = wide.filter((file) => !isDocumentation(file.path));
  const [only] = code;
  if (only === undefined) return null;
  if (code.length === 1 && changedLines(only.text).reduce((sum, lines) => sum + lines, 0) < SMALL_LINES) return null;
  return changesOf(wide, narrow);
}

/** The facts of a change and as much of it as the budgets hold, whatever its size. */
export function changesOf(wide: readonly FilePatch[], narrow: readonly FilePatch[]): ReviewChanges {
  const lines = wide.map((file) => {
    const [added, removed] = changedLines(file.text);
    return `${file.path} | +${added} -${removed}`;
  });
  const production = within(wide.filter((file) => !isDocumentation(file.path)).filter((file) => !isTest(file.path)), PRODUCTION_CHARS);
  const tests = within(narrow.filter((file) => !isDocumentation(file.path) && isTest(file.path)), TEST_CHARS);
  const stat = lines.join("\n");
  return {
    stat: charCount(stat) > STAT_CHARS ? `${firstChars(stat, STAT_CHARS)}\n[more files not listed]` : stat,
    production: production.text,
    tests: tests.text,
    unseen: [...production.unseen, ...tests.unseen],
  };
}

/** The last `run_check` of a request. */
export interface CheckRun {
  readonly passed: boolean;
  readonly output: string;
}

const SYSTEM = `You are a senior staff engineer doing ONE high-leverage diff review for a faster agent. You do not edit files.
Rules:
- Be concise (under 360 words) and surgical: name exact files, classes, methods and exact fixes.
- On \`stage='stuck'\`: diagnose the exact root cause from the check output, the request and the diff, and give the smallest concrete fix.
- On \`stage='review'\`: audit the diff (especially production code, concurrency/transaction boundaries, backward compatibility and test coverage).
  CRITICAL: Explicitly audit every DELETED or REPLACED (\`-\`) line in the diff for silent behavior regressions (dropped fallbacks, lost array/category merging, changed precedence, removed exports, or broken positional compatibility).
- Start with EITHER \`VERDICT: APPROVE\` OR \`VERDICT: REQUEST_CHANGES\` on line 1.
  If requesting changes, structure under:
  - \`### Required Fixes (Correctness & Invariants)\`: MAX 5 highest-impact bugs, silent regressions, concurrency/timeout/URL races, or missing required invariants. For EACH item include: (a) a 1-line concrete failure scenario, and (b) the smallest sufficient fix + 1 focused regression test.
  - \`### Optional Improvements\`: MAX 2 genuine structural simplifications (e.g., removing obvious duplication or avoiding brittle global monkey-patching). NEVER ask for speculative hardening, unnecessary abstractions, or exhaustive test permutations.
  If all requirements, concurrency invariants and core tests are solid, reply with ONLY \`VERDICT: APPROVE\`.
- You may read files in the workspace, and you MUST read every file listed as cut or omitted before approving. Never modify files, delegate, or run anything that changes the workspace.`;

const QUESTIONS = {
  review: "Review the current diff against every requirement, concurrency/transaction invariant, edge case, maintainability/DRY, and unit test coverage.",
  stuck: "The project's checks are failing. Diagnose the exact root cause against the task requirements and give the smallest concrete fix.",
} as const;

export type Stage = keyof typeof QUESTIONS;

export const stageOf = (check: CheckRun | null): Stage => (check?.passed === false ? "stuck" : "review");

const fence = (words: string) => `\`\`\`\n${words.trimEnd()}\n\`\`\``;

/** The titled parts that have something in them. */
const sectioned = (sections: readonly (readonly [string, string])[]) =>
  sections.flatMap(([title, words]) => (words === "" ? [] : [`## ${title}\n${words}`])).join("\n\n");

const factsOf = (changes: ReviewChanges): readonly (readonly [string, string])[] => [
  ["Git Diff Stat", changes.stat],
  ["Cut or omitted (read these; do NOT assume they are verified)", changes.unseen.join("\n")],
  ["Current Git Diff", changes.production === "" ? "" : fence(changes.production)],
  ["Test Diff", changes.tests === "" ? "" : fence(changes.tests)],
];

/** What a second opinion on a diff is asked, to answer with a verdict and what it covered. */
export function coveragePrompt(question: string, context: string, changes: ReviewChanges, scope: readonly string[]): string {
  const rules = `Review this diff read-only. Do not modify files, delegate or implement. Read workspace files as needed, and every file listed as cut or omitted. Answer concisely, in this form:
VERDICT: APPROVE or VERDICT: REQUEST_CHANGES
COVERED: the files of the scope you actually reviewed, one "- path" per line, copied as listed. Leave out any you did not.
EVIDENCE: what you checked and why it holds; for changes, the file:line findings.`;
  return `${rules}\n\n${sectioned([["Question", question], ["Context", context], ["Scope", scope.map((path) => `- ${path}`).join("\n")], ...factsOf(changes)])}`;
}

export function reviewPrompt(request: string, changes: ReviewChanges, check: CheckRun | null): string {
  const stage = stageOf(check);
  const sections: readonly (readonly [string, string])[] = [
    ["Stage", stage],
    ["Question", `${QUESTIONS[stage]}\n\nThe user's request:\n${firstChars(request, REQUEST_CHARS)}`],
    ["Last check output", check === null ? "" : `The last check ${check.passed ? "passed" : "FAILED"}.\n${fence(lastChars(check.output, CHECK_CHARS))}`],
    ...factsOf(changes),
  ];
  return `${SYSTEM}\n\n${sectioned(sections)}`;
}

/** What the agent is told. It opens as m4code's hidden messages do, so it is not drawn as the user's. */
export function followUpPrompt(stage: Stage, findings: string): string {
  const opening =
    stage === "stuck"
      ? "A senior staff engineer looked at your diff while the checks were failing. Apply the fix under `Required Fixes`"
      : "A senior staff engineer reviewed your diff. Resolve every item under `Required Fixes`";
  return `[m4code notice] Completion review. ${opening} with the SMALLEST justified change: preserve clean architecture and avoid verbose bloat or redundant defensive code. Add 1 focused regression test per distinct failure mode and consolidate any redundant tests so the test suite stays concise and readable. Apply \`Optional Improvements\` ONLY if they clearly simplify the code without adding bloat. You may reject any finding that is mistaken, with brief evidence. Then run the project's own checks and confirm they pass, ending with a compact \`Finding | Resolution | Evidence\` table. There is no second review.

${findings}`;
}

/** What an agent whose work will be reviewed is told once, beside m4code's other instructions. */
export const WORKER_RULES =
  "Your work on each request gets one completion review when you finish. Do all of it on the first pass, with concise, focused tests. Before rewriting or refactoring an existing function, preserve every existing behavior, fallback, merging rule and precedence order unless the task asks to change it. Keep the diff small and clean (shared helpers, compatible fields and exports, no invasive refactors of unrelated files). Run the project's own checks and confirm they pass.";
