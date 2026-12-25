/**
 * Completion review: once a request is done, a second model reads what it changed and either approves it or names what to
 * fix. The session decides when; this decides whether the change is worth it, who reads it and what came of it.
 */
import { Effect } from "effect";

import type { Failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import type { Host } from "../host.ts";
import type { ReviewRequest, ReviewResult, ReviewSupport } from "../session/ports.ts";
import { type AsymmetricNeeds, createAsymmetric } from "./asymmetric.ts";
import { type CheckRun, followUpPrompt, reviewChanges, reviewPrompt, stageOf, WORKER_RULES } from "./review-context.ts";
import { changedFiles, noteReview, repositoryRoot, revisionOf } from "./review-diff.ts";
import { parseVerdict } from "./review-verdict.ts";

const REVIEW_TIMEOUT_MS = 300_000;
/** Beyond the turn, for the reviewer's agent to start. */
const STARTUP_MS = 60_000;
const MAX_REPLY_CHARS = 6_000;
const TITLE = "Completion review";

/** The request's last `run_check`, when it ran one. */
function checkOf(host: Host, threadId: string, since: number): CheckRun | null {
  const last = host.db.threadMeta(threadId)["lastCheck"];
  const ran = at(last, "at");
  return typeof ran === "number" && ran >= since ? { passed: at(last, "passed") === true, output: text(at(last, "output")) ?? "" } : null;
}

export function createReviews(host: Host, needs: AsymmetricNeeds): ReviewSupport {
  const workers = createAsymmetric(host, needs);

  const review = (request: ReviewRequest, told: { reviewer: string | null }): Effect.Effect<ReviewResult, Failure> =>
    Effect.gen(function* () {
      const { thread, folder, base } = request;
      const [wide, narrow] = yield* Effect.all([changedFiles(folder, base, 8), changedFiles(folder, base, 2)]);
      const changes = reviewChanges(wide, narrow);
      const choice = needs.advice.reviewChoice(thread.id);
      if (changes === null || choice === null) return { kind: "nothing" as const };
      const infos = yield* host.harnesses.list;
      const avoid = choice.model !== null || request.model === null ? null : `${thread.harness}:${request.model}`;
      const target = workers.resolveWorker(infos, thread, "strong", null, choice.model, avoid);
      if (target instanceof Error) return { kind: "skipped" as const, reason: target.message };
      const reviewer = host.adapter(target.harness).name;
      told.reviewer = reviewer;
      const check = checkOf(host, thread.id, request.since);
      // Kept so that an advisor asked about the same files hears they were looked at.
      const revision = yield* revisionOf(yield* repositoryRoot(folder), wide.map((file) => file.path));
      const noted = noteReview(host, revision, `Completion review (${reviewer})`);
      const reply = yield* workers.runWorker(thread, {
        target,
        permission: "read-only",
        profile: "readonly_worker",
        prompt: reviewPrompt(request.request, changes, check),
        timeoutMs: REVIEW_TIMEOUT_MS,
        deadline: Date.now() + REVIEW_TIMEOUT_MS + STARTUP_MS,
        maxChars: MAX_REPLY_CHARS,
        title: TITLE,
        kind: "review",
        interruptOnTimeout: true,
        mustAnswer: true,
        started: (threadId) => request.started(threadId, reviewer),
      }).pipe(Effect.onError(() => Effect.sync(() => noted.ended(null))));
      const verdict = parseVerdict(reply);
      noted.ended(verdict.kind === "incomplete" ? null : verdict.kind === "approved" ? "approved" : "changes requested");
      if (verdict.kind === "incomplete") return { kind: "incomplete" as const, reviewer, reason: verdict.reason };
      if (verdict.kind === "approved") return { kind: "approved" as const, reviewer, checksFailed: check?.passed === false };
      return { ...verdict, reviewer, followUp: followUpPrompt(stageOf(check), verdict.findings) };
    });

  return {
    on: (thread) => thread.parentId === null && needs.advice.reviewChoice(thread.id) !== null,
    rules: WORKER_RULES,
    run: (request) =>
      Effect.suspend(() => {
        const began = Date.now();
        const told: { reviewer: string | null } = { reviewer: null };
        const failed = (reason: string): ReviewResult => ({ kind: "incomplete", reviewer: told.reviewer, reason });
        return review(request, told).pipe(
          // The worker's own messages open with its title, which the notice says already.
          Effect.catch((error) => Effect.succeed(failed(error.message.replace(`${TITLE}: `, "")))),
          Effect.catchDefect((defect) =>
            Effect.as(Effect.logError("completion review broke", { thread: request.thread.id }, defect), failed("m4code could not run it")),
          ),
          // Never the diff, the request or the findings: those are the user's.
          Effect.tap((result) =>
            result.kind === "nothing"
              ? Effect.void
              : Effect.logInfo("completion review", {
                  thread: request.thread.id,
                  reviewer: told.reviewer,
                  outcome: result.kind,
                  seconds: Math.round((Date.now() - began) / 1000),
                  findings: result.kind === "changes" ? result.count : 0,
                }),
          ),
        );
      }),
  };
}
