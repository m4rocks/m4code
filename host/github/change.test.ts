import { describe, expect, it } from "vite-plus/test";

import type { GithubChange } from "@/protocol/GithubChange";

import { refused, run } from "../git/test-repo.ts";
import { calls, deleteBranch, failedRuns, mutationText, restoreBranch } from "./change.ts";
import { onGithub } from "./cli.ts";

const repo = onGithub("o/r")!;
const one = (change: GithubChange) => {
  const found = calls(repo, 7, change);
  expect(found).toHaveLength(1);
  return found[0];
};
const rest = (method: string, path: string, body: unknown) => ({ method, path, body });

describe("changes", () => {
  it("says why when closing, and reopening undoes it", () => {
    expect(one({ type: "close", notPlanned: false })).toEqual(rest("PATCH", "repos/o/r/issues/7", { state: "closed" }));
    expect(one({ type: "close", notPlanned: true })).toEqual(
      rest("PATCH", "repos/o/r/issues/7", { state: "closed", state_reason: "not_planned" }),
    );
    expect(one({ type: "reopen" })).toEqual(rest("PATCH", "repos/o/r/issues/7", { state: "open" }));
  });

  it("names the commit that was seen in a merge and a review", () => {
    expect(one({ type: "merge", method: "squash", head: "abc" })).toEqual(
      rest("PUT", "repos/o/r/pulls/7/merge", { merge_method: "squash", sha: "abc" }),
    );
    expect(one({ type: "review", verdict: "requestChanges", body: "no", head: "abc" })).toEqual(
      rest("POST", "repos/o/r/pulls/7/reviews", { event: "REQUEST_CHANGES", body: "no", commit_id: "abc" }),
    );
    expect(one({ type: "autoMerge", id: "P", method: "rebase" })).toEqual({
      mutation: "enablePullRequestAutoMerge",
      input: { pullRequestId: "P", mergeMethod: "REBASE" },
    });
  });

  it("lands a line comment on the side it was made on", () => {
    for (const [old, side] of [[true, "LEFT"], [false, "RIGHT"]] as const) {
      expect(one({ type: "lineComment", path: "a.rs", line: 3, old, body: "x", head: "abc" })).toEqual(
        rest("POST", "repos/o/r/pulls/7/comments", { path: "a.rs", line: 3, side, body: "x", commit_id: "abc" }),
      );
    }
  });

  it("asks or lets go reviewers only when there are any", () => {
    const change = (add: string[], remove: string[]) => calls(repo, 7, { type: "reviewers", add, remove });
    const path = "repos/o/r/pulls/7/requested_reviewers";
    expect(change(["ana"], [])).toEqual([rest("POST", path, { reviewers: ["ana"] })]);
    expect(change([], ["bo"])).toEqual([rest("DELETE", path, { reviewers: ["bo"] })]);
    expect(change(["ana"], ["bo"])).toHaveLength(2);
  });

  it("sends null to leave a milestone and names a mutation's input type", () => {
    expect(one({ type: "milestone", number: null })).toEqual(rest("PATCH", "repos/o/r/issues/7", { milestone: null }));
    expect(mutationText("addReaction")).toBe("mutation($input:AddReactionInput!){addReaction(input:$input){clientMutationId}}");
  });

  it("deletes a branch once and never the default one", async () => {
    const pull = (headRef: unknown, main: string) => ({
      headRefName: "fix/a",
      headRefOid: "abc",
      headRef,
      headRepository: { id: "R", defaultBranchRef: { name: main } },
    });
    const there = { id: "REF", target: { oid: "abc" } };
    expect(await run(deleteBranch(pull(there, "main")))).toEqual({ mutation: "deleteRef", input: { refId: "REF" } });
    expect((await refused(deleteBranch(pull(there, "fix/a")))).message).toContain("default branch");
    expect((await refused(deleteBranch(pull({ id: "REF", target: { oid: "def" } }, "main")))).message).toContain("has commits");
    expect((await refused(deleteBranch(pull(null, "main")))).message).toContain("already deleted");
    expect(await run(restoreBranch(pull(null, "main")))).toEqual({
      mutation: "createRef",
      input: { repositoryId: "R", name: "refs/heads/fix/a", oid: "abc" },
    });
    expect((await refused(restoreBranch(pull(there, "main")))).message).toContain("already exists");
  });

  it("starts only failed runs again", () => {
    const runs = { workflow_runs: [
      { id: 1, conclusion: "success" }, { id: 2, conclusion: "failure" }, { id: 3, conclusion: null }, { id: 4, conclusion: "cancelled" },
    ] };
    expect(failedRuns(runs)).toEqual([2, 4]);
  });
});
