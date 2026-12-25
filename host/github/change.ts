/** What the GitHub pane does to an issue or pull request: each `GithubChange` as the one API call it takes, plus the
 * few that first have to look something up (a pull request's branch, the runs of a commit). */
import { Effect } from "effect";

import type { GithubChange } from "@/protocol/GithubChange";
import type { GithubRepoRef } from "@/protocol/GithubRepoRef";

import { fullName, type Gh, type GhError, ghError, graphql, rest } from "./cli.ts";
import { get } from "./model.ts";
import { HEAD_QUERY } from "./queries.ts";

export type Call =
  | { readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; readonly path: string; readonly body: unknown }
  /** A mutation's name and its input. */
  | { readonly mutation: string; readonly input: unknown };

const send = (at: Gh, call: Call): Effect.Effect<unknown, GhError> =>
  "mutation" in call ? graphql(at, mutationText(call.mutation), { input: call.input }) : rest(at, call.method, call.path, call.body);

/** `mutation($input:AddReactionInput!){addReaction(input:$input){clientMutationId}}` */
export function mutationText(name: string): string {
  return `mutation($input:${name.charAt(0).toUpperCase()}${name.slice(1)}Input!){${name}(input:$input){clientMutationId}}`;
}

const mutation = (name: string, input: unknown): Call => ({ mutation: name, input });

/** The calls a change takes; none for the ones `apply` looks up first. */
export function calls(repo: GithubRepoRef, number: number, change: GithubChange): Call[] {
  // An issue path answers for pull requests too.
  const issue = (tail: string) => `repos/${fullName(repo)}/issues/${number}${tail}`;
  const pull = (tail: string) => `repos/${fullName(repo)}/pulls/${number}${tail}`;
  const call = (method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body: unknown = null): Call => ({ method, path, body });
  const edit = (body: unknown) => call("PATCH", issue(""), body);
  switch (change.type) {
    case "comment":
      return [call("POST", issue("/comments"), { body: change.body })];
    case "editComment":
      return [mutation("updateIssueComment", { id: change.id, body: change.body })];
    case "deleteComment":
      return [mutation("deleteIssueComment", { id: change.id })];
    case "react":
      return [mutation(change.on ? "addReaction" : "removeReaction", { subjectId: change.subject, content: change.content })];
    case "rename":
      return [edit({ title: change.title })];
    case "describe":
      return [edit({ body: change.body })];
    case "close":
      return [edit(change.notPlanned ? { state: "closed", state_reason: "not_planned" } : { state: "closed" })];
    case "reopen":
      return [edit({ state: "open" })];
    case "lock":
      return [call(change.on ? "PUT" : "DELETE", issue("/lock"))];
    case "labels":
      return [edit({ labels: change.names })];
    case "assignees":
      return [edit({ assignees: change.logins })];
    case "milestone":
      return [edit({ milestone: change.number })];
    case "reviewers":
      return (["POST", "DELETE"] as const).flatMap((method) => {
        const who = method === "POST" ? change.add : change.remove;
        return who.length === 0 ? [] : [call(method, pull("/requested_reviewers"), { reviewers: who })];
      });
    case "draft":
      return [mutation(change.on ? "convertPullRequestToDraft" : "markPullRequestReadyForReview", { pullRequestId: change.id })];
    case "review": {
      const event = change.verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES";
      return [call("POST", pull("/reviews"), { event, body: change.body, commit_id: change.head })];
    }
    case "lineComment": {
      const { path, line, body, head } = change;
      return [call("POST", pull("/comments"), { path, line, side: change.old ? "LEFT" : "RIGHT", body, commit_id: head })];
    }
    case "reply":
      return [mutation("addPullRequestReviewThreadReply", { pullRequestReviewThreadId: change.thread, body: change.body })];
    case "resolve":
      return [mutation(change.on ? "resolveReviewThread" : "unresolveReviewThread", { threadId: change.thread })];
    case "merge":
      return [call("PUT", pull("/merge"), { merge_method: change.method, sha: change.head })];
    case "autoMerge":
      return change.method === null
        ? [mutation("disablePullRequestAutoMerge", { pullRequestId: change.id })]
        : [mutation("enablePullRequestAutoMerge", { pullRequestId: change.id, mergeMethod: change.method.toUpperCase() })];
    case "updateBranch":
      return [call("PUT", pull("/update-branch"), { expected_head_sha: change.head })];
    case "deleteBranch":
    case "restoreBranch":
    case "rerunChecks":
      return [];
  }
}

const headOf = (at: Gh, repo: GithubRepoRef, number: number) =>
  Effect.map(graphql(at, HEAD_QUERY, { owner: repo.owner, name: repo.name, number }), (data) => get(data, "repository", "pullRequest"));

/** The branch is read from the pull request at that moment, never taken from the caller. One that was pushed to since
 * the pull request ended is refused, as restoring it would not bring those commits back; so is a repository's default
 * branch, which a pull request can come from. */
export const deleteBranch = (pull: unknown): Effect.Effect<Call, GhError> => {
  const id = get(pull, "headRef", "id");
  if (typeof id !== "string") return Effect.fail(ghError("The branch is already deleted."));
  if (get(pull, "headRef", "target", "oid") !== get(pull, "headRefOid")) {
    return Effect.fail(ghError("The branch has commits this pull request does not, so it stays."));
  }
  if (get(pull, "headRefName") === get(pull, "headRepository", "defaultBranchRef", "name")) {
    return Effect.fail(ghError("This is the default branch of its repository, so it stays."));
  }
  return Effect.succeed(mutation("deleteRef", { refId: id }));
};

export const restoreBranch = (pull: unknown): Effect.Effect<Call, GhError> => {
  const there = get(pull, "headRef");
  if (typeof there === "object" && there !== null) return Effect.fail(ghError("The branch already exists."));
  const repositoryId = get(pull, "headRepository", "id");
  if (typeof repositoryId !== "string") return Effect.fail(ghError("The repository of this branch is gone."));
  const name = get(pull, "headRefName");
  return Effect.succeed(
    mutation("createRef", { repositoryId, name: `refs/heads/${typeof name === "string" ? name : ""}`, oid: get(pull, "headRefOid") }),
  );
};

export function failedRuns(runs: unknown): number[] {
  const found = get(runs, "workflow_runs");
  return (Array.isArray(found) ? (found as unknown[]) : []).flatMap((run) => {
    const id = get(run, "id");
    const failed = ["failure", "cancelled", "timed_out"].includes(get(run, "conclusion") as string);
    return failed && typeof id === "number" ? [id] : [];
  });
}

/** Do it, and check GitHub's answer where a refusal can look like success. */
export const apply = (at: Gh, repo: GithubRepoRef, number: number, change: GithubChange): Effect.Effect<void, GhError> =>
  Effect.gen(function* () {
    if (change.type === "deleteBranch" || change.type === "restoreBranch") {
      const pull = yield* headOf(at, repo, number);
      yield* send(at, yield* (change.type === "deleteBranch" ? deleteBranch : restoreBranch)(pull));
      return;
    }
    if (change.type === "rerunChecks") {
      const runs = yield* rest(at, "GET", `repos/${fullName(repo)}/actions/runs?head_sha=${change.head}&per_page=100`);
      const failed = failedRuns(runs);
      if (failed.length === 0) return yield* ghError("No failed GitHub Actions run to start again.");
      // One run GitHub will not start again does not keep the others waiting.
      const started = yield* Effect.forEach(failed, (run) =>
        send(at, { method: "POST", path: `repos/${fullName(repo)}/actions/runs/${run}/rerun-failed-jobs`, body: null }).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error)),
        ),
      );
      const first = started[0];
      if (first && started.every((error) => error !== null)) return yield* first;
      return;
    }
    for (const call of calls(repo, number, change)) {
      const answer = yield* send(at, call);
      const done =
        change.type === "close"
          ? get(answer, "state") === "closed"
          : change.type === "reopen"
            ? get(answer, "state") === "open"
            : change.type !== "merge" || get(answer, "merged") === true;
      if (!done) {
        const message = get(answer, "message");
        return yield* ghError(typeof message === "string" ? message : "GitHub did not confirm the change.");
      }
    }
  });
