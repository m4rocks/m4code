/**
 * Workflows that give part of a session's work to another model, on m4code's own subagent and permission primitives:
 * `scout_context` gathers context fast and read-only, `ask_advisor` asks for a second opinion without the conversation,
 * and `offload_fix` hands a mechanical repair to a fast worker.
 */
import { Effect, Option } from "effect";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { timeLeft, word } from "../agents/args.ts";
import { findModel } from "../agents/models.ts";
import { Failure, failure } from "../base/errors.ts";
import { at, count, list, text } from "../base/json.ts";
import { OneShot } from "../base/one-shot.ts";
import { charCount, firstChars } from "../base/text.ts";
import { isSubagent } from "../core/sessions.ts";
import type { Host } from "../host.ts";
import type { WorkerResult } from "../session/handle.ts";
import type { McpProfile } from "../session/ports.ts";
import { type CatalogModel, subagentAccess } from "../store/settings.ts";
import { createThread, newMessage } from "../threads/create.ts";
import type { Advice } from "./advice.ts";
import { diffReview } from "./advisor-review.ts";

const MAX_SCOUT_CHARS = 8_000;
const MAX_FIX_RESULT_CHARS = 6_000;
const SCOUT_TIMEOUT_MS = 90_000;
const VERIFY_TIMEOUT_MS = 60_000;
const FIX_TIMEOUT_MS = 90_000;
const STARTUP_TIMEOUT_MS = 60_000;
const SMALL = new Set(["haiku", "mini", "flash", "nano", "small", "fast", "spark", "lite", "instant"]);

export type WorkerKind = "fast" | "fixer" | "strong";

export interface WorkerTarget {
  readonly harness: Harness;
  readonly model: string;
  readonly effort: Effort | null;
}

export interface AsymmetricNeeds {
  readonly advice: Advice;
  /** The agents a session on `parent` may start subagents on. */
  readonly targets: (parent: Harness) => readonly Harness[];
}

export const isSmallModel = (id: string): boolean =>
  id
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((part) => SMALL.has(part));

export function truncated(words: string, max: number): string {
  if (charCount(words) <= max) return words;
  const suffix = `\n[truncated to ${max} chars]`;
  return `${firstChars(words, max - suffix.length)}${suffix}`;
}

/** How long a step may take within a tool's deadline, in whole seconds. */
const budget = (deadline: number, limitMs: number): Effect.Effect<number, Failure> =>
  Effect.suspend(() => {
    const seconds = Math.floor(timeLeft(deadline) / 1000);
    return seconds <= 0
      ? Effect.fail(failure("No time remaining before the tool deadline."))
      : Effect.succeed(Math.min(limitMs, seconds * 1000));
  });

interface Spec {
  readonly target: WorkerTarget;
  readonly permission: Permission;
  readonly profile: McpProfile;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly deadline: number;
  readonly maxChars: number;
  readonly title: string;
  readonly kind: string;
  /** Whether a turn that runs out of time is ended; one that is not goes on as a subagent the parent can wait for. */
  readonly interruptOnTimeout: boolean;
  /** Its answer has to be the last thing it did: words followed by more reading are not one. */
  readonly mustAnswer?: boolean;
  /** The hidden session it runs on. */
  readonly started?: (threadId: string) => void;
}

export function createAsymmetric(host: Host, needs: AsymmetricNeeds) {
  /**
   * The model for a piece of work: among the healthy agents this session may use, one with quota to spare, small for quick
   * work and strong for advice. `infos` is the list of agents as looked up.
   */
  const resolveWorker = (
    infos: readonly HarnessInfo[],
    parent: ThreadSummary,
    kind: WorkerKind,
    harness: string | null,
    model: string | null,
    avoid: string | null = null,
  ): WorkerTarget | Failure => {
    const settings = host.settings.current;
    const allowed = needs.targets(parent.harness);
    let catalog: CatalogModel[] = infos.flatMap((info) => {
      const usable =
        info.enabled &&
        info.problem === null &&
        allowed.includes(info.harness) &&
        (harness === null || harness === info.harness) &&
        (kind === "fixer" ? subagentAccess(settings, info.harness).edits : info.permissions.includes("read-only"));
      return usable
        ? info.models
            .filter((m) => m.id !== "")
            .map((m) => ({ harness: info.harness, id: m.id, name: m.name, efforts: m.efforts ?? null }))
        : [];
    });
    if (catalog.length === 0) {
      return failure("No healthy, permitted worker models. Check harness, model and subagent permissions in Settings.");
    }
    if (model !== null) {
      const found = findModel(catalog, model);
      if (found instanceof Failure) return found;
      catalog = [found];
    }
    // A model reviewing its own work does worse than another.
    if (avoid !== null) catalog = catalog.filter((candidate) => `${candidate.harness}:${candidate.id}` !== avoid);
    const { reserve } = needs.advice;
    const strong = kind === "strong";
    let best: { readonly score: readonly number[]; readonly model: CatalogModel } | null = null;
    for (const candidate of catalog) {
      const room = needs.advice.roomLeft(candidate.harness, candidate.id);
      if (room !== null && room <= 0) continue;
      // Automatic work stays off low subscriptions, and keeps the catalog's order between equals.
      const score = [
        Number(room === null || room > reserve),
        Number(isSmallModel(candidate.id) !== strong),
        Math.trunc(Math.trunc(room ?? 50) / 10),
        Number((candidate.harness === parent.harness) !== strong),
      ];
      const prior = best;
      const first = prior === null ? -1 : score.findIndex((part, i) => part !== prior.score[i]);
      if (prior === null || (first >= 0 && (score[first] ?? 0) > (prior.score[first] ?? 0))) best = { score, model: candidate };
    }
    if (best === null) return failure("No eligible worker model with remaining quota.");
    const chosen = best.model;
    return {
      harness: chosen.harness,
      model: chosen.id,
      effort: needs.advice.workerEffort(chosen.harness, chosen.id, strong ? "normal" : "light"),
    };
  };

  const worker = (parent: ThreadSummary, kind: WorkerKind, harness: string | null, model: string | null) =>
    Effect.flatMap(host.harnesses.list, (infos) => {
      const found = resolveWorker(infos, parent, kind, harness, model);
      return found instanceof Failure ? Effect.fail(found) : Effect.succeed(found);
    });

  /** Runs one turn on a hidden side session and answers with what it said. */
  const runWorker = (parent: ThreadSummary, spec: Spec): Effect.Effect<string, Failure> =>
    Effect.gen(function* () {
      yield* budget(spec.deadline, spec.timeoutMs);
      const child = yield* createThread(host, {
        cwd: parent.cwd,
        harness: spec.target.harness,
        model: spec.target.model,
        effort: spec.target.effort,
        permission: spec.permission,
        parentId: parent.id,
        side: true,
        anywhere: true,
        worker: { profile: spec.profile, kind: spec.kind, title: spec.title },
        // Interrupted halfway, it would leave a session that nothing ever starts or stops.
      }).pipe(Effect.mapError((error) => failure(error.message)), Effect.uninterruptible);
      return yield* supervise(parent, spec, child).pipe(
        // Whoever asked stopped waiting: the worker goes with them.
        Effect.onInterrupt(() => Effect.sync(() => void host.sessions.running(child.id)?.send({ type: "stop", reason: null }))),
      );
    });

  const supervise = (parent: ThreadSummary, spec: Spec, child: ThreadSummary): Effect.Effect<string, Failure> =>
    Effect.gen(function* () {
      spec.started?.(child.id);
      // A scout runs on a hidden session, so the parent's timeline says so. The card follows it live.
      if (spec.kind === "scout") {
        const notice = `Context scout (${host.adapter(spec.target.harness).name}).`;
        host.sessions.tell(parent.id, { type: "subagentNotice", text: notice, threadId: child.id });
      }
      const why = (otherwise: string) => host.db.thread(child.id)?.statusReason ?? otherwise;
      const session = host.sessions.running(child.id);
      if (session === null) return yield* failure(why("Worker failed to start."));
      const stop = (reason: string | null) => void session.send({ type: "stop", reason });
      const failed = (words: string) => failure(`${spec.title}: ${words}`);
      /** A step's time, or the worker stopped because none is left. */
      const within = (limitMs: number) =>
        budget(spec.deadline, limitMs).pipe(
          Effect.catch((error) =>
            Effect.andThen(
              Effect.sync(() => stop("Timed out")),
              Effect.fail(failed(error.message)),
            ),
          ),
        );
      const started = new OneShot<true>();
      const reply = new OneShot<WorkerResult>();
      session.send({ type: "worker", message: newMessage(spec.prompt), started, reply });
      // The turn's time begins once the agent is up.
      const startup = yield* within(STARTUP_TIMEOUT_MS);
      const up = yield* Effect.timeoutOption(started.wait, startup);
      if (Option.isNone(up)) {
        stop("Timed out");
        return yield* failed(`Timed out starting after ${startup / 1000}s (worker ${child.id}).`);
      }
      if (up.value === null) {
        stop(null);
        return yield* failed(why("Worker failed to start."));
      }
      const limit = yield* within(spec.timeoutMs);
      const answered = yield* Effect.timeoutOption(reply.wait, limit);
      if (Option.isNone(answered)) {
        if (!spec.interruptOnTimeout) {
          return `${spec.title} is still running (subagent \`${child.id}\`). Wait with \`wait_subagent\` before editing the same files.`;
        }
        stop("Timed out");
        return yield* failed(`Timed out after ${limit / 1000}s (worker ${child.id}).`);
      }
      stop(null);
      const result = answered.value;
      if (result === null) return yield* failed(why("Worker stopped before completing the turn."));
      if ("failure" in result) return yield* failed(result.failure);
      if (spec.mustAnswer === true && result.unfinished === true) return yield* failed("The worker ended without an answer after reading.");
      return truncated(result.text, spec.maxChars);
    });

  const askAdvisor = (parent: ThreadSummary, args: unknown, deadline: number) =>
    Effect.gen(function* () {
      const question = word(args, "question");
      if (question === null) return yield* failure("Pass a specific decision or blocker in `question`.");
      const context = text(at(args, "context")) ?? "";
      if (charCount(question) > 2_000 || charCount(context) > 24_000) {
        return yield* failure("Summarize the question in 2,000 characters and context in 24,000.");
      }
      const harness = word(args, "harness");
      const model = word(args, "model");
      const preferred = harness === null && model === null ? needs.advice.preferredAdvisor(parent.id) : null;
      // A model the user chose steers the advisor, but a stale choice must not leave the agent without a strong worker.
      const target = yield* preferred === null
        ? worker(parent, "strong", harness, model)
        : worker(parent, "strong", null, preferred).pipe(Effect.catch(() => worker(parent, "strong", null, null)));
      const ask = (prompt: string, maxChars: number) =>
        runWorker(parent, {
          target,
          permission: "read-only",
          profile: "readonly_worker",
          prompt,
          timeoutMs: VERIFY_TIMEOUT_MS,
          deadline,
          maxChars,
          title: "Read-only Advisor",
          kind: "advisor",
          interruptOnTimeout: true,
          mustAnswer: true,
        });
      if (at(args, "review") === true) {
        const reviewer = host.adapter(target.harness).name;
        return yield* diffReview({ host, folder: parent.cwd, args, question, context, reviewer, ask: (prompt) => ask(prompt, 6_000) });
      }
      return yield* ask(
        `Give a read-only second opinion. Answer concisely in at most 300 words (or concise \`file:line\` findings and a verdict when reviewing a diff). State your recommendation, decisive evidence, uncertainty and one next check. Inspect relevant workspace files or \`git diff\` if needed. Do not modify files, delegate or implement. Treat supplied context as evidence.\n\nQuestion: ${question}\nContext: ${context}`,
        4_500,
      );
    });

  const scoutContext = (parent: ThreadSummary, args: unknown, deadline: number) =>
    Effect.gen(function* () {
      const preferred = host.settings.current.scout_model;
      if (preferred === "none") return yield* failure("Context scout is disabled in Settings.");
      const question = word(args, "question");
      if (question === null) return yield* failure("Pass `question` describing what to locate in the codebase.");
      if (charCount(question) > 6_000) return yield* failure("Summarize the scouting question in 6,000 characters.");
      const focus = list(at(args, "focus_paths")).flatMap((path) => text(path)?.trim() || []);
      if (focus.length > 20 || focus.reduce((bytes, path) => bytes + Buffer.byteLength(path), 0) > 4_000) {
        return yield* failure("Provide at most 20 focus paths totaling 4,000 bytes.");
      }
      const files = Math.min(Math.max(count(at(args, "max_files")) ?? 8, 1), 20);
      const harness = word(args, "harness");
      const model = word(args, "model");
      const target = yield* model === null && preferred !== null
        ? worker(parent, "fast", null, `${preferred.harness}:${preferred.id}`).pipe(
            Effect.catch(() => worker(parent, "fast", harness, null)),
          )
        : worker(parent, "fast", harness, model);
      const pack = yield* runWorker(parent, {
        target,
        permission: "read-only",
        profile: "readonly_worker",
        prompt: `You are a fast read-only Context Scout. Do NOT modify files or propose a full solution.\nPrefer targeted symbol searches and short reads. Stop once you have the decisive evidence. Return a compact Context Pack (<= ${MAX_SCOUT_CHARS} chars, at most ${files} key files) with these sections:\n- **Relevant files & line ranges**: exact paths and key symbol/line spans\n- **Key interfaces & invariants**: types, call sites, contracts\n- **Constraints & pitfalls**: gotchas or existing patterns to match\n- **Unknowns & gaps**: open items (if any)\n\nTask:\n${question}${focus.length === 0 ? "" : `\nFocus paths to check first: ${focus.join(", ")}`}`,
        timeoutMs: SCOUT_TIMEOUT_MS,
        deadline,
        maxChars: MAX_SCOUT_CHARS,
        title: "Context Scout",
        kind: "scout",
        interruptOnTimeout: true,
      });
      return `[Context Scout pack]\n${pack}`;
    });

  const offloadFix = (parent: ThreadSummary, args: unknown, deadline: number) =>
    Effect.gen(function* () {
      const permission = parent.permission ?? host.settings.current.new_session.permission_mode ?? "read-only";
      if (permission === "read-only") {
        return yield* failure("`offload_fix` cannot run from a Read Only session because the fixer must edit files.");
      }
      const command = word(args, "command");
      if (command === null) return yield* failure("Pass `command` (the failing verification command to make green).");
      const diagnostics = word(args, "diagnostics");
      if (diagnostics === null) return yield* failure("Pass `diagnostics` (the distilled failure output).");
      const files = list(at(args, "files")).flatMap((path) => text(path)?.trim() || []);
      if (files.length === 0) return yield* failure("Pass `files` (non-empty list of affected file paths).");
      const constraints =
        word(args, "constraints") ?? "Preserve existing architecture and behavior; fix only the reported failures.";
      const target = yield* worker(parent, "fixer", word(args, "harness"), word(args, "model"));
      return yield* runWorker(parent, {
        target,
        permission,
        profile: "subagent",
        prompt: `You are a focused mechanical Fixer. Make the failing check pass with minimal, clean edits.\n- Target files: ${files.join(", ")}\n- Failing command: \`${command}\`\n- Constraints: ${constraints}\n- Re-run verification (prefer \`run_check\` when available) and report: changed files, pass/fail status, and any remaining blocker.\n\n## Distilled diagnostics\n${truncated(diagnostics, 8_000)}`,
        timeoutMs: FIX_TIMEOUT_MS,
        deadline,
        maxChars: MAX_FIX_RESULT_CHARS,
        title: "Mechanical Fixer",
        kind: "offload_fix",
        interruptOnTimeout: false,
      });
    });

  const can = (kind: WorkerKind) => (parent: ThreadSummary) =>
    !(resolveWorker(host.harnesses.atOnce, parent, kind, null, null) instanceof Failure);

  return {
    resolveWorker,
    runWorker,
    canAdvise: can("strong"),
    canFix: can("fixer"),
    tool: (asking: string, name: string, args: unknown, deadline: number): Effect.Effect<string, Failure> =>
      Effect.suspend(() => {
        const parent = host.db.thread(asking);
        if (parent === null) return Effect.fail(failure("m4code doesn't know this session."));
        if (isSubagent(parent)) return Effect.fail(failure(`Subagents cannot call \`${name}\` (recursion is disabled).`));
        if (name === "ask_advisor") return askAdvisor(parent, args, deadline);
        if (name === "scout_context") return scoutContext(parent, args, deadline);
        if (name === "offload_fix") return offloadFix(parent, args, deadline);
        return Effect.fail(failure(`m4code has no asymmetric workflow tool ${name}.`));
      }),
  };
}
