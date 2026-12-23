import { describe, expect, it } from "vite-plus/test";

import type { GithubDetail } from "@/protocol/GithubDetail";
import type { GithubEntry } from "@/protocol/GithubEntry";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPr } from "@/protocol/GithubPr";
import type { GithubRepo } from "@/protocol/GithubRepo";
import type { GithubReviewComment } from "@/protocol/GithubReviewComment";

import { branchAction, closeChoices, conversationRows, mergeMethods, mergeStatus, quoted } from "./detail.logic";

const check = (result: string) => ({ name: result, result, url: "" });

function pull(pr: Partial<GithubPr> = {}, item: Partial<GithubItem> = {}): GithubDetail {
  return {
    item: {
      kind: "pulls", id: "P", number: 1, title: "t", state: "open", notPlanned: false, draft: false, url: "", author: "ana", created: 0, updated: 0,
      comments: 0, labels: [], assignees: [], milestone: null, review: null, checks: null, head: "fix/a", base: "main", ...item,
    },
    body: "", assoc: "", edited: false, locked: false, mine: false, canUpdate: true, canClose: true, canReopen: true, reactions: [], timeline: [], next: null, files: [],
    pr: {
      mergedBy: null, mergeable: "MERGEABLE", mergeState: "CLEAN", headOid: "abc", headRepo: "o/r", crossRepo: false, headExists: true, canDeleteBranch: true,
      canUpdateBranch: false, additions: 0, deletions: 0, files: 0, commits: 0, requested: [], reviews: [], checks: [], autoMerge: null, canAdminMerge: false, canAutoMerge: false, ...pr,
    },
  };
}

const repo = (info: Partial<GithubRepo["info"]> = {}): GithubRepo => ({
  repo: { owner: "o", name: "r", url: "https://github.com/o/r", host: null },
  branch: null,
  info: {
    id: "R", private: false, viewer: "me", permission: "WRITE", issuesEnabled: true, allowMerge: true, allowSquash: true, allowRebase: true,
    deleteBranchOnMerge: false, allowAutoMerge: false, defaultBranch: "main", canTriage: true, canWrite: true, ...info,
  },
});

describe("mergeStatus", () => {
  it("merges what GitHub calls clean, and says how the checks went", () => {
    expect(mergeStatus(pull({ checks: [check("SUCCESS"), check("SKIPPED")] }))).toEqual({ tone: "open", text: "Ready to merge, 2 checks passed", fix: null, canMerge: true });
  });

  it("names the first thing in the way", () => {
    const failing = { checks: [check("FAILURE"), check("SUCCESS")] };
    const say = (...args: Parameters<typeof pull>) => {
      const { text, fix, canMerge } = mergeStatus(pull(...args))!;
      return [text, fix, canMerge];
    };
    expect(say({ ...failing, mergeable: "CONFLICTING", mergeState: "DIRTY" })).toEqual(["Conflicts with main", "conflicts", false]);
    expect(say({ mergeState: "DRAFT" }, { draft: true })).toEqual(["Still a draft", "ready", false]);
    // A failed check that is not required does not stop the merge.
    expect(say({ ...failing, mergeState: "UNSTABLE" })).toEqual(["1 check failed", "checks", true]);
    expect(say({ mergeState: "BLOCKED" }, { review: "REVIEW_REQUIRED" })).toEqual(["Needs an approving review", null, false]);
    expect(say({ mergeState: "BLOCKED", checks: [check("PENDING")] })).toEqual(["1 check running", null, false]);
    expect(say({ mergeState: "BEHIND" })).toEqual(["Behind main", "update", false]);
    expect(say({ mergeable: "UNKNOWN", mergeState: "UNKNOWN" })).toEqual(["GitHub is checking whether this can merge", null, false]);
    expect(say({ mergeState: "BLOCKED", autoMerge: { who: "me", method: "SQUASH" } })).toEqual(["Merges by itself once GitHub allows it", "cancelAuto", false]);
  });

  it("lets an administrator past a rule, but not past a conflict or a draft", () => {
    const admin = { canAdminMerge: true };
    expect(mergeStatus(pull({ ...admin, mergeState: "BLOCKED" }))!.canMerge).toBe(true);
    expect(mergeStatus(pull({ ...admin, mergeState: "DIRTY" }))!.canMerge).toBe(false);
    expect(mergeStatus(pull({ ...admin, mergeState: "BLOCKED" }, { draft: true }))!.canMerge).toBe(false);
  });

  it("has nothing to say once it is closed", () => {
    expect(mergeStatus(pull({}, { state: "merged" }))).toBeNull();
  });
});

describe("the branch of a pull request", () => {
  const merged = { state: "merged" as const };
  it("can be deleted once merged or closed, then restored", () => {
    expect(branchAction(pull({}, merged), repo())).toBe("delete");
    expect(branchAction(pull({}, { state: "closed" }), repo())).toBe("delete");
    expect(branchAction(pull({ headExists: false }, merged), repo())).toBe("restore");
  });

  it("is left alone while the pull request is open, on a default branch, and where the viewer may not", () => {
    expect(branchAction(pull(), repo())).toBeNull();
    expect(branchAction(pull({}, { ...merged, head: "main" }), repo())).toBeNull();
    expect(branchAction(pull({ canDeleteBranch: false }, merged), repo())).toBeNull();
    expect(branchAction(pull({ crossRepo: true, canDeleteBranch: false }, merged), repo())).toBeNull();
    expect(branchAction(pull({ crossRepo: true, headExists: false }, merged), repo())).toBeNull();
  });

  it("goes with the pull request only where it can be deleted", () => {
    const labels = (detail: GithubDetail) => closeChoices(detail, repo()).map((choice) => choice.label);
    expect(labels(pull())).toEqual(["Close pull request", "Close and delete branch"]);
    expect(labels(pull({ headExists: false }))).toEqual(["Close pull request"]);
    expect(labels({ ...pull(), pr: null })).toEqual(["Close as completed", "Close as not planned"]);
    expect(labels({ ...pull(), canClose: false })).toEqual([]);
    expect(labels(pull({}, { state: "closed" }))).toEqual([]);
  });
});

it("offers only the ways of merging the repository allows", () => {
  expect(mergeMethods(repo({ allowMerge: false })).map((entry) => entry.method)).toEqual(["squash", "rebase"]);
});

describe("conversationRows", () => {
  const comment = (id: string, replyTo: string | null = null): GithubReviewComment => ({
    id, replyTo, thread: null, author: "bo", created: 0, body: id, path: "a.rs", line: 1, hunk: "", outdated: false,
  });
  const review = (comments: GithubReviewComment[], over: { body?: string; state?: string } = {}): GithubEntry => ({
    type: "review", review: { author: "bo", state: "COMMENTED", body: "", created: 0, comments, ...over },
  });
  const event = (what: string): GithubEntry => ({ type: "event", event: { actor: "bo", what, label: null, created: 0 } });
  const shape = (timeline: GithubEntry[]) => conversationRows(timeline).map((row) =>
    row.type === "review" ? row.threads.map((thread) => [thread.root.id, ...thread.replies.map((reply) => reply.id)]) : row.type === "quiet" ? row.entries.length : row.type);

  it("puts an answer in its thread and drops the empty review it came in", () => {
    expect(shape([review([comment("a"), comment("b")]), review([comment("c", "a")])])).toEqual([[["a", "c"], ["b"]]]);
  });

  it("keeps a review that says something beside its answers", () => {
    expect(shape([review([comment("a")]), review([comment("c", "a")], { state: "APPROVED" })])).toEqual([[["a", "c"]], []]);
    expect(shape([review([comment("a")]), review([comment("c", "a")], { body: "Thanks" })])).toEqual([[["a", "c"]], []]);
  });

  it("keeps an answer whose thread is not loaded", () => {
    expect(shape([review([comment("c", "elsewhere")])])).toEqual([[["c"]]]);
  });

  it("gathers what merely happened into runs", () => {
    expect(shape([event("a"), event("b"), review([comment("a")]), event("c")])).toEqual([2, [["a"]], 1]);
  });
});

it("quotes every line", () => {
  expect(quoted("one\n\ntwo\n")).toBe("> one\n> \n> two\n\n");
});
