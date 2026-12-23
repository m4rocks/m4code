import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubCheck } from "@/protocol/GithubCheck";
import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubMergeMethod } from "@/protocol/GithubMergeMethod";
import type { GithubRepo } from "@/protocol/GithubRepo";
import type { GithubReview } from "@/protocol/GithubReview";
import type { GithubReviewComment } from "@/protocol/GithubReviewComment";

import { checkTone, plural, type Tone } from "../pane.logic";

/** How the checks of a commit came out. */
export function checkCounts(checks: Pick<GithubCheck, "result">[]): { passed: number; failed: number; running: number } {
  const counts = { passed: 0, failed: 0, running: 0 };
  for (const check of checks) {
    const tone = checkTone(check.result);
    counts[tone === "open" ? "passed" : tone === "closed" ? "failed" : "running"] += 1;
  }
  return counts;
}

export interface MergeStatus {
  tone: Tone;
  text: string;
  /** The one thing that would move it on, when the pane can do it. */
  fix: "ready" | "conflicts" | "checks" | "update" | "cancelAuto" | null;
  /** GitHub would take a merge from this viewer now. */
  canMerge: boolean;
}

/** Merge states in which GitHub merges for anyone who may write, and those only an administrator gets past. */
const MERGES = ["CLEAN", "UNSTABLE", "HAS_HOOKS"];
const ADMIN_MERGES = ["BLOCKED", "BEHIND"];

/** Whether the viewer may comment and react: a locked conversation is for those who look after the repository. */
export function mayWrite({ locked }: Pick<GithubDetail, "locked">, { info }: GithubRepo): boolean {
  return !locked || info.canTriage;
}

/** What stands between an open pull request and its merge, the first reason only. Null once it is closed. */
export function mergeStatus({ item, pr }: Pick<GithubDetail, "item" | "pr">): MergeStatus | null {
  if (pr === null || item.state !== "open") return null;
  const conflicts = pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY";
  const canMerge = !item.draft && !conflicts && (MERGES.includes(pr.mergeState) || (pr.canAdminMerge && ADMIN_MERGES.includes(pr.mergeState)));
  const say = (tone: Tone, text: string, fix: MergeStatus["fix"] = null): MergeStatus => ({ tone, text, fix, canMerge });
  const { failed, running, passed } = checkCounts(pr.checks);

  if (conflicts) return say("closed", `Conflicts with ${item.base}`, "conflicts");
  if (item.draft) return say("neutral", "Still a draft", "ready");
  if (failed > 0) return say("closed", `${plural(failed, "check")} failed`, "checks");
  if (pr.autoMerge !== null) return say("pending", "Merges by itself once GitHub allows it", "cancelAuto");
  if (item.review === "CHANGES_REQUESTED") return say("closed", "Changes requested");
  if (item.review === "REVIEW_REQUIRED") return say("pending", "Needs an approving review");
  if (running > 0) return say("pending", `${plural(running, "check")} running`);
  if (pr.mergeState === "BEHIND") return say("pending", `Behind ${item.base}`, "update");
  if (pr.mergeable === "UNKNOWN" || pr.mergeState === "UNKNOWN") return say("pending", "GitHub is checking whether this can merge");
  if (!MERGES.includes(pr.mergeState)) return say("pending", "Blocked by a rule of this repository");
  return say("open", passed > 0 ? `Ready to merge, ${plural(passed, "check")} passed` : "Ready to merge");
}

export function mergeMethods({ info }: GithubRepo): { method: GithubMergeMethod; label: string }[] {
  const all: { method: GithubMergeMethod; label: string; on: boolean }[] = [
    { method: "squash", label: "Squash", on: info.allowSquash },
    { method: "merge", label: "Merge commit", on: info.allowMerge },
    { method: "rebase", label: "Rebase", on: info.allowRebase },
  ];
  return all.filter((entry) => entry.on).map(({ method, label }) => ({ method, label }));
}

/** Whether the pull request's own branch can go: never a repository's default branch. */
export function canDeleteBranch({ item, pr }: Pick<GithubDetail, "item" | "pr">, repo: GithubRepo): boolean {
  if (pr === null || !pr.headExists) return false;
  if (!pr.crossRepo && item.head === repo.info.defaultBranch) return false;
  // GitHub answers for a closed one, protected branches included; while it is open writing to the repository decides.
  return pr.canDeleteBranch || (item.state === "open" && repo.info.canWrite && !pr.crossRepo);
}

/** What can be done with the branch once the pull request is done with it. */
export function branchAction(detail: Pick<GithubDetail, "item" | "pr">, repo: GithubRepo): "delete" | "restore" | null {
  const { item, pr } = detail;
  if (pr === null || item.state === "open") return null;
  if (pr.headExists) return canDeleteBranch(detail, repo) ? "delete" : null;
  return repo.info.canWrite && !pr.crossRepo ? "restore" : null;
}

export interface CloseChoice {
  label: string;
  notPlanned: boolean;
  deleteBranch: boolean;
}

/** The ways an open item can be closed; none when it is not open or the viewer may not. */
export function closeChoices(detail: GithubDetail, repo: GithubRepo): CloseChoice[] {
  if (detail.item.state !== "open" || !detail.canClose) return [];
  if (detail.pr === null) {
    return [
      { label: "Close as completed", notPlanned: false, deleteBranch: false },
      { label: "Close as not planned", notPlanned: true, deleteBranch: false },
    ];
  }
  const choices = [{ label: "Close pull request", notPlanned: false, deleteBranch: false }];
  if (canDeleteBranch(detail, repo)) choices.push({ label: "Close and delete branch", notPlanned: false, deleteBranch: true });
  return choices;
}

/** What a change says when it is done and when it could not be. `done` is null where the pane shows it, as most do: a toast would cover the dock. */
export function changeWords(change: GithubChange, number: number): { done: string | null; failed: string } {
  switch (change.type) {
    case "comment":
      return { done: null, failed: "Could not post the comment" };
    case "lineComment":
      return { done: `Commented on line ${change.line}`, failed: "Could not post the comment" };
    case "reply":
      return { done: null, failed: "Could not post the reply" };
    case "editComment":
      return { done: null, failed: "Could not save the comment" };
    case "deleteComment":
      return { done: null, failed: "Could not delete the comment" };
    case "react":
      return { done: null, failed: "Could not change the reaction" };
    case "rename":
    case "describe":
      return { done: null, failed: `Could not save #${number}` };
    case "close":
      return { done: null, failed: `Could not close #${number}` };
    case "reopen":
      return { done: null, failed: `Could not reopen #${number}` };
    case "lock":
      return { done: change.on ? "Conversation locked" : "Conversation unlocked", failed: `Could not ${change.on ? "lock" : "unlock"} the conversation` };
    case "labels":
      return { done: null, failed: "Could not change the labels" };
    case "assignees":
      return { done: null, failed: "Could not change the assignees" };
    case "milestone":
      return { done: null, failed: "Could not change the milestone" };
    case "reviewers":
      return { done: null, failed: "Could not change the reviewers" };
    case "draft":
      return { done: null, failed: "Could not change the draft state" };
    case "review":
      return { done: null, failed: change.verdict === "approve" ? `Could not approve #${number}` : "Could not send the review" };
    case "resolve":
      return { done: null, failed: `Could not ${change.on ? "resolve" : "reopen"} the thread` };
    case "merge":
      return { done: null, failed: `Could not merge #${number}` };
    case "autoMerge":
      return { done: null, failed: `Could not turn ${change.method === null ? "off" : "on"} auto-merge` };
    case "updateBranch":
      return { done: "Updating the branch", failed: "Could not update the branch" };
    case "deleteBranch":
      return { done: null, failed: "Could not delete the branch" };
    case "restoreBranch":
      return { done: null, failed: "Could not restore the branch" };
    case "rerunChecks":
      return { done: null, failed: "Could not run the checks again" };
  }
}

export interface ReviewThread {
  root: GithubReviewComment;
  replies: GithubReviewComment[];
}

type QuietEntry = Extract<GithubEntry, { type: "event" | "commit" }>;

/** The conversation as it is drawn: what people wrote, and between it the runs of things that merely happened. */
export type ConversationRow =
  | Extract<GithubEntry, { type: "comment" }>
  | { type: "review"; review: GithubReview; threads: ReviewThread[] }
  | { type: "quiet"; entries: QuietEntry[] };

/**
 * GitHub sends an answer to a review thread as a review of its own. Here it joins the thread it answers, wherever
 * that began, and the empty review it came in is dropped.
 */
export function conversationRows(timeline: GithubEntry[]): ConversationRow[] {
  const threads = new Map<string, ReviewThread>();
  const comments = timeline.flatMap((entry) => (entry.type === "review" ? entry.review.comments : []));
  for (const comment of comments) if (comment.replyTo === null) threads.set(comment.id, { root: comment, replies: [] });
  const joined = new Set<string>();
  for (const comment of comments) {
    const thread = comment.replyTo === null ? undefined : threads.get(comment.replyTo);
    if (thread === undefined) continue;
    thread.replies.push(comment);
    joined.add(comment.id);
  }

  const rows: ConversationRow[] = [];
  for (const entry of timeline) {
    if (entry.type === "comment") {
      rows.push(entry);
    } else if (entry.type === "review") {
      const { review } = entry;
      // An answer whose thread is on a page not loaded yet stands on its own.
      const own = review.comments.filter((comment) => !joined.has(comment.id));
      if (own.length === 0 && review.comments.length > 0 && review.body.trim() === "" && review.state === "COMMENTED") continue;
      rows.push({ type: "review", review, threads: own.map((comment) => threads.get(comment.id) ?? { root: comment, replies: [] }) });
    } else {
      const last = rows.at(-1);
      if (last?.type === "quiet") last.entries.push(entry);
      else rows.push({ type: "quiet", entries: [entry] });
    }
  }
  return rows;
}

/** A quoted answer to `body`, ready to be written under. */
export function quoted(body: string): string {
  return `${body.trim().split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
}
