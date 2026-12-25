/**
 * `ask_advisor` over a diff: the host says what there is to review, and the answer says what became of each file of it.
 * Anything short of an approval of all of it, or findings, is a review that did not happen, and reads as one.
 */
import { Effect } from "effect";

import { Failure, failure } from "../base/errors.ts";
import { at, list, text } from "../base/json.ts";
import { git } from "../git/exec.ts";
import { changesOf, coveragePrompt, isDocumentation } from "./review-context.ts";
import { changedFiles, noteReview, repositoryRoot, revisionOf } from "./review-diff.ts";
import { parseCoverage } from "./review-verdict.ts";

export interface DiffQuestion {
  readonly host: object;
  readonly folder: string;
  readonly args: unknown;
  readonly question: string;
  readonly context: string;
  readonly reviewer: string;
  /** One read-only turn of the reviewer. */
  readonly ask: (prompt: string) => Effect.Effect<string, Failure>;
}

const within = (path: string, wanted: string) => path === wanted || path.startsWith(`${wanted}/`);

export const diffReview = ({ host, folder, args, question, context, reviewer, ask }: DiffQuestion): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const base = text(at(args, "base"))?.trim() || "HEAD";
    const commit = yield* git(folder, ["rev-parse", "--verify", "-q", "--end-of-options", `${base}^{commit}`]).pipe(
      Effect.mapError(() => failure(`A diff review needs a git repository with a commit; \`${base}\` names none here.`)),
      Effect.map((out) => out.trim()),
    );
    const [wide, narrow] = yield* Effect.all([changedFiles(folder, commit, 8), changedFiles(folder, commit, 2)]);
    const changed = wide.map((file) => file.path);
    const wanted = list(at(args, "paths")).flatMap((path) => text(path)?.trim().replaceAll("\\", "/").replace(/^\.\/|\/+$/g, "") || []);
    const unknown = wanted.filter((entry) => !changed.some((path) => within(path, entry)));
    if (unknown.length > 0) return yield* failure(`Not among the files changed since ${base}: ${unknown.join(", ")}.`);
    const scope = wanted.length === 0 ? changed : changed.filter((path) => wanted.some((entry) => within(path, entry)));
    if (scope.length === 0) return yield* failure(`Nothing to review: no file differs from ${base}.`);
    const scoped = (files: typeof wide) => files.filter((file) => scope.includes(file.path));
    const changes = changesOf(scoped(wide), scoped(narrow));
    const unshown = scope.filter(isDocumentation).map((path) => `${path} (documentation, not shown)`);

    const noted = noteReview(host, yield* revisionOf(yield* repositoryRoot(folder), scope), `An advisor (${reviewer})`);
    const coverage = yield* ask(coveragePrompt(question, context, { ...changes, unseen: [...changes.unseen, ...unshown] }, scope)).pipe(
      Effect.map((reply) => parseCoverage(reply, scope)),
      Effect.catch((error) => Effect.succeed({ verdict: "incomplete" as const, reason: error.message, evidence: "", uncovered: scope })),
      Effect.onInterrupt(() => Effect.sync(() => noted.ended(null))),
    );
    const clean = coverage.verdict !== "incomplete" && coverage.uncovered.length === 0;
    noted.ended(clean ? (coverage.verdict === "approved" ? "approved" : "changes requested") : null);

    const outside = changed.length - scope.length;
    const verdict = {
      approved: "APPROVED",
      changes: "CHANGES REQUESTED",
      incomplete: `INCOMPLETE (${coverage.reason?.replace(/\.$/, "")}). This change has NOT been reviewed clean.`,
    }[coverage.verdict];
    const report = [
      `Diff review by ${reviewer}.`,
      `Scope (${scope.length} changed since ${base}${outside > 0 ? `; ${outside} more outside \`paths\`, not reviewed` : ""}): ${scope.join(", ")}`,
      `Verdict: ${verdict}`,
      `Uncovered: ${coverage.uncovered.length === 0 ? "none" : coverage.uncovered.join(", ")}`,
      ...(noted.note === null ? [] : [`Note: ${noted.note}`]),
      ...(coverage.evidence === "" ? [] : ["", coverage.evidence]),
    ].join("\n");
    return coverage.verdict === "incomplete" ? yield* new Failure({ message: report }) : report;
  });
